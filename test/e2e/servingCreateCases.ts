// New teams, ministries and service types under All campuses, and dates that an earlier version
// stored under another campus. Run against the built worker on D1 (test/e2e) and PostgreSQL
// (test/e2e-pg). Made-up data. The audit history only grows, so the people stay in the database.
import { env } from 'cloudflare:test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { CAMPUS_COOKIE } from '../../src/lib/campusDb';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { loadDict, t } from '../../src/lib/i18n';
import { SUPPORTED_LOCALES } from '../../src/lib/locales';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

const HILL = 95;
const ID = 9_500; // ministry, team, position, service type and plan
const LEAD = 9_501;
const HELPER = 9_502;
const DATE = '2031-04-06';
const CHOOSE = 'data-choose-campus';
const REFUSED = 'Nothing was saved. Choose one campus first.';

async function withDb<T>(run: (db: AppDb) => Promise<T>): Promise<T> {
  const opened = openDb(env as unknown as DbEnv);
  try {
    return await run(opened.db);
  } finally {
    await opened.end();
  }
}
const run = (...statements: string[]) => withDb(async (db) => {
  for (const sql of statements) await db.prepare(sql).run();
});
const rows = (sql: string) => withDb(async (db) => (await db.prepare(sql).all<Record<string, unknown>>()).results.map((row) => Object.values(row)));
async function as(campus: string): Promise<Record<string, string>> {
  const jwt = await mintSession((env as unknown as { SESSION_SECRET: string }).SESSION_SECRET, { id: 1, email: 'admin@example.com', sessionEpoch: 0 });
  return { cookie: `${SESSION_COOKIE}=${jwt}; ${CAMPUS_COOKIE}=${campus}` };
}
const open = async (path: string, campus: string) => (await get(path, await as(campus))).text();
const send = async (path: string, body: Record<string, string> | [string, string][], campus: string) => post(path, new URLSearchParams(body).toString(), await as(campus));
const where = (res: Response) => res.headers.get('location');
const shown = (html: string) => [...html.split('data-entered')[1].matchAll(/<textarea[^>]*>([^<]*)<\/textarea>/g)].map((match) => match[1]);
const named = (table: string, name: string) => rows(`SELECT campus_id, locale FROM ${table} WHERE name = '${name}' ORDER BY locale`);

