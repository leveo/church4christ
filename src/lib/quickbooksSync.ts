// The optional QuickBooks Online connection: who is connected, which account each budget code is booked to, and the
// queue of paid expenses on their way there. One paid request becomes one Purchase ("Expense" or "Check").
import type { AppDb } from './appDb';
import { scopeDatabase } from './campusScope';
import { toUtcSql } from './dates';
import { openDb, type DbEnv } from './dbProvider';
import { getEffectiveCampusModules } from './campusDb';
import { getEnabledModules } from './modules';
import { REQUESTER, listItems, getRequest, type ExpenseItem, type ExpenseRequest } from './expenseDb';
import { requestNumber } from './expenseModel';
import {
  authorizeUrl, createPurchase, decryptTokens, encryptTokens, exchangeCode, fetchCompany, findVendor, quickbooksConfig, QuickbooksError,
  refreshTokens, revokeToken, type QuickbooksConfig, type QuickbooksEnv, type QuickbooksEnvironment, type QuickbooksSession,
} from './quickbooks';

export interface QuickbooksConnection {
  id: number; campus_id: number; environment: QuickbooksEnvironment; realm_id: string; company_name: string; state: 'active' | 'reconnect';
  tokens: string; access_expires_at: string; refresh_lease_until: string | null;
  bank_account_id: string; bank_account_name: string; card_account_id: string; card_account_name: string; auto_send: number;
}
export interface AccountMapping { line_code: string; account_id: string; account_name: string; class_id: string; class_name: string }
export interface QuickbooksEntry { id: number; campus_id: number; request_id: number; realm_id: string; request_key: string; status: 'queued' | 'sending' | 'sent' | 'failed'; attempts: number; quickbooks_id: string; last_error: string; sent_at: string | null }

const later = (now: Date, seconds: number) => toUtcSql(new Date(now.getTime() + seconds * 1000));

// ── connection ───────────────────────────────────────────────────────────────

export const getConnection = (db: AppDb): Promise<QuickbooksConnection | null> =>
  db.prepare('SELECT * FROM expense_quickbooks ORDER BY id LIMIT 1').first<QuickbooksConnection>();

const owner = (c: Pick<QuickbooksConnection, 'campus_id' | 'environment' | 'realm_id'>) => `${c.campus_id}:${c.environment}:${c.realm_id}`;

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Start a sign-in: returns the Intuit address to send the person to. */
export async function startConnect(db: AppDb, config: QuickbooksConfig, personId: number, now = new Date()): Promise<string> {
  const state = crypto.randomUUID() + crypto.randomUUID();
  await db.batch([
    db.prepare('DELETE FROM expense_quickbooks_states WHERE expires_at < ?1 OR person_id = ?2').bind(toUtcSql(now), personId),
    db.prepare('INSERT INTO expense_quickbooks_states (state_hash, person_id, expires_at) VALUES (?1, ?2, ?3)').bind(await sha256(state), personId, later(now, 600)),
  ]);
  return authorizeUrl(config, state);
}

export type ConnectError = 'state' | 'currency' | 'failed';

