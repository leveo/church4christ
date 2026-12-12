// Email and text announcements: the compose form, who each channel reaches, the
// cost estimate, queuing one outbox row per recipient and channel, and draining
// the outbox (dev-log email and text, re-checking text consent at send time).
import { env } from 'cloudflare:test';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  MAX_TEXT_LENGTH,
  drainMemberMessages,
  formatCost,
  listMemberMessages,
  messageHtml,
  parseMessageForm,
  planMemberMessage,
  queueMemberMessage,
  queuedCount,
  type MessageInput,
} from '../src/lib/memberMessages';
import { DEFAULT_BRAND } from '../src/lib/messageBrand';
import { getSmsSettings, saveSmsSettings, type SmsSettingKey, type SmsSettings } from '../src/lib/smsSettings';
import { setSmsTopics } from '../src/lib/sms';
import { clearModuleCache } from '../src/lib/modules';

const db = env.DB;
const TWILIO = { TWILIO_ACCOUNT_SID: 'AC123', TWILIO_AUTH_TOKEN: 'tok' };
const DEV = { ...TWILIO, EMAIL_DEV_LOG: '1', SMS_DEV_LOG: '1', APP_ORIGIN: 'https://church.example' };

function form(values: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [key, value] of Object.entries(values)) fd.set(key, value);
  return fd;
}

const settingsRow = (over: Partial<Record<SmsSettingKey, string>>): Record<SmsSettingKey, string> => ({
  provider: 'twilio',
  'twilio.from': '+15550000000',
  'twilio.messaging_service_sid': '',
  'brevo.sender': '',
  'whatsapp.phone_number_id': '',
  'whatsapp.template': '',
  'whatsapp.language': '',
  country_code: '1',
  'notify.announcement': '1',
  'notify.planning': '0',
  'notify.planning_remind': '0',
  'cost.per_message': '0.0083',
  'cost.currency': 'USD',
  ...over,
});

const input = (over: Partial<MessageInput> = {}): MessageInput => ({
  audience: 'members',
  subject: 'Picnic Saturday',
  body: 'Bring a dish.\n\nSee you there.',
  textBody: 'Picnic Saturday at noon, bring a dish.',
  channels: ['email', 'text'],
  ...over,
});

let settings: SmsSettings;
let logSpy: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  await db.batch([
    db.prepare(`INSERT INTO people (id, display_name, email, phone, lang, active, membership_status) VALUES
      (9101, 'Ann Member', 'ann@example.com', '(555) 301-0001', 'en', 1, 'member'),
      (9102, 'Ben Member', 'ben@example.com', '+15553010002', 'en', 1, 'member'),
      (9103, 'Cy Regular', 'cy@example.com', '+15553010003', 'en', 1, 'regular'),
      (9104, 'Di Inactive', 'di@example.com', '+15553010004', 'en', 1, 'inactive'),
      (9105, 'Ed Gone', 'ed@example.com', '+15553010005', 'en', 0, 'member')`),
    db.prepare(`INSERT INTO settings (key, value) VALUES ('site.name.en', 'Grace Church') ON CONFLICT(key) DO UPDATE SET value = excluded.value`),
  ]);
  await saveSmsSettings(db, settingsRow({}));
  settings = await getSmsSettings(db);
  // Ann wants announcement texts; Ben only planning texts; Cy announcement texts.
  await setSmsTopics(db, 9101, ['announcement']);
  await setSmsTopics(db, 9102, ['planning']);
  await setSmsTopics(db, 9103, ['announcement']);
});

afterAll(() => logSpy.mockRestore());

const context = (over: Partial<{ textReady: boolean; settings: SmsSettings }> = {}) => ({
  settings,
  textReady: true,
  brand: DEFAULT_BRAND,
  siteName: 'Grace Church',
  ...over,
});

