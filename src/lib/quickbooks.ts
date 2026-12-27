// QuickBooks Online over HTTPS: sign-in, token storage format, and the few Accounting API calls this app makes.
// No database here; quickbooksSync.ts decides what to send and when. Endpoints are from Intuit's published
// discovery document; every caller passes its own fetch in tests.
export interface QuickbooksEnv {
  QUICKBOOKS_CLIENT_ID?: string;
  QUICKBOOKS_CLIENT_SECRET?: string;
  QUICKBOOKS_TOKEN_KEY?: string;
  QUICKBOOKS_ENVIRONMENT?: string;
  APP_ORIGIN?: string;
}
export type QuickbooksEnvironment = 'sandbox' | 'production';
export interface QuickbooksConfig {
  clientId: string; clientSecret: string; tokenKey: string; environment: QuickbooksEnvironment; redirectUri: string; fetcher: typeof fetch;
}

export const QUICKBOOKS_CALLBACK_PATH = '/admin/giving/expenses/quickbooks/callback';
const AUTHORIZE_URL = 'https://appcenter.intuit.com/connect/oauth2';
const TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const REVOKE_URL = 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke';
const SCOPE = 'com.intuit.quickbooks.accounting';
const API: Record<QuickbooksEnvironment, string> = {
  sandbox: 'https://sandbox-quickbooks.api.intuit.com',
  production: 'https://quickbooks.api.intuit.com',
};
const MINOR_VERSION = '75';
const TIMEOUT_MS = 15_000;
const KEY_RE = /^[A-Za-z0-9+/]{43}=$/;

/** The integration is optional: null until all three secrets and the site address are set. */
export function quickbooksConfig(env: QuickbooksEnv, fetcher: typeof fetch = (...args) => fetch(...args)): QuickbooksConfig | null {
  const { QUICKBOOKS_CLIENT_ID: clientId, QUICKBOOKS_CLIENT_SECRET: clientSecret, QUICKBOOKS_TOKEN_KEY: tokenKey, APP_ORIGIN: origin } = env;
  const environment = env.QUICKBOOKS_ENVIRONMENT || 'sandbox';
  if (!clientId || !clientSecret || !tokenKey || !KEY_RE.test(tokenKey) || !origin) return null;
  if (environment !== 'sandbox' && environment !== 'production') return null;
  return { clientId, clientSecret, tokenKey, environment, redirectUri: `${origin.replace(/\/+$/, '')}${QUICKBOOKS_CALLBACK_PATH}`, fetcher };
}

/**
 * auth: the church has to sign in again. rejected: QuickBooks refused this content, so repeating it is pointless.
 * retry: no usable answer; the same request may be repeated, with the same request id.
 */
export class QuickbooksError extends Error {
  constructor(readonly kind: 'auth' | 'rejected' | 'retry', message: string) {
    super(message);
    this.name = 'QuickbooksError';
  }
}

// ── tokens ───────────────────────────────────────────────────────────────────

export interface QuickbooksTokens { accessToken: string; refreshToken: string }

const toBase64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
const fromBase64 = (value: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
const utf8 = (value: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(value) as Uint8Array<ArrayBuffer>;

/** `owner` ties the ciphertext to one campus and company, so a copied row cannot be read as another one's. */
export async function encryptTokens(tokenKey: string, owner: string, tokens: QuickbooksTokens): Promise<string> {
  const key = await crypto.subtle.importKey('raw', fromBase64(tokenKey), 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8(`church4christ.quickbooks:${owner}`) }, key, utf8(JSON.stringify(tokens)));
  return `v1.${toBase64(iv)}.${toBase64(new Uint8Array(data))}`;
}

/** Throws an auth error when the stored value cannot be read, for example after the key was changed. */
export async function decryptTokens(tokenKey: string, owner: string, stored: string): Promise<QuickbooksTokens> {
  try {
    const [version, iv, data] = stored.split('.');
    if (version !== 'v1') throw new Error('version');
    const key = await crypto.subtle.importKey('raw', fromBase64(tokenKey), 'AES-GCM', false, ['decrypt']);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(iv), additionalData: utf8(`church4christ.quickbooks:${owner}`) }, key, fromBase64(data));
    return JSON.parse(new TextDecoder().decode(plain)) as QuickbooksTokens;
  } catch {
    throw new QuickbooksError('auth', 'stored tokens are unreadable');
  }
}

export function authorizeUrl(config: QuickbooksConfig, state: string): string {
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({ client_id: config.clientId, response_type: 'code', scope: SCOPE, redirect_uri: config.redirectUri, state }).toString();
  return url.toString();
}

async function request(config: QuickbooksConfig, url: string, init: RequestInit): Promise<Response> {
  try {
    return await config.fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new QuickbooksError('retry', 'QuickBooks could not be reached');
  }
}

const basic = (config: QuickbooksConfig) => `Basic ${btoa(`${config.clientId}:${config.clientSecret}`)}`;

