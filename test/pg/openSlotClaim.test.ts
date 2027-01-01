// Serving slots on PostgreSQL. The D1 side is in test/servingSlots.d1.test.ts and test/planDb.test.ts.
import { afterAll, describe, expect, it } from 'vitest';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { scopeDatabase } from '../../src/lib/campusScope';
import { claimOpenSlot } from '../../src/lib/planDb';
import { defineServingSlotCases } from '../shared/servingSlotCases';
import { DATABASE_URL, hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('open serving slots (PostgreSQL)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  const db = hasPg ? new PgAdapter(sql) : (null as never);
  const id = 71_000;

  afterAll(async () => { await sql?.end(); });

  defineServingSlotCases('PostgreSQL', () => db);

  // The writes choose their isolation level themselves, whatever the database's default is.
  const strictUrl = () => {
    const url = new URL(DATABASE_URL);
    url.searchParams.set('default_transaction_isolation', 'repeatable read');
    return url.toString();
  };
  const strict = hasPg ? pgClient(strictUrl()) : (null as never);
  afterAll(async () => { await strict?.end(); });
  it('uses another default isolation level below', async () => {
    expect((await strict.unsafe('SHOW default_transaction_isolation'))[0].default_transaction_isolation).toBe('repeatable read');
  });
  defineServingSlotCases('PostgreSQL, repeatable read', () => new PgAdapter(strict));

  it('lets a team member take an open slot', async () => {
    await sql.unsafe(`INSERT INTO people(id,display_name,email) VALUES(${id},'Slot Person','slot@example.test');
      INSERT INTO teams(id,campus_id,sort) VALUES(${id},1,0);
      INSERT INTO team_members(team_id,person_id) VALUES(${id},${id});
      INSERT INTO positions(id,team_id) VALUES(${id},${id});
      INSERT INTO service_types(id) VALUES(${id});
      INSERT INTO plans(id,service_type_id,plan_date) VALUES(${id},${id},'2035-01-07');
      INSERT INTO plan_positions(plan_id,position_id,needed,open_signup) VALUES(${id},${id},1,1)`);
    const slot = { planId: id, positionId: id, personId: id };
    expect(await claimOpenSlot(db, slot)).toBe('ok');
    expect([...await sql.unsafe('SELECT status,is_signup,assigned_by FROM roster_assignments WHERE person_id=$1', [id])])
      .toEqual([{ status: 'C', is_signup: 1, assigned_by: String(id) }]);
    expect(await claimOpenSlot(db, slot)).toBe('taken');
  });

  it('gives a slot to as many people as it needs when several claim it together', async () => {
    const base = id + 100;
    const people = Array.from({ length: 8 }, (_, index) => base + index);
    await sql.unsafe(`INSERT INTO teams(id,campus_id,sort) VALUES(${base},1,0);
      INSERT INTO positions(id,team_id) VALUES(${base},${base});
      INSERT INTO service_types(id) VALUES(${base})`);
    for (const personId of people) {
      await sql.unsafe('INSERT INTO people(id,display_name,email) VALUES($1,$2,$3)', [personId, 'Claimant', `claimant-${personId}@example.test`]);
      await sql.unsafe('INSERT INTO team_members(team_id,person_id) VALUES($1,$2)', [base, personId]);
    }
    // The pages use the database of the chosen campus.
    const campusDb = scopeDatabase(db, 1);
    for (const [index, needed] of [1, 1, 1, 2, 2].entries()) {
      const planId = base + index;
      await sql.unsafe(`INSERT INTO plans(id,service_type_id,plan_date) VALUES(${planId},${base},'2035-02-0${index + 1}');
        INSERT INTO plan_positions(plan_id,position_id,needed,open_signup) VALUES(${planId},${base},${needed},1)`);
      const results = await Promise.all(people.map((personId) => claimOpenSlot(campusDb, { planId, positionId: base, personId })));
      expect(results.filter((result) => result === 'ok')).toHaveLength(needed);
      expect(results.filter((result) => result === 'full')).toHaveLength(people.length - needed);
      expect(Number((await sql.unsafe("SELECT COUNT(*) n FROM roster_assignments WHERE plan_id=$1 AND status='C'", [planId]))[0].n)).toBe(needed);
    }
  });

  it('answers a repeated claim of one person once', async () => {
    const planId = id + 1;
    await sql.unsafe(`INSERT INTO plans(id,service_type_id,plan_date) VALUES(${planId},${id},'2035-01-14');
      INSERT INTO plan_positions(plan_id,position_id,needed,open_signup) VALUES(${planId},${id},1,1)`);
    const slot = { planId, positionId: id, personId: id };
    expect((await Promise.all([claimOpenSlot(db, slot), claimOpenSlot(db, slot)])).sort()).toEqual(['ok', 'taken']);
  });
});
