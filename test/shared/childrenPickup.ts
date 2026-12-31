// Children's check-in with and without pickup recording, and visits that pass
// midnight. Runs on D1 (test/checkinDb.test.ts) and PostgreSQL (test/pg).
import { expect, vi } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import {
  checkInChildren, checkOutChild, getHouseholdForKiosk, pickupComplete, staffCheckOut,
  todayRoster, unusedCodes, weeklyStats, yesterdayRoster,
} from '../../src/lib/checkinDb';
import type { DbBackend } from '../../src/lib/dbProvider';
import { getPickupSetting, pickupWindow, setPickupRecorded } from '../../src/lib/pickupSetting';

const DAY = '2027-06-12';
const NEXT = '2027-06-13';

async function setup(raw: AppDb, backend: DbBackend, id: number) {
  const db = scopeDatabase(raw, 1);
  await raw.batch([
    raw.prepare("INSERT INTO households (id, name) VALUES (?, 'Fir')").bind(id),
    raw.prepare("INSERT INTO checkin_events (id, name) VALUES (?, 'Morning'), (?, 'Evening')").bind(id, id + 1),
    raw.prepare("INSERT INTO household_members (id, household_id, display_name, role) VALUES (?, ?, 'Cone', 'child')").bind(id, id),
  ]);
  const admit = (date: string, eventId: number, options: Partial<Parameters<typeof checkInChildren>[1]> = {}) =>
    checkInChildren(db, { date, eventId, householdId: id, memberIds: [id], ...options }, backend);
  const rows = async () => (await raw.prepare('SELECT * FROM checkins WHERE household_member_id = ? ORDER BY id').bind(id)
    .all<{ id: number; security_code: string; checkin_date: string; checked_in_at: string; checked_out_at: string | null }>()).results;
  const checkedInAt = (row: number, time: string) =>
    raw.prepare('UPDATE checkins SET checked_in_at = ? WHERE id = ?').bind(time, row).run();
  return { db, admit, rows, checkedInAt, visit: { householdId: id } };
}

export async function checkInOnly(raw: AppDb, backend: DbBackend) {
  const { db, admit, rows, checkedInAt, visit } = await setup(raw, backend, 401);
  const off = { recordPickup: false };
  expect(await admit(DAY, 401, off)).toEqual({ code: null, checkedIn: ['Cone'], skipped: [] });
  // The same event again adds nothing, the next event and the next day always work.
  const first = await rows();
  expect(await admit(DAY, 401, off)).toEqual({ code: null, checkedIn: [], skipped: [401] });
  expect(await rows()).toEqual(first);
  expect((await admit(DAY, 402, off)).checkedIn).toEqual(['Cone']);
  expect((await admit(NEXT, 401, off)).checkedIn).toEqual(['Cone']);
  expect(await rows()).toHaveLength(3);
  expect((await rows()).map(row => row.security_code)).toEqual(['', '', '']);

  // A visit without a code is never waiting for pickup and nothing can close it.
  const [row] = await rows();
  const roster = await todayRoster(db, DAY);
  expect(roster.map(entry => entry.eventName)).toEqual(['Morning', 'Evening']);
  for (const code of ['', ' ', 'AAAA']) expect(await checkOutChild(db, { ...visit, date: DAY, checkinId: row.id, code })).toBe(false);
  expect(await staffCheckOut(db, roster[0])).toBe(false);
  const night = pickupWindow(NEXT, '', new Date('2027-06-13T06:00:00Z'));
  await checkedInAt(row.id, '2027-06-13 04:30:00');
  expect(await unusedCodes(db, night)).toEqual([]);
  expect(await yesterdayRoster(db, night)).toEqual([]);
  expect((await getHouseholdForKiosk(db, 401, DAY))!.children[0].checkins.map(entry => entry.waiting)).toEqual([false, false]);
  // Turning recording on does not make those visits block a check-in with a code.
  expect((await admit(NEXT, 402, { window: night })).code).toMatch(/^[A-Z2-9]{4}$/);
  // At the same event the first visit stays as it is.
  expect(await admit(DAY, 401)).toEqual({ code: null, checkedIn: [], skipped: [401] });

  // Counts do not depend on pickup.
  const stats = await weeklyStats(db, { today: NEXT });
  expect(stats.byEvent.filter(event => ['Morning', 'Evening'].includes(event.name)).flatMap(event => event.counts)
    .reduce((sum, n) => sum + n, 0)).toBe(4);
}

