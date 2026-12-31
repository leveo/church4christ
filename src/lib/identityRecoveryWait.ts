// The waiting period between the two approvals of an account recovery. It exists so that the
// account owner can stop the recovery, so it counts from the moment the notice with the block
// link was sent, to every earlier verified email address.
import type { AppDb } from './appDb';

/** A notice may count as undeliverable from this long after the first approval. */
export const UNDELIVERABLE_AFTER_HOURS = 48;
/** The hourly job makes one attempt a run, so this many refusals take about a day. */
export const UNDELIVERABLE_REFUSALS = 24;
/** The outbox makes at most this many attempts for one notice; its table accepts no more. */
export const MAX_NOTICE_ATTEMPTS = 100;
/** So many refusals must fall within an hour of an email that did go out to somebody else. */
export const REFUSALS_BESIDE_WORKING_MAIL = 3;

export type RecoveryHoldPeriod = Readonly<{ case_id: number; created_at: string; not_before_at: string; expires_at: string }>;

/** When the second approval becomes possible. Times are UTC, as stored. */
export type IdentityRecoverySecondApproval =
  | Readonly<{ status: 'from'; at: string }>
  /** At least one notice has not been sent yet. */
  | Readonly<{ status: 'waiting' }>
  /** At least one notice has not been sent, and no attempt is left for it. */
  | Readonly<{ status: 'unsent' }>
  /** The request ends at `at`, before the waiting period can be over. */
  | Readonly<{ status: 'too_late'; at: string }>
  /** The request ended at `at`. */
  | Readonly<{ status: 'ended'; at: string }>;

const time = (value: string) => Date.parse(`${value.replace(' ', 'T')}Z`);
const format = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const waitMs = (hold: RecoveryHoldPeriod) => time(hold.not_before_at) - time(hold.created_at);
const undeliverableFrom = (hold: RecoveryHoldPeriod) => format(time(hold.created_at) + UNDELIVERABLE_AFTER_HOURS * 60 * 60_000);

/**
 * One row for each earlier verified email address of a case: the time its waiting period counts
 * from, or NULL while there is none. That is the time the notice was sent. An address that
 * keeps refusing the notice, while the site's other email goes out, counts from the parameter
 * `undeliverable`. A case without an email address has no rows.
 *
 * Attempts and the email log carry the database's time and are compared only with each other;
 * the approvals and `sent_at` carry the Worker's.
 */
const noticeStarts = (caseId: string, undeliverable: string) => `SELECT CASE
    WHEN o.state='sent' THEN o.sent_at
    WHEN o.state='failed' AND o.last_error_code='send_failed'
      AND (SELECT COUNT(*) FROM identity_recovery_notification_receipts r
        WHERE r.outbox_id=o.id AND r.event='failed' AND r.error_code='send_failed')>=${UNDELIVERABLE_REFUSALS}
      AND NOT EXISTS (SELECT 1 FROM email_log own WHERE own.created_at>=o.created_at
        AND own.status<>'failed' AND lower(own.to_email)=cp.normalized_value)
      AND (SELECT COUNT(*) FROM identity_recovery_notification_receipts r
        WHERE r.outbox_id=o.id AND r.event='failed' AND r.error_code='send_failed'
          AND EXISTS (SELECT 1 FROM email_log other
            WHERE other.created_at BETWEEN datetime(r.created_at,'-1 hour') AND datetime(r.created_at,'+1 hour')
              AND other.status<>'failed' AND lower(other.to_email)<>cp.normalized_value))>=${REFUSALS_BESIDE_WORKING_MAIL}
      THEN CAST(${undeliverable} AS TEXT)
    END AS start_at,o.state,o.attempt_count,o.lease_expires_at
  FROM identity_recovery_owner_snapshots s
  JOIN contact_points cp ON cp.id=s.contact_point_id AND cp.kind='email'
  LEFT JOIN identity_recovery_notification_outbox o
    ON o.case_id=s.case_id AND o.contact_point_id=s.contact_point_id AND o.category='hold_old_contact'
  WHERE s.case_id=${caseId} AND s.snapshot_role='target_auth'`;

/** SQL that is true once every waiting period of the case is over; see `waitPeriodBindings`. */
export const waitPeriodOver = (caseId: string, latestStart: string, undeliverable: string) =>
  `NOT EXISTS (SELECT 1 FROM (${noticeStarts(caseId, undeliverable)}) n WHERE n.start_at IS NULL OR n.start_at>${latestStart})`;

/** Values for `latestStart` and `undeliverable`: a period that began by then is over at `now`. */
export function waitPeriodBindings(hold: RecoveryHoldPeriod, now: string): [latestStart: string, undeliverable: string] {
  return [format(time(now) - waitMs(hold)), undeliverableFrom(hold)];
}

export async function isWaitPeriodOver(db: AppDb, hold: RecoveryHoldPeriod, now: string): Promise<boolean> {
  return await db.prepare(`SELECT CASE WHEN ${waitPeriodOver('?1', '?2', '?3')} THEN 1 ELSE 0 END AS ok`)
    .bind(hold.case_id, ...waitPeriodBindings(hold, now)).first<number>('ok') === 1;
}

export async function getSecondApproval(db: AppDb, hold: RecoveryHoldPeriod, now: string): Promise<IdentityRecoverySecondApproval> {
  if (now >= hold.expires_at) return { status: 'ended', at: hold.expires_at };
  const undeliverable = undeliverableFrom(hold);
  const { results } = await db.prepare(noticeStarts('?1', '?2')).bind(hold.case_id, undeliverable).all<{
    start_at: string | null; state: string | null; attempt_count: number | null; lease_expires_at: string | null }>();
  const unsent = results.some((row) => row.start_at === null && (row.state === null
    || (row.attempt_count! >= MAX_NOTICE_ATTEMPTS && !(row.state === 'claimed' && row.lease_expires_at! > now))));
  if (unsent) return { status: 'unsent' };
  // The earliest a waiting notice can count from is now, or when it may count as undeliverable.
  const soonest = now < undeliverable ? now : undeliverable;
  const start = results.map((row) => row.start_at ?? soonest).reduce((latest, at) => (at > latest ? at : latest), hold.created_at);
  const at = format(time(start) + waitMs(hold));
  if (at >= hold.expires_at) return { status: 'too_late', at: hold.expires_at };
  return results.some((row) => row.start_at === null) ? { status: 'waiting' } : { status: 'from', at };
}
