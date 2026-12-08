// The single choke point for outgoing text messages, like lib/email.ts is for
// mail. sendSms NEVER throws to its caller — a text that cannot go out must not
// fail the request or cron pass that triggered it — it records every attempt in
// sms_log and returns the result. Texts go only to people who opted in on their
// profile (people.sms_opt_in); smsPhoneFor enforces that and normalizes the
// number. In development only, SMS_DEV_LOG='1' prints texts to the console and
// logs them as 'devlog' instead of calling the provider.
import type { AppDb } from './appDb';
import { normalizePhone } from './identityNormalize';
import {
  sendViaProvider,
  type FetchLike,
  type SmsProvider,
  type SmsSecrets,
  type SmsSendResult,
} from './smsProviders';
import { getSmsSettings, providerConfig, type SmsSettings } from './smsSettings';

/** Worker env shape: the provider secrets plus the dev-only log switch. */
export interface SmsEnv extends SmsSecrets {
  SMS_DEV_LOG?: string;
}

export interface SendSmsInput {
  /** E.164 number (use smsPhoneFor to get one from a person row). */
  to: string;
  personId?: number | null;
  kind: string;
  body: string;
  detail?: string;
}

export interface SendSmsOptions {
  /** Already-loaded settings, so a loop over many recipients reads them once. */
  settings?: SmsSettings;
  /** Tests inject a stub; production uses the global fetch. */
  fetchImpl?: FetchLike;
}

export interface SmsLogRow {
  id: number;
  to_phone: string;
  person_id: number | null;
  kind: string;
  detail: string | null;
  provider: string;
  status: string;
  provider_ref: string | null;
  error: string | null;
  created_at: string;
}

/** About four SMS segments of plain text; notices are written to fit in one or two. */
export const SMS_MAX_LENGTH = 640;

/** Pick only the secrets out of the Worker env, so nothing else is handed to the adapters. */
export function smsSecretsFrom(env: unknown): SmsSecrets {
  const source = (env ?? {}) as Record<string, unknown>;
  const pick = (key: keyof SmsSecrets) => (typeof source[key] === 'string' ? (source[key] as string) : undefined);
  return {
    TWILIO_ACCOUNT_SID: pick('TWILIO_ACCOUNT_SID'),
    TWILIO_AUTH_TOKEN: pick('TWILIO_AUTH_TOKEN'),
    BREVO_API_KEY: pick('BREVO_API_KEY'),
    SIGNAL_API_TOKEN: pick('SIGNAL_API_TOKEN'),
    SIGNAL_ACCESS_CLIENT_ID: pick('SIGNAL_ACCESS_CLIENT_ID'),
    SIGNAL_ACCESS_CLIENT_SECRET: pick('SIGNAL_ACCESS_CLIENT_SECRET'),
  };
}

/** A typed number in E.164, using the installation's default calling code when it has no +. */
export function normalizeSmsPhone(raw: string | null | undefined, countryCode: string): string | null {
  if (!raw) return null;
  return normalizePhone(raw, { defaultCountryCode: countryCode });
}

/** The number to text this person at, or null when they have not opted in or have no usable phone. */
export function smsPhoneFor(
  person: { phone: string | null; sms_opt_in: number | null } | null | undefined,
  settings: Pick<SmsSettings, 'countryCode'>,
): string | null {
  if (!person || person.sms_opt_in !== 1) return null;
  return normalizeSmsPhone(person.phone, settings.countryCode);
}

/** Collapse whitespace and cap the length so one notice never becomes a wall of segments. */
export function smsBody(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= SMS_MAX_LENGTH ? flat : `${flat.slice(0, SMS_MAX_LENGTH - 1)}…`;
}

/** Mask the middle of a number for console output: +1555***4567. */
function maskPhone(phone: string): string {
  return phone.length <= 8 ? phone : `${phone.slice(0, 5)}***${phone.slice(-4)}`;
}

