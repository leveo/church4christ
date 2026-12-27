// Expenses against real Postgres: numbering, several levels and several approvers, simultaneous answers, budget
// tracking, campus isolation, and the QuickBooks queue. Email, storage and QuickBooks are faked; nothing here proves
// that a live QuickBooks company accepts the entries.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sendEmailMock = vi.fn(async (..._args: unknown[]) => true);
vi.mock('../../src/lib/email', () => ({ sendEmail: (...args: unknown[]) => sendEmailMock(...args), escapeHtml: (value: string) => value }));

import { hasPg, pgClient } from './helpers';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { scopeDatabase } from '../../src/lib/campusScope';
import { clearModuleCache } from '../../src/lib/modules';
import type { AppDb } from '../../src/lib/appDb';
import { addApprover, budgetCsv, budgetStatus, budgetYears, compareBudget, listBudgetLines, removeBudgetLine, replaceBudget, saveBudgetLine } from '../../src/lib/expenseBudget';
import {
  accessOf, addMessage, assignApprover, countByStatus, createDraft, decideRequest, financeReturn, getDetail, isApprover, listForExport, listForPerson,
  listRequests, listWaitingFor, markPaid, recodeItems, recordDirectExpense, rerouteRequest, submitRequest, undoPaid, updateRequest, withdrawRequest,
} from '../../src/lib/expenseDb';
import { parseBudgetCsv, requestNumber, type ExpenseInput } from '../../src/lib/expenseModel';
import { saveExpenseFiles, uploadTooLarge } from '../../src/lib/expenseFiles';
import { notifyProgress, notifyReviewers } from '../../src/lib/expenseNotify';
import { decryptTokens, quickbooksConfig, type QuickbooksConfig } from '../../src/lib/quickbooks';
import { disconnect, drainQuickbooks, finishConnect, getConnection, getEntry, listUnsent, openSession, queueEntry, saveChoices, sendEntry, startConnect } from '../../src/lib/quickbooksSync';

const PDF = new TextEncoder().encode('%PDF-1.7 test');

