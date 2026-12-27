// Shared by the pages with an expense form: what the form shows before and after a post, and where it reads from.
import type { AppDb } from './appDb';
import { centsToDecimal } from './givingExport';
import { budgetYears, listBudgetLines, type BudgetLine } from './expenseBudget';
import { currentBudgetYear, type ExpenseSettings } from './expenseSettings';
import { MAX_ITEMS } from './expenseModel';
import type { ExpenseItem } from './expenseDb';

export interface ItemRow { date: string; description: string; amount: string; code: string }
const BLANK: ItemRow = { date: '', description: '', amount: '', code: '' };
const FIRST_ROWS = 4;

const padded = (rows: ItemRow[], extra: number): ItemRow[] =>
  [...rows, ...Array.from({ length: Math.max(FIRST_ROWS - rows.length, extra) }, () => ({ ...BLANK }))].slice(0, MAX_ITEMS);

/** Rows for saved items, with a few empty ones after them. */
export const rowsOf = (items: readonly ExpenseItem[]): ItemRow[] =>
  padded(items.map((i) => ({ date: i.spent_on, description: i.description, amount: centsToDecimal(i.amount_cents), code: i.line_code })), items.length ? 1 : 0);

/** The rows as they were posted, so nothing typed is lost. `more` adds empty ones. */
export function postedRows(fd: FormData, more: boolean): ItemRow[] {
  const column = (name: string) => fd.getAll(name).map((v) => (typeof v === 'string' ? v : ''));
  const [dates, descriptions, amounts, codes] = ['item_date', 'item_description', 'item_amount', 'item_code'].map(column);
  const rows = descriptions.map((description, i) => ({ date: dates[i] ?? '', description, amount: amounts[i] ?? '', code: codes[i] ?? '' }));
  return padded(rows, more ? 4 : 0);
}

/** Budget years a request can be booked to: last year's until it is closed, this one, and any later one with a budget. */
export async function yearChoices(db: AppDb, settings: ExpenseSettings): Promise<number[]> {
  const current = currentBudgetYear(settings);
  const known = (await budgetYears(db)).filter((year) => year >= current - 1);
  return [...new Set([current, ...known])].sort((a, b) => b - a);
}

/** The chosen year and its lines. An unknown year falls back to `fallback`. */
export async function chosenYear(db: AppDb, years: readonly number[], wanted: unknown, fallback: number): Promise<{ year: number; lines: BudgetLine[]; codes: Set<string> }> {
  const year = years.includes(Number(wanted)) ? Number(wanted) : fallback;
  const lines = await listBudgetLines(db, year);
  return { year, lines, codes: new Set(lines.map((l) => l.code)) };
}
