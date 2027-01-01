import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('astro:middleware', () => ({
  defineMiddleware: <T>(handler: T): T => handler,
}));

import { clearLocaleSettingsCache, saveLocaleSettings, userLocale, type LocaleSettings } from '../src/lib/localeSettings';
import { SECURITY_HEADERS } from '../src/lib/securityHeaders';
import { setRuntimeDefaultLocale } from '../src/lib/locales';
import { clearModuleCache } from '../src/lib/modules';
import { clearThemeCache } from '../src/lib/theme';
import { onRequest } from '../src/middleware';
import { sameOriginTarget } from '../src/lib/safeRedirect';

const db = env.DB;

function context(path: string, options: { cookie?: string; acceptLanguage?: string; method?: string } = {}) {
  const url = new URL(`http://localhost${path}`);
  const headers = new Headers();
  if (options.acceptLanguage) headers.set('accept-language', options.acceptLanguage);
  const locals: Record<string, unknown> = { cfContext: { waitUntil: vi.fn() } };
  return {
    request: new Request(url, { method: options.method ?? 'GET', headers }),
    url,
    locals,
    cookies: { get: vi.fn((name: string) => (name === 'c4c_locale' && options.cookie ? { value: options.cookie } : undefined)) },
    redirect: (location: string, status: number) => new Response(null, { status, headers: { location: new URL(location, url).toString() } }),
    rewrite: vi.fn(async () => new Response('nf', { status: 404 })),
  };
}

async function run(path: string, options: Parameters<typeof context>[1] = {}) {
  const ctx = context(path, options);
  const next = vi.fn(async () => new Response('ok'));
  const res = (await onRequest(ctx as never, next)) as Response;
  return { ctx, res, next };
}

const loc = (res: Response) => (res.headers.get('location') ? new URL(res.headers.get('location')!).pathname + new URL(res.headers.get('location')!).search : null);

beforeEach(async () => {
  await db.prepare("DELETE FROM settings WHERE key LIKE 'locale.%'").run();
  clearLocaleSettingsCache();
  clearModuleCache();
  clearThemeCache();
  setRuntimeDefaultLocale('en');
});