describe.skipIf(!hasPg)('expenses (PostgreSQL)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  const raw: AppDb = hasPg ? new PgAdapter(sql) : (null as never);
  const db = hasPg ? scopeDatabase(raw, 1) : (null as never);
  const other = hasPg ? scopeDatabase(raw, 2) : (null as never);
  // Requester, two youth approvers, an elder, finance, and somebody unrelated.
  const [ASKER, YOUTH, YOUTH2, ELDER, FINANCE, STRANGER] = [9101, 9102, 9103, 9104, 9105, 9106];
  const stored = new Map<string, ArrayBuffer>();
  const bucket = { put: async (k: string, v: ArrayBuffer) => { stored.set(k, v); }, delete: async (k: string) => { stored.delete(k); } };

  beforeAll(async () => {
    await sql.unsafe(`INSERT INTO campuses(id, slug, name) VALUES (2, 'north', 'North') ON CONFLICT DO NOTHING`);
    for (const [id, name, finance] of [[ASKER, 'Ada Asker', 0], [YOUTH, 'Yan Youth', 0], [YOUTH2, 'Yoel Youth', 0], [ELDER, 'Eli Elder', 0], [FINANCE, 'Fay Finance', 1], [STRANGER, 'Sam Stranger', 0]] as const) {
      await sql.unsafe(`INSERT INTO people(id, first_name, last_name, display_name, email, lang, finance, active) VALUES (${id}, 'T', 'P', '${name}', 'p${id}@example.com', 'en', ${finance}, 1)`);
      await sql.unsafe(`INSERT INTO campus_memberships(person_id, campus_id, role, finance, active) VALUES (${id}, 1, 'member', ${finance}, 1) ON CONFLICT (person_id, campus_id) DO UPDATE SET finance = excluded.finance, active = 1`);
    }
  });
  afterAll(async () => { await sql?.end(); });
  beforeEach(async () => {
    sendEmailMock.mockClear();
    stored.clear();
    clearModuleCache();
    await sql.unsafe('TRUNCATE expense_requests, expense_items, expense_files, expense_approvals, expense_events, expense_quickbooks_entries, expense_quickbooks, expense_quickbooks_accounts, expense_quickbooks_states, expense_approvers, expense_budget_lines RESTART IDENTITY');
    await replaceBudget(db, 2027, [
      { areaCode: 'Y', areaName: 'Youth', code: '100', name: 'Snacks', amountCents: 50_000 },
      { areaCode: 'Y', areaName: 'Youth', code: '101', name: 'Camp', amountCents: 1_000_000 },
      { areaCode: 'M', areaName: 'Music', code: '200', name: 'Strings', amountCents: 20_000 },
    ]);
  });

  const input = (items: [number, string][] = [[2500, '100']], over: Partial<ExpenseInput> = {}): ExpenseInput => ({
    kind: 'reimbursement', purpose: 'Retreat', payeeName: 'Ada Asker', payeeAddress: '', paymentMethod: 'check', cardLast4: '', budgetYear: 2027,
    items: items.map(([amountCents, lineCode], i) => ({ spentOn: '2027-01-05', description: `Item ${i + 1}`, amountCents, lineCode })), ...over,
  });
  const youthRules = async () => {
    await addApprover(db, { areaCode: 'Y', lineCode: '', level: 1, minAmountCents: 0, personId: YOUTH });
    await addApprover(db, { areaCode: 'Y', lineCode: '', level: 1, minAmountCents: 0, personId: YOUTH2 });
  };
  const draft = async (data = input(), person = ASKER) => {
    const made = await createDraft(db, person, data, 'usd');
    if (!made.ok) throw new Error(made.error);
    return made.id;
  };
  const submit = (id: number, person = ASKER, receiptFromCents = Number.MAX_SAFE_INTEGER) => submitRequest(db, id, person, { signedName: 'Ada Asker', receiptFromCents, year: 2027 });
  const submitted = async (data = input()) => { const id = await draft(data); const done = await submit(id); if (!done.ok) throw new Error(done.error); return id; };
  /** What an approver's page shows: the signatures it asks this person for. */
  const seenBy = async (id: number, person: number) =>
    ((await getDetail(db, id))?.approvals ?? []).filter((a) => a.person_id === person && a.status === 'pending').map((a) => a.id);
  const approve = async (id: number, person: number) =>
    decideRequest(db, id, person, { decision: 'approve', signedName: 'Signed', note: '', seen: await seenBy(id, person) });
  const revision = async (id: number) => (await getDetail(db, id))!.request.revision;
  const pay = async (id: number, reference = '1042') => markPaid(db, id, FINANCE, { paidOn: '2027-01-20', reference, method: 'check', revision: await revision(id) });
  const recode = async (id: number, codes: string[]) => recodeItems(db, id, FINANCE, codes, await revision(id));
  const status = async (id: number) => (await getDetail(db, id))!.request.status;
  const paid = async (data = input()) => {
    const id = await submitted(data);
    expect(await approve(id, YOUTH)).toMatchObject({ ok: true });
    expect(await pay(id)).toMatchObject({ ok: true });
    return id;
  };

  it('keeps a draft private, wants a receipt, and numbers on first submission only', async () => {
    await youthRules();
    const id = await draft();
    expect(await listRequests(db, {})).toEqual([]);
    expect(await submit(id, ASKER, 0)).toEqual({ ok: false, error: 'no_receipt' });
    expect(await submit(id, STRANGER)).toEqual({ ok: false, error: 'not_found' });
    const { request } = (await getDetail(db, id))!;
    expect(await saveExpenseFiles(db, bucket, request, ASKER, [new File(['<svg/>'], 'a.pdf', { type: 'application/pdf' })], false)).toEqual({ ok: false, error: 'expenses.err.fileType' });
    expect(stored.size).toBe(0);
    expect(await saveExpenseFiles(db, bucket, request, ASKER, [new File([PDF], 'receipt.pdf'), new File([], '')], false)).toEqual({ ok: true, count: 1 });
    expect(await submit(id, ASKER, 0)).toMatchObject({ ok: true, asked: [YOUTH, YOUTH2] });
    expect(requestNumber((await getDetail(db, id))!.request)).toBe('2027-0001');
    // A receipt that arrives after the submission is refused and not left in storage.
    expect(await saveExpenseFiles(db, bucket, request, ASKER, [new File([PDF], 'late.pdf')], false)).toEqual({ ok: false, error: 'expenses.err.changed' });
    expect(stored.size).toBe(1);
    await decideRequest(db, id, YOUTH, { decision: 'return', signedName: 'Yan', note: 'Which trip?', seen: await seenBy(id, YOUTH) });
    await submit(id);
    expect(requestNumber((await getDetail(db, id))!.request)).toBe('2027-0001');
  });

  it('gives simultaneous first submissions different numbers', async () => {
    await youthRules();
    const ids = await Promise.all([1, 2, 3].map(() => draft()));
    const results = await Promise.all(ids.map((id) => submit(id)));
    expect(results.every((r) => r.ok)).toBe(true);
    expect((await listRequests(db, {})).map(requestNumber).sort()).toEqual(['2027-0001', '2027-0002', '2027-0003']);
  });

  it('needs one of the approvers, and only once', async () => {
    await youthRules();
    const id = await submitted();
    expect((await listWaitingFor(db, YOUTH)).map((r) => r.id)).toEqual([id]);
    expect(await approve(id, STRANGER)).toEqual({ ok: false, error: 'not_yours' });
    expect(await approve(id, FINANCE)).toEqual({ ok: false, error: 'not_yours' });
    const seen = await seenBy(id, YOUTH2);
    const [a, b] = await Promise.all([
      approve(id, YOUTH),
      decideRequest(db, id, YOUTH2, { decision: 'decline', signedName: 'Yoel', note: 'No', seen }),
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    const detail = (await getDetail(db, id))!;
    expect(detail.request.status).toBe(a.ok ? 'approved' : 'declined');
    expect(detail.approvals.filter((x) => x.status === 'pending')).toEqual([]);
    expect(detail.events.filter((e) => ['approved', 'declined'].includes(e.action))).toHaveLength(1);
    expect(await listWaitingFor(db, YOUTH2)).toEqual([]);
  });

  it('asks level by level, the second only from its amount on', async () => {
    await youthRules();
    await addApprover(db, { areaCode: '', lineCode: '', level: 2, minAmountCents: 500_000, personId: ELDER });
    const small = await submitted(input([[499_999, '101']]));
    expect(await approve(small, YOUTH)).toMatchObject({ ok: true, asked: [] });
    expect(await status(small)).toBe('approved');
    // Two lines that are each below the limit still need the elder.
    const large = await submitted(input([[300_000, '100'], [200_000, '101']]));
    expect(await listWaitingFor(db, ELDER)).toEqual([]);
    expect(await approve(large, YOUTH)).toMatchObject({ ok: true, asked: [ELDER] });
    expect(await status(large)).toBe('pending');
    expect(await pay(large)).toEqual({ ok: false, error: 'wrong_state' });
    expect(await approve(large, ELDER)).toMatchObject({ ok: true });
    expect(await status(large)).toBe('approved');
  });

  it('waits for the approver of every budget code, also when they sign at the same moment', async () => {
    await youthRules();
    await addApprover(db, { areaCode: 'M', lineCode: '', level: 1, minAmountCents: 0, personId: ELDER });
    const id = await submitted(input([[1000, '100'], [2000, '200']]));
    const both = await Promise.all([approve(id, YOUTH), approve(id, ELDER)]);
    expect(both.every((r) => r.ok)).toBe(true);
    expect(await status(id)).toBe('approved');
    expect((await getDetail(db, id))!.events.filter((e) => e.action === 'fully_approved')).toHaveLength(1);
  });

  it('lets nobody approve their own request and hands it to finance when no one is left', async () => {
    await addApprover(db, { areaCode: 'Y', lineCode: '', level: 1, minAmountCents: 0, personId: ASKER });
    const id = await submitted();
    expect(await status(id)).toBe('unrouted');
    expect(await approve(id, ASKER)).toEqual({ ok: false, error: 'wrong_state' });
    for (const person of [ASKER, FINANCE, 999_999]) expect(await assignApprover(db, id, FINANCE, person)).toEqual({ ok: false, error: 'barred' });
    expect(await assignApprover(db, id, FINANCE, ELDER)).toMatchObject({ ok: true, asked: [ELDER] });
    expect(await approve(id, ELDER)).toMatchObject({ ok: true });
    expect(await status(id)).toBe('approved');
    const second = await submitted();
    await youthRules();
    expect(await rerouteRequest(db, second, FINANCE)).toMatchObject({ ok: true, asked: [YOUTH, YOUTH2] });
    expect(await assignApprover(db, second, FINANCE, ELDER)).toMatchObject({ ok: true, asked: [ELDER] });
    expect(await listWaitingFor(db, YOUTH)).toEqual([]);
  });

  it('asks for every signature again after a return, and keeps the history', async () => {
    await youthRules();
    const id = await submitted();
    await approve(id, YOUTH);
    expect(await updateRequest(db, id, ASKER, input([[9_999_00, '100']]))).toEqual({ ok: false, error: 'wrong_state' });
    expect(await financeReturn(db, id, FINANCE, 'return', 'Wrong total')).toMatchObject({ ok: true });
    expect(await updateRequest(db, id, ASKER, input([[3000, '100'], [500, '101']]))).toMatchObject({ ok: true });
    await submit(id);
    const detail = (await getDetail(db, id))!;
    expect(detail.request).toMatchObject({ status: 'pending', total_cents: 3500 });
    expect(detail.items.map((i) => [i.line_name, i.amount_cents])).toEqual([['Snacks', 3000], ['Camp', 500]]);
    expect(detail.approvals.filter((a) => a.status === 'approved')).toEqual([]);
    expect(detail.events.map((e) => e.action)).toEqual(['created', 'submitted', 'approved', 'fully_approved', 'returned', 'edited', 'submitted']);
  });

  it('moves a line to another code and asks only the approvers it now concerns', async () => {
    await youthRules();
    await addApprover(db, { areaCode: 'M', lineCode: '', level: 1, minAmountCents: 0, personId: ELDER });
    const id = await submitted(input([[1000, '100'], [2000, '101']]));
    await approve(id, YOUTH);
    expect(await recode(id, ['100', '999'])).toEqual({ ok: false, error: 'conflict' });
    expect(await recode(id, ['100', '200'])).toMatchObject({ ok: true, asked: [ELDER] });
    expect(await status(id)).toBe('pending');
    await approve(id, ELDER);
    expect(await status(id)).toBe('approved');
  });

  it('shows a request only to finance, the requester and the people asked', async () => {
    await youthRules();
    const id = await submitted();
    const detail = (await getDetail(db, id))!;
    expect([ASKER, YOUTH, STRANGER].map((p) => accessOf(detail, p, false))).toEqual(['requester', 'approver', null]);
    expect(accessOf(detail, STRANGER, true)).toBe('finance');
    // Not even finance opens the receipts of a draft.
    const unsent = (await getDetail(db, await draft()))!;
    expect([accessOf(unsent, FINANCE, true), accessOf(unsent, ASKER, true)]).toEqual([null, 'requester']);
    expect(await isApprover(db, YOUTH)).toBe(true);
    expect(await isApprover(db, STRANGER)).toBe(false);
    expect(await getDetail(other, id)).toBeNull();
    expect(await listRequests(other, {})).toEqual([]);
    expect(await approveOn(other, id)).toEqual({ ok: false, error: 'not_found' });
    expect(await budgetYears(other)).toEqual([]);
  });
  const approveOn = (where: AppDb, id: number) => decideRequest(where, id, YOUTH, { decision: 'approve', signedName: 'x', note: '', seen: [] });

  it('deletes an unsent draft with its files, and only withdraws what was submitted', async () => {
    await youthRules();
    const id = await draft();
    await saveExpenseFiles(db, bucket, (await getDetail(db, id))!.request, ASKER, [new File([PDF], 'r.pdf')], false);
    expect(await withdrawRequest(db, id, STRANGER)).toEqual({ ok: false, error: 'not_found' });
    expect(await withdrawRequest(db, id, ASKER)).toEqual({ ok: true, deletedFiles: [...stored.keys()] });
    expect(await getDetail(db, id)).toBeNull();
    const sent = await submitted();
    expect(await withdrawRequest(db, sent, ASKER)).toMatchObject({ ok: true, deletedFiles: [] });
    expect(await status(sent)).toBe('withdrawn');
    expect(await listWaitingFor(db, YOUTH)).toEqual([]);
    expect((await listForPerson(db, ASKER)).map((r) => r.id)).toEqual([sent]);
  });

  it('tracks the budget: paid, approved, waiting, unassigned, and lines that left', async () => {
    await youthRules();
    await paid(input([[10_000, '100']]));
    const approved = await submitted(input([[5_000, '100'], [700, '101']]));
    await approve(approved, YOUTH);
    await submitted(input([[2_000, '100']]));
    await submitted(input([[300, '']]));
    const { lines, unassigned } = await budgetStatus(db, 2027);
    expect(lines.find((l) => l.code === '100')).toMatchObject({ paid_cents: 10_000, approved_cents: 5_000, pending_cents: 2_000, available_cents: 35_000 });
    expect(lines.find((l) => l.code === '200')).toMatchObject({ paid_cents: 0, available_cents: 20_000 });
    expect(unassigned).toEqual({ paid_cents: 0, approved_cents: 0, pending_cents: 300 });
    expect(await countByStatus(db)).toEqual({ pending: { count: 1, cents: 2_000 }, unrouted: { count: 1, cents: 300 }, approved: { count: 1, cents: 5_700 } });

    // The export is an upload file: editing it and sending it back changes only what was edited.
    const parsed = parseBudgetCsv(new TextEncoder().encode(budgetCsv(lines)));
    if (!parsed.ok) throw new Error('unreadable export');
    expect(await compareBudget(db, 2027, parsed.lines)).toMatchObject({ added: [], changed: [], removed: [] });
    const next = parsed.lines.filter((l) => l.code !== '101').map((l) => (l.code === '100' ? { ...l, amountCents: 60_000 } : l));
    const diff = await compareBudget(db, 2027, next);
    expect([diff.changed.map((c) => [c.line.code, c.before]), diff.removed.map((l) => l.code)]).toEqual([[['100', 50_000]], ['101']]);
    await replaceBudget(db, 2027, next);
    expect((await listBudgetLines(db, 2027)).map((l) => l.code)).toEqual(['100', '200']);
    expect((await budgetStatus(db, 2027)).lines.map((l) => [l.code, l.active])).toEqual(expect.arrayContaining([['101', 0]]));
    await saveBudgetLine(db, 2027, { areaCode: 'M', areaName: 'Music team', code: '201', name: 'Sheets', amountCents: 100 });
    expect((await listBudgetLines(db, 2027)).filter((l) => l.area_code === 'M').map((l) => l.area_name)).toEqual(['Music team', 'Music team']);
    await removeBudgetLine(db, 2027, '201');
    expect((await budgetStatus(db, 2027)).lines.some((l) => l.code === '201')).toBe(false);
  });

  it('writes a large budget in one go', async () => {
    const lines = Array.from({ length: 450 }, (_, i) => ({ areaCode: 'A', areaName: 'All', code: `L${i}`, name: `Line ${i}`, amountCents: i }));
    await replaceBudget(db, 2028, lines);
    const saved = await listBudgetLines(db, 2028);
    expect(saved.map((l) => l.code)).toEqual(lines.map((l) => l.code));
    expect(await budgetYears(db)).toEqual([2028, 2027]);
  });

  it('finds, exports, records direct expenses and undoes a payment', async () => {
    await youthRules();
    const id = await paid(input([[1500, '100'], [500, '101']], { purpose: '100% fun_night' }));
    const direct = await recordDirectExpense(db, FINANCE, {
      payeeName: 'City Power', purpose: 'Electricity', method: 'transfer', paidOn: '2027-02-01', reference: 'ACH 7', budgetYear: 2027, currency: 'usd', year: 2027,
      items: [{ spentOn: '2027-02-01', description: 'January', amountCents: 9_000, lineCode: '200' }],
    });
    expect(direct).toMatchObject({ ok: true });
    const find = async (filter: Parameters<typeof listRequests>[1]) => (await listRequests(db, filter)).map((r) => r.purpose);
    expect(await find({ q: '100% FUN_' })).toEqual(['100% fun_night']);
    expect(await find({ q: '100%fun' })).toEqual([]);
    expect(await find({ q: '2027-2' })).toEqual(['Electricity']);
    expect(await find({ code: '200', status: 'paid', year: 2027 })).toEqual(['Electricity']);
    expect(await find({ from: '2027-02-01' })).toEqual(['Electricity']);
    expect((await listForExport(db, { year: 2027 })).map((r) => [r.line_code, r.amount_cents])).toEqual([['100', 1500], ['101', 500], ['200', 9000]]);
    expect(await listForPerson(db, FINANCE)).toEqual([]);
    expect(await undoPaid(db, id, FINANCE)).toMatchObject({ ok: true });
    expect((await getDetail(db, id))!.request).toMatchObject({ status: 'approved', paid_on: null, payment_reference: '' });
  });

  describe('people who left', () => {
    const leave = (id: number) => sql.unsafe(`UPDATE campus_memberships SET active = 0 WHERE person_id = ${id}`);
    afterEach(async () => {
      await sql.unsafe('UPDATE campus_memberships SET active = 1');
      await sql.unsafe('UPDATE people SET active = 1');
    });

    it('keeps their requests payable and their signatures valid', async () => {
      await youthRules();
      await addApprover(db, { areaCode: 'Y', lineCode: '', level: 2, minAmountCents: 0, personId: ELDER });
      const id = await submitted();
      await approve(id, YOUTH);
      await leave(YOUTH);
      await leave(ASKER);
      expect(await approve(id, ELDER)).toMatchObject({ ok: true, asked: [] });
      expect(await status(id)).toBe('approved');
      expect((await listRequests(db, {})).map((r) => [r.id, r.requester_name, r.requester_email])).toEqual([[id, 'Ada Asker', null]]);
      expect(await listForExport(db, {})).toHaveLength(1);
      expect((await getDetail(db, id))!.approvals.map((a) => a.person_name)).toEqual(['Signed', 'Yoel Youth', 'Eli Elder']);
      expect(await pay(id)).toMatchObject({ ok: true });
      expect(await listUnsent(db)).toHaveLength(1);
    });

    it('does not skip a level because its approver is gone', async () => {
      await youthRules();
      await addApprover(db, { areaCode: '', lineCode: '', level: 2, minAmountCents: 0, personId: ELDER });
      const id = await submitted();
      await leave(ELDER);
      expect(await approve(id, YOUTH)).toMatchObject({ ok: true, asked: [] });
      expect(await status(id)).toBe('unrouted');
      expect(await assignApprover(db, id, FINANCE, STRANGER)).toMatchObject({ ok: true, asked: [STRANGER] });
      await approve(id, STRANGER);
      expect(await status(id)).toBe('approved');
    });

    it('records a direct expense for somebody who is not a member of the campus', async () => {
      await leave(FINANCE);
      expect(await recordDirectExpense(db, FINANCE, {
        payeeName: 'City Power', purpose: 'Electricity', method: 'transfer', paidOn: '2027-02-01', reference: '', budgetYear: 2027, currency: 'usd', year: 2027,
        items: [{ spentOn: '2027-02-01', description: 'January', amountCents: 9_000, lineCode: '200' }],
      })).toMatchObject({ ok: true });
    });
  });

  it('refuses an answer, a payment or a correction from an outdated page', async () => {
    await youthRules();
    const id = await submitted();
    const old = await seenBy(id, YOUTH);
    await decideRequest(db, id, YOUTH2, { decision: 'return', signedName: 'Yoel', note: 'Which trip?', seen: await seenBy(id, YOUTH2) });
    await updateRequest(db, id, ASKER, input([[90_000, '100']]));
    await submit(id);
    expect(await decideRequest(db, id, YOUTH, { decision: 'approve', signedName: 'Yan', note: '', seen: old })).toEqual({ ok: false, error: 'conflict' });
    expect(await status(id)).toBe('pending');
    const before = await revision(id);
    await approve(id, YOUTH);
    expect(await markPaid(db, id, FINANCE, { paidOn: '2027-01-20', reference: '', method: 'check', revision: before })).toEqual({ ok: false, error: 'conflict' });
    expect(await recodeItems(db, id, FINANCE, ['101'], before)).toEqual({ ok: false, error: 'conflict' });
    expect(await status(id)).toBe('approved');
  });

  it('asks whom finance chose, also when a rule was added in the meantime', async () => {
    const id = await submitted();
    expect(await status(id)).toBe('unrouted');
    await youthRules();
    expect(await assignApprover(db, id, FINANCE, STRANGER)).toMatchObject({ ok: true, asked: [STRANGER] });
    expect((await listWaitingFor(db, STRANGER)).map((r) => r.id)).toEqual([id]);
    expect(await listWaitingFor(db, YOUTH)).toEqual([]);
  });

  it('refuses more than one form may hold', async () => {
    const { request } = (await getDetail(db, await draft()))!;
    const big = () => { const bytes = new Uint8Array(9 * 1024 * 1024); bytes.set(PDF); return new File([bytes], 'scan.pdf'); };
    expect(await saveExpenseFiles(db, bucket, request, ASKER, [big(), big(), big()], false)).toEqual({ ok: false, error: 'expenses.err.uploadSize' });
    expect(stored.size).toBe(0);
    const sized = (n: number) => new Request('https://church.example/', { method: 'POST', headers: { 'content-length': String(n) } });
    expect([uploadTooLarge(sized(25 * 1024 * 1024)), uploadTooLarge(sized(40 * 1024 * 1024))]).toEqual([false, true]);
  });

  it('tells the finance team of the campus, else the super admins', async () => {
    const { request } = (await getDetail(db, await submitted()))!;
    const told = async () => {
      sendEmailMock.mockClear();
      await notifyProgress({}, db, request, []);
      return sendEmailMock.mock.calls.map((c) => (c[2] as { to: string }).to).sort();
    };
    expect(await told()).toEqual([`p${FINANCE}@example.com`]);
    await sql.unsafe(`UPDATE campus_memberships SET role = 'admin', admin_areas = 'groups,giving' WHERE person_id = ${ELDER}`);
    expect(await told()).toEqual([`p${ELDER}@example.com`, `p${FINANCE}@example.com`]);
    await sql.unsafe(`UPDATE campus_memberships SET role = 'member', admin_areas = '', finance = 0`);
    await sql.unsafe(`UPDATE people SET super_admin = 1 WHERE id = ${STRANGER}`);
    expect(await told()).toEqual([`p${STRANGER}@example.com`]);
    await sql.unsafe(`UPDATE people SET super_admin = 0 WHERE id = ${STRANGER}`);
    await sql.unsafe(`UPDATE campus_memberships SET finance = 1 WHERE person_id = ${FINANCE}`);
  });

  it('tells the right people', async () => {
    await youthRules();
    const id = await draft();
    const done = await submit(id);
    if (!done.ok) throw new Error(done.error);
    const recipients = () => sendEmailMock.mock.calls.map((c) => { const m = c[2] as { to: string; kind: string }; return `${m.kind}:${m.to}`; });
    await notifyProgress({ APP_ORIGIN: 'https://church.example/' }, db, done.request, done.asked);
    expect(recipients()).toEqual([`expense_asked:p${YOUTH}@example.com`, `expense_asked:p${YOUTH2}@example.com`]);
    expect((sendEmailMock.mock.calls[0][2] as { text: string }).text).toContain(`https://church.example/en/my/approvals/${id}`);
    sendEmailMock.mockClear();
    await addMessage(db, done.request, ASKER, 'Any news?', false);
    await notifyReviewers({}, db, done.request, 'Any news?');
    expect(recipients()).toHaveLength(2);
    sendEmailMock.mockClear();
    const approved = await approve(id, YOUTH);
    if (!approved.ok) throw new Error(approved.error);
    await notifyProgress({}, db, approved.request, approved.asked);
    expect(recipients()).toEqual([`expense_approved:p${ASKER}@example.com`, `expense_toPay:p${FINANCE}@example.com`]);
  });

  describe('QuickBooks', () => {
    const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
    type Call = { url: string; body: string };
    let calls: Call[] = [];
    let answer: (url: string, body: string) => Response | Promise<Response>;
    const json = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code });
    const standard = (url: string): Response => {
      if (url.includes('/tokens/bearer')) return json({ access_token: `access-${calls.length}`, refresh_token: `refresh-${calls.length}`, expires_in: 3600 });
      if (url.includes('/tokens/revoke')) return new Response(null, { status: 200 });
      if (url.includes('CompanyInfo')) return json({ QueryResponse: { CompanyInfo: [{ CompanyName: 'Example Church' }] } });
      if (url.includes('Preferences')) return json({ QueryResponse: { Preferences: [{ CurrencyPrefs: { HomeCurrency: { value: 'USD' } } }] } });
      if (url.includes('Vendor')) return json({ QueryResponse: {} });
      if (url.includes('/purchase')) return json({ Purchase: { Id: '77' } });
      return json({}, 404);
    };
    const config = (): QuickbooksConfig => quickbooksConfig(
      { QUICKBOOKS_CLIENT_ID: 'id', QUICKBOOKS_CLIENT_SECRET: 'secret', QUICKBOOKS_TOKEN_KEY: KEY, APP_ORIGIN: 'https://church.example' },
      (async (url: unknown, init?: RequestInit) => { calls.push({ url: decodeURIComponent(String(url)).replace(/\+/g, ' '), body: String(init?.body ?? '') }); return answer(calls.at(-1)!.url, calls.at(-1)!.body); }) as typeof fetch,
    )!;
    const posts = () => calls.filter((c) => c.url.includes('/purchase'));
    const connect = async (currency = 'usd', realmId = '123') => {
      const url = new URL(await startConnect(db, config(), FINANCE));
      return finishConnect(db, config(), { personId: FINANCE, campusId: 1, state: url.searchParams.get('state')!, code: 'code', realmId, currency });
    };
    const map = async () => saveChoices(db, (await getConnection(db))!, {
      bank: { id: '35', name: 'Checking' }, card: null, autoSend: false, codes: ['100', '101', '200'],
      mappings: [{ line_code: '100', account_id: '60', account_name: 'Food', class_id: '5', class_name: 'Youth' }],
    });
    beforeEach(() => { calls = []; answer = standard; });
    beforeEach(youthRules);

    it('stays off without its secrets', () => {
      expect(quickbooksConfig({ APP_ORIGIN: 'https://church.example' })).toBeNull();
      expect(quickbooksConfig({ QUICKBOOKS_CLIENT_ID: 'a', QUICKBOOKS_CLIENT_SECRET: 'b', QUICKBOOKS_TOKEN_KEY: 'short', APP_ORIGIN: 'https://c.example' })).toBeNull();
    });

    it('connects with a single-use state and stores only encrypted tokens', async () => {
      const url = new URL(await startConnect(db, config(), FINANCE));
      expect(url.searchParams.get('redirect_uri')).toBe('https://church.example/admin/giving/expenses/quickbooks/callback');
      const finish = (personId: number) => finishConnect(db, config(), { personId, campusId: 1, state: url.searchParams.get('state')!, code: 'c', realmId: '123', currency: 'usd' });
      expect(await finish(STRANGER)).toEqual({ ok: false, error: 'state' });
      expect(await finish(FINANCE)).toEqual({ ok: true });
      expect(await finish(FINANCE)).toEqual({ ok: false, error: 'state' });
      const connection = (await getConnection(db))!;
      expect(connection).toMatchObject({ company_name: 'Example Church', state: 'active' });
      expect(connection.tokens).not.toMatch(/access-|refresh-/);
      await expect(decryptTokens(KEY, '2:sandbox:123', connection.tokens)).rejects.toThrow('unreadable');
      expect(await getConnection(other)).toBeNull();
      expect(await connect('cad')).toEqual({ ok: false, error: 'currency' });
    });

    it('books a paid request once, line by line', async () => {
      await connect();
      await map();
      const id = await paid(input([[1999, '100'], [501, '100']]));
      const connection = (await getConnection(db))!;
      await queueEntry(db, connection, id);
      expect(await sendEntry(db, config(), id)).toBe('sent');
      expect(await sendEntry(db, config(), id)).toBe('skipped');
      await queueEntry(db, connection, id);
      expect(await sendEntry(db, config(), id)).toBe('skipped');
      expect(posts()).toHaveLength(1);
      expect(posts()[0].url).toMatch(/^https:\/\/sandbox-quickbooks\.api\.intuit\.com\/v3\/company\/123\/purchase\?requestid=[0-9a-f-]{36}&minorversion=75$/);
      expect(JSON.parse(posts()[0].body)).toMatchObject({
        PaymentType: 'Check', AccountRef: { value: '35' }, TxnDate: '2027-01-20', DocNumber: '1042',
        Line: [{ Amount: 19.99, AccountBasedExpenseLineDetail: { AccountRef: { value: '60' }, ClassRef: { value: '5' } } }, { Amount: 5.01 }],
      });
      expect(await getEntry(db, id)).toMatchObject({ status: 'sent', quickbooks_id: '77' });
      expect(await listUnsent(db)).toEqual([]);
      expect(await undoPaid(db, id, FINANCE)).toEqual({ ok: false, error: 'in_quickbooks' });
      expect(await recode(id, ['101', '101'])).toEqual({ ok: false, error: 'in_quickbooks' });
    });

    it('repeats the same key after a lost answer and a new one after a refusal', async () => {
      await connect();
      await map();
      const id = await paid();
      await queueEntry(db, (await getConnection(db))!, id);
      const key = () => new URL(posts().at(-1)!.url).searchParams.get('requestid');
      answer = (url) => (url.includes('/purchase') ? Promise.reject(new Error('socket')) : standard(url));
      expect(await sendEntry(db, config(), id)).toBe('retry');
      const first = key();
      expect(await undoPaid(db, id, FINANCE)).toEqual({ ok: false, error: 'in_quickbooks' });
      await sql.unsafe(`UPDATE expense_quickbooks_entries SET next_attempt_at = '2020-01-01 00:00:00'`);
      await sql.unsafe(`INSERT INTO settings(key, value) VALUES ('module.giving', '1') ON CONFLICT (key) DO UPDATE SET value = '1'`);
      answer = (url) => (url.includes('/purchase') ? json({ Fault: { Error: [{ Message: 'Invalid account', code: '6240' }] } }, 400) : standard(url));
      expect(await drainQuickbooks(raw, config())).toBe(0);
      expect(key()).toBe(first);
      expect(await getEntry(db, id)).toMatchObject({ status: 'failed', last_error: 'Invalid account (6240)', attempts: 0 });
      answer = standard;
      await queueEntry(db, (await getConnection(db))!, id);
      expect(await drainQuickbooks(raw, config())).toBe(1);
      expect(key()).not.toBe(first);
    });

    it('keeps the key when only the payee lookup is refused after a lost answer', async () => {
      await connect();
      await map();
      const id = await paid();
      await queueEntry(db, (await getConnection(db))!, id);
      const key = () => new URL(posts().at(-1)!.url).searchParams.get('requestid');
      answer = (url) => (url.includes('/purchase') ? Promise.reject(new Error('socket')) : standard(url));
      expect(await sendEntry(db, config(), id)).toBe('retry');
      const first = key();
      answer = (url) => (url.includes('Vendor') ? json({ Fault: { Error: [{ Message: 'Bad query', code: '4000' }] } }, 400) : standard(url));
      expect(await sendEntry(db, config(), id)).toBe('failed');
      expect(await undoPaid(db, id, FINANCE)).toEqual({ ok: false, error: 'in_quickbooks' });
      answer = standard;
      await queueEntry(db, (await getConnection(db))!, id);
      expect(await sendEntry(db, config(), id)).toBe('sent');
      expect(key()).toBe(first);
    });

    it('never undoes a payment that is being sent', async () => {
      await connect();
      await map();
      const id = await paid();
      await queueEntry(db, (await getConnection(db))!, id);
      // The undo has written but not committed when the scheduled run claims the entry: the run waits, and sends nothing.
      let sending: Promise<string> | undefined;
      await sql.begin(async (tx) => {
        await tx.unsafe(`UPDATE expense_requests SET status = 'approved', paid_on = NULL WHERE id = ${id}`);
        sending = sendEntry(db, config(), id);
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(posts()).toEqual([]);
      });
      expect(await sending).toBe('failed');
      expect(posts()).toEqual([]);
      // The run was first: the write itself refuses, although the entry was still waiting when the undo looked.
      const second = await paid();
      await queueEntry(db, (await getConnection(db))!, second);
      const racing: AppDb = {
        prepare: (text) => db.prepare(text),
        batch: async (statements) => {
          await sql.unsafe(`UPDATE expense_quickbooks_entries SET status = 'sending' WHERE request_id = ${second}`);
          return db.batch(statements);
        },
      };
      expect(await undoPaid(racing, second, FINANCE)).toEqual({ ok: false, error: 'in_quickbooks' });
      expect(await status(second)).toBe('paid');
    });

    it('sends nothing without an account for every code', async () => {
      await connect();
      await map();
      const id = await paid(input([[100, '100'], [100, '101']]));
      await queueEntry(db, (await getConnection(db))!, id);
      expect(await sendEntry(db, config(), id)).toBe('failed');
      expect(posts()).toEqual([]);
      expect((await listUnsent(db))[0]).toMatchObject({ entry_status: 'failed', last_error: 'expenses.qbo.err.unmapped' });
      expect(await undoPaid(db, id, FINANCE)).toMatchObject({ ok: true });
      expect(await getEntry(db, id)).toBeNull();
    });

    it('renews the sign-in once for simultaneous requests, and asks to reconnect when it ended', async () => {
      await connect();
      await sql.unsafe(`UPDATE expense_quickbooks SET access_expires_at = '2020-01-01 00:00:00'`);
      calls = [];
      const wait = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
      const sessions = await Promise.all([1, 2].map(() => openSession(db, config(), { wait })));
      expect(calls).toHaveLength(1);
      expect(sessions[0].session.accessToken).toBe(sessions[1].session.accessToken);
      await sql.unsafe(`UPDATE expense_quickbooks SET access_expires_at = '2020-01-01 00:00:00'`);
      answer = () => json({ error: 'invalid_grant' }, 400);
      await expect(openSession(db, config())).rejects.toThrow('invalid_grant');
      expect((await getConnection(db))!.state).toBe('reconnect');
    });

    it('forgets everything on disconnect, and the mapping when another company is connected', async () => {
      await connect();
      await map();
      await connect('usd', '456');
      expect((await getConnection(db))!).toMatchObject({ realm_id: '456', bank_account_id: '' });
      expect(await sql.unsafe('SELECT 1 FROM expense_quickbooks_accounts')).toHaveLength(0);
      expect(await disconnect(db, config(), (await getConnection(db))!)).toBe(true);
      expect(await getConnection(db)).toBeNull();
    });
  });
});
