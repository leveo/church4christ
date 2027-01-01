// The Worker's scheduled handler, end to end over its own wiring: for every cron
// expression, which jobs run, in what order, with which arguments, on which
// database backend, and what one failing job does to the others. Every job is a
// double here; the jobs' own behavior (and their module switches) is tested with
// each job and in scheduledModules.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const calls: string[] = [];
  const args = new Map<string, unknown[]>();
  const failing = new Map<string, Error>();
  const holding = new Map<string, Promise<void>>();
  const job = (name: string) => async (...given: unknown[]) => {
    calls.push(name);
    args.set(name, given);
    await holding.get(name);
    const failure = failing.get(name);
    if (failure) throw failure;
  };
  return { calls, args, failing, holding, job, db: { name: 'cron-db' }, openDb: vi.fn() };
});

vi.mock('@astrojs/cloudflare/handler', () => ({ handle: () => new Response('handled') }));
vi.mock('../src/lib/dbProvider', async (original) => ({ ...(await original<object>()), openDb: h.openDb }));
vi.mock('../src/lib/modules', async (original) => ({
  ...(await original<object>()),
  clearModuleCache: () => { h.calls.push('clearModuleCache'); },
}));
vi.mock('../src/lib/digest', () => ({ sendReminders: h.job('sendReminders'), sendWeeklyDigest: h.job('sendWeeklyDigest') }));
vi.mock('../src/lib/planningNotify', () => ({ sendPlanningReminders: h.job('sendPlanningReminders') }));
vi.mock('../src/lib/regNotify', () => ({
  sweepReminders: h.job('sweepReminders'),
  sweepUnsentConfirmations: h.job('sweepUnsentConfirmations'),
}));
vi.mock('../src/lib/regMessaging', () => ({ sweepOutbox: h.job('sweepOutbox') }));
vi.mock('../src/lib/memberMessages', () => ({ CRON_DRAIN_LIMIT: 60, drainMemberMessages: h.job('drainMemberMessages') }));
vi.mock('../src/lib/groupAttendance', () => ({ sendAttendanceEmails: h.job('sendAttendanceEmails') }));
vi.mock('../src/lib/workflowReminders', () => ({ runCommunityWorkflowPass: h.job('runCommunityWorkflowPass') }));
vi.mock('../src/lib/planningCenterSync', () => ({
  enqueueDuePlanningCenterSyncJobs: h.job('enqueueDuePlanningCenterSyncJobs'),
  runPlanningCenterSyncPass: h.job('runPlanningCenterSyncPass'),
}));
vi.mock('../src/lib/identityRecoveryOutbox', () => ({
  runIdentityRecoveryNotificationSweep: h.job('runIdentityRecoveryNotificationSweep'),
}));
vi.mock('../src/lib/identityRecoveryExpiry', () => ({ runIdentityRecoveryExpiry: h.job('runIdentityRecoveryExpiry') }));
vi.mock('../src/lib/identityBusinessContinuation', () => ({
  expireIdentityBusinessContinuations: h.job('expireIdentityBusinessContinuations'),
}));
vi.mock('../src/lib/learningCanvasCleanupCron', () => ({ runCanvasDisconnectCleanupPass: h.job('runCanvasDisconnectCleanupPass') }));
vi.mock('../src/lib/learningGoogleRegistrationCron', () => ({
  runGoogleClassroomRegistrationRenewalPass: h.job('runGoogleClassroomRegistrationRenewalPass'),
}));
vi.mock('../src/lib/learningSyncOrchestration', () => ({ runScheduledLearningSyncPass: h.job('runScheduledLearningSyncPass') }));
vi.mock('../src/lib/backup', () => ({ runBackup: h.job('runBackup') }));
vi.mock('../src/lib/stripeRecovery', () => ({ runStripeRecovery: h.job('runStripeRecovery') }));
vi.mock('../src/lib/givingStatements', () => ({ runStatementDrain: h.job('runStatementDrain') }));

import worker from '../src/worker';

