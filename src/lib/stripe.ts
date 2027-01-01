// Pure fetch-based Stripe client — no SDK, no DB. Talks to the Stripe REST API
// with form-encoded bodies and Bearer auth so it runs unchanged on the Cloudflare
// Workers runtime (which has no Node crypto and no room for the official SDK).
// The webhook verifier uses WebCrypto HMAC-SHA256 with a timing-safe compare via
// crypto.subtle.verify. Every network-touching function takes an injectable
// `fetcher` so the whole module is unit-testable without hitting Stripe.
//
// Secret hygiene: the secret key travels only in the Authorization header; it is
// never interpolated into an error message, thrown value, or log line.
import {
  canonicalAppOrigin,
  checkoutParamsTotal,
  parseCheckoutRequestId,
  registrationCheckoutCancelUrl,
  type StripeCheckoutParams,
} from './stripeCheckoutRequests';
import type { SupportedLocale } from './locales';

export type StripeEnv = {
  STRIPE_MODE?: string;
  /** Must be exactly '1' before a live key is ever used (explicit go-live opt-in). */
  STRIPE_LIVE_CONFIRMED?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  APP_ORIGIN?: string;
};

export type StripeMode = 'test' | 'live';

/** The Stripe API version every request pins and the webhook endpoint must use. */
export const STRIPE_API_VERSION = '2025-03-31.basil';

export type StripeErrorStage = 'configuration' | 'transport' | 'response';

/** A bounded, structured error safe for recovery classification and logs. */
export class StripeError extends Error {
  status?: number;
  type?: string;
  code?: string;
  requestId?: string;
  stage: StripeErrorStage;

  constructor(
    message: string,
    fields: {
      stage: StripeErrorStage;
      status?: number;
      type?: string;
      code?: string;
      requestId?: string;
    },
  ) {
    super(message.slice(0, 500));
    this.name = 'StripeError';
    this.stage = fields.stage;
    if (Number.isInteger(fields.status) && fields.status! >= 100 && fields.status! <= 599) {
      this.status = fields.status;
    }
    for (const key of ['type', 'code', 'requestId'] as const) {
      const value = fields[key];
      if (typeof value === 'string' && value.length > 0) this[key] = value.slice(0, 128);
    }
  }
}

export interface StripeRequestOptions {
  fetcher?: typeof fetch;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface StripeCheckoutRequestOptions {
  fetcher?: typeof fetch;
  requestId: string;
  signal?: AbortSignal;
}

export const STRIPE_REQUEST_TIMEOUT_MS = 10_000;

/** The configured mode marker, or null when STRIPE_MODE is not exactly test|live. */
export function stripeMode(env: StripeEnv): StripeMode | null {
  return env.STRIPE_MODE === 'test' || env.STRIPE_MODE === 'live' ? env.STRIPE_MODE : null;
}

/** Live mode needs an explicit, separate opt-in flag before any live key is used. */
export function stripeLiveConfirmed(env: StripeEnv): boolean {
  return env.STRIPE_LIVE_CONFIRMED === '1';
}

/** True when an object/event `livemode` boolean agrees with the configured mode. */
export function livemodeMatches(env: StripeEnv, livemode: unknown): boolean {
  const mode = stripeMode(env);
  return mode !== null && typeof livemode === 'boolean' && livemode === (mode === 'live');
}

/**
 * The configured mode when the full credential set is coherent: a mode marker,
 * a matching secret key (sk_test_ for test; sk_live_/rk_live_ plus the explicit
 * live opt-in for live), and a whsec_ webhook secret. Null otherwise.
 */
export function stripeConfiguredMode(env: StripeEnv): StripeMode | null {
  const mode = stripeMode(env);
  if (!mode) return null;
  const key = env.STRIPE_SECRET_KEY?.trim() ?? '';
  const keyOk = mode === 'test'
    ? key.startsWith('sk_test_')
    : /^(?:sk|rk)_live_/.test(key) && stripeLiveConfirmed(env);
  const webhookOk = env.STRIPE_WEBHOOK_SECRET?.trim().startsWith('whsec_') ?? false;
  return keyOk && webhookOk ? mode : null;
}

/** Local recovery actions stay available while Stripe credentials rotate. */
export function stripeAdminActionAllowed(action: string, env: StripeEnv): boolean {
  if (action === 'dismiss' || action === 'cancel') return true;
  if (action === 'replay' || action === 'reconcile' || action === 'attach') {
    return stripeConfiguredMode(env) !== null;
  }
  return false;
}

/**
 * Form-encode nested params Stripe-style: objects become `a[b]`, arrays become
 * `c[0][d]`. undefined/null values are skipped; numbers and booleans are
 * stringified; empty strings are kept. For metadata an empty value tells Stripe to
 * remove the key, so it may not come back: metadata leaves empty values out.
 */
export function stripeForm(params: Record<string, unknown>): URLSearchParams {
  const out = new URLSearchParams();
  const add = (key: string, value: unknown): void => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      value.forEach((item, i) => add(`${key}[${i}]`, item));
    } else if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        add(`${key}[${k}]`, v);
      }
    } else {
      out.append(key, typeof value === 'string' ? value : String(value));
    }
  };
  for (const [k, v] of Object.entries(params)) add(k, v);
  return out;
}

