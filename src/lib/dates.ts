// Date helpers. Church scheduling is anchored to a fixed timezone
// (America/Chicago by default); day-of-week arithmetic runs on the DATE STRING
// re-parsed as UTC midnight, so it is immune to DST because no zoned instants
// are ever added or subtracted. datetime-local <-> UTC conversion is DST-aware
// and returns SQL-comparable strings (space separator, no 'Z') matching D1's
// datetime('now').
import { isHanScript, localeMeta, type Locale } from './locales';

const DAY_MS = 86_400_000;
const DEFAULT_TZ = 'America/Chicago';
/** The church's fixed reporting time zone (statements and year totals bucket here). */
export const CHURCH_TZ = DEFAULT_TZ;

/** Strict YYYY-MM-DD that is also a real calendar date. */
export function isValidDateStr(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** 'YYYY-MM-DD' for the given instant (default: now) as seen in `tz`. */
export function todayInTz(tz: string = DEFAULT_TZ, now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** Shift a 'YYYY-MM-DD' by `n` days (UTC-anchored → DST-immune). */
export function addDays(dateStr: string, n: number): string {
  return new Date(new Date(`${dateStr}T00:00:00Z`).getTime() + n * DAY_MS).toISOString().slice(0, 10);
}

/**
 * From `fromDateStr`, the next date whose day-of-week is `weekday` (0=Sunday …
 * 6=Saturday). Returns `fromDateStr` itself when it already falls on `weekday`.
 */
export function nextWeekday(fromDateStr: string, weekday: number): string {
  const cur = new Date(`${fromDateStr}T00:00:00Z`).getUTCDay();
  return addDays(fromDateStr, (((weekday - cur) % 7) + 7) % 7);
}

/**
 * From `dateStr`, the same day-of-month `n` months later ('YYYY-MM-DD'), or null
 * when that target month has no such day (e.g. the 31st in a 30-day month).
 * Powers monthly recurrence: "same day-of-month; skip months lacking the day".
 * UTC-anchored, so it is immune to DST.
 */
export function addMonthsSameDom(dateStr: string, n: number): string | null {
  const [y, m, d] = dateStr.split('-').map(Number);
  const total = y * 12 + (m - 1) + n;
  const ny = Math.floor(total / 12);
  const nm = ((total % 12) + 12) % 12; // 0-based month
  const daysInMonth = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  if (d > daysInMonth) return null;
  const pad = (v: number) => String(v).padStart(2, '0');
  return `${ny}-${pad(nm + 1)}-${pad(d)}`;
}

/** Add `minutes` to a UTC 'YYYY-MM-DD HH:MM:SS' string, returning the same shape.
 *  (datetimeLocalToUtc produces this shape; occurrence ends_at = starts_at + duration.) */
export function addMinutesToUtcSql(utcSql: string, minutes: number): string {
  const ms = new Date(utcSql.replace(' ', 'T') + 'Z').getTime() + minutes * 60_000;
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

/** The current instant as a UTC 'YYYY-MM-DD HH:MM:SS' string, comparable with
 *  D1's datetime('now') and the stored starts_at/ends_at occurrence columns. */
export function toUtcSql(now: Date = new Date()): string {
  return now.toISOString().slice(0, 19).replace('T', ' ');
}

// Han locales keep the numeric-unit style ("2026年7月5日 星期日") that ICU renders
// with different spacing and weekday words; every other locale goes through Intl
// with the registry's Intl tag.
const HAN_WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

function utcDate(dateStr: string): { y: number; m: number; d: number; when: Date } {
  const [y, m, d] = dateStr.split('-').map(Number);
  return { y, m, d, when: new Date(Date.UTC(y, m - 1, d)) };
}

/** Human-readable date: en -> 'July 5, 2026', zh -> '2026年7月5日'. */
export function formatDate(dateStr: string, locale: Locale): string {
  const { y, m, d, when } = utcDate(dateStr);
  if (isHanScript(locale)) return `${y}年${m}月${d}日`;
  return new Intl.DateTimeFormat(localeMeta(locale).intl, {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(when);
}

/** Calendar date with weekday: en -> 'Sunday, July 5, 2026', zh -> '2026年7月5日 星期日'.
 *  `short` gives en 'Sun, Jul 5' / zh '7月5日 周日' for tight spaces. Pure date math in UTC. */
export function formatDateWithWeekday(dateStr: string, locale: Locale, short = false): string {
  const { y, m, d, when } = utcDate(dateStr);
  if (isHanScript(locale)) {
    const wd = HAN_WEEKDAYS[when.getUTCDay()];
    return short ? `${m}月${d}日 周${wd}` : `${y}年${m}月${d}日 星期${wd}`;
  }
  return new Intl.DateTimeFormat(localeMeta(locale).intl, {
    timeZone: 'UTC',
    weekday: short ? 'short' : 'long',
    ...(short ? {} : { year: 'numeric' }),
    month: short ? 'short' : 'long',
    day: 'numeric',
  }).format(when);
}

/** Just the short weekday: en 'Sun', zh '周日'. */
export function weekdayShort(dateStr: string, locale: Locale): string {
  const { when } = utcDate(dateStr);
  if (isHanScript(locale)) return `周${HAN_WEEKDAYS[when.getUTCDay()]}`;
  return new Intl.DateTimeFormat(localeMeta(locale).intl, { timeZone: 'UTC', weekday: 'short' }).format(when);
}

/** Sunday-first column headings for a month grid: en 'Sun'..'Sat', zh '日'..'六'. */
export function weekdayHeadings(locale: Locale): string[] {
  if (isHanScript(locale)) return [...HAN_WEEKDAYS];
  const fmt = new Intl.DateTimeFormat(localeMeta(locale).intl, { timeZone: 'UTC', weekday: 'short' });
  // 2026-01-04 is a Sunday.
  return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(Date.UTC(2026, 0, 4 + i))));
}

/** Short month name for a badge: en 'Jul', zh '7月'. */
export function monthShort(dateStr: string, locale: Locale): string {
  const { m, when } = utcDate(dateStr);
  if (isHanScript(locale)) return `${m}月`;
  return new Intl.DateTimeFormat(localeMeta(locale).intl, { month: 'short', timeZone: 'UTC' }).format(when);
}

/** Inclusive date-string bounds for a 'YYYY-MM' month. The end is the '-31'
 *  sentinel: string comparison against real 'YYYY-MM-DD' rows is safe for
 *  shorter months (ported from the reference stack). */
export function monthRange(ym: string): { start: string; end: string } {
  return { start: `${ym}-01`, end: `${ym}-31` };
}

/** Month heading from a 'YYYY-MM' key: en → 'July 2026', zh → '2026年7月'. */
export function formatMonth(yearMonth: string, locale: Locale): string {
  const [y, m] = yearMonth.split('-').map(Number);
  if (isHanScript(locale)) return `${y}年${m}月`;
  return new Intl.DateTimeFormat(localeMeta(locale).intl, {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'long',
  }).format(new Date(Date.UTC(y, m - 1, 1)));
}

/** Elapsed time in words, in whole hours and from two days on in whole days: en -> '7 hours ago'. */
export function formatAgo(at: Date, locale: Locale, now: Date = new Date()): string {
  const hours = Math.max(0, Math.floor((now.getTime() - at.getTime()) / 3_600_000));
  const ago = new Intl.RelativeTimeFormat(localeMeta(locale).intl);
  return hours < 48 ? ago.format(-hours, 'hour') : ago.format(-Math.floor(hours / 24), 'day');
}

const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

function wallClock(instant: Date, tz: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
}

/**
 * Convert an admin <input type="datetime-local"> value ('YYYY-MM-DDTHH:MM'),
 * interpreted in `tz` (DST-aware), to a UTC 'YYYY-MM-DD HH:MM:SS' string
 * comparable with D1's datetime('now'). Returns null on invalid input.
 * Nonexistent local times inside the spring-forward hole resolve to a nearby
 * instant; ambiguous fall-back times pick one of the two possible instants —
 * both are fine for publish scheduling.
 */
export function datetimeLocalToUtc(local: string, tz: string = DEFAULT_TZ): string | null {
  const m = LOCAL_RE.exec(local);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]), h = Number(m[4]), mi = Number(m[5]);
  const fields = Date.UTC(y, mo - 1, d, h, mi);
  const check = new Date(fields);
  // Date.UTC silently normalizes rollover (2026-02-30 → Mar 2); reject it.
  if (
    check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d ||
    check.getUTCHours() !== h || check.getUTCMinutes() !== mi
  ) return null;
  // Start from the instant whose UTC wall clock matches the input, then correct
  // by the observed `tz` offset; converges in <=2 passes outside the
  // spring-forward hole (loop is capped either way).
  let guess = fields;
  for (let i = 0; i < 3; i++) {
    const diff = fields - Date.parse(`${wallClock(new Date(guess), tz)}:00Z`);
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess).toISOString().slice(0, 19).replace('T', ' ');
}

/** UTC 'YYYY-MM-DD HH:MM:SS' → `tz` 'YYYY-MM-DDTHH:MM' for datetime-local inputs ('' if null/invalid). */
export function utcToDatetimeLocal(utcSql: string | null, tz: string = DEFAULT_TZ): string {
  if (!utcSql) return '';
  const d = new Date(utcSql.replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return '';
  return wallClock(d, tz);
}