const DAILY = '0 13 * * *';
const WEEKLY = '0 14 * * 4';
const BACKUP = '0 9 * * *';
const HOURLY = '0 * * * *';
const LEARNING = '15,45 * * * *';
const STRIPE = '*/5 * * * *';

const DAILY_JOBS = ['sendReminders', 'sweepReminders', 'sendPlanningReminders', 'sweepUnsentConfirmations'];
const HOURLY_JOBS = [
  'sendAttendanceEmails', 'runCommunityWorkflowPass',
  'enqueueDuePlanningCenterSyncJobs', 'runPlanningCenterSyncPass',
  'runIdentityRecoveryNotificationSweep', 'runIdentityRecoveryExpiry', 'expireIdentityBusinessContinuations',
  'sweepOutbox', 'drainMemberMessages',
];

type Backend = 'd1' | 'supabase';
const AT = Date.parse('2030-01-03T13:00:07.890Z');

/** Fire one cron the way the runtime does, and report what it left behind. */
function fire(cron: string, options: { backend?: string; at?: number } = {}) {
  const env = { DB_BACKEND: options.backend ?? 'd1', APP_ORIGIN: 'https://church.example' };
  const waits: Promise<unknown>[] = [];
  worker.scheduled(
    { cron, scheduledTime: options.at ?? AT, noRetry() {} } as ScheduledController,
    env as never,
    { waitUntil: (promise: Promise<unknown>) => { waits.push(promise); } } as unknown as ExecutionContext,
  );
  // Wrapped in an object so awaiting fire() itself never waits for the jobs.
  return { env, waits, settled: Promise.allSettled(waits) };
}

/** What ran after the cache was cleared, in order ('end' is the database client closing). */
const ran = () => {
  expect(h.calls[0]).toBe('clearModuleCache');
  return h.calls.slice(1);
};

beforeEach(() => {
  h.calls.length = 0;
  h.args.clear();
  h.failing.clear();
  h.holding.clear();
  h.openDb.mockReset().mockImplementation(() => ({
    db: h.db, backend: 'd1', end: async () => { h.calls.push('end'); },
  }));
});
afterEach(() => { vi.restoreAllMocks(); });

