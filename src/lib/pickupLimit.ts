// Slows down guessing of pickup codes at the kiosk. Wrong codes are counted in the
// ten-minute windows of the shared public limiter table: per household and connection,
// and per household over all connections. A pause never reaches another family, and
// staff checkout does not use it.
import { campusIdForDatabase } from './campusScope';
import type { AppDb } from './appDb';
import { clockParts, keyedHash } from './newcomerHttp';

/** Wrong codes accepted for one household and connection in ten minutes. */
export const PICKUP_TRIES = 10;

/**
 * Wrong codes accepted for one household in ten minutes, whatever connections they
 * come from. One connection stops at PICKUP_TRIES, so a stranger needs five of them to
 * pause a family. On IPv6 that is a small hurdle: each /64 counts as a connection, and one
 * home line can have many of them. Staff checkout is not affected. Fifty tries reach one of
 * the 923,521 codes with a chance of about 1 in 18,000 per window, however many addresses
 * somebody has.
 */
export const HOUSEHOLD_TRIES = 50;

/** One bucket per IPv4 address or IPv6 /64. A device picks addresses within its /64, but a line can have several. */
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
 * Count one try in the current ten-minute window of the shared limiter table, or in the
 * current full hour with `hourly`, or the current day (UTC) with `daily`. Returns null when `limit` is used up, otherwise a function
 * that gives the try back.
 */
export async function takeTry(
  db: AppDb,
  input: { secret: string; scope: Array<string | number>; limit: number; hourly?: boolean; daily?: boolean; now?: string },
): Promise<(() => Promise<void>) | null> {
  const clock = clockParts(input.now);
  if (!clock) throw new Error('invalid_time');
  if (input.hourly || input.daily) {
    // The table wants the end 48 hours after the start, so both move to the start of the hour or day.
    const start = (time: string) => (input.daily ? `${time.slice(0, 11)}00:00:00` : `${time.slice(0, 14)}00:00`);
    clock.window = start(clock.window);
    clock.expires = start(clock.expires);
  }
  const bucket = await keyedHash(input.secret, input.scope.join('\0'));
  // The table does not store zero, so a row holds one more than the tries in use. A
  // first try can then be given back too, in one statement that needs no lock.
  // The guarded update keeps a full bucket at the limit however many requests follow.
  const taken = await db.prepare(`INSERT INTO newcomer_rate_limits (bucket_hash,window_start,attempts,expires_at)
    VALUES (?,?,2,?)
    ON CONFLICT(bucket_hash,window_start) DO UPDATE SET attempts=newcomer_rate_limits.attempts+1
      WHERE newcomer_rate_limits.attempts < ?
    RETURNING attempts`).bind(bucket, clock.window, clock.expires, input.limit + 1).first<{ attempts: number }>();
  // Housekeeping must not get in the way of the try.
  if (taken?.attempts === 2) {
    await db.prepare('DELETE FROM newcomer_rate_limits WHERE expires_at<=?').bind(clock.now).run().catch(() => undefined);
  }
  if (!taken) return null;
  return async () => {
    await db.prepare(`UPDATE newcomer_rate_limits SET attempts=attempts-1
      WHERE bucket_hash=? AND window_start=? AND attempts>1`).bind(bucket, clock.window).run().catch(() => undefined);
  };
}

/**
 * Take one try before the code is compared, so requests sent together cannot pass
 * the limits. Returns null when none is left, otherwise a function that gives the
 * try back after a correct code. `secret` is the kiosk token: every kiosk has one,
 * so pickup never depends on an optional deployment secret.
 */
export async function takePickupTry(
  db: AppDb,
  input: { secret: string; householdId: number; address: string | null; now?: string },
): Promise<(() => Promise<void>) | null> {
  const take = (scope: Array<string | number>, limit: number) =>
    takeTry(db, { secret: input.secret, scope, limit, now: input.now });
  // The connection comes first: one that is paused must not use up the family's total.
  const household = [campusIdForDatabase(db) ?? '', input.householdId];
  const connectionTry = await take(['pickup', ...household, connection(input.address)], PICKUP_TRIES);
  if (!connectionTry) return null;
  const householdTry = await take(['pickup-household', ...household], HOUSEHOLD_TRIES);
  if (!householdTry) {
    await connectionTry();
    return null;
  }
  return async () => { await connectionTry(); await householdTry(); };
}
