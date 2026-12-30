import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { checkInChildren } from '../../src/lib/checkinDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import {
  addDependent, leaveHousehold, linkPersonToHousehold, removeDependent, setMemberRole, setPrimary, unlinkPerson,
} from '../../src/lib/householdDb';
import { PgAdapter } from '../../src/lib/pgAdapter';
import {
  adultWithVisitsLeaves, closedHouseholdStaysClosed, deletedAdultKeepsHousehold, failedLeaveChangesNothing, LEAVE_DAY, lastAdultLeaves, leaving, othersStay, staffRemoveAdults,
} from '../shared/householdLeave';
import { hasPg, inFlight, pgClient } from './helpers';

describe.skipIf(!hasPg)('household contact changes (PostgreSQL)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  const clients = hasPg ? Array.from({ length: 6 }, () => pgClient()) : [];
  const household = 70;
  const members = [71, 72, 73, 74, 75, 76];

  beforeAll(async () => {
    await sql`INSERT INTO households (id, name) VALUES (${household}, 'Oak')`;
    await sql`INSERT INTO checkin_events (id, name) VALUES (70, 'Garden')`;
    for (const id of members.toReversed()) {
      await sql`INSERT INTO household_members (id, household_id, display_name, role)
        VALUES (${id}, ${household}, ${'Oak ' + id}, 'child')`;
    }
  });
  afterAll(async () => { await Promise.all([sql, ...clients].map(client => client?.end())); });

  const primaries = async () => (await sql`SELECT id FROM household_members
    WHERE household_id = ${household} AND is_primary = 1`).map(row => row.id);

  // The rows are stored newest id first, so an update that locks in table order
  // runs against writers that lock by id, such as a check-in.
  it('waits for a writer that already holds the first member', async () => {
    const pending = await sql.begin(async tx => {
      await tx`SELECT id FROM household_members WHERE id = ${members[0]} FOR UPDATE`;
      const change = inFlight(setPrimary(new PgAdapter(clients[0]), household, members[1]));
      await vi.waitFor(async () => {
        const waiting = await tx`SELECT DISTINCT waits.pid FROM pg_locks waits JOIN pg_locks held USING (pid)
          WHERE NOT waits.granted AND held.relation = 'household_members'::regclass
            AND held.database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
        expect(waiting).toHaveLength(1);
      }, { timeout: 3000 });
      await tx`SELECT id FROM household_members WHERE id = ${members[1]} FOR UPDATE`;
      return { change };
    });
    expect(await pending.change).toBe(true);
    expect(await primaries()).toEqual([members[1]]);
  });

  it.each([false, true])('settles on one contact when many changes arrive together (with a check-in: %s)', async withCheckin => {
    const dbs = clients.map(client => scopeDatabase(new PgAdapter(client), 1));
    const errors: string[] = [];
    for (let round = 0; round < 8; round++) {
      const results = await Promise.allSettled(dbs.map((db, i) => (withCheckin && i === 0
        ? checkInChildren(db, { eventId: 70, householdId: household, memberIds: members, date: `2027-01-${String(1 + round % 28).padStart(2, '0')}` }, 'supabase')
        : setPrimary(db, household, members[(round + i) % members.length]))));
      for (const result of results) if (result.status === 'rejected') errors.push(result.reason.code ?? String(result.reason));
    }
    expect(errors).toEqual([]);
    expect(await primaries()).toHaveLength(1);
  }, 60_000);

  it('closes the household when the last adult leaves children with visits', () => lastAdultLeaves(new PgAdapter(sql), 'supabase'));
  it('closes the household of an adult who has visits', () => adultWithVisitsLeaves(new PgAdapter(sql), 'supabase'));
  it('keeps the household while an adult and a member with an account remain', () => othersStay(new PgAdapter(sql), 'supabase'));
  it('changes nothing when it cannot finish', () => failedLeaveChangesNothing(new PgAdapter(sql), 'supabase'));
  it('keeps the last adult when staff would leave only children', () => staffRemoveAdults(new PgAdapter(sql), 'supabase'));
  it('keeps the household when the profile of its last adult is deleted', () => deletedAdultKeepsHousehold(new PgAdapter(sql), 'supabase'));
  it('accepts no member and no change after the household closed', () => closedHouseholdStaysClosed(new PgAdapter(sql), 'supabase'));

  it('counts an adult who joins while the last one leaves', async () => {
    const yew = await leaving(new PgAdapter(sql), 'supabase', 8900, [{ id: 8901, person: true, role: 'adult', primary: true }, { id: 8902 }]);
    await sql`INSERT INTO people (id, display_name, email) VALUES (8909, 'Yew', 'yew8909@example.com')`;
    const { leave } = await sql.begin(async tx => {
      // The new adult's request has locked the household and written the row, but not committed.
      await tx`SELECT id FROM households WHERE id = 8900 FOR NO KEY UPDATE`;
      await tx`INSERT INTO household_members (id, household_id, person_id, display_name, role) VALUES (8909, 8900, 8909, 'Yew', 'adult')`;
      const leave = inFlight(leaveHousehold(scopeDatabase(new PgAdapter(clients[0]), 1), 8901));
      await vi.waitFor(async () => {
        const waiting = await tx`SELECT DISTINCT waits.pid FROM pg_locks waits JOIN pg_locks held USING (pid)
          WHERE NOT waits.granted AND held.relation = 'households'::regclass
            AND held.database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
        expect(waiting).toHaveLength(1);
      }, { timeout: 3000 });
      return { leave };
    });
    expect(await leave).toBe(true);
    expect(await yew.open()).toBe(true);
    expect((await yew.left()).map(row => row.id)).toEqual([8902, 8909]);
  });

  it.each(['remove both', 'remove and make a child', 'make both a child', 'remove one without an account'])(
    'keeps one adult when two staff members act at once: %s', async kind => {
      const n = ['remove both', 'remove and make a child', 'make both a child', 'remove one without an account'].indexOf(kind);
      const dbs = clients.map(client => scopeDatabase(new PgAdapter(client), 1));
      for (let round = 0; round < 12; round++) {
        const id = 20_000 + n * 1000 + round * 10;
        const yew = await leaving(new PgAdapter(sql), 'supabase', id, [
          { id: id + 1, person: true, role: 'adult', primary: true }, { id: id + 2, person: n !== 3, role: 'adult' }, { id: id + 3 },
        ]);
        const first = n === 2 ? setMemberRole(dbs[0], id + 1, 'child') : unlinkPerson(dbs[0], id + 1);
        const second = n === 0 ? unlinkPerson(dbs[1], id + 2) : n === 3 ? removeDependent(dbs[1], id + 2, 1, true) : setMemberRole(dbs[1], id + 2, 'child');
        const results = await Promise.allSettled([first, second]);
        expect(results.map(r => (r.status === 'fulfilled' ? r.value : r.reason.message)).sort()).toEqual(['last_adult', true]);
        expect(await yew.open()).toBe(true);
        expect(await sql`SELECT id FROM household_members WHERE household_id = ${id} AND role = 'adult'`).toHaveLength(1);
      }
    }, 60_000);

  it('adds no child for an adult whom staff remove at that moment', async () => {
    const dbs = clients.map(client => scopeDatabase(new PgAdapter(client), 1));
    for (let round = 0; round < 12; round++) {
      const id = 30_000 + round * 10;
      const yew = await leaving(new PgAdapter(sql), 'supabase', id, [{ id: id + 1, person: true, role: 'adult', primary: true }]);
      const [removed, added] = await Promise.allSettled([
        unlinkPerson(dbs[0], id + 1), addDependent(dbs[1], id, 'Late', 'child', id + 1, false),
      ]);
      expect([removed.status, added.status].sort()).toEqual(['fulfilled', 'rejected']);
      const rows = await yew.left();
      expect(rows.length === 0 || rows.some(row => row.person_id === id + 1)).toBe(true);
    }
  }, 60_000);

  it('never keeps a person in a closed household when joining and leaving meet', async () => {
    const dbs = clients.map(client => scopeDatabase(new PgAdapter(client), 1));
    for (let round = 0; round < 12; round++) {
      const id = 9500 + round * 10;
      const yew = await leaving(new PgAdapter(sql), 'supabase', id, [{ id: id + 1, person: true, role: 'adult', primary: true }, { id: id + 2 }]);
      await sql`INSERT INTO people (id, display_name, email) VALUES (${id + 9}, 'Yew', ${`yew${id + 9}@example.com`})`;
      const [leave, join, visit] = await Promise.allSettled([
        leaveHousehold(dbs[0], id + 1), linkPersonToHousehold(dbs[1], id, id + 9),
        checkInChildren(dbs[2], { date: LEAVE_DAY, eventId: id, householdId: id, memberIds: [id + 2] }, 'supabase'),
      ]);
      expect(leave).toEqual({ status: 'fulfilled', value: true });
      if (join.status === 'rejected') expect(join.reason.message).toBe('household_not_found');
      if (visit.status === 'rejected') expect(visit.reason.message).toBe('no_children');
      expect(await yew.open()).toBe(join.status === 'fulfilled');
      expect((await yew.left()).filter(row => row.person_id !== null)).toHaveLength(join.status === 'fulfilled' ? 1 : 0);
    }
  }, 60_000);

  it('waits for a check-in that has started and keeps its visit', async () => {
    const yew = await leaving(new PgAdapter(sql), 'supabase', 8600, [{ id: 8601, person: true, role: 'adult', primary: true }, { id: 8602 }]);
    const pending = await sql.begin(async tx => {
      await tx`SELECT id FROM household_members WHERE id = 8602 FOR UPDATE`;
      const leave = inFlight(leaveHousehold(scopeDatabase(new PgAdapter(clients[0]), 1), 8601));
      await vi.waitFor(async () => {
        const waiting = await tx`SELECT DISTINCT waits.pid FROM pg_locks waits JOIN pg_locks held USING (pid)
          WHERE NOT waits.granted AND held.relation = 'household_members'::regclass
            AND held.database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
        expect(waiting).toHaveLength(1);
      }, { timeout: 3000 });
      await tx`INSERT INTO checkins (event_id, household_id, household_member_id, child_name, security_code, checkin_date)
        VALUES (8600, 8600, 8602, 'Yew 8602', 'AB23', ${LEAVE_DAY})`;
      return { leave };
    });
    expect(await pending.leave).toBe(true);
    expect(await yew.open()).toBe(false);
    expect(await yew.left()).toEqual([{ id: 8602, person_id: null, is_primary: 0 }]);
  });

  it('never leaves only children when adults leave and a child arrives together', async () => {
    const dbs = clients.map(client => scopeDatabase(new PgAdapter(client), 1));
    for (let round = 0; round < 12; round++) {
      const id = 9000 + round * 10;
      const yew = await leaving(new PgAdapter(sql), 'supabase', id, [
        { id: id + 1, person: true, role: 'adult', primary: true }, { id: id + 2, person: true, role: 'adult' }, { id: id + 3 }, { id: id + 4 },
      ]);
      const [first, second, visit] = await Promise.allSettled([
        leaveHousehold(dbs[0], id + 1), leaveHousehold(dbs[1], id + 2),
        checkInChildren(dbs[2], { date: LEAVE_DAY, eventId: id, householdId: id, memberIds: [id + 3] }, 'supabase'),
      ]);
      expect([first, second]).toEqual([{ status: 'fulfilled', value: true }, { status: 'fulfilled', value: true }]);
      expect(await yew.open()).toBe(false);
      const admitted = visit.status === 'fulfilled' && visit.value.checkedIn.length > 0;
      if (visit.status === 'rejected') expect(visit.reason.message).toBe('no_children');
      expect((await yew.left()).map(row => row.id)).toEqual(admitted ? [id + 3] : []);
    }
  }, 60_000);
});
