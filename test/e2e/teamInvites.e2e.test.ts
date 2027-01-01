// Adding, inviting and approving people on the pages of a serving team, for each kind of
// sign-in and for two campuses, against the built worker. test/e2e-pg runs the same file on
// PostgreSQL. Made-up data. The audit history only grows, so the people stay in the database.
import { env } from 'cloudflare:test';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { openDb } from '../../src/lib/dbProvider';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

// Dev seed: Sarah leads team 1 (worship, Mark is in it) and Ben leads team 2.
const LOGINS = {
  leader: [3, 'sarah.johnson@example.com', ''],
  'staff who lead only this team': [801, 'pia.people@example.test', ''],
  'staff with Serve': [802, 'sven.serve@example.test', ''],
  'super administrator': [1, 'admin@example.com', ''],
  'super administrator, all campuses': [1, 'admin@example.com', 'all'],
  member: [5, 'mark.liu@example.com', ''],
  'leader of another team': [8, 'ben.wu@example.com', ''],
  'former leader': [803, 'fred.former@example.test', ''],
  'leader in the north': [804, 'nils.north@example.test', 'north'],
} as const;
type Login = keyof typeof LOGINS;
const LEADERS: Login[] = ['leader', 'staff who lead only this team'];
const SERVING: Login[] = ['staff with Serve', 'super administrator', 'super administrator, all campuses'];
const NOBODY: Login[] = ['member', 'leader of another team', 'former leader', 'leader in the north'];

const ADA = 810; // adult, suggested for worship
const YUNA = 811; // under 18 by birthday, suggested
const CORA = 812; // child of a household, suggested
const OTTO = 813; // switched off, suggested
const NORA = 814; // only in the north, suggested
const OLGA = 815; // adult, not suggested
const NORTH_TEAM = 820;
const YOUNG_TEXT = 'as under 18';
const BIRTHDAY = `${new Date().getUTCFullYear() - 10}-06-07`;

