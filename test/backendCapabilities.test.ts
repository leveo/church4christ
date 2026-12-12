// What each database backend can do, pinned through the code that makes each decision, so a change to
// src/lib/backendCapabilities.ts (or a check that bypasses it) cannot move a feature between backends
// unnoticed. Every case runs against both backends. The backend is only a label here: the database is
// D1 or a probe that records whether a job got as far as using it.
// The D1 refusals in the register and identity-continuation routes are pinned in
// test/registrationCheckout.test.ts and test/e2e/registration.e2e.test.ts.
import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import type { DbBackend } from '../src/lib/dbProvider';
import { filterByBackend, MODULE_KEYS, paymentOperationsEnabled, type ModuleKey } from '../src/lib/modules';
import { saveEventFromForm } from '../src/lib/regAdminActions';
import { saveEvent, saveEventForm } from '../src/lib/regDb';
import { refundRegistration } from '../src/lib/regRefunds';
import {
  attachVerifiedCheckoutSession, cancelPendingCheckoutRequest, drainStripeCheckoutRecovery, reconcileCheckoutRequestNow,
} from '../src/lib/stripeCheckoutRecovery';
import { pruneStripeWebhookRetention } from '../src/lib/stripeRecovery';
import {
  dismissStripeWebhookEvent, drainStripeWebhookInbox, processStripeWebhookEvent, replayStripeWebhookEvent,
} from '../src/lib/stripeWebhookProcessor';
import { runStatementDrain } from '../src/lib/givingStatements';
import worker from '../src/worker';

const cron = vi.hoisted(() => ({ backup: vi.fn(async () => {}), stripe: vi.fn(async () => {}), statements: vi.fn(async () => {}) }));
// The stock Astro handler needs the built app manifest; only `scheduled` is under test.
vi.mock('@astrojs/cloudflare/handler', () => ({ handle: () => new Response() }));
vi.mock('../src/lib/backup', () => ({ runBackup: cron.backup }));
vi.mock('../src/lib/stripeRecovery', async (original) => ({ ...(await original<object>()), runStripeRecovery: cron.stripe }));
vi.mock('../src/lib/givingStatements', async (original) => {
  const real = await original<typeof import('../src/lib/givingStatements')>();
  // The cron calls the drain with the env only; the job table below passes its own openDb.
  return {
    ...real,
    runStatementDrain: (...args: Parameters<typeof real.runStatementDrain>) => (args[1] ? real.runStatementDrain(...args) : cron.statements()),
  };
});

const stripeEnv = { STRIPE_MODE: 'test', STRIPE_SECRET_KEY: 'sk_test_pin', STRIPE_WEBHOOK_SECRET: 'whsec_pin' };
const REQUEST_ID = '00000000-0000-4000-8000-000000000001';

/** A database whose first use records itself and fails, so "did this job run?" has a plain answer. */
function probe(backend: DbBackend) {
  const state = { used: false };
  const db = new Proxy({}, { get: () => { state.used = true; throw new Error('probe'); } });
  const openDb = (() => ({ db, backend, end: async () => {} })) as never;
  return { state, backend, db: db as never, openDb };
}

type Job = (p: ReturnType<typeof probe>) => Promise<unknown>;
const jobs: Array<[string, Job]> = [
  ['process a Stripe webhook event', (p) => processStripeWebhookEvent('evt_pin', { env: stripeEnv, openDb: p.openDb })],
  ['drain the webhook inbox', (p) => drainStripeWebhookInbox({ env: stripeEnv, openDb: p.openDb })],
  ['replay a webhook event', (p) => replayStripeWebhookEvent('evt_pin', 1, { env: stripeEnv, openDb: p.openDb })],
  ['dismiss a webhook event', (p) => dismissStripeWebhookEvent('evt_pin', 1, { env: stripeEnv, openDb: p.openDb })],
  ['prune webhook payloads', (p) => pruneStripeWebhookRetention({ env: stripeEnv, openDb: p.openDb })],
  ['drain checkout recovery', (p) => drainStripeCheckoutRecovery({ env: stripeEnv, openDb: p.openDb })],
  ['reconcile a checkout now', (p) => reconcileCheckoutRequestNow({ env: stripeEnv, openDb: p.openDb }, REQUEST_ID, 1)],
  ['attach a checkout session', (p) => attachVerifiedCheckoutSession({ env: stripeEnv, openDb: p.openDb }, REQUEST_ID, 'cs_test_pin', 1)],
  ['cancel a pending checkout', (p) => cancelPendingCheckoutRequest({ env: stripeEnv, openDb: p.openDb }, REQUEST_ID, 1, 'CANCEL')],
  ['send queued giving statements', (p) => runStatementDrain({} as never, { openDb: p.openDb })],
  ['refund a card registration', (p) => refundRegistration(
    { ...stripeEnv, DB_BACKEND: p.backend } as never, p.db, { registrationId: 1, amountCents: 100 } as never,
  )],
];

