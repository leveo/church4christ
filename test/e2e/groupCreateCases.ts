// A new group under All campuses: the page asks for a campus first and saves nothing without one.
// Run against the built worker on D1 (test/e2e) and PostgreSQL (test/e2e-pg). Made-up data.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { CAMPUS_COOKIE } from '../../src/lib/campusDb';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { loadDict, t } from '../../src/lib/i18n';
import { SUPPORTED_LOCALES } from '../../src/lib/locales';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

const PAGE = '/admin/groups';
const CHOOSE = 'data-choose-campus';
const FORM = 'name="term_label"';

async function withDb<T>(run: (db: AppDb) => Promise<T>): Promise<T> {
  const opened = openDb(env as unknown as DbEnv);
  try {
    return await run(opened.db);
  } finally {
    await opened.end();
  }
}
async function as(campus: string): Promise<Record<string, string>> {
  const jwt = await mintSession((env as unknown as { SESSION_SECRET: string }).SESSION_SECRET, { id: 1, email: 'admin@example.com', sessionEpoch: 0 });
  return { cookie: `${SESSION_COOKIE}=${jwt}; ${CAMPUS_COOKIE}=${campus}` };
}
const group = (name: string, extra: Record<string, string> = {}) => new URLSearchParams({
  action: 'save', name, description: 'Dinner <b>& study</b>', kind: 'sunday_school', term_label: 'Spring term', term_start: '2027-02-01', term_end: '', ...extra,
}).toString();
const groups = () => withDb(async (db) => (await db.prepare("SELECT id, name, campus_id FROM groups WHERE name LIKE 'Create %' ORDER BY id")
  .all<{ id: number; name: string; campus_id: number }>()).results.map((row) => [row.name, Number(row.campus_id)]));
const campus = (active: number) => withDb((db) => db
  .prepare("INSERT INTO campuses (id, slug, name, active) VALUES (94, 'create-hill', 'Create Hill', ?1) ON CONFLICT (id) DO UPDATE SET active = excluded.active").bind(active).run());

export function groupCreateCases() {
  describe('creating a group', () => {
    beforeEach(() => campus(1));
    afterEach(() => withDb(async (db) => {
      await db.prepare("DELETE FROM groups WHERE name LIKE 'Create %'").run();
      await db.prepare('DELETE FROM campuses WHERE id = 94').run();
    }));

    it('asks for a campus under All campuses and shows the form once one is selected', async () => {
      const all = await (await get(PAGE, await as('all'))).text();
      expect([all.includes(CHOOSE), all.includes(FORM)]).toEqual([true, false]);
      expect(all).toContain('Choose the campus for the new group.');
      expect(all).toContain('Create Hill</button>');
      const hill = await (await get(PAGE, await as('create-hill'))).text();
      expect([hill.includes(CHOOSE), hill.includes(FORM)]).toEqual([false, true]);
      expect((await post(PAGE, group('Create North'), await as('create-hill'))).headers.get('location')).toBe(`${PAGE}?saved=1`);
      expect(await groups()).toEqual([['Create North', 94]]);
    });

    it('saves nothing when a second campus was opened in the meantime, and shows what was typed', async () => {
      const refused = await post(`${PAGE}?saved=1`, group('Create Later', { is_public: 'on' }), await as('all'));
      expect(refused.status).toBe(409);
      const html = await refused.text();
      expect(html).toContain('Nothing was saved. Choose one campus first.');
      expect(html).not.toContain(t('en', 'admin.form.saved'));
      expect(html).toContain(CHOOSE);
      const shown = [...html.split('data-entered')[1].matchAll(/<textarea[^>]*>([^<]*)<\/textarea>/g)].map((match) => match[1]);
      expect(shown).toEqual(['Create Later', 'Dinner &lt;b&gt;&amp; study&lt;/b&gt;', 'Public', 'Sunday School', 'Spring term', '2027-02-01']);
      expect(await groups()).toEqual([]);
    });

    it('still edits a group of any campus under All campuses', async () => {
      await post(PAGE, group('Create North'), await as('create-hill'));
      const id = await withDb((db) => db.prepare("SELECT id FROM groups WHERE name = 'Create North'").first<number>('id'));
      const edit = await (await get(`${PAGE}?edit=${id}`, await as('all'))).text();
      expect([edit.includes(CHOOSE), edit.includes(FORM), edit.includes('value="Create North"')]).toEqual([false, true, true]);
      const wrong = await post(PAGE, group('', { id: String(id) }), await as('all'));
      expect([wrong.status, (await wrong.text()).includes(FORM)]).toEqual([200, true]);
      expect((await post(PAGE, group('Create Renamed', { id: String(id) }), await as('all'))).status).toBe(303);
      expect(await groups()).toEqual([['Create Renamed', 94]]);
    });

    it('asks nothing while only one campus is active, also when another was closed', async () => {
      await campus(0);
      const page = await (await get(PAGE, await as('all'))).text();
      expect([page.includes(CHOOSE), page.includes(FORM)]).toEqual([false, true]);
      expect((await post(PAGE, group('Create Only'), await as('all'))).status).toBe(303);
      expect(await groups()).toEqual([['Create Only', 1]]);
      // The form of the campus that is closed now is refused as well.
      expect((await post(`${PAGE}?page_campus=94`, group('Create Closed'), await as('create-hill'))).status).toBe(409);
      expect(await groups()).toEqual([['Create Only', 1]]);
    });

    it('says it in every language', async () => {
      const seen = new Set<string>();
      for (const lang of SUPPORTED_LOCALES) {
        await loadDict(lang);
        seen.add(t(lang, 'admin.groups.chooseCampus'));
      }
      expect(seen.size).toBe(SUPPORTED_LOCALES.length);
    });
  });
}
