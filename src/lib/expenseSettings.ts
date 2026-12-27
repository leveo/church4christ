// Settings of the expenses feature. It is part of Giving and off until finance turns it on.
import type { AppDb } from './appDb';
import type { SessionUser } from './types';
import { hasAreaAccess } from './adminAreas';
import { getSettings, setSettings } from './settings';
import { CHURCH_CURRENCY } from './money';
import { budgetYearOf } from './expenseModel';
import { todayInTz } from './dates';
import { scopeDatabase } from './campusScope';
import { isApprover } from './expenseDb';
import type { MemberNavKey } from './memberNavigation';

export interface ExpenseSettings {
  enabled: boolean;
  /** Shown to members above the form. */
  instructions: string;
  /** Requests of at least this total need a receipt. 0: always. */
  receiptFromCents: number;
  /** First month of the budget year, 1-12. */
  yearStartMonth: number;
  /** Where finance is told about work. Empty: everybody with the finance flag. */
  notifyEmail: string;
  currency: string;
}

const KEYS = {
  enabled: 'expenses.enabled',
  instructions: 'expenses.instructions',
  receiptFrom: 'expenses.receipt_from_cents',
  yearStart: 'expenses.year_start_month',
  notify: 'expenses.notify_email',
} as const;

export async function getExpenseSettings(db: AppDb): Promise<ExpenseSettings> {
  const s = await getSettings(db, [...Object.values(KEYS), 'giving.currency']);
  const month = Number(s[KEYS.yearStart] ?? 1);
  const currency = (s['giving.currency'] ?? '').trim().toLowerCase();
  return {
    enabled: s[KEYS.enabled] === '1',
    instructions: s[KEYS.instructions] ?? '',
    receiptFromCents: /^\d{1,9}$/.test(s[KEYS.receiptFrom] ?? '') ? Number(s[KEYS.receiptFrom]) : 0,
    yearStartMonth: Number.isInteger(month) && month >= 1 && month <= 12 ? month : 1,
    notifyEmail: s[KEYS.notify] ?? '',
    currency: /^[a-z]{3}$/.test(currency) ? currency : CHURCH_CURRENCY,
  };
}

export async function saveExpenseSettings(db: AppDb, input: Omit<ExpenseSettings, 'currency'>): Promise<void> {
  await setSettings(db, {
    [KEYS.enabled]: input.enabled ? '1' : '0',
    [KEYS.instructions]: input.instructions,
    [KEYS.receiptFrom]: String(input.receiptFromCents),
    [KEYS.yearStart]: String(input.yearStartMonth),
    [KEYS.notify]: input.notifyEmail,
  });
}

/** Finance: people with the finance flag, and admins with the Giving area. The same test as the Giving pages. */
export const isExpenseFinance = (user: SessionUser | null): user is SessionUser =>
  user !== null && (hasAreaAccess(user, 'giving') || user.finance === 1);

/**
 * The database of the one campus these pages work on. Budgets, approvers and the QuickBooks company belong to a
 * campus, so a super admin looking at all campuses works on the main one instead of changing every campus at once.
 */
export const expenseDatabase = (locals: Pick<App.Locals, 'campusMode' | 'db' | 'rawDb'>): AppDb =>
  locals.campusMode === 'campus' ? locals.db : scopeDatabase(locals.rawDb, 1);

export const expenseCampusId = (locals: Pick<App.Locals, 'campusMode' | 'campus'>): number =>
  locals.campusMode === 'campus' && locals.campus ? locals.campus.id : 1;

export const currentBudgetYear = (settings: ExpenseSettings): number => budgetYearOf(todayInTz(), settings.yearStartMonth);

/** The expense links a member sees in the portal: none until finance turns expenses on, approvals only for approvers. */
export async function expenseNavigation(locals: Pick<App.Locals, 'campusMode' | 'db' | 'rawDb' | 'modules' | 'user'>): Promise<Set<MemberNavKey>> {
  if (!locals.modules.has('giving') || !locals.user) return new Set();
  const db = expenseDatabase(locals);
  if (!(await getExpenseSettings(db)).enabled) return new Set();
  return new Set<MemberNavKey>((await isApprover(db, locals.user.id)) ? ['expenses', 'approvals'] : ['expenses']);
}
