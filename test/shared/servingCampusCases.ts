// Serving schedules and teams with two campuses, on D1 and PostgreSQL: new rows belong to the campus
// of the plan or the team, also under All campuses; people whose campus membership ended stay
// visible; every write checks the person again. Made-up data.
import { beforeAll, describe, expect, it } from 'vitest';
import guide from '../../docs/upgrade.md?raw';
import { listServeReport } from '../../src/lib/adminOverviewDb';
import type { AppDb } from '../../src/lib/appDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { createMinistryFromWizard, updateMinistryBasics, type MinistryWizardInput } from '../../src/lib/ministryDb';
import { CampusRequiredError } from '../../src/lib/staffCampus';
import {
  assignPerson, claimOpenSlot, createPlan, ensureWeeklyPlans, getAssignmentPositionId, getPlan, getTeamAvailability, listAssignable, listOpenSlotsForPerson,
  removeAssignment, setPlanPosition,
} from '../../src/lib/planDb';
import {
  addTeamMember, createTeam, countPendingApplicationsForTeams, decideApplication, getMatrix, listPendingApplicationsForTeams, listPlanFills, listTeamMembers,
  removeTeamMember, reviewApplication, saveServiceType, setTeamLeader,
} from '../../src/lib/teamDb';

const YOUNG = `${new Date().getUTCFullYear() - 10}-01-02`;
const DAY = (n: number) => `2036-05-${String(n).padStart(2, '0')}`;
let next = 93_000;