/** Finish a sign-in. The state is single-use and only good for the person and campus that started it. */
export async function finishConnect(
  db: AppDb,
  config: QuickbooksConfig,
  input: { personId: number; campusId: number; state: string; code: string; realmId: string; currency: string },
  now = new Date(),
): Promise<{ ok: true } | { ok: false; error: ConnectError }> {
  const used = await db.prepare('DELETE FROM expense_quickbooks_states WHERE state_hash = ?1 AND person_id = ?2 AND expires_at >= ?3')
    .bind(await sha256(input.state), input.personId, toUtcSql(now)).run();
  if ((used.meta.changes ?? 0) !== 1 || !input.code || !/^\d{1,30}$/.test(input.realmId)) return { ok: false, error: 'state' };
  try {
    const tokens = await exchangeCode(config, input.code);
    const company = await fetchCompany({ config, realmId: input.realmId, accessToken: tokens.accessToken });
    if (company.currency && company.currency !== input.currency) {
      await revokeToken(config, tokens.refreshToken);
      return { ok: false, error: 'currency' };
    }
    const row = { campus_id: input.campusId, environment: config.environment, realm_id: input.realmId };
    const secret = await encryptTokens(config.tokenKey, owner(row), tokens);
    const before = await getConnection(db);
    const sameCompany = before?.realm_id === input.realmId && before.environment === config.environment;
    await db.batch([
      // Account numbers belong to one company, so another company starts without any mapping.
      ...(before && !sameCompany ? [db.prepare('DELETE FROM expense_quickbooks_accounts'), db.prepare('DELETE FROM expense_quickbooks')] : []),
      db.prepare(`INSERT INTO expense_quickbooks (campus_id, environment, realm_id, company_name, tokens, access_expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                  ON CONFLICT (campus_id) DO UPDATE SET company_name = excluded.company_name, tokens = excluded.tokens,
                    access_expires_at = excluded.access_expires_at, state = 'active', refresh_lease_until = NULL, updated_at = datetime('now')`)
        .bind(row.campus_id, row.environment, row.realm_id, company.name.slice(0, 200), secret, later(now, tokens.expiresIn)),
    ]);
    return { ok: true };
  } catch (error) {
    if (!(error instanceof QuickbooksError)) throw error;
    console.error('quickbooks connect failed', error.kind, error.message);
    return { ok: false, error: 'failed' };
  }
}

/** Forget the tokens and the mapping. What was already sent stays recorded. Returns whether Intuit confirmed the end. */
export async function disconnect(db: AppDb, config: QuickbooksConfig | null, connection: QuickbooksConnection): Promise<boolean> {
  let revoked = false;
  if (config) {
    try {
      revoked = await revokeToken(config, (await decryptTokens(config.tokenKey, owner(connection), connection.tokens)).refreshToken);
    } catch { /* unreadable tokens cannot be revoked from here */ }
  }
  await db.batch([
    db.prepare(`DELETE FROM expense_quickbooks_entries WHERE status IN ('queued','failed') AND attempts = 0`),
    db.prepare('DELETE FROM expense_quickbooks_accounts'),
    db.prepare('DELETE FROM expense_quickbooks WHERE id = ?1').bind(connection.id),
  ]);
  return revoked;
}

const setState = (db: AppDb, id: number, state: QuickbooksConnection['state']) =>
  db.prepare(`UPDATE expense_quickbooks SET state = ?1, refresh_lease_until = NULL, updated_at = datetime('now') WHERE id = ?2`).bind(state, id).run();

/**
 * A session with a usable access token. Intuit replaces the refresh token when it is used, so only one request at a
 * time may refresh; the others wait briefly and read the new token.
 */
export async function openSession(db: AppDb, config: QuickbooksConfig, opts: { now?: () => Date; wait?: (ms: number) => Promise<void> } = {}): Promise<{ connection: QuickbooksConnection; session: QuickbooksSession }> {
  const now = opts.now ?? (() => new Date());
  const wait = opts.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const connection = await getConnection(db);
    if (!connection || connection.state !== 'active' || connection.environment !== config.environment) throw new QuickbooksError('auth', 'not connected');
    const ready = (accessToken: string) => ({ connection, session: { config, realmId: connection.realm_id, accessToken } });
    const readTokens = async () => {
      try { return await decryptTokens(config.tokenKey, owner(connection), connection.tokens); }
      catch (error) { await setState(db, connection.id, 'reconnect'); throw error; }
    };
    if (connection.access_expires_at > later(now(), 120)) return ready((await readTokens()).accessToken);
    const leased = await db.prepare(`UPDATE expense_quickbooks SET refresh_lease_until = ?1 WHERE id = ?2 AND tokens = ?3 AND (refresh_lease_until IS NULL OR refresh_lease_until < ?4)`)
      .bind(later(now(), 30), connection.id, connection.tokens, toUtcSql(now())).run();
    if ((leased.meta.changes ?? 0) !== 1) { await wait(500); continue; }
    try {
      const fresh = await refreshTokens(config, (await readTokens()).refreshToken);
      await db.prepare(`UPDATE expense_quickbooks SET tokens = ?1, access_expires_at = ?2, refresh_lease_until = NULL, updated_at = datetime('now') WHERE id = ?3`)
        .bind(await encryptTokens(config.tokenKey, owner(connection), fresh), later(now(), fresh.expiresIn), connection.id).run();
      return ready(fresh.accessToken);
    } catch (error) {
      if (error instanceof QuickbooksError && error.kind === 'auth') await setState(db, connection.id, 'reconnect');
      else await db.prepare('UPDATE expense_quickbooks SET refresh_lease_until = NULL WHERE id = ?1').bind(connection.id).run();
      throw error;
    }
  }
  throw new QuickbooksError('retry', 'another request is renewing the sign-in');
}

