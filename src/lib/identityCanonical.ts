import type { AppDb } from './appDb';
import { normalizeEmail, normalizeName } from './identityNormalize';

export const IDENTITY_CANONICAL_NORMALIZATION_VERSION = 1;
export const IDENTITY_CANONICAL_REFRESH_LIMIT = 32;

type StalePerson = { person_id: number; email: string; display_name: string };
export type CanonicalRefreshResult = Readonly<{ complete: boolean; refreshed: number; failed: boolean }>;

/** The index holds at most 512 bytes. A longer value gets no key, so that every row can be brought up to date. */
function indexKey(value: string | null): string | null {
  return value !== null && new TextEncoder().encode(value).byteLength <= 512 ? value : null;
}

/** False for an address that has no key: nobody can tell from the index whether a profile has it. */
export function identityIndexHolds(value: string): boolean { return indexKey(value) !== null; }

function exactKeyStatement(db: AppDb, row: StalePerson) {
  return db.prepare(`INSERT INTO identity_person_canonical_keys
    (person_id,legacy_email_key,normalized_name_key,normalization_version,is_current,source_email,source_display_name,updated_at)
    VALUES(?1,?2,?3,?4,1,?5,?6,datetime('now'))
    ON CONFLICT(person_id) DO UPDATE SET legacy_email_key=excluded.legacy_email_key,
      normalized_name_key=excluded.normalized_name_key,normalization_version=excluded.normalization_version,is_current=1,
      source_email=excluded.source_email,source_display_name=excluded.source_display_name,updated_at=datetime('now')`)
    .bind(row.person_id, indexKey(normalizeEmail(row.email)), indexKey(normalizeName(row.display_name)), IDENTITY_CANONICAL_NORMALIZATION_VERSION,
      row.email, row.display_name);
}

export function exactIdentityPersonCanonicalKeyStatement(db: AppDb, input: {
  personId: number; email: string; displayName: string;
}) {
  return exactKeyStatement(db, { person_id: input.personId, email: input.email, display_name: input.displayName });
}

/**
 * Refreshes at most one small indexed batch. Source snapshots are checked by
 * database triggers, so a concurrent person edit can only make this fail stale.
 */
export async function refreshIdentityPersonCanonicalKeys(
  db: AppDb,
  options: Readonly<{ limit?: number }> = {},
): Promise<CanonicalRefreshResult> {
  const limit = options.limit ?? IDENTITY_CANONICAL_REFRESH_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw new Error('identity_canonical_refresh_invalid');
  try {
    const stale = await db.prepare(`SELECT k.person_id,p.email,p.display_name FROM identity_person_canonical_keys k
      JOIN people p ON p.id=k.person_id WHERE k.is_current=0 ORDER BY k.person_id LIMIT ?1`)
      .bind(limit + 1).all<StalePerson>();
    const selected = stale.results.slice(0, limit);
    // Each guarded upsert is independently safe. Avoid coupling registry
    // maintenance to the later account-mutation transaction boundary.
    for (const row of selected) await exactKeyStatement(db, row).run();
    return Object.freeze({ complete: stale.results.length <= limit, refreshed: selected.length, failed: false });
  } catch {
    return Object.freeze({ complete: false, refreshed: 0, failed: true });
  }
}

const REINDEX_BATCH = 256;
const REINDEX_ROUNDS = 4;
const REINDEX_AFTER_CONFLICT = 8;

/**
 * Refreshes up to 1,024 rows, so that a sign-up can finish the index after a large change instead of meeting it
 * again and again. Each round is one read and one batch, because D1 limits the queries of one request (1,000 on the Free plan). A batch
 * that meets a concurrent person edit is repeated row by row for a small part.
 */
export async function reindexIdentityPersonCanonicalKeysWithin(db: AppDb): Promise<CanonicalRefreshResult> {
  let refreshed = 0;
  try {
    for (let round = 0; round < REINDEX_ROUNDS; round++) {
      const stale = await db.prepare(`SELECT k.person_id,p.email,p.display_name FROM identity_person_canonical_keys k
        JOIN people p ON p.id=k.person_id WHERE k.is_current=0 ORDER BY k.person_id LIMIT ?1`)
        .bind(REINDEX_BATCH + 1).all<StalePerson>();
      const selected = stale.results.slice(0, REINDEX_BATCH);
      if (selected.length > 0) await db.batch(selected.map((row) => exactKeyStatement(db, row)));
      refreshed += selected.length;
      if (stale.results.length <= REINDEX_BATCH) return Object.freeze({ complete: true, refreshed, failed: false });
    }
    return Object.freeze({ complete: false, refreshed, failed: false });
  } catch {
    const rest = await refreshIdentityPersonCanonicalKeys(db, { limit: REINDEX_AFTER_CONFLICT });
    return Object.freeze({ ...rest, refreshed: refreshed + rest.refreshed });
  }
}

/**
 * Completes the index row of a person created earlier in the same batch, whose id is not known yet. The insert
 * trigger on people has already written the row with its source values.
 */
export function newIdentityPersonCanonicalKeyStatement(db: AppDb, input: { email: string; displayName: string }) {
  return db.prepare(`UPDATE identity_person_canonical_keys SET legacy_email_key=?1,normalized_name_key=?2,
      normalization_version=?3,is_current=1,updated_at=datetime('now')
    WHERE person_id=(SELECT id FROM people WHERE email=?4)`)
    .bind(indexKey(normalizeEmail(input.email)), indexKey(normalizeName(input.displayName)), IDENTITY_CANONICAL_NORMALIZATION_VERSION, input.email);
}

/** Maintenance entrypoint for setup/admin jobs; request paths use one bounded batch. */
export async function reindexIdentityPersonCanonicalKeys(db: AppDb, maxBatches = 10_000): Promise<number> {
  if (!Number.isSafeInteger(maxBatches) || maxBatches < 1) throw new Error('identity_canonical_reindex_invalid');
  let refreshed = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const result = await refreshIdentityPersonCanonicalKeys(db, { limit: 256 });
    refreshed += result.refreshed;
    if (result.failed) throw new Error('identity_canonical_reindex_failed');
    if (result.complete) return refreshed;
  }
  throw new Error('identity_canonical_reindex_incomplete');
}
