// A payment that Stripe reports for a registration that is cancelled already. The money is real, so it is always recorded.
// Under the lock of the event the registration gets its place back, with its people, when the place is still free
// and the event is not over.
// Otherwise it stays cancelled and counts as "paid, no place": staff see it at the event, in the giving ledger and in the
// payment operations, and decide. Nothing is refunded by itself.
//
// "Paid, no place" needs no column of its own: the history row PAID_NO_PLACE, a stored payment and an amount that is not
// fully refunded. It ends with the full refund or when staff mark it as settled (PAID_NO_PLACE_SETTLED).
import type { AppDb } from './appDb';
import { i18nJoin, type Locale } from './db';
import { activityStatement, demandOf, fitSql, guardedWrite, intLit } from './regAdminCore';

export const PAID_RESTORED = 'paid_restored';
export const PAID_NO_PLACE = 'paid_no_place';
export const PAID_NO_PLACE_SETTLED = 'paid_no_place_settled';

export interface LatePaymentInput {
  registrationId: number;
  requestId: string | null;
  sessionId: string;
  paymentIntentId: string | null;
  amountCents: number;
  currency: string;
}

/** `mismatch`: not a cancelled registration, or not its payment. `busy`: others changed it all the time; try again. */
export type LatePaymentResult = 'restored' | 'no_place' | 'converged' | 'mismatch' | 'busy';

interface LateRow {
  id: number; event_id: number; status: string; version: number; party_size: number;
  amount_cents: number; currency: string; session_id: string | null; payment_intent_id: string | null; request_matches: boolean | number;
}

const TRIES = 5;

export async function recordLateRegistrationPayment(db: AppDb, input: LatePaymentInput): Promise<LatePaymentResult> {
  for (let attempt = 0; attempt < TRIES; attempt += 1) {
    const reg = await db.prepare(
      `SELECT r.id, r.event_id, r.status, r.version, r.party_size, r.amount_cents, r.currency,
              r.stripe_checkout_session_id AS session_id, r.stripe_payment_intent_id AS payment_intent_id,
              EXISTS (SELECT 1 FROM church_private.stripe_checkout_requests q
                      WHERE q.request_id = CAST(?2 AS TEXT) AND q.registration_id = r.id) AS request_matches
       FROM registrations r WHERE r.id = ?1`,
    ).bind(input.registrationId, input.requestId).first<LateRow>();
    if (!reg || input.paymentIntentId === null || reg.amount_cents !== input.amountCents || reg.currency !== input.currency) return 'mismatch';
    const known = reg.session_id === input.sessionId || (reg.session_id === null && (reg.request_matches === true || reg.request_matches === 1));
    if (!known) return 'mismatch';
    // This payment was recorded before: the event came twice, or staff cancelled the registration after it was paid.
    if (reg.payment_intent_id === input.paymentIntentId) return 'converged';
    if (reg.status !== 'cancelled' || reg.payment_intent_id !== null) return 'mismatch';

    // The people who were cancelled with the registration: the latest ones, as many as were paid for.
    const { results: people } = await db.prepare(
      `SELECT id, ticket_type_id FROM reg_attendees WHERE registration_id = ?1
       ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, updated_at DESC, sort, id LIMIT ?2`,
    ).bind(reg.id, reg.party_size).all<{ id: number; ticket_type_id: number | null }>();
    const ids = people.map((person) => intLit(person.id)).join(',');
    const money = `stripe_payment_intent_id = ?2, stripe_checkout_session_id = ?3, payment_method = 'stripe'`;
    const requestDone = (held: string) => input.requestId === null ? [] : [db.prepare(
      `UPDATE church_private.stripe_checkout_requests
       SET state = 'resolved', request_json = NULL, session_url = NULL, next_reconcile_at = NULL, last_error = NULL, updated_at = datetime('now')
       WHERE request_id = CAST(?1 AS TEXT) AND registration_id = ?2 AND ${held}`,
    ).bind(input.requestId, reg.id)];

    const restored = await guardedWrite(db, reg, reg.version, (held) => [
      db.prepare(`UPDATE registrations SET status = 'confirmed', cancelled_at = NULL, confirmation_sent_at = NULL, ${money} WHERE id = ?1 AND ${held}`)
        .bind(reg.id, input.paymentIntentId, input.sessionId),
      ...(ids ? [db.prepare(`UPDATE reg_attendees SET status = 'active', updated_at = datetime('now') WHERE registration_id = ?1 AND id IN (${ids}) AND ${held}`).bind(reg.id)] : []),
      activityStatement(db, reg.id, null, PAID_RESTORED, null, held),
      ...requestDone(held),
    ], `EXISTS (SELECT 1 FROM reg_events le WHERE le.id = ${intLit(reg.event_id)} AND le.active = 1 AND COALESCE(le.ends_at, le.starts_at) > datetime('now'))
        AND ${fitSql(reg.event_id, demandOf(reg.party_size, people.map((person) => person.ticket_type_id)))}`);
    if (restored.claimed) return 'restored';

    // No place, or somebody changed the registration in between: then this claims nothing either, and it is read again.
    const recorded = await guardedWrite(db, reg, reg.version, (held) => [
      db.prepare(`UPDATE registrations SET ${money} WHERE id = ?1 AND ${held}`).bind(reg.id, input.paymentIntentId, input.sessionId),
      activityStatement(db, reg.id, null, PAID_NO_PLACE, null, held),
      ...requestDone(held),
    ]);
    if (recorded.claimed) return 'no_place';
  }
  return 'busy';
}

