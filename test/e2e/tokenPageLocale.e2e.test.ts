// Token pages and sign-out have no language in their URL. For a person with no saved language they
// follow the site default, not English. The sign-in link's own page is in signinLandingLocale.
import { env, SELF } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createRespondToken } from '../../src/lib/auth';
import { createAttendanceToken } from '../../src/lib/groupAttendance';
import { loadDict, t } from '../../src/lib/i18n';
import type { SupportedLocale } from '../../src/lib/locales';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, ORIGIN, post } from './helpers';

const SECRET = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
const HTML_LANG: Partial<Record<SupportedLocale, string>> = { zh: 'zh-Hans' };
/** Seeded: person 1 is the super admin, 8 leads group 1, which owns occurrence 1. */
const LEADER = 8;
const RESPONDER = 3;

async function cookieFor(id: number, email: string): Promise<string> {
  return `${SESSION_COOKIE}=${await mintSession(SECRET, { id, email, sessionEpoch: 0 })}`;
}

/** Save through the real Settings form: only that clears the built worker's own 60-second memo. */
async function saveLanguages(enabled: string[], defaultLocale: string): Promise<void> {
  const form = new FormData();
  form.set('locale.enabled_form', '1');
  for (const code of enabled) form.append('locale.enabled', code);
  form.set('locale.default', defaultLocale);
  const cookie = await cookieFor(1, 'admin@example.com');
  const res = await SELF.fetch(`${ORIGIN}/admin/settings`, { method: 'POST', headers: { origin: ORIGIN, cookie }, body: form, redirect: 'manual' });
  expect(res.status).toBe(303);
}

async function setLang(personId: number, lang: string | null): Promise<void> {
  await env.DB.prepare('UPDATE people SET lang = ? WHERE id = ?').bind(lang, personId).run();
}

/** The page is in this language: its `lang` attribute and the dictionary's own heading. */
async function expectPage(res: Response, locale: SupportedLocale, key: string, status = 200): Promise<void> {
  expect(res.status).toBe(status);
  const body = (await res.text()).replaceAll('&#39;', "'").replaceAll('&quot;', '"');
  expect(body.match(/<html lang="([^"]+)"/u)?.[1]).toBe(HTML_LANG[locale] ?? locale);
  await loadDict(locale);
  expect(body.slice(body.indexOf('<main'))).toContain(t(locale, key));
}

afterEach(async () => {
  await saveLanguages(['en', 'zh'], 'en');
  await setLang(RESPONDER, 'en');
  await setLang(LEADER, 'en');
  await env.DB.prepare('UPDATE people SET session_epoch = 0 WHERE id IN (3, 8)').run();
});

describe('/email-change/[token] language', () => {
  it.each([
    { name: 'no browser language', accept: undefined, enabled: ['en', 'zh'], site: 'zh', shows: 'zh' },
    { name: 'a browser language that is switched off', accept: 'fr', enabled: ['en', 'zh'], site: 'zh', shows: 'zh' },
    { name: 'an enabled browser language', accept: 'es', enabled: ['en', 'es'], site: 'en', shows: 'es' },
    { name: 'English asked for on a Chinese site', accept: 'en', enabled: ['en', 'zh'], site: 'zh', shows: 'en' },
  ] as const)('follows $name', async ({ accept, enabled, site, shows }) => {
    await saveLanguages([...enabled], site);
    const headers: Record<string, string> = accept ? { 'accept-language': accept } : {};
    await expectPage(await get('/email-change/retired', headers), shows, 'portal.emailChange.error.title');
    await expectPage(await post('/email-change/retired', '', headers), shows, 'portal.emailChange.error.title');
  });
});

