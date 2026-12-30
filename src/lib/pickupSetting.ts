// Whether the church records pickup (Children → Kiosk). One choice for the whole
// installation, so callers pass the unscoped database, as for languages.
//
// Every visit remembers how it was admitted: with a pickup code, or with an empty
// one when pickup was not recorded. Only a visit with a code can be waiting for
// pickup, so changing the setting never turns a check-in-only visit into a child
// who is still present.
import type { AppDb } from './appDb';
import { addDays, addMinutesToUtcSql, toUtcSql } from './dates';
import { getSettings, setSettings } from './settings';

export const RECORD_PICKUP_KEY = 'children.record_pickup';
/** When pickup recording was last turned back on (UTC). Absent when it was never off. */
export const PICKUP_SINCE_KEY = 'children.pickup_since';

export interface PickupSetting {
  recorded: boolean;
  since: string;
}

/** Recorded unless an administrator turned it off, so an update changes nothing. */
export async function getPickupSetting(rawDb: AppDb): Promise<PickupSetting> {
  const rows = await getSettings(rawDb, [RECORD_PICKUP_KEY, PICKUP_SINCE_KEY]);
  return { recorded: rows[RECORD_PICKUP_KEY] !== '0', since: rows[PICKUP_SINCE_KEY] ?? '' };
}

/** Returns false when that was the choice already. */
export async function setPickupRecorded(rawDb: AppDb, recorded: boolean, now: Date = new Date()): Promise<boolean> {
  const current = await getPickupSetting(rawDb);
  if (current.recorded === recorded) return false;
  await setSettings(rawDb, recorded
    ? { [RECORD_PICKUP_KEY]: '1', [PICKUP_SINCE_KEY]: toUtcSql(now) }
    : { [RECORD_PICKUP_KEY]: '0' });
  return true;
}

/** An open visit still counts as present for this long after check-in, also past midnight. */
export const PRESENT_HOURS = 12;

/** The visits that can be waiting for pickup on one service day. */
export interface PickupWindow {
  date: string;
  previous: string;
  /** Visits of the previous day count from this check-in time on. */
  cutoff: string;
  /** Earlier visits were left open before pickup recording was turned back on. */
  floor: string;
}

export function pickupWindow(date: string, since = '', now: Date = new Date()): PickupWindow {
  const cutoff = addMinutesToUtcSql(toUtcSql(now), -PRESENT_HOURS * 60);
  return { date, previous: addDays(date, -1), cutoff, floor: since < cutoff ? since : cutoff };
}