describe('parseMessageForm', () => {
  it('reads a complete announcement for both channels', () => {
    const result = parseMessageForm(
      form({ audience: 'regulars', 'channel.email': '1', 'channel.text': '1', subject: ' Hi\nthere ', body: 'a\r\nb', text_body: ' short \n text ' }),
    );
    expect(result).toEqual({
      ok: true,
      input: { audience: 'regulars', subject: 'Hi there', body: 'a\nb', textBody: 'short text', channels: ['email', 'text'] },
    });
  });

  it('asks only for what the chosen channels need', () => {
    expect(parseMessageForm(form({ audience: 'members', 'channel.text': '1', text_body: 'Hi' }))).toMatchObject({ ok: true });
    expect(parseMessageForm(form({ audience: 'members', 'channel.email': '1', subject: 'S', body: 'B' }))).toMatchObject({ ok: true });
    expect(parseMessageForm(form({ audience: 'nobody' }))).toMatchObject({
      ok: false,
      errors: { audience: 'admin.messages.err.audience', channels: 'admin.messages.err.channels' },
    });
    expect(parseMessageForm(form({ audience: 'members', 'channel.email': '1', 'channel.text': '1', text_body: 'x'.repeat(MAX_TEXT_LENGTH + 1) }))).toMatchObject({
      ok: false,
      errors: { subject: 'admin.messages.err.subject', body: 'admin.messages.err.body', textBody: 'admin.messages.err.textBody' },
    });
  });
});

describe('planMemberMessage', () => {
  it('emails everyone in the audience and texts only those who chose announcement texts', async () => {
    const plan = await planMemberMessage(db, input(), context());
    expect(plan.audienceSize).toBe(2);
    expect(plan.emailIds).toEqual([9101, 9102]);
    expect(plan.textIds).toEqual([9101]);
    expect(plan.textPreview).toBe('Grace Church: Picnic Saturday at noon, bring a dish.');
    expect(plan).toMatchObject({ unitsPerText: 1, unicode: false, estimatedCost: 0.01, currency: 'USD', textUnavailable: false, tooMany: false });

    const wider = await planMemberMessage(db, input({ audience: 'everyone' }), context());
    expect(wider.emailIds).toEqual([9101, 9102, 9103]);
    expect(wider.textIds).toEqual([9101, 9103]);
  });

  it('counts Unicode segments and multiplies the cost by them', async () => {
    const plan = await planMemberMessage(db, input({ audience: 'everyone', textBody: '主日野餐'.repeat(20) }), context());
    expect(plan.unicode).toBe(true);
    expect(plan.unitsPerText).toBe(2);
    expect(plan.estimatedCost).toBe(Math.round(2 * 2 * 0.0083 * 100) / 100);
  });

  it('charges one unit per person on WhatsApp and shows no cost without a price', async () => {
    const whatsapp = { ...settings, provider: 'whatsapp' as const, costPerMessage: null };
    const plan = await planMemberMessage(db, input({ textBody: 'x'.repeat(400) }), context({ settings: whatsapp }));
    expect(plan.unitsPerText).toBe(1);
    expect(plan.estimatedCost).toBeNull();
  });

  it('marks texts unavailable when the provider is not ready or announcements are email-only', async () => {
    expect(await planMemberMessage(db, input(), context({ textReady: false }))).toMatchObject({ textUnavailable: true, textIds: [] });
    const emailOnly = { ...settings, notices: { ...settings.notices, announcement: false } };
    expect(await planMemberMessage(db, input(), context({ settings: emailOnly }))).toMatchObject({ textUnavailable: true, textIds: [] });
  });

  it('formats a cost in the reader locale', () => {
    expect(formatCost(4.15, 'USD', 'en')).toBe('$4.15');
    expect(formatCost(1, 'NOPE', 'en')).toMatch(/1\.00/);
  });
});