function requireSecret(env: StripeEnv): string {
  const mode = stripeMode(env);
  if (!mode) {
    throw new StripeError('Stripe mode must be test or live', {
      stage: 'configuration',
      code: 'stripe_mode_invalid',
    });
  }
  const secret = env.STRIPE_SECRET_KEY?.trim() ?? '';
  if (mode === 'test') {
    if (!secret.startsWith('sk_test_')) {
      throw new StripeError('A Stripe test secret key is required', {
        stage: 'configuration',
        code: 'stripe_test_key_required',
      });
    }
    return secret;
  }
  if (!/^(?:sk|rk)_live_/.test(secret)) {
    throw new StripeError('A Stripe live secret or restricted key is required', {
      stage: 'configuration',
      code: 'stripe_live_key_required',
    });
  }
  if (!stripeLiveConfirmed(env)) {
    throw new StripeError('Stripe live mode requires STRIPE_LIVE_CONFIRMED=1', {
      stage: 'configuration',
      code: 'stripe_live_not_confirmed',
    });
  }
  return secret;
}

function authHeaders(secret: string): Record<string, string> {
  return { Authorization: `Bearer ${secret}`, 'Stripe-Version': STRIPE_API_VERSION };
}

/** The canonical public origin used for every Stripe redirect/return URL. */
export function stripeAppOrigin(env: StripeEnv): string {
  return requireOrigin(env);
}

function requireOrigin(env: StripeEnv): string {
  if (!env.APP_ORIGIN) throw new Error('APP_ORIGIN is not set');
  return canonicalAppOrigin(env.APP_ORIGIN);
}

function requireIdempotencyKey(value: string): string {
  if (typeof value !== 'string' || !/^[\x20-\x7e]{1,255}$/.test(value)) {
    throw new StripeError('Invalid Stripe idempotency key', {
      stage: 'configuration',
      code: 'stripe_idempotency_key_invalid',
    });
  }
  return value;
}

async function stripeFetch(fetcher: typeof fetch, input: string, init: RequestInit): Promise<Response> {
  try {
    return await fetcher(input, init);
  } catch {
    throw new StripeError('Stripe request failed during transport', { stage: 'transport' });
  }
}