const expected: Record<DbBackend, {
  takesPayments: boolean; hiddenModules: ModuleKey[]; backupRuns: number; stripeCronRuns: number;
}> = {
  d1: { takesPayments: false, hiddenModules: ['giving'], backupRuns: 1, stripeCronRuns: 0 },
  supabase: { takesPayments: true, hiddenModules: [], backupRuns: 0, stripeCronRuns: 1 },
};

describe.each(['d1', 'supabase'] as const)('what the %s backend can do', (backend) => {
  const answers = expected[backend];

  it('decides which modules and finance operations exist', () => {
    const enabled = filterByBackend(MODULE_KEYS, backend);
    expect(MODULE_KEYS.filter((key) => !enabled.has(key))).toEqual(answers.hiddenModules);
    for (const [modules, any] of [[['giving'], true], [['registration'], true], [['giving', 'registration'], true], [[], false]] as const) {
      expect(paymentOperationsEnabled(new Set<string>(modules), backend)).toBe(any && answers.takesPayments);
    }
  });

  it.each(jobs)('%s only where payments can be taken', async (_name, job) => {
    const p = probe(backend);
    await job(p).catch(() => {});
    expect(p.state.used).toBe(answers.takesPayments);
  });

  it('accepts a priced event and a priced ticket type only where payments can be taken', async () => {
    const fd = new FormData();
    for (const [key, value] of Object.entries({ title_en: 'Camp', starts_at: '2031-05-01T10:00', price: '25', active: 'on' })) fd.set(key, value);
    const event = await saveEventFromForm(env.DB, backend, fd, { id: null });
    expect(event.ok).toBe(answers.takesPayments);
    if (!event.ok) expect(event.errors).toEqual({ price: 'admin.reg.priceD1Error' });

    const id = await saveEvent(env.DB, { titles: { en: { title: 'Picnic' } }, starts_at: '2031-05-02 10:00:00', active: 1 });
    const tickets = { tickets: [{ labels: { en: 'Adult' }, price_cents: 500 }] };
    const saved = await saveEventForm(env.DB, id, tickets, { backend, defaultLocale: 'en' });
    expect(saved.ok ? [] : saved.errors.map((e) => e.code)).toEqual(answers.takesPayments ? [] : ['paid_unavailable']);
  });

  it('runs the built-in backup or the Stripe recovery cron', async () => {
    vi.clearAllMocks();
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (work: Promise<unknown>) => { pending.push(work); } };
    for (const expression of ['0 9 * * *', '*/5 * * * *']) {
      worker.scheduled!(
        { cron: expression, scheduledTime: Date.UTC(2031, 0, 1), noRetry: () => {} } as never,
        { ...env, DB_BACKEND: backend } as never,
        ctx as never,
      );
    }
    await Promise.all(pending);
    expect(cron.backup).toHaveBeenCalledTimes(answers.backupRuns);
    expect(cron.stripe).toHaveBeenCalledTimes(answers.stripeCronRuns);
    expect(cron.statements).toHaveBeenCalledTimes(answers.stripeCronRuns);
  });
});

it('lets a form save that names no backend keep a priced ticket type', async () => {
  const id = await saveEvent(env.DB, { titles: { en: { title: 'Retreat' } }, starts_at: '2031-05-03 10:00:00', active: 1 });
  const saved = await saveEventForm(env.DB, id, { tickets: [{ labels: { en: 'Adult' }, price_cents: 500 }] });
  expect(saved.ok).toBe(true);
});