export function servingCreateCases() {
  describe('creating teams, ministries and service types', () => {
    beforeAll(() => run(
      `INSERT INTO campuses (id, slug, name, active) VALUES (${HILL}, 'serving-hill', 'Serving Hill', 1) ON CONFLICT (id) DO UPDATE SET active = 1`,
      `INSERT INTO people (id, home_campus_id, display_name, email) VALUES (${LEAD}, ${HILL}, 'Hanna Hill', 'hanna.hill@example.test'), (${HELPER}, ${HILL}, 'Hugo Hill', 'hugo.hill@example.test')`,
      `INSERT INTO ministries (id, campus_id, slug, category, icon) VALUES (${ID}, ${HILL}, 'hill-ministry', 'care', '')`,
      `INSERT INTO ministry_i18n (ministry_id, campus_id, locale, name) VALUES (${ID}, ${HILL}, 'en', 'Hill Ministry')`,
    ));
    // The files share one PostgreSQL database, and others expect a single open campus.
    afterAll(() => run(`UPDATE campuses SET active = 0 WHERE id = ${HILL}`));

    it('a team takes the campus of its ministry', async () => {
      const page = await open('/en/serve/teams', 'all');
      expect(page).toContain(`<option value="${ID}">Hill Ministry · Serving Hill</option>`);
      expect([page.includes(CHOOSE), page.includes('Serving Hill</button>')]).toEqual([true, true]);
      const made = await send('/en/serve/teams', { _action: 'create', name_en: 'Hill Helpers', ministry_id: String(ID) }, 'all');
      expect(made.status).toBe(303);
      expect(await named('team_i18n', 'Hill Helpers')).toEqual([[HILL, 'en']]);
      const team = await open(where(made)!, 'all');
      expect(team).toContain(`<option value="${LEAD}"`);
      expect(team).not.toContain('mark.liu@example.com');
      expect(where(await send(where(made)!, { _action: 'addMember', person_id: String(LEAD) }, 'all'))).toBe(where(made));
      expect(await open(where(made)!, 'serving-hill')).toContain('Hanna Hill');
    });

    it('a team without a ministry needs a campus, and the form keeps what was typed', async () => {
      const refused = await send('/en/serve/teams', { _action: 'create', name_en: 'Loose Team', name_es: 'Equipo suelto', ministry_id: '' }, 'all');
      expect(refused.status).toBe(409);
      const html = await refused.text();
      for (const text of [REFUSED, CHOOSE, 'value="Loose Team"', 'value="Equipo suelto"']) expect(html).toContain(text);
      expect(await named('team_i18n', 'Loose Team')).toEqual([]);
      expect(await open('/en/serve/teams', 'serving-hill')).not.toContain(CHOOSE);
      expect((await send('/en/serve/teams', { _action: 'create', name_en: 'Loose Team', ministry_id: '' }, 'serving-hill')).status).toBe(303);
      expect(await named('team_i18n', 'Loose Team')).toEqual([[HILL, 'en']]);
      // A ministry that is not in the selected campus.
      const other = await (await send('/en/serve/teams', { _action: 'create', name_en: 'Wrong Team', ministry_id: String(ID) }, 'main')).text();
      expect(other).toContain('Choose one of the available options.');
      expect(other).toContain('value="Wrong Team"');
      expect(await named('team_i18n', 'Wrong Team')).toEqual([]);
    });

    it('a service type needs a campus, and is edited in its own', async () => {
      const PAGE = '/admin/service-types';
      const form = { _action: 'create', name_en: 'Hill <b>Evening</b>', name_zh: '晚堂', start_time: '18:00', end_time: '', sort: '7' };
      const all = await open(PAGE, 'all');
      expect([all.includes(CHOOSE), all.includes('name="_action" value="create"')]).toEqual([true, false]);
      const refused = await send(PAGE, form, 'all');
      expect(refused.status).toBe(409);
      const html = await refused.text();
      expect(html).toContain(REFUSED);
      expect(shown(html)).toEqual(['Hill &lt;b&gt;Evening&lt;/b&gt;', '晚堂', '18:00', '7']);
      expect(await named('service_type_i18n', form.name_en)).toEqual([]);
      expect((await open(PAGE, 'serving-hill')).includes('name="_action" value="create"')).toBe(true);
      expect((await send(PAGE, form, 'serving-hill')).status).toBe(303);
      expect(await named('service_type_i18n', form.name_en)).toEqual([[HILL, 'en']]);
      const [[id]] = await rows("SELECT service_type_id FROM service_type_i18n WHERE name = '晚堂'");
      expect((await send(PAGE, { _action: 'save', id: String(id), name_en: 'Hill Late', name_es: 'Tarde', sort: '7' }, 'all')).status).toBe(303);
      expect(await rows(`SELECT campus_id, locale, name FROM service_type_i18n WHERE service_type_id = ${id} AND locale IN ('en', 'es') ORDER BY locale`))
        .toEqual([[HILL, 'en', 'Hill Late'], [HILL, 'es', 'Tarde']]);
    });

    it('a ministry needs a campus, and the page shows what was typed', async () => {
      const PAGE = '/admin/ministries?tab=new';
      const form: [string, string][] = [['_action', 'createMinistry'], ['name_en', 'Hill Welcome'], ['name_zh', ''], ['category', 'care'], ['icon', '☕'],
        ['leader_person_id', String(LEAD)], ['intro_en', 'We greet'], ['pos_name_en', 'Door'], ['pos_name_zh', '门'], ['pos_needed', '2'], ['pos_open', '1'],
        ['pos_name_en', ''], ['pos_name_zh', ''], ['pos_needed', '1'], ['pos_open', '0'], ['frequency', 'sun'], ['meeting_time', '09:00'], ['auto_generate', '1']];
      const all = await open(PAGE, 'all');
      expect([all.includes(CHOOSE), all.includes('data-wizard')]).toEqual([true, false]);
      const refused = await send(PAGE, form, 'all');
      expect(refused.status).toBe(409);
      const html = await refused.text();
      expect([html.includes(REFUSED), html.includes(CHOOSE)]).toEqual([true, true]);
      expect(shown(html)).toEqual(['Hill Welcome', t('en', 'ministries.category.care'), '☕', 'Hanna Hill', 'We greet',
        'Door / 门 · Needed: 2 · Open for self-signup', t('en', 'admin.console.wiz.freqSun'), '09:00', 'Yes']);
      expect(await named('ministry_i18n', 'Hill Welcome')).toEqual([]);
      const hill = await open(PAGE, 'serving-hill');
      expect([hill.includes(CHOOSE), hill.includes(`<option value="${LEAD}"`)]).toEqual([false, true]);
      expect(where(await send(PAGE, form, 'serving-hill'))).toContain('created=');
      for (const table of ['ministry_i18n', 'team_i18n', 'service_type_i18n']) expect(await named(table, 'Hill Welcome')).toEqual([[HILL, 'en']]);
      expect(await rows(`SELECT DISTINCT p.campus_id, pp.campus_id AS need FROM plans p JOIN plan_positions pp ON pp.plan_id = p.id
        WHERE p.service_type_id = (SELECT service_type_id FROM service_type_i18n WHERE name = 'Hill Welcome')`)).toEqual([[HILL, HILL]]);
    });

    it('says it in every language', async () => {
      for (const key of ['serve.teams.chooseCampus', 'admin.console.wiz.chooseCampus', 'admin.serviceTypes.chooseCampus']) {
        const seen = new Set<string>();
        for (const lang of SUPPORTED_LOCALES) {
          await loadDict(lang);
          seen.add(t(lang, key));
        }
        expect(seen.size).toBe(SUPPORTED_LOCALES.length);
      }
    });

    it('asks nothing while only one campus is active', async () => {
      await run(`UPDATE campuses SET active = 0 WHERE id = ${HILL}`);
      try {
        for (const path of ['/en/serve/teams', '/admin/service-types', '/admin/ministries?tab=new']) expect(await open(path, 'all')).not.toContain(CHOOSE);
        expect((await send('/en/serve/teams', { _action: 'create', name_en: 'Only Team', ministry_id: '' }, 'all')).status).toBe(303);
        expect(await named('team_i18n', 'Only Team')).toEqual([[1, 'en']]);
      } finally {
        await run(`UPDATE campuses SET active = 1 WHERE id = ${HILL}`);
      }
    });

    it('people can be put on a date that an earlier version stored under another campus', async () => {
      await run(`INSERT INTO teams (id, campus_id, ministry_id) VALUES (${ID}, ${HILL}, ${ID})`,
        `INSERT INTO team_i18n (team_id, campus_id, locale, name) VALUES (${ID}, ${HILL}, 'en', 'Hill Dates')`,
        `INSERT INTO positions (id, campus_id, team_id) VALUES (${ID}, ${HILL}, ${ID})`,
        `INSERT INTO position_i18n (position_id, campus_id, locale, name) VALUES (${ID}, ${HILL}, 'en', 'Hill Position')`,
        `INSERT INTO service_types (id, campus_id) VALUES (${ID}, ${HILL})`,
        `INSERT INTO service_type_i18n (service_type_id, campus_id, locale, name) VALUES (${ID}, ${HILL}, 'en', 'Hill Dates')`,
        `INSERT INTO plans (id, service_type_id, plan_date) VALUES (${ID}, ${ID}, '${DATE}')`,
        `INSERT INTO plan_positions (plan_id, position_id, needed) VALUES (${ID}, ${ID}, 1)`,
        `INSERT INTO team_members (team_id, campus_id, person_id, is_leader) VALUES (${ID}, ${HILL}, ${LEAD}, 1), (${ID}, ${HILL}, ${HELPER}, 0)`);
      const plan = `/en/serve/plans/${ID}`;
      const body = await open(plan, 'all');
      for (const person of [LEAD, HELPER]) expect(body).toContain(`<option value="${person}"`);
      await send(plan, { _action: 'setNeed', position_id: String(ID), needed: '3' }, 'all');
      expect(await rows(`SELECT needed FROM plan_positions WHERE plan_id = ${ID}`)).toEqual([[3]]);
      expect((await send(plan, { _action: 'assign', position_id: String(ID), person_id: String(LEAD) }, 'all')).status).toBe(303);
      expect((await send(`/en/serve/matrix/${ID}?from=${DATE}`, { _action: 'assign', plan_id: String(ID), position_id: String(ID), person_id: String(HELPER) }, 'all')).status).toBe(303);
      expect(await rows(`SELECT person_id FROM roster_assignments WHERE plan_id = ${ID} ORDER BY person_id`)).toEqual([[LEAD], [HELPER]]);
      const after = await open(plan, 'all');
      expect([after.includes('Hugo Hill'), after.includes('not in this campus now')]).toEqual([true, false]);
    });

    it('the availability list shows only the note for somebody who left the campus', async () => {
      await run(`DELETE FROM tokens WHERE assignment_id IN (SELECT id FROM roster_assignments WHERE plan_id = ${ID})`, `DELETE FROM roster_assignments WHERE plan_id = ${ID}`,
        ...[LEAD, HELPER].map((person) => `INSERT INTO blockout_dates (campus_id, person_id, start_date, end_date, reason) VALUES (${HILL}, ${person}, '${DATE}', '${DATE}', 'Reason of ${person}')`),
        `UPDATE campus_memberships SET active = 0 WHERE person_id = ${HELPER}`);
      const html = await open(`/admin/ministries?tab=availability&team=${ID}`, 'all');
      expect(html).toContain('Hugo Hill');
      expect(html).toContain('not in this campus now');
      expect(html).toContain(`title="Reason of ${LEAD}"`);
      expect(html).not.toContain(`Reason of ${HELPER}`);
    });
  });
}
