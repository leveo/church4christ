// What each login sees and can do on a person's profile and a team page, against the built
// worker. test/e2e-pg runs the same file on PostgreSQL. Made-up data.
import { env } from 'cloudflare:test';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { addDays, todayInTz } from '../../src/lib/dates';
import { openDb } from '../../src/lib/dbProvider';
import { attendanceModulesBody } from './attendanceHelpers';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

// Dev seed: Sarah leads team 1 (Mark is in it) and Ben leads team 2. Every other login is added here.
const LOGINS = {
  member: [5, 'mark.liu@example.com'],
  'member without a team': [4, 'grace.lin@example.com'],
  'leader of this team': [3, 'sarah.johnson@example.com'],
  'leader of another team': [8, 'ben.wu@example.com'],
  'group leader': [80, 'greta.group@example.test'],
  editor: [81, 'eddie.editor@example.test'],
  'editor who leads another team': [82, 'edna.editor@example.test'],
  'staff with People': [83, 'pia.people@example.test'],
  'staff with People who leads another team': [84, 'paul.people@example.test'],
  'staff with Serve': [85, 'sven.serve@example.test'],
  'super administrator': [1, 'admin@example.com'],
} as const;
type Login = keyof typeof LOGINS;
const NEW = '80,81,82,83,84,85,90,91,92,95';

async function as(login: Login | null): Promise<Record<string, string>> {
  if (!login) return {};
  const [id, email] = LOGINS[login];
  const secret = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
  return { cookie: `${SESSION_COOKIE}=${await mintSession(secret, { id, email, sessionEpoch: 0 })}` };
}

async function withDb<T>(use: (db: AppDb) => Promise<T>): Promise<T> {
  const { db, end } = openDb(env);
  try {
    return await use(db);
  } finally {
    await end();
  }
}
const run = (...statements: string[]) => withDb(async (db) => {
  for (const sql of statements) await db.prepare(sql).run();
});
// The counters for invitations work over all tests of this file.
beforeEach(() => run('DELETE FROM newcomer_rate_limits'));

const count = (sql: string) => withDb(async (db) => Number(await db.prepare(sql).first('n')));

beforeAll(() => run(
  `INSERT INTO people (id, first_name, last_name, display_name, email, phone, role, admin_areas) VALUES
    (80, 'Greta', 'Group', 'Greta Group', 'greta.group@example.test', NULL, 'member', ''),
    (81, 'Eddie', 'Editor', 'Eddie Editor', 'eddie.editor@example.test', NULL, 'editor', ''),
    (82, 'Edna', 'Editor', 'Edna Editor', 'edna.editor@example.test', NULL, 'editor', ''),
    (83, 'Pia', 'People', 'Pia People', 'pia.people@example.test', NULL, 'admin', 'people'),
    (84, 'Paul', 'People', 'Paul People', 'paul.people@example.test', NULL, 'admin', 'people'),
    (85, 'Sven', 'Serve', 'Sven Serve', 'sven.serve@example.test', NULL, 'admin', 'serve'),
    (90, 'Tara', 'Member', 'Tara Member', 'tara.member@example.test', '+1 202 555 0190', 'member', ''),
    (91, 'Ines', 'Interest', 'Ines Interest', 'ines.interest@example.test', '+1 202 555 0191', 'member', ''),
    (92, 'Otto', 'Off', 'Otto Off', 'otto.off@example.test', '+1 202 555 0192', 'member', ''),
    (95, 'Dana', 'Deleted', 'Dana Deleted', 'dana.deleted@example.test', NULL, 'member', '')`,
  'UPDATE people SET active = 0 WHERE id = 92',
  "UPDATE people SET deleted_at = datetime('now') WHERE id = 95",
  "INSERT INTO campus_memberships (campus_id, person_id, role, admin_areas, active) SELECT 1, id, role, admin_areas, 1 FROM people WHERE id BETWEEN 80 AND 85 ON CONFLICT (campus_id, person_id) DO UPDATE SET role = excluded.role, admin_areas = excluded.admin_areas",
  'INSERT INTO team_members (team_id, person_id, is_leader) VALUES (1, 90, 0), (1, 92, 0), (2, 82, 1), (2, 84, 1)',
  "INSERT INTO person_interests (person_id, category) VALUES (91, 'worship')",
  "INSERT INTO group_members (id, group_id, person_id, display_name, is_admin) VALUES (90, 1, 80, 'Greta Group', 1)",
));

afterAll(() => run(
  `DELETE FROM group_members WHERE person_id IN (${NEW})`,
  `DELETE FROM person_interests WHERE person_id IN (${NEW})`, `DELETE FROM team_members WHERE person_id IN (${NEW})`,
  `DELETE FROM campus_memberships WHERE person_id IN (${NEW})`, `DELETE FROM people WHERE id IN (${NEW})`,
));

