// Text message settings: which provider the installation uses, its non-secret
// sender details, the default country calling code for members' phone numbers,
// which kinds of notice may go out by text, and the price per message used for
// cost estimates. Stored in sms_settings, which is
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
  'whatsapp.phone_number_id',
  'whatsapp.template',
  'whatsapp.language',
  'country_code',
  'notify.announcement',
  'notify.planning',
  'notify.planning_remind',
  'cost.per_message',
  'cost.currency',
] as const;
export type SmsSettingKey = (typeof SMS_SETTING_KEYS)[number];

/**
 * The kinds of notice that may go by text. Announcements are occasional and staff
 * send them on purpose, so they may use text unless an admin turns it off. Service
 * Planning notices and the daily reminders are frequent, so they stay email-only
 * until an admin turns text on. A member still chooses each kind on their profile.
 */
export const SMS_NOTICES = ['announcement', 'planning', 'planning_remind'] as const;
export type SmsNotice = (typeof SMS_NOTICES)[number];
export const SMS_NOTICE_DEFAULTS: Record<SmsNotice, boolean> = {
  announcement: true,
  planning: false,
  planning_remind: false,
};
const NOTICE_KEY: Record<SmsNotice, SmsSettingKey> = {
  announcement: 'notify.announcement',
  planning: 'notify.planning',
  planning_remind: 'notify.planning_remind',
};
export function isSmsNotice(value: string): value is SmsNotice {
  return (SMS_NOTICES as readonly string[]).includes(value);
}

export interface SmsSettings {
  /** null = text messages are off. */
  provider: SmsProvider | null;
  twilioFrom: string;
  twilioMessagingServiceSid: string;
  brevoSender: string;
  whatsappPhoneNumberId: string;
  whatsappTemplate: string;
  whatsappLanguage: string;
  /** Digits-only calling code used for phone numbers typed without a leading +. */
  countryCode: string;
  /** Which kinds of notice may go by text (to people who chose that kind). */
  notices: Record<SmsNotice, boolean>;
  /** Price of one message (one SMS segment, or one WhatsApp message) for estimates; null = not set. */
  costPerMessage: number | null;
  /** ISO currency code for costPerMessage, such as USD. */
  costCurrency: string;
}

export const DEFAULT_COUNTRY_CODE = '1';

const TWILIO_SERVICE_SID = /^MG[0-9a-fA-F]{32}$/;
const BREVO_ALPHA_SENDER = /^(?=.*[A-Za-z])[A-Za-z0-9]{1,11}$/;
const BREVO_NUMERIC_SENDER = /^\d{1,15}$/;
const COUNTRY_CODE = /^[1-9]\d{0,2}$/;
const COST = /^\d{1,3}(\.\d{1,6})?$/;
const CURRENCY = /^[A-Z]{3}$/;
export const DEFAULT_CURRENCY = 'USD';
/** WhatsApp Manager's Phone number ID: a long numeric id, not the phone number itself. */
const WHATSAPP_PHONE_NUMBER_ID = /^\d{6,20}$/;
/** Template names are lowercase letters, digits and underscores (at most 512 characters). */
const WHATSAPP_TEMPLATE = /^[a-z0-9_]{1,512}$/;
/** Template language codes: en, en_US, zh_CN, zh_HK, pt_BR and the like. */
const WHATSAPP_LANGUAGE = /^[a-z]{2,3}(_[A-Z]{2})?$/;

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
    whatsappPhoneNumberId: get('whatsapp.phone_number_id'),
    whatsappTemplate: get('whatsapp.template'),
    whatsappLanguage: get('whatsapp.language'),
    countryCode: COUNTRY_CODE.test(get('country_code')) ? get('country_code') : DEFAULT_COUNTRY_CODE,
    notices: Object.fromEntries(
      SMS_NOTICES.map((notice) => {
        const value = get(NOTICE_KEY[notice]);
        return [notice, value === '' ? SMS_NOTICE_DEFAULTS[notice] : value === '1'];
      }),
    ) as Record<SmsNotice, boolean>,
    costPerMessage: COST.test(get('cost.per_message')) ? Number(get('cost.per_message')) : null,
    costCurrency: CURRENCY.test(get('cost.currency')) ? get('cost.currency') : DEFAULT_CURRENCY,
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
    whatsappPhoneNumberId: settings.whatsappPhoneNumberId,
    whatsappTemplate: settings.whatsappTemplate,
    whatsappLanguage: settings.whatsappLanguage,
  };
}