describe('scheduled handler: jobs per cron expression', () => {
  for (const backend of ['d1', 'supabase'] as const satisfies readonly Backend[]) {
    it.each([
      [DAILY, AT, DAILY_JOBS],
      [WEEKLY, AT, ['sendWeeklyDigest']],
      [HOURLY, AT, HOURLY_JOBS],
      [LEARNING, Date.parse('2030-01-03T13:15:00Z'), ['runCanvasDisconnectCleanupPass', 'runGoogleClassroomRegistrationRenewalPass']],
      [LEARNING, Date.parse('2030-01-03T13:45:59Z'), ['runScheduledLearningSyncPass']],
      // Only minute 45 is the reconciliation half; any other time is the cleanup half.
      [LEARNING, Date.parse('2030-01-03T13:46:00Z'), ['runCanvasDisconnectCleanupPass', 'runGoogleClassroomRegistrationRenewalPass']],
    ])(`${backend}: %s at %d runs its jobs in order on one client, then closes it`, async (cron, at, jobs) => {
      const { waits, settled } = fire(cron, { backend, at });
      expect(waits).toHaveLength(1);
      expect(await settled).toEqual([expect.objectContaining({ status: 'fulfilled' })]);
      expect(ran()).toEqual([...jobs, 'end']);
      expect(h.openDb).toHaveBeenCalledOnce();
    });
  }

  it('backs up D1 only, without opening a client, dated by the scheduled time', async () => {
    const { env, waits, settled } = fire(BACKUP);
    expect(waits).toHaveLength(1);
    await settled;
    expect(ran()).toEqual(['runBackup']);
    expect(h.args.get('runBackup')).toEqual([env, new Date(AT)]);
    expect(h.openDb).not.toHaveBeenCalled();
  });

  it('logs why Supabase has no nightly backup and starts nothing', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { waits } = fire(BACKUP, { backend: 'supabase' });
    expect(waits).toHaveLength(0);
    expect(ran()).toEqual([]);
    expect(h.openDb).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual([
      ['backup skipped: Supabase needs manual off-site exports or backups from the selected Supabase plan'],
    ]);
  });

  it('recovers Stripe, then drains statements, on Supabase only; the jobs open their own clients', async () => {
    const { env, waits, settled } = fire(STRIPE, { backend: 'supabase' });
    expect(waits).toHaveLength(1);
    await settled;
    expect(ran()).toEqual(['runStripeRecovery', 'runStatementDrain']);
    expect(h.args.get('runStripeRecovery')).toEqual([{ env }]);
    expect(h.args.get('runStatementDrain')).toEqual([env]);
    expect(h.openDb).not.toHaveBeenCalled();
  });

  it('does nothing, silently, for the Stripe cron on D1', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { waits } = fire(STRIPE);
    expect(waits).toHaveLength(0);
    expect(ran()).toEqual([]);
    expect(log).not.toHaveBeenCalled();
  });

  it('warns about a cron expression it does not know', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { waits } = fire('1 2 3 4 5');
    expect(waits).toHaveLength(0);
    expect(ran()).toEqual([]);
    expect(warn.mock.calls).toEqual([['unhandled cron trigger: 1 2 3 4 5']]);
  });

  it('refuses an invalid backend instead of guessing one', () => {
    expect(() => fire(BACKUP, { backend: 'mysql' })).toThrow(/Invalid DB_BACKEND/);
    expect(() => fire(STRIPE, { backend: 'mysql' })).toThrow(/Invalid DB_BACKEND/);
  });

  it('reports a missing database binding from the invocation itself', () => {
    h.openDb.mockImplementation(() => { throw new Error('binding is missing'); });
    expect(() => fire(DAILY)).toThrow('binding is missing');
    expect(ran()).toEqual([]);
  });

  it('gives each job the Worker env and the shared client', async () => {
    const daily = fire(DAILY);
    await daily.settled;
    for (const name of DAILY_JOBS) expect(h.args.get(name)).toEqual([daily.env, h.db]);

    const hourly = fire(HOURLY);
    await hourly.settled;
    for (const name of [
      'sendAttendanceEmails', 'runCommunityWorkflowPass', 'runPlanningCenterSyncPass',
      'runIdentityRecoveryNotificationSweep', 'sweepOutbox',
    ]) expect(h.args.get(name)).toEqual([hourly.env, h.db]);
    expect(h.args.get('enqueueDuePlanningCenterSyncJobs')).toEqual([h.db]);
    expect(h.args.get('runIdentityRecoveryExpiry')).toEqual([h.db]);
    // SQLite datetime text, from the scheduled time and not the wall clock.
    expect(h.args.get('expireIdentityBusinessContinuations')).toEqual([h.db, { now: '2030-01-03 13:00:07' }]);
    expect(h.args.get('drainMemberMessages')).toEqual([hourly.env, h.db, { limit: 60, respectModules: true }]);

    for (const [cron, at, names] of [
      [WEEKLY, AT, ['sendWeeklyDigest']],
      [LEARNING, Date.parse('2030-01-03T13:15:00Z'), ['runCanvasDisconnectCleanupPass', 'runGoogleClassroomRegistrationRenewalPass']],
      [LEARNING, Date.parse('2030-01-03T13:45:00Z'), ['runScheduledLearningSyncPass']],
    ] as const) {
      const run = fire(cron, { at });
      await run.settled;
      for (const name of names) expect(h.args.get(name)).toEqual([run.env, h.db]);
    }
  });
});

