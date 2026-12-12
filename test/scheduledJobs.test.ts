// The job registry and the table operators read in docs/architecture.md.
import { describe, expect, it } from 'vitest';
import architecture from '../docs/architecture.md?raw';
import { canTakePayments, hasBuiltInBackup } from '../src/lib/backendCapabilities';
import type { DbBackend } from '../src/lib/dbProvider';
import { SCHEDULED_WORK, SCHEDULES, type ScheduledJob, type ScheduleId } from '../src/lib/scheduledJobs';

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
