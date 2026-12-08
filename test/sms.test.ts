// Text messages: installation settings, the admin form, the profile opt-in
// gate, the single send door with its log, and Service Planning notices by text.
import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  countSmsOptIns,
  getSmsPreference,
  listSmsLog,
  normalizeSmsPhone,
  parseSmsTopics,
  sendSms,
  setSmsTopics,
  smsBody,
  smsPhoneFor,
  smsSegments,
  SMS_MAX_LENGTH,
} from '../src/lib/sms';
import {
  getSmsSettings,
  parseSmsSettingsForm,
  saveSmsNotices,
  saveSmsSettings,
  smsReady,
  smsSecretStatus,
  type SmsSettingKey,
} from '../src/lib/smsSettings';
import type { FetchLike } from '../src/lib/smsProviders';
import { addSessionPeople, createEvent, createSession } from '../src/lib/planningDb';
import { scheduleSession } from '../src/lib/planningService';

const db = env.DB;
const TWILIO = { TWILIO_ACCOUNT_SID: 'AC123', TWILIO_AUTH_TOKEN: 'tok' };

function form(values: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [key, value] of Object.entries(values)) fd.set(key, value);
  return fd;
}

const settingsWith = (over: Partial<Record<SmsSettingKey, string>>): Record<SmsSettingKey, string> => ({
  provider: '',
  'twilio.from': '',
  'twilio.messaging_service_sid': '',
  'brevo.sender': '',
  'whatsapp.phone_number_id': '',
  'whatsapp.template': '',
  'whatsapp.language': '',
  country_code: '1',
  'notify.announcement': '1',
  'notify.planning': '0',
  'notify.planning_remind': '0',
  'cost.per_message': '',
  'cost.currency': 'USD',
  ...over,
});

const lastLog = async () =>
  (await db.prepare(`SELECT * FROM sms_log ORDER BY id DESC LIMIT 1`).first<Record<string, unknown>>())!;

beforeAll(async () => {
  await db.batch([
    db.prepare(`INSERT INTO people (id, display_name, email, phone, lang, active) VALUES
      (301, 'Gus Example', 'gus@example.com', '(555) 201-0001', 'en', 1),
      (302, 'Hana Example', 'hana@example.com', '+15552010002', 'zh', 1),
      (303, 'Ivy Example', 'ivy@example.com', NULL, 'en', 1)`),
  ]);
});

describe('settings', () => {
  it('starts with texts off and the US calling code', async () => {
    const settings = await getSmsSettings(db);
    expect(settings.provider).toBeNull();
    expect(settings.countryCode).toBe('1');
    expect(settings.notices).toEqual({ announcement: true, planning: false, planning_remind: false });
    expect(settings.costPerMessage).toBeNull();
    expect(settings.costCurrency).toBe('USD');
    expect(smsReady(settings, TWILIO)).toBe(false);
  });

  it('saves every key and reads them back, overwriting earlier values', async () => {
    await saveSmsSettings(db, settingsWith({ provider: 'brevo', 'brevo.sender': 'Church' }));
    await saveSmsSettings(
      db,
      settingsWith({ provider: 'twilio', 'twilio.from': '+15550000000', 'notify.planning': '1', 'cost.per_message': '0.0083', 'cost.currency': 'CAD' }),
    );
    const settings = await getSmsSettings(db);
    expect(settings).toMatchObject({
      provider: 'twilio',
      twilioFrom: '+15550000000',
      brevoSender: '',
      notices: { announcement: true, planning: true, planning_remind: false },
      costPerMessage: 0.0083,
      costCurrency: 'CAD',
    });
    expect(smsReady(settings, TWILIO)).toBe(true);
    expect(smsReady(settings, { TWILIO_ACCOUNT_SID: 'AC123' })).toBe(false);
    await saveSmsSettings(db, settingsWith({}));
  });

  it('saves only the notice switches from the Announcements settings page', async () => {
    await saveSmsSettings(db, settingsWith({ provider: 'brevo', 'brevo.sender': 'Church' }));
    await saveSmsNotices(db, { announcement: false, planning: true, planning_remind: true });
    const settings = await getSmsSettings(db);
    expect(settings.notices).toEqual({ announcement: false, planning: true, planning_remind: true });
    expect(settings).toMatchObject({ provider: 'brevo', brevoSender: 'Church' });
    await saveSmsSettings(db, settingsWith({}));
  });

  it('lists secret names and whether each is set, never their values', () => {
    expect(smsSecretStatus('whatsapp', { WHATSAPP_ACCESS_TOKEN: 'x' })).toEqual([{ name: 'WHATSAPP_ACCESS_TOKEN', set: true, required: true }]);
    expect(smsSecretStatus('twilio', { TWILIO_ACCOUNT_SID: 'AC1' }).map((s) => [s.name, s.set, s.required])).toEqual([
      ['TWILIO_ACCOUNT_SID', true, true],
      ['TWILIO_AUTH_TOKEN', false, true],
    ]);
  });
});

