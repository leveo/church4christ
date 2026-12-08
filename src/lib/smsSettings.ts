// Text message settings: which provider the installation uses, its non-secret
// sender details, the default country calling code for members' phone numbers,
// and which notices go out by text. Stored in sms_settings, which is
// installation-wide (not campus-scoped) because the provider secrets are Worker
// secrets shared by every campus. Secrets never touch this table.

import type { AppDb } from './appDb';
import {
  E164,
  LISTED_SECRETS,
  REQUIRED_SECRETS,
  isSmsProvider,
  type SmsProvider,
  type SmsProviderConfig,
  type SmsSecrets,
} from './smsProviders';

export const SMS_SETTING_KEYS = [
  'provider',
  'twilio.from',
  'twilio.messaging_service_sid',
  'brevo.sender',
  'signal.url',
  'signal.number',
  'country_code',
  'notify.planning',
] as const;
export type SmsSettingKey = (typeof SMS_SETTING_KEYS)[number];

export interface SmsSettings {
  /** null = text messages are off. */
  provider: SmsProvider | null;
  twilioFrom: string;
  twilioMessagingServiceSid: string;
  brevoSender: string;
  signalUrl: string;
  signalNumber: string;
  /** Digits-only calling code used for phone numbers typed without a leading +. */
  countryCode: string;
  /** Service Planning notices and reminders also go by text to people who opted in. */
  notifyPlanning: boolean;
}

export const DEFAULT_COUNTRY_CODE = '1';

const TWILIO_SERVICE_SID = /^MG[0-9a-fA-F]{32}$/;
const BREVO_ALPHA_SENDER = /^(?=.*[A-Za-z])[A-Za-z0-9]{1,11}$/;
const BREVO_NUMERIC_SENDER = /^\d{1,15}$/;
const COUNTRY_CODE = /^[1-9]\d{0,2}$/;

export async function getSmsSettings(db: AppDb): Promise<SmsSettings> {
  const { results } = await db.prepare(`SELECT key, value FROM sms_settings`).all<{ key: string; value: string }>();
  const map = new Map(results.map((row) => [row.key, row.value]));
  const get = (key: SmsSettingKey) => (map.get(key) ?? '').trim();
  const provider = get('provider');
  return {
    provider: isSmsProvider(provider) ? provider : null,
    twilioFrom: get('twilio.from'),
    twilioMessagingServiceSid: get('twilio.messaging_service_sid'),
    brevoSender: get('brevo.sender'),
    signalUrl: get('signal.url'),
    signalNumber: get('signal.number'),
    countryCode: COUNTRY_CODE.test(get('country_code')) ? get('country_code') : DEFAULT_COUNTRY_CODE,
    notifyPlanning: get('notify.planning') === '1',
  };
}

/** Write every key in one batch, so a save never half-applies. */
export async function saveSmsSettings(db: AppDb, values: Record<SmsSettingKey, string>): Promise<void> {
  await db.batch(
    SMS_SETTING_KEYS.map((key) =>
      db
        .prepare(`INSERT INTO sms_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
        .bind(key, values[key]),
    ),
  );
}

/** The adapter config for the chosen provider, or null when texts are off. */
export function providerConfig(settings: SmsSettings): SmsProviderConfig | null {
  if (!settings.provider) return null;
  return {
    provider: settings.provider,
    twilioFrom: settings.twilioFrom,
    twilioMessagingServiceSid: settings.twilioMessagingServiceSid,
    brevoSender: settings.brevoSender,
    signalUrl: settings.signalUrl,
    signalNumber: settings.signalNumber,
  };
}

export type SmsFormField =
  | 'provider'
  | 'twilio.from'
  | 'twilio.messaging_service_sid'
  | 'brevo.sender'
  | 'signal.url'
  | 'signal.number'
  | 'country_code';

export type SmsFormResult =
  | { ok: true; data: Record<SmsSettingKey, string> }
  | { ok: false; errors: Partial<Record<SmsFormField, string>> };

function httpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

/**
 * Validate the admin form. Every non-empty field must have the right shape; the
 * chosen provider's sender fields are also required. Values for providers that
 * are not chosen are kept, so switching back does not lose them.
 */
export function parseSmsSettingsForm(fd: FormData): SmsFormResult {
  const field = (name: string) => String(fd.get(name) ?? '').trim();
  const provider = field('sms.provider');
  const twilioFrom = field('sms.twilio.from').replace(/[\s().-]/g, '');
  const twilioSid = field('sms.twilio.messaging_service_sid');
  const brevoSender = field('sms.brevo.sender');
  const signalUrl = field('sms.signal.url');
  const signalNumber = field('sms.signal.number').replace(/[\s().-]/g, '');
  const countryCode = field('sms.country_code').replace(/^\+/, '') || DEFAULT_COUNTRY_CODE;
  const errors: Partial<Record<SmsFormField, string>> = {};

  if (provider !== '' && !isSmsProvider(provider)) errors.provider = 'admin.settings.smsErr.provider';
  if (twilioFrom && !E164.test(twilioFrom)) errors['twilio.from'] = 'admin.settings.smsErr.phone';
  if (twilioSid && !TWILIO_SERVICE_SID.test(twilioSid)) errors['twilio.messaging_service_sid'] = 'admin.settings.smsErr.serviceSid';
  if (brevoSender && !BREVO_ALPHA_SENDER.test(brevoSender) && !BREVO_NUMERIC_SENDER.test(brevoSender)) {
    errors['brevo.sender'] = 'admin.settings.smsErr.brevoSender';
  }
  if (signalUrl && !httpsUrl(signalUrl)) errors['signal.url'] = 'admin.settings.smsErr.url';
  if (signalNumber && !E164.test(signalNumber)) errors['signal.number'] = 'admin.settings.smsErr.phone';
  if (!COUNTRY_CODE.test(countryCode)) errors.country_code = 'admin.settings.smsErr.country';

  if (provider === 'twilio' && !twilioFrom && !twilioSid && !errors['twilio.from']) {
    errors['twilio.from'] = 'admin.settings.smsErr.twilioSender';
  }
  if (provider === 'brevo' && !brevoSender) errors['brevo.sender'] = 'admin.settings.smsErr.required';
  if (provider === 'signal') {
    if (!signalUrl) errors['signal.url'] = 'admin.settings.smsErr.required';
    if (!signalNumber) errors['signal.number'] = 'admin.settings.smsErr.required';
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    data: {
      provider,
      'twilio.from': twilioFrom,
      'twilio.messaging_service_sid': twilioSid,
      'brevo.sender': brevoSender,
      'signal.url': signalUrl.replace(/\/+$/, ''),
      'signal.number': signalNumber,
      country_code: countryCode,
      'notify.planning': fd.get('sms.notify.planning') ? '1' : '0',
    },
  };
}

/** Which of a provider's Worker secrets are set (names only, never values). */
export function smsSecretStatus(provider: SmsProvider, secrets: SmsSecrets): { name: keyof SmsSecrets; set: boolean; required: boolean }[] {
  const required = new Set<keyof SmsSecrets>(REQUIRED_SECRETS[provider]);
  return LISTED_SECRETS[provider].map((name) => ({ name, set: Boolean(secrets[name]?.trim()), required: required.has(name) }));
}

/** True when a provider is chosen and every secret it needs is present. */
export function smsReady(settings: SmsSettings, secrets: SmsSecrets): boolean {
  if (!settings.provider) return false;
  return REQUIRED_SECRETS[settings.provider].every((name) => Boolean(secrets[name]?.trim()));
}
