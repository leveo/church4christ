import type { AppDb, AppStatement } from './appDb';
import { normalizeEmail } from './identityNormalize';

type IdentifierRow = { id: number; identifier: string; display_value?: string };

// Every page is one query of the request, and D1 Free allows 50. A check reads the whole directory.
const PAGE_SIZE = 5_000;

// An address is in use when a person, a household or an account has it, or had it: a link counts also when it has
// ended. A sign-up that was not finished stores the address too, but gives it to nobody.
const CONTACT_IN_USE = `(EXISTS (SELECT 1 FROM person_contact_links l WHERE l.contact_point_id=c.id)
    OR EXISTS (SELECT 1 FROM household_contact_links h WHERE h.contact_point_id=c.id)
    OR EXISTS (SELECT 1 FROM verified_contact_owners o WHERE o.contact_point_id=c.id))`;

/**
 * Makes the next statement of the batch see a link to the address that another request was still saving. Every link
 * takes this lock in PostgreSQL (0031). Use it after the insert into people, as a sign-up does, so that two requests
 * for one address wait in the same order. D1 runs one batch at a time and needs no lock.
 */
export function staffContactLockStatements(db: AppDb, normalized: string): AppStatement[] {
  return db.supportsRowLocks ? [db.prepare(`SELECT pg_advisory_xact_lock(id) FROM contact_points
    WHERE kind='email' AND normalized_value=?1`).bind(normalized)] : [];
}

/**
 * Stores the address of a person that staff add. It leaves an address that nobody uses as it is. For one in use,
 * the plain insert meets the unique index and rolls the whole batch back, also when the link appeared after the
 * collision check.
 */
export function staffContactPointStatement(db: AppDb, input: { normalized: string; display: string }): AppStatement {
  return db.prepare(`INSERT INTO contact_points(kind,normalized_value,display_value)
    SELECT 'email',?1,?2 WHERE NOT EXISTS (
      SELECT 1 FROM contact_points c WHERE c.kind='email' AND c.normalized_value=?1 AND NOT ${CONTACT_IN_USE})`)
    .bind(input.normalized, input.display);
}

function comparisonForm(value: string): string {
  return value.trim().normalize('NFC').toLocaleLowerCase('und');
}

async function scanRows(
  db: AppDb,
  firstSql: string,
  nextSql: string,
  remaining: Map<string, number[]>,
  collisions: boolean[],
): Promise<void> {
  let cursor: number | null = null;
  while (remaining.size > 0) {
    const statement: AppStatement = cursor === null
      ? db.prepare(firstSql)
      : db.prepare(nextSql).bind(cursor);
    const { results } = await statement.all<IdentifierRow>();
    for (const row of results) {
      // normalizeEmail is the canonical comparison. comparisonForm is a
      // conservative fallback for malformed legacy rows that are textually
      // equivalent after the same NFC/case transform but fail current syntax.
      const forms = [normalizeEmail(row.identifier), comparisonForm(row.identifier)];
      if (row.display_value !== undefined) {
        forms.push(normalizeEmail(row.display_value), comparisonForm(row.display_value));
      }
      for (const form of forms) {
        if (form === null) continue;
        const indexes = remaining.get(form);
        if (!indexes) continue;
        for (const index of indexes) collisions[index] = true;
        remaining.delete(form);
      }
    }
    if (remaining.size === 0 || results.length < PAGE_SIZE) break;
    cursor = results[results.length - 1].id;
  }
}

/**
 * Conservative application-normalized identity collision scan. SQL LOWER is
 * intentionally forbidden here because D1 and Postgres do not share Unicode
 * case/NFC semantics. Invalid candidate contacts fail closed as collisions.
 */
export async function emailIdentityCollisionMask(
  db: AppDb,
  values: readonly string[],
): Promise<boolean[]> {
  const collisions = values.map(() => false);
  const remaining = new Map<string, number[]>();
  values.forEach((value, index) => {
    const normalized = normalizeEmail(value);
    if (normalized === null) {
      collisions[index] = true;
      return;
    }
    const indexes = remaining.get(normalized) ?? [];
    indexes.push(index);
    remaining.set(normalized, indexes);
  });
  if (remaining.size === 0) return collisions;

  await scanRows(
    db,
    'SELECT id, email AS identifier FROM people ORDER BY id LIMIT 5000',
    'SELECT id, email AS identifier FROM people WHERE id > ? ORDER BY id LIMIT 5000',
    remaining,
    collisions,
  );
  if (remaining.size === 0) return collisions;
  await scanRows(
    db,
    `SELECT id, normalized_value AS identifier, display_value FROM contact_points c WHERE kind = 'email' AND ${CONTACT_IN_USE} ORDER BY id LIMIT 5000`,
    `SELECT id, normalized_value AS identifier, display_value FROM contact_points c WHERE kind = 'email' AND id > ? AND ${CONTACT_IN_USE} ORDER BY id LIMIT 5000`,
    remaining,
    collisions,
  );
  return collisions;
}

export async function hasEmailIdentityCollision(db: AppDb, value: string): Promise<boolean> {
  return (await emailIdentityCollisionMask(db, [value]))[0] ?? true;
}