/** Parse a Stripe response without retaining its raw body. */
async function readResponse<T>(res: Response): Promise<T> {
  let text: string;
  try {
    text = await res.text();
  } catch {
    throw new StripeError('Stripe response body could not be read', {
      stage: 'response',
      status: res.status,
      requestId: res.headers.get('request-id') ?? undefined,
      code: 'stripe_response_invalid',
    });
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new StripeError('Malformed Stripe response', {
      stage: 'response',
      status: res.status,
      requestId: res.headers.get('request-id') ?? undefined,
      code: 'stripe_response_invalid',
    });
  }
  if (!res.ok) {
    const stripeError =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as { error?: unknown }).error
        : undefined;
    const fields =
      stripeError && typeof stripeError === 'object' && !Array.isArray(stripeError)
        ? (stripeError as { message?: unknown; type?: unknown; code?: unknown })
        : {};
    const message =
      (typeof fields.message === 'string' && fields.message) ||
      res.statusText ||
      `Stripe request failed with status ${res.status}`;
    throw new StripeError(message, {
      stage: 'response',
      status: res.status,
      type: typeof fields.type === 'string' ? fields.type : undefined,
      code: typeof fields.code === 'string' ? fields.code : undefined,
      requestId: res.headers.get('request-id') ?? undefined,
    });
  }
  return body as T;
}

/** POST /v1/<path> with a form-encoded body. Throws a StripeError on non-2xx. */
export async function stripeRequest<T = Record<string, unknown>>(
  env: StripeEnv,
  path: string,
  params: Record<string, unknown>,
  options: StripeRequestOptions = {},
): Promise<T> {
  const secret = requireSecret(env);
  const headers: Record<string, string> = {
    ...authHeaders(secret),
    'content-type': 'application/x-www-form-urlencoded',
  };
  if (options.idempotencyKey !== undefined) {
    headers['Idempotency-Key'] = requireIdempotencyKey(options.idempotencyKey);
  }
  const res = await stripeFetch(options.fetcher ?? fetch, `https://api.stripe.com/v1/${path}`, {
    method: 'POST',
    headers,
    body: stripeForm(params).toString(),
    signal: options.signal ?? AbortSignal.timeout(STRIPE_REQUEST_TIMEOUT_MS),
  });
  return readResponse<T>(res);
}

export interface StripeCheckoutSession {
  id: string;
  url: string | null;
  mode: 'payment' | 'subscription' | null;
  livemode: boolean;
  status: 'open' | 'complete' | 'expired' | null;
  payment_status: 'paid' | 'unpaid' | 'no_payment_required' | null;
  payment_intent: string | null;
  amount_total: number | null;
  currency: string | null;
  metadata: Record<string, string>;
}

const invalidCheckoutResponse = (): StripeError =>
  new StripeError('Malformed Stripe Checkout response', {
    stage: 'response',
    code: 'stripe_response_invalid',
  });

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Strictly validate the bounded Checkout fields consumed by recovery code. */
export function requireCheckoutSession(value: unknown, mode: StripeMode): StripeCheckoutSession {
  if (!isPlainObject(value)) throw invalidCheckoutResponse();
  // No crossover: the object's livemode must equal the configured mode.
  if (typeof value.livemode === 'boolean' && value.livemode !== (mode === 'live')) {
    throw new StripeError('Stripe object livemode does not match the configured mode', {
      stage: 'response',
      code: 'livemode_mismatch',
    });
  }
  if (
    typeof value.livemode !== 'boolean'
    || typeof value.id !== 'string'
    || !new RegExp(`^cs_${mode}_[A-Za-z0-9_]{1,240}$`).test(value.id)
  ) {
    throw invalidCheckoutResponse();
  }
  if (!((typeof value.url === 'string' && value.url.length <= 2048) || value.url === null)) {
    throw invalidCheckoutResponse();
  }
  if (![null, 'payment', 'subscription'].includes(value.mode as string | null)) {
    throw invalidCheckoutResponse();
  }
  if (![null, 'open', 'complete', 'expired'].includes(value.status as string | null)) {
    throw invalidCheckoutResponse();
  }
  if (![null, 'paid', 'unpaid', 'no_payment_required'].includes(value.payment_status as string | null)) {
    throw invalidCheckoutResponse();
  }
  if (!((typeof value.payment_intent === 'string' && value.payment_intent.length <= 255) || value.payment_intent === null)) {
    throw invalidCheckoutResponse();
  }
  if (!(value.amount_total === null || (Number.isSafeInteger(value.amount_total) && (value.amount_total as number) >= 0))) {
    throw invalidCheckoutResponse();
  }
  if (!(value.currency === null || (typeof value.currency === 'string' && /^[a-z]{1,128}$/.test(value.currency)))) {
    throw invalidCheckoutResponse();
  }
  if (!isPlainObject(value.metadata)) throw invalidCheckoutResponse();
  const metadataEntries = Object.entries(value.metadata);
  if (
    metadataEntries.length > 50 ||
    metadataEntries.some(
      ([key, metadataValue]) =>
        key.length < 1 ||
        key.length > 128 ||
        typeof metadataValue !== 'string' ||
        metadataValue.length > 500,
    )
  ) {
    throw invalidCheckoutResponse();
  }
  return value as unknown as StripeCheckoutSession;
}