describe('/attendance/[token] language', () => {
  it.each([
    { name: 'no saved language', lang: null, enabled: ['en', 'zh'], site: 'zh', shows: 'zh' },
    { name: 'a saved language that is switched off', lang: 'ko', enabled: ['en', 'zh'], site: 'zh', shows: 'zh' },
    { name: 'a saved language that is not the default', lang: 'en', enabled: ['en', 'zh'], site: 'zh', shows: 'en' },
    // German appears nowhere else in this file, so only this page's own load can supply it.
    { name: 'a saved language loaded on demand', lang: 'de', enabled: ['en', 'de'], site: 'en', shows: 'de' },
  ] as const)('shows the sheet to an owner with $name', async ({ lang, enabled, site, shows }) => {
    await saveLanguages([...enabled], site);
    await setLang(LEADER, lang);
    const raw = await createAttendanceToken(env.DB, 1, LEADER);
    await expectPage(await get(`/attendance/${raw}`), shows, 'attendance.save');
  });

  it.each([
    { name: 'no browser language', accept: undefined, enabled: ['en', 'zh'], site: 'zh', shows: 'zh' },
    { name: 'an enabled browser language', accept: 'ja', enabled: ['en', 'ja'], site: 'en', shows: 'ja' },
    { name: 'English asked for on a Chinese site', accept: 'en', enabled: ['en', 'zh'], site: 'zh', shows: 'en' },
  ] as const)('shows the invalid-link page following $name', async ({ accept, enabled, site, shows }) => {
    await saveLanguages([...enabled], site);
    const res = await get('/attendance/unknown', accept ? { 'accept-language': accept } : {});
    await expectPage(res, shows, 'attendance.invalid.title', 404);
  });
});

describe('/attendance/o/[id] language', () => {
  it('shows the sheet in the site default to a signed-in person with no saved language', async () => {
    await saveLanguages(['en', 'zh'], 'zh');
    await setLang(LEADER, null);
    const res = await get('/attendance/o/1', { cookie: await cookieFor(LEADER, 'ben.carter@example.com') });
    await expectPage(res, 'zh', 'attendance.save');
  });

  it('sends a signed-out visitor to the sign-in page of the site default', async () => {
    await saveLanguages(['en', 'zh'], 'zh');
    const res = await get('/attendance/o/1');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/zh/signin');
  });
});

describe('/respond/[token] language', () => {
  beforeAll(async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO plans (id, service_type_id, plan_date) VALUES (9001, 1, '2999-01-01')"),
      env.DB.prepare('INSERT INTO teams (id, ministry_id) VALUES (9001, NULL)'),
      env.DB.prepare('INSERT INTO positions (id, team_id) VALUES (9001, 9001)'),
      env.DB.prepare("INSERT INTO roster_assignments (id, plan_id, position_id, person_id, status) VALUES (9001, 9001, 9001, ?, 'U')").bind(RESPONDER),
    ]);
  });
  const token = async () => (await createRespondToken(env.DB, RESPONDER, 9001)).raw;

  it.each([
    { name: 'no saved language', lang: null, enabled: ['en', 'zh'], site: 'zh', shows: 'zh' },
    { name: 'a saved language that is switched off', lang: 'ko', enabled: ['en', 'zh'], site: 'zh', shows: 'zh' },
    { name: 'a saved language that is not the default', lang: 'en', enabled: ['en', 'zh'], site: 'zh', shows: 'en' },
    { name: 'a saved language loaded on demand', lang: 'fr', enabled: ['en', 'fr'], site: 'en', shows: 'fr' },
  ] as const)('follows an owner with $name, before and after the reply', async ({ lang, enabled, site, shows }) => {
    await saveLanguages([...enabled], site);
    await setLang(RESPONDER, lang);
    const raw = await token();
    await expectPage(await get(`/respond/${raw}`), shows, 'respond.title');
    await expectPage(await post(`/respond/${raw}`, 'action=accept'), shows, 'respond.accepted');
  });

  it('shows the invalid-link page in the site default', async () => {
    await saveLanguages(['en', 'zh'], 'zh');
    await expectPage(await get('/respond/unknown'), 'zh', 'respond.invalid');
    await expectPage(await post('/respond/unknown', 'action=accept'), 'zh', 'respond.invalid');
  });
});

describe('/signout language', () => {
  it.each([
    { name: 'a signed-out visitor with no referrer', lang: undefined, referer: undefined, site: 'zh', lands: '/zh/' },
    { name: 'a person with no saved language leaving an admin page', lang: null, referer: '/admin', site: 'zh', lands: '/zh/' },
    { name: 'a person with a saved language leaving an admin page', lang: 'zh', referer: '/admin', site: 'en', lands: '/zh/' },
    { name: 'a referring page that names its language', lang: null, referer: '/en/my', site: 'zh', lands: '/en/' },
  ] as const)('lands $name on $lands', async ({ lang, referer, site, lands }) => {
    await saveLanguages(['en', 'zh'], site);
    const headers: Record<string, string> = referer ? { referer: `${ORIGIN}${referer}` } : {};
    if (lang !== undefined) {
      await setLang(RESPONDER, lang);
      headers.cookie = await cookieFor(RESPONDER, 'sarah.johnson@example.com');
    }
    const res = await post('/signout', '', headers);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(lands);
  });
});