describe('language routing middleware', () => {
  it('serves both locales and exposes the legacy settings on an untouched install', async () => {
    const { ctx, res, next } = await run('/zh/about');
    expect(res.status).toBe(200);
    expect(next).toHaveBeenCalled();
    expect(ctx.locals.locale).toBe('zh');
    expect(ctx.locals.locales).toEqual({ enabled: ['en', 'zh'], default: 'en' });
  });

  it('negotiates the bare root from Accept-Language and sets Vary', async () => {
    const { res } = await run('/', { acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8' });
    expect(res.status).toBe(302);
    expect(loc(res)).toBe('/zh/');
    expect(res.headers.get('vary')).toBe('Accept-Language, Cookie');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('prefers the switcher cookie over Accept-Language', async () => {
    const { res } = await run('/', { cookie: 'en', acceptLanguage: 'zh-CN' });
    expect(loc(res)).toBe('/en/');
  });

  it('falls back to the default when nothing matches', async () => {
    const { res } = await run('/', { acceptLanguage: 'sw-KE' });
    expect(loc(res)).toBe('/en/');
  });

  it('redirects a disabled locale to the same path in the default locale (GET only)', async () => {
    await saveLocaleSettings(db, ['en'], 'en');
    const get = await run('/zh/sermons/2026?x=1');
    expect(get.res.status).toBe(302);
    expect(loc(get.res)).toBe('/en/sermons/2026?x=1');
    expect(get.next).not.toHaveBeenCalled();
    const home = await run('/zh');
    expect(loc(home.res)).toBe('/en/');
    const post = await run('/zh/signin', { method: 'POST' });
    expect(post.res.status).not.toBe(302);
  });

  it('negotiates only over the enabled set', async () => {
    await saveLocaleSettings(db, ['en'], 'en');
    const { res } = await run('/', { acceptLanguage: 'zh-CN', cookie: 'zh' });
    expect(loc(res)).toBe('/en/');
  });

  it('honors a non-en default for the root and for non-locale 404 paths', async () => {
    await saveLocaleSettings(db, ['en', 'zh'], 'zh');
    expect(loc((await run('/', {})).res)).toBe('/zh/');
    const { ctx } = await run('/no-such-page');
    expect(ctx.locals.locale).toBe('zh');
  });

  it('keeps unknown locale codes as ordinary 404-able paths and Learning strict', async () => {
    const unknown = await run('/xx/about');
    expect(unknown.res.status).toBe(200); // not a locale segment: the router (not this redirect) 404s it
    expect(unknown.ctx.locals.locale).toBe('en');
    const learn = await run('/ZH/learn');
    expect(learn.res.status).toBe(404);
    expect(learn.next).not.toHaveBeenCalled();
  });

  it('turns ?setlang into the c4c_locale cookie and a clean redirect, only for enabled codes', async () => {
    const ok = await run('/en/about?setlang=zh&a=1');
    expect(ok.res.status).toBe(302);
    expect(loc(ok.res)).toBe('/en/about?a=1');
    expect(ok.res.headers.get('set-cookie')).toMatch(/^c4c_locale=zh; Path=\/; Max-Age=31536000; SameSite=Lax/);
    await saveLocaleSettings(db, ['en'], 'en');
    const disabled = await run('/en/about?setlang=zh');
    expect(loc(disabled.res)).toBe('/en/about');
    expect(disabled.res.headers.get('set-cookie')).toBeNull();
  });

  it('keeps the language in a kiosk link while the saved settings are unavailable', async () => {
    await db.prepare('ALTER TABLE settings RENAME TO paused_settings').run();
    try {
      const kiosk = await run('/kiosk/token/?lang=de');
      expect(kiosk.next).toHaveBeenCalled();
      expect(userLocale('de', kiosk.ctx.locals.locales as LocaleSettings)).toBe('de');
      const page = await run('/en/about');
      expect(page.ctx.locals.locales).toEqual({ enabled: ['en', 'zh'], default: 'en' });
    } finally {
      await db.prepare('ALTER TABLE paused_settings RENAME TO settings').run();
    }
  });

  it('offers kiosk guidance in an enabled language with the baseline headers', async () => {
    await saveLocaleSettings(db, ['en', 'fr'], 'en');
    for (const [lang, text] of [['fr', 'Veuillez demander de l’aide à l’équipe.'], ['de', 'Please ask a staff member for help.']]) {
      const ctx = context('/kiosk/token/?lang=' + lang);
      const res = (await onRequest(ctx as never, async () => { throw new Error('unavailable'); })) as Response;
      expect(res.status).toBe(500);
      const html = await res.text();
      expect(html).toContain(text);
      expect(html).toContain(`href="/kiosk/token?lang=${lang === 'fr' ? 'fr' : 'en'}"`);
      expect(Object.fromEntries(res.headers)).toMatchObject(SECURITY_HEADERS);
    }
  });

  it('never sets the cookie on ordinary requests', async () => {
    const { res } = await run('/zh/about', { acceptLanguage: 'zh' });
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it.each([
    '//evil.example/x?setlang=zh',
    '/\\evil.example/x?setlang=zh',
    '/%2F%2Fevil.example?setlang=zh',
    '/%5Cevil.example?setlang=zh',
    '///evil.example?setlang=zh',
  ])('keeps the setlang redirect on the same origin for %s', async (path) => {
    const { res } = await run(path);
    const location = res.headers.get('location');
    if (res.status === 400) return;
    expect(res.status).toBe(302);
    expect(new URL(location!).origin).toBe('http://localhost');
  });

  it.each(['//evil.example/about', '/\\evil.example/about'])('keeps the disabled-locale redirect same-origin for %s', async (path) => {
    await saveLocaleSettings(db, ['en'], 'en');
    const { res } = await run(`/zh${path}`);
    expect(new URL(res.headers.get('location')!).origin).toBe('http://localhost');
  });

  it('sameOriginTarget collapses protocol-relative prefixes', () => {
    expect(sameOriginTarget('http://localhost', '//evil.example/x?a=1')).toBe('/evil.example/x?a=1');
    expect(sameOriginTarget('http://localhost', '/\\evil.example')).toBe('/evil.example');
    expect(sameOriginTarget('http://localhost', '/%2F%2Fevil.example')).toBe('/%2F%2Fevil.example');
    expect(sameOriginTarget('http://localhost', '/en/about?x=1')).toBe('/en/about?x=1');
  });
});

describe('addresses from before European Portuguese', () => {
  const brazilian = () => saveLocaleSettings(db, ['en', 'pt-BR'], 'pt-BR');

  it.each([
    ['/pt/sermons/2026?x=1&x=2', '/pt-BR/sermons/2026?x=1&x=2'],
    ['/pt', '/pt-BR/'],
    ['/pt/', '/pt-BR/'],
    ['/pt/register/manage?campus=norte', '/pt-BR/register/manage?campus=norte'],
    ['/pt/signin?next=%2Fpt%2Fmy%3Fa%3D1', '/pt-BR/signin?next=%2Fpt%2Fmy%3Fa%3D1'],
    ['/pt/recovery-veto/abc_DEF-123', '/pt-BR/recovery-veto/abc_DEF-123'],
    ['/pt/app/manifest.webmanifest', '/pt-BR/app/manifest.webmanifest'],
    ['/pt-br/visit?y=%C3%A3', '/pt-BR/visit?y=%C3%A3'],
    ['/PT-BR', '/pt-BR/'],
  ])('leads %s to %s, uncached and in one step', async (from, to) => {
    await brazilian();
    const { res, next } = await run(from);
    expect(res.status).toBe(302);
    expect(loc(res)).toBe(to);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(next).not.toHaveBeenCalled();
    expect((await run(to)).res.headers.get('location')).toBeNull();
  });

  it('sends a submitted form on with its method and body', async () => {
    await brazilian();
    const { res, next } = await run('/pt/new-here?campus=norte', { method: 'POST' });
    expect(res.status).toBe(307);
    expect(loc(res)).toBe('/pt-BR/new-here?campus=norte');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(next).not.toHaveBeenCalled();
  });

  it('stays on this site whatever the path holds', async () => {
    await brazilian();
    for (const path of ['/pt//evil.example/x', '/pt/%2F%2Fevil.example', '/pt-br//evil.example']) {
      const { res } = await run(path);
      expect(new URL(res.headers.get('location')!).origin, path).toBe('http://localhost');
    }
  });

  it('answers the installed app\'s service worker at its old address', async () => {
    await brazilian();
    const { res, next } = await run('/pt/app/sw.js');
    expect(res.status).toBe(200);
    expect(next).toHaveBeenCalled();
  });

  it('serves /pt/ itself once the site offers European Portuguese', async () => {
    await saveLocaleSettings(db, ['en', 'pt', 'pt-BR'], 'pt-BR');
    for (const code of ['pt', 'pt-BR']) {
      const { ctx, res } = await run(`/${code}/visit`);
      expect(res.status).toBe(200);
      expect(ctx.locals.locale).toBe(code);
    }
  });

  it('leads /pt-BR/ to European Portuguese where only that is offered, and elsewhere to the default', async () => {
    await saveLocaleSettings(db, ['en', 'pt'], 'en');
    expect(loc((await run('/pt-BR/visit')).res)).toBe('/pt/visit');
    await saveLocaleSettings(db, ['en'], 'en');
    expect(loc((await run('/pt/visit')).res)).toBe('/en/visit');
  });

  it('reads an old `pt` cookie as Brazilian and keeps a European choice apart', async () => {
    await saveLocaleSettings(db, ['en', 'pt', 'pt-BR'], 'en');
    expect(loc((await run('/', { cookie: 'pt' })).res)).toBe('/pt-BR/');
    const chosen = (await run('/pt/visit?setlang=pt')).res;
    expect(chosen.headers.get('set-cookie')).toContain('c4c_locale=pt-PT;');
    expect(loc(chosen)).toBe('/pt/visit');
    expect(loc((await run('/', { cookie: 'pt-PT', acceptLanguage: 'en' })).res)).toBe('/pt/');
    await brazilian();
    expect(loc((await run('/', { cookie: 'pt', acceptLanguage: 'en' })).res)).toBe('/pt-BR/');
    expect((await run('/pt/visit?setlang=pt')).res.headers.get('set-cookie')).toContain('c4c_locale=pt-BR;');
  });
});

describe('Portuguese rows stored by the previous version after the migration', () => {
  const lang = async () => (await db.prepare("SELECT lang FROM people WHERE email = 'ana.split@example.test'").first<{ lang: string }>())!.lang;
  const marker = async () => (await db.prepare("SELECT value FROM settings WHERE key = 'locale.portuguese_split'").first<{ value: string }>())?.value;
  const start = async (enabled: string[], value: string) => {
    await saveLocaleSettings(db, enabled, 'en');
    await db.batch([
      db.prepare("DELETE FROM people WHERE email = 'ana.split@example.test'"),
      db.prepare("INSERT INTO people (display_name, email, role, lang) VALUES ('Ana Souza', 'ana.split@example.test', 'member', 'pt')"),
      db.prepare("INSERT INTO settings (key, value) VALUES ('locale.portuguese_split', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(value),
    ]);
    clearLocaleSettingsCache();
  };

  it('are moved once, by the first request', async () => {
    await start(['en', 'pt-BR'], 'catch_up');
    await run('/en/visit');
    expect(await lang()).toBe('pt-BR');
    expect(await marker()).toBe('done');
    await db.prepare("UPDATE people SET lang = 'pt' WHERE email = 'ana.split@example.test'").run();
    clearLocaleSettingsCache();
    await run('/en/visit');
    expect(await lang()).toBe('pt');
  });

  it('are left alone where European Portuguese is already offered', async () => {
    await start(['en', 'pt', 'pt-BR'], 'catch_up');
    await run('/en/visit');
    expect(await lang()).toBe('pt');
    expect(await marker()).toBe('done');
  });
});
