import type { AppDb, AppStatement } from './appDb';
import { normalizeEmail } from './identityNormalize';

type IdentifierRow = { id: number; identifier: string; display_value?: string };

// Every page is one query of the request, and D1 limits them (1,000 on the Free plan). A check reads the whole directory.
const PAGE_SIZE = 5_000;

// An address is in use when a person, a household or an account has it, or had it: a link counts also when it has
// ended. An account recovery with a first approval reserves its new address, and the database refuses any other link
// to it. A sign-up that was not finished stores the address too, but gives it to nobody.
const CONTACT_IN_USE = `(EXISTS (SELECT 1 FROM person_contact_links l WHERE l.contact_point_id=c.id)
    OR EXISTS (SELECT 1 FROM household_contact_links h WHERE h.contact_point_id=c.id)
    OR EXISTS (SELECT 1 FROM verified_contact_owners o WHERE o.contact_point_id=c.id)
    OR EXISTS (SELECT 1 FROM identity_recovery_holds r JOIN identity_recovery_cases a ON a.id=r.case_id
      WHERE r.reachable_contact_point_id=c.id AND (a.state='approved' OR (a.state='open' AND a.expires_at>datetime('now')))))`;
/** What the database raises for a link to an address that a recovery has just reserved, after the checks above. */
export const ADDRESS_RESERVED = 'identity_recovery_reachable_person_link_conflict';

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

/**
 * Repeats that check directly before the new link, when another request may still have been saving a link to the
 * address. In PostgreSQL every link takes this lock itself (0031), so taking it one statement earlier changes no order
 * of locks. Keep the first check before the insert into people: a second import of the same file then waits there and
 * holds no lock for a person, whose id can be the same number as that of a contact. D1 runs one batch at a time and needs neither.
 */
export function staffContactRecheckStatements(db: AppDb, input: { normalized: string; display: string }): AppStatement[] {
  return db.supportsRowLocks ? [
    db.prepare(`SELECT pg_advisory_xact_lock(id) FROM contact_points WHERE kind='email' AND normalized_value=?1`).bind(input.normalized),
    staffContactPointStatement(db, input),
  ] : [];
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
