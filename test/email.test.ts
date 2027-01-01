// Email choke-point tests (workers project, live D1). The devlog path (driven by
// EMAIL_DEV_LOG='1' in test/wrangler.test.jsonc) returns true and writes an
// email_log row without touching the provider; the no-sender path proves
// sendEmail never throws — it logs 'failed' and returns false.
import { EmailMessage } from 'cloudflare:email';
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppDb } from '../src/lib/appDb';
import { buildMime, sendEmail } from '../src/lib/email';
import { sendIdentityStepUpOtp } from '../src/lib/identityNotify';

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM email_log').run();
});

it('names the project as the sender', () => {
  const mime = buildMime('serve@church.example', { to: 'a@b.example', subject: 'Hi', html: '<p>Hi</p>', kind: 'test' } as never);
  expect(mime).toContain('From: Church4Christ <serve@church.example>\r\n');
});

const base = {
  to: 'a@example.com',
  toName: 'Ann',
  kind: 'signin',
  subject: 'Sign in 登录',
  html: '<p>hi</p>',
  text: 'hi',
  detail: 'detail-x',
};

describe('sendEmail dev-log', () => {
  it('returns true and records a devlog row without sending', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await sendEmail(env, env.DB, base)).toBe(true);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();

    const row = await env.DB.prepare('SELECT * FROM email_log ORDER BY id DESC LIMIT 1').first<{
      to_email: string;
      to_name: string;
      kind: string;
      detail: string;
      status: string;
    }>();
    expect(row).toMatchObject({
      to_email: 'a@example.com',
      to_name: 'Ann',
      kind: 'signin',
      detail: 'detail-x',
      status: 'devlog',
    });
  });

  it('never writes a step-up OTP or translated body to the development log', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await sendIdentityStepUpOtp(env, env.DB, {
      to: 'approver@example.com', publicId: 'opaque-public-id', code: '482901',
      expiresAt: '2030-01-01T00:05:00.000Z',
    }, 'en');
    const logged = spy.mock.calls.map((call) => call.join(' ')).join('\n');
    spy.mockRestore();

    expect(logged).toContain('[sensitive email body omitted]');
    expect(logged).not.toContain('482901');
    expect(logged).not.toContain('It expires soon and can be used once');
  });

  it('ignores a stale EMAIL_DEV_LOG binding in production and sends through the provider', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('PROD', true);
    const send = vi.fn(async () => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      expect(await sendEmail({
        EMAIL_DEV_LOG: '1',
        EMAIL_FROM: 'serve@example.com',
        EMAIL: { send } as unknown as SendEmail,
      }, env.DB, { ...base, kind: 'production' })).toBe(true);
    } finally {
      logSpy.mockRestore();
      vi.unstubAllEnvs();
    }

    expect(send).toHaveBeenCalledOnce();
    expect(logSpy).not.toHaveBeenCalled();
    const row = await env.DB.prepare(`SELECT status FROM email_log WHERE kind='production'`).first<{ status: string }>();
    expect(row).toEqual({ status: 'sent' });
  });

  it('uses a bodyless email sink only in the dedicated built-worker e2e mode', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('PROD', true);
    vi.stubEnv('MODE', 'e2e');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      expect(await sendEmail({
        EMAIL_E2E_SINK: '1',
        EMAIL_FROM: 'serve@example.com',
      }, env.DB, { ...base, kind: 'e2e-sink', text: 'one-time credential' })).toBe(true);
    } finally {
      logSpy.mockRestore();
      vi.unstubAllEnvs();
    }

    expect(logSpy).not.toHaveBeenCalled();
    const row = await env.DB.prepare(`SELECT status FROM email_log WHERE kind='e2e-sink'`).first<{ status: string }>();
    expect(row).toEqual({ status: 'devlog' });
  });
});

