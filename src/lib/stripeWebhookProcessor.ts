import type { DbEnv } from './dbProvider';
import { openDb } from './dbProvider';
import { canTakePayments } from './backendCapabilities';
import { handleStripeEvent } from './givingWebhook';
import { mailPromoted } from './regPromoted';
import { stripeConfiguredMode, type StripeEnv } from './stripe';
import {
  STRIPE_ATTEMPT_MS,
  STRIPE_DRAIN_LIMIT,
  assertStripeLease,
  claimStripeEvent,
  dismissStripeEvent as dismissStoredStripeEvent,
  finishStripeDispatch,
  listDueStripeEventIds,
  recordClaimErrorWhenOwned,
  replayStripeEvent as queueStripeEventReplay,
  type StripeDispatchResult,
  type StripeWebhookClaim,
} from './stripeWebhookInbox';

export type ProcessAttemptResult = StripeDispatchResult | { state: 'not_claimed' } | { state: 'failed' };

export interface StripeWebhookProcessorDeps {
  env: StripeEnv & DbEnv;
  openDb?: typeof openDb;
  fetcher?: typeof fetch;
  now?: () => Date;
  newLeaseToken?: () => string;
  dispatch?: typeof handleStripeEvent;
}

type OpenedDb = ReturnType<typeof openDb>;

function processorSecrets(env: StripeEnv & DbEnv): string[] {
  return [env.STRIPE_SECRET_KEY, env.STRIPE_WEBHOOK_SECRET, env.HYPERDRIVE?.connectionString]
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
}

/** Process one durable receipt. Every successful open owns exactly one client close. */
export async function processStripeWebhookEvent(
  eventId: string,
  deps: StripeWebhookProcessorDeps,
): Promise<ProcessAttemptResult> {
  let opened: OpenedDb | undefined;
  let claim: StripeWebhookClaim | null = null;
  const now = deps.now ?? (() => new Date());

  try {
    opened = (deps.openDb ?? openDb)(deps.env);
    if (!canTakePayments(opened.backend)) return { state: 'not_claimed' };

    const leaseToken = deps.newLeaseToken ? deps.newLeaseToken() : crypto.randomUUID();
    claim = await claimStripeEvent(
      opened.db,
      eventId,
      now(),
      leaseToken,
    );
    if (!claim) return { state: 'not_claimed' };

    const deadline = now().getTime() + STRIPE_ATTEMPT_MS;
    const checkpoint = async () => {
      const checkedAt = now();
      if (
        checkedAt.getTime() >= deadline
        || !(await assertStripeLease(opened!.db, eventId, claim!.leaseToken, checkedAt))
      ) {
        throw Object.assign(new Error('stripe_attempt_lease_lost'), { code: 'stripe_attempt_lease_lost' });
      }
    };

    const event = JSON.parse(claim.payloadJson) as Record<string, unknown>;
    await checkpoint();
    const result = await (deps.dispatch ?? handleStripeEvent)({
      db: opened.db,
      env: deps.env,
      fetcher: deps.fetcher,
      checkpoint,
      onWaitlistPromoted: (ids) => mailPromoted(deps.env, opened!.db, ids),
      // A paid registration's confirmation (with a fresh manage link). Imported lazily so
      // the mail runtime loads only when a registration is actually confirmed.
      onRegistrationConfirmed: async (registrationId) => {
        const { sendConfirmation } = await import('./regNotify');
        await sendConfirmation(deps.env as never, opened!.db, registrationId);
      },
      onRegistrationWithoutPlace: async (registrationId, reason) => {
        const { sendCancellation } = await import('./regNotify');
        await sendCancellation(deps.env as never, opened!.db, registrationId, { reason });
      },
    }, event);
    await checkpoint();
    const finalized = await finishStripeDispatch(opened.db, claim, result, now());
    if (!finalized) {
      throw Object.assign(new Error('stripe_attempt_lease_lost'), { code: 'stripe_attempt_lease_lost' });
    }
    return result;
  } catch (error) {
    if (opened && claim) {
      try {
        const failedAt = now();
        if (await assertStripeLease(opened.db, claim.eventId, claim.leaseToken, failedAt)) {
          await recordClaimErrorWhenOwned(opened.db, claim, error, failedAt, processorSecrets(deps.env));
        }
      } catch {
        // The still-processing lease is the durable recovery path when the DB is
        // unavailable. A successor may reclaim it after the ten-minute lease.
      }
    }
    return { state: 'failed' };
  } finally {
    if (opened) {
      try {
        await opened.end();
      } catch {
        // Closing must never replace the durable processing result.
      }
    }
  }
}