async function tokenRequest(config: QuickbooksConfig, form: Record<string, string>): Promise<QuickbooksTokens & { expiresIn: number }> {
  const response = await request(config, TOKEN_URL, {
    method: 'POST',
    headers: { authorization: basic(config), accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
  if (response.status === 429 || response.status >= 500) throw new QuickbooksError('retry', `sign-in service answered ${response.status}`);
  const body = (await response.json().catch(() => null)) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown; error?: unknown } | null;
  if (!response.ok) {
    // invalid_client is a wrong secret on our side, not an ended authorization; both need a person.
    throw new QuickbooksError('auth', typeof body?.error === 'string' ? body.error.slice(0, 60) : `sign-in service answered ${response.status}`);
  }
  if (typeof body?.access_token !== 'string' || typeof body.refresh_token !== 'string') throw new QuickbooksError('retry', 'sign-in service sent no token');
  return { accessToken: body.access_token, refreshToken: body.refresh_token, expiresIn: Number(body.expires_in) > 0 ? Number(body.expires_in) : 3600 };
}

export const exchangeCode = (config: QuickbooksConfig, code: string) =>
  tokenRequest(config, { grant_type: 'authorization_code', code, redirect_uri: config.redirectUri });
export const refreshTokens = (config: QuickbooksConfig, refreshToken: string) =>
  tokenRequest(config, { grant_type: 'refresh_token', refresh_token: refreshToken });

/** Ask Intuit to end the authorization. False when it did not confirm; the caller forgets the tokens either way. */
export async function revokeToken(config: QuickbooksConfig, refreshToken: string): Promise<boolean> {
  try {
    const response = await request(config, REVOKE_URL, {
      method: 'POST',
      headers: { authorization: basic(config), accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ token: refreshToken }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

// ── accounting API ───────────────────────────────────────────────────────────

export interface QuickbooksSession { config: QuickbooksConfig; realmId: string; accessToken: string }

async function api<T>(session: QuickbooksSession, path: string, query: Record<string, string>, body?: unknown): Promise<T> {
  const { config } = session;
  const url = new URL(`${API[config.environment]}/v3/company/${encodeURIComponent(session.realmId)}/${path}`);
  url.search = new URLSearchParams({ ...query, minorversion: MINOR_VERSION }).toString();
  const response = await request(config, url.toString(), {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${session.accessToken}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status === 401) throw new QuickbooksError('auth', 'QuickBooks refused the access token');
  if (response.status === 429 || response.status >= 500) throw new QuickbooksError('retry', `QuickBooks answered ${response.status}`);
  const data = (await response.json().catch(() => null)) as (T & { Fault?: { Error?: { Message?: string; code?: string }[] } }) | null;
  if (!response.ok || data?.Fault) {
    const first = data?.Fault?.Error?.[0];
    throw new QuickbooksError('rejected', first?.Message ? `${first.Message.slice(0, 200)}${first.code ? ` (${first.code})` : ''}` : `QuickBooks answered ${response.status}`);
  }
  if (!data) throw new QuickbooksError('retry', 'QuickBooks sent an unreadable answer');
  return data;
}

/** A value inside a QuickBooks query string. */
export const queryText = (value: string): string => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

async function query<T>(session: QuickbooksSession, sql: string, entity: string): Promise<T[]> {
  const data = await api<{ QueryResponse?: Record<string, unknown> }>(session, 'query', { query: sql });
  const rows = data.QueryResponse?.[entity];
  return Array.isArray(rows) ? (rows as T[]) : [];
}

export interface QuickbooksRef { id: string; name: string }
type RawAccount = { Id: string; Name: string; FullyQualifiedName?: string; AccountType?: string; AcctNum?: string };
export interface QuickbooksAccounts { expense: QuickbooksRef[]; bank: QuickbooksRef[]; card: QuickbooksRef[]; classes: QuickbooksRef[] }

const EXPENSE_TYPES = new Set(['Expense', 'Other Expense', 'Cost of Goods Sold']);

/** The accounts and classes a church can map its budget to. */
export async function fetchAccounts(session: QuickbooksSession): Promise<QuickbooksAccounts> {
  const [accounts, classes] = await Promise.all([
    query<RawAccount>(session, 'select * from Account where Active = true maxresults 1000', 'Account'),
    // Companies without class tracking answer with an error; they simply have no classes.
    query<{ Id: string; Name: string; FullyQualifiedName?: string }>(session, 'select * from Class where Active = true maxresults 1000', 'Class').catch((error: unknown) => {
      if (error instanceof QuickbooksError && error.kind === 'rejected') return [];
      throw error;
    }),
  ]);
  const label = (a: RawAccount): QuickbooksRef => ({ id: a.Id, name: `${a.AcctNum ? `${a.AcctNum} ` : ''}${a.FullyQualifiedName ?? a.Name}` });
  const pick = (test: (type: string) => boolean) => accounts.filter((a) => test(a.AccountType ?? '')).map(label).sort((a, b) => a.name.localeCompare(b.name));
  return {
    expense: pick((type) => EXPENSE_TYPES.has(type)),
    bank: pick((type) => type === 'Bank'),
    card: pick((type) => type === 'Credit Card'),
    classes: classes.map((c) => ({ id: c.Id, name: c.FullyQualifiedName ?? c.Name })).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export async function fetchCompany(session: QuickbooksSession): Promise<{ name: string; currency: string }> {
  const [company, preferences] = await Promise.all([
    query<{ CompanyName?: string }>(session, 'select * from CompanyInfo', 'CompanyInfo'),
    query<{ CurrencyPrefs?: { HomeCurrency?: { value?: string } } }>(session, 'select * from Preferences', 'Preferences'),
  ]);
  return { name: company[0]?.CompanyName ?? '', currency: (preferences[0]?.CurrencyPrefs?.HomeCurrency?.value ?? '').toLowerCase() };
}

export async function findVendor(session: QuickbooksSession, displayName: string): Promise<string | null> {
  const rows = await query<{ Id: string }>(session, `select Id from Vendor where DisplayName = ${queryText(displayName)}`, 'Vendor');
  return rows[0]?.Id ?? null;
}

/** `requestKey` makes the call idempotent: QuickBooks answers a repeated key with the entry it created the first time. */
export async function createPurchase(session: QuickbooksSession, requestKey: string, purchase: object): Promise<string> {
  const data = await api<{ Purchase?: { Id?: string } }>(session, 'purchase', { requestid: requestKey }, purchase);
  if (!data.Purchase?.Id) throw new QuickbooksError('retry', 'QuickBooks sent no entry number');
  return data.Purchase.Id;
}
