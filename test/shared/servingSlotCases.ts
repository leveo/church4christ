// Serving slots on BOTH backends: a slot never holds more people than it needs, and only active
// members of the team, in its campus, are put on a date. Runs against D1
// (test/servingSlots.d1.test.ts) and PostgreSQL (test/pg/openSlotClaim.test.ts).
import { describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { assignPerson, claimOpenSlot, listAssignable, removeAssignment, respondToAssignment, setPlanPosition } from '../../src/lib/planDb';

let next = 81_000;

export function defineServingSlotCases(label: string, getDb: () => AppDb): void {
  const run = (sql: string, ...values: unknown[]) => getDb().prepare(sql).bind(...values).run();

  /** A plan with one slot, and `members` people on its team. */
  async function slot(needed: number, members: number) {
    const id = next += 100;
    const people = Array.from({ length: members }, (_, index) => id + index + 1);
    for (const person of people) await run('INSERT INTO people(id,display_name,email) VALUES(?1,?2,?3)', person, `Volunteer ${person}`, `volunteer-${person}@example.test`);
    await run('INSERT INTO teams(id,campus_id,sort) VALUES(?1,1,0)', id);
    for (const person of people) await run('INSERT INTO team_members(team_id,person_id) VALUES(?1,?2)', id, person);
    await run('INSERT INTO positions(id,team_id) VALUES(?1,?1)', id);
    await run('INSERT INTO service_types(id) VALUES(?1)', id);
    await run("INSERT INTO plans(id,service_type_id,plan_date) VALUES(?1,?1,'2035-03-04')", id);
    await run('INSERT INTO plan_positions(plan_id,position_id,needed,open_signup) VALUES(?1,?1,?2,1)', id, needed);
    const place = { planId: id, positionId: id };
    const db = scopeDatabase(getDb(), 1);
    return {
      id, people, db, place,
      claim: (personId: number, on = db) => claimOpenSlot(on, { ...place, personId }),
      assign: (personId: number, on = db, force = false) => assignPerson(on, { ...place, personId, assignedBy: people[0], force }),
      respond: async (personId: number, action: 'accept' | 'decline', on = db) =>
        respondToAssignment(on, await assignment(id, personId), personId, action, null),
      holders: async () => (await getDb().prepare(`SELECT person_id,status FROM roster_assignments
        WHERE plan_id=?1 AND status<>'D' AND deleted_at IS NULL ORDER BY person_id`).bind(id).all<{ person_id: number; status: string }>()).results
        .map(({ person_id, status }) => [person_id, status]),
    };
  }
  const assignment = async (planId: number, personId: number) => (await getDb()
    .prepare('SELECT id FROM roster_assignments WHERE plan_id=?1 AND person_id=?2').bind(planId, personId).first<number>('id'))!;
  /** Another request finishes after this one has read the slot and before it writes. */
  const beforeWrite = (other: () => Promise<unknown>): AppDb => {
    const db = getDb();
    let done = false;
    return scopeDatabase({
      supportsRowLocks: db.supportsRowLocks,
      prepare: (sql) => db.prepare(sql),
      batch: async (statements) => {
        if (!done) { done = true; await other(); }
        return db.batch(statements);
      },
    }, 1);
  };
  const full = { ok: false, reason: 'full' };

  describe(`serving slots (${label})`, () => {
    it('needs a free place to accept after a decline', async () => {
      const { people: [first, second], assign, claim, respond, holders, id, db } = await slot(1, 2);
      expect(await assign(first)).toBe('ok');
      expect(await respond(first, 'decline')).toEqual({ ok: true });
      expect(await claim(second)).toBe('ok');
      expect(await respond(first, 'accept')).toEqual(full);
      expect(await holders()).toEqual([[second, 'C']]);
      await removeAssignment(db, await assignment(id, second));
      expect(await respond(first, 'accept')).toEqual({ ok: true });
      expect(await holders()).toEqual([[first, 'C']]);
    });

    it('gives the place to one of a returning volunteer and a new one', async () => {
      const { people: [first, second], assign, claim, respond, holders, db } = await slot(1, 2);
      await assign(first);
      await respond(first, 'decline');
      expect(await respond(first, 'accept', beforeWrite(() => claim(second)))).toEqual(full);
      expect(await holders()).toEqual([[second, 'C']]);
    });

    it('lets a person who holds a place accept and decline as before', async () => {
      const { people: [first, second], assign, respond, holders, id, place, db } = await slot(2, 2);
      await assign(first);
      await assign(second);
      await setPlanPosition(db, place.planId, place.positionId, 1, true);
      expect(await respond(first, 'accept')).toEqual({ ok: true });
      await setPlanPosition(db, place.planId, place.positionId, 0, true);
      expect(await respond(second, 'accept')).toEqual({ ok: true });
      expect(await holders()).toEqual([[first, 'C'], [second, 'C']]);
      expect(await respond(second, 'decline')).toEqual({ ok: true });
      expect(await respond(second, 'accept')).toEqual(full);
      await run("UPDATE plans SET plan_date='2020-01-05' WHERE id=?1", id);
      expect(await respond(second, 'accept')).toEqual({ ok: false, reason: 'past' });
    });

    it('does not assign a person to a place that was taken meanwhile', async () => {
      const { people: [first, second], assign, claim, holders, db } = await slot(1, 2);
      expect(await assign(first, beforeWrite(() => claim(second)))).toBe('full');
      expect(await holders()).toEqual([[second, 'C']]);
    });

    it('keeps the confirmation of a person who is assigned at the same moment', async () => {
      const { people: [first], assign, claim, holders, db } = await slot(2, 1);
      expect(await assign(first, beforeWrite(() => claim(first)))).toBe('duplicate');
      expect(await holders()).toEqual([[first, 'C']]);
    });

    it('assigns a person again after a decline or a removal', async () => {
      const { people: [first], assign, respond, holders, id, db } = await slot(1, 1);
      await assign(first);
      await respond(first, 'decline');
      expect(await assign(first)).toBe('ok');
      await removeAssignment(db, await assignment(id, first));
      expect(await assign(first)).toBe('ok');
      expect(await holders()).toEqual([[first, 'U']]);
    });

    it('does not give a place to a volunteer when sign-up closes meanwhile', async () => {
      const { people: [first], claim, holders, place, db } = await slot(1, 1);
      const closing = beforeWrite(() => setPlanPosition(db, place.planId, place.positionId, 1, false));
      expect(await claim(first, closing)).not.toBe('ok');
      expect(await holders()).toEqual([]);
    });

    it('fills a slot once when claims, assignments and answers arrive together', async () => {
      const { people, assign, claim, respond, holders } = await slot(2, 9);
      for (const person of people.slice(0, 3)) {
        await assign(person);
        await respond(person, 'decline');
      }
      await Promise.all([
        ...people.slice(0, 3).map((person) => respond(person, 'accept')),
        ...people.slice(3, 6).map((person) => assign(person)),
        ...people.slice(6, 9).map((person) => claim(person)),
      ]);
      expect(await holders()).toHaveLength(2);
    });
  });

  describe(`who can be put on a date (${label})`, () => {
    /** A slot for five with people who cannot be assigned, each for one reason. */
    async function team() {
      const made = await slot(5, 5);
      const [member, left, inactive, deleted, elsewhere] = made.people;
      await run('DELETE FROM team_members WHERE person_id=?1', left);
      await run('UPDATE people SET active=0 WHERE id=?1', inactive);
      await run("UPDATE people SET deleted_at='2035-01-01 00:00:00' WHERE id=?1", deleted);
      await run('UPDATE campus_memberships SET active=0 WHERE person_id=?1', elsewhere);
      return { ...made, member, left, refused: { left, inactive, deleted, elsewhere, 'too large a number': 9_999_999_999 } };
    }

    it('takes active members of the team in its campus, in one campus and under All campuses', async () => {
      const { db, assign, claim, holders, member, refused, id } = await team();
      for (const on of [db, getDb()]) {
        for (const [reason, person] of Object.entries(refused)) {
          expect(await assign(person, on), reason).toBe('not_member');
          expect(await assign(person, on, true), `${reason}, forced`).toBe('not_member');
          if (reason !== 'too large a number') expect(await claim(person, on), `${reason}, claim`).toBe('not_member');
        }
        expect((await listAssignable(on, id)).map((row) => Number(row.person_id))).toEqual([member]);
      }
      expect(await holders()).toEqual([]);
      expect(await assign(member)).toBe('ok');
    });

    it('takes young members too', async () => {
      const { people: [young], assign } = await slot(1, 1);
      await run('UPDATE people SET birthday=?2 WHERE id=?1', young, `${new Date().getUTCFullYear() - 12}-01-01`);
      expect(await assign(young)).toBe('ok');
    });

    it('checks the team before blocked-out dates', async () => {
      const { assign, left } = await team();
      await run("INSERT INTO blockout_dates(person_id,start_date,end_date,reason) VALUES(?1,'2035-03-01','2035-03-09','Trip')", left);
      expect(await assign(left)).toBe('not_member');
    });

    it('refuses somebody who leaves the team meanwhile', async () => {
      const { people: [first, second], assign, claim, holders, db } = await slot(2, 2);
      const leaving = (person: number) => beforeWrite(() => run('DELETE FROM team_members WHERE person_id=?1', person));
      expect(await assign(first, leaving(first))).toBe('not_member');
      expect(await claim(second, leaving(second))).toBe('not_member');
      expect(await holders()).toEqual([]);
    });

    it('keeps the dates of a person who left: they can be confirmed, declined and removed', async () => {
      const { people: [first], assign, respond, holders, id, db } = await slot(1, 1);
      await assign(first);
      await run('DELETE FROM team_members WHERE person_id=?1', first);
      expect(await holders()).toEqual([[first, 'U']]);
      for (const answer of ['accept', 'decline', 'accept'] as const) expect(await respond(first, answer)).toEqual({ ok: true });
      expect(await holders()).toEqual([[first, 'C']]);
      await removeAssignment(db, await assignment(id, first));
      expect(await holders()).toEqual([]);
      expect(await assign(first)).toBe('not_member');
    });
  });
}