export type SmsFormField =
  | 'provider'
  | 'twilio.from'
  | 'twilio.messaging_service_sid'
  | 'brevo.sender'
  | 'whatsapp.phone_number_id'
  | 'whatsapp.template'
  | 'whatsapp.language'
  | 'country_code'
  | 'cost.per_message'
  | 'cost.currency';

export type SmsFormResult =
  | { ok: true; data: Record<SmsSettingKey, string> }
  | { ok: false; errors: Partial<Record<SmsFormField, string>> };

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
  const waPhoneId = field('sms.whatsapp.phone_number_id').replace(/\s/g, '');
  const waTemplate = field('sms.whatsapp.template');
  const waLanguage = field('sms.whatsapp.language').replace('-', '_');
  const countryCode = field('sms.country_code').replace(/^\+/, '') || DEFAULT_COUNTRY_CODE;
  const cost = field('sms.cost.per_message').replace(/^[$€£¥]/, '');
  const currency = field('sms.cost.currency').toUpperCase() || DEFAULT_CURRENCY;
  const errors: Partial<Record<SmsFormField, string>> = {};

  if (provider !== '' && !isSmsProvider(provider)) errors.provider = 'admin.settings.smsErr.provider';
  if (twilioFrom && !E164.test(twilioFrom)) errors['twilio.from'] = 'admin.settings.smsErr.phone';
  if (twilioSid && !TWILIO_SERVICE_SID.test(twilioSid)) errors['twilio.messaging_service_sid'] = 'admin.settings.smsErr.serviceSid';
  if (brevoSender && !BREVO_ALPHA_SENDER.test(brevoSender) && !BREVO_NUMERIC_SENDER.test(brevoSender)) {
    errors['brevo.sender'] = 'admin.settings.smsErr.brevoSender';
  }
  if (waPhoneId && !WHATSAPP_PHONE_NUMBER_ID.test(waPhoneId)) errors['whatsapp.phone_number_id'] = 'admin.settings.smsErr.phoneId';
  if (waTemplate && !WHATSAPP_TEMPLATE.test(waTemplate)) errors['whatsapp.template'] = 'admin.settings.smsErr.template';
  if (waLanguage && !WHATSAPP_LANGUAGE.test(waLanguage)) errors['whatsapp.language'] = 'admin.settings.smsErr.language';
  if (!COUNTRY_CODE.test(countryCode)) errors.country_code = 'admin.settings.smsErr.country';
  if (cost && !COST.test(cost)) errors['cost.per_message'] = 'admin.settings.smsErr.cost';
  if (!CURRENCY.test(currency)) errors['cost.currency'] = 'admin.settings.smsErr.currency';

  if (provider === 'twilio' && !twilioFrom && !twilioSid && !errors['twilio.from']) {
    errors['twilio.from'] = 'admin.settings.smsErr.twilioSender';
  }
  if (provider === 'brevo' && !brevoSender) errors['brevo.sender'] = 'admin.settings.smsErr.required';
  if (provider === 'whatsapp') {
    if (!waPhoneId) errors['whatsapp.phone_number_id'] = 'admin.settings.smsErr.required';
    if (!waTemplate) errors['whatsapp.template'] = 'admin.settings.smsErr.required';
    if (!waLanguage) errors['whatsapp.language'] = 'admin.settings.smsErr.required';
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    data: {
      provider,
      'twilio.from': twilioFrom,
      'twilio.messaging_service_sid': twilioSid,
      'brevo.sender': brevoSender,
      'whatsapp.phone_number_id': waPhoneId,
      'whatsapp.template': waTemplate,
      'whatsapp.language': waLanguage,
      country_code: countryCode,
      'notify.announcement': fd.get('sms.notify.announcement') ? '1' : '0',
      'notify.planning': fd.get('sms.notify.planning') ? '1' : '0',
      'notify.planning_remind': fd.get('sms.notify.planning_remind') ? '1' : '0',
      'cost.per_message': cost,
      'cost.currency': currency,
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

/** Save only which notices may go by text (the Announcements settings page). */
export async function saveSmsNotices(db: AppDb, notices: Record<SmsNotice, boolean>): Promise<void> {
  await db.batch(
    SMS_NOTICES.map((notice) =>
      db
        .prepare(`INSERT INTO sms_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
        .bind(NOTICE_KEY[notice], notices[notice] ? '1' : '0'),
    ),
  );
}