function requireCheckoutRedirect(value: unknown, mode: StripeMode): { id: string; url: string } {
  const session = requireCheckoutSession(value, mode);
  return { id: session.id, url: requireCheckoutStripeUrl(session.url) };
}

function requireCheckoutStripeUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw invalidCheckoutResponse();
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'checkout.stripe.com' || url.username || url.password || url.port) {
      throw invalidCheckoutResponse();
    }
  } catch (error) {
    if (error instanceof StripeError) throw error;
    throw invalidCheckoutResponse();
  }
  return value;
}

/** Strict identity/payment contract for registration recovery and manual attachment. */
export function requireRegistrationCheckoutSession(
  value: unknown,
  expected: {
    requestId: string;
    registrationId: number;
    amountCents: number;
    currency: string;
    sessionId?: string;
    /** The configured mode; defaults to test for legacy callers. */
    mode?: StripeMode;
  },
): StripeCheckoutSession {
  const session = requireCheckoutSession(value, expected.mode ?? 'test');
  const requestId = parseCheckoutRequestId(expected.requestId);
  const expectedMetadata = {
    kind: 'registration',
    registration_id: String(expected.registrationId),
    request_id: requestId,
  };
  const metadataKeys = Object.keys(session.metadata);
  if (
    !Number.isSafeInteger(expected.registrationId)
    || expected.registrationId <= 0
    || !Number.isSafeInteger(expected.amountCents)
    || expected.amountCents <= 0
    || !/^[a-z]{3}$/.test(expected.currency)
    || session.mode !== 'payment'
    || (expected.sessionId !== undefined && session.id !== expected.sessionId)
    || session.amount_total !== expected.amountCents
    || session.currency !== expected.currency
    || (session.payment_status === 'paid'
      && (session.payment_intent === null || !/^pi_[A-Za-z0-9_]{1,252}$/.test(session.payment_intent)))
    || metadataKeys.length !== 3
    || Object.entries(expectedMetadata).some(([key, expectedValue]) => session.metadata[key] !== expectedValue)
  ) {
    throw invalidCheckoutResponse();
  }
  if (session.url !== null) requireCheckoutStripeUrl(session.url);
  return session;
}

function requireGivingCheckoutRedirect(
  value: unknown,
  expected: {
    mode: 'payment' | 'subscription';
    amountCents: number;
    currency: string;
    metadata: Record<string, string>;
  },
  stripeModeValue: StripeMode,
): { id: string; url: string } {
  const session = requireCheckoutSession(value, stripeModeValue);
  const metadataKeys = Object.keys(session.metadata);
  const expectedMetadataKeys = Object.keys(expected.metadata);
  if (
    session.mode !== expected.mode
    || session.amount_total !== expected.amountCents
    || session.currency !== expected.currency
    || metadataKeys.length !== expectedMetadataKeys.length
    || expectedMetadataKeys.some((key) => session.metadata[key] !== expected.metadata[key])
  ) {
    throw invalidCheckoutResponse();
  }
  return { id: session.id, url: requireCheckoutStripeUrl(session.url) };
}

