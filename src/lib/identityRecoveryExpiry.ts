// A recovery request that has ended is marked as expired and recorded in the audit history. Until
// then the database reserves its new address, so a write that links a known address to a person
// has these statements before the link.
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

/** Hourly: mark every request that has ended. */
export async function runIdentityRecoveryExpiry(db: AppDb, now = new Date().toISOString().slice(0, 19).replace('T', ' ')): Promise<void> {
  await db.batch([
    ...(db.supportsRowLocks ? [db.prepare('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')] : []),
    ...expireEndedRecoveries(db, now),
  ]);
}
