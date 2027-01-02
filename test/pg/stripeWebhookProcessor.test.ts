import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppDb, AppStatement } from '../../src/lib/appDb';
import type { DbEnv } from '../../src/lib/dbProvider';
import { clearModuleCache } from '../../src/lib/modules';
import { PgAdapter } from '../../src/lib/pgAdapter';
import type { StripeEnv } from '../../src/lib/stripe';
import {
  STRIPE_ATTEMPT_MS,
  STRIPE_LEASE_MS,
  claimStripeEvent,
  listStripeWebhookEvents,
  receiveStripeEvent,
  sha256Utf8,
  type StripeDispatchResult,
  type StripeReceiptInput,
} from '../../src/lib/stripeWebhookInbox';
import {
  drainStripeWebhookInbox,
  processStripeWebhookEvent,
  replayStripeWebhookEvent,
  type ProcessAttemptResult,
  type StripeWebhookProcessorDeps,
} from '../../src/lib/stripeWebhookProcessor';
import { runStripeRecovery } from '../../src/lib/stripeRecovery';
import { DATABASE_URL, hasPg, pgClient } from './helpers';

const NOW = new Date('2026-07-13T12:00:00.000Z');
const addMs = (date: Date, milliseconds: number) => new Date(date.getTime() + milliseconds);
const utc = (date: Date) => date.toISOString().slice(0, 19).replace('T', ' ');
const ENV: StripeEnv & DbEnv = {
  DB_BACKEND: 'supabase',
  STRIPE_MODE: 'test',
  STRIPE_SECRET_KEY: 'sk_test_processor_secret',
  STRIPE_WEBHOOK_SECRET: 'whsec_processor_secret',
  APP_ORIGIN: 'https://church.example',
};
const HYPERDRIVE_CONNECTION =
  'postgres://processor_user:processor_password@db.example/postgres?api_key=processor_query_credential';
const SECRET_PARTS = [
  HYPERDRIVE_CONNECTION,
  'processor_user',
  'processor_password',
  'processor_query_credential',
] as const;