describe('email and phone on /profile/[id]', () => {
  // Tara is in team 1, Ines in no team, Otto in team 1 with the account switched off.
  it.each<[Login | null, number, string[]]>([
    [null, 303, []],
    ['member', 403, []],
    ['member without a team', 403, []],
    ['group leader', 403, []],
    ['editor', 403, []],
    ['staff with People', 403, []],
    ['leader of another team', 200, []],
    ['editor who leads another team', 200, []],
    ['leader of this team', 200, ['tara']],
    ['staff with People who leads another team', 200, ['tara', 'ines', 'otto']],
    ['staff with Serve', 200, ['tara', 'ines', 'otto']],
    ['super administrator', 200, ['tara', 'ines', 'otto']],
  ])('%s: %i, contact details of %j', async (login, status, contacts) => {
    const who = await as(login);
    for (const [id, key, name, email, phone] of [
      [90, 'tara', 'Tara Member', 'tara.member@example.test', '555 0190'],
      [91, 'ines', 'Ines Interest', 'ines.interest@example.test', '555 0191'],
      [92, 'otto', 'Otto Off', 'otto.off@example.test', '555 0192'],
    ] as const) {
      const res = await get(`/en/profile/${id}`, who);
      const body = await res.text();
      expect(res.status, key).toBe(status);
      expect(body.includes(email), `${key} email`).toBe(contacts.includes(key));
      expect(body.includes(phone), `${key} phone`).toBe(contacts.includes(key));
      if (status === 200) {
        for (const kept of [name, 'Serving history']) expect(body, key).toContain(kept);
      }
    }
    const deleted = await get('/en/profile/95', who);
    expect(deleted.status).toBe(status === 200 ? 404 : status);
    expect(await deleted.text()).not.toContain('dana.deleted@example.test');
  });

  it('follows a change of the team during the session', async () => {
    const who = await as('leader of this team');
    const shows = async () => (await (await get('/en/profile/90', who)).text()).includes('tara.member@example.test');
    expect(await shows()).toBe(true);
    await run('DELETE FROM team_members WHERE team_id = 1 AND person_id = 90');
    expect(await shows()).toBe(false);
    await run('INSERT INTO team_members (team_id, person_id) VALUES (1, 90)');
    expect(await shows()).toBe(true);
  });
});

describe('contact details for each reason, in two campuses', () => {
  // Sarah leads team 1 in the main campus and team 86 in the north. Every person is in both campuses.
  const PEOPLE = [[86, 'applicant'], [87, 'assigned'], [88, 'declined'], [89, 'past']] as const;
  const today = todayInTz();
  const clean = [
    'DELETE FROM roster_assignments WHERE person_id BETWEEN 86 AND 89', 'DELETE FROM team_applications WHERE person_id BETWEEN 86 AND 89',
    'DELETE FROM plans WHERE id BETWEEN 860 AND 863', 'DELETE FROM service_types WHERE id IN (860, 861)', 'DELETE FROM positions WHERE id IN (860, 861)',
    'DELETE FROM team_members WHERE team_id = 86', 'DELETE FROM teams WHERE id = 86',
    'DELETE FROM campus_memberships WHERE person_id BETWEEN 86 AND 89 OR (campus_id = 2 AND person_id = 3)', 'DELETE FROM people WHERE id BETWEEN 86 AND 89',
    'UPDATE campuses SET active = 0 WHERE id = 2',
  ];
  // The team, position, service type and plans of one campus, and how the people belong to them.
  const links = (campus: number, team: number, base: number) => [
    `INSERT INTO positions (id, campus_id, team_id) VALUES (${base}, ${campus}, ${team})`,
    `INSERT INTO service_types (id, campus_id) VALUES (${base}, ${campus})`,
    `INSERT INTO plans (id, campus_id, service_type_id, plan_date) VALUES (${base}, ${campus}, ${base}, '${addDays(today, 7)}'), (${base + 2}, ${campus}, ${base}, '${addDays(today, -7)}')`,
    `INSERT INTO team_applications (campus_id, team_id, person_id) VALUES (${campus}, ${team}, 86)`,
    `INSERT INTO roster_assignments (campus_id, plan_id, position_id, person_id, status) VALUES
      (${campus}, ${base}, ${base}, 87, 'U'), (${campus}, ${base}, ${base}, 88, 'D'), (${campus}, ${base + 2}, ${base}, 89, 'C')`,
  ];
  const shown = async (who: Record<string, string>, campus = '') => {
    const cookie = `${who.cookie}${campus ? `; c4c_campus=${campus}` : ''}`;
    const found: string[] = [];
    for (const [id, name] of PEOPLE) {
      const res = await get(`/en/profile/${id}`, { cookie });
      expect(res.status, name).toBe(200);
      const body = await res.text();
      expect(body.includes(`+1 202 555 08${id}`), name).toBe(body.includes(`${name}@example.test`));
      if (body.includes(`${name}@example.test`)) found.push(name);
    }
    return found;
  };

  beforeAll(() => run(
    "INSERT INTO campuses (id, slug, name) VALUES (2, 'north', 'North') ON CONFLICT (id) DO UPDATE SET active = 1",
    ...PEOPLE.map(([id, name]) => `INSERT INTO people (id, display_name, email, phone) VALUES (${id}, 'Case ${name}', '${name}@example.test', '+1 202 555 08${id}')`),
    'INSERT INTO campus_memberships (campus_id, person_id, active) SELECT 2, id, 1 FROM people WHERE id = 3 OR id BETWEEN 86 AND 89',
    'INSERT INTO teams (id, campus_id) VALUES (86, 2)',
    'INSERT INTO team_members (campus_id, team_id, person_id, is_leader) VALUES (2, 86, 3, 1)',
  ));
  afterAll(() => run(...clean));

  it('shows an applicant and an assigned person to the leader, in the campus of the team', async () => {
    const leader = await as('leader of this team');
    expect(await shown(leader, 'main')).toEqual([]);
    await run(...links(1, 1, 860));
    expect(await shown(leader, 'main')).toEqual(['applicant', 'assigned']);
    expect(await shown(leader, 'north')).toEqual([]);
    expect(await shown(await as('leader of another team'))).toEqual([]);
    await run(...links(2, 86, 861));
    await run('DELETE FROM team_applications WHERE campus_id = 1 AND person_id = 86');
    expect(await shown(leader, 'north')).toEqual(['applicant', 'assigned']);
    expect(await shown(leader, 'main')).toEqual(['assigned']);
  });

  it('ends for a former leader in the same session', async () => {
    const who = await as('leader of this team');
    const cookie = `${who.cookie}; c4c_campus=north`;
    expect(await shown(who, 'north')).toEqual(['applicant', 'assigned']);
    await run('UPDATE team_members SET is_leader = 0 WHERE team_id = 86 AND person_id = 3');
    expect((await get('/en/profile/87', { cookie })).status).toBe(403);
    expect((await post('/en/profile/87', '_action=invite&team_id=86', { cookie })).status).toBe(403);
    // Still a leader in the main campus, and there only for the people of that team.
    expect(await shown(who, 'main')).toEqual(['assigned']);
  });
});

