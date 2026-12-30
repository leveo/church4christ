// Slows down guessing of pickup codes at the kiosk. Wrong codes are counted per
// household and connection in the ten-minute windows of the shared public limiter
// table, so a pause never reaches another family, or the same family elsewhere.
// Staff checkout does not use it.
import { campusIdForDatabase } from './campusScope';
import type { AppDb } from './appDb';
import { clockParts, keyedHash } from './newcomerHttp';

/** Wrong codes accepted for one household and connection in ten minutes. */
export const PICKUP_TRIES = 10;

/** One bucket per IPv4 address or IPv6 /64, the range a single device can pick from. */
function connection(address: string | null): string {
  const value = (address ?? '').trim().toLowerCase();
  if (!value || value.length > 64 || /[^0-9a-f:.]/.test(value)) return 'unknown';
  if (!value.includes(':')) return value;
  const [head, tail] = value.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left
    : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return groups.slice(0, 4).map(group => group.replace(/^0+(?=.)/, '')).join(':');
}

/**
 * Take one try before the code is compared, so requests sent together cannot pass
 * the limit. Returns null when none is left, otherwise a function that gives the
 * try back after a correct code. `secret` is the kiosk token: every kiosk has one,
 * so pickup never depends on an optional deployment secret.
 */
export async function takePickupTry(
  db: AppDb,
  input: { secret: string; householdId: number; address: string | null; now?: string },
): Promise<(() => Promise<void>) | null> {
  const clock = clockParts(input.now);
  if (!clock) throw new Error('invalid_time');
  const bucket = await keyedHash(input.secret,
    ['pickup', campusIdForDatabase(db), input.householdId, connection(input.address)].join('\0'));
  // The table does not store zero, so a row holds one more than the tries in use. A
  // first try can then be given back too, in one statement that needs no lock.
  // The guarded update keeps a full bucket at the limit however many requests follow.
  const taken = await db.prepare(`INSERT INTO newcomer_rate_limits (bucket_hash,window_start,attempts,expires_at)
    VALUES (?,?,2,?)
    ON CONFLICT(bucket_hash,window_start) DO UPDATE SET attempts=newcomer_rate_limits.attempts+1
      WHERE newcomer_rate_limits.attempts < ?
    RETURNING attempts`).bind(bucket, clock.window, clock.expires, PICKUP_TRIES + 1).first<{ attempts: number }>();
  // Housekeeping must not get in the way of a pickup.
  if (taken?.attempts === 2) {
    await db.prepare('DELETE FROM newcomer_rate_limits WHERE expires_at<=?').bind(clock.now).run().catch(() => undefined);
  }
  if (!taken) return null;
  return async () => {
    await db.prepare(`UPDATE newcomer_rate_limits SET attempts=attempts-1
      WHERE bucket_hash=? AND window_start=? AND attempts>1`).bind(bucket, clock.window).run().catch(() => undefined);
  };
}
