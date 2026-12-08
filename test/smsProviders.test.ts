// SMS provider adapters: the exact request each provider gets, and how each
// answer (success, provider error, Twilio STOP, network failure) is read.
import { describe, expect, it } from 'vitest';
import {
  buildSmsRequest,
  readSmsResponse,
  sendViaProvider,
  type FetchLike,
  type SmsProviderConfig,
  type SmsSecrets,
} from '../src/lib/smsProviders';

const BASE: SmsProviderConfig = {
  provider: 'twilio',
  twilioFrom: '',
  twilioMessagingServiceSid: '',
  brevoSender: '',
  whatsappPhoneNumberId: '',
  whatsappTemplate: '',
  whatsappLanguage: '',
};
const SECRETS: SmsSecrets = {
  TWILIO_ACCOUNT_SID: 'AC123',
  TWILIO_AUTH_TOKEN: 'tok',
  BREVO_API_KEY: 'brevo-key',
  WHATSAPP_ACCESS_TOKEN: 'wa-token',
};
const WA: SmsProviderConfig = {
  ...BASE,
  provider: 'whatsapp',
  whatsappPhoneNumberId: '1234567890',
  whatsappTemplate: 'church_notice',
  whatsappLanguage: 'en_US',
};
const TO = '+15551234567';

function prepared(config: SmsProviderConfig, secrets: SmsSecrets = SECRETS, body = 'Hello') {
  const result = buildSmsRequest(config, secrets, TO, body);
  if ('error' in result) throw new Error(`unexpected ${result.error}`);
  return { url: result.url, headers: result.init.headers as Record<string, string>, body: String(result.init.body) };
}

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

describe('buildSmsRequest', () => {
  it('posts a form to Twilio with basic auth and the sending number', () => {
    const req = prepared({ ...BASE, twilioFrom: '+15550000000' });
    expect(req.url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json');
    expect(req.headers.authorization).toBe(`Basic ${btoa('AC123:tok')}`);
    expect(req.headers['content-type']).toBe('application/x-www-form-urlencoded');
    const form = new URLSearchParams(req.body);
    expect(form.get('To')).toBe(TO);
    expect(form.get('From')).toBe('+15550000000');
    expect(form.get('Body')).toBe('Hello');
    expect(form.has('MessagingServiceSid')).toBe(false);
  });

  it('prefers the Twilio Messaging Service over a sending number', () => {
    const sid = `MG${'a'.repeat(32)}`;
    const form = new URLSearchParams(prepared({ ...BASE, twilioFrom: '+15550000000', twilioMessagingServiceSid: sid }).body);
    expect(form.get('MessagingServiceSid')).toBe(sid);
    expect(form.has('From')).toBe(false);
  });

  it('sends Brevo JSON with the api-key header and the number without +', () => {
    const req = prepared({ ...BASE, provider: 'brevo', brevoSender: 'Church' });
    expect(req.url).toBe('https://api.brevo.com/v3/transactionalSMS/send');
    expect(req.headers['api-key']).toBe('brevo-key');
    expect(JSON.parse(req.body)).toEqual({
      sender: 'Church',
      recipient: '15551234567',
      content: 'Hello',
      type: 'transactional',
      tag: 'church4christ',
      unicodeEnabled: false,
    });
  });

  it('turns on Brevo Unicode for non-Latin text', () => {
    const req = prepared({ ...BASE, provider: 'brevo', brevoSender: 'Church' }, SECRETS, '彩排提醒');
    expect(JSON.parse(req.body).unicodeEnabled).toBe(true);
  });

  it('sends a WhatsApp template through the Graph API with the text as its one body parameter', () => {
    const req = prepared(WA);
    expect(req.url).toBe('https://graph.facebook.com/v23.0/1234567890/messages');
    expect(req.headers.authorization).toBe('Bearer wa-token');
    expect(JSON.parse(req.body)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: TO,
      type: 'template',
      template: {
        name: 'church_notice',
        language: { code: 'en_US' },
        components: [{ type: 'body', parameters: [{ type: 'text', text: 'Hello' }] }],
      },
    });
    expect(req.body).not.toContain('wa-token');
  });

  it('refuses a number that is not E.164, a missing secret, or a missing sender', () => {
    expect(buildSmsRequest({ ...BASE, twilioFrom: '+15550000000' }, SECRETS, '5551234567', 'x')).toMatchObject({ error: 'invalid_phone' });
    expect(buildSmsRequest({ ...BASE, twilioFrom: '+15550000000' }, { TWILIO_ACCOUNT_SID: 'AC123' }, TO, 'x')).toMatchObject({
      error: 'missing_secret',
      detail: 'missing TWILIO_AUTH_TOKEN',
    });
    expect(buildSmsRequest(BASE, SECRETS, TO, 'x')).toMatchObject({ error: 'not_configured' });
    expect(buildSmsRequest({ ...BASE, provider: 'brevo' }, SECRETS, TO, 'x')).toMatchObject({ error: 'not_configured' });
    expect(buildSmsRequest({ ...WA, whatsappTemplate: '' }, SECRETS, TO, 'x')).toMatchObject({ error: 'not_configured' });
    expect(buildSmsRequest(WA, {}, TO, 'x')).toMatchObject({ error: 'missing_secret', detail: 'missing WHATSAPP_ACCESS_TOKEN' });
  });

  it('never puts a secret in the URL or body', () => {
    const req = prepared({ ...BASE, twilioFrom: '+15550000000' });
    expect(req.url).not.toContain('tok');
    expect(req.body).not.toContain('tok');
    const brevo = prepared({ ...BASE, provider: 'brevo', brevoSender: 'Church' });
    expect(brevo.body).not.toContain('brevo-key');
  });
});