describe.skipIf(!hasPg)('Stripe webhook processor and recovery (Postgres)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  let db: AppDb;

  const receipt = async (eventId: string, event: Record<string, unknown> = {
    id: eventId,
    type: 'unknown.test',
    created: 1_700_000_000,
    livemode: false,
    data: { object: {} },
  }) => {
    const body = JSON.stringify(event);
    const input: StripeReceiptInput = {
      eventId,
      payloadJson: body,
      payloadSha256: await sha256Utf8(body),
      eventType: String(event.type),
      apiVersion: null,
      eventCreated: Number(event.created),
      livemode: false,
    };
    await receiveStripeEvent(db, input, NOW);
  };

  const opened = (overrides: Partial<{ db: AppDb; backend: 'supabase' | 'd1'; end: () => Promise<void> }> = {}) => {
    const end = overrides.end ?? vi.fn(async () => {});
    return { db: overrides.db ?? db, backend: overrides.backend ?? 'supabase', end };
  };

  const hookedDb = (
    matches: (query: string) => boolean,
    hooks: {
      beforeFirst?: () => void | Promise<void>;
      afterFirst?: () => void | Promise<void>;
      afterAll?: () => void | Promise<void>;
    },
  ): AppDb => ({
    ...db,
    prepare(query: string) {
      const source = db.prepare(query);
      if (!matches(query)) return source;
      let current = source;
      const wrapped: AppStatement = {
        bind(...values: unknown[]) {
          current = current.bind(...values);
          return wrapped;
        },
        async first<T = unknown>(column?: string) {
          await hooks.beforeFirst?.();
          const result = await current.first<T>(column);
          await hooks.afterFirst?.();
          return result;
        },
        async all<T = unknown>() {
          const result = await current.all<T>();
          await hooks.afterAll?.();
          return result;
        },
        run<T = unknown>() {
          return current.run<T>();
        },
      };
      return wrapped;
    },
  });

  const deps = (
    dispatch: (deps: Parameters<NonNullable<StripeWebhookProcessorDeps['dispatch']>>[0], event: Record<string, unknown>) => Promise<StripeDispatchResult>,
    overrides: Partial<StripeWebhookProcessorDeps> = {},
  ) => {
    const handle = opened();
    return {
      handle,
      value: {
        env: ENV,
        openDb: () => handle,
        now: () => NOW,
        newLeaseToken: () => 'lease-test',
        dispatch,
        ...overrides,
      } satisfies StripeWebhookProcessorDeps,
    };
  };

  beforeAll(async () => {
    execFileSync('node', ['scripts/db/seed-supabase.mjs'], {
      env: { ...process.env, SUPABASE_DB_URL: DATABASE_URL },
      encoding: 'utf8',
    });
    db = new PgAdapter(sql);
  });

  beforeEach(async () => {
    clearModuleCache();
    await sql.unsafe('TRUNCATE church_private.stripe_webhook_events');
  });

  afterAll(async () => {
    await sql?.end();
  });

  it.each([
    { result: { state: 'processed', outcome: 'gift_recorded' } as const, status: 'processed' },
    { result: { state: 'ignored', outcome: 'unsupported_event' } as const, status: 'ignored' },
    { result: { state: 'deferred', outcome: 'gift_not_visible' } as const, status: 'pending' },
  ])('returns $result.state, finalizes it, and ends exactly once', async ({ result, status }) => {
    await receipt(`evt_test_${result.state}`);
    const dispatch = vi.fn(async () => result);
    const test = deps(dispatch);

    await expect(processStripeWebhookEvent(`evt_test_${result.state}`, test.value)).resolves.toEqual(result);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(test.handle.end).toHaveBeenCalledOnce();
    expect((await listStripeWebhookEvents(db))[0]).toMatchObject({ status, outcome: result.outcome });
  });

  it('uses real global crypto for the default lease token and completes the claim', async () => {
    await receipt('evt_test_default_crypto');
    const end = vi.fn(async () => {});
    const dispatch = vi.fn(async () => ({ state: 'processed', outcome: 'default_token_ok' } as const));

    expect(await processStripeWebhookEvent('evt_test_default_crypto', {
      env: ENV,
      openDb: () => opened({ end }),
      now: () => NOW,
      dispatch,
    })).toEqual({ state: 'processed', outcome: 'default_token_ok' });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(end).toHaveBeenCalledOnce();
    expect(await sql.unsafe(
      `SELECT status,lease_token FROM church_private.stripe_webhook_events WHERE event_id='evt_test_default_crypto'`,
    )).toEqual([{ status: 'processed', lease_token: null }]);
  });

  it('returns not_claimed without dispatch for a missing row or an actually processing active lease', async () => {
    await receipt('evt_test_active');
    expect(await claimStripeEvent(db, 'evt_test_active', NOW, 'lease-held'))
      .toMatchObject({ leaseToken: 'lease-held' });

    const dispatch = vi.fn(async () => ({ state: 'processed', outcome: 'forbidden' } as const));
    const activeHandle = opened();
    await expect(processStripeWebhookEvent('evt_test_active', {
      env: ENV,
      openDb: () => activeHandle,
      now: () => NOW,
      newLeaseToken: () => 'lease-second',
      dispatch,
    })).resolves.toEqual({ state: 'not_claimed' });
    const missingHandle = opened();
    await expect(processStripeWebhookEvent('evt_test_missing', {
      env: ENV,
      openDb: () => missingHandle,
      now: () => NOW,
      newLeaseToken: () => 'lease-missing',
      dispatch,
    })).resolves.toEqual({ state: 'not_claimed' });
    expect(dispatch).not.toHaveBeenCalled();
    expect(activeHandle.end).toHaveBeenCalledOnce();
    expect(missingHandle.end).toHaveBeenCalledOnce();
  });

  it('checkpoints after the claim so a changed lease prevents dispatch', async () => {
      const eventId = 'evt_test_claimed';
      await receipt(eventId);
      const claimedDb = hookedDb(
        (query) => query.includes('retry_cycle_attempts>=?5'),
        {
          afterFirst: async () => {
            await sql.unsafe(
              'UPDATE church_private.stripe_webhook_events SET lease_token=$1 WHERE event_id=$2',
              ['lease-successor', eventId],
            );
          },
        },
      );
      const end = vi.fn(async () => {});
      const dispatch = vi.fn(async () => ({ state: 'processed', outcome: 'forbidden' } as const));

      expect(await processStripeWebhookEvent(eventId, {
        env: ENV,
        openDb: () => opened({ db: claimedDb, end }),
        now: () => NOW,
        newLeaseToken: () => 'lease-claimed',
        dispatch,
      })).toEqual({ state: 'failed' });
      expect(dispatch).not.toHaveBeenCalled();
      expect(end).toHaveBeenCalledOnce();
  });

  it('returns failed for thrown dispatch and records a sanitized retry without masking the result', async () => {
    await receipt('evt_test_throw');
    const test = deps(vi.fn(async () => { throw new Error('boom sk_test_processor_secret\nnext'); }));
    await expect(processStripeWebhookEvent('evt_test_throw', test.value)).resolves.toEqual({ state: 'failed' });
    expect(test.handle.end).toHaveBeenCalledOnce();
    expect((await listStripeWebhookEvents(db))[0]).toMatchObject({
      status: 'pending',
      outcome: 'attempt_failed',
      lastError: expect.not.stringContaining('sk_test_processor_secret'),
    });
  });

  it('redacts the Hyperdrive URL and its credential components from stored processor diagnostics', async () => {
    await receipt('evt_test_hyperdrive_diagnostic');
    const hyperdriveEnv: StripeEnv & DbEnv = {
      ...ENV,
      HYPERDRIVE: { connectionString: HYPERDRIVE_CONNECTION },
    };
    const test = deps(vi.fn(async () => {
      throw new Error(`database ${SECRET_PARTS.join(' ')} unavailable`);
    }), { env: hyperdriveEnv });

    expect(await processStripeWebhookEvent('evt_test_hyperdrive_diagnostic', test.value))
      .toEqual({ state: 'failed' });
    const [row] = await sql.unsafe(
      `SELECT last_error FROM church_private.stripe_webhook_events WHERE event_id='evt_test_hyperdrive_diagnostic'`,
    );
    expect(row.last_error).toEqual(expect.any(String));
    for (const secret of SECRET_PARTS) expect(row.last_error).not.toContain(secret);
  });

  it('returns failed for invalid stored JSON, finalization failure, and open failure', async () => {
    await receipt('evt_test_json');
    await sql.unsafe(`UPDATE church_private.stripe_webhook_events SET payload_json='{' WHERE event_id='evt_test_json'`);
    const json = deps(vi.fn(async () => ({ state: 'processed', outcome: 'never' } as const)));
    expect(await processStripeWebhookEvent('evt_test_json', json.value)).toEqual({ state: 'failed' });
    expect(json.handle.end).toHaveBeenCalledOnce();

    await receipt('evt_test_finalize');
    let dispatchFinished = false;
    const unavailableDb: AppDb = {
      ...db,
      prepare(query: string) {
        if (dispatchFinished && query.trimStart().startsWith('UPDATE church_private.stripe_webhook_events')) {
          throw new Error('db unavailable');
        }
        return db.prepare(query);
      },
    };
    const finalizeHandle = opened({ db: unavailableDb });
    const finalization = {
      env: ENV,
      openDb: () => finalizeHandle,
      now: () => NOW,
      newLeaseToken: () => 'lease-finalize',
      dispatch: vi.fn(async () => {
        dispatchFinished = true;
        return { state: 'processed', outcome: 'effect_committed' } as const;
      }),
    } satisfies StripeWebhookProcessorDeps;
    expect(await processStripeWebhookEvent('evt_test_finalize', finalization)).toEqual({ state: 'failed' });
    expect(finalizeHandle.end).toHaveBeenCalledOnce();
    expect(await sql.unsafe(
      `SELECT status,outcome FROM church_private.stripe_webhook_events WHERE event_id='evt_test_finalize'`,
    )).toEqual([{ status: 'processing', outcome: null }]);

    const openDb = vi.fn(() => { throw new Error('open failed'); });
    expect(await processStripeWebhookEvent('evt_test_open', { env: ENV, openDb })).toEqual({ state: 'failed' });
    expect(openDb).toHaveBeenCalledOnce();
  });

  it('does not let an error-record UPDATE failure or end failure mask the result and recovers by lease', async () => {
    await receipt('evt_test_record_failure');
    const brokenDb = hookedDb(
      (query) => query.trimStart().startsWith('UPDATE church_private.stripe_webhook_events')
        && query.includes('last_error=?4'),
      { beforeFirst: () => { throw new Error('recording unavailable'); } },
    );
    const handle = opened({ db: brokenDb, end: vi.fn(async () => { throw new Error('end failed'); }) });
    const result = await processStripeWebhookEvent('evt_test_record_failure', {
      env: ENV,
      openDb: () => handle,
      now: () => NOW,
      newLeaseToken: () => 'lease-record',
      dispatch: vi.fn(async () => {
        throw new Error('handler failed');
      }),
    });
    expect(result).toEqual({ state: 'failed' });
    expect(handle.end).toHaveBeenCalledOnce();
    expect(await sql.unsafe(
      `SELECT status,lease_token FROM church_private.stripe_webhook_events WHERE event_id='evt_test_record_failure'`,
    )).toEqual([{ status: 'processing', lease_token: 'lease-record' }]);

    const recovered = deps(vi.fn(async () => ({ state: 'processed', outcome: 'recovered' } as const)), {
      now: () => addMs(NOW, STRIPE_LEASE_MS),
      newLeaseToken: () => 'lease-recovery',
    });
    expect(await processStripeWebhookEvent('evt_test_record_failure', recovered.value))
      .toEqual({ state: 'processed', outcome: 'recovered' });
  });

  it('rejects the checkpoint at the 25-second deadline before a later write', async () => {
    await receipt('evt_test_deadline');
    const laterWrite = vi.fn();
    let current = NOW;
    const test = deps(vi.fn(async ({ checkpoint }) => {
      current = addMs(NOW, STRIPE_ATTEMPT_MS);
      await checkpoint?.();
      laterWrite();
      return { state: 'processed', outcome: 'late' } as const;
    }), { now: () => current });

    expect(await processStripeWebhookEvent('evt_test_deadline', test.value)).toEqual({ state: 'failed' });
    expect(laterWrite).not.toHaveBeenCalled();
  });

  it('rejects a changed or expired lease checkpoint before a later fetch/write', async () => {
    for (const mode of ['changed', 'expired'] as const) {
      const eventId = `evt_test_${mode}_checkpoint`;
      await receipt(eventId);
      const laterEffect = vi.fn();
      const test = deps(vi.fn(async ({ checkpoint }) => {
        if (mode === 'changed') {
          await sql.unsafe('UPDATE church_private.stripe_webhook_events SET lease_token=$1 WHERE event_id=$2', ['successor', eventId]);
        } else {
          await sql.unsafe('UPDATE church_private.stripe_webhook_events SET lease_expires_at=$1 WHERE event_id=$2', [utc(NOW), eventId]);
        }
        await checkpoint?.();
        laterEffect();
        return { state: 'processed', outcome: 'forbidden' } as const;
      }), { newLeaseToken: () => `lease-${mode}` });
      expect(await processStripeWebhookEvent(eventId, test.value)).toEqual({ state: 'failed' });
      expect(laterEffect).not.toHaveBeenCalled();
      const [row] = await sql.unsafe(
        'SELECT status,lease_token FROM church_private.stripe_webhook_events WHERE event_id=$1',
        [eventId],
      );
      expect(row).toEqual({
        status: 'processing',
        lease_token: mode === 'changed' ? 'successor' : `lease-${mode}`,
      });
    }
  });

  it('cannot finalize with a stale token and recovers a failed finalization after the ten-minute lease', async () => {
    await receipt('evt_test_recover_finalize');
    let rejectWrites = false;
    const failingDb: AppDb = {
      ...db,
      prepare(query: string) {
        if (rejectWrites && query.trimStart().startsWith('UPDATE church_private.stripe_webhook_events')) {
          throw new Error('finalize offline');
        }
        return db.prepare(query);
      },
    };
    const first = deps(vi.fn(async () => {
      rejectWrites = true;
      return { state: 'processed', outcome: 'first_effect' } as const;
    }), { openDb: () => opened({ db: failingDb }), newLeaseToken: () => 'lease-stale' });
    expect(await processStripeWebhookEvent('evt_test_recover_finalize', first.value)).toEqual({ state: 'failed' });
    rejectWrites = false;

    const beforeExpiry = deps(vi.fn(async () => ({ state: 'processed', outcome: 'early' } as const)), {
      now: () => addMs(NOW, STRIPE_LEASE_MS - 1),
      newLeaseToken: () => 'lease-early',
    });
    expect(await processStripeWebhookEvent('evt_test_recover_finalize', beforeExpiry.value)).toEqual({ state: 'not_claimed' });

    const afterExpiry = deps(vi.fn(async () => ({ state: 'processed', outcome: 'converged' } as const)), {
      now: () => addMs(NOW, STRIPE_LEASE_MS),
      newLeaseToken: () => 'lease-successor',
    });
    expect(await processStripeWebhookEvent('evt_test_recover_finalize', afterExpiry.value))
      .toEqual({ state: 'processed', outcome: 'converged' });
    expect((await listStripeWebhookEvents(db))[0]).toMatchObject({ status: 'processed', outcome: 'converged', attemptCount: 2 });
  });

  it('cannot finalize when ownership changes after checkpoint three and immediately before the finish UPDATE', async () => {
    await receipt('evt_test_stale_finish');
    const dispatch = vi.fn(async () => ({ state: 'processed', outcome: 'must_not_finalize' } as const));
    const racingDb = hookedDb(
      (query) => query.trimStart().startsWith('UPDATE church_private.stripe_webhook_events')
        && query.includes('last_error=NULL,completed_at=?3'),
      {
        beforeFirst: async () => {
          await sql.unsafe(
            'UPDATE church_private.stripe_webhook_events SET lease_token=$1,lease_expires_at=$2 WHERE event_id=$3',
            ['lease-successor', utc(addMs(NOW, STRIPE_LEASE_MS)), 'evt_test_stale_finish'],
          );
        },
      },
    );
    const end = vi.fn(async () => {});
    expect(await processStripeWebhookEvent('evt_test_stale_finish', {
      env: ENV,
      openDb: () => opened({ db: racingDb, end }),
      now: () => NOW,
      newLeaseToken: () => 'lease-stale-finisher',
      dispatch,
    })).toEqual({ state: 'failed' });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(end).toHaveBeenCalledOnce();
    expect(await sql.unsafe(
      `SELECT status,outcome,lease_token FROM church_private.stripe_webhook_events WHERE event_id='evt_test_stale_finish'`,
    )).toEqual([{ status: 'processing', outcome: null, lease_token: 'lease-successor' }]);
  });

  it('makes the sixth thrown claim terminal failed', async () => {
    await receipt('evt_test_six_failures');
    const delays = [0, 5 * 60_000, 35 * 60_000, 155 * 60_000, 875 * 60_000, 2315 * 60_000];
    const dispatch = vi.fn(async () => { throw new Error('retry me'); });
    for (let index = 0; index < 6; index += 1) {
      const current = addMs(NOW, delays[index] + index * 1_000);
      const test = deps(dispatch, { now: () => current, newLeaseToken: () => `lease-${index + 1}` });
      expect(await processStripeWebhookEvent('evt_test_six_failures', test.value)).toEqual({ state: 'failed' });
    }
    expect(dispatch).toHaveBeenCalledTimes(6);
    expect((await listStripeWebhookEvents(db))[0]).toMatchObject({
      status: 'failed', attemptCount: 6, retryCycleAttempts: 6, outcome: 'attempt_failed',
    });
  });

  it('lists with one short-lived client, then processes at most 10 events sequentially without overlap', async () => {
    for (let index = 0; index < 11; index += 1) await receipt(`evt_test_drain_${String(index).padStart(2, '0')}`);
    const listingEnd = vi.fn(async () => {});
    const listingHandle = opened({ end: listingEnd });
    let active = 0;
    let maximumActive = 0;
    const process = vi.fn(async () => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await Promise.resolve();
      active -= 1;
      return { state: 'processed', outcome: 'ok' } as ProcessAttemptResult;
    });
    const results = await drainStripeWebhookInbox({
      env: ENV,
      openDb: () => listingHandle,
      now: () => NOW,
      process,
    });
    expect(results).toHaveLength(10);
    expect(process).toHaveBeenCalledTimes(10);
    expect(maximumActive).toBe(1);
    expect(listingHandle.end).toHaveBeenCalledOnce();
    expect(listingEnd.mock.invocationCallOrder[0]).toBeLessThan(process.mock.invocationCallOrder[0]);
  });

  it('stops launching drain attempts at the 25-second pass deadline and is an empty no-op', async () => {
    await receipt('evt_test_drain_deadline_a');
    await receipt('evt_test_drain_deadline_b');
    let current = NOW;
    const process = vi.fn(async () => {
      current = addMs(NOW, STRIPE_ATTEMPT_MS);
      return { state: 'processed', outcome: 'one' } as ProcessAttemptResult;
    });
    const handle = opened();
    expect(await drainStripeWebhookInbox({ env: ENV, openDb: () => handle, now: () => current, process }))
      .toHaveLength(1);
    expect(process).toHaveBeenCalledOnce();

    await sql.unsafe('TRUNCATE church_private.stripe_webhook_events');
    const emptyProcess = vi.fn();
    expect(await drainStripeWebhookInbox({ env: ENV, openDb: () => opened(), now: () => NOW, process: emptyProcess }))
      .toEqual([]);
    expect(emptyProcess).not.toHaveBeenCalled();
  });

  it('aborts the drain when the listing client fails to close and starts no processor clients', async () => {
    await receipt('evt_test_listing_close_failure');
    const process = vi.fn();
    const handle = opened({ end: vi.fn(async () => { throw new Error('listing close failed'); }) });
    await expect(drainStripeWebhookInbox({
      env: ENV,
      openDb: () => handle,
      now: () => NOW,
      process,
    })).rejects.toThrow('listing close failed');
    expect(handle.end).toHaveBeenCalledOnce();
    expect(process).not.toHaveBeenCalled();

    const recoveryProcess = vi.fn();
    const recoveryHandle = opened({
      end: vi.fn(async () => { throw new Error('listing sk_test_processor_secret close failed'); }),
    });
    const retention = vi.fn(async () => ({ processedOrIgnored: 0, failed: 0 }));
    const checkout = vi.fn(async () => []);
    const recovery = await runStripeRecovery({
      env: ENV,
      openDb: () => recoveryHandle,
      now: () => NOW,
      process: recoveryProcess,
      checkout,
      retention,
    });
    expect(recovery.inbox).toEqual({ state: 'failed', error: expect.any(String) });
    expect(JSON.stringify(recovery.inbox)).not.toContain('sk_test_processor_secret');
    expect(recoveryProcess).not.toHaveBeenCalled();
    expect(checkout).toHaveBeenCalledOnce();
    expect(retention).toHaveBeenCalledOnce();
  });

  it('does not claim Stripe work on D1 and still closes listing and attempt clients', async () => {
    const d1 = opened({ backend: 'd1' });
    expect(await processStripeWebhookEvent('evt_test_d1', { env: ENV, openDb: () => d1 }))
      .toEqual({ state: 'not_claimed' });
    expect(d1.end).toHaveBeenCalledOnce();

    const d1List = opened({ backend: 'd1' });
    expect(await drainStripeWebhookInbox({ env: ENV, openDb: () => d1List })).toEqual([]);
    expect(d1List.end).toHaveBeenCalledOnce();
  });

  it('runs inbox then Checkout then retention as isolated bounded phases and sanitizes top-level errors', async () => {
    const order: string[] = [];
    const drain = vi.fn(async () => {
      order.push('inbox');
      throw new Error('inbox sk_test_processor_secret\nfailed');
    });
    const retention = vi.fn(async () => {
      order.push('retention');
      throw new Error('retention whsec_processor_secret failed');
    });
    const checkout = vi.fn(async () => {
      order.push('checkout');
      throw new Error('checkout sk_test_processor_secret failed');
    });
    const result = await runStripeRecovery({
      env: ENV, drain, checkout, retention, now: () => NOW, inboxLimit: 3, checkoutLimit: 7,
    });
    expect(order).toEqual(['inbox', 'checkout', 'retention']);
    expect(drain).toHaveBeenCalledWith(expect.objectContaining({ limit: 3 }));
    expect(checkout).toHaveBeenCalledWith(expect.objectContaining({ limit: 7 }));
    expect(result).toEqual({
      inbox: { state: 'failed', error: expect.any(String) },
      checkout: { state: 'failed', error: expect.any(String) },
      retention: { state: 'failed', error: expect.any(String) },
    });
    expect(JSON.stringify(result)).not.toContain('sk_test_processor_secret');
    expect(JSON.stringify(result)).not.toContain('whsec_processor_secret');
    expect(result.inbox.state === 'failed' && result.inbox.error).not.toContain('\n');
  });

  // A module that is switched off stops new payments. Somebody may be on Stripe's page at that moment.
  describe('payments that were started before', () => {
    const PAYMENT = 'pi_started_before';
    const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
    const stripe = (metadata: Record<string, string>) => (async (url: string | URL | Request) => Response.json(
      String(url).includes(`/payment_intents/${PAYMENT}`) ? { id: PAYMENT, metadata } : { object: 'list', data: [] },
    )) as unknown as typeof fetch;
    const process = (id: string, now = NOW, metadata: Record<string, string> = {}) =>
      processStripeWebhookEvent(id, { env: ENV, openDb: () => opened(), now: () => now, fetcher: stripe(metadata) });
    let fund: number;
    const gift = () => ({ kind: 'gift', fund_id: String(fund), person_id: '', donor_name: 'Ada Guest', donor_email: 'ada@example.test' });
    const paid = (id: string) => receipt(id, { id, type: 'checkout.session.completed', created: 1_700_000_000, livemode: false, data: { object: {
      id: 'cs_started_before', mode: 'payment', payment_status: 'paid', payment_intent: PAYMENT, amount_total: 2500, currency: 'usd', metadata: gift(),
    } } });
    const dispute = (id: string, type = 'charge.dispute.created', status = 'needs_response') => receipt(id, { id, type, created: 1_700_000_000, livemode: false,
      data: { object: { id: 'dp_1', charge: 'ch_started_before', payment_intent: PAYMENT, status } } });
    const gifts = () => sql.unsafe('SELECT status, amount_cents, refunded_cents FROM gifts WHERE stripe_payment_intent_id = $1', [PAYMENT]);

    beforeEach(async () => {
      fund = (await sql.unsafe('SELECT id FROM funds ORDER BY id LIMIT 1'))[0].id;
      await sql.unsafe('DELETE FROM gifts WHERE stripe_payment_intent_id = $1', [PAYMENT]);
    });

    it('records gifts, registrations and refunds while both modules are off', async () => {
      const [event] = await sql.unsafe(`INSERT INTO reg_events (starts_at, price_cents, currency) VALUES ('2027-01-01 10:00:00', 2500, 'usd') RETURNING id`);
      const [reg] = await sql.unsafe(`INSERT INTO registrations (event_id, name, email, status, amount_cents, currency, stripe_checkout_session_id, payment_method, submission_key)
        VALUES ($1, 'Ada', 'ada@example.test', 'pending', 2500, 'usd', 'cs_reg_before', 'stripe', 'switched-off') RETURNING id`, [event.id]);
      const state = async () => (await sql.unsafe('SELECT status, refunded_cents FROM registrations WHERE id = $1', [reg.id]))[0];
      await sql.unsafe(`INSERT INTO settings (key, value) VALUES ('module.giving', '0'), ('module.registration', '0') ON CONFLICT (key) DO UPDATE SET value='0'`);
      clearModuleCache();
      try {
        await paid('evt_off_gift');
        expect(await process('evt_off_gift')).toEqual({ state: 'processed', outcome: 'gift_recorded' });
        await receipt('evt_off_reg', { id: 'evt_off_reg', type: 'checkout.session.completed', created: 1_700_000_000, livemode: false, data: { object: {
          id: 'cs_reg_before', mode: 'payment', payment_status: 'paid', payment_intent: 'pi_reg_before', amount_total: 2500, currency: 'usd', metadata: { kind: 'registration', registration_id: String(reg.id) },
        } } });
        expect(await process('evt_off_reg')).toEqual({ state: 'processed', outcome: 'registration_confirmed' });
        for (const [id, pi, kind, outcome] of [['evt_off_gift_back', PAYMENT, 'gift', 'partial_refund'], ['evt_off_reg_back', 'pi_reg_before', 'registration', 'registration_refund_synced']]) {
          await receipt(id, { id, type: 'charge.refunded', created: 1_700_000_000, livemode: false, data: { object: { id: `ch_${pi}`, payment_intent: pi, amount: 2500, amount_refunded: 500, metadata: { kind } } } });
          expect(await process(id)).toEqual({ state: 'processed', outcome });
        }
        expect(await gifts()).toEqual([{ status: 'succeeded', amount_cents: 2500, refunded_cents: 500 }]);
        expect(await state()).toEqual({ status: 'confirmed', refunded_cents: 500 });
      } finally {
        await sql.unsafe(`UPDATE settings SET value='1' WHERE key IN ('module.giving', 'module.registration')`);
        clearModuleCache();
      }
    });

    it('keeps a dispute that comes before its gift, and applies it when the gift is there', async () => {
      await dispute('evt_early_dispute');
      expect(await process('evt_early_dispute', NOW, gift())).toEqual({ state: 'deferred', outcome: 'gift_not_visible' });
      await paid('evt_late_gift');
      expect(await process('evt_late_gift')).toEqual({ state: 'processed', outcome: 'gift_recorded' });
      expect(await gifts()).toMatchObject([{ status: 'succeeded' }]);
      expect(await drainStripeWebhookInbox({ env: ENV, openDb: () => opened(), now: () => later(60), fetcher: stripe(gift()) })).toEqual([{ state: 'processed', outcome: 'disputed' }]);
      expect(await gifts()).toMatchObject([{ status: 'disputed' }]);
    });

    it('does not keep the dispute of a payment that no gift page of this site started', async () => {
      const foreign: Array<[string, Record<string, string>]> = [['none', {}], ['registration', { kind: 'registration' }], ['shop', { kind: 'shop' }], ['another site', { kind: 'gift', fund_id: '999999' }]];
      for (const [name, metadata] of foreign) {
        const id = `evt_foreign_${name.replace(' ', '_')}`; await dispute(id);
        expect(await process(id, NOW, metadata), name).toEqual({ state: 'ignored', outcome: 'not_our_charge' });
      }
    });

    describe('a dispute that comes before the payment of a registration is recorded', () => {
      const DAY = 24 * 60;
      let seq = 0;
      /** One registration that waits for its payment, with what Stripe knows about the payment. */
      async function waiting(status = 'pending') {
        const n = ++seq; const pi = `pi_early_reg_${n}`; const request = crypto.randomUUID();
        const [event] = await sql.unsafe(`INSERT INTO reg_events (starts_at, price_cents, currency, capacity) VALUES ('2099-01-01 10:00:00', 2500, 'usd', 1) RETURNING id`);
        const [reg] = await sql.unsafe(`INSERT INTO registrations (event_id, name, email, status, amount_cents, currency, stripe_checkout_session_id, payment_method, submission_key, cancelled_at)
          VALUES ($1, 'Ada', 'ada@example.test', $2, 2500, 'usd', $3, 'stripe', $4, $5) RETURNING id`, [event.id, status, `cs_early_reg_${n}`, `early-reg-${n}`, status === 'cancelled' ? '2026-01-01 00:00:00' : null]);
        await sql.unsafe(`INSERT INTO church_private.stripe_checkout_requests (request_id, registration_id, request_sha256, state) VALUES ($1, $2, $3, 'resolved')`, [request, reg.id, 'a'.repeat(64)]);
        const metadata: Record<string, string> = { kind: 'registration', registration_id: String(reg.id), request_id: request };
        const stripe = { refuses: false };
        const fetcher = (async (url: string | URL | Request) => stripe.refuses ? Response.json({ error: { message: 'no permission' } }, { status: 403 })
          : Response.json(String(url).endsWith(`/payment_intents/${pi}`) ? { id: pi, metadata } : { object: 'list', data: [] })) as unknown as typeof fetch;
        const options = (minutes: number) => ({ env: ENV, openDb: () => opened(), now: () => later(minutes), fetcher });
        const message = async (type: string, object: Record<string, unknown>, minutes = 0) => {
          const id = `evt_early_reg_${n}_${type}_${String(object.status ?? '')}_${String(object.id)}`;
          await receipt(id, { id, type, created: 1_700_000_000, livemode: false, data: { object } });
          return processStripeWebhookEvent(id, options(minutes));
        };
        return {
          id: reg.id as number, eventId: event.id as number, metadata, message, stripe,
          dispute: (status: string, minutes = 0, amount = 2500, dispute = `dp_${n}`) => message(status === 'needs_response' ? 'charge.dispute.created' : 'charge.dispute.closed', { id: dispute, charge: `ch_${n}`, payment_intent: pi, status, amount }, minutes),
          replay: (type: string, status: string, minutes: number) => replayStripeWebhookEvent(`evt_early_reg_${n}_${type}_${status}_dp_${n}`, 1, options(minutes)),
          refund: (minutes = 0, tagged = {}) => message('charge.refunded', { id: `ch_${n}`, payment_intent: pi, amount: 2500, amount_refunded: 500, metadata: tagged }, minutes),
          pays: (minutes = 0) => message('checkout.session.completed', { id: `cs_early_reg_${n}`, mode: 'payment', payment_status: 'paid', payment_intent: pi, amount_total: 2500, currency: 'usd', metadata }, minutes),
          due: (minutes: number) => drainStripeWebhookInbox({ ...options(minutes), limit: 10 }),
          money: async () => (await sql.unsafe('SELECT status, refunded_cents FROM registrations WHERE id = $1', [reg.id]))[0],
          stored: () => sql.unsafe(`SELECT status, outcome, retry_cycle_attempts AS tries, next_attempt_at FROM church_private.stripe_webhook_events WHERE event_id LIKE 'evt_early_reg_${n}_charge%' ORDER BY event_id`),
        };
      }
      const WAITS = { state: 'deferred', outcome: 'registration_not_visible' };

      it('waits, and a lost dispute then counts as returned, once, whatever comes first', async () => {
        for (const order of [['needs_response', 'lost'], ['lost', 'needs_response'], ['lost', 'lost']]) {
          const reg = await waiting();
          expect(await reg.dispute(order[0])).toEqual(WAITS);
          if (order[1] !== order[0]) expect(await reg.dispute(order[1])).toEqual(WAITS);
          expect(await reg.pays()).toEqual({ state: 'processed', outcome: 'registration_confirmed' });
          expect(await reg.money()).toEqual({ status: 'confirmed', refunded_cents: 0 });
          await reg.due(60);
          expect(await reg.money()).toEqual({ status: 'confirmed', refunded_cents: 2500 });
          expect(await reg.due(2 * DAY)).toEqual([]);
          await reg.dispute('lost', 3 * DAY);
          expect(await reg.money()).toEqual({ status: 'confirmed', refunded_cents: 2500 });
          expect((await sql.unsafe("SELECT id FROM reg_activity WHERE registration_id = $1 AND action = 'refund'", [reg.id])).length).toBe(1);
        }
      });

      it('changes nothing when the dispute is open, or ends without a loss', async () => {
        const reg = await waiting();
        for (const status of ['needs_response', 'won']) expect(await reg.dispute(status)).toEqual(WAITS);
        await reg.pays();
        expect(await reg.due(60)).toEqual(Array(2).fill({ state: 'ignored', outcome: 'registration_dispute' }));
        expect(await reg.money()).toEqual({ status: 'confirmed', refunded_cents: 0 });
      });

      it('counts a payment that has no place any more', async () => {
        const reg = await waiting('cancelled');
        await sql.unsafe(`INSERT INTO registrations (event_id, name, email, status, amount_cents, currency, submission_key) VALUES ($1, 'Ben', 'ben@example.test', 'confirmed', 0, 'usd', $2)`, [reg.eventId, `early-full-${reg.id}`]);
        expect(await reg.dispute('lost')).toEqual(WAITS);
        expect(await reg.pays()).toEqual({ state: 'processed', outcome: 'registration_paid_no_place' });
        expect(await reg.due(60)).toEqual([{ state: 'processed', outcome: 'registration_dispute_lost' }]);
        expect(await reg.money()).toEqual({ status: 'cancelled', refunded_cents: 2500 });
      });

      it('ends as failed when the payment is never recorded, and is not tried any more', async () => {
        const reg = await waiting();
        await reg.dispute('lost');
        for (let day = 1; day <= 5; day += 1) await reg.due(day * 2 * DAY);
        expect(await reg.stored()).toEqual([{ status: 'failed', outcome: 'registration_not_visible', tries: 6, next_attempt_at: null }]);
        expect(await reg.due(60 * DAY)).toEqual([]);
        expect(await reg.money()).toEqual({ status: 'pending', refunded_cents: 0 });
      });

      it('waits with a refund too, also when only the payment says what it is for', async () => {
        const reg = await waiting();
        expect(await reg.refund()).toEqual(WAITS);
        await reg.pays();
        expect(await reg.due(60)).toEqual([{ state: 'processed', outcome: 'registration_refund_synced' }]);
        expect(await reg.money()).toEqual({ status: 'confirmed', refunded_cents: 500 });
      });

      it('works while both modules are off', async () => {
        await sql.unsafe(`INSERT INTO settings (key, value) VALUES ('module.giving', '0'), ('module.registration', '0') ON CONFLICT (key) DO UPDATE SET value='0'`);
        clearModuleCache();
        try {
          const reg = await waiting();
          expect(await reg.dispute('lost')).toEqual(WAITS);
          await reg.pays(); await reg.due(60);
          expect(await reg.money()).toEqual({ status: 'confirmed', refunded_cents: 2500 });
        } finally {
          await sql.unsafe(`UPDATE settings SET value='1' WHERE key IN ('module.giving', 'module.registration')`);
          clearModuleCache();
        }
      });

      it('does not wait for a registration of another site on the same Stripe account', async () => {
        const foreign: Array<[string, (metadata: Record<string, string>) => void]> = [
          ['an unknown number', (metadata) => { metadata.registration_id = '999999999'; }],
          ['a number that is larger than ours can be', (metadata) => { metadata.registration_id = '3000000000'; }],
          ['a number that no database holds', (metadata) => { metadata.registration_id = '1e300'; }],
          ['another request', (metadata) => { metadata.request_id = crypto.randomUUID(); }],
          ['no request', (metadata) => { delete metadata.request_id; }],
        ];
        for (const [name, change] of foreign) {
          const reg = await waiting(); change(reg.metadata);
          expect([name, await reg.dispute('lost')]).toEqual([name, { state: 'ignored', outcome: 'not_our_charge' }]);
          expect([name, await reg.refund(0, reg.metadata)]).toEqual([name, { state: 'ignored', outcome: 'not_our_charge' }]);
        }
      });

      it('waits with a refund that names a registration of this site', async () => {
        const reg = await waiting();
        expect(await reg.refund(0, reg.metadata)).toEqual(WAITS);
        await reg.pays(); await reg.due(60);
        expect(await reg.money()).toEqual({ status: 'confirmed', refunded_cents: 500 });
      });

      it('adds several disputes and a refund, in any order', async () => {
        type Reg = Awaited<ReturnType<typeof waiting>>;
        const first = (reg: Reg) => reg.dispute('lost', 0, 1000, `dp_first_${reg.id}`);
        const second = (reg: Reg) => reg.dispute('lost', 0, 800, `dp_second_${reg.id}`);
        const refund = (reg: Reg) => reg.refund();
        const pays = (reg: Reg) => reg.pays();
        for (const order of [[first, second, refund, pays], [refund, pays, second, first], [second, pays, refund, first], [pays, first, refund, second]]) {
          const reg = await waiting();
          for (const step of order) await step(reg);
          await reg.due(60);
          expect(await reg.money()).toEqual({ status: 'confirmed', refunded_cents: 2300 });
        }
      });

      it('is recorded later when Stripe refuses to say what the payment is for', async () => {
        const reg = await waiting(); reg.stripe.refuses = true;
        expect(await reg.dispute('lost')).toEqual({ state: 'failed' });
        expect(await reg.stored()).toMatchObject([{ status: 'pending', outcome: 'attempt_failed', tries: 1 }]);
        await reg.pays();
        expect(await reg.due(60)).toEqual([{ state: 'processed', outcome: 'registration_dispute_lost' }]);
        expect(await reg.money()).toEqual({ status: 'confirmed', refunded_cents: 2500 });
      });

      it('is recorded by a replay when it has failed and the payment came after that', async () => {
        const reg = await waiting();
        await reg.dispute('lost');
        for (let day = 1; day <= 5; day += 1) await reg.due(day * 2 * DAY);
        expect(await reg.stored()).toMatchObject([{ status: 'failed' }]);
        await reg.pays(11 * DAY);
        expect(await reg.money()).toEqual({ status: 'confirmed', refunded_cents: 0 });
        expect(await reg.replay('charge.dispute.closed', 'lost', 12 * DAY)).toEqual({ state: 'processed', outcome: 'registration_dispute_lost' });
        expect(await reg.money()).toEqual({ status: 'confirmed', refunded_cents: 2500 });
      });

      it('is recorded by a replay when an earlier version has ignored it', async () => {
        const reg = await waiting(); await reg.pays();
        const id = `evt_early_reg_ignored_${reg.id}`;
        await receipt(id, { id, type: 'charge.dispute.closed', created: 1_700_000_000, livemode: false, data: { object: { id: 'dp_ignored', charge: 'ch_ignored', payment_intent: `pi_early_reg_${seq}`, status: 'lost', amount: 2500 } } });
        await sql.unsafe(`UPDATE church_private.stripe_webhook_events SET status = 'ignored', outcome = 'not_our_charge', completed_at = '2026-01-01 00:00:00' WHERE event_id = $1`, [id]);
        expect(await replayStripeWebhookEvent(id, 1, { env: ENV, openDb: () => opened(), now: () => NOW })).toEqual({ state: 'processed', outcome: 'registration_dispute_lost' });
        expect(await reg.money()).toEqual({ status: 'confirmed', refunded_cents: 2500 });
      });
    });

    it('recognizes a recurring gift by the subscription behind the payment', async () => {
      const fetcher = (async (url: string | URL | Request) => {
        const path = String(url);
        if (path.includes('/payment_intents/')) return Response.json({ id: PAYMENT, metadata: {} });
        if (path.includes('/invoice_payments')) return Response.json({ data: [{ invoice: 'in_1' }] });
        if (path.includes('/invoices/in_1')) return Response.json({ id: 'in_1', parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_1' } } });
        return Response.json({ id: 'sub_1', metadata: gift() });
      }) as unknown as typeof fetch;
      await dispute('evt_early_recurring');
      expect(await processStripeWebhookEvent('evt_early_recurring', { env: ENV, openDb: () => opened(), now: () => NOW, fetcher })).toEqual({ state: 'deferred', outcome: 'gift_not_visible' });
    });
  });

  it('redacts the Hyperdrive URL and credential components from recovery phase errors', async () => {
    const hyperdriveEnv: StripeEnv & DbEnv = {
      ...ENV,
      HYPERDRIVE: { connectionString: HYPERDRIVE_CONNECTION },
    };
    const result = await runStripeRecovery({
      env: hyperdriveEnv,
      drain: vi.fn(async () => {
        throw new Error(`recovery ${SECRET_PARTS.join(' ')} unavailable`);
      }),
      checkout: vi.fn(async () => []),
      retention: vi.fn(async () => ({ processedOrIgnored: 0, failed: 0 })),
      now: () => NOW,
    });
    expect(result.inbox).toEqual({ state: 'failed', error: expect.any(String) });
    const serialized = JSON.stringify(result);
    for (const secret of SECRET_PARTS) expect(serialized).not.toContain(secret);
  });
});
