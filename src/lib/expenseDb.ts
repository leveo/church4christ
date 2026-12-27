// Expense requests: what members submit, who signs them, and what finance pays. PostgreSQL only, like all of Giving.
//
// Every change goes through change(): it swaps the request's `revision` and writes the dependent rows in the same
// transaction, only if nobody changed the request since it was read. Two people who answer at the same moment
// therefore cannot both act on the same state; the second one is retried on the new state or refused.
import type { AppDb, AppStatement } from './appDb';
import { toUtcSql } from './dates';
import { isUniqueViolation } from './dbErrors';
import { approvalRules, listApprovers } from './expenseBudget';
import {
  isAwaitingApproval, isEditable, planApprovals, requestNumber,
  type ApprovalPart, type ApprovalPlan, type ExpenseInput, type ExpenseItemInput, type ExpenseKind, type ExpenseStatus, type PaymentMethod,
} from './expenseModel';

export interface ExpenseRequest {
  id: number; campus_id: number; number_year: number | null; number_seq: number | null; kind: ExpenseKind; person_id: number;
  purpose: string; payee_name: string; payee_address: string; payment_method: PaymentMethod; card_last4: string;
  budget_year: number; currency: string; total_cents: number; status: ExpenseStatus; signed_name: string;
  submitted_at: string | null; approved_at: string | null; paid_on: string | null; payment_reference: string;
  revision: string; created_at: string; updated_at: string;
  requester_name: string; requester_email: string | null; requester_lang: string | null;
}
export interface ExpenseItem { id: number; position: number; spent_on: string; description: string; amount_cents: number; line_code: string; line_name: string | null; area_code: string | null; area_name: string | null }
export interface ExpenseFile { id: number; request_id: number; internal: number; file_name: string; r2_key: string; content_type: string; size_bytes: number; created_at: string }
export interface ExpenseApproval { id: number; line_code: string; level: number; person_id: number; person_name: string; assigned: number; status: string; signed_name: string; created_at: string; decided_at: string | null }
export interface ExpenseEvent { id: number; action: string; internal: number; body: string; actor_person_id: number | null; actor_name: string | null; created_at: string }
export interface ExpenseDetail { request: ExpenseRequest; items: ExpenseItem[]; files: ExpenseFile[]; approvals: ExpenseApproval[]; events: ExpenseEvent[] }

export type ExpenseError = 'not_found' | 'wrong_state' | 'conflict' | 'not_yours' | 'no_items' | 'no_receipt' | 'barred' | 'too_many' | 'in_quickbooks';
export type ExpenseResult<T = object> = ({ ok: true } & T) | { ok: false; error: ExpenseError };
const fail = (error: ExpenseError): { ok: false; error: ExpenseError } => ({ ok: false, error });

/**
 * The requester's columns. `people` holds only the active members of the campus here, so it is always an outer join:
 * the request of someone who left, or of a super admin without a membership, must not disappear.
 */
export const REQUESTER = `COALESCE(p.display_name, NULLIF(r.signed_name, ''), '—') AS requester_name, p.email AS requester_email, p.lang AS requester_lang`;
const REQUEST = `SELECT r.*, ${REQUESTER} FROM expense_requests r LEFT JOIN people p ON p.id = r.person_id`;

// ── reading ──────────────────────────────────────────────────────────────────

export const getRequest = (db: AppDb, id: number): Promise<ExpenseRequest | null> =>
  db.prepare(`${REQUEST} WHERE r.id = ?1`).bind(id).first<ExpenseRequest>();

export async function listItems(db: AppDb, requestId: number): Promise<ExpenseItem[]> {
  const { results } = await db
    .prepare(`SELECT i.id, i.position, i.spent_on, i.description, i.amount_cents, i.line_code,
                     b.name AS line_name, b.area_code, b.area_name
              FROM expense_items i JOIN expense_requests r ON r.id = i.request_id
              LEFT JOIN expense_budget_lines b ON b.campus_id = r.campus_id AND b.year = r.budget_year AND b.code = i.line_code
              WHERE i.request_id = ?1 ORDER BY i.position`)
    .bind(requestId)
    .all<ExpenseItem>();
  return results;
}

async function listApprovals(db: AppDb, requestId: number): Promise<ExpenseApproval[]> {
  const { results } = await db
    .prepare(`SELECT a.id, a.line_code, a.level, a.person_id, COALESCE(p.display_name, NULLIF(a.signed_name, ''), '—') AS person_name, a.assigned, a.status, a.signed_name, a.created_at, a.decided_at
              FROM expense_approvals a LEFT JOIN people p ON p.id = a.person_id WHERE a.request_id = ?1 ORDER BY a.level, a.id`)
    .bind(requestId)
    .all<ExpenseApproval>();
  return results;
}

