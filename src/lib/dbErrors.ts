// Database error classification shared by the D1 and Postgres backends.

const SQLITE_TEXT = /UNIQUE constraint failed/i;
const POSTGRES_TEXT = 'duplicate key value violates unique constraint';

function hasUniqueText(text: unknown): boolean {
  return typeof text === 'string' && (SQLITE_TEXT.test(text) || text.includes(POSTGRES_TEXT));
}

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

/**
 * True for a unique-constraint violation on either backend: D1/SQLite's
 * 'UNIQUE constraint failed' text, or Postgres SQLSTATE 23505 (postgres.js sets
 * `.code`) and its message. The error itself and every `cause` under it are
 * checked. Never throws: a value that cannot be inspected is not a violation.
 */
export function isUniqueViolation(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (read(current, 'code') === '23505' || hasUniqueText(read(current, 'message')) || hasUniqueText(stringOf(current))) {
      return true;
    }
    current = read(current, 'cause');
  }
  return false;
}
