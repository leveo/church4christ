// The emailed sign-in link has no language in its URL. The page it opens and the page it lands on
// follow: the person's or browser's language if the site offers it, then the site default, then English.
import { env, SELF } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import { createLoginToken } from '../../src/lib/auth';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, ORIGIN, post } from './helpers';

const SECRET = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;

/** Save through the real Settings form: only that clears the built worker's own 60-second memo. */
async function saveLanguages(enabled: string[], defaultLocale: string): Promise<void> {
  const form = new FormData();
  form.set('locale.enabled_form', '1');
  for (const code of enabled) form.append('locale.enabled', code);
  form.set('locale.default', defaultLocale);
  const cookie = `${SESSION_COOKIE}=${await mintSession(SECRET, { id: 1, email: 'admin@example.com', sessionEpoch: 0 })}`;
  const res = await SELF.fetch(`${ORIGIN}/admin/settings`, { method: 'POST', headers: { origin: ORIGIN, cookie }, body: form, redirect: 'manual' });
  expect(res.status).toBe(303);
}

/** A fresh link for seeded member 3, with this saved language. Earlier links go first: they are rate limited. */
async function linkFor(lang: string | null): Promise<string> {
  await env.DB.prepare("DELETE FROM tokens WHERE person_id = 3 AND purpose = 'login'").run();
  await env.DB.prepare('UPDATE people SET lang = ? WHERE id = 3').bind(lang).run();
  const token = await createLoginToken(env.DB, 3);
  if (!('raw' in token)) throw new Error('expected a fresh login token');
  return `/auth/${token.raw}`;
}

afterEach(async () => {
  await saveLanguages(['en', 'zh'], 'en');
  await env.DB.prepare("UPDATE people SET lang = 'en' WHERE id = 3").run();
});

describe('sign-in landing language', () => {
  it.each([
    { name: 'no saved language', lang: null, enabled: ['en', 'zh'], site: 'zh', lands: 'zh' },
    { name: 'no saved language on a site without English', lang: null, enabled: ['es', 'zh'], site: 'es', lands: 'es' },
    { name: 'a saved language that is switched off', lang: 'fr', enabled: ['en', 'zh'], site: 'zh', lands: 'zh' },
    { name: 'a saved language that is not the default', lang: 'en', enabled: ['en', 'zh'], site: 'zh', lands: 'en' },
    { name: 'no saved language on an English site', lang: null, enabled: ['en', 'zh'], site: 'en', lands: 'en' },
  ])('lands $name on /$lands', async ({ lang, enabled, site, lands }) => {
    await saveLanguages(enabled, site);
    const res = await post(await linkFor(lang), '');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`/${lands}/my/opportunities`);
  });
});

describe('sign-in confirmation page language', () => {
  it.each([
    { name: 'no browser language', accept: undefined, enabled: ['en', 'zh'], site: 'zh', html: 'zh-Hans', text: '登录' },
    { name: 'a browser language that is switched off', accept: 'fr', enabled: ['en', 'zh'], site: 'zh', html: 'zh-Hans', text: '登录' },
    // German is used nowhere else in this file, so its dictionary is not loaded before this request.
    { name: 'an enabled browser language', accept: 'de', enabled: ['en', 'de'], site: 'en', html: 'de', text: 'Anmeld' },
    { name: 'English asked for on a Chinese site', accept: 'en', enabled: ['en', 'zh'], site: 'zh', html: 'en', text: 'Sign in' },
  ])('follows $name', async ({ accept, enabled, site, html, text }) => {
    await saveLanguages(enabled, site);
    const res = await get(await linkFor(null), accept ? { 'accept-language': accept } : {});
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain(`<html lang="${html}"`);
    expect(body.slice(body.indexOf('<main'))).toContain(text);
  });
});
