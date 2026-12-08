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
  signalUrl: '',
  signalNumber: '',
};
const SECRETS: SmsSecrets = {
  TWILIO_ACCOUNT_SID: 'AC123',
  TWILIO_AUTH_TOKEN: 'tok',
  BREVO_API_KEY: 'brevo-key',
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

  it('posts to the Signal gateway with the optional bearer and Access headers', () => {
    const config = { ...BASE, provider: 'signal' as const, signalUrl: 'https://signal.example.org/', signalNumber: '+15559990000' };
    const bare = prepared(config, {});
    expect(bare.url).toBe('https://signal.example.org/v2/send');
    expect(bare.headers.authorization).toBeUndefined();
    expect(JSON.parse(bare.body)).toEqual({ message: 'Hello', number: '+15559990000', recipients: [TO] });

    const guarded = prepared(config, {
      SIGNAL_API_TOKEN: 'gw-token',
      SIGNAL_ACCESS_CLIENT_ID: 'id.access',
      SIGNAL_ACCESS_CLIENT_SECRET: 'secret',
    });
    expect(guarded.headers.authorization).toBe('Bearer gw-token');
    expect(guarded.headers['cf-access-client-id']).toBe('id.access');
    expect(guarded.headers['cf-access-client-secret']).toBe('secret');
  });

  it('refuses a number that is not E.164, a missing secret, or a missing sender', () => {
    expect(buildSmsRequest({ ...BASE, twilioFrom: '+15550000000' }, SECRETS, '5551234567', 'x')).toMatchObject({ error: 'invalid_phone' });
    expect(buildSmsRequest({ ...BASE, twilioFrom: '+15550000000' }, { TWILIO_ACCOUNT_SID: 'AC123' }, TO, 'x')).toMatchObject({
      error: 'missing_secret',
      detail: 'missing TWILIO_AUTH_TOKEN',
    });
    expect(buildSmsRequest(BASE, SECRETS, TO, 'x')).toMatchObject({ error: 'not_configured' });
    expect(buildSmsRequest({ ...BASE, provider: 'brevo' }, SECRETS, TO, 'x')).toMatchObject({ error: 'not_configured' });
    expect(buildSmsRequest({ ...BASE, provider: 'signal', signalUrl: 'https://g.example' }, {}, TO, 'x')).toMatchObject({ error: 'not_configured' });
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
    expect(await readSmsResponse('signal', json(201, { timestamp: '1765200000000' }))).toEqual({ ok: true, ref: '1765200000000' });
    expect(await readSmsResponse('signal', new Response(null, { status: 204 }))).toEqual({ ok: true, ref: null });
  });

  it('reports provider errors with status, code and message', async () => {
    expect(await readSmsResponse('brevo', json(400, { code: 'invalid_parameter', message: 'sender is invalid' }))).toEqual({
      ok: false,
      code: 'provider_error',
      detail: 'HTTP 400 invalid_parameter: sender is invalid',
    });
    expect(await readSmsResponse('signal', json(400, { error: 'User is not registered' }))).toMatchObject({
      ok: false,
      detail: 'HTTP 400: User is not registered',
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