describe('readSmsResponse', () => {
  it('reads each provider reference on success', async () => {
    expect(await readSmsResponse('twilio', json(201, { sid: 'SM1' }))).toEqual({ ok: true, ref: 'SM1' });
    expect(await readSmsResponse('brevo', json(201, { messageId: 42 }))).toEqual({ ok: true, ref: '42' });
    expect(await readSmsResponse('whatsapp', json(200, { messaging_product: 'whatsapp', messages: [{ id: 'wamid.ABC' }] }))).toEqual({
      ok: true,
      ref: 'wamid.ABC',
    });
    expect(await readSmsResponse('whatsapp', new Response(null, { status: 200 }))).toEqual({ ok: true, ref: null });
  });

  it('reports provider errors with status, code and message', async () => {
    expect(await readSmsResponse('brevo', json(400, { code: 'invalid_parameter', message: 'sender is invalid' }))).toEqual({
      ok: false,
      code: 'provider_error',
      detail: 'HTTP 400 invalid_parameter: sender is invalid',
    });
    expect(await readSmsResponse('whatsapp', json(400, { error: { code: 132001, message: 'Template name does not exist' } }))).toMatchObject({
      ok: false,
      detail: 'HTTP 400 132001: Template name does not exist',
    });
    expect(await readSmsResponse('twilio', new Response('<html>bad gateway</html>', { status: 502 }))).toMatchObject({
      ok: false,
      detail: 'HTTP 502',
    });
  });

  it('marks a Twilio unsubscribed recipient as opted out', async () => {
    const result = await readSmsResponse('twilio', json(400, { code: 21610, message: 'Attempt to send to unsubscribed recipient' }));
    expect(result).toMatchObject({ ok: false, optedOut: true });
    const other = await readSmsResponse('twilio', json(400, { code: 21211, message: 'Invalid To' }));
    expect(other).not.toHaveProperty('optedOut');
  });
});

describe('sendViaProvider', () => {
  it('calls fetch once with the prepared request and a timeout signal', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, init });
      return json(201, { sid: 'SM9' });
    };
    const result = await sendViaProvider({ ...BASE, twilioFrom: '+15550000000' }, SECRETS, TO, 'Hi', fetchImpl);
    expect(result).toEqual({ ok: true, ref: 'SM9' });
    expect(calls).toHaveLength(1);
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it('does not call fetch when the request cannot be built', async () => {
    let called = false;
    const result = await sendViaProvider(BASE, {}, TO, 'Hi', async () => {
      called = true;
      return json(201, {});
    });
    expect(called).toBe(false);
    expect(result).toMatchObject({ ok: false, code: 'missing_secret' });
  });

  it('turns a thrown fetch into a network result instead of throwing', async () => {
    const result = await sendViaProvider({ ...BASE, twilioFrom: '+15550000000' }, SECRETS, TO, 'Hi', async () => {
      throw new TypeError('fetch failed');
    });
    expect(result).toEqual({ ok: false, code: 'network', detail: 'TypeError' });
  });
});