export async function openVisitsDoNotBlock(raw: AppDb, backend: DbBackend) {
  const { db, admit, rows, visit } = await setup(raw, backend, 411);
  const code = (await admit(DAY, 411)).code!;
  expect(await admit(DAY, 412)).toMatchObject({ code: null, skipped: [411] });
  const before = await rows();
  expect(await admit(DAY, 412, { recordPickup: false })).toEqual({ code: null, checkedIn: ['Cone'], skipped: [] });
  expect(await admit(DAY, 411, { recordPickup: false })).toMatchObject({ checkedIn: [], skipped: [411] });
  expect((await rows())[0]).toEqual(before[0]);
  expect((await unusedCodes(db, pickupWindow(DAY))).map(row => row.securityCode)).toEqual([code]);
  // After a pickup, only a page that shows that pickup starts a new visit.
  expect(await checkOutChild(db, { ...visit, date: DAY, checkinId: before[0].id, code })).toBe(true);
  const closed = (await rows())[0];
  const back = (time?: string) => admit(DAY, 411, { recordPickup: false, pickups: time ? new Map([[411, time]]) : undefined });
  for (const old of [undefined, '2027-06-12 09:00:00']) {
    expect(await back(old)).toEqual({ code: null, checkedIn: [], skipped: [411] });
  }
  expect((await rows())[0]).toEqual(closed);
  // Two devices show the same pickup and send it together: one new visit.
  const both = await Promise.all([back(closed.checked_out_at!), back(closed.checked_out_at!)]);
  expect(both.map(result => result.checkedIn.length).sort()).toEqual([0, 1]);
  expect(both.map(result => result.code)).toEqual([null, null]);
  const present = (await rows())[0];
  expect(present).toMatchObject({ id: closed.id, security_code: '', checked_out_at: null });
  expect(await rows()).toHaveLength(2);
  // The used code and the old pickup page mean nothing for the new visit.
  expect(await checkOutChild(db, { ...visit, date: DAY, checkinId: closed.id, code })).toBe(false);
  expect(await pickupComplete(db, { ...visit, date: DAY, checkinId: closed.id })).toBe(false);
  // With recording on again the child is still listed as present, and the old page changes nothing.
  expect(await admit(DAY, 411, { pickups: new Map([[411, closed.checked_out_at!]]) })).toMatchObject({ code: null, skipped: [411] });
  expect((await rows())[0]).toEqual(present);
  expect((await todayRoster(db, DAY)).find(row => row.checkinId === closed.id)).toMatchObject({ securityCode: '', checkedOutAt: null });
}

// PostgreSQL keeps the rows of earlier tests, so each case has its own dates.
const SAT = '2027-08-14';
const SUN = '2027-08-15';

export async function overnightVisit(raw: AppDb, backend: DbBackend) {
  const { db, admit, rows, checkedInAt, visit } = await setup(raw, backend, 421);
  // 23:30 US Central. The windows are twelve hours later to the second, and one second on.
  const code = (await admit(SAT, 421)).code!;
  const [row] = await rows();
  await checkedInAt(row.id, '2027-08-15 04:30:00');
  const at = (time: string, since = '') => pickupWindow(SUN, since, new Date(time));
  const inside = at('2027-08-15T16:30:00Z');
  const after = at('2027-08-15T16:30:01Z');
  const pickup = { ...visit, date: SUN, checkinId: row.id };

  // Still present: shown as yesterday's visit, and no second check-in at any event.
  const child = async (window: typeof inside) => (await getHouseholdForKiosk(db, 421, SUN, window))!.children[0].checkins;
  expect(await child(inside)).toEqual([
    { checkinId: row.id, eventId: 421, eventName: 'Morning', date: SAT, checkedOutAt: null, waiting: true },
  ]);
  for (const event of [421, 422]) {
    expect(await admit(SUN, event, { window: inside })).toEqual({ code: null, checkedIn: [], skipped: [421] });
  }
  expect(await yesterdayRoster(db, inside)).toMatchObject([{ checkinId: row.id, securityCode: code }]);
  for (const wrong of [
    { ...pickup, code: code === 'AAAA' ? 'BBBB' : 'AAAA' },
    { ...pickup, code, householdId: 422 },
  ]) expect(await checkOutChild(db, { ...wrong, window: inside })).toBe(false);
  expect(await checkOutChild(scopeDatabase(raw, 2), { ...pickup, code, window: inside })).toBe(false);

  // Later only staff can finish it, and the child can start a new visit.
  expect(await child(after)).toEqual([]);
  expect(await checkOutChild(db, { ...pickup, code, window: after })).toBe(false);
  expect(await yesterdayRoster(db, after)).toHaveLength(1);
  expect(await yesterdayRoster(scopeDatabase(raw, 2), after)).toEqual([]);
  expect((await admit(SUN, 422, { window: after })).checkedIn).toEqual(['Cone']);
  await raw.prepare('DELETE FROM checkins WHERE household_member_id = 421 AND checkin_date = ?').bind(SUN).run();

  expect(await checkOutChild(db, { ...pickup, code, window: inside })).toBe(true);
  expect(await pickupComplete(db, { ...pickup, window: inside })).toBe(true);
  expect(await pickupComplete(db, { ...pickup, window: after })).toBe(false);
  expect(await yesterdayRoster(db, inside)).toEqual([]);

  // The new visit needs another code than the one that was just used.
  const index = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'.split('');
  let draw: number[] = [...code].map(char => index.indexOf(char));
  const random = vi.spyOn(crypto, 'getRandomValues').mockImplementation(((buf: Uint32Array) => {
    buf.set(draw.slice(0, buf.length));
    return buf;
  }) as typeof crypto.getRandomValues);
  try {
    expect(await admit(SUN, 421, { window: inside })).toEqual({ code: null, checkedIn: [], skipped: [421] });
    draw = draw.map(value => (value + 1) % index.length);
    expect((await admit(SUN, 421, { window: inside })).checkedIn).toEqual(['Cone']);
  } finally {
    random.mockRestore();
  }
  // The day of the first visit keeps it, also in the totals.
  expect((await rows()).map(entry => entry.checkin_date)).toEqual([SAT, SUN]);
  expect(await todayRoster(db, SAT)).toHaveLength(1);
}

