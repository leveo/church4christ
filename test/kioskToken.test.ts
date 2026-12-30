// kioskToken (workers project, live D1). Covers the children's check-in kiosk
// token helpers: read (empty when unset), create-if-missing (32 lowercase hex
// chars, persisted, idempotent on repeat calls), and regenerate (always a
// fresh, different token). Built on getSetting/setSetting over the flat
// settings table — see test/settings.test.ts for that layer's own coverage.
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { guardKioskSubmit } from '../src/lib/kioskSubmit';
import { KIOSK_TOKEN_KEY, kioskFailure, ensureKioskToken, getKioskToken, regenerateKioskToken } from '../src/lib/kioskToken';

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM settings').run();
});

const HEX32 = /^[0-9a-f]{32}$/;

describe('getKioskToken', () => {
  it('returns an empty string when no token has been generated yet', async () => {
    expect(await getKioskToken(env.DB)).toBe('');
  });

  it('returns the stored token once set', async () => {
    const token = await ensureKioskToken(env.DB);
    expect(await getKioskToken(env.DB)).toBe(token);
  });
});

describe('ensureKioskToken', () => {
  it('creates a 32-character lowercase hex token and persists it under children.kiosk_token', async () => {
    const token = await ensureKioskToken(env.DB);
    expect(token).toMatch(HEX32);
    const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(KIOSK_TOKEN_KEY).first<{ value: string }>();
    expect(row?.value).toBe(token);
  });

  it('is idempotent — a second call returns the same token, no new row', async () => {
    const first = await ensureKioskToken(env.DB);
    const second = await ensureKioskToken(env.DB);
    expect(second).toBe(first);
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM settings WHERE key = ?').bind(KIOSK_TOKEN_KEY).first<{ n: number }>();
    expect(count?.n).toBe(1);
  });
});

describe('regenerateKioskToken', () => {
  it('replaces an existing token with a different 32-hex value', async () => {
    const first = await ensureKioskToken(env.DB);
    const regenerated = await regenerateKioskToken(env.DB);
    expect(regenerated).toMatch(HEX32);
    expect(regenerated).not.toBe(first);
    expect(await getKioskToken(env.DB)).toBe(regenerated);
  });

  it('also works when no token existed yet', async () => {
    const token = await regenerateKioskToken(env.DB);
    expect(token).toMatch(HEX32);
    expect(await getKioskToken(env.DB)).toBe(token);
  });
});

it('logs just the database diagnostic for an unexpected kiosk failure', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const error = Object.assign(new Error('fixture details'), { code: '23505' });
    const url = new URL('https://church.example/kiosk/abc123/household/2?campus=main&q=Oak');
    const response = kioskFailure(error, 'en', url);
    expect(log.mock.calls).toEqual([['23505']]);
    const html = await response.text();
    expect(html).toContain('Please ask a staff member for help.');
    expect(html).toContain('href="/kiosk/abc123?lang=en&amp;campus=main"');
    expect(html).not.toMatch(/fixture|23505|Oak/);
    const unusual = await kioskFailure(error, 'en', new URL('https://church.example/kiosk/a%22b/household/2?campus=%22x')).text();
    expect(unusual).not.toContain('href');
    expect(await kioskFailure(error, 'en', new URL('https://church.example/kiosk/abc123?campus=%22x')).text())
      .toContain('href="/kiosk/abc123?lang=en"');
    log.mockClear();
    for (const code of ['VALUE', 'SQLITE_DETAIL', '23505 details', null]) {
      kioskFailure({ code, detail: 'fixture details' }, 'en', url);
      expect(log).toHaveBeenLastCalledWith('database_error');
    }
  } finally {
    log.mockRestore();
  }
});

it.each(['canceled', 'offline', 'interrupted', 'back'])('restores the kiosk submit button when %s', async reason => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const form = new EventTarget();
    const page = new EventTarget();
    const button = { disabled: false };
    guardKioskSubmit(form, button, page);
    if (reason === 'canceled') form.addEventListener('submit', e => e.preventDefault(), { once: true });
    const submit = () => form.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(submit()).toBe(reason !== 'canceled');
    expect(button.disabled).toBe(true);
    expect(submit()).toBe(false);
    await Promise.resolve();
    if (reason === 'interrupted') vi.advanceTimersByTime(10000);
    if (reason === 'offline') page.dispatchEvent(new Event('online'));
    if (reason === 'back') page.dispatchEvent(new Event('pageshow'));
    expect(button.disabled).toBe(false);
    expect(submit()).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