// ── mapping ──────────────────────────────────────────────────────────────────

export async function listMappings(db: AppDb): Promise<AccountMapping[]> {
  const { results } = await db.prepare('SELECT line_code, account_id, account_name, class_id, class_name FROM expense_quickbooks_accounts ORDER BY line_code').all<AccountMapping>();
  return results;
}

export interface QuickbooksChoices { bank: { id: string; name: string } | null; card: { id: string; name: string } | null; autoSend: boolean; mappings: AccountMapping[]; codes: string[] }

/** Save the whole form. `codes` are the budget codes it showed; a code without an account loses its mapping. */
export async function saveChoices(db: AppDb, connection: QuickbooksConnection, input: QuickbooksChoices): Promise<void> {
  const chosen = new Map(input.mappings.map((m) => [m.line_code, m]));
  await db.batch([
    db.prepare(`UPDATE expense_quickbooks SET bank_account_id = ?1, bank_account_name = ?2, card_account_id = ?3, card_account_name = ?4, auto_send = ?5, updated_at = datetime('now') WHERE id = ?6`)
      .bind(input.bank?.id ?? '', input.bank?.name ?? '', input.card?.id ?? '', input.card?.name ?? '', input.autoSend ? 1 : 0, connection.id),
    ...input.codes.filter((code) => !chosen.has(code)).map((code) => db.prepare('DELETE FROM expense_quickbooks_accounts WHERE line_code = ?1').bind(code)),
    ...input.mappings.map((m) =>
      db.prepare(`INSERT INTO expense_quickbooks_accounts (line_code, account_id, account_name, class_id, class_name) VALUES (?1, ?2, ?3, ?4, ?5)
                  ON CONFLICT (campus_id, line_code) DO UPDATE SET account_id = excluded.account_id, account_name = excluded.account_name,
                    class_id = excluded.class_id, class_name = excluded.class_name`)
        .bind(m.line_code, m.account_id, m.account_name, m.class_id, m.class_name)),
  ]);
}

// ── sending ──────────────────────────────────────────────────────────────────

const PAYMENT_TYPE = { check: 'Check', transfer: 'Cash', cash: 'Cash', card: 'CreditCard' } as const;
/** A QuickBooks document number holds 21 characters. */
const DOC_NUMBER_MAX = 21;

export type PurchaseResult = { ok: true; purchase: Record<string, unknown> } | { ok: false; error: 'expenses.qbo.err.unmapped' | 'expenses.qbo.err.noBank' };

/** The Purchase for one paid request. The codes are booked line by line, so the entry matches the budget report. */
export function buildPurchase(
  request: ExpenseRequest,
  items: readonly ExpenseItem[],
  connection: Pick<QuickbooksConnection, 'bank_account_id' | 'card_account_id'>,
  mappings: readonly AccountMapping[],
): PurchaseResult {
  const account = request.payment_method === 'card' ? connection.card_account_id : connection.bank_account_id;
  if (!account) return { ok: false, error: 'expenses.qbo.err.noBank' };
  const byCode = new Map(mappings.map((m) => [m.line_code, m]));
  if (items.length === 0 || items.some((i) => !byCode.has(i.line_code))) return { ok: false, error: 'expenses.qbo.err.unmapped' };
  const number = requestNumber(request);
  return {
    ok: true,
    purchase: {
      PaymentType: PAYMENT_TYPE[request.payment_method],
      AccountRef: { value: account },
      TxnDate: request.paid_on,
      DocNumber: (request.payment_method === 'check' && request.payment_reference ? request.payment_reference : number).slice(0, DOC_NUMBER_MAX),
      PrivateNote: `${number} · ${request.payee_name} · ${request.purpose}`.slice(0, 1000),
      Line: items.map((item) => {
        const mapping = byCode.get(item.line_code)!;
        return {
          Amount: item.amount_cents / 100,
          Description: `${item.spent_on} ${item.description}`,
          DetailType: 'AccountBasedExpenseLineDetail',
          AccountBasedExpenseLineDetail: { AccountRef: { value: mapping.account_id }, ...(mapping.class_id ? { ClassRef: { value: mapping.class_id } } : {}) },
        };
      }),
    },
  };
}

