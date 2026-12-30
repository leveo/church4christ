// Every job the Worker runs on a schedule, and the only place to add one.
//
// config/schedules.json holds the cron expressions (and the one database backend a
// schedule is limited to); the setup renderer and the doctor read that same file,
// so a deployment's wrangler.jsonc is generated from and checked against it. This
// module adds what runs on each schedule. src/worker.ts dispatches over both.
//
// Adding a job to an existing schedule needs no new cron trigger and no operator
// action. A new schedule does: existing installations must rerun setup and deploy.
import rawSchedules from '../../config/schedules.json';
import type { AppDb } from './appDb';
import type { MaybeBackupEnv } from './backup';
import type { DbBackend } from './dbProvider';
import { sendReminders, sendWeeklyDigest } from './digest';
import type { EmailEnv } from './email';
import { runStatementDrain } from './givingStatements';
import { sendAttendanceEmails } from './groupAttendance';
import { expireIdentityBusinessContinuations } from './identityBusinessContinuation';
import { runIdentityRecoveryNotificationSweep } from './identityRecoveryOutbox';
import { runCanvasDisconnectCleanupPass } from './learningCanvasCleanupCron';
import { runGoogleClassroomRegistrationRenewalPass } from './learningGoogleRegistrationCron';
import { runScheduledLearningSyncPass } from './learningSyncOrchestration';
import { CRON_DRAIN_LIMIT as MEMBER_MESSAGE_CRON_LIMIT, drainMemberMessages } from './memberMessages';
import type { ModuleKey } from './modules';
import { runQuickbooksDrain } from './quickbooksSync';
import { enqueueDuePlanningCenterSyncJobs, runPlanningCenterSyncPass } from './planningCenterSync';
import { sendPlanningReminders } from './planningNotify';
import { sweepOutbox } from './regMessaging';
import { sweepReminders, sweepUnsentConfirmations } from './regNotify';
import { runStripeRecovery } from './stripeRecovery';
import { runCommunityWorkflowPass } from './workflowReminders';

export type ScheduleId = keyof typeof rawSchedules;

/** When a schedule fires, and the only backend it applies to (absent: every backend). */
export const SCHEDULES = rawSchedules as Record<ScheduleId, { cron: string; backend?: DbBackend }>;

export interface JobContext {
  /** The Worker env; each job reads the bindings and vars it needs from it. */
  env: EmailEnv;
  /** The cron's scheduled time, which a late start does not shift. */
  scheduledAt: Date;
}
export interface DbJobContext extends JobContext {
  /** The invocation's unscoped client, shared by the jobs of one run and closed after them. */
  db: AppDb;
}

export interface ScheduledJob<Context extends JobContext = DbJobContext> {
  id: string;
  /**
   * The module whose switch turns the job off; absent for core work. The job checks
   * the switch itself, so this says what it does: test/scheduledModules.test.ts
   * holds the two together.
   */
  module?: ModuleKey;
  /** True when the job also obeys the module switch of each record's campus. */
  campusAware?: boolean;
  /** Limits the job to some runs of its schedule. */
  when?: (scheduledAt: Date) => boolean;
  /** A rejection is reported for the whole run, after the jobs beside and after it have run. */
  run: (context: Context) => Promise<unknown>;
}

/** Steps run one after another; jobs listed together in one step start together. */
type Steps<Context extends JobContext> = readonly (ScheduledJob<Context> | readonly ScheduledJob<Context>[])[];

export type ScheduledWork = { skipNote?: string } & (
  | { opensDb: true; steps: Steps<DbJobContext> }
  /** These jobs open their own client, or use the raw binding. */
  | { opensDb: false; steps: Steps<JobContext> }
);

// One Learning trigger, two provider-heavy halves, so that they never share one
// Free-plan invocation: :45 reconciles one course, :15 does cleanup and renewal.
const isReconciliationRun = (scheduledAt: Date) => scheduledAt.getUTCMinutes() === 45;

