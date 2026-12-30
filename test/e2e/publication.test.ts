import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { createLoginToken } from '../../src/lib/auth';
import { openDb } from '../../src/lib/dbProvider';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { getSetting, setSetting } from '../../src/lib/settings';
import { cookiePair, get, post } from './helpers';

async function session(id: number, email: string) {
  const secret = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
  return { cookie: `${SESSION_COOKIE}=${await mintSession(secret, { id, email, sessionEpoch: 0 })}` };
}

async function read(path: string, headers: Record<string, string> = {}) {
  const page = await get(path, headers);
  expect(page.status, path).toBe(200);
  return page.text();
}

const removed = "deleted_at='2025-01-01 00:00:00'";
const dated = ["status='draft'", "publish_at='2999-01-01 00:00:00'", removed];
const windows = ['active=0', "starts_at='2999-01-01 00:00:00',ends_at=NULL", "starts_at=NULL,ends_at='2001-01-01 00:00:00'"];
// Read the seed's dates even if UTC Sunday ends between seeding and the request.
async function seededPaths(db: ReturnType<typeof openDb>['db']) {
  const date = async (table: string, column: string) =>
    String(await db.prepare(`SELECT ${column} FROM ${table} WHERE id=1`).first(column)).slice(0, 10);
  return {
    sermons: `/en/sermons/${(await date('sermons', 'sermon_date')).slice(0, 4)}`,
    bulletins: `/en/bulletin/${await date('bulletins', 'bulletin_date')}?service=1`,
    prayer_sheets: `/zh/prayer/${await date('prayer_sheets', 'sheet_date')}`,
    mission_trips: '/en/missions/coastal-clinic',
  };
}

for (const { table, path, marker, changes, restore } of [
  { table: 'sermons', path: '', marker: 'The Beatitudes',
    changes: ["status='draft'", removed], restore: "status='published',deleted_at=NULL" },
  { table: 'testimonies', path: '/en/serve/testimonies', marker: 'Found on a Tuesday Night',
    changes: ["status='P'", "status='R'", removed], restore: "status='A',deleted_at=NULL" },
  { table: 'announcements', path: '/en/', marker: 'Summer Bible Camp registration is open',
    changes: windows, restore: 'active=1,starts_at=NULL,ends_at=NULL' },
  { table: 'events', path: '/en/events', marker: 'River assembly',
    changes: windows, restore: 'active=1,starts_at=NULL,ends_at=NULL' },
]) {
  it(`reflects publication changes in ${table}`, async () => {
    const { db, end } = openDb(env);
    try {
      const urls = table === 'sermons'
        ? [(await seededPaths(db)).sermons, '/en/sermons', '/en/']
        : table === 'events' ? [path, '/en/'] : [path];
      if (table === 'events') {
        await db.prepare("UPDATE event_i18n SET title='River assembly' WHERE event_id=1 AND locale='en'").run();
      }
      for (const change of changes) {
        for (const url of urls) expect(await read(url), url).toContain(marker);
        await db.prepare(`UPDATE ${table} SET ${change} WHERE id=1`).run();
        try {
          for (const url of urls) expect.soft(await read(url), `${url} ${change}`).not.toContain(marker);
        } finally {
          await db.prepare(`UPDATE ${table} SET ${restore} WHERE id=1`).run();
        }
      }
    } finally {
      await end();
    }
  });
}

for (const [table, list, marker, changes] of [
  ['bulletins', '/en/bulletin', 'Psalm 100', dated],
  ['prayer_sheets', '/zh/prayer', '感谢神保守上主日崇拜顺利', dated],
  ['mission_trips', '/en/missions', 'A clinic by the sea', ["status='draft'"]],
] as const) {
  it(`tracks direct links and listings through publication changes in ${table}`, async () => {
    const { db, end } = openDb(env);
    try {
      const path = (await seededPaths(db))[table];
      const link = `href="${path}"`;
      for (const change of changes) {
        expect(await read(path)).toContain(marker);
        expect(await read(list)).toContain(link);
        await db.prepare(`UPDATE ${table} SET ${change} WHERE id=1`).run();
        try {
          expect.soft((await get(path)).status, change).toBe(404);
          expect.soft(await read(list), change).not.toContain(link);
        } finally {
          const reset = table === 'mission_trips' ? '' : ',publish_at=NULL,deleted_at=NULL';
          await db.prepare(`UPDATE ${table} SET status='published'${reset} WHERE id=1`).run();
        }
      }
    } finally {
      await end();
    }
  });
}