export async function getDetail(db: AppDb, id: number): Promise<ExpenseDetail | null> {
  const request = await getRequest(db, id);
  if (!request) return null;
  const [items, files, approvals, events] = await Promise.all([
    listItems(db, id),
    db.prepare('SELECT id, request_id, internal, file_name, r2_key, content_type, size_bytes, created_at FROM expense_files WHERE request_id = ?1 ORDER BY id')
      .bind(id).all<ExpenseFile>(),
    listApprovals(db, id),
    db.prepare(`SELECT e.id, e.action, e.internal, e.body, e.actor_person_id, p.display_name AS actor_name, e.created_at
                FROM expense_events e LEFT JOIN people p ON p.id = e.actor_person_id WHERE e.request_id = ?1 ORDER BY e.id`)
      .bind(id).all<ExpenseEvent>(),
  ]);
  return { request, items, files: files.results, approvals, events: events.results };
}

export type ExpenseAccess = 'finance' | 'requester' | 'approver';
/** How this person may see the request, or null. A draft is the member's own; someone who was ever asked keeps access. */
export function accessOf(detail: Pick<ExpenseDetail, 'request' | 'approvals'>, personId: number, finance: boolean): ExpenseAccess | null {
  if (finance && detail.request.status !== 'draft') return 'finance';
  if (detail.request.person_id === personId) return 'requester';
  return detail.approvals.some((a) => a.person_id === personId) ? 'approver' : null;
}

export async function listForPerson(db: AppDb, personId: number): Promise<ExpenseRequest[]> {
  const { results } = await db.prepare(`${REQUEST} WHERE r.person_id = ?1 AND r.kind <> 'direct' ORDER BY r.id DESC LIMIT 200`).bind(personId).all<ExpenseRequest>();
  return results;
}

/** Requests waiting for this person, oldest first. */
export async function listWaitingFor(db: AppDb, personId: number): Promise<ExpenseRequest[]> {
  const { results } = await db
    .prepare(`${REQUEST} WHERE r.status = 'pending'
              AND EXISTS (SELECT 1 FROM expense_approvals a WHERE a.request_id = r.id AND a.person_id = ?1 AND a.status = 'pending')
              ORDER BY r.submitted_at, r.id`)
    .bind(personId)
    .all<ExpenseRequest>();
  return results;
}

export async function listDecidedBy(db: AppDb, personId: number): Promise<ExpenseRequest[]> {
  const { results } = await db
    .prepare(`${REQUEST} WHERE EXISTS (SELECT 1 FROM expense_approvals a WHERE a.request_id = r.id AND a.person_id = ?1
              AND a.status IN ('approved','declined','returned')) ORDER BY r.id DESC LIMIT 50`)
    .bind(personId)
    .all<ExpenseRequest>();
  return results;
}

/** Whether to show someone the approvals page: they are in a rule, or were asked for a signature. */
export async function isApprover(db: AppDb, personId: number): Promise<boolean> {
  const row = await db
    .prepare(`SELECT CASE WHEN EXISTS (SELECT 1 FROM expense_approvers a WHERE a.person_id = ?1)
                       OR EXISTS (SELECT 1 FROM expense_approvals b WHERE b.person_id = ?1) THEN 1 ELSE 0 END AS yes`)
    .bind(personId)
    .first<{ yes: number }>();
  return row?.yes === 1;
}

export interface ExpenseFilter { status?: ExpenseStatus; year?: number; code?: string; from?: string; to?: string; q?: string }