export const getEntry = (db: AppDb, requestId: number): Promise<QuickbooksEntry | null> =>
  db.prepare('SELECT * FROM expense_quickbooks_entries WHERE request_id = ?1').bind(requestId).first<QuickbooksEntry>();

/** Paid requests that are not in QuickBooks yet, with the reason of the last failure. */
export async function listUnsent(db: AppDb, limit = 200): Promise<(ExpenseRequest & { entry_status: string | null; last_error: string | null })[]> {
  const { results } = await db
    .prepare(`SELECT r.*, ${REQUESTER}, e.status AS entry_status, e.last_error
              FROM expense_requests r LEFT JOIN people p ON p.id = r.person_id LEFT JOIN expense_quickbooks_entries e ON e.request_id = r.id
              WHERE r.status = 'paid' AND (e.id IS NULL OR e.status <> 'sent') ORDER BY r.paid_on, r.id LIMIT ${limit}`)
    .all<ExpenseRequest & { entry_status: string | null; last_error: string | null }>();
  return results;
}

/** Put a paid request in the queue, or a failed one back into it. Something already sent is never queued again. */
export async function queueEntry(db: AppDb, connection: QuickbooksConnection, requestId: number): Promise<void> {
  await db
    .prepare(`INSERT INTO expense_quickbooks_entries (campus_id, request_id, realm_id, request_key)
              SELECT g.campus_id, g.id, CAST(?1 AS TEXT), CAST(?2 AS TEXT) FROM expense_requests g WHERE g.id = ?3 AND g.status = 'paid'
              ON CONFLICT (request_id) DO UPDATE SET status = 'queued', next_attempt_at = NULL, last_error = '',
                request_key = CASE WHEN expense_quickbooks_entries.realm_id = excluded.realm_id THEN expense_quickbooks_entries.request_key ELSE excluded.request_key END,
                realm_id = excluded.realm_id
              WHERE expense_quickbooks_entries.status = 'failed'`)
    .bind(connection.realm_id, crypto.randomUUID(), requestId)
    .run();
}

const MAX_ATTEMPTS = 8;
const LEASE_SECONDS = 180;
const backoffSeconds = (attempts: number) => Math.min(300 * 2 ** (attempts - 1), 6 * 3600);

export type SendOutcome = 'sent' | 'failed' | 'retry' | 'reconnect' | 'skipped';