export const SCHEDULED_WORK: Record<ScheduleId, ScheduledWork> = {
  'daily-reminders': {
    opensDb: true,
    steps: [
      { id: 'serving-reminders', module: 'serve', run: ({ env, db }) => sendReminders(env, db) },
      { id: 'event-reminders', module: 'registration', campusAware: true, run: ({ env, db }) => sweepReminders(env, db) },
      { id: 'planning-reminders', module: 'planning', campusAware: true, run: ({ env, db }) => sendPlanningReminders(env, db) },
      { id: 'confirmation-retries', module: 'registration', campusAware: true, run: ({ env, db }) => sweepUnsentConfirmations(env, db) },
    ],
  },
  'weekly-digest': {
    opensDb: true,
    steps: [{ id: 'serving-digest', module: 'serve', run: ({ env, db }) => sendWeeklyDigest(env, db) }],
  },
  'nightly-backup': {
    opensDb: false,
    skipNote: 'backup skipped: Supabase needs manual off-site exports or backups from the selected Supabase plan',
    steps: [
      // The SQL export is D1-specific. It logs and skips when its vars or secret are
      // unset, takes the key date from the scheduled time, and records its outcome
      // through env.DB, the raw binding, for the dashboard and the doctor.
      { id: 'database-backup', run: async ({ env, scheduledAt }) => {
        const { runBackup } = await import('./backup');
        await runBackup(env as unknown as MaybeBackupEnv, scheduledAt);
      } },
    ],
  },
  hourly: {
    opensDb: true,
    steps: [
      [
        { id: 'attendance-email', module: 'groups', run: ({ env, db }) => sendAttendanceEmails(env, db) },
        { id: 'community-workflows', module: 'groups', campusAware: true, run: ({ env, db }) => runCommunityWorkflowPass(env as never, db) },
      ],
      {
        id: 'planning-center-sync',
        run: async ({ env, db }) => {
          await enqueueDuePlanningCenterSyncJobs(db);
          await runPlanningCenterSyncPass(env as never, db);
        },
      },
      { id: 'identity-recovery-notices', run: ({ env, db }) => runIdentityRecoveryNotificationSweep(env as never, db) },
      {
        id: 'identity-continuation-expiry',
        run: async ({ db, scheduledAt }) => expireIdentityBusinessContinuations(db, {
          now: scheduledAt.toISOString().slice(0, 19).replace('T', ' '),
        }),
      },
      // Up to 60 queued rows per run each, for bulk registration email and announcements.
      { id: 'registration-bulk-email', module: 'registration', campusAware: true, run: ({ env, db }) => sweepOutbox(env, db) },
      {
        id: 'announcements',
        module: 'announcements',
        campusAware: true,
        run: ({ env, db }) => drainMemberMessages(env, db, { limit: MEMBER_MESSAGE_CRON_LIMIT, respectModules: true }),
      },
    ],
  },
  'learning-maintenance': {
    opensDb: true,
    steps: [
      { id: 'course-reconciliation', module: 'learning', when: isReconciliationRun, run: ({ env, db }) => runScheduledLearningSyncPass(env as never, db) },
      {
        id: 'canvas-cleanup',
        module: 'learning',
        when: (at) => !isReconciliationRun(at),
        run: async ({ env, db }) => {
          try { await runCanvasDisconnectCleanupPass(env as never, db); }
          catch { /* the durable Canvas task remains available to the next bounded pass */ }
        },
      },
      { id: 'classroom-registrations', module: 'learning', when: (at) => !isReconciliationRun(at), run: ({ env, db }) => runGoogleClassroomRegistrationRenewalPass(env as never, db) },
    ],
  },
  'payment-recovery': {
    opensDb: false,
    steps: [
      // Checks Giving and Registration itself, for each event and checkout.
      { id: 'stripe-recovery', run: ({ env }) => runStripeRecovery({ env: env as never }) },
      {
        // The annual giving-statement outbox: a bounded batch per run.
        id: 'giving-statements',
        run: async ({ env }) => {
          try { await runStatementDrain(env as never); }
          catch (error) { console.error('giving statement drain failed', error instanceof Error ? error.name : 'unknown'); }
        },
      },
      {
        // Paid expenses waiting for QuickBooks. Checks Giving itself; does nothing without the QuickBooks secrets.
        id: 'quickbooks-expenses',
        run: async ({ env }) => {
          try { await runQuickbooksDrain(env as never); }
          catch (error) { console.error('quickbooks drain failed', error instanceof Error ? error.name : 'unknown'); }
        },
      },
    ],
  },
};

/** The schedule a cron expression belongs to, or undefined when none declares it. */
export function scheduleForCron(cron: string): ScheduleId | undefined {
  return (Object.keys(SCHEDULES) as ScheduleId[]).find((id) => SCHEDULES[id].cron === cron);
}

/**
 * Run a schedule's steps in order. A failing job never stops its step or the ones after
 * it; the last failure is rethrown at the end, so the run is recorded as failed.
 *
 * A step is over when all of its jobs are, failed or not. The jobs of a run share one
 * database client that is closed after the last step, so none may still be running then.
 */
export async function runSteps<Context extends JobContext>(steps: Steps<Context>, context: Context): Promise<void> {
  const failures: unknown[] = [];
  for (const step of steps) {
    const jobs = (Array.isArray(step) ? step : [step]) as readonly ScheduledJob<Context>[];
    const due = jobs.filter(({ when }) => !when || when(context.scheduledAt));
    // async, so that a job that throws before it returns a promise is a failure like any other.
    const outcomes = await Promise.allSettled(due.map(async (job) => job.run(context)));
    for (const outcome of outcomes) if (outcome.status === 'rejected') failures.push(outcome.reason);
  }
  if (failures.length) throw failures.at(-1);
}