describe('queue and drain', () => {
  it('queues one row per recipient and channel, then sends them branded and logged', async () => {
    const plan = await planMemberMessage(db, input(), context());
    const id = await queueMemberMessage(db, input(), plan, null);
    expect(await queuedCount(db)).toBe(3);
    const [summary] = await listMemberMessages(db, 1);
    expect(summary).toMatchObject({ id, audience: 'members', email_count: 2, text_count: 1, text_segments: 1, queued: 3, sent: 0 });

    const before = (await db.prepare(`SELECT COUNT(*) AS n FROM sms_log`).first<{ n: number }>())!.n;
    const first = await drainMemberMessages(DEV, db, { limit: 2, messageId: id });
    expect(first).toMatchObject({ claimed: 2, sent: 2 });
    const rest = await drainMemberMessages(DEV, db, { limit: 20 });
    expect(rest).toMatchObject({ claimed: 1, sent: 1 });
    expect(await queuedCount(db)).toBe(0);
    expect((await listMemberMessages(db, 1))[0]).toMatchObject({ sent: 3, queued: 0, failed: 0 });

    const mails = await db
      .prepare(`SELECT to_email, kind, status FROM email_log WHERE kind = 'announcement' ORDER BY to_email`)
      .all<{ to_email: string; kind: string; status: string }>();
    expect(mails.results).toEqual([
      { to_email: 'ann@example.com', kind: 'announcement', status: 'devlog' },
      { to_email: 'ben@example.com', kind: 'announcement', status: 'devlog' },
    ]);
    const texts = await db
      .prepare(`SELECT to_phone, person_id, kind, status FROM sms_log ORDER BY id DESC LIMIT 5`)
      .all<{ to_phone: string; person_id: number; kind: string; status: string }>();
    expect((await db.prepare(`SELECT COUNT(*) AS n FROM sms_log`).first<{ n: number }>())!.n - before).toBe(1);
    expect(texts.results[0]).toEqual({ to_phone: '+15553010001', person_id: 9101, kind: 'announcement', status: 'devlog' });
    // The email body went out in the default branded shell, with the footer on the text part.
    const printed = logSpy.mock.calls.map((call: unknown[]) => String(call[0])).find((line: string) => line.includes('to=ann@example.com'));
    expect(printed).toContain('Bring a dish.');
    expect(printed).toMatch(/\n--\nGrace Church\n/);
  });

  it('skips a text when the person turned announcement texts off after it was queued', async () => {
    const plan = await planMemberMessage(db, input({ channels: ['text'] }), context());
    const id = await queueMemberMessage(db, input({ channels: ['text'] }), plan, null);
    await setSmsTopics(db, 9101, []);
    const result = await drainMemberMessages(DEV, db, { limit: 10, messageId: id });
    expect(result).toMatchObject({ claimed: 1, skipped: 1, sent: 0 });
    await setSmsTopics(db, 9101, ['announcement']);
  });

  it('sends nothing from the cron while the module is off', async () => {
    const plan = await planMemberMessage(db, input({ channels: ['email'] }), context());
    const id = await queueMemberMessage(db, input({ channels: ['email'] }), plan, null);
    await db.prepare(`INSERT INTO settings (key, value) VALUES ('module.announcements', '0') ON CONFLICT(key) DO UPDATE SET value = '0'`).run();
    clearModuleCache();
    expect(await drainMemberMessages(DEV, db, { limit: 10, respectModules: true })).toMatchObject({ claimed: 0 });
    expect(await queuedCount(db)).toBe(2);
    await db.prepare(`UPDATE settings SET value = '1' WHERE key = 'module.announcements'`).run();
    clearModuleCache();
    expect(await drainMemberMessages(DEV, db, { limit: 10, messageId: id, respectModules: true })).toMatchObject({ claimed: 2, sent: 2 });
  });

  it('skips the rows of a campus that has the module off, from the cron only', async () => {
    const plan = await planMemberMessage(db, input({ channels: ['email'] }), context());
    await queueMemberMessage(db, input({ channels: ['email'] }), plan, null);
    await db.prepare(`INSERT INTO campus_modules (campus_id, module_key, enabled) VALUES (1, 'announcements', 0)`).run();
    try {
      expect(await drainMemberMessages(DEV, db, { limit: 10, respectModules: true }))
        .toMatchObject({ claimed: 2, sent: 0, skipped: 2 });
    } finally {
      await db.prepare(`DELETE FROM campus_modules WHERE campus_id = 1 AND module_key = 'announcements'`).run();
    }
    expect(await queuedCount(db)).toBe(0);
  });

  it('turns staff text into escaped HTML paragraphs', () => {
    expect(messageHtml('Hi <b>all</b>\nline two\n\nNext')).toBe(
      '<p style="margin:0 0 16px">Hi &lt;b&gt;all&lt;/b&gt;<br>line two</p><p style="margin:0 0 16px">Next</p>',
    );
  });
});