describe('scheduled handler: one failing job', () => {
  // The later jobs still run and the client still closes. The invocation then
  // reports the failure, so Cloudflare records the cron run as failed.
  it.each([
    ...DAILY_JOBS.map((name) => [name, DAILY, DAILY_JOBS] as const),
    ...HOURLY_JOBS.filter((name) => name !== 'enqueueDuePlanningCenterSyncJobs').map((name) => [name, HOURLY, HOURLY_JOBS] as const),
    ['sendWeeklyDigest', WEEKLY, ['sendWeeklyDigest']] as const,
  ])('%s throwing (%s) stops no other job and is reported', async (name, cron, jobs) => {
    const failure = new Error(`${name} failed`);
    h.failing.set(name, failure);
    const { settled } = fire(cron);
    expect(await settled).toEqual([{ status: 'rejected', reason: failure }]);
    expect(ran()).toEqual([...jobs, 'end']);
  });

  it('skips only the Planning Center pass when queueing its work fails', async () => {
    const failure = new Error('queue failed');
    h.failing.set('enqueueDuePlanningCenterSyncJobs', failure);
    const { settled } = fire(HOURLY);
    expect(await settled).toEqual([{ status: 'rejected', reason: failure }]);
    expect(ran()).toEqual([...HOURLY_JOBS.filter((name) => name !== 'runPlanningCenterSyncPass'), 'end']);
  });

  it('runs every job when they all fail, and reports the last failure', async () => {
    for (const name of DAILY_JOBS) h.failing.set(name, new Error(`${name} failed`));
    const { settled } = fire(DAILY);
    expect(await settled).toEqual([{ status: 'rejected', reason: new Error('sweepUnsentConfirmations failed') }]);
    expect(ran()).toEqual([...DAILY_JOBS, 'end']);
  });

  it('treats a failed Canvas cleanup as work for the next pass, but reports a failed renewal', async () => {
    const at = Date.parse('2030-01-03T13:15:00Z');
    const jobs = ['runCanvasDisconnectCleanupPass', 'runGoogleClassroomRegistrationRenewalPass', 'end'];
    h.failing.set('runCanvasDisconnectCleanupPass', new Error('canvas failed'));
    expect(await fire(LEARNING, { at }).settled).toEqual([expect.objectContaining({ status: 'fulfilled' })]);
    expect(ran()).toEqual(jobs);

    h.calls.length = 0;
    const failure = new Error('renewal failed');
    h.failing.set('runGoogleClassroomRegistrationRenewalPass', failure);
    expect(await fire(LEARNING, { at }).settled).toEqual([{ status: 'rejected', reason: failure }]);
    expect(ran()).toEqual(jobs);
  });

  it('drains statements after a failed Stripe recovery, which is still reported', async () => {
    const failure = new Error('recovery failed');
    h.failing.set('runStripeRecovery', failure);
    expect(await fire(STRIPE, { backend: 'supabase' }).settled).toEqual([{ status: 'rejected', reason: failure }]);
    expect(ran()).toEqual(['runStripeRecovery', 'runStatementDrain']);
  });

  it('logs only the kind of a failed statement drain', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.failing.set('runStatementDrain', new TypeError('donor@example.com'));
    expect(await fire(STRIPE, { backend: 'supabase' }).settled).toEqual([expect.objectContaining({ status: 'fulfilled' })]);
    expect(error.mock.calls).toEqual([['giving statement drain failed', 'TypeError']]);
  });
});

describe('scheduled handler: overlap inside one run', () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('runs the daily jobs one at a time', async () => {
    let release!: () => void;
    h.holding.set('sendReminders', new Promise<void>((resolve) => { release = resolve; }));
    const { settled } = fire(DAILY);
    await tick();
    expect(ran()).toEqual(['sendReminders']);
    release();
    await settled;
    expect(ran()).toEqual([...DAILY_JOBS, 'end']);
  });

  it('starts attendance email and community workflows together, and the rest after both', async () => {
    let release!: () => void;
    h.holding.set('sendAttendanceEmails', new Promise<void>((resolve) => { release = resolve; }));
    const { settled } = fire(HOURLY);
    await tick();
    expect(ran()).toEqual(['sendAttendanceEmails', 'runCommunityWorkflowPass']);
    release();
    await settled;
    expect(ran()).toEqual([...HOURLY_JOBS, 'end']);
  });
});
