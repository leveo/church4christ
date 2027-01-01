import type { AppDb } from './appDb';
import { openDb, type DbEnv } from './dbProvider';

export type IdentityDeliveryContext = {
  waitUntil(promise: Promise<unknown>): void;
};

/**
 * An error as one word for the log: its database or driver code, one of our own error names,
 * or its class. Never the text of a foreign message, which can quote an address.
 */
export function deliveryErrorLabel(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown';
  const { code } = error as { code?: unknown };
  if (typeof code === 'string' && /^[A-Z0-9_]{1,64}$/u.test(code)) return code;
  return /^[a-z0-9]+(?:_[a-z0-9]+)+$/u.test(error.message) ? error.message : error.name;
}

/**
 * Schedules both real delivery and existence-neutral no-op work identically.
 *
 * The delivery opens its own database client and closes it when the work is done, because the
 * client of the request closes with the response. The response never waits for a delivery.
 */
export function scheduleIdentityDelivery(
  context: IdentityDeliveryContext | null | undefined,
  env: DbEnv,
  deliver: (db: AppDb) => Promise<boolean>,
): Promise<boolean> {
  const scheduled = Promise.resolve().then(async () => {
    const { db, end } = openDb(env);
    try {
      return await deliver(db);
    } finally {
      await end();
    }
  }).catch((error) => {
    // For operators only; the visitor's page is the same either way.
    console.error(JSON.stringify({ event: 'identity_delivery_failed', error: deliveryErrorLabel(error) }));
    return false;
  });
  if (!context?.waitUntil) return scheduled;
  try {
    context.waitUntil(scheduled);
  } catch {
    // A closed context cannot keep background work alive, so the caller awaits
    // the same handled delivery instead of reporting a false scheduled state.
    return scheduled;
  }
  return Promise.resolve(true);
}
