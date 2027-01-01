import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { addTeamMember, removeTeamMember } from '../../src/lib/teamDb';
import { servingCampusCases } from '../shared/servingCampusCases';
import { hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('serving in two campuses (PostgreSQL)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  const other = hasPg ? pgClient() : (null as never);
  const db = new PgAdapter(sql);
  afterAll(async () => { await sql?.end(); await other?.end(); });
  servingCampusCases(() => db);

  it.each([
    ['membership ended', 'UPDATE campus_memberships SET active = 0 WHERE person_id = '],
    ['switched off', 'UPDATE people SET active = 0 WHERE id = '],
  ])('waits for a change of the person that is not saved yet: %s', async (name, change) => {
    const id = name === 'switched off' ? 92_010 : 92_020;
    await sql.unsafe(`INSERT INTO people (id, display_name, email) VALUES (${id}, 'Waiting Person', 'waiting-${id}@example.test');
      INSERT INTO teams (id, campus_id, sort) VALUES (${id}, 1, 0)`);
    let adding: Promise<boolean> | undefined;
    await other.begin(async (tx) => {
      // A change takes this lock first. It goes on only once the other connection waits.
      await tx.unsafe(`SELECT pg_advisory_xact_lock(${id})`);
      adding = addTeamMember(db, id, id, id);
      adding.catch(() => {}); // awaited below
      for (let i = 0; ; i++) {
        const [{ n }] = await tx.unsafe("SELECT COUNT(*)::int AS n FROM pg_locks WHERE NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())");
        if (n > 0) break;
        if (i > 100) throw new Error('nobody waits');
        await sleep(20);
      }
      await tx.unsafe(change + id);
    });
    expect(await adding).toBe(false);
    expect([...await sql.unsafe(`SELECT person_id FROM team_members WHERE team_id = ${id}`)]).toEqual([]);
  });

  it('adds and removes the same person at the same time', async () => {
    const id = 92_030;
    await sql.unsafe(`INSERT INTO people (id, display_name, email) VALUES (${id}, 'Busy Person', 'busy@example.test');
      INSERT INTO teams (id, campus_id, sort) VALUES (${id}, 1, 0)`);
    const second = new PgAdapter(other);
    for (let i = 0; i < 25; i++) await Promise.all([addTeamMember(db, id, id, id), removeTeamMember(second, id, id, id)]);
    expect(await addTeamMember(db, id, id, id)).toBe(true);
  });
});
