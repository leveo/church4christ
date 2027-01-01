// A recovery request that has ended is marked as expired and recorded in the audit history. Until
// then the database reserves its new address. A sign-up, a change of email, a provisional person and a
// recovery run these statements before they link the address; the hourly job does the rest.
// Order of locks on PostgreSQL for a second approval, a block link, a sign-up and a change of email: first these
// requests, by id, then the locks that the database takes for a decision, an address or a link.
import type { AppDb, AppStatement } from './appDb';

const ENDED = "state='open' AND expires_at<=?1 AND (CAST(?2 AS INTEGER) IS NULL OR contact_point_id=?2)";

/** For the batch that links the address. Without `contactPointId` every ended request is marked. */
export function expireEndedRecoveries(db: AppDb, now: string, contactPointId: number | null = null): AppStatement[] {
  return [
    // PostgreSQL: a second writer waits here and then finds nothing left to record.
    ...(db.supportsRowLocks ? [db.prepare(`SELECT id FROM identity_recovery_cases WHERE ${ENDED} ORDER BY id FOR UPDATE`)] : []),
    db.prepare(`INSERT INTO identity_audit_events(campus_id,event_type,subject_person_id,contact_point_id,metadata_json)
      SELECT campus_id,'identity_recovery_expired',person_id,contact_point_id,
        '{"caseId":'||id||',"sourceVersion":'||source_version||'}'
      FROM identity_recovery_cases WHERE ${ENDED}`),
    db.prepare(`UPDATE identity_recovery_cases SET state='expired',resolved_at=?1,version=version+1 WHERE ${ENDED}`),
  ].map((statement) => statement.bind(now, contactPointId));
}

/**
 * For the start of a batch that decides a request. On PostgreSQL it waits until nobody else is changing the request,
 * and the statements after it see the result. With `ended` it also locks the requests that `expireEndedRecoveries` marks.
 */
export function lockRecovery(db: AppDb, caseId: number, ended?: { now: string; contactPointId: number }): AppStatement[] {
  return db.supportsRowLocks ? [
    db.prepare('SET TRANSACTION ISOLATION LEVEL READ COMMITTED'),
    ended ? db.prepare(`SELECT id FROM identity_recovery_cases WHERE id=?3 OR (${ENDED}) ORDER BY id FOR UPDATE`)
      .bind(ended.now, ended.contactPointId, caseId)
      : db.prepare('SELECT id FROM identity_recovery_cases WHERE id=?1 FOR UPDATE').bind(caseId),
  ] : [];
}

/** Hourly: mark every request that has ended. */
export async function runIdentityRecoveryExpiry(db: AppDb, now = new Date().toISOString().slice(0, 19).replace('T', ' ')): Promise<void> {
  await db.batch([
    ...(db.supportsRowLocks ? [db.prepare('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')] : []),
    ...expireEndedRecoveries(db, now),
  ]);
}
