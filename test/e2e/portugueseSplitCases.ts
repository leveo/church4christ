// Old /pt/ addresses, and rows that an older version wrote after the migration, against the built
// worker on D1 (test/e2e) and PostgreSQL (test/e2e-pg). Names and texts are made up.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { CAMPUS_COOKIE } from '../../src/lib/campusDb';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, ORIGIN, post, send } from './helpers';

async function withDb<T>(run: (db: AppDb) => Promise<T>): Promise<T> {
  const opened = openDb(env as unknown as DbEnv);
  try { return await run(opened.db); } finally { await opened.end(); }
}
const run = (sql: string, ...values: unknown[]) => withDb((db) => db.prepare(sql).bind(...values).run());
const first = <T>(sql: string, ...values: unknown[]) => withDb((db) => db.prepare(sql).bind(...values).first<T>());

/** Save through the real Settings form: only that clears the built worker's own 60-second memo. */
async function saveLanguages(enabled: string[], defaultLocale: string): Promise<void> {
  const secret = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
  const form = new FormData();
  form.set('locale.enabled_form', '1');
  for (const code of enabled) form.append('locale.enabled', code);
  form.set('locale.default', defaultLocale);
  const cookie = `${SESSION_COOKIE}=${await mintSession(secret, { id: 1, email: 'admin@example.com', sessionEpoch: 0 })}`;
  const res = await send(`${ORIGIN}/admin/settings`, { method: 'POST', headers: { origin: ORIGIN, cookie }, body: form, redirect: 'manual' });
  expect(res.status).toBe(303);
}

