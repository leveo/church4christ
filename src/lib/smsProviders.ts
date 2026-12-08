// Text message (SMS) provider adapters. Each adapter turns one message into one
// HTTPS request and reads the provider's answer; nothing here touches the
// database, so the adapters are pure and tested with a stub fetch. lib/sms.ts is
// the single caller: it picks the adapter, logs the attempt, and never throws.
//
// Providers:
//  - twilio: Programmable Messaging, POST /2010-04-01/Accounts/{sid}/Messages.json
//    (form-encoded, HTTP Basic with the Account SID and Auth Token).
//  - brevo:  Transactional SMS, POST https://api.brevo.com/v3/transactionalSMS/send
//    (JSON, `api-key` header).
//  - whatsapp: Meta's WhatsApp Business Cloud API, POST
//    https://graph.facebook.com/{version}/{phone-number-id}/messages (JSON, Bearer
//    token). A business may start a conversation only with an approved message
//    template, so the notice text travels as the template's single body parameter.
//    These are WhatsApp messages, not SMS, and reach only people who use WhatsApp.
//
// Secrets come from Worker secrets (never the database). Non-secret choices —
// the sending number or name, the WhatsApp phone number ID and template — come
// from sms_settings.

export const SMS_PROVIDERS = ['twilio', 'brevo', 'whatsapp'] as const;
export type SmsProvider = (typeof SMS_PROVIDERS)[number];

export function isSmsProvider(value: unknown): value is SmsProvider {
  return typeof value === 'string' && (SMS_PROVIDERS as readonly string[]).includes(value);
}

/** Worker secrets the adapters read. All optional: a missing one is reported, not thrown. */
export interface SmsSecrets {
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  BREVO_API_KEY?: string;
  /** A WhatsApp Cloud API access token (a system-user token with whatsapp_business_messaging). */
  WHATSAPP_ACCESS_TOKEN?: string;
}

/** Secrets each provider cannot work without. */
export const REQUIRED_SECRETS: Record<SmsProvider, readonly (keyof SmsSecrets)[]> = {
  twilio: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN'],
  brevo: ['BREVO_API_KEY'],
  whatsapp: ['WHATSAPP_ACCESS_TOKEN'],
};

/** Secrets shown on the settings page for each provider, required ones first. */
export const LISTED_SECRETS: Record<SmsProvider, readonly (keyof SmsSecrets)[]> = {
  twilio: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN'],
  brevo: ['BREVO_API_KEY'],
  whatsapp: ['WHATSAPP_ACCESS_TOKEN'],
};

/** Non-secret provider settings (stored in sms_settings). */
export interface SmsProviderConfig {
  provider: SmsProvider;
  /** Twilio: E.164 sending number. Optional when a Messaging Service SID is set. */
  twilioFrom: string;
  /** Twilio: Messaging Service SID (MG…). Preferred over twilioFrom when both are set. */
  twilioMessagingServiceSid: string;
  /** Brevo: alphanumeric sender (≤11) or numeric sender (≤15 digits). */
  brevoSender: string;
  /** WhatsApp: the Phone number ID from WhatsApp Manager (digits, not the phone number). */
  whatsappPhoneNumberId: string;
  /** WhatsApp: name of an approved Utility template whose body has exactly one variable, {{1}}. */
  whatsappTemplate: string;
  /** WhatsApp: the template's language code, such as en_US or zh_CN. */
  whatsappLanguage: string;
}

export type SmsErrorCode =
  | 'not_configured'
  | 'missing_secret'
  | 'invalid_phone'
  | 'provider_error'
  | 'network';

export type SmsSendResult =
  | { ok: true; ref: string | null }
  | {
      ok: false;
      code: SmsErrorCode;
      /** Short, secret-free description for the log (provider error code and message). */
      detail: string;
      /** The provider says this recipient has replied STOP; the caller should record the opt-out. */
      optedOut?: boolean;
    };

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export const E164 = /^\+[1-9]\d{7,14}$/;
/** Graph API version used for WhatsApp; Meta supports each version for about two years. */
export const WHATSAPP_GRAPH_VERSION = 'v23.0';
/** Twilio's "Attempt to send to unsubscribed recipient" error. */
export const TWILIO_UNSUBSCRIBED = 21610;
const REQUEST_TIMEOUT_MS = 10_000;

export interface PreparedRequest {
  url: string;
  init: RequestInit;
}

function missing(secrets: SmsSecrets, provider: SmsProvider): string[] {
  return REQUIRED_SECRETS[provider].filter((key) => !secrets[key]?.trim());
}

