import type { AppDb, AppStatement } from './appDb';
import { scopeDatabase } from './campusScope';
import type { EmailEnv } from './email';
import { deliveryErrorLabel } from './identityDelivery';
import {
  sendIdentityRecoveryCompletedNotice,
  sendIdentityRecoveryHoldNotice,
  sendIdentityRecoveryNotice,
} from './identityNotify';
import {
  decryptIdentityRecoveryPayload,
  encryptIdentityRecoveryPayload,
  hmacIdentityRecoveryValue,
  identityRecoveryKeyMaterial,
  type IdentityRecoveryKeyEnv,
  type IdentityRecoveryKeyMaterial,
} from './identityRecoveryKey';
import { MAX_NOTICE_ATTEMPTS } from './identityRecoveryWait';
import { loadDict } from './i18n';
import { storedLocale } from './localeSettings';
import type { Locale } from './locales';

export type IdentityRecoveryNotificationCategory = 'request_old_contact' | 'hold_old_contact' | 'completed_old_contact';
type DeliveryEnv = IdentityRecoveryKeyEnv & EmailEnv;

function format(date: Date): string {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function parseInstant(value: string): Date {
  const date = new Date(`${value.replace(' ', 'T')}Z`);
  if (!Number.isFinite(date.getTime()) || format(date) !== value) throw new Error('identity_recovery_outbox_clock_invalid');
  return date;
}

/** A completion notice stays news for as long as a recovery request may stay open. */
const COMPLETED_NOTICE_DAYS = 7;

type NotificationInput = Readonly<{
  caseId: number;
  category: IdentityRecoveryNotificationCategory;
  recipient: string;
  contactPointId?: number;
  locale: Locale;
  vetoToken?: string;
}>;

export async function prepareIdentityRecoveryNotification(db: AppDb, env: IdentityRecoveryKeyEnv,
  input: NotificationInput): Promise<AppStatement | null> {
  if (!Number.isSafeInteger(input.caseId) || input.caseId <= 0) return null;
  const normalized = input.recipient.trim().toLowerCase();
  const contactPointId = input.contactPointId ?? await db.prepare("SELECT id FROM contact_points WHERE kind='email' AND normalized_value=?1")
    .bind(normalized).first<number>('id');
  if (!contactPointId) return null;
  const material = await identityRecoveryKeyMaterial(db, env);
  const recipientHash = await hmacIdentityRecoveryValue(material, 'notification-recipient', normalized);
  const payload = input.category === 'hold_old_contact'
    ? await encryptIdentityRecoveryPayload(material, input.vetoToken ?? '')
    : null;
  // A block link belongs to one approval, so its notice is stored together with that approval.
  return db.prepare(`INSERT INTO identity_recovery_notification_outbox
      (case_id,category,contact_point_id,recipient_hash,locale,payload_key_id,payload_ciphertext)
    VALUES(?1,?2,?3,?4,?5,?6,?7)
    ${input.category === 'hold_old_contact' ? '' : 'ON CONFLICT(case_id,category,contact_point_id) DO NOTHING'}`)
    .bind(input.caseId, input.category, contactPointId, recipientHash, input.locale,
      input.category === 'hold_old_contact' ? material.keyId : null, payload);
}

/** The notices about a new request in one statement. Without recipients it reads instead, so the steps are the same for every address. */
export async function prepareRecoveryRequestNotices(db: AppDb, material: IdentityRecoveryKeyMaterial, input: Readonly<{
  caseId: number; locale: Locale; recipients: readonly Readonly<{ contact_point_id: number; normalized_value: string }>[];
}>): Promise<AppStatement> {
  if (!input.recipients.length) {
    return db.prepare('SELECT id FROM identity_recovery_notification_outbox WHERE case_id=?1').bind(input.caseId);
  }
  const values = await Promise.all(input.recipients.map(async (recipient) => [recipient.contact_point_id,
    await hmacIdentityRecoveryValue(material, 'notification-recipient', recipient.normalized_value.trim().toLowerCase())]));
  return db.prepare(`INSERT INTO identity_recovery_notification_outbox(case_id,category,contact_point_id,recipient_hash,locale)
    VALUES ${values.map((_, index) => `(?1,'request_old_contact',?${2 * index + 3},?${2 * index + 4},?2)`).join(',')}
    ON CONFLICT(case_id,category,contact_point_id) DO NOTHING`).bind(input.caseId, input.locale, ...values.flat());
}

export async function enqueueIdentityRecoveryNotification(db: AppDb, env: IdentityRecoveryKeyEnv,
  input: NotificationInput): Promise<boolean> {
  const statement = await prepareIdentityRecoveryNotification(db, env, input);
  if (!statement) return false;
  const inserted = await statement.run();
  return inserted.meta.changes > 0;
}

type OutboxRow = {
  id: number;
  category: IdentityRecoveryNotificationCategory;
  attempt_count: number;
  normalized_value: string;
  locale: Locale;
  payload_key_id: string | null;
  payload_ciphertext: string | null;
  campus_id: number | null;
};

/**
 * Send the waiting notices that still describe their case. A request or hold notice needs an
 * open, unexpired case; a completion notice needs a recent approval. Every other row stays in
 * the outbox unsent, as a record. Notices with the fewest attempts go first.
 */
export async function deliverIdentityRecoveryNotifications(db: AppDb, env: DeliveryEnv, input: Readonly<{
  caseId?: number;
  now?: string;
  limit?: number;
  /** Only notices that nobody has tried to send yet. */
  firstAttempt?: boolean;
}> = {}): Promise<{ attempted: number; sent: number; failed: number }> {
  const material = await identityRecoveryKeyMaterial(db, env);
  const now = input.now ?? format(new Date());
  const nowDate = parseInstant(now);
  const completedSince = format(new Date(nowDate.getTime() - COMPLETED_NOTICE_DAYS * 24 * 60 * 60_000));
  const limit = Number.isSafeInteger(input.limit) && (input.limit ?? 0) > 0 ? Math.min(input.limit!, 50) : 25;
  const { results } = await db.prepare(`SELECT o.id,o.category,o.attempt_count,cp.normalized_value,o.locale,o.payload_key_id,o.payload_ciphertext,
      (SELECT m.campus_id FROM campus_memberships m JOIN campuses own ON own.id=m.campus_id AND own.active=1
        WHERE m.person_id=c.person_id AND m.active=1
        ORDER BY CASE WHEN m.campus_id=c.campus_id THEN 0 ELSE 1 END,own.is_default DESC,own.id LIMIT 1) campus_id
    FROM identity_recovery_notification_outbox o JOIN contact_points cp ON cp.id=o.contact_point_id AND cp.kind='email'
      JOIN identity_recovery_cases c ON c.id=o.case_id
    WHERE (CAST(?1 AS INTEGER) IS NULL OR o.case_id=?1) AND o.attempt_count<${input.firstAttempt ? 1 : MAX_NOTICE_ATTEMPTS} AND (
      o.state IN ('pending','failed') OR (o.state='claimed' AND o.lease_expires_at<=?2)
    ) AND (
      (o.category IN ('request_old_contact','hold_old_contact') AND c.state='open' AND c.expires_at>?2)
      OR (o.category='completed_old_contact' AND c.state='approved' AND c.resolved_at>?4)
    ) ORDER BY o.attempt_count,o.id LIMIT ?3`).bind(input.caseId ?? null, now, limit, completedSince).all<OutboxRow>();
  let attempted = 0;
  let sent = 0;
  let failed = 0;
  for (const row of results) {
    const rawLease = crypto.randomUUID();
    const leaseHash = await hmacIdentityRecoveryValue(material, 'notification-lease', rawLease);
    const leaseExpiresAt = format(new Date(nowDate.getTime() + 5 * 60_000));
    const claimed = await db.prepare(`UPDATE identity_recovery_notification_outbox
      SET state='claimed',attempt_count=attempt_count+1,lease_token_hash=?1,lease_expires_at=?2,last_error_code=NULL,sent_at=NULL
      WHERE id=?3 AND attempt_count=?5 AND (state IN ('pending','failed') OR (state='claimed' AND lease_expires_at<=?4))`)
      .bind(leaseHash, leaseExpiresAt, row.id, now, row.attempt_count).run();
    // D1 includes the append-only transition receipt in `changes`; the guarded
    // row update is still a single-winner CAS, while a lost claim reports zero.
    if (claimed.meta.changes === 0) continue;
    attempted += 1;
    let ok = false;
    let errorCode: 'send_failed' | 'payload_invalid' = 'send_failed';
    try {
      const locale = await storedLocale(db, row.locale);
      await loadDict(locale);
      // Staff read the email log of their campus, so the email belongs to one of the person, not of the request.
      const mail = scopeDatabase(db, row.campus_id);
      if (row.category === 'request_old_contact') {
        ok = await sendIdentityRecoveryNotice(env, mail, { to: row.normalized_value, locale });
      } else if (row.category === 'completed_old_contact') {
        ok = await sendIdentityRecoveryCompletedNotice(env, mail, { to: row.normalized_value, locale });
      } else {
        const vetoToken = await decryptIdentityRecoveryPayload(material, row.payload_key_id ?? '', row.payload_ciphertext ?? '');
        if (!/^[A-Za-z0-9_-]{43}$/u.test(vetoToken)) throw new Error('identity_recovery_outbox_payload_invalid');
        ok = await sendIdentityRecoveryHoldNotice(env, mail, { to: row.normalized_value, locale, vetoToken });
      }
    } catch {
      errorCode = 'payload_invalid';
    }
    if (ok) {
      // The waiting period counts from here, so this is the time after sending.
      const sentAt = input.now ?? format(new Date());
      const acknowledged = await db.prepare(`UPDATE identity_recovery_notification_outbox
        SET state='sent',lease_token_hash=NULL,lease_expires_at=NULL,last_error_code=NULL,sent_at=?1
        WHERE id=?2 AND state='claimed' AND lease_token_hash=?3`).bind(sentAt, row.id, leaseHash).run();
      if (acknowledged.meta.changes > 0) sent += 1;
    } else {
      // The outbox id leads operators to the case; the address stays out of the log.
      console.error(JSON.stringify({
        event: 'identity_recovery_notice_failed', outboxId: row.id, category: row.category, error: errorCode,
      }));
      const acknowledged = await db.prepare(`UPDATE identity_recovery_notification_outbox
        SET state='failed',lease_token_hash=NULL,lease_expires_at=NULL,last_error_code=?1,sent_at=NULL
        WHERE id=?2 AND state='claimed' AND lease_token_hash=?3`).bind(errorCode, row.id, leaseHash).run();
      if (acknowledged.meta.changes > 0) failed += 1;
    }
  }
  return { attempted, sent, failed };
}

/** For pages: send the new notices of a case once. The hourly job alone repeats a failed one. */
export function deliverNewIdentityRecoveryNotifications(db: AppDb, env: DeliveryEnv, caseId: number) {
  return deliverIdentityRecoveryNotifications(db, env, { caseId, firstAttempt: true });
}

/** Hourly bounded fallback; request waitUntil delivery is only a latency hint. */
export async function runIdentityRecoveryNotificationSweep(env: DeliveryEnv, db: AppDb) {
  try {
    return await deliverIdentityRecoveryNotifications(db, env, { limit: 25 });
  } catch (error) {
    // Named here because a scheduled run reports only its last failure.
    console.error(JSON.stringify({ event: 'identity_recovery_notices_failed', error: deliveryErrorLabel(error) }));
    throw error;
  }
}