function filterSql(filter: ExpenseFilter): { where: string; values: unknown[] } {
  const where = [`r.status <> 'draft'`];
  const values: unknown[] = [];
  const add = (sql: string, ...bound: unknown[]) => { where.push(sql); values.push(...bound); };
  if (filter.status) add('r.status = ?', filter.status);
  if (filter.year) add('r.budget_year = ?', filter.year);
  if (filter.code) add('EXISTS (SELECT 1 FROM expense_items f WHERE f.request_id = r.id AND f.line_code = ?)', filter.code);
  if (filter.from) add('substr(COALESCE(r.paid_on, r.submitted_at, r.created_at), 1, 10) >= ?', filter.from);
  if (filter.to) add('substr(COALESCE(r.paid_on, r.submitted_at, r.created_at), 1, 10) <= ?', filter.to);
  if (filter.q) {
    const number = /^(\d{4})-(\d{1,6})$/.exec(filter.q);
    if (number) add('(r.number_year = ? AND r.number_seq = ?)', Number(number[1]), Number(number[2]));
    else {
      const like = `%${filter.q.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;
      add(`(LOWER(r.payee_name) LIKE ? ESCAPE '\\' OR LOWER(r.purpose) LIKE ? ESCAPE '\\' OR LOWER(p.display_name) LIKE ? ESCAPE '\\')`, like, like, like);
    }
  }
  return { where: where.join(' AND '), values };
}

/** Finance's list, newest first. Drafts stay private to the member. */
export async function listRequests(db: AppDb, filter: ExpenseFilter, limit = 300): Promise<ExpenseRequest[]> {
  const { where, values } = filterSql(filter);
  const { results } = await db.prepare(`${REQUEST} WHERE ${where} ORDER BY COALESCE(r.submitted_at, r.created_at) DESC, r.id DESC LIMIT ${limit}`)
    .bind(...values).all<ExpenseRequest>();
  return results;
}

export async function countByStatus(db: AppDb): Promise<Partial<Record<ExpenseStatus, { count: number; cents: number }>>> {
  const { results } = await db
    .prepare(`SELECT status, COUNT(*) AS count, SUM(total_cents) AS cents FROM expense_requests
              WHERE status IN ('unrouted','pending','needs_info','approved') GROUP BY status`)
    .all<{ status: ExpenseStatus; count: number; cents: number }>();
  return Object.fromEntries(results.map((r) => [r.status, { count: r.count, cents: r.cents }]));
}

export interface ExpenseExportRow extends ExpenseRequest { spent_on: string; description: string; amount_cents: number; line_code: string; line_name: string | null; area_name: string | null }
/** One row per expense line, for the CSV export. */
export async function listForExport(db: AppDb, filter: ExpenseFilter): Promise<ExpenseExportRow[]> {
  const { where, values } = filterSql(filter);
  const { results } = await db
    .prepare(`SELECT r.*, ${REQUESTER},
                     i.spent_on, i.description, i.amount_cents, i.line_code, b.name AS line_name, b.area_name
              FROM expense_requests r LEFT JOIN people p ON p.id = r.person_id JOIN expense_items i ON i.request_id = r.id
              LEFT JOIN expense_budget_lines b ON b.campus_id = r.campus_id AND b.year = r.budget_year AND b.code = i.line_code
              WHERE ${where} ORDER BY r.id, i.position`)
    .bind(...values)
    .all<ExpenseExportRow>();
  return results;
}

// ── writing ──────────────────────────────────────────────────────────────────

/** Columns change() may set. The names come from this code, never from a request. */
type RequestChange = Partial<Pick<ExpenseRequest,
  'kind' | 'purpose' | 'payee_name' | 'payee_address' | 'payment_method' | 'card_last4' | 'budget_year' | 'total_cents' | 'status'
  | 'signed_name' | 'number_year' | 'number_seq' | 'submitted_at' | 'approved_at' | 'paid_on' | 'payment_reference'>>;

/** A dependent statement. Its last two parameters are the request id and the new revision, for the GUARD below. */
type Dependent = { sql: string; values: unknown[] };
const GUARD = `EXISTS (SELECT 1 FROM expense_requests g WHERE g.id = ? AND g.revision = ?)`;
/** For inserts, which copy the campus from the request they belong to. */
const OWNER = 'FROM expense_requests g WHERE g.id = ? AND g.revision = ?';

const event = (actor: number | null, action: string, body = '', internal = 0): Dependent => ({
  sql: `INSERT INTO expense_events (campus_id, request_id, actor_person_id, action, internal, body)
        SELECT g.campus_id, g.id, CAST(? AS INTEGER), CAST(? AS TEXT), CAST(? AS INTEGER), CAST(? AS TEXT) ${OWNER}`,
  values: [actor, action, internal, body],
});
const closePending = (at: string): Dependent => ({
  sql: `UPDATE expense_approvals SET status = 'superseded', decided_at = ? WHERE status = 'pending' AND request_id = ? AND ${GUARD}`,
  values: [at],
});

/**
 * Whether QuickBooks has, or may already have, an entry. Such a request is corrected there first. Checked again in the
 * write, because the scheduled run may claim the entry in between; sendEntry() waits for that write in turn.
 */
const SENT = `(e.status IN ('sending','sent') OR e.attempts > 0)`;
const NOT_IN_QUICKBOOKS = `NOT EXISTS (SELECT 1 FROM expense_quickbooks_entries e WHERE e.request_id = expense_requests.id AND ${SENT})`;

/** Swap the revision and write the dependents, or change nothing and return false. */
async function change(db: AppDb, request: Pick<ExpenseRequest, 'id' | 'revision'>, set: RequestChange, dependents: Dependent[], unlessSent = false): Promise<boolean> {
  const revision = crypto.randomUUID();
  const columns = Object.keys(set) as (keyof RequestChange)[];
  const head = db
    .prepare(`UPDATE expense_requests SET ${[...columns.map((c) => `${c} = ?`), 'revision = ?', 'updated_at = ?'].join(', ')} WHERE id = ? AND revision = ?${unlessSent ? ` AND ${NOT_IN_QUICKBOOKS}` : ''}`)
    .bind(...columns.map((c) => set[c] ?? null), revision, toUtcSql(), request.id, request.revision);
  const statements: AppStatement[] = dependents.map(({ sql, values }) => {
    // `request_id = ?` in an UPDATE or DELETE takes the id once more than the guard does.
    const own = /request_id = \? AND EXISTS/.test(sql) ? [request.id] : [];
    return db.prepare(sql).bind(...values, ...own, request.id, revision);
  });
  const [result] = await db.batch([head, ...statements]);
  return (result.meta.changes ?? 0) === 1;
}

/** Read, decide, write; again when someone else was faster. */
async function transition<T extends object>(
  db: AppDb,
  id: number,
  decide: (request: ExpenseRequest) => Promise<{ ok: false; error: ExpenseError } | { set: RequestChange; dependents: Dependent[]; result: T; unlessSent?: boolean }>,
): Promise<ExpenseResult<T & { request: ExpenseRequest }>> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const request = await getRequest(db, id);
    if (!request) return fail('not_found');
    const next = await decide(request);
    if ('ok' in next) return next;
    try {
      if (await change(db, request, next.set, next.dependents, next.unlessSent)) return { ok: true, ...next.result, request: { ...request, ...next.set } as ExpenseRequest };
    } catch (error) {
      // Two first submissions took the same number.
      if (!('number_seq' in next.set && isUniqueViolation(error))) throw error;
    }
  }
  return fail('conflict');
}

const itemInserts = (items: readonly ExpenseItemInput[]): Dependent[] => items.map((item, position) => ({
  sql: `INSERT INTO expense_items (campus_id, request_id, position, spent_on, description, amount_cents, line_code)
        SELECT g.campus_id, g.id, CAST(? AS INTEGER), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS INTEGER), CAST(? AS TEXT) ${OWNER}`,
  values: [position, item.spentOn, item.description, item.amountCents, item.lineCode],
}));
const totalOf = (items: readonly ExpenseItemInput[]) => items.reduce((sum, i) => sum + i.amountCents, 0);

const MAX_DRAFTS = 20;

const INSERT_REQUEST = `INSERT INTO expense_requests
  (kind, person_id, purpose, payee_name, payee_address, payment_method, card_last4, budget_year, currency, revision)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10) RETURNING id`;

/** Save a new draft. The member adds receipts to it and submits it from its own page. */
export async function createDraft(db: AppDb, personId: number, input: ExpenseInput, currency: string): Promise<ExpenseResult<{ id: number }>> {
  const drafts = await db.prepare(`SELECT COUNT(*) AS n FROM expense_requests WHERE person_id = ?1 AND status = 'draft'`).bind(personId).first<{ n: number }>();
  if ((drafts?.n ?? 0) >= MAX_DRAFTS) return fail('too_many');
  const revision = crypto.randomUUID();
  const row = await db.prepare(INSERT_REQUEST)
    .bind(input.kind, personId, input.purpose, input.payeeName, input.payeeAddress, input.paymentMethod, input.cardLast4, input.budgetYear, currency, revision)
    .first<{ id: number }>();
  const saved = await change(db, { id: row!.id, revision }, { total_cents: totalOf(input.items) }, [...itemInserts(input.items), event(personId, 'created')]);
  return saved ? { ok: true, id: row!.id } : fail('conflict');
}

/** Change a draft or a returned request. */
export async function updateRequest(db: AppDb, id: number, personId: number, input: ExpenseInput): Promise<ExpenseResult> {
  return transition(db, id, async (request) => {
    if (request.person_id !== personId || request.kind === 'direct') return fail('not_found');
    if (!isEditable(request.status)) return fail('wrong_state');
    return {
      set: {
        kind: input.kind, purpose: input.purpose, payee_name: input.payeeName, payee_address: input.payeeAddress,
        payment_method: input.paymentMethod, card_last4: input.cardLast4, budget_year: input.budgetYear, total_cents: totalOf(input.items),
      },
      dependents: [
        { sql: `DELETE FROM expense_items WHERE request_id = ? AND ${GUARD}`, values: [] },
        ...itemInserts(input.items),
        ...(request.status === 'draft' ? [] : [event(personId, 'edited')]),
      ],
      result: {},
    };
  });
}

/** A draft that was never submitted disappears; a returned request is kept as withdrawn. Returns the files to delete. */
export async function withdrawRequest(db: AppDb, id: number, personId: number): Promise<ExpenseResult<{ deletedFiles: string[] }>> {
  const request = await getRequest(db, id);
  if (!request || request.person_id !== personId || request.kind === 'direct') return fail('not_found');
  if (request.status === 'draft' && request.number_seq === null) {
    const files = await db.prepare('SELECT r2_key FROM expense_files WHERE request_id = ?1').bind(id).all<{ r2_key: string }>();
    const gone = await db.prepare(`DELETE FROM expense_requests WHERE id = ?1 AND revision = ?2 AND status = 'draft'`).bind(id, request.revision).run();
    return (gone.meta.changes ?? 0) === 1 ? { ok: true, deletedFiles: files.results.map((f) => f.r2_key) } : fail('conflict');
  }
  return transition(db, id, async (current) => {
    if (!isAwaitingApproval(current.status) && current.status !== 'needs_info') return fail('wrong_state');
    return { set: { status: 'withdrawn' }, dependents: [closePending(toUtcSql()), event(personId, 'withdrawn')], result: { deletedFiles: [] } };
  });
}

// ── approval ─────────────────────────────────────────────────────────────────

/** Someone who has just been asked for a signature, to be told by email. */
export type Asked = { asked: number[] };

function partsOf(items: readonly Pick<ExpenseItem, 'line_code' | 'area_code'>[]): ApprovalPart[] {
  return [...new Map(items.map((i) => [i.line_code, { lineCode: i.line_code, areaCode: i.area_code ?? '' }])).values()];
}

const askInserts = (asks: readonly { lineCode: string; level: number; personIds: readonly number[]; assigned?: number }[]): Dependent[] =>
  asks.flatMap(({ lineCode, level, personIds, assigned = 0 }) => personIds.map((personId) => ({
    sql: `INSERT INTO expense_approvals (campus_id, request_id, line_code, level, person_id, assigned)
          SELECT g.campus_id, g.id, CAST(? AS TEXT), CAST(? AS INTEGER), CAST(? AS INTEGER), CAST(? AS INTEGER) ${OWNER}`,
    values: [lineCode, level, personId, assigned],
  })));

/** The state a plan leads to, and what has to be written for it. */
function applyPlan(plan: ApprovalPlan): { set: RequestChange; dependents: Dependent[]; asked: number[] } {
  if (plan.state === 'approved') return { set: { status: 'approved', approved_at: toUtcSql() }, dependents: [event(null, 'fully_approved')], asked: [] };
  if (plan.state === 'unrouted') return { set: { status: 'unrouted' }, dependents: [event(null, 'unrouted', '', 1)], asked: [] };
  return { set: { status: 'pending' }, dependents: askInserts(plan.asks), asked: [...new Set(plan.asks.flatMap((a) => a.personIds))] };
}

async function planFor(db: AppDb, request: ExpenseRequest, items: readonly Pick<ExpenseItem, 'line_code' | 'area_code'>[],
  signatures: readonly { line_code: string; level: number; person_id: number }[]): Promise<ApprovalPlan> {
  return planApprovals({
    parts: partsOf(items),
    rules: approvalRules(await listApprovers(db)),
    signatures: signatures.map((s) => ({ lineCode: s.line_code, level: s.level, personId: s.person_id })),
    requesterId: request.person_id,
    totalCents: request.total_cents,
  });
}

/** Send a draft or a returned request for approval. After a return every signature is asked for again. */
export async function submitRequest(
  db: AppDb,
  id: number,
  personId: number,
  opts: { signedName: string; receiptFromCents: number; year: number },
): Promise<ExpenseResult<Asked & { request: ExpenseRequest }>> {
  return transition<Asked>(db, id, async (request) => {
    if (request.person_id !== personId || request.kind === 'direct') return fail('not_found');
    if (!isEditable(request.status)) return fail('wrong_state');
    const items = await listItems(db, id);
    if (items.length === 0) return fail('no_items');
    if (request.total_cents >= opts.receiptFromCents) {
      const files = await db.prepare('SELECT COUNT(*) AS n FROM expense_files WHERE request_id = ?1 AND internal = 0').bind(id).first<{ n: number }>();
      if (!files?.n) return fail('no_receipt');
    }
    const next = applyPlan(await planFor(db, request, items, []));
    const now = toUtcSql();
    const number: RequestChange = {};
    if (request.number_seq === null) {
      const last = await db.prepare('SELECT COALESCE(MAX(number_seq), 0) AS seq FROM expense_requests WHERE campus_id = ?1 AND number_year = ?2')
        .bind(request.campus_id, opts.year).first<{ seq: number }>();
      Object.assign(number, { number_year: opts.year, number_seq: (last?.seq ?? 0) + 1 });
    }
    return {
      set: { ...next.set, ...number, signed_name: opts.signedName, submitted_at: now },
      dependents: [
        { sql: `UPDATE expense_approvals SET status = 'superseded' WHERE status IN ('pending','approved') AND request_id = ? AND ${GUARD}`, values: [] },
        event(personId, 'submitted'),
        ...next.dependents,
      ],
      result: { asked: next.asked },
    };
  });
}

export type Decision = 'approve' | 'return' | 'decline';

/**
 * An approver answers for every budget code they were asked about. `seen` are the signatures the page asked them for:
 * a request that came back changed asks for new ones, so an answer from an old page is refused.
 */
export async function decideRequest(
  db: AppDb,
  id: number,
  personId: number,
  input: { decision: Decision; signedName: string; note: string; seen: readonly number[] },
): Promise<ExpenseResult<Asked & { request: ExpenseRequest }>> {
  return transition<Asked>(db, id, async (request) => {
    if (request.status !== 'pending') return fail('wrong_state');
    const approvals = await listApprovals(db, id);
    const mine = approvals.filter((a) => a.status === 'pending' && a.person_id === personId);
    if (mine.length === 0 || request.person_id === personId) return fail('not_yours');
    if (mine.length !== input.seen.length || mine.some((a) => !input.seen.includes(a.id))) return fail('conflict');
    const now = toUtcSql();
    const status = { approve: 'approved', return: 'returned', decline: 'declined' }[input.decision];
    const sign: Dependent = {
      sql: `UPDATE expense_approvals SET status = ?, signed_name = ?, decided_at = ? WHERE status = 'pending' AND person_id = ? AND request_id = ? AND ${GUARD}`,
      values: [status, input.signedName, now, personId],
    };
    if (input.decision !== 'approve') {
      return {
        set: { status: input.decision === 'return' ? 'needs_info' : 'declined' },
        dependents: [sign, closePending(now), event(personId, status, input.note)],
        result: { asked: [] },
      };
    }
    const signedSlots = new Set(mine.map((a) => `${a.level}:${a.line_code}`));
    // Another person asked for the same signature is no longer needed.
    const release: Dependent[] = mine.map((a) => ({
      sql: `UPDATE expense_approvals SET status = 'superseded', decided_at = ? WHERE status = 'pending' AND line_code = ? AND level = ? AND request_id = ? AND ${GUARD}`,
      values: [now, a.line_code, a.level],
    }));
    const written = [sign, ...release, event(personId, 'approved', input.note)];
    if (approvals.some((a) => a.status === 'pending' && !signedSlots.has(`${a.level}:${a.line_code}`))) {
      return { set: {}, dependents: written, result: { asked: [] } };
    }
    const signatures = [...approvals.filter((a) => a.status === 'approved'), ...mine];
    const next = applyPlan(await planFor(db, request, await listItems(db, id), signatures));
    return { set: next.set, dependents: [...written, ...next.dependents], result: { asked: next.asked } };
  });
}

/**
 * Finance chooses who signs what is still open: only the codes nobody can sign when there are such codes, else
 * everything open at this level instead of the people asked so far. Nobody can choose themselves or the requester.
 */
export async function assignApprover(db: AppDb, id: number, actorId: number, approverId: number): Promise<ExpenseResult<Asked & { request: ExpenseRequest }>> {
  return transition<Asked>(db, id, async (request) => {
    if (!isAwaitingApproval(request.status)) return fail('wrong_state');
    const person = await db.prepare(`SELECT id, display_name FROM people WHERE id = ?1 AND active = 1 AND deleted_at IS NULL AND email IS NOT NULL`)
      .bind(approverId).first<{ id: number; display_name: string }>();
    const approvals = await listApprovals(db, id);
    const signatures = approvals.filter((a) => a.status === 'approved');
    const plan = await planFor(db, request, await listItems(db, id), signatures);
    if (plan.state === 'approved') return fail('wrong_state');
    const stuck = request.status === 'unrouted' && plan.missing.length > 0;
    const codes = stuck ? plan.missing : [...plan.missing, ...plan.asks.map((a) => a.lineCode)];
    if (!person || approverId === actorId || approverId === request.person_id
      || signatures.some((s) => s.person_id === approverId && codes.includes(s.line_code))) return fail('barred');
    const asks = [
      ...(stuck ? plan.asks : []),
      ...codes.map((lineCode) => ({ lineCode, level: plan.level, personIds: [approverId], assigned: 1 })),
    ];
    return {
      set: { status: 'pending' },
      dependents: [closePending(toUtcSql()), event(actorId, 'assigned', person.display_name, 1), ...askInserts(asks)],
      result: { asked: [...new Set(asks.flatMap((a) => a.personIds))] },
    };
  });
}

/** Ask again under the current rules, keeping the signatures that were given. For a request stuck before a rule was added. */
export async function rerouteRequest(db: AppDb, id: number, actorId: number): Promise<ExpenseResult<Asked & { request: ExpenseRequest }>> {
  return transition<Asked>(db, id, async (request) => {
    if (!isAwaitingApproval(request.status)) return fail('wrong_state');
    const signatures = (await listApprovals(db, id)).filter((a) => a.status === 'approved');
    const next = applyPlan(await planFor(db, request, await listItems(db, id), signatures));
    return {
      set: next.set,
      dependents: [closePending(toUtcSql()), event(actorId, 'rerouted', '', 1), ...next.dependents],
      result: { asked: next.asked },
    };
  });
}

// ── finance ──────────────────────────────────────────────────────────────────

/** Finance sends a request back for changes or declines it, also after approval. */
export async function financeReturn(db: AppDb, id: number, actorId: number, decision: 'return' | 'decline', note: string): Promise<ExpenseResult<{ request: ExpenseRequest }>> {
  return transition(db, id, async (request) => {
    if (request.kind === 'direct' || !(isAwaitingApproval(request.status) || request.status === 'approved')) return fail('wrong_state');
    return {
      set: { status: decision === 'return' ? 'needs_info' : 'declined', approved_at: null },
      dependents: [closePending(toUtcSql()), event(actorId, decision === 'return' ? 'returned' : 'declined', note)],
      result: {},
    };
  });
}

/** Record the payment (or, for a church card, that the statement was checked). `revision` is what the page showed. */
export async function markPaid(db: AppDb, id: number, actorId: number, input: { paidOn: string; reference: string; method: PaymentMethod; revision: string }): Promise<ExpenseResult<{ request: ExpenseRequest }>> {
  return transition(db, id, async (request) => {
    if (request.status !== 'approved') return fail('wrong_state');
    if (request.revision !== input.revision) return fail('conflict');
    return {
      set: { status: 'paid', paid_on: input.paidOn, payment_reference: input.reference, payment_method: request.kind === 'card' ? 'card' : input.method },
      dependents: [event(actorId, 'paid', input.reference)],
      result: {},
    };
  });
}

const inQuickBooks = async (db: AppDb, id: number): Promise<boolean> =>
  (await db.prepare(`SELECT 1 AS yes FROM expense_quickbooks_entries e WHERE e.request_id = ?1 AND ${SENT}`).bind(id).first()) !== null;

/** Undo a payment that was recorded by mistake. */
export async function undoPaid(db: AppDb, id: number, actorId: number): Promise<ExpenseResult> {
  return transition(db, id, async (request) => {
    if (request.status !== 'paid') return fail('wrong_state');
    if (await inQuickBooks(db, id)) return fail('in_quickbooks');
    return {
      set: request.kind === 'direct' ? { status: 'withdrawn', paid_on: null } : { status: 'approved', paid_on: null, payment_reference: '' },
      dependents: [
        { sql: `DELETE FROM expense_quickbooks_entries WHERE status IN ('queued','failed') AND attempts = 0 AND request_id = ? AND ${GUARD}`, values: [] },
        event(actorId, 'unpaid', '', 1),
      ],
      result: {},
      unlessSent: true,
    };
  });
}

/**
 * Finance corrects the budget codes, `codes` in the order of the items. An unpaid request goes back to the approvers
 * of the codes that changed; the other signatures stay. A paid one is only rebooked. `revision` is what the page showed.
 */
export async function recodeItems(db: AppDb, id: number, actorId: number, codes: readonly string[], revision: string): Promise<ExpenseResult<Asked & { request: ExpenseRequest }>> {
  return transition<Asked>(db, id, async (request) => {
    if (!isAwaitingApproval(request.status) && request.status !== 'approved' && request.status !== 'paid') return fail('wrong_state');
    if (request.revision !== revision) return fail('conflict');
    const items = await listItems(db, id);
    if (codes.length !== items.length) return fail('conflict');
    const lines = await db.prepare('SELECT code, area_code FROM expense_budget_lines WHERE year = ?1 AND active = 1').bind(request.budget_year).all<{ code: string; area_code: string }>();
    const areas = new Map(lines.results.map((l) => [l.code, l.area_code]));
    const moved = items.map((item, i) => ({ item, code: codes[i] })).filter(({ item, code }) => item.line_code !== code);
    if (moved.length === 0) return { set: {}, dependents: [], result: { asked: [] } };
    if (moved.some(({ code }) => code !== '' && !areas.has(code))) return fail('conflict');
    if (request.status === 'paid' && (await inQuickBooks(db, id))) return fail('in_quickbooks');
    const writes: Dependent[] = [
      ...moved.map(({ item, code }) => ({
        sql: `UPDATE expense_items SET line_code = ? WHERE position = ? AND request_id = ? AND ${GUARD}`,
        values: [code, item.position],
      })),
      event(actorId, 'recoded', moved.map(({ item, code }) => `${item.line_code || '—'} → ${code || '—'}`).join(', ')),
    ];
    if (request.status === 'paid') return { set: {}, dependents: writes, result: { asked: [] }, unlessSent: true };
    // A signature covers the money its code had when it was given: any code that lost or gained a line is signed again.
    const touched = new Set(moved.flatMap(({ item, code }) => [item.line_code, code]));
    const approvals = await listApprovals(db, id);
    const signatures = approvals.filter((a) => a.status === 'approved' && !touched.has(a.line_code));
    const after = items.map((item, i) => ({ line_code: codes[i], area_code: codes[i] === item.line_code ? item.area_code : areas.get(codes[i]) ?? null }));
    const next = applyPlan(await planFor(db, request, after, signatures));
    return {
      set: { approved_at: null, ...next.set },
      dependents: [
        ...writes,
        ...[...touched].map((code) => ({
          sql: `UPDATE expense_approvals SET status = 'superseded' WHERE status = 'approved' AND line_code = ? AND request_id = ? AND ${GUARD}`,
          values: [code],
        })),
        closePending(toUtcSql()),
        ...next.dependents,
      ],
      result: { asked: next.asked },
    };
  });
}

/** An expense the church paid itself (rent, a utility bill), booked without an approval round. */
export async function recordDirectExpense(
  db: AppDb,
  actorId: number,
  input: { payeeName: string; purpose: string; method: PaymentMethod; paidOn: string; reference: string; budgetYear: number; items: ExpenseItemInput[]; currency: string; year: number },
): Promise<ExpenseResult<{ id: number }>> {
  const revision = crypto.randomUUID();
  const row = await db.prepare(INSERT_REQUEST)
    .bind('direct', actorId, input.purpose, input.payeeName, '', input.method, '', input.budgetYear, input.currency, revision)
    .first<{ id: number }>();
  const saved = await transition(db, row!.id, async (request) => {
    const last = await db.prepare('SELECT COALESCE(MAX(number_seq), 0) AS seq FROM expense_requests WHERE campus_id = ?1 AND number_year = ?2')
      .bind(request.campus_id, input.year).first<{ seq: number }>();
    return {
      set: {
        number_year: input.year, number_seq: (last?.seq ?? 0) + 1, status: 'paid', submitted_at: toUtcSql(), paid_on: input.paidOn,
        payment_reference: input.reference, total_cents: totalOf(input.items),
      },
      dependents: [...itemInserts(input.items), event(actorId, 'recorded')],
      result: {},
    };
  });
  return saved.ok ? { ok: true, id: row!.id } : saved;
}

/** A message the other side sees, or an internal note for approvers and finance. */
export async function addMessage(db: AppDb, request: Pick<ExpenseRequest, 'id'>, actorId: number, body: string, internal: boolean): Promise<void> {
  await db
    .prepare(`INSERT INTO expense_events (campus_id, request_id, actor_person_id, action, internal, body)
              SELECT g.campus_id, g.id, CAST(?1 AS INTEGER), CAST(?2 AS TEXT), CAST(?3 AS INTEGER), CAST(?4 AS TEXT) FROM expense_requests g WHERE g.id = ?5`)
    .bind(actorId, internal ? 'note' : 'message', internal ? 1 : 0, body, request.id)
    .run();
}

export { requestNumber };