/** Build the provider request, or a configuration error when a piece is missing. */
export function buildSmsRequest(
  config: SmsProviderConfig,
  secrets: SmsSecrets,
  to: string,
  body: string,
): PreparedRequest | { error: SmsErrorCode; detail: string } {
  if (!E164.test(to)) return { error: 'invalid_phone', detail: 'recipient is not E.164' };
  const absent = missing(secrets, config.provider);
  if (absent.length > 0) return { error: 'missing_secret', detail: `missing ${absent.join(', ')}` };

  if (config.provider === 'twilio') {
    const sid = secrets.TWILIO_ACCOUNT_SID!.trim();
    const form = new URLSearchParams({ To: to, Body: body });
    if (config.twilioMessagingServiceSid) form.set('MessagingServiceSid', config.twilioMessagingServiceSid);
    else if (config.twilioFrom) form.set('From', config.twilioFrom);
    else return { error: 'not_configured', detail: 'no Twilio sender' };
    return {
      url: `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`,
      init: {
        method: 'POST',
        headers: {
          authorization: `Basic ${btoa(`${sid}:${secrets.TWILIO_AUTH_TOKEN!.trim()}`)}`,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: form.toString(),
      },
    };
  }

  if (config.provider === 'brevo') {
    if (!config.brevoSender) return { error: 'not_configured', detail: 'no Brevo sender' };
    return {
      url: 'https://api.brevo.com/v3/transactionalSMS/send',
      init: {
        method: 'POST',
        headers: {
          'api-key': secrets.BREVO_API_KEY!.trim(),
          'content-type': 'application/json',
          accept: 'application/json',
        },
        // Brevo wants the number with its country code and no leading +.
        body: JSON.stringify({
          sender: config.brevoSender,
          recipient: to.slice(1),
          content: body,
          type: 'transactional',
          tag: 'church4christ',
          // Non-Latin text (Chinese, Korean, Hindi…) needs Unicode encoding.
          unicodeEnabled: /[^\x00-\x7F]/.test(body),
        }),
      },
    };
  }

  // whatsapp
  if (!config.whatsappPhoneNumberId || !config.whatsappTemplate || !config.whatsappLanguage) {
    return { error: 'not_configured', detail: 'no WhatsApp template' };
  }
  return {
    url: `https://graph.facebook.com/${WHATSAPP_GRAPH_VERSION}/${encodeURIComponent(config.whatsappPhoneNumberId)}/messages`,
    init: {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secrets.WHATSAPP_ACCESS_TOKEN!.trim()}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      // Business-initiated messages must use an approved template. The notice
      // text is its one body parameter; parameters may not hold line breaks,
      // which smsBody already removes.
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'template',
        template: {
          name: config.whatsappTemplate,
          language: { code: config.whatsappLanguage },
          components: [{ type: 'body', parameters: [{ type: 'text', text: body }] }],
        },
      }),
    },
  };
}

/** Keep log text short and single-line. */
function clip(value: string, max = 300): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, max);
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const text = await response.text();
    if (!text) return null;
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Read a provider answer into a result. Only 2xx is success; the body supplies the reference or error. */
export async function readSmsResponse(provider: SmsProvider, response: Response): Promise<SmsSendResult> {
  const data = await readJson(response);
  if (response.ok) {
    const messages = data?.messages;
    const ref =
      provider === 'twilio'
        ? data?.sid
        : provider === 'brevo'
          ? data?.messageId
          : Array.isArray(messages) && messages[0] && typeof messages[0] === 'object'
            ? (messages[0] as Record<string, unknown>).id
            : null;
    return { ok: true, ref: ref === undefined || ref === null ? null : String(ref) };
  }
  // Twilio and Brevo answer { code, message }; the Graph API answers { error: { code, message } }.
  const graph = data?.error && typeof data.error === 'object' ? (data.error as Record<string, unknown>) : null;
  const code = graph?.code ?? data?.code ?? '';
  const message = graph?.message ?? data?.message ?? '';
  const detail = clip(`HTTP ${response.status}${code !== '' ? ` ${String(code)}` : ''}${message ? `: ${String(message)}` : ''}`);
  const optedOut = provider === 'twilio' && Number(data?.code) === TWILIO_UNSUBSCRIBED;
  return { ok: false, code: 'provider_error', detail, ...(optedOut ? { optedOut } : {}) };
}

/** Send one message through the configured provider. Never throws. */
export async function sendViaProvider(
  config: SmsProviderConfig,
  secrets: SmsSecrets,
  to: string,
  body: string,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): Promise<SmsSendResult> {
  const prepared = buildSmsRequest(config, secrets, to, body);
  if ('error' in prepared) return { ok: false, code: prepared.error, detail: prepared.detail };
  try {
    const response = await fetchImpl(prepared.url, { ...prepared.init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    return await readSmsResponse(config.provider, response);
  } catch (e) {
    return { ok: false, code: 'network', detail: clip(e instanceof Error ? e.name : 'fetch failed') };
  }
}
