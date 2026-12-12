// The job registry and the table operators read in docs/architecture.md.
import { describe, expect, it } from 'vitest';
import architecture from '../docs/architecture.md?raw';
import { canTakePayments, hasBuiltInBackup } from '../src/lib/backendCapabilities';
import type { DbBackend } from '../src/lib/dbProvider';
import { runSteps, SCHEDULED_WORK, SCHEDULES, type JobContext, type ScheduledJob, type ScheduleId } from '../src/lib/scheduledJobs';

const registered = (Object.keys(SCHEDULES) as ScheduleId[]).flatMap((schedule) =>
  (SCHEDULED_WORK[schedule].steps.flat() as ScheduledJob<never>[]).map((job) => ({ ...SCHEDULES[schedule], job })));

describe('scheduled job registry', () => {
  it('gives every schedule work and every job its own id', () => {
    for (const { steps } of Object.values(SCHEDULED_WORK)) expect(steps.length).toBeGreaterThan(0);
    const ids = registered.map(({ job }) => job.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  // config/schedules.json is read by setup, which cannot import TypeScript, so the backend of
  // these two schedules is written there as well as in src/lib/backendCapabilities.ts.
  it('limits the backup and payment schedules to the backends that have those capabilities', () => {
    const runsOn = (schedule: ScheduleId, backend: DbBackend) => (SCHEDULES[schedule].backend ?? backend) === backend;
    for (const backend of ['d1', 'supabase'] as const) {
      expect(runsOn('nightly-backup', backend), backend).toBe(hasBuiltInBackup(backend));
      expect(runsOn('payment-recovery', backend), backend).toBe(canTakePayments(backend));
    }
  });

  it('matches the table in docs/architecture.md, in running order', () => {
    const rows = architecture.split(/\r?\n/)
      .map((line) => /^\| `([^`]+)` \| ([^|]+) \| `([^`]+)` \| ([^|]+) \|/.exec(line)?.slice(1))
      .filter((row) => row?.[0].split(' ').length === 5);
    const configuration = { d1: 'D1 only', supabase: 'Supabase only' };
    expect(rows).toEqual(registered.map(({ cron, backend, job }) => [
      cron,
      backend ? configuration[backend] : 'D1 and Supabase',
      job.id,
      job.module ? `\`${job.module}\`${job.campusAware ? ', per campus' : ''}` : '-',
    ]));
  });
});

describe('running the steps of a schedule', () => {
  const context: JobContext = { env: {} as never, scheduledAt: new Date(0) };
  const nextTask = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

  // The jobs of one run share a database client, which is closed after the last step.
  it('starts the next step only when every job of the step before has finished', async () => {
    const order: string[] = [];
    let finishSlowJob = (): void => {};
    const slowJob = new Promise<void>((resolve) => { finishSlowJob = resolve; });
    const run = runSteps<JobContext>([
      [
        { id: 'fails-at-once', run: async () => { throw new Error('first job failed'); } },
        { id: 'slow', run: async () => { await slowJob; order.push('slow job finished'); } },
      ],
      { id: 'next', run: async () => { order.push('next step started'); } },
    ], context);
    const outcome = run.then(() => 'resolved', (error: Error) => error.message);
    await nextTask();
    expect(order).toEqual([]);
    finishSlowJob();
    expect(await outcome).toBe('first job failed');
    expect(order).toEqual(['slow job finished', 'next step started']);
  });

  it('runs the other jobs and the later steps when a job throws before it returns a promise', async () => {
    const ran: string[] = [];
    const run = runSteps<JobContext>([
      [
        { id: 'throws', run: () => { throw new Error('threw at once'); } },
        { id: 'sibling', run: async () => { ran.push('sibling'); } },
      ],
      { id: 'later', run: async () => { ran.push('later'); } },
    ], context);
    await expect(run).rejects.toThrow('threw at once');
    expect(ran).toEqual(['sibling', 'later']);
  });

  it('reports the last failure when several jobs fail, and skips a job that is not due', async () => {
    const ran: string[] = [];
    const run = runSteps<JobContext>([
      [
        { id: 'one', run: async () => { throw new Error('one'); } },
        { id: 'two', run: async () => { throw new Error('two'); } },
      ],
      { id: 'not-due', when: () => false, run: async () => { ran.push('not-due'); } },
      { id: 'three', run: async () => { throw new Error('three'); } },
    ], context);
    await expect(run).rejects.toThrow('three');
    expect(ran).toEqual([]);
  });
});
