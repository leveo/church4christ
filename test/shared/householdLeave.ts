// The last adult who leaves a household closes it in one step. Runs on D1
// (test/householdDb.test.ts) and PostgreSQL (test/pg/householdDb.test.ts).
import { expect } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { checkInChildren, staffCheckOut, todayRoster } from '../../src/lib/checkinDb';
import type { DbBackend } from '../../src/lib/dbProvider';
import { getHouseholdForPerson, leaveHousehold } from '../../src/lib/householdDb';

export const LEAVE_DAY = '2027-08-15';

type Row = { id: number; person?: boolean; role?: 'adult' | 'child'; primary?: boolean };

/** Everything uses ids from `id` up: the household, its event, its members and their people. */
export async function leaving(raw: AppDb, backend: DbBackend, id: number, members: Row[]) {
  const db = scopeDatabase(raw, 1);
  await raw.batch([
    raw.prepare("INSERT INTO households (id, name) VALUES (?, 'Yew')").bind(id),
    raw.prepare("INSERT INTO checkin_events (id, name) VALUES (?, 'Yew Room')").bind(id),
    ...members.filter(row => row.person).map(row => raw.prepare("INSERT INTO people (id, display_name, email) VALUES (?, 'Yew', ?)")
      .bind(row.id, `yew${row.id}@example.com`)),
    ...members.map(row => raw.prepare(`INSERT INTO household_members (id, household_id, person_id, display_name, role, is_primary)
      VALUES (?, ?, ?, ?, ?, ?)`).bind(row.id, id, row.person ? row.id : null, `Yew ${row.id}`, row.role ?? 'child', row.primary ? 1 : 0)),
  ]);
  return {
    db,
    admit: (member: number) => checkInChildren(db, { date: LEAVE_DAY, eventId: id, householdId: id, memberIds: [member] }, backend),
    open: async () => await raw.prepare('SELECT deleted_at FROM households WHERE id = ?').bind(id).first('deleted_at') === null,
    left: async () => (await raw.prepare('SELECT id, person_id, is_primary FROM household_members WHERE household_id = ? ORDER BY id').bind(id)
      .all<{ id: number; person_id: number | null; is_primary: number }>()).results,
  };
}

export async function lastAdultLeaves(raw: AppDb, backend: DbBackend) {
  const { db, admit, open, left } = await leaving(raw, backend, 8100,
    [{ id: 8101, person: true, role: 'adult', primary: true }, { id: 8102 }, { id: 8103 }]);
  expect((await admit(8102)).checkedIn).toEqual(['Yew 8102']);
  // Another campus cannot close it.
  expect(await leaveHousehold(scopeDatabase(raw, 2), 8101)).toBe(false);
  expect(await open()).toBe(true);

  expect(await leaveHousehold(db, 8101)).toBe(true);
  expect(await open()).toBe(false);
  // The child with a visit keeps its row for the history, the other one is gone.
  expect(await left()).toEqual([{ id: 8102, person_id: null, is_primary: 0 }]);
  expect(await getHouseholdForPerson(db, 8101)).toBeNull();
  expect(await leaveHousehold(db, 8101)).toBe(false);
  // Staff can still finish the visit, and an old kiosk page cannot start another.
  const [row] = (await todayRoster(db, LEAVE_DAY)).filter(entry => entry.childName === 'Yew 8102');
  expect(await staffCheckOut(db, row)).toBe(true);
  const { checked_out_at } = (await raw.prepare('SELECT checked_out_at FROM checkins WHERE household_member_id = 8102').first<{ checked_out_at: string }>())!;
  const again = await checkInChildren(db, {
    date: LEAVE_DAY, eventId: 8100, householdId: 8100, memberIds: [8102], pickups: new Map([[8102, checked_out_at]]),
  }, backend);
  expect(again).toEqual({ code: null, checkedIn: [], skipped: [8102] });
}

export async function adultWithVisitsLeaves(raw: AppDb, backend: DbBackend) {
  // This adult was checked in as a child once. The person is free to join another household.
  const { db, admit, open, left } = await leaving(raw, backend, 8200, [{ id: 8201, person: true, role: 'child', primary: true }]);
  await admit(8201);
  await raw.prepare("UPDATE household_members SET role = 'adult' WHERE id = 8201").run();
  expect(await leaveHousehold(db, 8201)).toBe(true);
  expect(await open()).toBe(false);
  expect(await left()).toEqual([{ id: 8201, person_id: null, is_primary: 0 }]);
}

export async function othersStay(raw: AppDb, backend: DbBackend) {
  // An adult without an account and a teenager with one: a teenager who leaves, then the adult.
  const oak = await leaving(raw, backend, 8300, [
    { id: 8301, person: true, role: 'adult', primary: true }, { id: 8302, person: true, role: 'adult' },
    { id: 8303, person: true, role: 'child' }, { id: 8304 },
  ]);
  expect(await leaveHousehold(oak.db, 8301)).toBe(true);
  expect(await oak.open()).toBe(true);
  expect(await oak.left()).toEqual([
    { id: 8302, person_id: 8302, is_primary: 1 }, { id: 8303, person_id: 8303, is_primary: 0 }, { id: 8304, person_id: null, is_primary: 0 },
  ]);
  // The last adult leaves only children, also when one of them has an account.
  expect(await leaveHousehold(oak.db, 8302)).toBe(true);
  expect(await oak.open()).toBe(false);
  expect(await oak.left()).toEqual([]);

  const elm = await leaving(raw, backend, 8400, [
    { id: 8401, person: true, role: 'adult', primary: true }, { id: 8402, role: 'adult' },
    { id: 8403, person: true, role: 'child' }, { id: 8404, person: true, role: 'child' },
  ]);
  expect(await leaveHousehold(elm.db, 8403)).toBe(true);
  expect(await leaveHousehold(elm.db, 8401)).toBe(true);
  expect(await elm.open()).toBe(true);
  expect((await elm.left()).map(row => row.id)).toEqual([8402, 8404]);
  // Nobody with an account is left after this one, so an adult without one cannot keep it open.
  expect(await leaveHousehold(elm.db, 8404)).toBe(true);
  expect(await elm.open()).toBe(false);
  expect(await elm.left()).toEqual([]);

  // Teenagers who never had an adult here can leave one by one.
  const ivy = await leaving(raw, backend, 8450, [{ id: 8451, person: true }, { id: 8452, person: true }]);
  expect(await leaveHousehold(ivy.db, 8451)).toBe(true);
  expect(await ivy.open()).toBe(true);
  expect((await ivy.left()).map(row => row.id)).toEqual([8452]);
}

export async function failedLeaveChangesNothing(raw: AppDb, backend: DbBackend) {
  // A visit recorded at another campus is out of reach, so the last step fails.
  const { db, admit, open, left } = await leaving(raw, backend, 8500,
    [{ id: 8501, person: true, role: 'adult', primary: true }, { id: 8502 }]);
  await admit(8502);
  await raw.prepare("INSERT INTO campuses (id, slug, name) VALUES (85, 'far', 'Far')").run();
  await raw.prepare('UPDATE checkins SET campus_id = 85 WHERE household_member_id = 8502').run();
  const before = await left();
  await expect(leaveHousehold(db, 8501)).rejects.toThrow();
  expect(await open()).toBe(true);
  expect(await left()).toEqual(before);
}
