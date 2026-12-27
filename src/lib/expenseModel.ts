// Expenses, the part without a database: form and spreadsheet parsing, the budget year, and the rule that decides
// who has to sign next. Money is integer cents throughout.
import { parseUtf8CsvWithPhysicalRowNumbers, type CsvParseErrorCode } from './csvParse';
import { csvCell, unprotectCsvText } from './csv';
import { isValidDateStr } from './dates';

export const EXPENSE_STATUSES = ['draft', 'unrouted', 'pending', 'needs_info', 'approved', 'declined', 'paid', 'withdrawn'] as const;
export type ExpenseStatus = (typeof EXPENSE_STATUSES)[number];
export type ExpenseKind = 'reimbursement' | 'card' | 'direct';
export const PAYMENT_METHODS = ['check', 'transfer', 'cash', 'card'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/** The member may change the request (and its receipts) in these states. */
export const isEditable = (status: ExpenseStatus): boolean => status === 'draft' || status === 'needs_info';
/** Waiting for approval, whether or not somebody could be asked. */
export const isAwaitingApproval = (status: ExpenseStatus): boolean => status === 'pending' || status === 'unrouted';

export const MAX_ITEMS = 20;
export const MAX_LEVEL = 5;
const MAX_ITEM_CENTS = 100_000_000;
const MAX_BUDGET_CENTS = 2_000_000_000;

const DECIMAL_COMMA = /^\d{1,3}(?:\.\d{3})*,\d{2}$|^\d+,\d{2}$/;

/** "1,234.50", "$45" or "45,50" as cents; null when it is not a plain non-negative amount. No float arithmetic. */
export function amountToCents(text: string, max = MAX_ITEM_CENTS): number | null {
  let value = text.trim().replace(/^(?:[A-Za-z]{3}\s*)?\p{Sc}?\s*/u, '').replace(/\s/g, '');
  value = DECIMAL_COMMA.test(value) ? value.replace(/\./g, '').replace(',', '.') : value;
  if (!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.replace(/,/g, '').split('.');
  if (whole.length > 12) return null;
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return cents <= max ? cents : null;
}

/** The budget year a date falls in. A year that starts in July 2026 is called 2027, after the year it ends in. */
export function budgetYearOf(date: string, startMonth: number): number {
  const year = Number(date.slice(0, 4));
  return startMonth > 1 && Number(date.slice(5, 7)) >= startMonth ? year + 1 : year;
}

/** "2027-0042", or an empty string before the first submission. */
export const requestNumber = (r: { number_year: number | null; number_seq: number | null }): string =>
  r.number_year === null || r.number_seq === null ? '' : `${r.number_year}-${String(r.number_seq).padStart(4, '0')}`;

// ── the member's form ────────────────────────────────────────────────────────

export interface ExpenseItemInput { spentOn: string; description: string; amountCents: number; lineCode: string }
export interface ExpenseInput {
  kind: 'reimbursement' | 'card';
  purpose: string;
  payeeName: string;
  payeeAddress: string;
  paymentMethod: PaymentMethod;
  cardLast4: string;
  budgetYear: number;
  items: ExpenseItemInput[];
}
export type ExpenseFormResult = { ok: true; data: ExpenseInput } | { ok: false; errors: Record<string, string> };

const text = (fd: FormData, name: string): string => {
  const value = fd.get(name);
  return typeof value === 'string' ? value.trim() : '';
};
const texts = (fd: FormData, name: string): string[] => fd.getAll(name).map((v) => (typeof v === 'string' ? v.trim() : ''));

/** Item rows of a posted form. Rows left entirely blank are skipped; errors are keyed `item.<row>`. */
export function parseItems(
  fd: FormData,
  opts: { today: string; codes: ReadonlySet<string> },
  errors: Record<string, string>,
): ExpenseItemInput[] {
  const [dates, descriptions, amounts, codes] = ['item_date', 'item_description', 'item_amount', 'item_code'].map((n) => texts(fd, n));
  const items: ExpenseItemInput[] = [];
  const rows = Math.min(Math.max(descriptions.length, amounts.length), MAX_ITEMS);
  for (let row = 0; row < rows; row += 1) {
    const [date, description, amount, code] = [dates[row] ?? '', descriptions[row] ?? '', amounts[row] ?? '', codes[row] ?? ''];
    if (!date && !description && !amount) continue;
    const cents = amountToCents(amount);
    const problem = !isValidDateStr(date) ? 'errors.dateFormat'
      : date > opts.today ? 'expenses.err.futureDate'
        : !description ? 'errors.required'
          : description.length > 200 ? 'errors.tooLong'
            : !cents ? 'errors.amountInvalid'
              : code && !opts.codes.has(code) ? 'expenses.err.code' : '';
    if (problem) errors[`item.${row}`] = problem;
    else items.push({ spentOn: date, description, amountCents: cents!, lineCode: code });
  }
  if (items.length === 0 && !Object.keys(errors).some((k) => k.startsWith('item.'))) errors.items = 'expenses.err.noItems';
  return items;
}

export function parseExpenseForm(fd: FormData, opts: { today: string; codes: ReadonlySet<string>; years: readonly number[] }): ExpenseFormResult {
  const errors: Record<string, string> = {};
  const need = (name: string, max: number): string => {
    const value = text(fd, name);
    if (!value) errors[name] = 'errors.required';
    else if (value.length > max) errors[name] = 'errors.tooLong';
    return value;
  };
  const kind = text(fd, 'kind') === 'card' ? 'card' : 'reimbursement';
  const purpose = need('purpose', 500);
  const payeeName = need('payee_name', 100);
  const payeeAddress = text(fd, 'payee_address');
  if (payeeAddress.length > 300) errors.payee_address = 'errors.tooLong';
  const method = text(fd, 'payment_method') as PaymentMethod;
  const cardLast4 = kind === 'card' ? text(fd, 'card_last4') : '';
  if (kind === 'card') {
    if (!/^\d{4}$/.test(cardLast4)) errors.card_last4 = 'expenses.err.last4';
  } else if (!['check', 'transfer', 'cash'].includes(method)) errors.payment_method = 'errors.invalidOption';
  const budgetYear = Number(text(fd, 'budget_year'));
  if (!opts.years.includes(budgetYear)) errors.budget_year = 'errors.invalidOption';
  const items = parseItems(fd, opts, errors);
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    data: { kind, purpose, payeeName, payeeAddress, paymentMethod: kind === 'card' ? 'card' : method, cardLast4, budgetYear, items },
  };
}

// ── who signs next ───────────────────────────────────────────────────────────

/** `usable: false`: the person cannot sign in anymore. The level still has to be signed, by somebody else. */
export interface ApprovalRule { areaCode: string; lineCode: string; level: number; minAmountCents: number; personId: number; usable?: boolean }
/** One budget code of a request. `areaCode` is empty when the code is not in the budget. */
export interface ApprovalPart { lineCode: string; areaCode: string }
export interface ApprovalSignature { lineCode: string; level: number; personId: number }
export interface ApprovalAsk { lineCode: string; level: number; personIds: number[] }

export type ApprovalPlan =
  | { state: 'approved' }
  /** Everyone in `asks` is asked now. `missing` codes have nobody who may sign, so finance has to choose someone. */
  | { state: 'pending' | 'unrouted'; level: number; asks: ApprovalAsk[]; missing: string[] };

/** The rules of the narrowest scope that has any for this level: the line, else its area, else everything. */
function rulesFor(rules: readonly ApprovalRule[], part: ApprovalPart, level: number): ApprovalRule[][] {
  const at = rules.filter((r) => r.level === level);
  return [
    part.lineCode ? at.filter((r) => r.lineCode === part.lineCode && r.areaCode === part.areaCode) : [],
    part.areaCode ? at.filter((r) => r.lineCode === '' && r.areaCode === part.areaCode) : [],
    at.filter((r) => r.lineCode === '' && r.areaCode === ''),
  ].filter((scope) => scope.length > 0);
}

/**
 * What a request still needs. Each of its budget codes is signed at every level that has rules for it and for the
 * total of the request, lowest level first. The requester never signs, and one person never signs two levels of the
 * same code; when that leaves nobody in the narrowest scope, a wider one is asked. A code without any rule, or a level
 * whose people have all left, needs a signature from a person finance chooses.
 */
export function planApprovals(input: {
  parts: readonly ApprovalPart[];
  rules: readonly ApprovalRule[];
  signatures: readonly ApprovalSignature[];
  requesterId: number;
  totalCents: number;
}): ApprovalPlan {
  const rules = input.rules.filter((r) => r.minAmountCents <= input.totalCents);
  const needed = input.parts.map((part) => {
    const levels = Array.from({ length: MAX_LEVEL }, (_, i) => i + 1).filter((level) => rulesFor(rules, part, level).length > 0);
    return { part, levels: levels.length > 0 ? levels : [1] };
  });
  const signed = (lineCode: string, level: number) => input.signatures.some((s) => s.lineCode === lineCode && s.level === level);
  for (let level = 1; level <= MAX_LEVEL; level += 1) {
    const open = needed.filter(({ part, levels }) => levels.includes(level) && !signed(part.lineCode, level)).map(({ part }) => part);
    if (open.length === 0) continue;
    const asks: ApprovalAsk[] = [];
    const missing: string[] = [];
    for (const part of open) {
      const barred = new Set([input.requesterId, ...input.signatures.filter((s) => s.lineCode === part.lineCode).map((s) => s.personId)]);
      const scope = rulesFor(rules, part, level)
        .map((group) => [...new Set(group.filter((r) => r.usable !== false).map((r) => r.personId))].filter((id) => !barred.has(id)))
        .find((ids) => ids.length > 0);
      if (scope) asks.push({ lineCode: part.lineCode, level, personIds: scope });
      else missing.push(part.lineCode);
    }
    return { state: missing.length > 0 ? 'unrouted' : 'pending', level, asks, missing };
  }
  return { state: 'approved' };
}

// ── budget spreadsheet ───────────────────────────────────────────────────────

export interface BudgetLineInput { areaCode: string; areaName: string; code: string; name: string; amountCents: number }
export type BudgetProblem = { row: number | null; key: string };
export type BudgetParseResult = { ok: true; lines: BudgetLineInput[] } | { ok: false; problems: BudgetProblem[] };

export const BUDGET_COLUMNS = ['area_code', 'area_name', 'line_code', 'line_name', 'amount'] as const;
const BUDGET_LIMITS = { maxBytes: 1024 * 1024, maxRows: 2_001, maxColumns: 40, maxCellChars: 500 };
const MAX_PROBLEMS = 20;

const CSV_ERROR: Partial<Record<CsvParseErrorCode, string>> = {
  file_too_large: 'expenses.import.tooLarge',
  too_many_rows: 'expenses.import.tooLarge',
  invalid_utf8: 'expenses.import.encoding',
};

/** Column names people already have in their files, besides our own. Compared without case, spaces or punctuation. */
const COLUMN_NAMES: Record<(typeof BUDGET_COLUMNS)[number], readonly string[]> = {
  area_code: ['areacode', 'departmentcode', 'deptcode', 'ministrycode'],
  area_name: ['areaname', 'area', 'department', 'departmentname', 'dept', 'ministry'],
  line_code: ['linecode', 'code', 'account', 'accountcode', 'accountnumber', 'budgetcode'],
  line_name: ['linename', 'name', 'accountname', 'line', 'description'],
  amount: ['amount', 'budget', 'budgetamount', 'total', 'annualbudget'],
};

/** A budget file: a header row, then one row per line. Other columns are ignored, and so are rows without a code or a name. */
export function parseBudgetCsv(bytes: Uint8Array): BudgetParseResult {
  const parsed = parseUtf8CsvWithPhysicalRowNumbers(bytes, BUDGET_LIMITS);
  if (!parsed.ok) return { ok: false, problems: [{ row: parsed.row, key: CSV_ERROR[parsed.code] ?? 'expenses.import.unreadable' }] };
  const [header, ...rows] = parsed.rows;
  const names = (header ?? []).map((cell) => cell.replace(/^\uFEFF/, '').toLowerCase().replace(/[^a-z]/g, ''));
  const column = Object.fromEntries(
    BUDGET_COLUMNS.map((key) => [key, COLUMN_NAMES[key].map((name) => names.indexOf(name)).find((i) => i >= 0) ?? -1]),
  ) as Record<(typeof BUDGET_COLUMNS)[number], number>;
  if (column.line_code < 0 || column.line_name < 0 || column.amount < 0 || (column.area_code < 0 && column.area_name < 0)) {
    return { ok: false, problems: [{ row: 1, key: 'expenses.import.columns' }] };
  }
  const problems: BudgetProblem[] = [];
  const lines: BudgetLineInput[] = [];
  const seen = new Set<string>();
  const areaNames = new Map<string, string>();
  rows.forEach((cells, index) => {
    const cell = (key: (typeof BUDGET_COLUMNS)[number]) => (column[key] < 0 ? '' : unprotectCsvText((cells[column[key]] ?? '').trim()));
    const row = parsed.rowNumbers[index + 1];
    const code = cell('line_code');
    const name = cell('line_name');
    if (!code && !name) return;
    const areaCode = cell('area_code') || cell('area_name');
    const areaName = cell('area_name') || areaNames.get(areaCode) || areaCode;
    const rawAmount = cell('amount');
    const amountCents = rawAmount === '' || rawAmount === '-' ? 0 : amountToCents(rawAmount, MAX_BUDGET_CENTS);
    const problem = !code || !name || !areaCode ? 'expenses.import.missing'
      : new TextEncoder().encode(code).length > 40 || new TextEncoder().encode(areaCode).length > 40 || name.length > 120 || areaName.length > 120
        ? 'errors.tooLong'
        : seen.has(code) ? 'expenses.import.duplicate'
          : amountCents === null ? 'errors.amountInvalid' : '';
    if (problem) {
      if (problems.length < MAX_PROBLEMS) problems.push({ row, key: problem });
      return;
    }
    seen.add(code);
    if (!areaNames.has(areaCode)) areaNames.set(areaCode, areaName);
    lines.push({ areaCode, areaName: areaNames.get(areaCode)!, code, name, amountCents: amountCents! });
  });
  if (problems.length === 0 && lines.length === 0) problems.push({ row: null, key: 'expenses.import.empty' });
  return problems.length > 0 ? { ok: false, problems } : { ok: true, lines };
}

/** Rows as a CSV file. Text is protected against spreadsheet formulas; a negative number stays a number. */
export const csvFile = (rows: readonly (readonly (string | number | null)[])[]): string =>
  `\uFEFF${rows.map((row) => row.map((v) => (/^-\d+(?:\.\d+)?$/.test(String(v)) ? String(v) : csvCell(v))).join(',')).join('\r\n')}\r\n`;