describe('suggested volunteers on /serve/teams/1', () => {
  const invite = (who: Record<string, string>, id: number) => post('/en/serve/teams/1', `_action=invite&person_id=${id}`, who);
  const invited = (email: string) => count(`SELECT COUNT(*) AS n FROM email_log WHERE kind = 'outreach' AND to_email = '${email}'`);

  it.each<[Login | null, number, boolean]>([
    [null, 303, false],
    ['member', 200, false],
    ['member without a team', 403, false],
    ['group leader', 403, false],
    ['editor', 403, false],
    ['staff with People', 303, false],
    ['leader of another team', 303, false],
    ['editor who leads another team', 303, false],
    ['staff with People who leads another team', 303, false],
    ['leader of this team', 200, true],
    ['staff with Serve', 200, true],
    ['super administrator', 200, true],
  ])('%s: %i, can ask: %j', async (login, status, canAsk) => {
    const who = await as(login);
    const res = await get('/en/serve/teams/1', who);
    const body = await res.text();
    expect(res.status).toBe(status);
    expect(body.includes('Ines Interest')).toBe(canAsk);
    expect(body.includes('Invite to serve')).toBe(canAsk);
    expect(body).not.toContain('ines.interest@example.test');

    const before = await invited('ines.interest@example.test');
    const sent = await invite(who, 91);
    expect(sent.headers.get('location') === '/en/serve/teams/1?invited=1').toBe(canAsk);
    expect(await invited('ines.interest@example.test')).toBe(before + (canAsk ? 1 : 0));
  });

  it('invites a suggested volunteer also when People is off, and nobody else', async () => {
    const admin = await as('super administrator');
    const leader = await as('leader of this team');
    expect((await post('/admin/settings', attendanceModulesBody(['people']), admin)).status).toBe(303);
    try {
      expect(await (await get('/en/serve/teams/1', leader)).text()).toContain('Invite to serve');
      const before = await invited('ines.interest@example.test');
      expect((await invite(leader, 91)).headers.get('location')).toBe('/en/serve/teams/1?invited=1');
      expect(await invited('ines.interest@example.test')).toBe(before + 1);
      const all = await count("SELECT COUNT(*) AS n FROM email_log WHERE kind = 'outreach'");
      // In the team already, not suggested, switched off, unknown.
      for (const [id, reason] of [[90, 'member'], [80, 'not-listed'], [92, 'member'], [99999, 'not-listed']] as const) {
        expect((await invite(leader, id)).headers.get('location'), String(id)).toBe(`/en/serve/teams/1?invited=${reason}`);
      }
      expect((await post('/en/profile/91', '_action=invite&team_id=1', leader)).status).toBe(404);
      expect(await count("SELECT COUNT(*) AS n FROM email_log WHERE kind = 'outreach'")).toBe(all);
    } finally {
      expect((await post('/admin/settings', attendanceModulesBody([]), admin)).status).toBe(303);
    }
  });
});