for (const [table, id, route, newest, previous] of [
  ['bulletins', 7, 'bulletin', 'Psalm 84', 'Psalm 95'],
  ['prayer_sheets', 92, 'prayer', 'River weekly request', 'River earlier request'],
] as const) {
  it(`falls back to the previous issue when the latest ${route} is hidden`, async () => {
    const { db, end } = openDb(env);
    try {
      // English filters by language, while Chinese can display either language.
      // Both seed sheets are Chinese, so add an English pair after them.
      if (table === 'prayer_sheets') {
        for (const [key, date, text] of [[91, '2098-01-01', previous], [92, '2098-01-08', newest]] as const) {
          await db.prepare(`INSERT INTO prayer_sheets (id,sheet_date,locale,sections_json,status,updated_by)
            VALUES (?,?,'en',?,'published','admin@example.com')`)
            .bind(key, date, JSON.stringify([{ heading: 'Requests', items: [text] }])).run();
        }
      }
      // A hidden row can leak as a second service tab even when the reader
      // selects the correct older issue. Check its date within service 1 only.
      const serviceDates = (html: string) => Array.from(
        html.matchAll(/href="\/zh\/bulletin\?service=1"[^>]*>([\s\S]*?)<\/a>/g),
        match => match[1].match(/<time\b[^>]*datetime="([^"]+)"/)?.[1],
      );
      const bulletinDate = (key: number) =>
        db.prepare('SELECT bulletin_date FROM bulletins WHERE id=?').bind(key).first<string>('bulletin_date');
      for (const change of dated) {
        for (const locale of ['en', 'zh']) {
          const html = await read(`/${locale}/${route}`);
          expect(html).toContain(newest);
          if (table === 'bulletins' && locale === 'zh') expect(serviceDates(html)).toEqual([await bulletinDate(7)]);
        }
        await db.prepare(`UPDATE ${table} SET ${change} WHERE id=?`).bind(id).run();
        try {
          for (const locale of ['en', 'zh']) {
            const path = `/${locale}/${route}`;
            const html = await read(path);
            expect.soft(html, `${path} ${change}`).not.toContain(newest);
            expect.soft(html, `${path} ${change}`).toContain(previous);
            if (table === 'bulletins' && locale === 'zh') {
              expect.soft(serviceDates(html), change).toEqual([await bulletinDate(2)]);
            }
          }
        } finally {
          await db.prepare(`UPDATE ${table} SET status='published',publish_at=NULL,deleted_at=NULL WHERE id=?`).bind(id).run();
        }
      }
    } finally {
      if (table === 'prayer_sheets') await db.prepare('DELETE FROM prayer_sheets WHERE id IN (91,92)').run();
      await end();
    }
  });
}

it('applies the demo setting to article lists and readers', async () => {
  const { db, end } = openDb(env);
  const path = '/en/articles/psalms-of-ascent';
  try {
    expect(await read('/en/articles')).toContain(path);
    expect(await read(path)).toContain('Walking Through the Psalms of Ascent');
    await setSetting(db, 'site.demo_content', 'false');
    expect.soft(await read('/en/articles')).not.toContain(path);
    expect((await get(path)).status).toBe(404);
  } finally {
    await setSetting(db, 'site.demo_content', 'true');
    await end();
  }
});

