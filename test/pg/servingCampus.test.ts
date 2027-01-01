import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { addTeamMember, decideApplication, removeTeamMember, setTeamLeader } from '../../src/lib/teamDb';
import { servingCampusCases } from '../shared/servingCampusCases';
import { DATABASE_URL, hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('serving in two campuses (PostgreSQL)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  const other = hasPg ? pgClient() : (null as never);
  const db = new PgAdapter(sql);
  afterAll(async () => { await sql?.end(); await other?.end(); });
  servingCampusCases(() => db);

  // The changes choose their isolation level themselves, whatever the database's default is.
  const strictUrl = () => {
    const url = new URL(DATABASE_URL);
    url.searchParams.set('default_transaction_isolation', 'repeatable read');
    return url.toString();
  };
  const strict = hasPg ? pgClient(strictUrl()) : (null as never);
  afterAll(async () => { await strict?.end(); });

  let id = 92_000;
  const setUp = async () => {
    id += 10;
    await sql.unsafe(`INSERT INTO people (id, display_name, email) VALUES (${id}, 'Busy Person', 'busy-${id}@example.test');
      INSERT INTO teams (id, campus_id, sort) VALUES (${id}, 1, 0)`);
    return id;
  };
  /** Starts `run` while `change` is not saved yet, and saves the change only once `run` waits for it. */
  async function during<T>(change: string, run: () => Promise<T>): Promise<T> {
    let running: Promise<T> | undefined;
    await other.begin(async (tx) => {
      await tx.unsafe(change);
      running = run();
      running.catch(() => {}); // awaited below
      for (let i = 0; ; i++) {
        await tx.unsafe('SELECT pg_stat_clear_snapshot()'); // a transaction keeps what it saw first
        const [{ n }] = await tx.unsafe("SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
        if (n > 0) break;
        if (i > 100) throw new Error('nobody waits');
        await sleep(20);
      }
    });
    return running!;
  }

  describe.each([['default', () => sql], ['repeatable read', () => strict]] as const)('a change that is not saved yet, %s isolation', (_name, client) => {
    it.each([
      ['membership ended', (person: number) => `UPDATE campus_memberships SET active = 0 WHERE person_id = ${person}`],
      ['switched off', (person: number) => `UPDATE people SET active = 0 WHERE id = ${person}`],
    ])('%s: the person is not added and does not lead', async (_change, change) => {
      const mine = new PgAdapter(client());
      const added = await setUp();
      expect(await during(change(added), () => addTeamMember(mine, added, added, added))).toBe(false);
      expect([...await sql.unsafe(`SELECT person_id FROM team_members WHERE team_id = ${added}`)]).toEqual([]);
      const leader = await setUp();
      await addTeamMember(db, leader, leader, leader);
      await during(change(leader), () => setTeamLeader(mine, leader, leader, true));
      expect([...await sql.unsafe(`SELECT is_leader FROM team_members WHERE team_id = ${leader}`)]).toEqual([{ is_leader: 0 }]);
    });

    it('team archived: the application is not approved', async () => {
      const team = await setUp();
      await sql.unsafe(`INSERT INTO team_applications (id, team_id, person_id) VALUES (${team}, ${team}, ${team})`);
      expect(await during(`UPDATE teams SET deleted_at = '2036-01-01 00:00:00' WHERE id = ${team}`,
        () => decideApplication(new PgAdapter(client()), team, true, { id: team, email: 'busy@example.test' }))).toBeNull();
      expect([...await sql.unsafe(`SELECT status, (SELECT COUNT(*)::int FROM team_members WHERE team_id = ${team}) AS members,
        (SELECT COUNT(*)::int FROM identity_audit_events WHERE subject_person_id = ${team} AND event_type = 'team_member_added') AS entries
        FROM team_applications WHERE id = ${team}`)]).toEqual([{ status: 'P', members: 0, entries: 0 }]);
    });
  });

  it('adds somebody during ordinary edits of their profile and campus without an error', async () => {
    const team = await setUp();
    for (let i = 0; i < 60; i++) {
      await Promise.all([
        addTeamMember(db, team, team, team),
        other.unsafe(i % 2 ? `UPDATE people SET email = 'busy-${team}-${i}@example.test' WHERE id = ${team}` : `UPDATE campus_memberships SET role = 'member' WHERE person_id = ${team}`),
      ]);
    }
    expect([...await sql.unsafe(`SELECT person_id FROM team_members WHERE team_id = ${team}`)]).toEqual([{ person_id: team }]);
  }, 30_000);

  it('adds, removes and names a leader at the same moment without an error', async () => {
    const team = await setUp();
    const second = new PgAdapter(other);
    for (let i = 0; i < 120; i++) {
      await addTeamMember(db, team, team, team);
      await Promise.all([
        i % 2 ? removeTeamMember(db, team, team, team) : addTeamMember(db, team, team, team),
        setTeamLeader(second, team, team, i % 4 < 2),
      ]);
    }
    for (let i = 0; i < 25; i++) await Promise.all([addTeamMember(db, team, team, team), removeTeamMember(second, team, team, team)]);
    expect(await addTeamMember(db, team, team, team)).toBe(true);
  }, 30_000);
});