export async function retrieveCheckoutSession(
  env: StripeEnv,
  id: string,
  options: StripeRequestOptions = {},
): Promise<StripeCheckoutSession> {
  const secret = requireSecret(env);
  const mode = stripeMode(env)!;
  if (typeof id !== 'string' || !new RegExp(`^cs_${mode}_[A-Za-z0-9_]{1,240}$`).test(id)) {
    throw new StripeError('Invalid Checkout Session ID for the configured mode', {
      stage: 'configuration',
      code: 'stripe_session_id_invalid',
    });
  }
  const response = await stripeFetch(
    options.fetcher ?? fetch,
    `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(id)}`,
    {
      method: 'GET',
      headers: authHeaders(secret),
      signal: options.signal ?? AbortSignal.timeout(STRIPE_REQUEST_TIMEOUT_MS),
    },
  );
  return requireCheckoutSession(await readResponse<unknown>(response), mode);
}

/** Close an open payment page, so that nobody can pay on it any more. Stripe refuses it for a page that is closed or paid. */
export async function expireCheckoutSession(env: StripeEnv, id: string, options: StripeRequestOptions = {}): Promise<StripeCheckoutSession> {
  const raw = await stripeRequest<unknown>(env, `checkout/sessions/${encodeURIComponent(id)}/expire`, {}, options);
  return requireCheckoutSession(raw, stripeMode(env)!);
}

/** Guard amounts: Stripe unit_amount must be a positive integer number of cents. */
function assertAmount(amountCents: number): void {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new Error('amountCents must be a positive integer number of cents');
  }
}

function checkoutUrls(origin: string, locale: string, noStatement = false): { success_url: string; cancel_url: string } {
  return {
    // Stripe substitutes {CHECKOUT_SESSION_ID} into the redirect on success.
    success_url: `${origin}/${locale}/give/thanks?${noStatement ? 'statement=none&' : ''}session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/${locale}/give`,
  };
}

function givingMetadata(
  mode: StripeMode,
  campusId: number,
  base: Record<string, string | number>,
): Record<string, string | number> {
  const named = Object.entries(base).filter(([, value]) => value !== '');
  return { ...Object.fromEntries(named), campus_id: campusId, livemode: String(mode === 'live') };
}

function assertCampusId(campusId: number): void {
  if (!Number.isSafeInteger(campusId) || campusId <= 0) throw new Error('campusId must be a positive integer');
}

/**
 * One-time (payment-mode) Checkout Session. Stripe owns the payment page: no
 * `payment_method_types` is sent, so Checkout offers every method enabled in the
 * Dashboard (cards, wallets, and ACH `us_bank_account`). `receipt_email` makes
 * Stripe email the per-payment receipt. A saved `customerId` is reused directly;
 * otherwise the donor's email prefills checkout. For a signed-in donor without a
 * saved customer we set `customer_creation: 'always'` so Stripe mints a customer
 * we can persist — Stripe rejects that flag when `customer` is already set, so the
 * two branches are mutually exclusive.
 */
export async function createOneTimeCheckout(
  env: StripeEnv,
  args: {
    amountCents: number;
    currency: string;
    fundId: number;
    fundName: string;
    locale: string;
    personId: number | null;
    donorName: string;
    donorEmail: string;
    customerId?: string | null;
    campusId?: number;
    /** A gift without a person is on no annual statement: say so on the payment page and on the thank-you page. */
    noStatementNote?: string;
  },
  options: StripeCheckoutRequestOptions,
): Promise<{ id: string; url: string }> {
  assertAmount(args.amountCents);
  const origin = requireOrigin(env);
  requireSecret(env);
  const mode = stripeMode(env)!;
  const campusId = args.campusId ?? 1;
  assertCampusId(campusId);
  const baseMetadata = {
    kind: 'gift',
    fund_id: args.fundId,
    ...(args.personId === null ? {} : { person_id: args.personId }),
  };
  const metadata = givingMetadata(mode, campusId, { ...baseMetadata, donor_name: args.donorName, donor_email: args.donorEmail });
  const params: Record<string, unknown> = {
    mode: 'payment',
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: args.currency,
          unit_amount: args.amountCents,
          product_data: { name: `${args.fundName} (giving)` },
        },
      },
    ],
    ...checkoutUrls(origin, args.locale, args.noStatementNote !== undefined),
    ...(args.noStatementNote ? { custom_text: { submit: { message: args.noStatementNote } } } : {}),
    metadata,
    payment_intent_data: {
      receipt_email: args.donorEmail,
      metadata: givingMetadata(mode, campusId, baseMetadata),
    },
  };
  if (args.customerId) {
    params.customer = args.customerId;
  } else {
    params.customer_email = args.donorEmail;
    // Only mint-and-save a customer for a signed-in donor; anonymous one-off
    // gifts stay customer-less.
    if (args.personId != null) params.customer_creation = 'always';
  }
  const session = await stripeRequest<unknown>(env, 'checkout/sessions', params, {
    fetcher: options.fetcher,
    signal: options.signal,
    idempotencyKey: `church4christ:giving:${parseCheckoutRequestId(options.requestId)}`,
  });
  return requireGivingCheckoutRedirect(
    session,
    {
      mode: 'payment',
      amountCents: args.amountCents,
      currency: args.currency,
      metadata: Object.fromEntries(Object.entries(metadata).map(([key, value]) => [key, String(value)])),
    },
    mode,
  );
}

