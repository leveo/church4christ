// Which module switch turns each scheduled job off, observed from outside: fire a
// cron at the real jobs on an empty D1 with one module switched on, and look at
// which tables the run reads. A job whose module is off must stop after reading
// the module settings. Campus switches are tested with each job (planningNotify,
// memberMessages, fellowshipWorkflow, shared/regNotifyCases, shared/regMessagingCases).
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@astrojs/cloudflare/handler', () => ({ handle: () => new Response('handled') }));

import worker from '../src/worker';
import { MODULE_KEYS, type ModuleKey } from '../src/lib/modules';
import { SCHEDULED_WORK } from '../src/lib/scheduledJobs';

// Optional services are configured so that the module switch, and not a missing
// setting, is what stops a job. No provider is called: the tables are empty.
const CONFIGURED = {
  WORKFLOW_EMAIL_ENABLED: '1',
  CANVAS_OAUTH_CLIENT_ID: 'canvas-client',
  CANVAS_OAUTH_CLIENT_SECRET: 'canvas-test-secret',
  CANVAS_ALLOWED_ORIGINS: '["https://canvas.example"]',
  GOOGLE_CLASSROOM_CLIENT_ID: 'google-client',
  GOOGLE_CLASSROOM_CLIENT_SECRET: 'google-test-secret',
  LEARNING_CREDENTIAL_KEYS: JSON.stringify({
    currentVersion: 1, keys: { 1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) },
  }),
};

/** Statements other than the module settings read, for one cron run with only `on` switched on. */
async function statements(cron: string, minute: number, on: readonly ModuleKey[]): Promise<string[]> {
  await env.DB.batch(MODULE_KEYS.map((key) => env.DB
    .prepare(`INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2`)
    .bind(`module.${key}`, on.includes(key) ? '1' : '0')));
  const seen: string[] = [];
  const DB = new Proxy(env.DB, {
    get(target, property) {
      const value = Reflect.get(target, property);
      if (property === 'prepare') return (sql: string) => { seen.push(sql); return target.prepare(sql); };
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const waits: Promise<unknown>[] = [];
  worker.scheduled(
    { cron, scheduledTime: Date.UTC(2030, 0, 3, 13, minute), noRetry() {} } as ScheduledController,
    { ...env, ...CONFIGURED, DB } as never,
    { waitUntil: (promise: Promise<unknown>) => { waits.push(promise); } } as unknown as ExecutionContext,
  );
  await Promise.all(waits);
  return seen.filter((sql) => !/FROM settings/.test(sql));
}

/** Each module-gated job of a cron: its id, its module, and a table only that job reads in an empty database. */
const CRONS: [cron: string, minute: number, jobs: [job: string, module: ModuleKey, reads: RegExp][]][] = [
  ['0 13 * * *', 0, [
    ['serving-reminders', 'serve', /FROM roster_assignments/],
    ['event-reminders', 'registration', /FROM reg_events\s[^]*reminder_days IS NOT NULL/],
    ['planning-reminders', 'planning', /FROM planning_sessions/],
    ['confirmation-retries', 'registration', /confirmation_sent_at IS NULL/],
  ]],
  ['0 14 * * 4', 0, [['serving-digest', 'serve', /FROM roster_assignments/]]],
  ['0 * * * *', 0, [
    ['attendance-email', 'groups', /FROM group_events/],
    ['community-workflows', 'groups', /FROM workflow_templates/],
    ['community-workflows', 'groups', /FROM workflow_tasks/],
    ['registration-bulk-email', 'registration', /reg_outbox/],
    ['announcements', 'announcements', /member_message/],
  ]],
  ['15,45 * * * *', 15, [
    ['canvas-cleanup', 'learning', /canvas/i],
    ['classroom-registrations', 'learning', /google/i],
  ]],
  ['15,45 * * * *', 45, [['course-reconciliation', 'learning', /learning_course/]]],
];

beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

describe('module switches of scheduled jobs', () => {
  it.each(CRONS)('%s (minute %d): each job follows its own module', async (cron, minute, jobs) => {
    await statements(cron, minute, []); // the first run also records the identity recovery key
    const always = await statements(cron, minute, []);
    for (const [job, , reads] of jobs) {
      expect(always.filter((sql) => reads.test(sql)), `${job} with every module off`).toEqual([]);
    }
    for (const module of MODULE_KEYS) {
      const seen = await statements(cron, minute, [module]);
      for (const [job, own, reads] of jobs) {
        expect(seen.some((sql) => reads.test(sql)), `${job} with only ${module} on`).toBe(own === module);
      }
      // Any other module makes no difference to this cron at all.
      if (!jobs.some(([, own]) => own === module)) expect(seen, `only ${module} on`).toEqual(always);
    }
  });

  it('observes every registered job that names a module, under the module it names', () => {
    const registered = Object.values(SCHEDULED_WORK)
      .flatMap(({ steps }) => steps.flat() as { id: string; module?: ModuleKey }[])
      .flatMap(({ id, module }) => (module ? [`${id}: ${module}`] : []));
    const observed = new Set(CRONS.flatMap(([, , jobs]) => jobs.map(([id, module]) => `${id}: ${module}`)));
    expect([...observed].sort()).toEqual(registered.sort());
  });

  it('runs Planning Center sync and both identity jobs whatever modules are on', async () => {
    const seen = await statements('0 * * * *', 0, []);
    for (const reads of [
      /FROM planning_center_connections/, /planning_center_sync_jobs/, /identity_recovery/, /identity_business/,
    ]) expect(seen.some((sql) => reads.test(sql)), String(reads)).toBe(true);
  });
});