// The local simulator parses raw messages and refuses one without a Message-ID, as
// Cloudflare documents for the real service (E_FIELD_MISSING).
describe('sendEmail through the local email simulator', () => {
  const FROM = 'serve@church.example';
  const simulator = (env as unknown as { SIMULATED_EMAIL: SendEmail }).SIMULATED_EMAIL;

  it.each<[string, Partial<Parameters<typeof sendEmail>[2]>]>([
    ['a plain message', { subject: 'Sign in' }],
    ['a Chinese subject and name', { subject: '登录链接', toName: '王小明' }],
    ['a long subject', { subject: 'Retreat '.repeat(40).trim() }],
    ['a line break in the subject', { subject: 'Hi\r\nMessage-ID: <evil@example.com>\r\nBcc: evil@example.com' }],
    ['a calendar file', {
      attachments: [{ filename: '秋季.ics', contentType: 'text/calendar; charset=utf-8; method=PUBLISH', content: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n' }],
    }],
  ])('accepts %s', async (_name, extra) => {
    vi.stubEnv('DEV', false);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const sent = await sendEmail({ EMAIL: simulator, EMAIL_FROM: FROM }, env.DB, { ...base, kind: 'simulated', ...extra });
      expect(errors.mock.calls).toEqual([]);
      expect(sent).toBe(true);
    } finally {
      errors.mockRestore();
      vi.unstubAllEnvs();
    }
    const row = await env.DB.prepare(`SELECT status FROM email_log WHERE kind='simulated'`).first();
    expect(row).toEqual({ status: 'sent' });
  });

  it('logs a refused message as failed', async () => {
    vi.stubEnv('DEV', false);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const refusing = { send: (m: EmailMessage) => simulator.send(new EmailMessage(m.from, m.to, 'Subject: no id\r\n\r\nhi')) };
    try {
      expect(await sendEmail({ EMAIL: refusing as unknown as SendEmail, EMAIL_FROM: FROM }, env.DB, { ...base, kind: 'refused' })).toBe(false);
      expect(String(errors.mock.calls[0]?.[1])).toContain('message-id');
    } finally {
      errors.mockRestore();
      vi.unstubAllEnvs();
    }
    const row = await env.DB.prepare(`SELECT status FROM email_log WHERE kind='refused'`).first();
    expect(row).toEqual({ status: 'failed' });
  });
});

describe('message headers', () => {
  const headers = (from: string, subject = 'Hi') => buildMime(from, { ...base, subject }).split('\r\n\r\n')[0].split('\r\n');
  const only = (lines: string[], name: string) => {
    const found = lines.filter((line) => line.toLowerCase().startsWith(`${name.toLowerCase()}:`));
    expect(found).toHaveLength(1);
    return found[0].slice(name.length + 2);
  };

  it('has one valid Date and one Message-ID, new for every message', () => {
    const first = headers('serve@church.example', 'Hi\r\nMessage-ID: <evil@example.com>');
    const id = only(first, 'Message-ID');
    expect(id).toMatch(/^<[0-9a-f-]{36}@church\.example>$/);
    expect(only(headers('serve@church.example'), 'Message-ID')).not.toBe(id);
    const date = only(first, 'Date');
    expect(date).toMatch(/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} \+0000$/);
    expect(Math.abs(Date.parse(date) - Date.now())).toBeLessThan(60_000);
  });

  it.each([
    'serve@', 'serve', 'serve@.church.example', 'serve@church.example.', 'serve@church..example', 'serve@-church.example',
    'serve@教会.example', 'serve@教会.公司', `serve@${'a'.repeat(64)}.example`, `serve@${'church.'.repeat(200)}example`,
    'Church <serve@church.example>', 'serve@church.example\n', 'serve@church.example>\r\nBcc: x',
  ])('keeps the Message-ID valid for the sender setting %j', (from) => {
    expect(only(headers(from), 'Message-ID')).toMatch(/^<[0-9a-f-]{36}@church4christ\.invalid>$/);
  });

  it('gives messages of the same millisecond different Message-IDs', () => {
    vi.useFakeTimers({ now: new Date('2026-01-02T03:04:05.678Z') });
    try {
      const all = Array.from({ length: 200 }, () => headers('serve@church.example'));
      expect(new Set(all.map((lines) => only(lines, 'Message-ID'))).size).toBe(200);
      expect(only(all[0], 'Date')).toBe('Fri, 02 Jan 2026 03:04:05 +0000');
    } finally {
      vi.useRealTimers();
    }
  });

  it('adds no header through the sender, recipient, name or subject', () => {
    const evil = '\r\nBcc: evil@example.com\nX-Evil: 1\rX-Evil: 2';
    const mime = buildMime(`serve@church.example>${evil}`, { ...base, to: `a@example.com${evil}`, toName: `Ann${evil}`, subject: `Hi${evil}` });
    const names = mime.split('\r\n\r\n')[0].split(/\r\n|\r|\n/).map((line) => line.split(':')[0]);
    expect(names).toEqual(['From', 'To', 'Subject', 'Date', 'Message-ID', 'MIME-Version', 'Content-Type']);
  });
});

describe('problems in the Worker log', () => {
  const address = 'someone@example.test';
  async function logged(send: () => Promise<void>, db: AppDb = env.DB): Promise<string> {
    vi.stubEnv('DEV', false);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await sendEmail({ EMAIL: { send } as unknown as SendEmail, EMAIL_FROM: base.to }, db, { ...base, to: address, kind: 'log', brand: false });
      expect(errors.mock.calls.flat().every((part) => typeof part === 'string')).toBe(true);
      return errors.mock.calls.flat().join(' ');
    } finally {
      errors.mockRestore();
      vi.unstubAllEnvs();
    }
  }

  it('gives the reason of a refused message without an address', async () => {
    const line = await logged(async () => {
      throw Object.assign(new Error(`email to <${address}> not allowed; use 其他@example.test`), { code: 'E_RECIPIENT_NOT_ALLOWED' });
    });
    expect(line).toBe('email send failed E_RECIPIENT_NOT_ALLOWED email to <[address]> not allowed; use [address]');
  });

  it('gives the reason of a failed log entry without its details', async () => {
    const failing = { prepare: () => { throw Object.assign(new Error('value too long'), { detail: `Failing row contains (${address})` }); } };
    expect(await logged(async () => {}, failing as unknown as AppDb)).toBe('email log write failed Error value too long');
  });
});

describe('sendEmail with no sender configured', () => {
  it('returns false, logs failed, and never throws', async () => {
    const noSender = { EMAIL_DEV_LOG: undefined, EMAIL: undefined, EMAIL_FROM: undefined };
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await sendEmail(noSender, env.DB, { ...base, kind: 'nosender' })).toBe(false);
    expect(spy.mock.calls).toEqual([['[email] no sender configured; dropped mail kind=nosender']]);
    spy.mockRestore();

    const row = await env.DB.prepare(`SELECT status FROM email_log WHERE kind = 'nosender'`).first<{
      status: string;
    }>();
    expect(row).toMatchObject({ status: 'failed' });
  });
});
