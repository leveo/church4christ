// What the expense pages share: labels, badges and small form helpers. Text is in the main dictionary (expenses.*).
import { t } from './i18n';
import type { Locale } from './locales';
import { isValidDateStr, utcToDatetimeLocal } from './dates';
import { badgeActive, badgeInactive, badgeScheduled } from './adminUi';
import type { ExpenseAccess, ExpenseError, ExpenseEvent, ExpenseFilter, ExpenseItem } from './expenseDb';
import { EXPENSE_STATUSES, type ExpenseKind, type ExpenseStatus, type PaymentMethod } from './expenseModel';

const STATUS_BADGE: Record<ExpenseStatus, string> = {
  draft: badgeInactive, unrouted: badgeScheduled, pending: badgeScheduled, needs_info: badgeScheduled,
  approved: badgeActive, declined: badgeInactive, paid: badgeActive, withdrawn: badgeInactive,
};
export const statusBadgeClass = (status: ExpenseStatus): string => STATUS_BADGE[status];

/** Members see one word for "waiting": that nobody could be asked is finance's business. */
export const statusLabel = (lang: Locale, status: ExpenseStatus, finance = false): string =>
  t(lang, `expenses.status.${status === 'unrouted' && !finance ? 'pending' : status}`);
export const kindLabel = (lang: Locale, kind: ExpenseKind): string => t(lang, `expenses.kind.${kind}`);
export const methodLabel = (lang: Locale, method: PaymentMethod): string => t(lang, `expenses.method.${method}`);
export const problemText = (lang: Locale, error: ExpenseError): string => t(lang, `expenses.problem.${error}`);

/** "7010 · Supplies", or the text for a line without a budget code. */
export const codeLabel = (lang: Locale, item: Pick<ExpenseItem, 'line_code' | 'line_name'>): string =>
  item.line_code ? [item.line_code, item.line_name].filter(Boolean).join(' · ') : t(lang, 'expenses.noCode');

/** The history a person may read: internal entries are for approvers and finance. */
export const visibleEvents = (events: readonly ExpenseEvent[], access: ExpenseAccess): ExpenseEvent[] =>
  events.filter((e) => access !== 'requester' || e.internal === 0);

/** A trimmed text field of a post, cut to `max` characters. */
export const field = (fd: FormData, name: string, max = 2000): string => {
  const value = fd.get(name);
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
};

/** A positive id from a path or a form, or null. */
export const idOf = (value: unknown): number | null =>
  typeof value === 'string' && /^[1-9]\d{0,8}$/.test(value) ? Number(value) : null;

/** A stored UTC time as "2026-03-04 15:30" on the church's clock. */
export const localTime = (utcSql: string): string => utcToDatetimeLocal(utcSql).replace('T', ' ');

// ── the finance list ─────────────────────────────────────────────────────────

/** The filters in a query string. Anything malformed is dropped. */
export function expenseFilter(params: URLSearchParams): ExpenseFilter {
  const text = (name: string) => (params.get(name) ?? '').trim().slice(0, 100);
  const date = (name: string) => (isValidDateStr(text(name)) ? text(name) : undefined);
  const status = EXPENSE_STATUSES.find((s) => s === text('status') && s !== 'draft');
  return {
    ...(status ? { status } : {}),
    ...(/^\d{4}$/.test(text('year')) ? { year: Number(text('year')) } : {}),
    ...(text('code') ? { code: text('code') } : {}),
    ...(date('from') ? { from: date('from') } : {}),
    ...(date('to') ? { to: date('to') } : {}),
    ...(text('q') ? { q: text('q') } : {}),
  };
}

export function filterQuery(filter: ExpenseFilter): string {
  const query = new URLSearchParams(Object.entries(filter).map(([key, value]) => [key, String(value)])).toString();
  return query ? `?${query}` : '';
}
