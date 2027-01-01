// A staff page saves under the campus it was opened for, or not at all. Run against the
// built worker on D1 (test/e2e) and PostgreSQL (test/e2e-pg).
import { env, SELF } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { todayInTz } from '../../src/lib/dates';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, ORIGIN, post } from './helpers';

const postgres = (env as unknown as { DB_BACKEND?: string }).DB_BACKEND === 'supabase';
const session = async (id: number, email: string) =>
  `${SESSION_COOKIE}=${await mintSession((env as unknown as { SESSION_SECRET: string }).SESSION_SECRET, { id, email, sessionEpoch: 0 })}`;
const admin = () => session(1, 'admin@example.com');

async function withDb<T>(run: (db: AppDb) => Promise<T>): Promise<T> {
  const opened = openDb(env as unknown as DbEnv);
  try { return await run(opened.db); } finally { await opened.end(); }
}

/** A request exactly as given: nothing is added for the page it came from. */
const plain = (path: string, body: BodyInit, headers: Record<string, string>) => SELF.fetch(ORIGIN + path, {
  method: 'POST', redirect: 'manual', body,
  headers: { origin: ORIGIN, ...(typeof body === 'string' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...headers },
});

const forms = (html: string) => [...html.matchAll(/<form\b[^>]*>/g)].map(([tag]) => tag).filter((tag) => /method="post"/i.test(tag));
const target = (html: string, marker: string) => {
  const found = [...html.matchAll(/<form\b[\s\S]*?<\/form>/g)].map(([form]) => form).find((form) => form.includes(marker));
  return /action="([^"]*)"/.exec(found ?? '')?.[1].replaceAll('&amp;', '&') ?? '';
};

const ROUTES = Object.entries(import.meta.glob('../../src/pages/admin/**/*.{astro,ts}', { query: '?raw', import: 'default', eager: true }))
  .map(([file, text]) => ({
    path: file.replace(/^.*?\/src\/pages/, '').replace(/\.(astro|ts)$/, '').replace(/\/index$/, '').replace('[entity]', 'event').replace(/\[[^\]]+\]/g, '1'),
    changes: /request\.method\s*[!=]==\s*'POST'|export const (?:POST|ALL)\b/.test(text as string),
    page: file.endsWith('.astro'),
  }));