/**
 * Recurring (subscription-mode) Checkout Session. Subscription mode always
 * creates a customer, so `customer_creation` is never set here. A saved
 * `customerId` is reused; otherwise the email prefills checkout. Stripe sends the
 * per-invoice receipts (Dashboard: email customers about successful payments).
 */
export async function createRecurringCheckout(
  env: StripeEnv,
  args: {
    amountCents: number;
    currency: string;
    interval: 'week' | 'month' | 'year';
    fundId: number;
    fundName: string;
    locale: string;
    personId: number;
    email: string;
    customerId?: string | null;
    campusId?: number;
  },
  options: StripeCheckoutRequestOptions,
): Promise<{ id: string; url: string }> {
  assertAmount(args.amountCents);
  const origin = requireOrigin(env);
  requireSecret(env);
  const mode = stripeMode(env)!;
  const campusId = args.campusId ?? 1;
  assertCampusId(campusId);
  const metadata = givingMetadata(mode, campusId, {
    kind: 'gift',
    fund_id: args.fundId,
    person_id: args.personId,
  });
  const params: Record<string, unknown> = {
    mode: 'subscription',
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: args.currency,
          unit_amount: args.amountCents,
          recurring: { interval: args.interval },
          product_data: { name: `${args.fundName} (giving)` },
        },
      },
    ],
    ...checkoutUrls(origin, args.locale),
    subscription_data: { metadata },
    metadata,
  };
  if (args.customerId) {
    params.customer = args.customerId;
  } else {
    params.customer_email = args.email;
  }
  const session = await stripeRequest<unknown>(env, 'checkout/sessions', params, {
    fetcher: options.fetcher,
    signal: options.signal,
    idempotencyKey: `church4christ:giving:${parseCheckoutRequestId(options.requestId)}`,
  });
  return requireGivingCheckoutRedirect(
    session,
    {
      mode: 'subscription',
      amountCents: args.amountCents,
      currency: args.currency,
      metadata: {
        kind: 'gift',
        fund_id: String(args.fundId),
        person_id: String(args.personId),
        campus_id: String(campusId),
        livemode: String(mode === 'live'),
      },
    },
    mode,
  );
}

/**
 * One-time (payment-mode) Checkout Session for an event REGISTRATION. Distinct
 * from a gift: `metadata.kind = 'registration'` routes it to the registration
 * branch of the shared webhook. Registrations are always email-prefilled (no
 * saved customer reuse — giving owns that).
 * success → /register/done?ok=1&paid=1 (the paid marker drives the receipt copy);
 * cancel → back to the event page so the visitor can retry.
 */