describe('admin form', () => {
  it('accepts a complete choice for each provider and keeps the others', () => {
    const twilio = parseSmsSettingsForm(
      form({
        'sms.provider': 'twilio',
        'sms.twilio.from': '+1 (555) 000-0000',
        'sms.brevo.sender': 'Church',
        'sms.notify.announcement': 'on',
        'sms.notify.planning': 'on',
        'sms.cost.per_message': '$0.0083',
        'sms.cost.currency': 'usd',
      }),
    );
    expect(twilio).toEqual({
      ok: true,
      data: settingsWith({ provider: 'twilio', 'twilio.from': '+15550000000', 'brevo.sender': 'Church', 'notify.planning': '1', 'cost.per_message': '0.0083' }),
    });
    const whatsapp = parseSmsSettingsForm(
      form({
        'sms.provider': 'whatsapp',
        'sms.whatsapp.phone_number_id': '1234567890',
        'sms.whatsapp.template': 'church_notice',
        'sms.whatsapp.language': 'en-US',
        'sms.country_code': '+44',
      }),
    );
    expect(whatsapp).toMatchObject({
      ok: true,
      data: { 'whatsapp.phone_number_id': '1234567890', 'whatsapp.language': 'en_US', country_code: '44', 'notify.announcement': '0', 'notify.planning': '0' },
    });
    expect(parseSmsSettingsForm(form({ 'sms.provider': '' }))).toMatchObject({ ok: true, data: { provider: '' } });
  });

  it('requires the chosen provider sender details', () => {
    expect(parseSmsSettingsForm(form({ 'sms.provider': 'twilio' }))).toEqual({ ok: false, errors: { 'twilio.from': 'admin.settings.smsErr.twilioSender' } });
    expect(parseSmsSettingsForm(form({ 'sms.provider': 'brevo' }))).toEqual({ ok: false, errors: { 'brevo.sender': 'admin.settings.smsErr.required' } });
    expect(parseSmsSettingsForm(form({ 'sms.provider': 'whatsapp' }))).toEqual({
      ok: false,
      errors: {
        'whatsapp.phone_number_id': 'admin.settings.smsErr.required',
        'whatsapp.template': 'admin.settings.smsErr.required',
        'whatsapp.language': 'admin.settings.smsErr.required',
      },
    });
  });

  it('rejects malformed values', () => {
    const result = parseSmsSettingsForm(
      form({
        'sms.provider': 'signal',
        'sms.twilio.from': '5550000000',
        'sms.twilio.messaging_service_sid': 'MG123',
        'sms.brevo.sender': 'Church of the Hills',
        'sms.whatsapp.phone_number_id': 'abc',
        'sms.whatsapp.template': 'Church Notice',
        'sms.whatsapp.language': 'english',
        'sms.country_code': '0',
        'sms.cost.per_message': 'cheap',
        'sms.cost.currency': 'dollars',
      }),
    );
    expect(result).toEqual({
      ok: false,
      errors: {
        provider: 'admin.settings.smsErr.provider',
        'twilio.from': 'admin.settings.smsErr.phone',
        'twilio.messaging_service_sid': 'admin.settings.smsErr.serviceSid',
        'brevo.sender': 'admin.settings.smsErr.brevoSender',
        'whatsapp.phone_number_id': 'admin.settings.smsErr.phoneId',
        'whatsapp.template': 'admin.settings.smsErr.template',
        'whatsapp.language': 'admin.settings.smsErr.language',
        country_code: 'admin.settings.smsErr.country',
        'cost.per_message': 'admin.settings.smsErr.cost',
        'cost.currency': 'admin.settings.smsErr.currency',
      },
    });
  });
});