async function logSms(
  db: AppDb,
  msg: SendSmsInput,
  provider: SmsProvider | 'none',
  status: 'sent' | 'failed' | 'devlog',
  ref: string | null,
  error: string | null,
): Promise<void> {
  try {
    await db
      .prepare(
        `INSERT INTO sms_log (to_phone, person_id, kind, detail, provider, status, provider_ref, error)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      )
      .bind(msg.to, msg.personId ?? null, msg.kind, msg.detail ?? null, provider, status, ref, error)
      .run();
  } catch (e) {
    console.error('sms log write failed', e);
  }
}

/** Record that a recipient unsubscribed (they replied STOP to the provider). */
async function recordOptOut(db: AppDb, personId: number): Promise<void> {
  try {
    await db.prepare(`UPDATE people SET sms_opt_in = 0 WHERE id = ?`).bind(personId).run();
  } catch (e) {
    console.error('sms opt-out write failed', e);
  }
}

/**
 * Send one text through the configured provider. Never throws: a missing
 * provider, a missing secret, a bad number, a provider error or a network error
 * all come back as `{ ok: false, code }` and are logged as 'failed'.
 */
export async function sendSms(env: SmsEnv, db: AppDb, msg: SendSmsInput, options: SendSmsOptions = {}): Promise<SmsSendResult> {
  try {
    const settings = options.settings ?? (await getSmsSettings(db));
    const config = providerConfig(settings);
    const body = smsBody(msg.body);
    if (!config) {
      await logSms(db, msg, 'none', 'failed', null, 'not_configured');
      return { ok: false, code: 'not_configured', detail: 'no provider' };
    }
    if (import.meta.env.DEV && env.SMS_DEV_LOG === '1') {
      console.log(`[sms dev-log] to=${maskPhone(msg.to)} kind=${msg.kind} via=${config.provider}\n${body}`);
      await logSms(db, msg, config.provider, 'devlog', null, null);
      return { ok: true, ref: null };
    }
    const result = await sendViaProvider(config, smsSecretsFrom(env), msg.to, body, options.fetchImpl);
    if (result.ok) {
      await logSms(db, msg, config.provider, 'sent', result.ref, null);
    } else {
      await logSms(db, msg, config.provider, 'failed', null, `${result.code}: ${result.detail}`);
      if (result.optedOut && msg.personId) await recordOptOut(db, msg.personId);
    }
    return result;
  } catch (e) {
    console.error('sms send failed', e);
    return { ok: false, code: 'network', detail: 'unexpected error' };
  }
}

/** Turn a member's text preference on or off; the time they agreed is kept for the record. */
export async function setSmsOptIn(db: AppDb, personId: number, on: boolean): Promise<void> {
  await db
    .prepare(
      on
        ? `UPDATE people SET sms_opt_in = 1, sms_opt_in_at = datetime('now') WHERE id = ?`
        : `UPDATE people SET sms_opt_in = 0 WHERE id = ?`,
    )
    .bind(personId)
    .run();
}

export async function getSmsPreference(db: AppDb, personId: number): Promise<{ phone: string | null; sms_opt_in: number; sms_opt_in_at: string | null } | null> {
  return db
    .prepare(`SELECT phone, sms_opt_in, sms_opt_in_at FROM people WHERE id = ?`)
    .bind(personId)
    .first<{ phone: string | null; sms_opt_in: number; sms_opt_in_at: string | null }>();
}

export async function countSmsOptIns(db: AppDb): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM people WHERE sms_opt_in = 1`).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/** Most recent text log rows, newest first. */
export async function listSmsLog(db: AppDb, limit = 20): Promise<SmsLogRow[]> {
  const { results } = await db
    .prepare(
      `SELECT id, to_phone, person_id, kind, detail, provider, status, provider_ref, error, created_at
       FROM sms_log ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .bind(limit)
    .all<SmsLogRow>();
  return results;
}