export function servingCampusCases(getDb: () => AppDb) {
  const run = async (...statements: string[]) => {
    for (const sql of statements) await getDb().prepare(sql).run();
  };
  const rows = async (sql: string) => (await getDb().prepare(sql).all<Record<string, unknown>>()).results;
  const one = async (sql: string) => Number((await rows(sql))[0].n);
  const campus = (id: number) => scopeDatabase(getDb(), id);
  /** Another request finishes after this one has checked and before it writes. */
  const meanwhile = (other: string, campusId: number | null = 1): AppDb => {
    const db = getDb();
    let done = false;
    return scopeDatabase({
      supportsRowLocks: db.supportsRowLocks,
      prepare: (sql) => db.prepare(sql),
      batch: async (statements) => {
        if (!done) { done = true; await run(other); }
        return db.batch(statements);
      },
    }, campusId);
  };

  /** A team with one position, a plan that needs `needed`, and members of the campus. The first leads. */
  async function team(campusId: number, members: number, needed = 1) {
    const id = next += 100;
    const people = Array.from({ length: members }, (_, i) => id + i + 1);
    for (const person of people) await addPerson(person, campusId);
    await run(`INSERT INTO teams (id, campus_id, sort) VALUES (${id}, ${campusId}, 0)`,
      `INSERT INTO team_i18n (team_id, campus_id, locale, name) VALUES (${id}, ${campusId}, 'en', 'Team ${id}')`,
      `INSERT INTO positions (id, campus_id, team_id) VALUES (${id}, ${campusId}, ${id})`,
      `INSERT INTO position_i18n (position_id, campus_id, locale, name) VALUES (${id}, ${campusId}, 'en', 'Position ${id}')`,
      `INSERT INTO service_types (id, campus_id) VALUES (${id}, ${campusId})`,
      `INSERT INTO service_type_i18n (service_type_id, campus_id, locale, name) VALUES (${id}, ${campusId}, 'en', 'Service ${id}')`,
      `INSERT INTO plans (id, campus_id, service_type_id, plan_date) VALUES (${id}, ${campusId}, ${id}, '${DAY(4)}')`,
      `INSERT INTO plan_positions (plan_id, campus_id, position_id, needed, open_signup) VALUES (${id}, ${campusId}, ${id}, ${needed}, 1)`,
      ...people.map((person, i) => `INSERT INTO team_members (team_id, campus_id, person_id, is_leader) VALUES (${id}, ${campusId}, ${person}, ${i ? 0 : 1})`));
    return { id, people };
  }
  const addPerson = (id: number, campusId: number) => run(
    `INSERT INTO people (id, home_campus_id, display_name, email) VALUES (${id}, ${campusId}, 'Person ${id}', 'person-${id}@example.test')`);
  const leave = (person: number) => `UPDATE campus_memberships SET active = 0 WHERE person_id = ${person}`;
  const gift = (person: number, campusId: number) =>
    `INSERT INTO gift_results (campus_id, person_id, top_gifts_json, recommended_json) VALUES (${campusId}, ${person}, '[]', '[]')`;
  const assign = (db: AppDb, planId: number, personId: number, positionId = planId) =>
    assignPerson(db, { planId, positionId, personId, assignedBy: personId });
  const onPlan = async (db: AppDb, id: number) => (await getPlan(db, id, 'en'))!.positions.flatMap((p) => p.assignees)
    .map((a) => [Number(a.person_id), Number(a.left_campus)]);
  const inMatrix = async (db: AppDb, id: number) => (await getMatrix(db, id, DAY(1), 8, 'en')).assignments
    .map((a) => [Number(a.person_id), Number(a.left_campus)]);
  const roster = async (db: AppDb, id: number) => (await listTeamMembers(db, id)).map((m) => [Number(m.person_id), Number(m.left_campus), m.email]);
  const entries = (person: number) => one(`SELECT COUNT(*) AS n FROM identity_audit_events WHERE subject_person_id = ${person} AND event_type LIKE 'team_member_%'`);

  beforeAll(() => run("INSERT INTO campuses (id, slug, name) VALUES (2, 'north', 'North') ON CONFLICT DO NOTHING"));

  describe('the campus of a plan', () => {
    it('holds for needs, assignments and claims under All campuses', async () => {
      const { id, people: [lead, second, third] } = await team(2, 3, 2);
      await setPlanPosition(getDb(), id, id, 0, false);
      expect(await rows(`SELECT needed FROM plan_positions WHERE plan_id = ${id}`)).toEqual([]);
      await setPlanPosition(getDb(), id, id, 2, true);
      expect((await rows(`SELECT campus_id, needed, open_signup FROM plan_positions WHERE plan_id = ${id}`)))
        .toEqual([{ campus_id: 2, needed: 2, open_signup: 1 }]);
      expect(await assign(getDb(), id, second)).toBe('ok');
      expect(await claimOpenSlot(getDb(), { planId: id, positionId: id, personId: third })).toBe('ok');
      expect(await rows(`SELECT DISTINCT campus_id FROM roster_assignments WHERE plan_id = ${id}`)).toEqual([{ campus_id: 2 }]);
      for (const see of [onPlan, inMatrix]) expect(await see(campus(2), id)).toEqual([[second, 0], [third, 0]]);
      expect(await assign(campus(2), id, second)).toBe('duplicate');
      expect(await assign(campus(2), id, lead)).toBe('full');
    });

    it('holds for new plans', async () => {
      const { id } = await team(2, 1);
      const plan = await createPlan(getDb(), { serviceTypeId: id, planDate: DAY(20) });
      await ensureWeeklyPlans(getDb(), id, 0, DAY(20), new Date(`${DAY(6)}T12:00:00Z`));
      const made = await rows(`SELECT campus_id FROM plans WHERE service_type_id = ${id}`);
      expect(made.length).toBeGreaterThan(2);
      expect(made.every((row) => Number(row.campus_id) === 2)).toBe(true);
      expect(await rows(`SELECT DISTINCT campus_id FROM plan_positions WHERE position_id = ${id}`)).toEqual([{ campus_id: 2 }]);
      expect((await getPlan(campus(2), plan!, 'en'))?.id).toBe(plan);
    });

    it('holds for dates generated over plans from earlier versions, and takes over only positions of that campus', async () => {
      const { id, people: [lead] } = await team(2, 1);
      const south = await team(1, 1);
      const NOW = new Date(`${DAY(6)}T12:00:00Z`);
      // A Sunday that exists already, and a template with a position of another campus; both name the main campus.
      await run(`INSERT INTO plans (id, service_type_id, plan_date, title) VALUES (${id + 1}, ${id}, '${DAY(11)}', 'Kept')`,
        `UPDATE plans SET campus_id = 1 WHERE id = ${id}`, `UPDATE plan_positions SET campus_id = 1 WHERE plan_id = ${id}`,
        `INSERT INTO plan_positions (plan_id, position_id, needed) VALUES (${id}, ${south.id}, 1)`);
      expect(await ensureWeeklyPlans(getDb(), id, 0, DAY(18), NOW)).toBe(2);
      expect(await ensureWeeklyPlans(campus(2), id, 0, DAY(18), NOW)).toBe(0);
      expect(await rows(`SELECT campus_id, title FROM plans WHERE service_type_id = ${id} AND plan_date > '${DAY(5)}' ORDER BY plan_date`))
        .toEqual([{ campus_id: 2, title: 'Kept' }, { campus_id: 2, title: null }]);
      expect(await rows(`SELECT pp.campus_id, pp.position_id FROM plan_positions pp JOIN plans p ON p.id = pp.plan_id
        WHERE p.service_type_id = ${id} AND p.plan_date > '${DAY(5)}'`)).toEqual([{ campus_id: 2, position_id: id }, { campus_id: 2, position_id: id }]);
      expect(await createPlan(getDb(), { serviceTypeId: id, planDate: DAY(4), title: 'Again' })).toBe(id);
      expect(await rows(`SELECT campus_id, title FROM plans WHERE id = ${id}`)).toEqual([{ campus_id: 2, title: 'Again' }]);
      expect(await assign(campus(2), id + 1, lead, id)).toBe('ok');
    });

    it('is that of the service type when an older date names another one', async () => {
      const { id, people: [, second, third] } = await team(2, 3, 3);
      const south = await team(1, 2);
      await run(`UPDATE plans SET campus_id = 1 WHERE id = ${id}`, `UPDATE plan_positions SET campus_id = 1 WHERE plan_id = ${id}`);
      await setPlanPosition(getDb(), id, id, 5, true);
      expect(await rows(`SELECT needed, campus_id FROM plan_positions WHERE plan_id = ${id}`)).toEqual([{ needed: 5, campus_id: 1 }]);
      expect((await listOpenSlotsForPerson(getDb(), third, 'en')).map((s) => s.plan_id)).toEqual([id]);
      expect(await assign(getDb(), id, second)).toBe('ok');
      expect(await claimOpenSlot(getDb(), { planId: id, positionId: id, personId: third })).toBe('ok');
      for (const see of [onPlan, inMatrix]) expect(await see(getDb(), id)).toEqual([[second, 0], [third, 0]]);
      expect((await getTeamAvailability(getDb(), id, 'en')).rows.map((row) => row.cells.map((cell) => cell.state)))
        .toEqual([['available'], ['scheduled'], ['scheduled']]);
      // A team of the campus that the date names does not fit, also when that campus is selected.
      await run(`INSERT INTO plan_positions (plan_id, position_id, needed, open_signup) VALUES (${id}, ${south.id}, 2, 1)`);
      for (const db of [getDb(), campus(1)]) {
        await setPlanPosition(db, id, south.id, 7, true);
        expect(await assign(db, id, south.people[1], south.id)).toBe('not_member');
        expect(await claimOpenSlot(db, { planId: id, positionId: south.id, personId: south.people[1] })).toBe('not_member');
      }
      expect(await rows(`SELECT needed FROM plan_positions WHERE plan_id = ${id} AND position_id = ${south.id}`)).toEqual([{ needed: 2 }]);
      // Nor do people of the service type while the other campus is selected.
      await run(`DELETE FROM roster_assignments WHERE plan_id = ${id}`);
      expect(await assign(campus(1), id, second, id)).toBe('not_member');
      expect(await rows(`SELECT id FROM roster_assignments WHERE plan_id = ${id}`)).toEqual([]);
    });

    it('a service type of another campus gets no plan', async () => {
      const { id } = await team(2, 1);
      const before = await rows(`SELECT id, title FROM plans WHERE service_type_id = ${id}`);
      expect(await createPlan(campus(1), { serviceTypeId: id, planDate: DAY(4), title: 'Other' })).toBeNull();
      expect(await createPlan(campus(1), { serviceTypeId: id, planDate: DAY(20) })).toBeNull();
      expect(await createPlan(getDb(), { serviceTypeId: 3_000_000_000, planDate: DAY(20) })).toBeNull();
      expect(await ensureWeeklyPlans(campus(1), id, 0, DAY(20), new Date(`${DAY(6)}T12:00:00Z`))).toBe(0);
      expect(await rows(`SELECT id, title FROM plans WHERE service_type_id = ${id}`)).toEqual(before);
    });

    it('takes only teams, positions and people of that campus', async () => {
      const south = await team(1, 2, 3);
      const north = await team(2, 2, 3);
      for (const db of [getDb(), campus(1)]) {
        await setPlanPosition(db, south.id, north.id, 1, true);
        expect(await one(`SELECT COUNT(*) AS n FROM plan_positions WHERE position_id = ${north.id} AND plan_id = ${south.id}`)).toBe(0);
      }
      // A position that an earlier version put there.
      await run(`INSERT INTO plan_positions (plan_id, position_id, needed, open_signup) VALUES (${south.id}, ${north.id}, 1, 1)`);
      const person = north.people[1];
      for (const db of [getDb(), campus(1), campus(2)]) {
        expect(await assign(db, south.id, person, north.id)).not.toBe('ok');
        expect(await claimOpenSlot(db, { planId: south.id, positionId: north.id, personId: person })).not.toBe('ok');
      }
      expect((await listOpenSlotsForPerson(getDb(), person, 'en')).map((s) => s.plan_id)).toEqual([north.id]);
      // Another campus reaches nothing by its number.
      await setPlanPosition(campus(1), north.id, north.id, 9, true);
      await setPlanPosition(campus(1), north.id, north.id, 0, true);
      expect(await rows(`SELECT needed FROM plan_positions WHERE plan_id = ${north.id}`)).toEqual([{ needed: 3 }]);
      expect(await assign(campus(1), north.id, person)).toBe('full');
      expect(await claimOpenSlot(campus(1), { planId: north.id, positionId: north.id, personId: person })).toBe('closed');
      expect(await listAssignable(campus(1), north.id)).toEqual([]);
      await assign(campus(2), north.id, person);
      const row = await one(`SELECT id AS n FROM roster_assignments WHERE plan_id = ${north.id}`);
      expect(await getAssignmentPositionId(campus(1), row)).toBeNull();
      await removeAssignment(campus(1), row);
      expect(await getAssignmentPositionId(campus(2), row)).toBe(north.id);
    });
  });

  describe('new teams, ministries and service types', () => {
    const wizard = (name: string, leader: number | null): MinistryWizardInput => ({
      name_en: name, name_zh: '新', category: 'care', icon: '', intro_en: null, intro_zh: null, leader_person_id: leader, actor_person_id: leader ?? undefined,
      meeting_time: null, positions: [{ name_en: 'Host', name_zh: '', needed: 2, open: true }], frequency: 'sun', autoGenerate: true,
    });
    const service = (name: string, extra: Record<string, string> = {}) =>
      ({ nameEn: name, nameZh: null, extraNames: extra, startTime: null, endTime: null, sort: 0 });
    const counts = () => rows(`SELECT (SELECT COUNT(*) FROM ministries) AS a, (SELECT COUNT(*) FROM teams) AS b, (SELECT COUNT(*) FROM service_types) AS c,
      (SELECT COUNT(*) FROM team_i18n) AS d, (SELECT COUNT(*) FROM service_type_i18n) AS e`);

    it('a team takes the campus of its ministry', async () => {
      const ministry = next += 100;
      const leader = ministry + 1;
      await addPerson(leader, 2);
      await run(`INSERT INTO ministries (id, campus_id, slug, category, icon) VALUES (${ministry}, 2, 'own-${ministry}', 'care', '')`);
      for (const db of [getDb(), campus(2)]) {
        const id = (await createTeam(db, { ministryId: ministry, nameEn: 'Own', extraNames: { es: 'Propio' } }))!;
        expect(await rows(`SELECT campus_id FROM teams WHERE id = ${id}`)).toEqual([{ campus_id: 2 }]);
        expect(await rows(`SELECT campus_id, locale FROM team_i18n WHERE team_id = ${id} ORDER BY locale`)).toEqual([{ campus_id: 2, locale: 'en' }, { campus_id: 2, locale: 'es' }]);
        expect(await addTeamMember(getDb(), id, leader, leader)).toBe(true);
      }
      const before = await counts();
      expect(await createTeam(campus(1), { ministryId: ministry, nameEn: 'Other' })).toBeNull();
      expect(await createTeam(getDb(), { ministryId: 3_000_000_000, nameEn: 'Other' })).toBeNull();
      expect(await counts()).toEqual(before);
    });

    it('everything else needs a campus first, and nothing is stored without one', async () => {
      const before = await counts();
      await expect(createTeam(getDb(), { ministryId: null, nameEn: 'None' })).rejects.toThrow(CampusRequiredError);
      await expect(saveServiceType(getDb(), null, service('None'))).rejects.toThrow(CampusRequiredError);
      await expect(createMinistryFromWizard(getDb(), wizard('None', null))).rejects.toThrow(CampusRequiredError);
      expect(await counts()).toEqual(before);
      const team = await createTeam(campus(2), { ministryId: null, nameEn: 'North only' });
      expect(await rows(`SELECT campus_id FROM teams WHERE id = ${team}`)).toEqual([{ campus_id: 2 }]);
    });

    it('a service type is edited in its own campus', async () => {
      const id = await saveServiceType(campus(2), null, service('Evening'));
      await saveServiceType(getDb(), id, service('Late', { es: 'Tarde' }));
      const names = () => rows(`SELECT campus_id, locale, name FROM service_type_i18n WHERE service_type_id = ${id} ORDER BY locale`);
      const saved = [{ campus_id: 2, locale: 'en', name: 'Late' }, { campus_id: 2, locale: 'es', name: 'Tarde' }];
      expect(await names()).toEqual(saved);
      await saveServiceType(campus(1), id, service('Wrong'));
      expect(await names()).toEqual(saved);
    });

    it('a ministry is edited in its own campus', async () => {
      const id = (await createMinistryFromWizard(campus(2), { ...wizard(`Edited ${next}`, null), frequency: 'irregular' }))!;
      await updateMinistryBasics(getDb(), id, {
        name_en: 'Edited', name_zh: '', category: 'care', icon: '', intro_en: null, intro_zh: null, leader_person_id: null, extra: { names: { es: 'Editado' } },
      });
      expect(await rows(`SELECT DISTINCT campus_id FROM ministry_i18n WHERE ministry_id = ${id}`)).toEqual([{ campus_id: 2 }]);
      expect(await one(`SELECT COUNT(*) AS n FROM ministry_i18n WHERE ministry_id = ${id} AND locale = 'es'`)).toBe(1);
    });

    it('a ministry and its dates are complete in the chosen campus, and two campuses can use one name', async () => {
      const leader = (next += 100) + 1;
      await addPerson(leader, 2);
      const name = `Twin ${next}`;
      const south = (await createMinistryFromWizard(campus(1), wizard(name, null)))!;
      const north = (await createMinistryFromWizard(campus(2), wizard(name, leader)))!;
      for (const [id, at] of [[south, 1], [north, 2]]) {
        const found = await rows(`SELECT DISTINCT mi.campus_id AS a, mn.campus_id AS b, tm.campus_id AS c, tn.campus_id AS d, pos.campus_id AS e, pn.campus_id AS f,
            pp.campus_id AS g, p.campus_id AS h, st.campus_id AS i, sn.campus_id AS j FROM ministries mi JOIN ministry_i18n mn ON mn.ministry_id = mi.id
          JOIN teams tm ON tm.ministry_id = mi.id JOIN team_i18n tn ON tn.team_id = tm.id JOIN positions pos ON pos.team_id = tm.id JOIN position_i18n pn ON pn.position_id = pos.id
          JOIN plan_positions pp ON pp.position_id = pos.id JOIN plans p ON p.id = pp.plan_id JOIN service_types st ON st.id = p.service_type_id
          JOIN service_type_i18n sn ON sn.service_type_id = st.id WHERE mi.id = ${id}`);
        expect(found).toEqual([{ a: at, b: at, c: at, d: at, e: at, f: at, g: at, h: at, i: at, j: at }]);
      }
      const slots = await listOpenSlotsForPerson(getDb(), leader, 'en');
      expect(slots).toHaveLength(8);
      expect(await claimOpenSlot(getDb(), { planId: slots[0].plan_id, positionId: slots[0].position_id, personId: leader })).toBe('ok');
      // Dates that are generated later take over the position.
      const type = await one(`SELECT service_type_id AS n FROM plans WHERE id = ${slots[0].plan_id}`);
      await ensureWeeklyPlans(getDb(), type, 0, DAY(20), new Date(`${DAY(6)}T12:00:00Z`));
      expect(await one(`SELECT COUNT(*) AS n FROM plan_positions pp JOIN plans p ON p.id = pp.plan_id WHERE p.service_type_id = ${type} AND p.plan_date >= '${DAY(1)}'`)).toBe(2);
    });
  });

  describe('somebody whose campus membership ended', () => {
    it('stays on the plan, and can be removed', async () => {
      const { id, people: [, left, other] } = await team(1, 3);
      expect(await assign(campus(1), id, left)).toBe('ok');
      await run(leave(left));
      for (const db of [campus(1), getDb()]) for (const see of [onPlan, inMatrix]) expect(await see(db, id)).toEqual([[left, 1]]);
      expect(await assign(campus(1), id, other)).toBe('full');
      expect(await listOpenSlotsForPerson(campus(1), other, 'en')).toEqual([]);
      const row = await one(`SELECT id AS n FROM roster_assignments WHERE plan_id = ${id}`);
      expect(await getAssignmentPositionId(campus(1), row)).toBe(id);
      await removeAssignment(campus(1), row);
      expect(await onPlan(campus(1), id)).toEqual([]);
      expect((await listOpenSlotsForPerson(campus(1), other, 'en')).map((s) => s.plan_id)).toEqual([id]);
      expect(await assign(campus(1), id, other)).toBe('ok');
    });

    it('shows nothing about when they can serve', async () => {
      const { id, people: [lead, left] } = await team(1, 2, 2);
      await run(...[lead, left].map((person) => `INSERT INTO blockout_dates (person_id, start_date, end_date, reason) VALUES (${person}, '${DAY(1)}', '${DAY(9)}', 'Reason ${person}')`),
        leave(left));
      const cells = async (db: AppDb) => (await getTeamAvailability(db, id, 'en')).rows.map((row) => row.cells);
      for (const db of [campus(1), getDb()]) {
        expect(await cells(db)).toEqual([[{ state: 'blocked', label: `Reason ${lead}` }], [{ state: 'none', label: '' }]]);
      }
      await run(`INSERT INTO roster_assignments (plan_id, position_id, person_id) VALUES (${id}, ${id}, ${left})`);
      expect((await cells(campus(1)))[1]).toEqual([{ state: 'scheduled', label: `Position ${id}` }]);
    });

    it('stays in the team without an address, is offered no place, and can be removed', async () => {
      const { id, people: [lead, left] } = await team(1, 2);
      await run(leave(left));
      expect(await roster(campus(1), id)).toEqual([[lead, 0, `person-${lead}@example.test`], [left, 1, null]]);
      expect(await roster(campus(2), id)).toEqual([]);
      for (const db of [campus(1), getDb()]) {
        expect(await listOpenSlotsForPerson(db, left, 'en')).toEqual([]);
        expect(await claimOpenSlot(db, { planId: id, positionId: id, personId: left })).toBe('not_member');
      }
      for (const db of [campus(1), getDb()]) {
        expect((await getTeamAvailability(db, id, 'en')).rows.map((row) => [Number(row.person_id), row.left_campus])).toEqual([[lead, 0], [left, 1]]);
      }
      expect((await getTeamAvailability(campus(2), id, 'en')).rows).toEqual([]);
      await setTeamLeader(campus(1), id, left, true);
      expect(await rows(`SELECT is_leader FROM team_members WHERE person_id = ${left}`)).toEqual([{ is_leader: 0 }]);
      await run(`UPDATE team_members SET is_leader = 1 WHERE person_id = ${left}`);
      await setTeamLeader(campus(1), id, left, false);
      expect(await rows(`SELECT is_leader FROM team_members WHERE person_id = ${left}`)).toEqual([{ is_leader: 0 }]);
      await removeTeamMember(campus(1), id, left, lead);
      expect(await roster(campus(1), id)).toHaveLength(1);
      expect(await entries(left)).toBe(1);
    });

    it('keeps an application in the list and in its number, without an address', async () => {
      const { id, people: [lead] } = await team(1, 1);
      for (const person of [id + 51, id + 52, id + 53]) await addPerson(person, 1);
      await run(`INSERT INTO team_applications (id, team_id, person_id) VALUES (${id}, ${id}, ${id + 51}), (${id + 1}, ${id}, ${id + 52}), (${id + 2}, ${id}, ${id + 53})`,
        leave(id + 51), `UPDATE people SET deleted_at = '2036-01-01 00:00:00' WHERE id = ${id + 53}`);
      for (const db of [campus(1), getDb()]) {
        const list = await listPendingApplicationsForTeams(db, [id], 'en');
        expect(list.map((a) => [Number(a.id), a.person_email])).toEqual([[id, null], [id + 1, `person-${id + 52}@example.test`]]);
        expect(await countPendingApplicationsForTeams(db, [id])).toBe(2);
      }
      expect(await countPendingApplicationsForTeams(campus(2), [id])).toBe(0);
      const decide = (approve: boolean, anyAge: boolean, applicationId = id) => reviewApplication(campus(1), getDb(), {
        applicationId, teamId: id, approve, anyAge, confirmed: false, decider: { id: lead, email: 'lead@example.test' },
      });
      expect(await decide(false, false)).toBe('staff');
      expect(await decide(true, true)).toBe('inactive');
      expect(await decide(false, true)).toBe('decided');
      expect(await countPendingApplicationsForTeams(campus(1), [id])).toBe(1);
    });
  });

  describe('a person who changes between the check and the write', () => {
    const changes: [string, (person: number) => string][] = [
      ['membership ended', leave],
      ['switched off', (person) => `UPDATE people SET active = 0 WHERE id = ${person}`],
      ['deleted', (person) => `UPDATE people SET deleted_at = '2036-01-01 00:00:00' WHERE id = ${person}`],
      ['under 18', (person) => `UPDATE people SET birthday = '${YOUNG}' WHERE id = ${person}`],
      ['child of a household', (person) => `INSERT INTO household_members (household_id, person_id, display_name, role) VALUES (93000, ${person}, 'Child', 'child')`],
    ];
    beforeAll(() => run("INSERT INTO households (id, name) VALUES (93000, 'Serving Household')"));

    it.each(changes)('%s: is not added, approved or made a leader', async (name, change) => {
      const { id, people: [lead] } = await team(1, 1);
      const [added, applicant, leader] = [id + 51, id + 52, id + 53];
      for (const person of [added, applicant, leader]) await addPerson(person, 1);
      await run(`INSERT INTO team_applications (id, team_id, person_id) VALUES (${id}, ${id}, ${applicant})`);
      const decider = { id: lead, email: 'lead@example.test' };
      const wizard: MinistryWizardInput = {
        name_en: `Meanwhile ${id}`, name_zh: '', category: 'care', icon: '', intro_en: null, intro_zh: null, leader_person_id: leader,
        actor_person_id: lead, meeting_time: null, positions: [], frequency: 'irregular', autoGenerate: false,
      };
      const before = await rows('SELECT (SELECT COUNT(*) FROM ministries) AS ministries, (SELECT COUNT(*) FROM teams) AS teams');

      expect(await addTeamMember(meanwhile(change(added)), id, added, lead)).toBe(false);
      const review = { applicationId: id, teamId: id, approve: true, anyAge: false, confirmed: false, decider };
      // The application of a deleted person is not in any list.
      const gone = name === 'deleted';
      expect(await reviewApplication(meanwhile(change(applicant)), getDb(), review)).toBe(gone ? 'ok' : 'staff');
      expect(await createMinistryFromWizard(meanwhile(change(leader)), wizard)).toBeNull();

      expect(await rows('SELECT (SELECT COUNT(*) FROM ministries) AS ministries, (SELECT COUNT(*) FROM teams) AS teams')).toEqual(before);
      expect(await rows(`SELECT status FROM team_applications WHERE id = ${id}`)).toEqual([{ status: 'P' }]);
      for (const person of [added, applicant, leader]) {
        expect(await one(`SELECT COUNT(*) AS n FROM team_members WHERE person_id = ${person}`)).toBe(0);
        expect(await entries(person)).toBe(0);
      }
      // Staff who have confirmed somebody under 18 can go on; nobody else can be confirmed.
      const young = name === 'under 18' || name === 'child of a household';
      expect(await reviewApplication(campus(1), getDb(), { ...review, anyAge: true })).toEqual(young ? { young: `Person ${applicant}` } : gone ? 'ok' : 'inactive');
      expect(await reviewApplication(campus(1), getDb(), { ...review, anyAge: true, confirmed: true })).toBe(young ? 'decided' : gone ? 'ok' : 'inactive');
      expect(await addTeamMember(campus(1), id, added, lead, true)).toBe(young);
      expect((await createMinistryFromWizard(campus(1), { ...wizard, leader_any_age: true })) !== null).toBe(young);
    });

    it('asks staff when an applicant turns out to be under 18 meanwhile', async () => {
      const { id, people: [lead] } = await team(1, 1);
      await addPerson(id + 51, 1);
      await run(`INSERT INTO team_applications (id, team_id, person_id) VALUES (${id}, ${id}, ${id + 51})`);
      expect(await reviewApplication(meanwhile(`UPDATE people SET birthday = '${YOUNG}' WHERE id = ${id + 51}`), getDb(), {
        applicationId: id, teamId: id, approve: true, anyAge: true, confirmed: false, decider: { id: lead, email: 'lead@example.test' },
      })).toEqual({ young: `Person ${id + 51}` });
      expect(await decideApplication(campus(2), id, false, { id: lead, email: 'lead@example.test' }, id)).toBeNull();
    });
  });

  describe('entries from earlier versions that name another campus', () => {
    it('members are listed, can be changed and removed, and adding them again writes no audit entry', async () => {
      const { id, people: [lead] } = await team(2, 1);
      const old = id + 51;
      await addPerson(old, 2);
      const again = () => run(`INSERT INTO team_members (team_id, person_id) VALUES (${id}, ${old})`);
      await again();
      for (const db of [campus(2), getDb()]) expect((await roster(db, id)).map(([person]) => person)).toEqual([lead, old]);
      expect((await listAssignable(campus(2), id)).map((m) => Number(m.person_id))).toEqual([lead, old]);
      await setTeamLeader(campus(1), id, old, true);
      expect(await rows(`SELECT is_leader FROM team_members WHERE person_id = ${old}`)).toEqual([{ is_leader: 0 }]);
      await setTeamLeader(campus(2), id, old, true);
      expect(await rows(`SELECT is_leader FROM team_members WHERE person_id = ${old}`)).toEqual([{ is_leader: 1 }]);
      for (let i = 0; i < 3; i++) expect(await addTeamMember(campus(2), id, old, lead)).toBe(true);
      expect(await entries(old)).toBe(0);
      expect(await rows(`SELECT campus_id, is_leader FROM team_members WHERE person_id = ${old}`)).toEqual([{ campus_id: 2, is_leader: 1 }]);
      await run(`DELETE FROM team_members WHERE person_id = ${old}`);
      await again();
      await removeTeamMember(campus(1), id, old, lead);
      expect(await one(`SELECT COUNT(*) AS n FROM team_members WHERE person_id = ${old}`)).toBe(1);
      await removeTeamMember(campus(2), id, old, lead);
      expect(await one(`SELECT COUNT(*) AS n FROM team_members WHERE person_id = ${old}`)).toBe(0);
      expect(await rows(`SELECT campus_id FROM identity_audit_events WHERE subject_person_id = ${old}`)).toEqual([{ campus_id: 2 }]);
    });

    it('open places, totals and availability count by plan and team', async () => {
      const { id, people: [lead, second] } = await team(2, 2, 2);
      await run(`UPDATE team_members SET campus_id = 1 WHERE team_id = ${id}`, `UPDATE plan_positions SET campus_id = 1 WHERE plan_id = ${id}`);
      for (const db of [campus(2), getDb()]) expect((await listOpenSlotsForPerson(db, second, 'en')).map((s) => [s.plan_id, Number(s.taken)])).toEqual([[id, 0]]);
      expect(await listOpenSlotsForPerson(campus(1), second, 'en')).toEqual([]);
      await run(`INSERT INTO roster_assignments (plan_id, position_id, person_id) VALUES (${id}, ${id}, ${lead})`);
      for (const db of [campus(2), getDb()]) {
        expect((await listOpenSlotsForPerson(db, second, 'en')).map((s) => Number(s.taken))).toEqual([1]);
        expect(await listOpenSlotsForPerson(db, lead, 'en')).toEqual([]);
        expect((await listPlanFills(db, [id])).map((f) => [Number(f.needed), Number(f.filled)])).toEqual([[2, 1]]);
        expect((await getTeamAvailability(db, id, 'en')).rows.map((row) => row.cells.map((cell) => cell.state))).toEqual([['scheduled'], ['available']]);
      }
      expect(await listPlanFills(campus(1), [id])).toEqual([]);
    });

    it('an application shows only a gifts result of the campus of its team', async () => {
      const { id } = await team(2, 1);
      await addPerson(id + 51, 2);
      await run(`INSERT INTO team_applications (id, campus_id, team_id, person_id) VALUES (${id}, 2, ${id}, ${id + 51})`, gift(id + 51, 1));
      const badge = async () => (await listPendingApplicationsForTeams(campus(2), [id], 'en')).map((a) => Number(a.has_gifts));
      expect(await badge()).toEqual([0]);
      await run(gift(id + 51, 2));
      expect(await badge()).toEqual([1]);
    });

    describe('the statements of the upgrade notes', () => {
      const block = (name: string) => new RegExp(`-- ${name}\\s([^\\x60]+)\\x60`).exec(guide)![1].split(';').map((sql) => sql.trim()).filter(Boolean);
      const twice = async (statements: string[]) => { for (let i = 0; i < 2; i++) await run(...statements); };
      const move = (ministry: number, to: number, sql: string[], services = [0]) => sql.map((text) => text
        .replace(/SET campus_id = 2\b/, `SET campus_id = ${to}`).replace(/<> 2\b/g, `<> ${to}`).replace(/\b12\b/g, String(ministry)).replace(/\b34\b/g, services.join(', ')));
      const remove = (plan: number, position: number) => block('remove-position-of-another-campus')
        .map((sql) => sql.replace(/\b56\b/, String(plan)).replace(/\b78\b/, String(position)));
      const needs = () => rows('SELECT plan_id, position_id, needed, open_signup FROM plan_positions ORDER BY plan_id, position_id');
      const all = async (name: string, ids: number[]) => (await rows(block(name)[0]))
        .filter((row) => ids.includes(Number(row.team_id)) || ids.includes(Number(row.plan_id)))
        .map((row) => [row.entry, row.person_id === null ? null : Number(row.person_id), Number(row.stored_campus), Number(row.expected_campus ?? row.other_campus)]);
      const teams = (...ids: number[]) => all('list-team-campus-differences', ids);
      const dates = (...ids: number[]) => all('list-campus-differences', ids);
      const types = async (ministry: number) => (await rows(move(ministry, 2, block('list-ministry-service-types'))[0]))
        .map((row) => [row.service_type_id, row.bulletins, row.sermons, row.attendance, row.checkin_links, row.newcomer_cards, row.other_teams].map(Number));
      /** A ministry with a team, as an earlier version stored it: in campus `stored`, with people of campus 2. */
      async function ministry(stored: number, service: number, own = 1) {
        const made = await team(2, 2, 3);
        await run(`INSERT INTO ministries (id, campus_id, slug, category, icon) VALUES (${made.id}, ${stored}, 'moved-${made.id}', 'care', '')`,
          `INSERT INTO ministry_i18n (ministry_id, campus_id, locale, name) VALUES (${made.id}, ${stored}, 'en', 'Moved ${made.id}')`,
          `UPDATE teams SET campus_id = ${own}, ministry_id = ${made.id} WHERE id = ${made.id}`, `UPDATE team_i18n SET campus_id = ${own} WHERE team_id = ${made.id}`,
          `UPDATE positions SET campus_id = ${own} WHERE id = ${made.id}`, `UPDATE position_i18n SET campus_id = ${own} WHERE position_id = ${made.id}`,
          `UPDATE team_members SET campus_id = 1 WHERE team_id = ${made.id}`, `UPDATE plan_positions SET campus_id = 1 WHERE plan_id = ${made.id}`,
          `UPDATE plans SET campus_id = 1 WHERE id = ${made.id}`, `UPDATE service_types SET campus_id = ${service} WHERE id = ${made.id}`,
          `UPDATE service_type_i18n SET campus_id = ${service} WHERE service_type_id = ${made.id}`);
        return made;
      }
      const campuses = (id: number) => rows(`SELECT mi.campus_id AS a, mn.campus_id AS b, tm.campus_id AS c, tn.campus_id AS d, pos.campus_id AS e, pn.campus_id AS f,
          pp.campus_id AS g, p.campus_id AS h, st.campus_id AS i, sn.campus_id AS j, (SELECT MIN(own.campus_id) FROM team_members own WHERE own.team_id = tm.id) AS k
        FROM ministries mi JOIN ministry_i18n mn ON mn.ministry_id = mi.id JOIN teams tm ON tm.ministry_id = mi.id JOIN team_i18n tn ON tn.team_id = tm.id
        JOIN positions pos ON pos.team_id = tm.id JOIN position_i18n pn ON pn.position_id = pos.id JOIN plan_positions pp ON pp.position_id = pos.id
        JOIN plans p ON p.id = pp.plan_id JOIN service_types st ON st.id = p.service_type_id JOIN service_type_i18n sn ON sn.service_type_id = st.id WHERE mi.id = ${id}`);
      const NORTH = [{ a: 2, b: 2, c: 2, d: 2, e: 2, f: 2, g: 2, h: 2, i: 2, j: 2, k: 2 }];
      const moveAndCorrect = (id: number, ...services: number[]) => twice([...move(id, 2, block('move-ministry-to-campus'), services.length ? services : [0]), ...block('correct-campus-differences')]);

      it('return nothing for entries in the right campus, and correct dates and members', async () => {
        const { id, people: [lead, second] } = await team(2, 2, 2);
        const south = await team(1, 1);
        expect([await teams(id, south.id), await dates(id, south.id)]).toEqual([[], []]);
        await run(`UPDATE plans SET campus_id = 1 WHERE id = ${id}`, `UPDATE plan_positions SET campus_id = 1 WHERE plan_id = ${id}`,
          `INSERT INTO roster_assignments (plan_id, position_id, person_id) VALUES (${id}, ${id}, ${second})`,
          `UPDATE team_members SET campus_id = 1 WHERE person_id = ${lead}`);
        expect((await dates(id)).map(([entry]) => entry)).toEqual(['service date', 'team member']);
        const before = await needs();
        await run(...remove(id, id)); // also before the correction, a position of the right campus stays
        await twice(block('correct-campus-differences'));
        expect(await dates(id, south.id)).toEqual([]);
        expect(await needs()).toEqual(before);
        expect(await onPlan(campus(2), id)).toEqual([[second, 0]]);
        // Once the plan is right, an assignment alone is found too.
        await run(`UPDATE roster_assignments SET campus_id = 1 WHERE plan_id = ${id}`, `UPDATE plan_positions SET campus_id = 1 WHERE plan_id = ${id}`);
        expect((await dates(id)).map(([entry]) => entry)).toEqual(['assignment', 'needed position']);
        await run(...block('correct-campus-differences'));
      });

      it.each([
        ['ministry, team and service type', 1, 1, 1],
        ['ministry and team', 1, 2, 1],
        ['team', 2, 2, 1],
        ['service type', 2, 1, 2],
      ])('find and move what was stored in the wrong campus: %s', async (_name, stored, service, own) => {
        const { id, people: [lead, second] } = await ministry(stored, service, own);
        const other = await ministry(1, 1); // another ministry stays as it is
        const untouched = await campuses(other.id);
        expect(await assign(getDb(), id, second)).toBe('not_member');
        expect((await teams(id)).filter(([entry]) => entry === 'member outside the campus')).toEqual(own === 2 ? [] : [lead, second].map((person) => ['member outside the campus', person, 1, 2]));
        expect((await dates(id)).some(([entry]) => entry === 'team of another campus')).toBe(own !== service);
        expect((await teams(id)).some(([entry]) => entry === 'team')).toBe(stored !== own);
        expect(await types(id)).toEqual(service === 1 ? [[id, 0, 0, 0, 0, 0, 0]] : []);
        const before = await needs();
        await run(...remove(id, id));
        expect(await needs()).toEqual(before);
        await moveAndCorrect(id, ...(service === 1 ? [id] : []));
        expect(await campuses(id)).toEqual(NORTH);
        expect([await teams(id), await dates(id), await types(id)]).toEqual([[], [], []]);
        expect((await campuses(other.id)).map(({ g, h, i, k, ...rest }) => rest)).toEqual(untouched.map(({ g, h, i, k, ...rest }) => rest));
        await run(...remove(id, id));
        expect(await needs()).toEqual(before);
        expect(await addTeamMember(campus(2), id, lead, lead)).toBe(true);
        expect(await assign(campus(2), id, second)).toBe('ok');
      });

      it('say when a service type stays, and leave it', async () => {
        const { id } = await ministry(1, 1);
        const shared = await ministry(1, 1);
        const SOUTH = Number((await campuses(shared.id))[0].i);
        await run(`INSERT INTO bulletins (service_type_id, bulletin_date) VALUES (${id}, '${DAY(4)}')`,
          `INSERT INTO plan_positions (plan_id, position_id, needed) VALUES (${shared.id}, ${id}, 1)`);
        expect(await types(id)).toEqual([[id, 1, 0, 0, 0, 0, 0], [shared.id, 0, 0, 0, 0, 0, 1]]);
        const before = await needs();
        await moveAndCorrect(id); // not named: a service type that is right where it is
        await moveAndCorrect(id, id, shared.id);
        const service = (type: number) => one(`SELECT campus_id AS n FROM service_types WHERE id = ${type}`);
        expect([await service(id), await service(shared.id)]).toEqual([1, SOUTH]);
        // The second ministry takes the shared service type with it.
        await moveAndCorrect(shared.id, shared.id);
        expect([await service(id), await service(shared.id)]).toEqual([1, 2]);
        expect(await needs()).toEqual(before);
      });

      it('remove one position that does not belong on a date, and only without people', async () => {
        const south = await team(1, 2, 2);
        const north = await team(2, 2, 2);
        await run(`INSERT INTO plan_positions (plan_id, position_id, needed, open_signup) VALUES (${south.id}, ${north.id}, 1, 1)`,
          `INSERT INTO roster_assignments (plan_id, position_id, person_id, status) VALUES (${south.id}, ${north.id}, ${north.people[1]}, 'D')`);
        expect(await dates(south.id)).toEqual([['team of another campus', null, 2, 1]]);
        const before = await needs();
        const delta = async () => before.length - (await needs()).length;
        const sql = remove(south.id, north.id);
        await run(...sql); // somebody who declined counts as well
        expect(await delta()).toBe(0);
        await run(`UPDATE roster_assignments SET deleted_at = '2036-01-01 00:00:00' WHERE plan_id = ${south.id}`, leave(north.people[1]), ...sql);
        expect(await delta()).toBe(0); // the first query lists the team
        await run(`UPDATE campus_memberships SET active = 1 WHERE person_id = ${north.people[1]}`, ...remove(south.id, south.id), ...remove(north.id, north.id));
        expect(await delta()).toBe(0); // positions in their own campus
        await twice(sql);
        expect(await delta()).toBe(1);
        expect(await dates(south.id)).toEqual([]);
      });

      it('list assignments without a position, and planning events of another campus', async () => {
        const { id, people: [, second] } = await team(2, 2, 2);
        await run(`INSERT INTO planning_events (id, campus_id, event_date, start_time, plan_id) VALUES (${id}, 2, '${DAY(4)}', '10:00', ${id})`,
          `INSERT INTO roster_assignments (campus_id, plan_id, position_id, person_id) VALUES (2, ${id}, ${id}, ${second})`);
        const found = async () => [
          (await rows(block('list-planning-differences')[0])).filter((row) => Number(row.plan_id) === id).map((row) => [Number(row.stored_campus), Number(row.plan_campus)]),
          (await rows(block('list-assignments-without-position')[0])).filter((row) => Number(row.plan_id) === id).map((row) => Number(row.person_id)),
        ];
        expect(await found()).toEqual([[], []]);
        await run(`UPDATE planning_events SET campus_id = 1 WHERE id = ${id}`, `DELETE FROM plan_positions WHERE plan_id = ${id}`);
        expect(await found()).toEqual([[[1, 2]], [second]]);
        await setPlanPosition(campus(2), id, id, 1, false);
        expect(await onPlan(campus(2), id)).toEqual([[second, 0]]);
      });
    });
  });

  it('lists people with equal numbers in the serving report by name, then by number', async () => {
    const { id, people } = await team(1, 4, 9);
    const names = ['Zoe', 'Abe', 'Zoe', 'Mia'];
    for (const [i, person] of people.entries()) await run(`UPDATE people SET display_name = '${names[i]} Report' WHERE id = ${person}`);
    for (const person of [people[2], people[0], people[3], people[1]]) expect(await assign(campus(1), id, person)).toBe('ok');
    const report = (await listServeReport(campus(1), DAY(1), DAY(2))).map((row) => Number(row.person_id)).filter((person) => people.includes(person));
    expect(report).toEqual([people[1], people[3], people[0], people[2]]);
  });
}
