// What the nightly backup last did, as two rows in the global `settings` table.
// Runtime-agnostic on purpose: the dashboard (Worker) and the doctor (Node) must
// agree on what counts as stale. Pass the UNSCOPED database: from a campus other
// than the first, the campus rewrite sends `settings` reads to campus_settings.

export const BACKUP_SUCCESS_KEY = 'backup.last_success';
export const BACKUP_FAILURE_KEY = 'backup.last_failure';

/** The only reasons ever stored: an error's own text can quote a token or a signed URL. */
export const BACKUP_FAILURE_REASONS = Object.freeze(['token', 'database', 'request', 'export', 'timeout', 'copy']);

// Backups are daily, so one missed night leaves the last success up to 48 hours old
// when the next run starts. The rest is room for that run to finish (15 minutes at most).
export const BACKUP_STALE_AFTER_MS = 49 * 60 * 60_000;

function parseRow(value) {
  if (typeof value !== 'string') return null;
  let row;
  try { row = JSON.parse(value); } catch { return null; }
  if (!row || typeof row !== 'object' || typeof row.at !== 'string') return null;
  const at = new Date(row.at);
  return Number.isNaN(at.getTime()) ? null : { ...row, at };
}

/** Reads the two stored rows; separate so the doctor can send it along with its other reads. */
export function backupStatusQuery(db) {
  return db.prepare('SELECT key, value FROM settings WHERE key IN (?,?)').bind(BACKUP_SUCCESS_KEY, BACKUP_FAILURE_KEY);
}

/** Current state from the two stored rows. Anything malformed counts as absent. */
export async function readBackupStatus(db, now = new Date(), query = backupStatusQuery(db)) {
  const { results } = await query.all();
  const rows = Object.fromEntries(results.map(({ key, value }) => [key, parseRow(value)]));
  const stored = rows[BACKUP_SUCCESS_KEY];
  const success = stored && /^backups\/\d{4}-\d{2}-\d{2}\.sql$/.test(stored.key)
    ? { at: stored.at, key: stored.key, size: Number.isSafeInteger(stored.size) ? stored.size : null,
        ...(stored.review && Number.isSafeInteger(stored.review.affected) && Array.isArray(stored.review.examples) ? { review: stored.review } : {}),
        ...(stored.manifest === 'matched' || stored.manifest === 'unconfirmed' ? { manifest: stored.manifest } : {}) }
    : null;
  const failed = rows[BACKUP_FAILURE_KEY];
  const failure = failed && BACKUP_FAILURE_REASONS.includes(failed.reason)
    ? { at: failed.at, reason: failed.reason, status: Number.isInteger(failed.status) ? failed.status : null }
    : null;
  // A success deletes the failure row, so a failure still present is the latest run.
  if (failure) return { state: 'failed', success, failure };
  if (!success) return { state: 'never', success, failure };
  return { state: now.getTime() - success.at.getTime() > BACKUP_STALE_AFTER_MS ? 'stale' : 'ok', success, failure };
}