export function pageCampusCases() {
  beforeEach(() => withDb(async (db) => {
    await db.prepare("INSERT INTO campuses (id, slug, name) VALUES (93, 'hill', 'Hill')").run();
  }));
  afterEach(() => withDb(async (db) => {
    for (const table of [...(postgres ? ['gifts', 'funds'] : []), 'campus_settings', 'checkin_events', 'prayer_activity', 'prayer_requests']) await db.prepare(`DELETE FROM ${table} WHERE campus_id = 93`).run();
    await db.prepare("DELETE FROM checkin_events WHERE name LIKE 'Picnic%'").run();
    await db.prepare('DELETE FROM campuses WHERE id = 93').run();
  }));

  const EVENTS = '/admin/children?tab=events';
  const saved = () => withDb(async (db) => (await db.prepare("SELECT campus_id FROM checkin_events WHERE name LIKE 'Picnic%'").all<{ campus_id: number }>()).results.map((row) => row.campus_id));
  const body = 'action=save-event&name=Picnic+%3Cb%3E&weekday=';

  it('saves an old form only while its campus is selected', async () => {
    const cookie = await admin();
    const hill = { cookie: `${cookie}; c4c_campus=hill` };
    const html = await (await get(EVENTS, hill)).text();
    const action = target(html, 'value="save-event"');
    expect(action).toBe('/admin/children?tab=events&page_campus=93');
    // Another tab chose another campus, all campuses, or none.
    for (const other of [`${cookie}; c4c_campus=main`, `${cookie}; c4c_campus=all`, cookie]) {
      const refused = await plain(action, body, { cookie: other, referer: `${ORIGIN}${EVENTS}` });
      expect(refused.status).toBe(409);
      const page = await refused.text();
      expect(page).toContain('Nothing was saved.');
      expect(page).toContain('Picnic &lt;b&gt;');
      expect(page).toContain('href="/admin/children?tab=events"');
    }
    expect(await saved()).toEqual([]);
    expect((await plain(action, body, hill)).status).toBe(303);
    expect(await saved()).toEqual([93]);
  });

  it('answers a refused change with the security headers of every page', async () => {
    const cookie = await admin();
    for (const accept of ['text/html', 'application/json']) {
      for (const path of [`${EVENTS}&page_campus=93`, EVENTS]) {
        const refused = await plain(path, body, { cookie, accept });
        await refused.arrayBuffer();
        expect(refused.status).toBe(409);
        expect(refused.headers.get('content-type')).toContain(accept);
        expect(Object.fromEntries(['x-frame-options', 'x-content-type-options', 'referrer-policy', 'cache-control'].map((name) => [name, refused.headers.get(name)])))
          .toEqual({ 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', 'cache-control': 'no-store' });
      }
    }
  });

  it('never asks a course provider for the campus', async () => {
    const cookie = `${await admin()}; c4c_campus=hill`;
    for (const [path, type] of [['/api/learning/canvas/live-events', 'application/jwt'], ['/api/learning/google/pubsub', 'application/json']]) {
      const answer = await plain(path, '{}', { cookie, 'content-type': type });
      expect([401, 503], path).toContain(answer.status);
      expect(await answer.text(), path).toBe('');
    }
    for (const provider of ['google', 'canvas']) {
      const answer = await get(`/admin/learning/${provider}/callback?state=x&code=y`, { cookie });
      await answer.arrayBuffer();
      expect(answer.status, provider).toBe(303);
      expect(answer.headers.get('location'), provider).toMatch(/^\/admin\/learning\?error=/);
    }
  });

  it('explains when the campus of the page was switched off', async () => {
    const cookie = await admin();
    const hill = { cookie: `${cookie}; c4c_campus=hill` };
    const action = target(await (await get(EVENTS, hill)).text(), 'value="save-event"');
    await withDb((db) => db.prepare('UPDATE campuses SET active = 0 WHERE id = 93').run());
    // Before and after the browser forgot the campus, and with a link that named it.
    for (const [path, headers] of [[action, hill], [action, { cookie }], [`${action}&campus=hill`, { cookie }]] as const) {
      const refused = await plain(path, body, headers);
      expect(refused.status).toBe(409);
      expect(await refused.text()).toContain('Nothing was saved.');
    }
    expect(await saved()).toEqual([]);
    // The answer does not tell which number the closed campus has.
    expect((await plain(action.replace('=93', '=94'), body, hill)).status).toBe(409);
    // Without the value the refusal stays what it was.
    expect((await plain(EVENTS, body, hill)).status).toBe(403);
  });

  it('refuses a page from before the update and a made-up value', async () => {
    const hill = { cookie: `${await admin()}; c4c_campus=hill` };
    for (const path of [EVENTS, `${EVENTS}&page_campus=`, `${EVENTS}&page_campus=93&page_campus=93`, `${EVENTS}&page_campus=all`]) {
      const refused = await plain(path, body, hill);
      expect(refused.status, path).toBe(409);
      expect(await refused.text()).toContain('Nothing was saved.');
    }
    expect(await saved()).toEqual([]);
  });

  it('answers script requests, uploads and imports without leaving the page', async () => {
    const hill = { cookie: `${await admin()}; c4c_campus=hill` };
    const id = await withDb((db) => db.prepare("INSERT INTO prayer_requests (message, campus_id) VALUES ('Please pray', 93) RETURNING id").first<number>('id'));
    expect(await (await get('/admin/prayer-wall', hill)).text()).toContain('<meta name="page_campus" content="93">');
    const csv = new FormData();
    csv.append('csv', new File(['x'], 'people.csv', { type: 'text/csv' }));
    const upload = new FormData();
    upload.append('action', 'upload');
    upload.append('file', new File(['x'], 'a.png', { type: 'image/png' }));
    const json = { 'content-type': 'application/json' };
    for (const [path, sent, headers] of [
      ['/admin/prayer-wall', `_action=move&id=${id}&status=praying`, {}],
      ['/admin/people/import/preview', csv, { accept: 'application/json' }],
      ['/admin/people/import/commit', csv, { accept: 'application/json' }],
      ['/admin/pages/builder/new', upload, {}],
      ['/admin/pages/builder/new', '{"action":"save"}', json],
      ['/api/planning-center/connection', '{}', json],
      ['/api/planning-center/sync', '{}', json],
    ] as [string, BodyInit, Record<string, string>][]) {
      const refused = await plain(`${path}?page_campus=1`, sent, { ...hill, 'sec-fetch-dest': 'empty', ...headers });
      expect(refused.status, path).toBe(409);
      expect(await refused.json(), path).toMatchObject({ ok: false, code: 'campus_changed' });
    }
    const status = () => withDb((db) => db.prepare('SELECT status FROM prayer_requests WHERE id = ?').bind(id).first<string>('status'));
    expect(await status()).toBe('new');
    expect((await plain('/admin/prayer-wall?page_campus=93', `_action=move&id=${id}&status=praying`, hill)).status).toBe(303);
    expect(await status()).toBe('praying');
  });

  it('keeps the pickup setting, Today and households as they are', async () => {
    const cookie = await admin();
    const main = { cookie: `${cookie}; c4c_campus=main` };
    const tables = ['settings', 'campus_settings', 'checkin_events', 'checkins', 'households', 'household_members'];
    const stored = () => withDb(async (db) => {
      const rows: unknown[] = [];
      for (const table of tables) rows.push((await db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all()).results);
      return rows;
    });
    const id = await withDb(async (db) => {
      const person = (await db.prepare("SELECT person_id FROM household_members WHERE is_primary = 1 AND campus_id = 1 ORDER BY id LIMIT 1").first<number>('person_id'))!;
      const house = (await db.prepare("INSERT INTO households (name) VALUES ('Picnic family') RETURNING id").first<number>('id'))!;
      const child = (await db.prepare("INSERT INTO household_members (household_id, display_name, role) VALUES (?, 'Picnic Child', 'child') RETURNING id").bind(house).first<number>('id'))!;
      const event = (await db.prepare("INSERT INTO checkin_events (name) VALUES ('Picnic room') RETURNING id").first<number>('id'))!;
      await db.prepare("INSERT INTO checkins (event_id, household_id, household_member_id, child_name, security_code, checkin_date) VALUES (?, ?, ?, 'Picnic Child', 'PCNC', ?)")
        .bind(event, house, child, todayInTz()).run();
      return { person, house };
    });
    try {
      const seen = new Set<string>();
      const actions = ['record-pickup', 'checkout', 'setMemberRole', 'addDependent', 'removeDependent', 'unlinkHousehold', 'setOwner', 'unsetOwner', 'setPrimary'];
      const before = await stored();
      for (const path of ['/admin/children?tab=kiosk', '/admin/children?tab=today', `/admin/people/${id.person}`]) {
        const html = await (await get(path, main)).text();
        for (const [form] of html.matchAll(/<form\b[\s\S]*?<\/form>/g)) {
          const name = /name="action" value="([^"]*)"/.exec(form)?.[1] ?? '';
          if (!actions.includes(name) || seen.has(name)) continue;
          seen.add(name);
          const action = /action="([^"]*)"/.exec(form)![1].replaceAll('&amp;', '&');
          expect(action, name).toBe(`${path}${path.includes('?') ? '&' : '?'}page_campus=1`);
          const sent = new URLSearchParams([...form.matchAll(/<input\b[^>]*type="hidden"[^>]*>/g)]
            .map(([tag]) => [/name="([^"]*)"/.exec(tag)![1], /value="([^"]*)"/.exec(tag)?.[1] ?? '']));
          if (name === 'record-pickup') { sent.set('pickup', '0'); sent.set('confirm', '1'); }
          if (name === 'setMemberRole') sent.set('role', 'child');
          for (const other of ['hill', 'all']) {
            const refused = await plain(action, sent.toString(), { cookie: `${cookie}; c4c_campus=${other}` });
            expect(refused.status, `${name} ${other}`).toBe(409);
            const page = await refused.text();
            expect(page, name).toContain('Nothing was saved.');
            expect(page, name).not.toContain('PCNC');
          }
        }
      }
      expect([...seen]).toEqual(expect.arrayContaining(['record-pickup', 'checkout', 'setMemberRole', 'unlinkHousehold']));
      expect(await stored()).toEqual(before);
      // The setting is for the whole church: the campus only says which page it was sent from.
      const own = await plain('/admin/children?tab=kiosk&page_campus=1', 'action=record-pickup&pickup=0&confirm=1', main);
      expect(own.status).toBe(303);
      expect(await withDb((db) => db.prepare("SELECT value FROM settings WHERE key = 'children.record_pickup'").first('value'))).toBe('0');
    } finally {
      await withDb(async (db) => {
        await db.prepare("DELETE FROM settings WHERE key IN ('children.record_pickup', 'children.pickup_since')").run();
        await db.prepare("DELETE FROM checkins WHERE child_name = 'Picnic Child'").run();
        await db.prepare('DELETE FROM household_members WHERE household_id = ?').bind(id.house).run();
        await db.prepare('DELETE FROM households WHERE id = ?').bind(id.house).run();
      });
    }
  });

  // Settings, gifts, funds and statements. Giving needs PostgreSQL: D1 has no gifts or funds,
  // and its pages are not found there, whatever campus a form names.
  describe('settings and giving', () => {
    const settings = () => withDb(async (db) => ({
      site: (await db.prepare('SELECT * FROM settings ORDER BY key').all()).results,
      campus: (await db.prepare('SELECT campus_id, key, value FROM campus_settings ORDER BY campus_id, key').all<{ campus_id: number; key: string; value: string }>()).results,
    }));
    const giving = () => withDb(async (db) => (postgres ? {
      gifts: (await db.prepare('SELECT id, fund_id, campus_id, donor_name FROM gifts ORDER BY id').all<{ fund_id: number; campus_id: number; donor_name: string }>()).results,
      funds: (await db.prepare('SELECT id, fund_number, active, campus_id FROM funds ORDER BY id').all<{ id: number; fund_number: string; active: number; campus_id: number }>()).results,
    } : { gifts: [], funds: [] }));
    const fund = () => withDb((db) => db.prepare("INSERT INTO funds (fund_number, campus_id) VALUES ('HILL-1', 93) RETURNING id").first<number>('id'));

    async function check(path: string, marker: string, fields: Record<string, string>) {
      const cookie = await admin();
      const hill = { cookie: `${cookie}; c4c_campus=hill` };
      const available = postgres || !path.startsWith('/admin/giving');
      const opened = await get(path, hill);
      const html = await opened.text();
      expect(opened.status).toBe(available ? 200 : 404);
      const action = available ? target(html, marker) : `${path}?page_campus=93`;
      expect(action).toBe(`${path}?page_campus=93`);
      const sent = new URLSearchParams(fields).toString();
      const before = [await settings(), await giving()];
      for (const other of [`${cookie}; c4c_campus=main`, `${cookie}; c4c_campus=all`, cookie]) {
        const refused = await plain(action, sent, { cookie: other });
        expect(refused.status).toBe(available ? 409 : 404);
        if (available) expect(await refused.text()).toContain('Nothing was saved.');
      }
      await withDb((db) => db.prepare('UPDATE campuses SET active = 0 WHERE id = 93').run());
      expect((await plain(action, sent, { cookie })).status).toBe(available ? 409 : 404);
      await withDb((db) => db.prepare('UPDATE campuses SET active = 1 WHERE id = 93').run());
      expect([await settings(), await giving()]).toEqual(before);
      if (available) expect((await plain(action, sent, hill)).status).toBe(303);
      return available;
    }

    it('keeps the settings of the other campus', async () => {
      await check('/admin/settings', 'name="site.phone"', { 'site.phone': '555-0193' });
      expect((await settings()).campus.filter(({ value }) => value === '555-0193')).toEqual([{ campus_id: 93, key: 'site.phone', value: '555-0193' }]);
    });

    it('keeps the tax number of the other campus', async () => {
      const saves = await check('/admin/giving/statements', 'name="giving.tax_id"', { action: 'settings', 'giving.tax_id': '93-0000093' });
      expect((await settings()).campus.filter(({ value }) => value === '93-0000093').map(({ campus_id }) => campus_id)).toEqual(saves ? [93] : []);
    });

    it('records a gift only with the fund of its own campus', async () => {
      const id = postgres ? await fund() : 1;
      const saves = await check('/admin/giving', 'value="record"', {
        action: 'record', donor_name: 'Picnic donor', fund_id: String(id), amount: '25', method: 'cash', received_on: '2026-01-04',
      });
      expect((await giving()).gifts.filter(({ donor_name }) => donor_name === 'Picnic donor'))
        .toEqual(saves ? [expect.objectContaining({ fund_id: id, campus_id: 93 })] : []);
    });

    it('creates and closes a fund only in its own campus', async () => {
      const id = postgres ? await fund() : 1;
      const created = await check('/admin/giving/funds', 'value="save"', { action: 'save', fund_number: 'HILL-2', name_en: 'Hill', name_zh: 'Hill', sort: '0', active: '1' });
      await check('/admin/giving/funds', 'value="toggle"', { action: 'toggle', id: String(id) });
      expect((await giving()).funds.filter(({ campus_id }) => campus_id === 93).map(({ fund_number, active }) => [fund_number, active]))
        .toEqual(created ? [['HILL-1', 0], ['HILL-2', 1]] : []);
    });
  });

  it('opens pages for a signed-out browser that remembers all campuses', async () => {
    for (const [path, status] of [['/en/signin', 200], ['/en/', 200], ['/admin', 303]] as const) {
      const response = await get(path, { cookie: 'c4c_campus=all' });
      expect(response.status, path).toBe(status);
      expect(response.headers.get('set-cookie'), path).toMatch(/c4c_campus=(?:deleted)?;/);
    }
    // Signed in, it stays chosen for a super admin and refused for anyone else.
    const chosen = await get('/admin', { cookie: `${await admin()}; c4c_campus=all` });
    expect(chosen.status).toBe(200);
    expect(chosen.headers.get('set-cookie') ?? '').not.toContain('c4c_campus=');
    expect((await get('/en/my', { cookie: `${await session(2, 'pastor.david@example.com')}; c4c_campus=all` })).status).toBe(403);
    // A change is never moved to another campus.
    expect((await plain('/en/signin', 'email=someone%40example.com', { cookie: 'c4c_campus=all' })).status).toBe(404);
  });

  it('refuses a link that names a campus which cannot be chosen, whatever is remembered', async () => {
    await withDb((db) => db.prepare('UPDATE campuses SET active = 0 WHERE id = 93').run());
    for (const remembered of ['hill', 'all']) {
      for (const named of ['hill', 'all', 'unknown']) {
        const response = await get(`/en/?campus=${named}`, { cookie: `c4c_campus=${remembered}` });
        expect(response.status, `${remembered} ${named}`).toBe(404);
        expect(response.headers.get('set-cookie') ?? '').not.toContain('c4c_campus=');
      }
      expect((await get('/en/?campus=main', { cookie: `c4c_campus=${remembered}` })).status).toBe(200);
    }
    expect((await get('/admin?campus=hill', { cookie: `${await admin()}; c4c_campus=hill` })).status).toBe(403);
  });

  it('keeps access rules and pages of leaders as they are', async () => {
    const member = await session(9, (await withDb((db) => db.prepare('SELECT email FROM people WHERE id = 9').first<string>('email')))!);
    expect((await plain('/admin/settings?page_campus=1', 'action=modules', { cookie: member })).status).toBe(403);
    expect((await plain('/admin/settings', 'action=modules', { cookie: member })).status).toBe(403);
    // The campus is compared first, so that changing it is explained even where the new one gives no access.
    expect((await plain('/admin/settings?page_campus=93', 'action=modules', { cookie: member })).status).toBe(409);
    expect((await plain('/admin/settings?page_campus=1', 'action=modules', {})).status).toBe(403);
    const cookie = await admin();
    expect((await plain('/en/serve/teams?page_campus=93', '_action=create', { cookie })).status).toBe(409);
    expect(target(await (await get('/en/serve/teams', { cookie })).text(), 'value="create"')).toBe('/en/serve/teams?page_campus=all');
    // Choosing a campus and signing out never depend on it.
    expect((await plain('/campus/switch', 'campus=hill', { cookie })).status).toBe(303);
  });

  it('works with one campus and in areas without campuses', async () => {
    await withDb((db) => db.prepare('UPDATE campuses SET active = 0 WHERE id = 93').run());
    const cookie = await admin();
    const events = await get(EVENTS, { cookie });
    expect((await plain(target(await events.text(), 'value="save-event"'), body, { cookie })).status).toBe(303);
    expect(await saved()).toEqual([1]);
    // The only campus is chosen for the page, not by the person. Another one may take its place.
    const old = target(await (await get(EVENTS, { cookie })).text(), 'value="save-event"');
    expect(old).toBe('/admin/children?tab=events&page_campus=1');
    await withDb((db) => db.prepare('UPDATE campuses SET active = 1 WHERE id = 93').run());
    expect((await plain(old, body, { cookie })).status).toBe(409);
    expect(await saved()).toEqual([1]);
    const campuses = target(await (await get('/admin/campuses', { cookie })).text(), 'value="create"');
    expect(campuses).toBe('/admin/campuses?page_campus=all');
    expect((await plain(campuses, 'action=create&name=&slug=', { cookie })).headers.get('location')).toBe('/admin/campuses?error=1');
  });

  describe('every staff page', () => {
    // Giving needs PostgreSQL; its routes are not found on D1.
    const absent = (path: string) => !postgres && path.startsWith('/admin/giving');
    const changing = ROUTES.filter(({ changes, path }) => changes && !absent(path)).map(({ path }) => path);
    const pages = [...ROUTES.filter(({ page }) => page).map(({ path }) => path),
      '/en/groups/1/manage', '/en/manage', '/en/manage/ministries/1', '/en/planning/1/manage', '/en/planning/1/sessions',
      '/en/profile/3', '/en/serve/matrix/1', '/en/serve/plans', '/en/serve/plans/1', '/en/serve/teams', '/en/serve/teams/1', '/attendance/o/1'];
    // A page that does not open is named here, so that none is left out unnoticed: giving on
    // D1, print sheets (nothing to save) of an event without them, and pages that need a running
    // course connection, merge, recovery or sign-up to check. The middleware treats their forms like all others.
    const closed = new Set([
      // test/e2e/learning-setup.clean.e2e.test.ts opens these with a running connection.
      '/admin/learning/canvas/courses', '/admin/learning/google/courses', '/admin/learning/participants',
      '/admin/people/identity/merge/1', '/admin/people/identity/recovery/1', '/admin/people/identity/signups/1',
      ...['door-signs', 'group-list', 'room-list', 'table-cards', 'table-list'].map((sheet) => `/admin/registration/1/${sheet}`),
      ...(postgres ? [] : ['/admin/stripe-events']),
    ]);
    /** A few at a time, so that no test takes long. */
    const groups = (paths: string[]) => Array.from({ length: Math.ceil(paths.length / 6) }, (_, i) => paths.slice(i * 6, i * 6 + 6))
      .map((group) => [group.join(' '), group] as const);
    /** The path with ids that exist in the seed. */
    const real = async (path: string) => {
      for (const [part, table] of [['/registration/1', 'reg_events'], ['/planning/1', 'planning_events'], ['/newcomers/1', 'newcomer_submissions']]) {
        if (!path.includes(part)) continue;
        const id = await withDb((db) => db.prepare(`SELECT MIN(id) AS id FROM ${table}`).first<number | string>('id'));
        return path.replace(part, part.replace('1', String(id)));
      }
      return path.replace('/builder/1', '/builder/new');
    };

    it('has pages to check', () => {
      expect(changing.length).toBeGreaterThan(55);
      expect(pages.length).toBeGreaterThan(80);
    });

    it.each(groups(changing))('refuses a change for another campus: %s', async (_, group) => {
      const cookie = await admin();
      for (const path of group) {
        const target = await real(path);
        for (const query of ['', '?page_campus=93']) {
          const refused = await plain(target + query, 'x=1', { cookie });
          await refused.arrayBuffer();
          expect(refused.status, path + query).toBe(409);
        }
      }
    });

    it.each(groups(pages))('carries its campus in every form: %s', async (_, group) => {
      const cookie = await admin();
      for (const path of group) {
        // Learning asks for a campus first.
        const [chosen, value] = path.startsWith('/admin/learning') ? ['hill', '93'] : ['all', 'all'];
        const response = await get(await real(path), { cookie: `${cookie}; c4c_campus=${chosen}` });
        const html = await response.text();
        expect(response.status === 200, path).toBe(!closed.has(path) && !absent(path));
        if (response.status !== 200) continue;
        expect(html, path).toContain(`<meta name="page_campus" content="${value}">`);
        const without = forms(html).filter((tag) => !new RegExp(`action="[^"]*page_campus=${value}["#]`).test(tag));
        expect(without.filter((tag) => !/action="\/(?:signout|campus\/switch)"/.test(tag)), path).toEqual([]);
      }
    });
  });
}