export interface StripeWebhookDrainDeps extends StripeWebhookProcessorDeps {
  process?: typeof processStripeWebhookEvent;
  limit?: number;
}

/** List a bounded pass with one client, close it, then process sequentially. */
export async function drainStripeWebhookInbox(
  deps: StripeWebhookDrainDeps,
): Promise<ProcessAttemptResult[]> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now();
  const deadline = startedAt.getTime() + STRIPE_ATTEMPT_MS;
  let opened: OpenedDb | undefined;
  let eventIds: string[] = [];

  try {
    opened = (deps.openDb ?? openDb)(deps.env);
    if (!canTakePayments(opened.backend)) return [];
    const limit = Number.isSafeInteger(deps.limit) && (deps.limit as number) > 0
      ? Math.min(deps.limit as number, 25)
      : STRIPE_DRAIN_LIMIT;
    eventIds = await listDueStripeEventIds(opened.db, startedAt, limit);
  } finally {
    if (opened) {
      // A failed close means the listing client may still own resources. Abort
      // the pass rather than opening per-event clients alongside it.
      await opened.end();
    }
  }

  const process = deps.process ?? processStripeWebhookEvent;
  const results: ProcessAttemptResult[] = [];
  const { process: _process, ...processorDeps } = deps;
  for (const eventId of eventIds) {
    if (now().getTime() >= deadline) break;
    results.push(await process(eventId, processorDeps));
  }
  return results;
}

export interface StripeWebhookAdminServiceDeps extends StripeWebhookProcessorDeps {
  replay?: typeof queueStripeEventReplay;
  dismiss?: typeof dismissStoredStripeEvent;
  process?: typeof processStripeWebhookEvent;
}

function validAdminEventId(eventId: string): boolean {
  return typeof eventId === 'string'
    && eventId.length > 0
    && new TextEncoder().encode(eventId).byteLength <= 255
    && !/[\0-\x1f\x7f]/.test(eventId);
}

/** Queue an audited replay, close that client, then process through a fresh client and lease. */
export async function replayStripeWebhookEvent(
  eventId: string,
  actorId: number,
  deps: StripeWebhookAdminServiceDeps,
): Promise<ProcessAttemptResult> {
  if (stripeConfiguredMode(deps.env) === null || !validAdminEventId(eventId) || !Number.isSafeInteger(actorId) || actorId <= 0) {
    return { state: 'not_claimed' };
  }
  const opened = (deps.openDb ?? openDb)(deps.env);
  let queued = false;
  try {
    if (!canTakePayments(opened.backend)) return { state: 'not_claimed' };
    queued = await (deps.replay ?? queueStripeEventReplay)(
      opened.db,
      eventId,
      actorId,
      (deps.now ?? (() => new Date()))(),
    );
  } finally {
    await opened.end();
  }
  if (!queued) return { state: 'not_claimed' };
  return (deps.process ?? processStripeWebhookEvent)(eventId, deps);
}

export async function dismissStripeWebhookEvent(
  eventId: string,
  actorId: number,
  deps: StripeWebhookAdminServiceDeps,
): Promise<{ state: 'dismissed' | 'not_dismissed' }> {
  if (!validAdminEventId(eventId) || !Number.isSafeInteger(actorId) || actorId <= 0) {
    return { state: 'not_dismissed' };
  }
  const opened = (deps.openDb ?? openDb)(deps.env);
  try {
    if (!canTakePayments(opened.backend)) return { state: 'not_dismissed' };
    const dismissed = await (deps.dismiss ?? dismissStoredStripeEvent)(
      opened.db,
      eventId,
      actorId,
      (deps.now ?? (() => new Date()))(),
    );
    return { state: dismissed ? 'dismissed' : 'not_dismissed' };
  } finally {
    await opened.end();
  }
}