export async function createRegistrationCheckout(
  env: StripeEnv,
  args: {
    amountCents: number;
    currency: string;
    eventTitle: string;
    eventId: number;
    locale: string;
    registrationId: number;
    email: string;
  },
  options: StripeCheckoutRequestOptions,
): Promise<{ id: string; url: string }> {
  assertAmount(args.amountCents);
  const origin = requireOrigin(env);
  const metadata: Record<string, string | number> = {
    kind: 'registration',
    registration_id: args.registrationId,
  };
  const requestId = parseCheckoutRequestId(options.requestId);
  metadata.request_id = requestId;
  const params: Record<string, unknown> = {
    mode: 'payment',
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: args.currency,
          unit_amount: args.amountCents,
          product_data: { name: args.eventTitle },
        },
      },
    ],
    success_url: `${origin}/${args.locale}/register/done?ok=1&paid=1`,
    cancel_url: registrationCheckoutCancelUrl(origin, args.locale as SupportedLocale, args.eventId, requestId),
    customer_email: args.email,
    metadata,
    payment_intent_data: { metadata },
  };
  const session = await stripeRequest<unknown>(env, 'checkout/sessions', params, {
    fetcher: options.fetcher,
    signal: options.signal,
    idempotencyKey: `church4christ:registration:${requestId}`,
  });
  return requireCheckoutRedirect(session, stripeMode(env)!);
}

/** Send the exact canonical parameter map retained by the private request pair. */
export async function createRegistrationCheckoutFromParams(
  env: StripeEnv,
  params: StripeCheckoutParams,
  options: StripeCheckoutRequestOptions,
): Promise<StripeCheckoutSession & { url: string }> {
  const requestId = parseCheckoutRequestId(options.requestId);
  const raw = await stripeRequest<unknown>(env, 'checkout/sessions', params as unknown as Record<string, unknown>, {
    fetcher: options.fetcher,
    signal: options.signal,
    idempotencyKey: `church4christ:registration:${requestId}`,
  });
  const expected = params.line_items[0].price_data;
  const session = requireRegistrationCheckoutSession(raw, {
    requestId,
    registrationId: Number(params.metadata.registration_id),
    // Stripe's amount_total is the sum of every line item's unit amount times its quantity.
    amountCents: checkoutParamsTotal(params),
    currency: expected.currency,
    mode: stripeMode(env) ?? undefined,
  });
  if (session.url === null) throw invalidCheckoutResponse();
  return session as StripeCheckoutSession & { url: string };
}

/** A Billing Portal session so a donor can manage their recurring gift. */
export async function createPortalSession(
  env: StripeEnv,
  customerId: string,
  returnUrl: string,
  options: StripeRequestOptions = {},
): Promise<{ url: string }> {
  const session = await stripeRequest<{ url: string }>(
    env,
    'billing_portal/sessions',
    { customer: customerId, return_url: returnUrl },
    options,
  );
  return { url: session.url };
}

/**
 * POST /v1/refunds: refund `amountCents` of a PaymentIntent. The idempotency key is required (a retry of the
 * same refund must never move money twice). Returns the bounded fields the caller records.
 */
export async function createRefund(
  env: StripeEnv,
  args: { paymentIntentId: string; amountCents: number; metadata?: Record<string, string> },
  options: StripeRequestOptions & { idempotencyKey: string },
): Promise<{ id: string; amount: number; status: string | null }> {
  const refund = await stripeRequest<{ id?: unknown; amount?: unknown; status?: unknown }>(
    env,
    'refunds',
    { payment_intent: args.paymentIntentId, amount: args.amountCents, reason: 'requested_by_customer', metadata: args.metadata },
    options,
  );
  if (typeof refund.id !== 'string' || !/^re_[A-Za-z0-9_]{1,252}$/.test(refund.id) || typeof refund.amount !== 'number') {
    throw new StripeError('Malformed Stripe refund response', { stage: 'response', code: 'stripe_response_invalid' });
  }
  return { id: refund.id, amount: refund.amount, status: typeof refund.status === 'string' ? refund.status : null };
}

/** GET /v1/<path> with an optional form-style query string. Throws a StripeError on non-2xx. */
export async function stripeGet<T = Record<string, unknown>>(
  env: StripeEnv,
  path: string,
  query: Record<string, unknown> = {},
  options: StripeRequestOptions = {},
): Promise<T> {
  const secret = requireSecret(env);
  const qs = stripeForm(query).toString();
  const res = await stripeFetch(options.fetcher ?? fetch, `https://api.stripe.com/v1/${path}${qs ? `?${qs}` : ''}`, {
    method: 'GET',
    headers: authHeaders(secret),
    signal: options.signal ?? AbortSignal.timeout(STRIPE_REQUEST_TIMEOUT_MS),
  });
  return readResponse<T>(res);
}

