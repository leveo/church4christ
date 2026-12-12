// Database error classification shared by the D1 and Postgres backends.

interface Violation {
  /** SQLSTATE, which postgres.js sets as `.code`. */
  codes: readonly string[];
  /** SQLite's own wording, part of every D1 message for this constraint. */
  sqliteText: RegExp;
  /** Postgres's wording, for an error that reached us without its code. */
  postgresTexts: readonly string[];
}

const UNIQUE: Violation = {
  codes: ['23505'],
  sqliteText: /UNIQUE constraint failed/i,
  postgresTexts: ['duplicate key value violates unique constraint'],
};
const FOREIGN_KEY: Violation = {
  // 23001 and the second wording are what PostgreSQL 18 reports when a RESTRICT rule
  // refuses a delete or update; earlier versions report 23503 for it.
  codes: ['23503', '23001'],
  sqliteText: /FOREIGN KEY constraint failed/i,
  postgresTexts: ['violates foreign key constraint', 'violates RESTRICT setting of foreign key constraint'],
};
const CHECK: Violation = {
  codes: ['23514'],
  sqliteText: /CHECK constraint failed/i,
  postgresTexts: ['violates check constraint'],
};

// Each read is guarded on its own, so one property that throws cannot hide a match
// that another shows.
function read(value: unknown, key: 'code' | 'message' | 'cause'): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function stringOf(value: unknown): string {
  try {
    return String(value);
  } catch {
    return ''; // e.g. a null-prototype object
  }
}

/** True when the error itself or any `cause` under it matches. Never throws. */
function someInChain(error: unknown, matches: (current: unknown) => boolean): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (matches(current)) return true;
    current = read(current, 'cause');
  }
  return false;
}

function someText(current: unknown, matches: (text: string) => boolean): boolean {
  const message = read(current, 'message');
  return (typeof message === 'string' && matches(message)) || matches(stringOf(current));
}

function isViolation(error: unknown, { codes, sqliteText, postgresTexts }: Violation): boolean {
  return someInChain(error, (current) =>
    codes.includes(read(current, 'code') as string)
    || someText(current, (text) => sqliteText.test(text) || postgresTexts.some((wording) => text.includes(wording))));
}

/**
 * True for a unique-constraint violation on either backend: D1/SQLite's
 * 'UNIQUE constraint failed' text, or Postgres SQLSTATE 23505 (postgres.js sets
 * `.code`) and its message. The error itself and every `cause` under it are
 * checked. Never throws: a value that cannot be inspected is not a violation.
 *
 * On Postgres a trigger can raise the code itself (`USING ERRCODE = '23505'`) and
 * then counts as one. D1 has no such code: there the same trigger shows only its
 * name, so a caller that cares looks for it with `databaseErrorMentions`. Both
 * points hold for the two tests below as well.
 */
export function isUniqueViolation(error: unknown): boolean {
  return isViolation(error, UNIQUE);
}

/** Like isUniqueViolation, for a missing parent or a child that still needs its parent (23503, or 23001 from PostgreSQL 18). */
export function isForeignKeyViolation(error: unknown): boolean {
  return isViolation(error, FOREIGN_KEY);
}

/** Like isUniqueViolation, for a CHECK constraint (23514). A NOT NULL violation is not one. */
export function isCheckViolation(error: unknown): boolean {
  return isViolation(error, CHECK);
}

/**
 * True when the error, or a `cause` under it, mentions one of these texts exactly
 * as written: the name a trigger raises, or D1's SQLITE_CONSTRAINT marker, which
 * D1 adds to every write a constraint or a trigger refuses. Never throws.
 */
export function databaseErrorMentions(error: unknown, ...texts: string[]): boolean {
  return someInChain(error, (current) => someText(current, (text) => texts.some((wanted) => text.includes(wanted))));
}
