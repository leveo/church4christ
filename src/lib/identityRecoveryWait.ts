// The waiting period between the two approvals of an account recovery. It exists so that the
// account owner can stop the recovery, so it counts from the moment the notice with the block
// link was sent, to every earlier verified email address.
import type { AppDb } from './appDb';

/** An address may stop counting from this long after the first approval. */
export const UNDELIVERABLE_AFTER_HOURS = 48;
/**
 * The mail service's code for an address that it does not deliver to. No other code counts.
 * "At least one recipient is suppressed and Drop suppressed recipients is off, or the sender
 * address is suppressed."
 * https://developers.cloudflare.com/email-service/api/send-emails/workers-api/
 */
export const REFUSED_ADDRESS_CODE = 'E_RECIPIENT_SUPPRESSED';
/**
 * In so many different clock hours the notice must have been answered with that code. That takes
 * more than 24 hours, which is how long the mail service by default avoids an address after a soft
 * bounce. The code does not tell apart the seven days after some hard bounces.
 * https://developers.cloudflare.com/email-service/concepts/suppressions/
 */
export const REFUSED_IN_HOURS = 26;
/**
 * The code can also mean the sender address. So one answer from this many last hours must lie
 * between two emails that the mail service accepted from the same sender for somebody else.
 */
export const PROOF_WITHIN_HOURS = 24;
/** The outbox makes at most this many attempts for one notice; its table accepts no more. */
export const MAX_NOTICE_ATTEMPTS = 100;

export type RecoveryHoldPeriod = Readonly<{ case_id: number; created_at: string; not_before_at: string; expires_at: string }>;

/** When the second approval becomes possible. Times are UTC, as stored. */
export type IdentityRecoverySecondApproval =
  | Readonly<{ status: 'from'; at: string }>
  /** At least one notice has not been sent yet. */
  | Readonly<{ status: 'waiting' }>
  /** The mail service refuses an address; from `at` on, if it still accepts other email. */
  | Readonly<{ status: 'refused'; at: string }>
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

const REFUSED_DETAIL = `'<% ${REFUSED_ADDRESS_CODE}>'`;
/** Emails with the notice to this address since the notice exists. */
const notices = (alias: string) => `email_log ${alias} WHERE ${alias}.kind='identityRecoveryHold'
  AND lower(${alias}.to_email)=cp.normalized_value AND ${alias}.created_at>=o.created_at`;
const refusals = (alias: string) => `${notices(alias)} AND ${alias}.status='failed' AND ${alias}.detail LIKE ${REFUSED_DETAIL}`;
const LAST_ATTEMPT = `(SELECT MAX(r.created_at) FROM identity_recovery_notification_receipts r WHERE r.outbox_id=o.id AND r.event='claimed')`;

/** The mail service refuses this address: often enough, at the last attempt, and without an accepted email in between. */
const REFUSED = `(o.state='failed' AND o.last_error_code='send_failed'
  AND (SELECT COUNT(DISTINCT substr(answer.created_at,1,13)) FROM ${refusals('answer')})>=${REFUSED_IN_HOURS}
  AND EXISTS (SELECT 1 FROM ${refusals('newest')} AND newest.created_at>=${LAST_ATTEMPT})
  AND NOT EXISTS (SELECT 1 FROM ${notices('another')} AND another.created_at>=${LAST_ATTEMPT}
    AND (another.status<>'failed' OR another.detail IS NULL OR another.detail NOT LIKE ${REFUSED_DETAIL}))
  AND NOT EXISTS (SELECT 1 FROM email_log own WHERE own.created_at>=o.created_at
    AND own.status<>'failed' AND lower(own.to_email)=cp.normalized_value))`;

/** An email that the mail service accepted from the sender of `answer`, for somebody else. */
const accepted = (alias: string) => `email_log ${alias} WHERE ${alias}.status='sent' AND lower(${alias}.to_email)<>cp.normalized_value
  AND substr(${alias}.detail,1,length(answer.detail)-${REFUSED_ADDRESS_CODE.length + 1})=replace(answer.detail,' ${REFUSED_ADDRESS_CODE}','')`;
const OTHERS_ACCEPTED = `EXISTS (SELECT 1 FROM ${refusals('answer')}
  AND answer.created_at>=datetime('now','-${PROOF_WITHIN_HOURS} hours')
  AND EXISTS (SELECT 1 FROM ${accepted('earlier')}
    AND earlier.created_at<answer.created_at AND earlier.created_at>=datetime(answer.created_at,'-1 hour'))
  AND EXISTS (SELECT 1 FROM ${accepted('later')}
    AND later.created_at>answer.created_at AND later.created_at<=datetime(answer.created_at,'+1 hour')))`;

/**
 * One row for each earlier verified email address of a case: the time its waiting period counts
 * from, or NULL while there is none. That is the time the notice was sent. An address that the
 * mail service refuses, while it accepts email for others, counts from the parameter
 * `undeliverable`. Anything that is missing in the log keeps the address counting. A case
 * without an email address has no rows.
 *
 * Attempts and the email log carry the database's time and are compared only with each other
 * and its clock; the approvals and `sent_at` carry the Worker's.
 */
const noticeStarts = (caseId: string, undeliverable: string, columns = '') => `SELECT CASE
    WHEN o.state='sent' THEN o.sent_at
    WHEN ${REFUSED} AND ${OTHERS_ACCEPTED} THEN CAST(${undeliverable} AS TEXT)
    END AS start_at${columns}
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
  const { results } = await db.prepare(noticeStarts('?1', '?2',
    `,o.state,o.attempt_count,o.lease_expires_at,CASE WHEN ${REFUSED} THEN 1 ELSE 0 END AS refused`))
    .bind(hold.case_id, undeliverable).all<{ start_at: string | null; state: string | null; attempt_count: number | null;
      lease_expires_at: string | null; refused: number }>();
  const unsent = results.some((row) => row.start_at === null && (row.state === null
    || (row.attempt_count! >= MAX_NOTICE_ATTEMPTS && !(row.state === 'claimed' && row.lease_expires_at! > now))));
  if (unsent) return { status: 'unsent' };
  // The earliest a waiting notice can count from is now, or when its address may stop counting.
  const soonest = now < undeliverable ? now : undeliverable;
  const start = results.map((row) => row.start_at ?? (row.refused ? undeliverable : soonest))
    .reduce((latest, at) => (at > latest ? at : latest), hold.created_at);
  const at = format(time(start) + waitMs(hold));
  // The hourly attempts are used up by then, so none can lie between two other emails.
  const lastAttempt = format(time(hold.created_at) + (MAX_NOTICE_ATTEMPTS - 1) * 60 * 60_000);
  if (at > lastAttempt && now < at && results.some((row) => row.refused)) return { status: 'too_late', at: hold.expires_at };
  if (at >= hold.expires_at) return { status: 'too_late', at: hold.expires_at };
  if (results.some((row) => row.start_at === null && !row.refused)) return { status: 'waiting' };
  // Whether other email is accepted counts on the day of the approval, not before.
  return { status: results.some((row) => row.refused && (row.start_at === null || now < at)) ? 'refused' : 'from', at };
}
