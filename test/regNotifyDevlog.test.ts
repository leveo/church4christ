// The REAL sendEmail path for registration mail (dev-log mode, as in the workers pool):
// a mail carrying a manage link must keep the link out of the console log and email_log.
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { scopeDatabase } from '../src/lib/campusScope';
import { clearLocaleSettingsCache, getLocaleSettings } from '../src/lib/localeSettings';
import * as messageBrand from '../src/lib/messageBrand';
import { createRegistration, saveEvent } from '../src/lib/regDb';
import { sendConfirmation, sendPromoted } from '../src/lib/regNotify';

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM email_log').run();
});

describe('registration mail through the real sendEmail', () => {
  it('logs no manage token to the console or to email_log', async () => {
    const eventId = await saveEvent(env.DB, { title_en: 'Devlog event', starts_at: '2036-03-01 10:00:00', active: 1, capacity: 1 });
    const first = await createRegistration(env.DB, {
      eventId, personId: null, name: 'A', email: 'a@example.com', status: 'confirmed', amountCents: 0, currency: 'usd', answers: [], locale: 'en',
    });
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await sendConfirmation(env, env.DB, first.id, { manageToken: first.manageToken })).toBe(true);
    expect(await sendConfirmation(env, env.DB, first.id)).toBe(true); // rotates
    expect(await sendPromoted(env, env.DB, first.id)).toBe(true); // rotates
    const logged = spy.mock.calls.map((c) => c.join(' ')).join('\n') + errors.mock.calls.map((c) => c.join(' ')).join('\n');
    spy.mockRestore();
    errors.mockRestore();

    expect(logged).toContain('[sensitive email body omitted]');
    expect(logged).not.toMatch(/#t=|[A-Za-z0-9_-]{43}/);
    expect(logged).not.toContain(first.manageToken!);
    const { results } = await env.DB.prepare('SELECT detail, kind, status FROM email_log').all<{ detail: string; kind: string; status: string }>();
    expect(results.map((r) => r.kind)).toEqual(['regConfirm', 'regConfirm', 'regPromoted']);
    expect(results.every((r) => r.status === 'devlog')).toBe(true);
    expect(JSON.stringify(results)).not.toMatch(/[A-Za-z0-9_-]{43}/);
  });

  it('writes in the language of the guest for an event of another campus, also when no page has read the languages yet', async () => {
    await env.DB.prepare("INSERT INTO campuses (id, slug, name) VALUES (7, 'north', 'North') ON CONFLICT DO NOTHING").run();
    const north = scopeDatabase(env.DB, 7);
    const eventId = await saveEvent(north, { title_en: 'North event', starts_at: '2036-03-01 10:00:00', active: 1 });
    const { id } = await createRegistration(north, {
      eventId, personId: null, name: 'N', email: 'n@example.com', status: 'confirmed', amountCents: 0, currency: 'usd', answers: [], locale: 'de',
    });
    for (const [key, value] of [['locale.enabled', '["en","de"]'], ['locale.default', 'de']]) {
      await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value').bind(key, value).run();
    }
    const spy = vi.spyOn(messageBrand, 'brandEmail'); vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const db of [env.DB, north]) {
        clearLocaleSettingsCache();
        expect(await sendConfirmation({ ...env, APP_ORIGIN: 'https://church.example' }, db, id)).toBe(true);
        expect(JSON.stringify(spy.mock.calls.at(-1))).toContain('/de/register/manage');
        expect(await getLocaleSettings(env.DB)).toEqual({ enabled: ['en', 'de'], default: 'de' });
      }
    } finally {
      vi.restoreAllMocks(); await env.DB.prepare("DELETE FROM settings WHERE key IN ('locale.enabled', 'locale.default')").run();
      clearLocaleSettingsCache(); await getLocaleSettings(env.DB);
    }
  });

  it('carries the name and logo of the campus of the registration, and is logged there, when no campus is selected', async () => {
    await env.DB.prepare("INSERT INTO campuses (id, slug, name) VALUES (7, 'north', 'North') ON CONFLICT DO NOTHING").run();
    const north = scopeDatabase(env.DB, 7);
    for (const [db, name] of [[env.DB, 'Main Church'], [north, 'North Church']] as const) {
      for (const [key, value] of [['site.name.en', name], ['site.logo_image_key', `${name.slice(0, 5).trim().toLowerCase()}-logo.png`]]) {
        await db.prepare('INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value').bind(key, value).run();
      }
    }
    const eventId = await saveEvent(north, { title_en: 'North event', starts_at: '2036-03-01 10:00:00', active: 1 });
    const created = await createRegistration(north, {
      eventId, personId: null, name: 'N', email: 'n@example.com', status: 'confirmed', amountCents: 0, currency: 'usd', answers: [], locale: 'en',
    });
    const spy = vi.spyOn(messageBrand, 'brandEmail');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const db of [env.DB, north]) expect(await sendConfirmation({ ...env, APP_ORIGIN: 'https://church.example' }, db, created.id, { manageToken: created.manageToken })).toBe(true);
    for (const [, context] of spy.mock.calls) expect(context).toMatchObject({ siteName: 'North Church', logoKey: 'north-logo.png' });
    expect(spy).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
    expect((await env.DB.prepare('SELECT campus_id FROM email_log').all()).results).toEqual([{ campus_id: 7 }, { campus_id: 7 }]);
  });
});