/** GET /v1/subscriptions/<id> — read a subscription's current state. */
export async function retrieveSubscription(
  env: StripeEnv,
  id: string,
  options: StripeRequestOptions = {},
): Promise<Record<string, unknown>> {
  return stripeGet(env, `subscriptions/${encodeURIComponent(id)}`, {}, options);
}

/** GET /v1/payment_intents/<id> - a dispute names only its payment, and the payment carries our metadata. */
export async function retrievePaymentIntent(
  env: StripeEnv,
  id: string,
  options: StripeRequestOptions = {},
): Promise<Record<string, unknown>> {
  return stripeGet(env, `payment_intents/${encodeURIComponent(id)}`, {}, options);
}

/** GET /v1/invoices/<id> with `payments` expanded (Basil exposes payments only on expand). */
export async function retrieveInvoiceWithPayments(
  env: StripeEnv,
  id: string,
  options: StripeRequestOptions = {},
): Promise<Record<string, unknown>> {
  return stripeGet(env, `invoices/${encodeURIComponent(id)}`, { expand: ['payments'] }, options);
}

/**
 * GET /v1/invoice_payments filtered to one PaymentIntent — the Basil-era way to
 * learn which invoice (hence subscription) a charge belongs to, since
 * `charge.invoice` no longer exists. Returns the matching invoice ids.
 */
export async function findInvoiceIdsByPaymentIntent(
  env: StripeEnv,
  paymentIntentId: string,
  options: StripeRequestOptions = {},
): Promise<string[]> {
  const body = await stripeGet<{ data?: unknown }>(
    env,
    'invoice_payments',
    { payment: { type: 'payment_intent', payment_intent: paymentIntentId }, limit: 10 },
    options,
  );
  const ids = new Set<string>();
  if (Array.isArray(body.data)) {
    for (const item of body.data) {
      if (!item || typeof item !== 'object') continue;
      const invoice = (item as Record<string, unknown>).invoice;
      const id = typeof invoice === 'string'
        ? invoice
        : invoice && typeof invoice === 'object' ? (invoice as Record<string, unknown>).id : null;
      if (typeof id === 'string' && id) ids.add(id);
    }
  }
  return [...ids];
}

/**
 * Verify a Stripe-Signature header (`t=...,v1=...`) with WebCrypto HMAC-SHA256.
 * Rejects when |now - t| > toleranceSeconds (default 300). Returns the parsed
 * event JSON or null when the signature is invalid.
 *
 * During webhook-secret rotation Stripe signs each event with every active
 * secret and sends one `v1=` entry per signature; like Stripe's own libraries,
 * this accepts when ANY v1 entry verifies — so ALL v1 values are kept (a
 * key-value map would collapse them to the last).
 */
export async function verifyStripeWebhook(
  payload: string,
  sigHeader: string,
  secret: string,
  toleranceSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<Record<string, unknown> | null> {
  let t: string | undefined;
  const v1s: string[] = [];
  for (const kv of sigHeader.split(',')) {
    const i = kv.indexOf('=');
    const k = kv.slice(0, i).trim();
    const v = kv.slice(i + 1);
    if (k === 't') t = v;
    else if (k === 'v1') v1s.push(v);
  }
  const candidates = v1s.filter((v) => /^[0-9a-f]{64}$/.test(v));
  if (!t || !/^\d+$/.test(t) || candidates.length === 0) return null;
  if (Math.abs(nowSeconds - Number(t)) > toleranceSeconds) return null;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const message = new TextEncoder().encode(`${t}.${payload}`);
  for (const v1 of candidates) {
    const sigBytes = new Uint8Array(v1.match(/../g)!.map((h) => parseInt(h, 16)));
    if (await crypto.subtle.verify('HMAC', key, sigBytes, message)) {
      try {
        return JSON.parse(payload) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
  }
  return null;
}
