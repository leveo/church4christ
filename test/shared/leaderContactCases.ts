// Whose contact details a team leader needs, on D1 and PostgreSQL. Made-up data.
import { beforeEach, describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { addDays, todayInTz } from '../../src/lib/dates';
import { leaderMayContact } from '../../src/lib/teamDb';

const LEADER = 8901;
const PERSON = 8902;
const TEAM = 8900;

export function leaderContactCases(open: () => AppDb) {
  const run = async (...statements: string[]) => {
    for (const sql of statements) await open().prepare(sql).run();
  };

  beforeEach(async () => {
    await run(
      'DELETE FROM roster_assignments WHERE person_id BETWEEN 8900 AND 8999',
      'DELETE FROM team_applications WHERE person_id BETWEEN 8900 AND 8999',
      'DELETE FROM team_members WHERE person_id BETWEEN 8900 AND 8999',
      'DELETE FROM plans WHERE id BETWEEN 8900 AND 8999',
      'DELETE FROM service_types WHERE id BETWEEN 8900 AND 8999',
      'DELETE FROM positions WHERE id BETWEEN 8900 AND 8999',
      'DELETE FROM teams WHERE id BETWEEN 8900 AND 8999',
      'DELETE FROM campus_memberships WHERE person_id BETWEEN 8900 AND 8999',
      'DELETE FROM people WHERE id BETWEEN 8900 AND 8999',
      "INSERT INTO campuses (id, slug, name) VALUES (2, 'north', 'North') ON CONFLICT DO NOTHING",
      `INSERT INTO people (id, display_name, email) VALUES
        (${LEADER}, 'Lena Leader', 'lena.leader@example.test'), (${PERSON}, 'Robin Quill', 'robin.quill@example.test')`,
      `INSERT INTO teams (id) VALUES (${TEAM}), (${TEAM + 1})`,
      `INSERT INTO positions (id, team_id) VALUES (${TEAM}, ${TEAM}), (${TEAM + 1}, ${TEAM + 1})`,
      `INSERT INTO team_members (team_id, person_id, is_leader) VALUES (${TEAM}, ${LEADER}, 1), (${TEAM + 1}, ${LEADER}, 0)`,
      'INSERT INTO service_types (id) VALUES (8900)',
      `INSERT INTO plans (id, service_type_id, plan_date) VALUES
        (8900, 8900, '${todayInTz()}'), (8901, 8900, '${addDays(todayInTz(), -1)}')`,
      `INSERT INTO plans (id, service_type_id, plan_date, deleted_at) VALUES (8902, 8900, '${addDays(todayInTz(), 1)}', datetime('now'))`,
    );
  });

  describe('contact details for a team leader', () => {
    const may = (campus = 1) => leaderMayContact(scopeDatabase(open(), campus), LEADER, PERSON);

    it('needs a team, an application or an assignment that the two share', async () => {
      expect(await may()).toBe(false);
    });

    it.each([
      ['a member of the team', `INSERT INTO team_members (team_id, person_id) VALUES (${TEAM}, ${PERSON})`, true],
      ['a member of a team the leader only belongs to', `INSERT INTO team_members (team_id, person_id) VALUES (${TEAM + 1}, ${PERSON})`, false],
      ['a pending application', `INSERT INTO team_applications (team_id, person_id) VALUES (${TEAM}, ${PERSON})`, true],
      ['a declined application', `INSERT INTO team_applications (team_id, person_id, status) VALUES (${TEAM}, ${PERSON}, 'R')`, false],
      ['an application to another team', `INSERT INTO team_applications (team_id, person_id) VALUES (${TEAM + 1}, ${PERSON})`, false],
      ['an assignment today', `INSERT INTO roster_assignments (plan_id, position_id, person_id) VALUES (8900, ${TEAM}, ${PERSON})`, true],
      ['a past assignment', `INSERT INTO roster_assignments (plan_id, position_id, person_id) VALUES (8901, ${TEAM}, ${PERSON})`, false],
      ['a declined assignment', `INSERT INTO roster_assignments (plan_id, position_id, person_id, status) VALUES (8900, ${TEAM}, ${PERSON}, 'D')`, false],
      ['a removed assignment', `INSERT INTO roster_assignments (plan_id, position_id, person_id, deleted_at) VALUES (8900, ${TEAM}, ${PERSON}, datetime('now'))`, false],
      ['an assignment in a deleted plan', `INSERT INTO roster_assignments (plan_id, position_id, person_id) VALUES (8902, ${TEAM}, ${PERSON})`, false],
      ['an assignment in another team', `INSERT INTO roster_assignments (plan_id, position_id, person_id) VALUES (8900, ${TEAM + 1}, ${PERSON})`, false],
    ])('%s', async (_name, change, expected) => {
      await run(change);
      expect(await may()).toBe(expected);
    });

    it('ends with the leader role, the team and the campus', async () => {
      await run(`INSERT INTO team_members (team_id, person_id) VALUES (${TEAM}, ${PERSON})`);
      expect(await may()).toBe(true);
      expect(await may(2)).toBe(false);
      await run(`UPDATE teams SET deleted_at = datetime('now') WHERE id = ${TEAM}`);
      expect(await may()).toBe(false);
      await run(`UPDATE teams SET deleted_at = NULL WHERE id = ${TEAM}`, `UPDATE team_members SET is_leader = 0 WHERE person_id = ${LEADER}`);
      expect(await may()).toBe(false);
    });
  });
}