// ── What staff see ───────────────────────────────────────────────────────────

/** SQL: registration `alias` is paid, has no place, and nobody has settled it. */
export const paidNoPlaceSql = (alias: string): string =>
  `${alias}.status = 'cancelled' AND ${alias}.stripe_payment_intent_id IS NOT NULL AND ${alias}.refunded_cents < ${alias}.amount_cents
   AND EXISTS (SELECT 1 FROM reg_activity np WHERE np.registration_id = ${alias}.id AND np.action = '${PAID_NO_PLACE}')
   AND NOT EXISTS (SELECT 1 FROM reg_activity ns WHERE ns.registration_id = ${alias}.id AND ns.action = '${PAID_NO_PLACE_SETTLED}')`;

export interface PaidNoPlace {
  id: number;
  event_id: number;
  event_title: string | null;
  name: string;
  confirmation_no: string | null;
  /** What is still to be refunded. */
  open_cents: number;
  currency: string;
}

/** The registrations that were paid and have no place, oldest first: of one event, or of all events the database handle may see. */
export async function listPaidNoPlace(db: AppDb, locale: Locale, eventId: number | null = null): Promise<PaidNoPlace[]> {
  const { select, joins } = i18nJoin('reg_event_i18n', 'e', 'event_id', ['title'], locale);
  const { results } = await db.prepare(
    `SELECT r.id, r.event_id, r.name, r.confirmation_no, r.amount_cents - r.refunded_cents AS open_cents, r.currency, x.title AS event_title
     FROM registrations r JOIN (SELECT e.id, ${select} FROM reg_events e ${joins}) x ON x.id = r.event_id
     WHERE ${eventId === null ? '' : `r.event_id = ${intLit(eventId)} AND `}${paidNoPlaceSql('r')}
     ORDER BY r.id LIMIT 100`,
  ).all<PaidNoPlace>();
  return results;
}

/** Staff found another way than a refund: the registration is no longer shown as open. */
export async function settlePaidNoPlace(db: AppDb, registrationId: number, actor: number | null): Promise<boolean> {
  const result = await activityStatement(db, registrationId, actor, PAID_NO_PLACE_SETTLED, null, paidNoPlaceSql('r')).run();
  return result.meta.changes > 0;
}
