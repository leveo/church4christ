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
const all = (sql: string, ...values: unknown[]) => withDb(async (db) => (await db.prepare(sql).bind(...values).all<Record<string, unknown>>()).results.map((row) => Object.values(row)));
const first = <T>(sql: string, ...values: unknown[]) => withDb((db) => db.prepare(sql).bind(...values).first<T>());

async function adminCookie(): Promise<string> {
  const secret = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
  return `${SESSION_COOKIE}=${await mintSession(secret, { id: 1, email: 'admin@example.com', sessionEpoch: 0 })}`;
}
/** A page that was opened before the split and is sent now. */
const sendOld = async (path: string, fields: Record<string, string>) => post(path, new URLSearchParams(fields).toString(), { cookie: await adminCookie() });
const sendJson = async (path: string, body: unknown) => send(`${ORIGIN}${path}`, {
  method: 'POST', headers: { origin: ORIGIN, cookie: await adminCookie(), 'content-type': 'application/json' }, body: JSON.stringify(body), redirect: 'manual',
});

/** Save through the real Settings form: only that clears the built worker's own 60-second memo. */
async function saveLanguages(enabled: string[], defaultLocale: string): Promise<void> {
  const secret = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
  const form = new FormData();
  form.set('locale.enabled_form', '2');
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

    it('takes Portuguese that the older version turned on again as Brazilian, from the first request on', async () => {
      await saveLanguages(['en', 'pt'], 'pt');
      await run("INSERT INTO settings (key, value) VALUES ('locale.portuguese_split', 'catch_up') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
      await run("INSERT INTO settings (key, value) VALUES ('locale.portuguese_people', '[3]')");
      await run('UPDATE people SET lang = NULL WHERE id = 3');
      try {
        const page = await get('/pt/events');
        expect([page.status, page.headers.get('location')]).toEqual([302, '/pt-BR/events']);
        expect(await first("SELECT value FROM settings WHERE key = 'locale.enabled'")).toEqual({ value: '["en","pt-BR"]' });
        expect(await first("SELECT value FROM settings WHERE key = 'locale.default'")).toEqual({ value: 'pt-BR' });
        expect(await first('SELECT lang FROM people WHERE id = 3')).toEqual({ lang: 'pt-BR' });
        expect(await first("SELECT value FROM settings WHERE key = 'locale.portuguese_people'")).toBeNull();
      } finally {
        await run("UPDATE people SET lang = 'en' WHERE id = 3");
      }
    });

    it('stores the texts of admin pages that were opened before the split as Brazilian', async () => {
      const settings = await sendOld('/admin/settings', {
        'locale.enabled_form': '1', 'locale.enabled': 'pt', 'locale.default': 'pt', 'site.name.pt': 'Igreja da Graça',
      });
      expect(settings.status).toBe(303);
      expect(await first("SELECT value FROM settings WHERE key = 'locale.enabled'")).toEqual({ value: '["pt-BR"]' });
      expect(await first("SELECT value FROM settings WHERE key = 'locale.default'")).toEqual({ value: 'pt-BR' });
      await saveLanguages(['en', 'pt-BR'], 'en');

      // The announcement, event and registration event editors, then the menu: one field per language.
      const at = { title_en: 'Old page', title_pt: 'Página antiga' };
      expect((await sendOld('/admin/announcements', { action: 'save', ...at, sort: '0' })).status).toBe(303);
      expect((await sendOld('/admin/events', { action: 'save', ...at, starts_at: '2032-05-02', sort: '0' })).status).toBe(303);
      expect((await sendOld('/admin/registration', { action: 'save', ...at, description_en: '', description_pt: 'Texto', starts_at: '2032-05-02T10:00' })).status).toBe(303);
      for (const table of ['announcement_i18n', 'event_i18n', 'reg_event_i18n']) {
        expect(await all(`SELECT locale FROM ${table} WHERE title = 'Página antiga'`), table).toEqual([['pt-BR']]);
      }
      expect((await sendOld('/admin/navigation', { action: 'add-link', url: '/en/old', label_en: 'Old', label_pt: 'Antigo' })).status).toBe(303);
      expect((await all("SELECT value FROM settings WHERE key = 'nav.items' UNION ALL SELECT value FROM campus_settings WHERE key = 'nav.items'")).join())
        .toContain('"pt-BR":"Antigo"');
      await sendOld('/admin/navigation', { action: 'reset' });

      // One language chosen from a list.
      expect((await sendOld('/admin/prayer-sheets/new', { action: 'save', sheet_date: '2032-05-05', locale: 'pt', section_heading: 'Lista antiga', section_items: 'Um', status: 'draft' })).status).toBe(303);
      expect(await all("SELECT locale FROM prayer_sheets WHERE sheet_date = '2032-05-05'")).toEqual([['pt-BR']]);
      expect((await sendOld('/admin/ministries', { action: 'saveTemplate', _action: 'saveTemplate', template_key: 'request', locale: 'pt', subject: 'Assunto antigo', body: 'Texto' })).status).toBe(303);
      expect(await all("SELECT locale FROM email_templates WHERE subject = 'Assunto antigo'")).toEqual([['pt-BR']]);
      await run("DELETE FROM email_templates WHERE subject = 'Assunto antigo'");

      expect((await sendOld('/admin/ministries', { _action: 'sendTest', template_key: 'request', locale: 'pt', subject: 'Teste antigo', body: 'Texto' })).status).toBe(303);
      expect(await all("SELECT detail FROM email_log WHERE kind = 'test' ORDER BY id DESC LIMIT 1")).toEqual([['request/pt-BR']]);
      const person = { action: 'save', display_name: 'Old Page', first_name: 'Old', last_name: 'Page', email: 'old.page@example.test', role: 'member', active: 'on', lang: 'pt' };
      expect((await sendOld('/admin/people/new', person)).status).toBe(303);
      expect(await all("SELECT lang FROM people WHERE email = 'old.page@example.test'")).toEqual([['pt-BR']]);
      await run("UPDATE people SET lang = NULL WHERE email = 'old.page@example.test'");
      const { id } = (await first<{ id: number }>("SELECT id FROM people WHERE email = 'old.page@example.test'"))!;
      expect((await sendOld(`/admin/people/${id}`, person)).status).toBe(303);
      expect(await all('SELECT lang FROM people WHERE id = ?', id)).toEqual([['pt-BR']]);
      const card = { name: 'Old Card', email: 'old.card@example.test', visit_date: '2032-05-02', locale: 'pt', contact_consent: 'true', card: crypto.randomUUID() };
      const added = await sendOld('/admin/newcomers/new', card);
      expect(added.status).toBe(303);
      expect(await all("SELECT locale FROM newcomer_submissions WHERE id = ?", added.headers.get('location')!.split('/').pop())).toEqual([['pt-BR']]);
    });

    it('keeps stored Brazilian text and the language itself when an old page shows its Portuguese fields empty', async () => {
      const event = { action: 'save', title_en: 'Empty fields', description_en: '', starts_at: '2032-05-02T10:00' };
      expect((await sendOld('/admin/registration', { ...event, title_pt: 'Campos vazios', description_pt: 'Texto' })).status).toBe(303);
      const { id } = (await first<{ id: number }>("SELECT event_id AS id FROM reg_event_i18n WHERE title = 'Campos vazios'"))!;
      expect((await sendOld('/admin/registration', { ...event, id: String(id), title_en: 'Changed', title_pt: '', description_pt: '' })).status).toBe(303);
      expect(await all('SELECT locale, title, description FROM reg_event_i18n WHERE event_id = ? ORDER BY locale', id))
        .toEqual([['en', 'Changed', null], ['pt-BR', 'Campos vazios', 'Texto']]);
      // One field typed there leaves the others, and a page that is refused shows the stored text again.
      expect((await sendOld('/admin/registration', { ...event, id: String(id), title_pt: '', description_pt: 'Novo texto' })).status).toBe(303);
      expect(await all("SELECT title, description FROM reg_event_i18n WHERE event_id = ? AND locale = 'pt-BR'", id)).toEqual([['Campos vazios', 'Novo texto']]);
      const refused = await sendOld('/admin/registration', { ...event, id: String(id), starts_at: '', title_pt: '', description_pt: '' });
      expect(refused.status).toBe(200);
      const again = await refused.text();
      for (const text of ['Campos vazios', 'Novo texto']) expect(again).toContain(text);

      // Mission trips and pledge campaigns store all texts of a language together.
      await run("INSERT INTO mission_trip_i18n (trip_id, locale, title, location, summary, story_md, team_note) VALUES (1, 'pt-BR', 'Clínica', 'Porto', 'Resumo', 'História', 'Nota')");
      try {
        const trip = { slug: 'coastal-clinic', status: 'published', year: '2026', title_en: 'Coastal clinic', title_pt: 'Clínica nova', location_pt: '', summary_pt: '', story_md_pt: '', team_note_pt: '' };
        expect((await sendOld('/admin/missions/1', trip)).status).toBe(303);
        expect(await all("SELECT title, location, summary, story_md, team_note FROM mission_trip_i18n WHERE trip_id = 1 AND locale = 'pt-BR'"))
          .toEqual([['Clínica nova', 'Porto', 'Resumo', 'História', 'Nota']]);
      } finally {
        await run("DELETE FROM mission_trip_i18n WHERE trip_id = 1 AND locale = 'pt-BR'");
      }

      // The page of today shows the text, so an empty field clears it.
      expect((await sendOld('/admin/registration', { ...event, id: String(id), title_pt: '', 'title_pt-BR': '' })).status).toBe(303);
      expect(await all('SELECT locale FROM reg_event_i18n WHERE event_id = ?', id)).toEqual([['en']]);

      expect((await sendOld('/admin/settings', { 'locale.enabled_form': '1', 'locale.enabled': 'en', 'locale.default': 'en', 'site.name.pt': '' })).status).toBe(303);
      expect(await first("SELECT value FROM settings WHERE key = 'locale.enabled'")).toEqual({ value: '["en","pt-BR"]' });
    });

    it('stores the texts of both builders as Brazilian when they were opened before the split', async () => {
      const layout = (text: Record<string, string>) => ({ v: 1, blocks: [{ id: 's1', type: 'section', props: { bg: 'none', width: 'content', padY: 'lg' },
        children: [{ id: 'h1', type: 'heading', props: { level: 2, text: { en: 'Hello', zh: '', ...text }, align: 'left', size: 'lg' } }] }] });
      const page = { action: 'save', id: null, slug: 'split-builder', published: true, title_en: 'Split builder', title_zh: '' };
      const saved = await sendJson('/admin/pages/builder/new', { ...page, layout: layout({ pt: 'Olá, antiga' }) });
      expect(saved.status).toBe(200);
      const { id } = (await saved.json()) as { id: string };
      const stored = async () => JSON.parse((await first<{ layout_json: string }>('SELECT layout_json FROM custom_pages WHERE id = ?', id))!.layout_json).blocks[0].children[0].props.text;
      expect(await stored()).toEqual({ en: 'Hello', zh: '', 'pt-BR': 'Olá, antiga' });
      // The page of today says which Portuguese it means.
      expect((await sendJson(`/admin/pages/builder/${id}`, { ...page, id, layout: layout({ pt: 'Olá, europeia' }), splitPortuguese: true })).status).toBe(200);
      expect(await stored()).toEqual({ en: 'Hello', zh: '', pt: 'Olá, europeia' });

      const event = (await first<{ id: number }>("SELECT MAX(event_id) AS id FROM reg_event_i18n WHERE title = 'Página antiga'"))!.id;
      const question = { type: 'select', labels: { en: 'Meal', pt: 'Refeição' }, options: [{ key: 'pt', labels: { en: 'Fish', pt: 'Peixe' } }] };
      const form = await sendJson(`/admin/registration/${event}`, { questions: [question], tickets: [] });
      expect(form.status).toBe(200);
      expect(await all("SELECT locale, option_labels FROM reg_question_i18n WHERE label = 'Refeição'")).toEqual([['pt-BR', '{"pt":"Peixe"}']]);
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