export function portugueseSplitCases(): void {
  describe('a church that used Portuguese before the split', () => {
    beforeEach(() => saveLanguages(['en', 'pt-BR'], 'en'));
    afterEach(() => saveLanguages(['en', 'zh'], 'en'));

    it('serves Brazilian pages and sends old addresses there, with their query', async () => {
      const old = await get('/pt/events?from=email&code=a%2Fb');
      expect(old.status).toBe(302);
      expect(old.headers.get('location')).toBe('/pt-BR/events?from=email&code=a%2Fb');
      expect(old.headers.get('cache-control')).toBe('no-store');
      const page = await get('/pt-BR/events');
      expect(page.status).toBe(200);
      const body = await page.text();
      expect(body).toContain('<html lang="pt-BR"');
      expect(body).toContain('hreflang="pt-BR"');
      expect(body).not.toContain('hreflang="pt-PT"');
      const sitemap = await (await get('/sitemap.xml')).text();
      expect(sitemap).toContain('/pt-BR/');
      expect(sitemap).not.toContain('/pt/');
    });

    it('keeps a form that was sent to an old address', async () => {
      const visitor = { 'CF-Connecting-IP': '203.0.113.201' };
      const body = new URLSearchParams({
        website: '', name: 'Ana Souza', email: 'ana.souza@example.test', phone: '', visit_date: '2032-01-04', service_type_id: '', contact_consent: 'true',
      }).toString();
      const moved = await post('/pt/new-here', body, visitor);
      expect(moved.status).toBe(307);
      const target = moved.headers.get('location') ?? '';
      expect(target).toBe('/pt-BR/new-here');
      await post(target, body, visitor);
      expect(await first('SELECT locale FROM newcomer_submissions WHERE email = ?', 'ana.souza@example.test')).toEqual({ locale: 'pt-BR' });
    });

    it('shows the old language cookie and a saved `pt` as Brazilian', async () => {
      const home = await get('/', { cookie: 'c4c_locale=pt' });
      expect(home.status).toBe(302);
      expect(home.headers.get('location')).toBe('/pt-BR/');
    });

    it('moves what the older version saved after the migration, once', async () => {
      await run("UPDATE people SET lang = 'pt' WHERE id = 3");
      await run("INSERT INTO settings (key, value) VALUES ('locale.portuguese_split', 'catch_up') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
      await saveLanguages(['en', 'pt-BR'], 'en');
      await get('/pt-BR/');
      expect(await first('SELECT lang FROM people WHERE id = 3')).toEqual({ lang: 'pt-BR' });
      expect(await first("SELECT value FROM settings WHERE key = 'locale.portuguese_split'")).toEqual({ value: 'done' });
      await run("UPDATE people SET lang = 'en' WHERE id = 3");
    });

    it('shows European pages under /pt/ once the church offers both', async () => {
      await saveLanguages(['en', 'pt', 'pt-BR'], 'en');
      const page = await get('/pt/events');
      expect(page.status).toBe(200);
      const body = await page.text();
      expect(body).toContain('<html lang="pt-PT"');
      expect(body).toContain('hreflang="pt-BR"');
    });

    it('keeps both kinds apart while All campuses is selected, in the campus of the team and the ministry', async () => {
      await saveLanguages(['en', 'pt', 'pt-BR'], 'en');
      const CAMPUS = 96;
      const MINISTRY = 9_600;
      const secret = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
      const session = `${SESSION_COOKIE}=${await mintSession(secret, { id: 1, email: 'admin@example.com', sessionEpoch: 0 })}`;
      const as = (campus: string) => ({ cookie: `${session}; ${CAMPUS_COOKIE}=${campus}` });
      const form = (values: Record<string, string>) => new URLSearchParams(values).toString();
      const texts = (table: string, id: string, value: number) => withDb(async (db) => (await db
        .prepare(`SELECT campus_id, locale, name FROM ${table} WHERE ${id} = ? AND locale IN ('pt', 'pt-BR') ORDER BY name`)
        .bind(value).all<Record<string, unknown>>()).results.map((row) => Object.values(row)));
      await run("INSERT INTO campuses (id, slug, name, active) VALUES (?, 'split-hill', 'Split Hill', 1)", CAMPUS);
      try {
        const team = { _action: 'create', name_en: 'Split Team', name_pt: 'Equipa', 'name_pt-BR': 'Equipe', ministry_id: '' };
        const refused = await post('/pt-BR/serve/teams', form(team), as('all'));
        expect(refused.status).toBe(409);
        const html = await refused.text();
        for (const text of ['value="Equipa"', 'value="Equipe"', 'name="next" value="/pt-BR/serve/teams"', 'Split Hill</button>']) expect(html).toContain(text);
        const chosen = await post('/campus/switch', form({ campus: 'split-hill', next: '/pt-BR/serve/teams' }), as('all'));
        expect([chosen.status, chosen.headers.get('location')]).toEqual([303, '/pt-BR/serve/teams']);
        const made = await post('/pt-BR/serve/teams', form(team), as('split-hill'));
        const target = made.headers.get('location') ?? '';
        expect(target).toMatch(/^\/pt-BR\/serve\/teams\/\d+$/);
        expect(await texts('team_i18n', 'team_id', Number(target.split('/').pop()))).toEqual([[CAMPUS, 'pt', 'Equipa'], [CAMPUS, 'pt-BR', 'Equipe']]);

        await run("INSERT INTO ministries (id, campus_id, slug, category, icon) VALUES (?, ?, 'split-ministry', 'care', '')", MINISTRY, CAMPUS);
        await run("INSERT INTO ministry_i18n (ministry_id, campus_id, locale, name) VALUES (?, ?, 'en', 'Split Ministry')", MINISTRY, CAMPUS);
        await post('/admin/ministries', form({
          _action: 'updateBasics', ministry_id: String(MINISTRY), category: 'care', name_en: 'Split Ministry', name_pt: 'Receção', 'name_pt-BR': 'Recepção',
        }), as('all'));
        expect(await texts('ministry_i18n', 'ministry_id', MINISTRY)).toEqual(expect.arrayContaining([[CAMPUS, 'pt', 'Receção'], [CAMPUS, 'pt-BR', 'Recepção']]));
      } finally {
        await run('UPDATE campuses SET active = 0 WHERE id = ?', CAMPUS); // other files expect a single open campus
      }
    });
  });
}