async function as(login: Login): Promise<Record<string, string>> {
  const [id, email, campus] = LOGINS[login];
  const secret = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
  return { cookie: `${SESSION_COOKIE}=${await mintSession(secret, { id, email, sessionEpoch: 0 })}${campus ? `; c4c_campus=${campus}` : ''}` };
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
const count = (sql: string) => withDb(async (db) => Number(await db.prepare(sql).first('n')));
const isMember = (person: number, team = 1) => count(`SELECT COUNT(*) AS n FROM team_members WHERE team_id = ${team} AND person_id = ${person}`);
const invited = (person: number) => count(`SELECT COUNT(*) AS n FROM email_log WHERE kind = 'outreach' AND to_email = (SELECT email FROM people WHERE id = ${person})`);
const lastAudit = () => withDb((db) => db.prepare(`SELECT campus_id, event_type, actor_person_id, subject_person_id FROM identity_audit_events
  WHERE event_type LIKE 'team_member_%' ORDER BY id DESC LIMIT 1`).first<Record<string, unknown>>());
const where = (res: Response) => res.headers.get('location');

beforeAll(() => run(
  "INSERT INTO campuses (id, slug, name) VALUES (2, 'north', 'North') ON CONFLICT DO NOTHING",
  `INSERT INTO people (id, first_name, last_name, display_name, email, role, admin_areas, birthday) VALUES
    (801, 'Pia', 'People', 'Pia People', 'pia.people@example.test', 'admin', 'people', NULL),
    (802, 'Sven', 'Serve', 'Sven Serve', 'sven.serve@example.test', 'admin', 'serve', NULL),
    (803, 'Fred', 'Former', 'Fred Former', 'fred.former@example.test', 'member', '', NULL),
    (804, 'Nils', 'North', 'Nils North', 'nils.north@example.test', 'member', '', NULL),
    (${ADA}, 'Ada', 'Adult', 'Ada Adult', 'ada.adult@example.test', 'member', '', NULL),
    (${YUNA}, 'Yuna', 'Young', 'Yuna Young', 'yuna.young@example.test', 'member', '', '${BIRTHDAY}'),
    (${CORA}, 'Cora', 'Child', 'Cora Child', 'cora.child@example.test', 'member', '', NULL),
    (${OTTO}, 'Otto', 'Off', 'Otto Off', 'otto.off@example.test', 'member', '', NULL),
    (${NORA}, 'Nora', 'North', 'Nora North', 'nora.north@example.test', 'member', '', NULL),
    (${OLGA}, 'Olga', 'Other', 'Olga Other', 'olga.other@example.test', 'member', '', NULL)`,
  "INSERT INTO campus_memberships (campus_id, person_id, role, admin_areas, active) SELECT 1, id, role, admin_areas, 1 FROM people WHERE id BETWEEN 801 AND 815 ON CONFLICT (campus_id, person_id) DO UPDATE SET role = excluded.role, admin_areas = excluded.admin_areas",
  `UPDATE people SET active = 0 WHERE id = ${OTTO}`,
  `UPDATE campus_memberships SET active = 0 WHERE person_id IN (804, ${NORA})`,
  `INSERT INTO campus_memberships (campus_id, person_id, active) VALUES (2, 804, 1), (2, ${NORA}, 1)`,
  "INSERT INTO households (id, campus_id, name) VALUES (800, 2, 'Child Household')",
  `INSERT INTO household_members (id, household_id, campus_id, person_id, display_name, role) VALUES (800, 800, 2, ${CORA}, 'Cora Child', 'child')`,
  `INSERT INTO person_interests (person_id, category) VALUES (${ADA}, 'worship'), (${YUNA}, 'worship'), (${CORA}, 'worship'), (${OTTO}, 'worship'), (${NORA}, 'worship')`,
  `INSERT INTO teams (id, campus_id) VALUES (${NORTH_TEAM}, 2)`,
  `INSERT INTO team_i18n (team_id, campus_id, locale, name) VALUES (${NORTH_TEAM}, 2, 'en', 'North team')`,
  `INSERT INTO team_members (team_id, campus_id, person_id, is_leader) VALUES (1, 1, 801, 1), (1, 1, 803, 0), (${NORTH_TEAM}, 2, 804, 1)`,
  'UPDATE team_members SET is_leader = 0 WHERE person_id = 803',
));
beforeEach(() => run('DELETE FROM newcomer_rate_limits', 'DELETE FROM team_applications WHERE person_id BETWEEN 801 AND 815',
  `DELETE FROM team_members WHERE person_id BETWEEN ${ADA} AND ${OLGA}`));
// The files share one PostgreSQL database, and others expect a single open campus.
afterAll(() => run('UPDATE campuses SET active = 0 WHERE id = 2'));

describe('adding people on the team page', () => {
  const add = async (login: Login, person: number | string, extra = '', team = 1) =>
    post(`/en/serve/teams/${team}`, `_action=addMember&person_id=${person}${extra}`, await as(login));

  it.each(LEADERS)('%s: adults of the campus only', async (login) => {
    const body = await (await get('/en/serve/teams/1', await as(login))).text();
    for (const [id, listed] of [[ADA, true], [OLGA, true], [YUNA, false], [CORA, false], [OTTO, false], [NORA, false]] as const) {
      expect(body.includes(`<option value="${id}"`), String(id)).toBe(listed);
    }
    for (const name of ['Yuna Young', 'Cora Child', 'Otto Off', 'Nora North']) expect(body).not.toContain(name);
    for (const person of [YUNA, CORA, OTTO, NORA, 99999, '3000000000', '']) {
      const res = await add(login, person, '&confirm=1');
      expect(where(res), String(person)).toBe('/en/serve/teams/1?added=0');
    }
    expect(await count(`SELECT COUNT(*) AS n FROM team_members WHERE person_id BETWEEN ${ADA} AND ${OLGA}`)).toBe(0);
    const refused = await (await get('/en/serve/teams/1?added=0', await as(login))).text();
    expect(refused).toContain('Nobody was added.');
    expect(refused).not.toContain('under 18');

    expect(where(await add(login, OLGA))).toBe('/en/serve/teams/1');
    expect(await isMember(OLGA)).toBe(1);
    const entry = { campus_id: 1, actor_person_id: LOGINS[login][0], subject_person_id: OLGA };
    expect(await lastAudit()).toEqual({ ...entry, event_type: 'team_member_added' });
    await post('/en/serve/teams/1', `_action=removeMember&person_id=${OLGA}`, await as(login));
    expect(await isMember(OLGA)).toBe(0);
    expect(await lastAudit()).toEqual({ ...entry, event_type: 'team_member_removed' });
  });

  it.each(SERVING)('%s: also people under 18, after a confirmation', async (login) => {
    for (const person of [YUNA, CORA]) {
      const res = await add(login, person);
      const body = await res.text();
      expect(res.status).toBe(200);
      expect(body).toContain(YOUNG_TEXT);
      expect(body).toContain('child protection rules');
      expect(body).toContain(`name="person_id" value="${person}"`);
      expect(body).not.toContain(BIRTHDAY);
      expect(await isMember(person)).toBe(0);
      expect(where(await add(login, person, '&confirm=1'))).toBe('/en/serve/teams/1');
      expect(await isMember(person)).toBe(1);
    }
    for (const person of [OTTO, NORA, 99999]) expect(where(await add(login, person, '&confirm=1'))).toBe('/en/serve/teams/1?added=0');
  });

  it.each(NOBODY)('%s: nobody', async (login) => {
    expect((await add(login, ADA)).status).not.toBe(200);
    expect(where(await add(login, ADA))).not.toBe('/en/serve/teams/1');
    expect(await isMember(ADA)).toBe(0);
  });

  it('follows the campus of the team', async () => {
    for (const login of ['leader in the north', 'super administrator, all campuses'] as const) {
      const body = await (await get(`/en/serve/teams/${NORTH_TEAM}`, await as(login))).text();
      expect(body).toContain(`<option value="${NORA}"`);
      expect(body).not.toContain(`<option value="${ADA}"`);
      expect(where(await add(login, ADA, '', NORTH_TEAM))).toBe(`/en/serve/teams/${NORTH_TEAM}?added=0`);
      expect(where(await add(login, NORA, '', NORTH_TEAM))).toBe(`/en/serve/teams/${NORTH_TEAM}`);
      expect(await count(`SELECT campus_id AS n FROM team_members WHERE person_id = ${NORA}`)).toBe(2);
      expect(await lastAudit()).toMatchObject({ campus_id: 2, actor_person_id: LOGINS[login][0], subject_person_id: NORA });
      await run(`DELETE FROM team_members WHERE person_id = ${NORA}`);
    }
  });
});

describe('applications', () => {
  const apply = (person: number) => run(`INSERT INTO team_applications (id, team_id, person_id) VALUES (${person}, 1, ${person})`);
  const status = (id: number) => withDb((db) => db.prepare(`SELECT status FROM team_applications WHERE id = ${id}`).first<string>('status'));
  const NOTE = 'The serving staff decide on this application.';
  const team = async (login: Login, id: number, decision: string, extra = '') =>
    post('/en/serve/teams/1', `_action=decideApp&application_id=${id}&decision=${decision}${extra}`, await as(login));
  const board = async (login: Login, id: number, action: string, extra = '') =>
    post('/admin/ministries?tab=applications', `_action=${action}&application_id=${id}${extra}`, await as(login));

  it.each(LEADERS)('%s: decides about adults, and sees who decides about the others', async (login) => {
    await apply(YUNA);
    // Staff open the console with the Serve grant only, so this page is for leaders without a staff role.
    const console = login === 'leader';
    for (const path of ['/en/serve/teams/1', ...(console ? ['/admin/ministries?tab=applications'] : [])]) {
      const body = await (await get(path, await as(login))).text();
      expect(body).toContain('Yuna Young');
      expect(body).toContain(NOTE);
      expect(body).not.toContain('under 18');
      expect(body).not.toContain(`name="application_id" value="${YUNA}"`);
    }
    for (const decision of ['approve', 'reject']) {
      expect(where(await team(login, YUNA, decision, '&confirm=1'))).toBe('/en/serve/teams/1?decided=staff');
      const res = await board(login, YUNA, `${decision}App`, '&confirm=1');
      if (console) expect(where(res)).toContain('err=staff');
      else expect(res.status).toBe(403);
    }
    expect(await status(YUNA)).toBe('P');
    expect(await isMember(YUNA)).toBe(0);
    await apply(ADA);
    expect(await (await get('/en/serve/teams/1', await as(login))).text()).toContain(`name="application_id" value="${ADA}"`);
    expect(where(await team(login, ADA, 'approve'))).toBe('/en/serve/teams/1');
    expect([await status(ADA), await isMember(ADA)]).toEqual(['A', 1]);
  });

  it.each(SERVING)('%s: finds them first and confirms before approving', async (login) => {
    await apply(ADA);
    await apply(YUNA);
    await apply(OTTO);
    const list = await (await get('/admin/ministries?tab=applications', await as(login))).text();
    expect(list).toContain('For the serving staff to decide (2)');
    expect(list.indexOf('Yuna Young')).toBeLessThan(list.indexOf('Ada Adult'));
    const ask = await (await board(login, YUNA, 'approveApp')).text();
    expect(ask).toContain(YOUNG_TEXT);
    expect(ask).not.toContain(BIRTHDAY);
    expect(await (await team(login, YUNA, 'approve')).text()).toContain(YOUNG_TEXT);
    expect(await status(YUNA)).toBe('P');
    expect(where(await board(login, YUNA, 'approveApp', '&confirm=1'))).toBe('/admin/ministries?tab=applications');
    expect([await status(YUNA), await isMember(YUNA)]).toEqual(['A', 1]);
    expect(where(await team(login, OTTO, 'approve'))).toBe('/en/serve/teams/1?decided=inactive');
    expect(where(await team(login, OTTO, 'reject'))).toBe('/en/serve/teams/1');
    expect([await status(OTTO), await isMember(OTTO)]).toEqual(['R', 0]);
  });
});

describe('a new ministry', () => {
  it('asks before somebody under 18 becomes its leader', async () => {
    const who = await as('staff with Serve');
    const form = (leader: number, extra = '') => `_action=createMinistry&name_en=Invite+Ministry&category=care&frequency=irregular&leader_person_id=${leader}${extra}`;
    const made = () => count("SELECT COUNT(*) AS n FROM ministry_i18n WHERE name = 'Invite Ministry'");
    const ask = await (await post('/admin/ministries?tab=new', form(YUNA), who)).text();
    expect(ask).toContain(YOUNG_TEXT);
    expect(ask).toContain('name="name_en" value="Invite Ministry"');
    // "Cancel" sends the form back, and the page fills it in again.
    expect(ask).toContain('name="confirm" value="0"');
    expect(ask).not.toContain('type="hidden" name="confirm"');
    const back = await post('/admin/ministries?tab=new&err=needName', form(YUNA, '&confirm=0&name_zh=%E9%82%80%E8%AF%B7&icon=%E2%98%95&intro_en=Typed+intro&meeting_time=09%3A15'
      + '&pos_name_en=Host&pos_name_zh=&pos_needed=4&pos_open=1&pos_name_en=Driver&pos_name_zh=%E5%8F%B8%E6%9C%BA&pos_needed=2&pos_open=0'), who);
    expect(back.status).toBe(200);
    const filled = await back.text();
    expect(filled).not.toContain(YOUNG_TEXT);
    expect(filled).not.toContain('border-danger bg-danger-soft');
    const field = (name: string) => [...filled.matchAll(new RegExp(`<input[^>]*name="${name}"[^>]*>`, 'g'))].map(([tag]) => /value="([^"]*)"/.exec(tag)?.[1] ?? '');
    expect([field('name_en'), field('name_zh'), field('icon'), field('meeting_time')]).toEqual([['Invite Ministry'], ['邀请'], ['☕'], ['09:15']]);
    expect([field('pos_name_en'), field('pos_name_zh'), field('pos_needed'), field('pos_open')]).toEqual([['Host', 'Driver'], ['', '司机'], ['4', '2'], ['1', '0']]);
    expect(filled).toContain('Typed intro</textarea>');
    for (const value of ['care', 'irregular', YUNA]) expect(filled).toMatch(new RegExp(`<option value="${value}" selected`));
    expect(filled).not.toMatch(/name="auto_generate"[^>]*checked/);
    expect(filled.match(/<input[^>]*data-open-check[^>]*>/g)!.map((tag) => / checked/.test(tag))).toEqual([true, false]);
    expect(where(await post('/admin/ministries?tab=new', form(OTTO), who))).toContain('err=leader');
    expect(await made()).toBe(0);
    expect(where(await post('/admin/ministries?tab=new', form(YUNA, '&confirm=1'), who))).toContain('created=');
    expect(await made()).toBe(1);
    expect(await lastAudit()).toMatchObject({ event_type: 'team_member_added', actor_person_id: 802, subject_person_id: YUNA });
  });

  it('lists the people of its campus, and an adult leader can create one', async () => {
    const list = await (await get('/admin/ministries?tab=new', await as('super administrator, all campuses'))).text();
    expect(list).toContain(`<option value="${ADA}"`);
    expect(list).not.toContain(`<option value="${NORA}"`);
    const create = async () => where(await post('/admin/ministries?tab=new', '_action=createMinistry&name_en=Leader+Ministry&category=care&frequency=irregular&confirm=1', await as('leader')));
    await run(`UPDATE people SET birthday = '${BIRTHDAY}' WHERE id = 3`);
    try {
      expect(await create()).toContain('err=serving');
    } finally {
      await run('UPDATE people SET birthday = NULL WHERE id = 3');
    }
    expect(await create()).toContain('created=');
  });
});