/** Send one queued request. The lease keeps a click and the scheduled run from sending it at the same time. */
export async function sendEntry(db: AppDb, config: QuickbooksConfig, requestId: number, now = new Date()): Promise<SendOutcome> {
  const claimed = await db
    .prepare(`UPDATE expense_quickbooks_entries SET status = 'sending', attempts = attempts + 1, lease_until = ?1
              WHERE request_id = ?2 AND (status = 'queued' OR (status = 'sending' AND lease_until < ?3))
              RETURNING *`)
    .bind(later(now, LEASE_SECONDS), requestId, toUtcSql(now))
    .first<QuickbooksEntry>();
  if (!claimed) return 'skipped';
  const finish = (sql: string, ...values: unknown[]) => db.prepare(`UPDATE expense_quickbooks_entries SET ${sql}, lease_until = NULL WHERE id = ?`).bind(...values, claimed.id).run();
  // QuickBooks refused the content, so nothing is booked and the corrected entry gets a new key.
  const giveUp = async (reason: string): Promise<SendOutcome> => {
    await finish(`status = 'failed', attempts = 0, next_attempt_at = NULL, last_error = ?, request_key = ?`, reason, crypto.randomUUID());
    return 'failed';
  };
  // An earlier attempt may have been booked although its answer was lost, so the key has to stay.
  const stop = async (reason: string): Promise<SendOutcome> => {
    if (claimed.attempts === 1) return giveUp(reason);
    await finish(`status = 'failed', next_attempt_at = NULL, last_error = ?`, reason);
    return 'failed';
  };
  const retryLater = async (reason: string): Promise<SendOutcome> => {
    if (claimed.attempts >= MAX_ATTEMPTS) return stop(reason);
    await finish(`status = 'queued', next_attempt_at = ?, last_error = ?`, later(now, backoffSeconds(claimed.attempts)), reason);
    return 'retry';
  };
  // Only an answer to the purchase itself proves that nothing is booked under this key.
  let posting = false;
  try {
    // Waits for an undo or a rebooking that is being written, so that what is read next is final.
    await db.prepare('UPDATE expense_requests SET status = status WHERE id = ?1').bind(requestId).run();
    const request = await getRequest(db, requestId);
    if (!request || request.status !== 'paid') return await stop('expenses.err.changed');
    const [{ connection, session }, items, mappings] = await Promise.all([openSession(db, config), listItems(db, requestId), listMappings(db)]);
    if (connection.realm_id !== claimed.realm_id) return await stop('expenses.qbo.err.company');
    const draft = buildPurchase(request, items, connection, mappings);
    if (!draft.ok) return await stop(draft.error);
    const vendorId = await findVendor(session, request.payee_name);
    const purchase = vendorId ? { ...draft.purchase, EntityRef: { value: vendorId, type: 'Vendor' } } : draft.purchase;
    posting = true;
    const id = await createPurchase(session, claimed.request_key, purchase);
    await finish(`status = 'sent', quickbooks_id = ?, sent_at = ?, last_error = ''`, id, toUtcSql(now));
    return 'sent';
  } catch (error) {
    if (!(error instanceof QuickbooksError)) {
      await retryLater('error');
      throw error;
    }
    if (error.kind === 'rejected') return posting ? giveUp(error.message) : stop(error.message);
    if (error.kind === 'auth') {
      if (error.message !== 'not connected') {
        const connection = await getConnection(db);
        if (connection) await setState(db, connection.id, 'reconnect');
      }
      await finish(`status = 'queued', attempts = ?, last_error = ?`, claimed.attempts - 1, 'expenses.qbo.reconnect');
      return 'reconnect';
    }
    return retryLater(error.message);
  }
}

/** The scheduled run: a few due entries, each on its own campus. Does nothing without the secrets or a connection. */
export async function drainQuickbooks(rawDb: AppDb, config: QuickbooksConfig, now = new Date(), limit = 10): Promise<number> {
  const enabled = await getEnabledModules(rawDb, 'supabase');
  if (!enabled.has('giving')) return 0;
  const { results } = await rawDb
    .prepare(`SELECT e.request_id, e.campus_id FROM expense_quickbooks_entries e
              JOIN expense_quickbooks c ON c.campus_id = e.campus_id AND c.state = 'active' AND c.environment = ?1
              WHERE (e.status = 'queued' AND (e.next_attempt_at IS NULL OR e.next_attempt_at <= ?2)) OR (e.status = 'sending' AND e.lease_until < ?2)
              ORDER BY e.id LIMIT ${limit}`)
    .bind(config.environment, toUtcSql(now))
    .all<{ request_id: number; campus_id: number }>();
  let sent = 0;
  for (const row of results) {
    if (!(await getEffectiveCampusModules(rawDb, row.campus_id, enabled)).has('giving')) continue;
    try {
      if ((await sendEntry(scopeDatabase(rawDb, row.campus_id), config, row.request_id, now)) === 'sent') sent += 1;
    } catch (error) {
      console.error('quickbooks entry failed', row.request_id, error instanceof Error ? error.name : 'unknown');
    }
  }
  return sent;
}

export async function runQuickbooksDrain(env: QuickbooksEnv & DbEnv): Promise<number | null> {
  const config = quickbooksConfig(env);
  if (!config) return null;
  const { db, backend, end } = openDb(env);
  try {
    return backend === 'supabase' ? await drainQuickbooks(db, config) : null;
  } finally {
    await end();
  }
}

/** After a payment is recorded: queue it when the connection sends by itself. The scheduled run does the sending. */
export async function queueIfAutomatic(db: AppDb, config: QuickbooksConfig | null, requestId: number): Promise<void> {
  const connection = config ? await getConnection(db) : null;
  if (connection?.auto_send === 1) await queueEntry(db, connection, requestId);
}