const SAT2 = '2027-10-09';
const SUN2 = '2027-10-10';

export async function switchPickup(raw: AppDb, backend: DbBackend) {
  const { db, admit, rows, checkedInAt } = await setup(raw, backend, 431);
  try {
    expect(await getPickupSetting(raw)).toEqual({ recorded: true, since: '' });
    // Saving the current choice again changes nothing.
    expect(await setPickupRecorded(raw, true, new Date('2027-10-01T00:00:00Z'))).toBe(false);
    expect(await getPickupSetting(raw)).toEqual({ recorded: true, since: '' });

    // Left open on Saturday morning and Saturday evening, then switched off and on.
    await admit(SAT2, 431);
    const [morning] = await rows();
    await checkedInAt(morning.id, '2027-10-09 14:00:00');
    const sunday = new Date('2027-10-10T12:00:00Z');
    expect(await yesterdayRoster(db, pickupWindow(SUN2, '', sunday))).toHaveLength(1);
    expect(await setPickupRecorded(raw, false, new Date('2027-10-10T00:00:00Z'))).toBe(true);
    expect((await getPickupSetting(raw)).recorded).toBe(false);
    await setPickupRecorded(raw, true, new Date('2027-10-10T11:00:00Z'));
    const { recorded, since } = await getPickupSetting(raw);
    expect({ recorded, since }).toEqual({ recorded: true, since: '2027-10-10 11:00:00' });
    const window = pickupWindow(SUN2, since, sunday);
    // The kiosk refuses the old code for good, and staff still see the visit that day.
    expect(await yesterdayRoster(db, window)).toMatchObject([{ checkinId: morning.id, checkedOutAt: null }]);
    expect(await unusedCodes(db, window)).toEqual([]);
    expect(await checkOutChild(db, { householdId: 431, date: SUN2, checkinId: morning.id, code: morning.security_code, window })).toBe(false);

    // A code given out less than twelve hours ago keeps working after a short switch.
    await checkedInAt(morning.id, '2027-10-10 00:00:00');
    expect(await yesterdayRoster(db, window)).toHaveLength(1);
    expect(await admit(SUN2, 432, { window })).toMatchObject({ code: null, skipped: [431] });

    // The same holds within one day: the older open visit no longer counts.
    const late = pickupWindow(SAT2, '2027-10-10 03:00:00', new Date('2027-10-10T03:30:00Z'));
    await checkedInAt(morning.id, '2027-10-09 14:00:00');
    expect((await getHouseholdForKiosk(db, 431, SAT2, late))!.children[0].checkins[0].waiting).toBe(false);
    expect((await admit(SAT2, 432, { window: late })).checkedIn).toEqual(['Cone']);
  } finally {
    await raw.prepare("DELETE FROM settings WHERE key IN ('children.record_pickup', 'children.pickup_since')").run();
  }
}
