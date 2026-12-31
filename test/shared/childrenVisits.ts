import type { DbBackend } from '../../src/lib/dbProvider';
import { expect, vi } from 'vitest';
import { utcToDatetimeLocal } from '../../src/lib/dates';
import type { AppDb } from '../../src/lib/appDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { checkInChildren, checkOutChild, pickupComplete, getHouseholdForKiosk, staffCheckOut, todayRoster } from '../../src/lib/checkinDb';

export async function familyVisits(raw: AppDb, backend: DbBackend) {
  const db = scopeDatabase(raw, 1);
  const date = '2027-04-11';
  const visit = { householdId: 91, eventId: 91, date };
  await raw.batch([
    raw.prepare("INSERT INTO households (id, name) VALUES (91, 'Oak')"),
    raw.prepare("INSERT INTO checkin_events (id, name) VALUES (91, 'Garden')"),
    ...[91, 92, 93].map(id => raw.prepare(
      "INSERT INTO household_members (id, household_id, display_name, role) VALUES (?, 91, ?, 'child')",
    ).bind(id, 'Child ' + id)),
  ]);
  const admit = (memberIds: number[], pickups?: Map<number, string>) =>
    checkInChildren(db, { ...visit, memberIds, pickups }, backend);
  const roster = () => todayRoster(db, date);
  // Exercise distinct draws without assuming random codes never coincide.
  let draw = 0;
  const random = vi.spyOn(crypto, 'getRandomValues').mockImplementation(((buf: Uint32Array) =>
    buf.fill(draw++)) as typeof crypto.getRandomValues);
  const [first, second] = await (async () => {
    try {
      return [await admit([91]), await admit([92])];
    } finally {
      random.mockRestore();
    }
  })();
  expect(first.code).toBeTruthy();
  expect(second.code).toBeTruthy();
  expect(first.code).not.toBe(second.code);
  const before = await roster();
  expect(await admit([91, 92])).toEqual({ code: null, checkedIn: [], skipped: [91, 92] });
  expect(await roster()).toEqual(before);
  const pickup = { ...visit, checkinId: before[0].checkinId, code: first.code! };
  expect(await checkOutChild(db, { ...pickup, code: second.code! })).toBe(false);
  expect(await checkOutChild(db, { ...pickup, date: '2027-04-10' })).toBe(false);
  expect(await checkOutChild(db, { ...pickup, householdId: 92 })).toBe(false);
  expect(await checkOutChild(scopeDatabase(raw, 2), pickup)).toBe(false);
  expect(await checkOutChild(raw, pickup)).toBe(false);
  await expect(checkInChildren(raw, { ...visit, memberIds: [93] }, backend)).rejects.toThrow('campus_required');
  expect(await roster()).toEqual(before);
  expect(await checkOutChild(db, pickup)).toBe(true);
  const after = await roster();
  expect(await pickupComplete(db, pickup)).toBe(true);
  expect(await checkOutChild(db, { ...pickup, code: second.code! })).toBe(false);
  expect(await pickupComplete(db, { ...pickup, date: '2027-04-10' })).toBe(false);
  expect(await pickupComplete(db, { ...pickup, householdId: 92 })).toBe(false);
  expect(await pickupComplete(scopeDatabase(raw, 2), pickup)).toBe(false);
  expect(await pickupComplete(raw, pickup)).toBe(false);
  expect((await admit([91])).code).toBeNull();
  expect(await roster()).toEqual(after);
  const picker = await getHouseholdForKiosk(db, 91, date);
  const version = picker!.children[0].checkins[0];
  expect(version).not.toHaveProperty('securityCode');
  const timestamp = version.checkedOutAt!;
  expect(timestamp).toMatch(/\.\d{13}$/);
  expect(utcToDatetimeLocal(timestamp, 'UTC')).toBe(timestamp.slice(0, 16).replace(' ', 'T'));
  const parsed = await db.prepare('SELECT datetime(checked_out_at) AS stamp, date(checked_out_at) AS day FROM checkins WHERE id = ?')
    .bind(pickup.checkinId).first();
  expect(parsed).toEqual({ stamp: timestamp.slice(0, 19), day: timestamp.slice(0, 10) });
  const seen = new Map([[91, version.checkedOutAt!]]);
  const mixed = await admit([91, 92, 93], seen);
  expect(mixed.checkedIn).toEqual(['Child 91', 'Child 93']);
  expect(mixed.skipped).toEqual([92]);
  expect(mixed.code).toBeTruthy();
  expect(mixed.code).not.toBe(first.code);
  expect(await pickupComplete(db, pickup)).toBe(false);
  const current = await roster();
  expect(current.find(row => row.childName === 'Child 92')).toEqual(before[1]);
  for (const name of mixed.checkedIn) {
    expect(current.find(row => row.childName === name)).toMatchObject({ securityCode: mixed.code, checkedOutAt: null });
  }
  expect(await checkOutChild(db, pickup)).toBe(false);
  // The row now holds the return visit, so the entry from the first visit is over.
  expect(await staffCheckOut(db, before[0])).toBe(false);
  expect(await roster()).toEqual(current);
  const open = current.find(row => row.checkinId === pickup.checkinId)!;
  expect(await staffCheckOut(db, { ...open, checkedInAt: '2027-04-11 00:00:00' })).toBe(false);
  expect(await staffCheckOut(scopeDatabase(raw, 2), open)).toBe(false);
  expect(await staffCheckOut(db, open)).toBe(true);
  const released = await roster();
  // A second click finds the visit closed and changes nothing.
  expect(await staffCheckOut(db, open)).toBe(true);
  expect(await staffCheckOut(scopeDatabase(raw, 2), open)).toBe(false);
  // An entry from another visit is still out of date, whatever became of this one.
  for (const entry of [before[0], { ...open, securityCode: 'AAAA' }, { ...open, checkedInAt: '2027-04-11 00:00:00' }]) {
    expect(await staffCheckOut(db, entry)).toBe(false);
  }
  expect(await roster()).toEqual(released);
  expect((await admit([91], seen)).code).toBeNull();
  // An entry offered under another creation time belongs to a removed member.
  const latest = new Map([[91, released.find(row => row.checkinId === pickup.checkinId)!.checkedOutAt!]]);
  for (const created of [new Map([[91, '2001-01-01 00:00:00']]), new Map<number, string>()]) {
    expect(await checkInChildren(db, { ...visit, memberIds: [91], pickups: latest, created }, backend))
      .toEqual({ code: null, checkedIn: [], skipped: [91] });
  }
  expect(await roster()).toEqual(released);
  expect(await checkOutChild(db, { ...pickup, checkinId: before[1].checkinId, code: second.code! })).toBe(true);
  const legacy = '2027-04-11 09:15:00';
  await db.prepare('UPDATE checkins SET checked_out_at = ? WHERE id = ?').bind(legacy, pickup.checkinId).run();
  expect((await admit([91], new Map([[91, legacy]]))).checkedIn).toEqual(['Child 91']);
}