describe('assigning to a date', () => {
  const PLAN = 830;
  const DATE = '2031-03-02';
  const SAID = 'Nobody was assigned. Only active members of this team';
  const fromPlan = async (login: Login, person: number, extra = '') =>
    post(`/en/serve/plans/${PLAN}`, `_action=assign&position_id=1&person_id=${person}${extra}`, await as(login));
  const fromMatrix = async (login: Login, person: number) =>
    post(`/en/serve/matrix/1?from=${DATE}`, `_action=assign&plan_id=${PLAN}&position_id=1&person_id=${person}`, await as(login));
  const onDate = (person: number) => count(`SELECT COUNT(*) AS n FROM roster_assignments WHERE plan_id = ${PLAN} AND person_id = ${person} AND deleted_at IS NULL`);
  const asked = (person: number) => count(`SELECT COUNT(*) AS n FROM email_log WHERE kind = 'request' AND to_email = (SELECT email FROM people WHERE id = ${person})`);

  beforeAll(() => run(`INSERT INTO plans (id, service_type_id, plan_date) VALUES (${PLAN}, 1, '${DATE}')`,
    `INSERT INTO plan_positions (plan_id, position_id, needed) VALUES (${PLAN}, 1, 9)`,
    `INSERT INTO blockout_dates (person_id, start_date, end_date, reason) VALUES (${OLGA}, '${DATE}', '${DATE}', 'Family trip')`));
  beforeEach(() => run(`DELETE FROM tokens WHERE assignment_id IN (SELECT id FROM roster_assignments WHERE plan_id = ${PLAN})`,
    `DELETE FROM roster_assignments WHERE plan_id = ${PLAN}`));
  afterAll(() => run(`DELETE FROM tokens WHERE assignment_id IN (SELECT id FROM roster_assignments WHERE plan_id = ${PLAN})`,
    `DELETE FROM roster_assignments WHERE plan_id = ${PLAN}`, `DELETE FROM plan_positions WHERE plan_id = ${PLAN}`,
    `DELETE FROM plans WHERE id = ${PLAN}`, `DELETE FROM blockout_dates WHERE person_id = ${OLGA}`));

  it.each([...LEADERS, ...SERVING])('%s: active members of the team in its campus, of any age', async (login) => {
    // Olga is not in the team, Otto is switched off, Nora is only in the north.
    await run(`INSERT INTO team_members (team_id, campus_id, person_id, is_leader) VALUES (1, 1, ${OTTO}, 0), (1, 1, ${NORA}, 0), (1, 1, ${YUNA}, 0), (1, 1, ${ADA}, 0)`);
    for (const [person, name] of [[OLGA, 'Olga Other'], [OTTO, 'Otto Off'], [NORA, 'Nora North']] as const) {
      const before = await asked(person);
      for (const res of [await fromPlan(login, person), await fromPlan(login, person, '&force=1'), await fromMatrix(login, person)]) {
        expect(res.status).toBe(200);
        const body = await res.text();
        expect(body).toContain(SAID);
        for (const hidden of [name, '@example.test', 'Family trip', 'Assign anyway', `<option value="${person}"`]) expect(body, name).not.toContain(hidden);
      }
      expect([await onDate(person), await asked(person)]).toEqual([0, before]);
    }
    const opened = await (await get(`/en/serve/plans/${PLAN}?cperson=${OLGA}&cposition=1`, await as(login))).text();
    expect((await get(`/en/serve/plans/${PLAN}?cperson=${OLGA}&cposition=9999999999`, await as(login))).status).toBe(200);
    for (const hidden of ['Family trip', `#${OLGA}`, 'Assign anyway']) expect(opened).not.toContain(hidden);
    for (const [person, assign] of [[YUNA, fromPlan], [ADA, fromMatrix]] as const) {
      const before = await asked(person);
      expect((await assign(login, person)).status).toBe(303);
      expect([await onDate(person), await asked(person)]).toEqual([1, before + 1]);
    }
  });

  it('needs Serve access or leading the team for every change', async () => {
    const pia = 'staff who lead only this team';
    await run(`INSERT INTO team_members (team_id, campus_id, person_id, is_leader) VALUES (1, 1, ${ADA}, 0)`,
      `INSERT INTO roster_assignments (id, plan_id, position_id, person_id, status) VALUES (8300, ${PLAN}, 1, 803, 'U')`);
    const change = async () => [await fromPlan(pia, ADA), await fromMatrix(pia, ADA),
      await post(`/en/serve/plans/${PLAN}`, '_action=setNeed&position_id=1&needed=8', await as(pia)),
      await post(`/en/serve/plans/${PLAN}`, '_action=removeAssignment&assignment_id=8300', await as(pia))].map((res) => res.status);
    await run('UPDATE team_members SET is_leader = 0 WHERE person_id = 801');
    try {
      expect(await change()).toEqual([403, 403, 403, 403]);
      expect([await onDate(ADA), await onDate(803), await count(`SELECT needed AS n FROM plan_positions WHERE plan_id = ${PLAN}`)]).toEqual([0, 1, 9]);
    } finally {
      await run('UPDATE team_members SET is_leader = 1 WHERE person_id = 801');
    }
    expect(await change()).toEqual([303, 200, 303, 303]);
    await run(`UPDATE plan_positions SET needed = 9 WHERE plan_id = ${PLAN}`);
  });

  it('keeps somebody whose campus membership ended for those who manage the team', async () => {
    const MARK = 'not in this campus now';
    await run(`INSERT INTO team_members (team_id, campus_id, person_id, is_leader) VALUES (1, 1, ${ADA}, 0)`,
      `INSERT INTO roster_assignments (id, plan_id, position_id, person_id, status) VALUES (8301, ${PLAN}, 1, ${ADA}, 'C')`,
      `INSERT INTO team_applications (id, team_id, person_id) VALUES (8302, 1, ${ADA})`,
      `UPDATE campus_memberships SET active = 0 WHERE person_id = ${ADA}`);
    try {
      for (const login of ['leader', 'staff with Serve', 'super administrator, all campuses', 'member'] as const) {
        for (const path of [`/en/serve/plans/${PLAN}`, `/en/serve/matrix/1?from=${DATE}`, '/en/serve/teams/1']) {
          const body = await (await get(path, await as(login))).text();
          expect([body.includes('Ada Adult'), body.includes(MARK)], `${login} ${path}`).toEqual(login === 'member' ? [false, false] : [true, true]);
          expect(body).not.toContain('ada.adult@example.test');
        }
      }
      const tab = await (await get('/admin/ministries?tab=applications', await as('leader'))).text();
      const listed = tab.match(/The serving staff decide on this application/g)?.length;
      expect([tab.includes('Ada Adult'), listed]).toEqual([true, 1]);
      expect((await post(`/en/serve/plans/${PLAN}`, '_action=removeAssignment&assignment_id=8301', await as('leader'))).status).toBe(303);
      expect(await onDate(ADA)).toBe(0);
      expect((await post('/en/serve/teams/1', `_action=removeMember&person_id=${ADA}`, await as('leader'))).status).toBe(303);
      expect(await isMember(ADA)).toBe(0);
    } finally {
      await run(`UPDATE campus_memberships SET active = 1 WHERE person_id = ${ADA} AND campus_id = 1`);
    }
  });

  it('uses the campus of the plan under All campuses', async () => {
    const all = await as('super administrator, all campuses');
    const north = await as('leader in the north');
    await run(`INSERT INTO service_types (id, campus_id) VALUES (${NORTH_TEAM}, 2)`,
      `INSERT INTO service_type_i18n (service_type_id, campus_id, locale, name) VALUES (${NORTH_TEAM}, 2, 'en', 'North service')`,
      `INSERT INTO positions (id, campus_id, team_id) VALUES (${NORTH_TEAM}, 2, ${NORTH_TEAM})`,
      `INSERT INTO position_i18n (position_id, campus_id, locale, name) VALUES (${NORTH_TEAM}, 2, 'en', 'North position')`,
      `INSERT INTO team_members (team_id, campus_id, person_id, is_leader) VALUES (${NORTH_TEAM}, 2, ${NORA}, 0)`);
    try {
      const plan = where(await post('/en/serve/plans', `_action=create&service_type_id=${NORTH_TEAM}&plan_date=${DATE}`, all))!;
      const id = plan.split('/').pop();
      const offered = await (await get(plan, all)).text();
      expect([offered.includes('North position'), offered.includes('Worship Leader')]).toEqual([true, false]);
      expect((await post(plan, `_action=setNeed&position_id=${NORTH_TEAM}&needed=2&open_signup=on`, all)).status).toBe(303);
      expect((await post(plan, `_action=assign&position_id=${NORTH_TEAM}&person_id=${NORA}`, all)).status).toBe(303);
      expect((await post(`/en/serve/matrix/${NORTH_TEAM}?from=${DATE}`, `_action=assign&plan_id=${id}&position_id=${NORTH_TEAM}&person_id=804`, all)).status).toBe(303);
      for (const path of [plan, `/en/serve/matrix/${NORTH_TEAM}?from=${DATE}`]) {
        const body = await (await get(path, north)).text();
        for (const name of ['Nora North', 'Nils North']) expect(body).toContain(name);
      }
      for (const table of ['plan_positions', 'roster_assignments']) {
        expect(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE plan_id = ${id} AND campus_id = 2`)).toBe(table === 'plan_positions' ? 1 : 2);
      }
    } finally {
      const plans = `(SELECT id FROM plans WHERE service_type_id = ${NORTH_TEAM})`;
      await run(`DELETE FROM tokens WHERE assignment_id IN (SELECT id FROM roster_assignments WHERE plan_id IN ${plans})`,
        `DELETE FROM roster_assignments WHERE plan_id IN ${plans}`, `DELETE FROM plan_positions WHERE plan_id IN ${plans}`,
        `DELETE FROM plans WHERE service_type_id = ${NORTH_TEAM}`);
    }
  });

  it('keeps the dates of somebody who is not in the team', async () => {
    const date = () => withDb((db) => db.prepare(`SELECT id, status, deleted_at FROM roster_assignments WHERE plan_id = ${PLAN} AND person_id = ${OLGA}`)
      .first<{ id: number; status: string; deleted_at: string | null }>());
    await run(`INSERT INTO roster_assignments (plan_id, position_id, person_id, status) VALUES (${PLAN}, 1, ${OLGA}, 'U')`);
    const { id } = (await date())!;
    const olga = { cookie: `${SESSION_COOKIE}=${await mintSession((env as unknown as { SESSION_SECRET: string }).SESSION_SECRET, { id: OLGA, email: 'olga.other@example.test', sessionEpoch: 0 })}` };
    for (const path of [`/en/serve/plans/${PLAN}`, `/en/serve/matrix/1?from=${DATE}`]) expect(await (await get(path, await as('leader'))).text()).toContain('Olga Other');
    for (const path of ['/en/my', '/en/my/serving']) {
      await run(`UPDATE roster_assignments SET status = 'U' WHERE id = ${id}`);
      expect(await (await get(path, olga)).text()).toContain(`name="assignment_id" value="${id}"`);
      for (const [action, status] of [['accept', 'C'], ['decline', 'D'], ['accept', 'C']]) {
        expect((await post(path, `_action=${action}&assignment_id=${id}`, olga)).status).toBe(303);
        expect((await date())!.status).toBe(status);
      }
    }
    expect((await post(`/en/serve/plans/${PLAN}`, `_action=removeAssignment&assignment_id=${id}`, await as('leader'))).status).toBe(303);
    expect((await date())!.deleted_at).not.toBeNull();
  });
});

/** The worker counts by the real clock. Close to the end of an hour, wait for the next one. */
async function insideOneHour() {
  const left = 3_600_000 - (Date.now() % 3_600_000);
  if (left < 15_000) await new Promise((resolve) => setTimeout(resolve, left + 100));
}

describe('inviting', () => {
  const fromProfile = async (login: Login, person: number, team = 1, extra = '') =>
    post(`/en/profile/${person}`, `_action=invite&team_id=${team}${extra}`, await as(login));
  const fromTeam = async (login: Login, person: number, extra = '') =>
    post('/en/serve/teams/1', `_action=invite&person_id=${person}${extra}`, await as(login));

  it.each(LEADERS)('%s: the people their team page suggests', async (login) => {
    const suggestions = await (await get('/en/serve/teams/1', await as(login))).text();
    expect(suggestions).toContain(`/en/profile/${ADA}"`);
    for (const [person, listed] of [[ADA, true], [YUNA, false], [CORA, false], [OLGA, false], [5, false]] as const) {
      const body = await (await get(`/en/profile/${person}`, await as(login))).text();
      expect(body.includes('name="_action" value="invite"'), String(person)).toBe(listed);
      expect(suggestions.includes(`/en/profile/${person}"`), String(person)).toBe(listed);
      const before = await invited(person);
      const outcome = listed ? '1' : person === 5 ? 'member' : 'not-listed';
      expect(where(await fromProfile(login, person, 1, '&confirm=1'))).toBe(`/en/profile/${person}?invited=${outcome}&team=1`);
      expect(where(await fromTeam(login, person, '&confirm=1'))).toBe(`/en/serve/teams/1?invited=${outcome}`);
      expect(await invited(person)).toBe(before + (listed ? 2 : 0));
    }
    const said = await (await get(`/en/profile/${OLGA}?invited=not-listed&team=1`, await as(login))).text();
    expect(said).toContain('The team’s page does not suggest this person now.');
    expect(said).not.toContain('no email on file');
    expect((await fromProfile(login, ADA, 2)).status).toBe(403);
  });

  it.each(SERVING)('%s: everybody active in the campus, after a confirmation under 18', async (login) => {
    expect(where(await fromProfile(login, OLGA))).toBe(`/en/profile/${OLGA}?invited=1&team=1`);
    const before = await invited(YUNA);
    for (const res of [await fromProfile(login, YUNA), await fromTeam(login, YUNA)]) {
      const body = await res.text();
      expect(body).toContain(YOUNG_TEXT);
      expect(body).not.toContain(BIRTHDAY);
    }
    expect(await invited(YUNA)).toBe(before);
    expect(where(await fromProfile(login, YUNA, 1, '&confirm=1'))).toBe(`/en/profile/${YUNA}?invited=1&team=1`);
    expect(await invited(YUNA)).toBe(before + 1);
    expect(where(await fromProfile(login, OTTO))).toBe(`/en/profile/${OTTO}?invited=not-here&team=1`);
  });

  it('on the page of a person, needs full serving rights for somebody under 18', async () => {
    const invite = async (login: Login, person: number) => post(`/admin/people/${person}`, 'action=invite&team_id=1&confirm=1', await as(login));
    expect(where(await invite('staff who lead only this team', YUNA))).toBe(`/admin/people/${YUNA}?invited=staff&team=1#invite`);
    expect(where(await invite('staff who lead only this team', OLGA))).toBe(`/admin/people/${OLGA}?invited=1&team=1#invite`);
    expect(where(await invite('super administrator', YUNA))).toBe(`/admin/people/${YUNA}?invited=1&team=1#invite`);
    const ask = await (await post(`/admin/people/${YUNA}`, 'action=invite&team_id=2', await as('super administrator'))).text();
    expect(ask).toContain(YOUNG_TEXT);
    expect(ask).toContain('name="team_id" value="2"');
  });

  it('stays in the selected campus on every page', async () => {
    // Nora and Olga belong to both campuses here; the north team would suggest both.
    await run(`UPDATE teams SET ministry_id = (SELECT id FROM ministries WHERE category = 'worship' AND campus_id = 1 LIMIT 1) WHERE id = ${NORTH_TEAM}`,
      `UPDATE campus_memberships SET active = 1 WHERE person_id = ${NORA}`,
      `INSERT INTO campus_memberships (campus_id, person_id, active) VALUES (2, ${OLGA}, 1) ON CONFLICT DO NOTHING`);
    try {
      for (const login of ['staff with Serve', 'super administrator'] as const) {
        const who = { cookie: `${(await as(login)).cookie}; c4c_campus=${login === 'super administrator' ? 'main' : ''}` };
        const before = await invited(NORA);
        expect((await post(`/en/serve/teams/${NORTH_TEAM}`, `_action=invite&person_id=${NORA}&confirm=1`, who)).status).toBe(404);
        expect((await post(`/en/serve/teams/${NORTH_TEAM}`, `_action=addMember&person_id=${NORA}&confirm=1`, who)).status).toBe(404);
        expect(where(await post(`/en/profile/${NORA}`, `_action=invite&team_id=${NORTH_TEAM}&confirm=1`, who))).toContain('invited=not-here');
        expect(await invited(NORA)).toBe(before);
      }
      const before = await invited(NORA);
      const res = await post(`/admin/people/${NORA}`, `action=invite&team_id=${NORTH_TEAM}&confirm=1`, await as('staff who lead only this team'));
      expect(where(res)).toContain('invited=not-here');
      expect(await invited(NORA)).toBe(before);
      expect(await isMember(NORA, NORTH_TEAM)).toBe(0);
    } finally {
      await run(`UPDATE teams SET ministry_id = NULL WHERE id = ${NORTH_TEAM}`,
        `UPDATE campus_memberships SET active = 0 WHERE person_id = ${NORA} AND campus_id = 1`,
        `DELETE FROM campus_memberships WHERE person_id = ${OLGA} AND campus_id = 2`);
    }
  });

  it('gives staff with People the same number on the team page and the page of a person', async () => {
    const login = 'staff who lead only this team';
    expect(where(await fromTeam(login, ADA))).toBe('/en/serve/teams/1?invited=1');
    await run(`UPDATE newcomer_rate_limits SET attempts = 32 WHERE bucket_hash IN (SELECT bucket_hash FROM newcomer_rate_limits WHERE window_start <> '${new Date().toISOString().slice(0, 10)} 00:00:00')`);
    expect(where(await fromTeam(login, ADA))).toBe('/en/serve/teams/1?invited=1');
    expect(where(await post(`/admin/people/${ADA}`, 'action=invite&team_id=1', await as(login)))).toContain('invited=1&');
  });

  it('asks a sender to wait and keeps the chosen team', async () => {
    await insideOneHour();
    await run(`INSERT INTO team_members (team_id, campus_id, person_id, is_leader) VALUES (3, 1, 3, 1) ON CONFLICT (team_id, person_id) DO UPDATE SET is_leader = 1`,
      `INSERT INTO person_interests (person_id, category) SELECT ${ADA}, category FROM ministries WHERE id = (SELECT ministry_id FROM teams WHERE id = 3) ON CONFLICT DO NOTHING`);
    try {
      expect(where(await fromProfile('leader', ADA, 3))).toBe(`/en/profile/${ADA}?invited=1&team=3`);
      // Two rows: the sender of this hour and the recipient of this day. Fill one, then the other.
      const now = new Date().toISOString();
      const day = `window_start = '${now.slice(0, 10)} 00:00:00'`;
      await run('UPDATE newcomer_rate_limits SET attempts = 31');
      const res = await fromProfile('leader', ADA, 3);
      expect(where(res)).toBe(`/en/profile/${ADA}?invited=wait&team=3`);
      const body = await (await get(where(res)!, await as('leader'))).text();
      expect(body).toContain('Wait an hour and try again.');
      expect(body).toMatch(/<option value="3" selected/);
      expect(body).not.toMatch(/<option value="1" selected/);
      expect(await (await get(`/en/serve/teams/1?invited=wait`, await as('leader'))).text()).toContain('Wait an hour and try again.');
      // Somebody else can still send, until the recipient has had enough for the day.
      if (now.slice(11, 13) !== '00') {
        expect(where(await fromProfile('staff with Serve', ADA, 3))).toBe(`/en/profile/${ADA}?invited=person-wait&team=3`);
        await run(`UPDATE newcomer_rate_limits SET attempts = 2 WHERE ${day}`);
      } else {
        await run('DELETE FROM newcomer_rate_limits');
      }
      expect(where(await fromProfile('staff with Serve', ADA, 3))).toBe(`/en/profile/${ADA}?invited=1&team=3`);
    } finally {
      await run('DELETE FROM team_members WHERE team_id = 3 AND person_id = 3');
    }
  }, 30_000);
});
