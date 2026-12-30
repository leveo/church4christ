import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { checkInChildren } from '../../src/lib/checkinDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { setPrimary } from '../../src/lib/householdDb';
import { PgAdapter } from '../../src/lib/pgAdapter';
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
});