export async function familyBatch(raw: AppDb, backend: DbBackend) {
  const db = scopeDatabase(raw, 1);
  const date = '2027-05-09';
  await raw.batch([
    raw.prepare("INSERT INTO campuses (id, slug, name) VALUES (98, 'garden', 'Garden')"),
    raw.prepare("INSERT INTO households (id, name) VALUES (98, 'Pine')"),
    raw.prepare("INSERT INTO checkin_events (id, name) VALUES (98, 'Garden')"),
    ...[98, 99].map(id => raw.prepare(
      "INSERT INTO household_members (id, household_id, display_name, role) VALUES (?, 98, ?, 'child')",
    ).bind(id, 'Child ' + id)),
    raw.prepare(`INSERT INTO checkins (campus_id, event_id, household_id, household_member_id, child_name, security_code, checkin_date)
                 VALUES (98, 98, 98, 99, 'Child 99', 'AB24', ?)`).bind(date),
  ]);
  const all = () => raw.prepare('SELECT * FROM checkins WHERE event_id = 98').all();
  const before = await all();
  await expect(checkInChildren(db, { date, eventId: 98, householdId: 98, memberIds: [98, 99] }, backend)).rejects.toThrow();
  expect((await all()).results).toEqual(before.results);
  await raw.prepare("INSERT INTO households (id, name) VALUES (99, 'Maple')").run();
  await raw.prepare('UPDATE checkins SET campus_id = 1, household_id = 99 WHERE event_id = 98').run();
  const moved = await all();
  await expect(checkInChildren(db, { date, eventId: 98, householdId: 98, memberIds: [98, 99] }, backend)).rejects.toThrow();
  expect((await all()).results).toEqual(moved.results);
}

export async function returnVisit(raw: AppDb, backend: DbBackend, otherEvent: boolean) {
  const db = scopeDatabase(raw, 1);
  const id = otherEvent ? 204 : 201;
  const date = '2027-05-09';
  await raw.batch([
    raw.prepare("INSERT INTO households (id, name) VALUES (?, 'Pine')").bind(id),
    raw.prepare("INSERT INTO checkin_events (id, name) VALUES (?, 'Morning'), (?, 'Afternoon')").bind(id, id + 1),
    raw.prepare("INSERT INTO household_members (id, household_id, display_name, role) VALUES (?, ?, 'Leaf', 'child')").bind(id, id),
  ]);
  const rows = async () => (await raw.prepare('SELECT * FROM checkins WHERE household_member_id = ?')
    .bind(id).all<{ id: number; checked_out_at: string }>()).results;
  let draw = 0;
  const random = vi.spyOn(crypto, 'getRandomValues').mockImplementation(((buf: Uint32Array) =>
    buf.fill(draw)) as typeof crypto.getRandomValues);
  try {
    const first = { date, memberIds: [id], householdId: id, eventId: id };
    expect((await checkInChildren(db, first, backend)).code).toBe('AAAA');
    expect(await checkOutChild(db, { ...first, checkinId: (await rows())[0].id, code: 'AAAA' })).toBe(true);
    const before = await rows();
    const time = before[0].checked_out_at;
    expect(time).toBeTruthy();
    const visit = {
      ...first, eventId: otherEvent ? id + 1 : id,
      pickups: new Map([[id, time]]),
      otherPickups: new Map([[id, new Map([[id, time]])]]),
    };
    expect(await checkInChildren(db, visit, backend)).toEqual({ code: null, checkedIn: [], skipped: [id] });
    expect(await rows()).toEqual(before);
    draw = 1;
    expect(await checkInChildren(db, visit, backend)).toEqual({ code: 'BBBB', checkedIn: ['Leaf'], skipped: [] });
  } finally {
    random.mockRestore();
  }
}