it('updates builder preview, navigation and sitemap with the publication flag', async () => {
  const { db, end } = openDb(env);
  const editor = await session(2, 'pastor.david@example.com');
  const limited = await session(11, 'lydia.kwan@example.com');
  const path = '/en/p/welcome';
  try {
    const id = await db.prepare("SELECT id FROM custom_pages WHERE slug='welcome'").first<string>('id');
    const toggle = (headers: { cookie: string }) => post('/admin/pages', `action=toggle&id=${id}`, headers);
    const saved = () => db.prepare('SELECT published FROM custom_pages WHERE id=?').bind(id).first('published');
    expect((await post('/admin/navigation', 'action=add-page&slug=welcome', await session(1, 'admin@example.com'))).status).toBe(303);
    expect(await read('/en/')).toContain(path);
    expect(await read('/sitemap.xml')).toContain(path);
    expect(await read(path)).toContain('Welcome Home');
    expect(await read(path, limited)).toContain('Welcome Home');
    expect((await toggle(editor)).status).toBe(303);
    expect(await saved()).toBe(0);
    const preview = await read(path, editor);
    expect(preview).toContain('Welcome Home');
    expect(preview).toContain('Draft — visible to editors and admins only.');
    expect.soft((await get(path, limited)).status).toBe(404);
    const grant = (areas: string) => db.batch([
      db.prepare('UPDATE people SET admin_areas=? WHERE id=11').bind(areas),
      db.prepare('UPDATE campus_memberships SET admin_areas=? WHERE person_id=11').bind(areas),
    ]);
    try {
      await grant('pages');
      const grantedPreview = await read(path, limited);
      expect(grantedPreview).toContain('Welcome Home');
      expect(grantedPreview).toContain('Draft — visible to editors and admins only.');
    } finally {
      await grant('groups,events');
    }
    expect.soft((await get(path)).status).toBe(404);
    expect.soft(await read('/en/')).not.toContain(path);
    expect.soft(await read('/sitemap.xml')).not.toContain(path);
    expect((await toggle(editor)).status).toBe(303);
    expect(await saved()).toBe(1);
    expect((await toggle(limited)).status).toBe(403);
    expect(await saved()).toBe(1);
    expect(await read(path)).toContain('Welcome Home');
  } finally {
    await db.prepare("UPDATE custom_pages SET published=1 WHERE slug='welcome'").run();
    await end();
  }
});

it('keeps Spanish interface and document language around fallback article text', async () => {
  const admin = await session(1, 'admin@example.com');
  const languages = (codes: string[], primary: string) => {
    const form = new URLSearchParams({ 'locale.enabled_form': '1', 'locale.default': primary });
    for (const code of codes) form.append('locale.enabled', code);
    return post('/admin/settings', form.toString(), admin);
  };
  try {
    for (const [primary, title] of [['zh', '行走在上行之诗中'], ['en', 'Walking Through the Psalms of Ascent']]) {
      expect((await languages(['en', 'zh', 'es'], primary)).status).toBe(303);
      const html = await read('/es/articles/psalms-of-ascent');
      expect(html.match(/<h1\b[^>]*>([^<]+)<\/h1>/)?.[1]).toBe(title);
      expect(html).toContain('class="translation-note"');
      expect(html).toMatch(/<html[^>]*lang="es"/);
      // All supported scripts currently use the HTML default direction (LTR).
      expect(html).not.toMatch(/<html[^>]*dir="rtl"/);
      expect(html).toContain('Todos los artículos');
    }
  } finally {
    await languages(['en', 'zh'], 'en');
  }
});

// Under load, 7 of 112 PostgreSQL runs exceeded 5s for these sequential requests.
it('retains the chosen theme through a new sign-in and across public templates', async () => {
  const { db, end } = openDb(env);
  const admin = await session(1, 'admin@example.com');
  try {
    expect(await read('/en/')).toContain('data-theme="sanctuary"');
    expect((await post('/admin/settings', 'theme.name=harvest', admin)).status).toBe(303);
    expect(await getSetting(db, 'theme.name')).toBe('harvest');
    const login = await createLoginToken(db, 1);
    if (!('raw' in login)) throw new Error('Expected a fresh login link');
    const signedIn = await post(`/auth/${login.raw}`, '');
    expect(signedIn.status).toBe(303);
    const cookie = cookiePair(signedIn.headers.get('set-cookie'));
    expect(cookie).toContain(`${SESSION_COOKIE}=`);
    expect(await read('/admin/settings', { cookie })).toContain('data-theme="harvest"');
    for (const path of [
      '/', '/visit', '/about', '/about/beliefs', '/about/staff', '/about/staff/david-chen',
      '/articles', '/articles/psalms-of-ascent', '/fellowships', '/fellowships/campus',
      '/ministries', '/ministries/worship', '/events', '/sermons', '/bulletin', '/prayer',
      '/give', '/privacy', '/serve', '/serve/testimonies', '/missions',
      '/p/welcome', '/new-here', '/groups', '/groups/1', '/signup', '/register', '/signin',
      '/serve/apply', '/serve/opportunities', '/serve/gifts',
    ]) {
      expect(await read('/en' + path), path).toMatch(/<html[^>]*data-theme="harvest"/);
    }
    for (const path of Object.values(await seededPaths(db))) {
      expect(await read(path), path).toMatch(/<html[^>]*data-theme="harvest"/);
    }
  } finally {
    await post('/admin/settings', 'theme.name=sanctuary', admin);
    await end();
  }
}, 20_000);