describe('opt-in and numbers', () => {
  it('texts only people who opted in to that notice, when an admin allows it, at a normalized number', async () => {
    const allowed = { countryCode: '1', notices: { announcement: true, planning: true, planning_remind: false } };
    const person = { phone: '(555) 201-0001', sms_opt_in: 1, sms_topics: 'announcement,planning_remind' };
    expect(smsPhoneFor({ ...person, sms_opt_in: 0 }, allowed, 'announcement')).toBeNull();
    expect(smsPhoneFor(person, allowed, 'announcement')).toBe('+15552010001');
    // The member did not choose planning texts.
    expect(smsPhoneFor(person, allowed, 'planning')).toBeNull();
    // The member chose reminders, but the admin keeps them email-only.
    expect(smsPhoneFor(person, allowed, 'planning_remind')).toBeNull();
    expect(smsPhoneFor({ ...person, phone: null }, allowed, 'announcement')).toBeNull();
    expect(parseSmsTopics(' planning ,nonsense,announcement')).toEqual(['announcement', 'planning']);
    expect(normalizeSmsPhone('020 7946 0000', '44')).toBeNull();
    expect(normalizeSmsPhone('7911 123456', '44')).toBe('+447911123456');
  });

  it('records the chosen notices and opt-in time, and turns off without losing the time', async () => {
    expect(await getSmsPreference(db, 301)).toMatchObject({ sms_opt_in: 0, sms_opt_in_at: null, topics: [] });
    await setSmsTopics(db, 301, ['announcement', 'bogus']);
    const on = await getSmsPreference(db, 301);
    expect(on).toMatchObject({ sms_opt_in: 1, topics: ['announcement'] });
    expect(on?.sms_opt_in_at).toMatch(/^\d{4}-\d{2}-\d{2} /);
    expect(await countSmsOptIns(db)).toBe(1);
    // A notice the profile did not show (planning is off for this church) is kept as it was.
    await setSmsTopics(db, 301, ['planning'], ['announcement', 'planning']);
    expect((await getSmsPreference(db, 301))?.topics).toEqual(['planning']);
    await setSmsTopics(db, 301, []);
    expect(await getSmsPreference(db, 301)).toMatchObject({ sms_opt_in: 0, sms_opt_in_at: on?.sms_opt_in_at, topics: [] });
    expect(await countSmsOptIns(db)).toBe(0);
  });

  it('counts SMS segments the way carriers bill them', () => {
    expect(smsSegments('')).toEqual({ segments: 0, unicode: false, length: 0 });
    expect(smsSegments('x'.repeat(160))).toMatchObject({ segments: 1, unicode: false });
    expect(smsSegments('x'.repeat(161))).toMatchObject({ segments: 2, unicode: false });
    expect(smsSegments('€'.repeat(80))).toMatchObject({ segments: 1, length: 160 });
    expect(smsSegments('彩'.repeat(70))).toMatchObject({ segments: 1, unicode: true });
    expect(smsSegments('彩'.repeat(71))).toMatchObject({ segments: 2, unicode: true });
    expect(smsSegments('x'.repeat(306))).toMatchObject({ segments: 2 });
    expect(smsSegments('x'.repeat(307))).toMatchObject({ segments: 3 });
  });

  it('flattens and caps a message body', () => {
    expect(smsBody('  a\n\n b  ')).toBe('a b');
    const long = smsBody('x'.repeat(SMS_MAX_LENGTH + 50));
    expect(long).toHaveLength(SMS_MAX_LENGTH);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('sendSms', () => {
  const twilioSettings = async () => {
    await saveSmsSettings(db, settingsWith({ provider: 'twilio', 'twilio.from': '+15550000000' }));
    return getSmsSettings(db);
  };

  it('logs not_configured and calls nobody when no provider is chosen', async () => {
    await saveSmsSettings(db, settingsWith({}));
    let called = false;
    const result = await sendSms(TWILIO, db, { to: '+15552010001', kind: 'test', body: 'Hi' }, {
      fetchImpl: async () => {
        called = true;
        return new Response('{}', { status: 201 });
      },
    });
    expect(result).toMatchObject({ ok: false, code: 'not_configured' });
    expect(called).toBe(false);
    expect(await lastLog()).toMatchObject({ provider: 'none', status: 'failed', error: 'not_configured', kind: 'test' });
  });

  it('logs a sent message with the provider reference', async () => {
    const settings = await twilioSettings();
    const fetchImpl: FetchLike = async () => new Response(JSON.stringify({ sid: 'SM77' }), { status: 201 });
    const result = await sendSms(TWILIO, db, { to: '+15552010001', personId: 301, kind: 'test', body: 'Hi', detail: 'admin test' }, { settings, fetchImpl });
    expect(result).toEqual({ ok: true, ref: 'SM77' });
    expect(await lastLog()).toMatchObject({ to_phone: '+15552010001', person_id: 301, provider: 'twilio', status: 'sent', provider_ref: 'SM77', error: null });
    const rows = await listSmsLog(db, 1);
    expect(rows[0].provider_ref).toBe('SM77');
  });

  it('logs a missing secret without calling the provider', async () => {
    const settings = await twilioSettings();
    const result = await sendSms({}, db, { to: '+15552010001', kind: 'test', body: 'Hi' }, { settings, fetchImpl: async () => { throw new Error('should not run'); } });
    expect(result).toMatchObject({ ok: false, code: 'missing_secret' });
    expect(await lastLog()).toMatchObject({ status: 'failed', provider: 'twilio' });
    expect(String((await lastLog()).error)).toContain('TWILIO_ACCOUNT_SID');
    expect(String((await lastLog()).error)).not.toContain('tok');
  });

  it('turns the opt-in off when Twilio says the person replied STOP', async () => {
    const settings = await twilioSettings();
    await setSmsTopics(db, 301, ['announcement']);
    const fetchImpl: FetchLike = async () =>
      new Response(JSON.stringify({ code: 21610, message: 'Attempt to send to unsubscribed recipient' }), { status: 400 });
    const result = await sendSms(TWILIO, db, { to: '+15552010001', personId: 301, kind: 'test', body: 'Hi' }, { settings, fetchImpl });
    expect(result).toMatchObject({ ok: false, code: 'provider_error', optedOut: true });
    expect((await getSmsPreference(db, 301))?.sms_opt_in).toBe(0);
    expect(String((await lastLog()).error)).toContain('21610');
  });

  it('prints instead of sending in dev-log mode', async () => {
    const settings = await twilioSettings();
    const result = await sendSms({ ...TWILIO, SMS_DEV_LOG: '1' }, db, { to: '+15552010001', kind: 'test', body: 'Hi' }, {
      settings,
      fetchImpl: async () => {
        throw new Error('should not run');
      },
    });
    expect(result).toEqual({ ok: true, ref: null });
    expect(await lastLog()).toMatchObject({ status: 'devlog', provider: 'twilio' });
  });
});

describe('Service Planning by text', () => {
  it('texts opted-in people next to their email, in their language', async () => {
    await saveSmsSettings(db, settingsWith({ provider: 'twilio', 'twilio.from': '+15550000000', 'notify.planning': '1' }));
    await setSmsTopics(db, 302, ['planning', 'planning_remind']);
    const eventId = await createEvent(db, {
      title_en: 'Easter', title_zh: '复活节', event_date: '2030-07-30', start_time: '10:00', end_time: null,
      location_en: '', location_zh: '', notes_en: '', notes_zh: '', plan_id: null,
    }, null);
    const sessionId = await createSession(db, eventId, {
      title_en: 'Band rehearsal', title_zh: '乐队彩排', session_date: '2030-07-12', start_time: '19:00', end_time: '20:00',
      location_en: '', location_zh: '', note_en: '', note_zh: '',
    });
    await addSessionPeople(db, sessionId, [302, 303]);
    await db.prepare(`INSERT INTO availability_windows (person_id, starts_on, ends_on, start_minute, end_minute)
      SELECT person_id, '2030-07-12', '2030-07-12', 0, 1440 FROM planning_session_people WHERE session_id = ?`).bind(sessionId).run();

    const before = (await db.prepare(`SELECT COUNT(*) AS n FROM sms_log`).first<{ n: number }>())!.n;
    const mail = { ...TWILIO, EMAIL_DEV_LOG: '1', SMS_DEV_LOG: '1', APP_ORIGIN: 'https://church.example' };
    expect(await scheduleSession(mail, db, sessionId, false)).toEqual({ ok: true });

    const texts = await db
      .prepare(`SELECT to_phone, person_id, kind, status FROM sms_log ORDER BY id DESC LIMIT ?`)
      .bind((await db.prepare(`SELECT COUNT(*) AS n FROM sms_log`).first<{ n: number }>())!.n - before)
      .all<{ to_phone: string; person_id: number; kind: string; status: string }>();
    // Only Hana opted in; Ivy (no phone, not opted in) is emailed but not texted.
    expect(texts.results).toEqual([{ to_phone: '+15552010002', person_id: 302, kind: 'planningPublish', status: 'devlog' }]);
    const notified = await db
      .prepare(`SELECT person_id FROM planning_session_people WHERE session_id = ? AND notified_at IS NOT NULL ORDER BY person_id`)
      .bind(sessionId)
      .all<{ person_id: number }>();
    expect(notified.results.map((r) => r.person_id)).toEqual([302, 303]);
  });

  it('sends no planning texts when the planning switch is off', async () => {
    await saveSmsSettings(db, settingsWith({ provider: 'twilio', 'twilio.from': '+15550000000', 'notify.planning': '0' }));
    const eventId = await createEvent(db, {
      title_en: 'Pentecost', title_zh: '五旬节', event_date: '2030-08-30', start_time: '10:00', end_time: null,
      location_en: '', location_zh: '', notes_en: '', notes_zh: '', plan_id: null,
    }, null);
    const sessionId = await createSession(db, eventId, {
      title_en: 'Choir', title_zh: '诗班', session_date: '2030-08-12', start_time: '19:00', end_time: '20:00',
      location_en: '', location_zh: '', note_en: '', note_zh: '',
    });
    await addSessionPeople(db, sessionId, [302]);
    await db.prepare(`INSERT INTO availability_windows (person_id, starts_on, ends_on, start_minute, end_minute) VALUES (302, '2030-08-12', '2030-08-12', 0, 1440)`).run();
    const before = (await db.prepare(`SELECT COUNT(*) AS n FROM sms_log`).first<{ n: number }>())!.n;
    const mail = { ...TWILIO, SMS_DEV_LOG: '1', EMAIL_DEV_LOG: '1' };
    await scheduleSession(mail, db, sessionId, false);
    expect((await db.prepare(`SELECT COUNT(*) AS n FROM sms_log`).first<{ n: number }>())!.n).toBe(before);
    // She is still emailed and marked notified.
    const row = await db
      .prepare(`SELECT notified_at FROM planning_session_people WHERE session_id = ? AND person_id = 302`)
      .bind(sessionId)
      .first<{ notified_at: string | null }>();
    expect(row?.notified_at).not.toBeNull();
  });
});
