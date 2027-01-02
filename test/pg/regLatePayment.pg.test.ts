// A payment that meets a cancelled registration, and the places of a payment that was never made, against real Postgres:
// staff close the payment page before they cancel; a payment that arrives all the same is always recorded, with its place
// while that is free and as "paid, no place" otherwise; and the waitlist moves up when a payment page expires or is refused.
// Stripe is a stand-in behind `fetcher`, the mail a capturing one. Self-skips without DATABASE_URL.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/email', async () => (await import('../shared/regMail')).mockEmailModule());

import { hasPg, pgClient } from './helpers';
import { PgAdapter } from '../../src/lib/pgAdapter';
import type { AppDb } from '../../src/lib/appDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { createRegistration, saveEvent } from '../../src/lib/regDb';
import { handleStripeEvent } from '../../src/lib/givingWebhook';
import { continuePaidRegistrationCheckout } from '../../src/lib/identityBusinessContinuation';
import { getRegistrationAdmin, listActivity } from '../../src/lib/regAdmin';
import { runRegAdminAction, type RegActionContext } from '../../src/lib/regAdminPage';
import { listPaidNoPlace } from '../../src/lib/regLatePayment';
import { eventOverview } from '../../src/lib/regAdmin';
import { mailPromoted } from '../../src/lib/regPromoted';
import { sendCancellation, sendConfirmation, sweepUnsentConfirmations } from '../../src/lib/regNotify';
import { refundRegistration } from '../../src/lib/regRefunds';
import { cancelPendingCheckoutRequest, drainStripeCheckoutRecovery } from '../../src/lib/stripeCheckoutRecovery';
import { StripeError } from '../../src/lib/stripe';
import { attachRegistrationCheckoutRequest, cancelRegistrationCheckoutRequest, resolveRegistrationCheckoutRequest } from '../../src/lib/stripeCheckoutRequests';
import { mail } from '../shared/regMail';
import { stripeEvent } from '../stripeFixtures';
import { receiveStripeEvent, sha256Utf8 } from '../../src/lib/stripeWebhookInbox';
import { processStripeWebhookEvent } from '../../src/lib/stripeWebhookProcessor';

const DAY = 24 * 3600_000;
const ts = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString().slice(0, 19).replace('T', ' ');
const ENV = { DB_BACKEND: 'supabase', STRIPE_MODE: 'test', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', APP_ORIGIN: 'https://church.example' } as RegActionContext['env'];
/** A test that asks Stripe something it did not prepare fails instead of reaching it. */
const OFFLINE = (async () => { throw new TypeError('no network in tests'); }) as unknown as typeof fetch;

describe.skipIf(!hasPg)('a payment and a registration that is cancelled (Postgres)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  let db: AppDb;
  let staff: RegActionContext['user'];
  let seq = 0;

  beforeAll(async () => {
    db = new PgAdapter(sql);
    const person = await db.prepare(`INSERT INTO people (display_name, email) VALUES ('Office', ?1) RETURNING id`).bind(`office${Date.now()}@example.com`).first<{ id: number }>();
    staff = { id: person!.id, email: 'office@example.com', displayName: 'Office', role: 'admin', isAdmin: true, isEditor: false, finance: 1, memberTeamIds: [], leaderTeamIds: [], lang: null, isSuperAdmin: true, adminAreas: [] } as never;
    await db.prepare("INSERT INTO campuses (id, slug, name, active) VALUES (7, 'north', 'North Campus', 1) ON CONFLICT (id) DO NOTHING").run();
  });
  afterAll(async () => { await sql?.end(); });
  beforeEach(() => { mail.sent.length = 0; mail.fail = false; });

  type Page = 'open' | 'expired' | 'complete';
  /** One paid registration that waits for its payment, with its page at the stand-in. `free` is a ticket without a price. */
  async function pending(options: { capacity?: number | null; people?: number; attached?: boolean; db?: AppDb; campus?: number } = {}) {
    const n = ++seq; const people = options.people ?? 1;
    const eventId = await saveEvent(db, { title_en: 'Gala', starts_at: ts(30 * DAY), capacity: options.capacity ?? null, active: 1, waitlist_enabled: 1, max_party_size: 6 });
    if (options.campus) for (const table of ['reg_event_i18n SET campus_id = ?2 WHERE event_id', 'reg_events SET campus_id = ?2 WHERE id']) await db.prepare(`UPDATE ${table} = ?1`).bind(eventId, options.campus).run();
    const [paid, free] = await sql.unsafe(`INSERT INTO reg_ticket_types (event_id, sort, price_cents, active, campus_id) VALUES ($1, 0, 2500, 1, $2), ($1, 1, 0, 1, $2) RETURNING id`, [eventId, options.campus ?? 1]);
    const requestId = crypto.randomUUID(); const key = `late-${Date.now()}-${n}`;
    const resolved = await resolveRegistrationCheckoutRequest(options.db ?? db, {
      requestId, eventId, personId: null, name: 'Pia', email: `${key}@example.com`, amountCents: 2500, currency: 'usd', answers: [],
      party: { phone: null, attendees: Array.from({ length: people }, (_, i) => ({ name: `Pia ${i + 1}`, personId: null, ticketTypeId: paid.id })) },
      tickets: [{ ticketTypeId: paid.id, unitAmountCents: 2500, label: 'Paid' }], eventTitle: 'Gala', locale: 'en', appOrigin: 'https://church.example',
    });
    if (resolved.kind !== 'create') throw new Error('expected create');
    const id = resolved.registrationId; const sessionId = `cs_test_${key.replaceAll('-', '')}`; const pi = `pi_${key.replaceAll('-', '')}`;
    const page = { state: 'open' as Page, paid: false, debit: null as string | null, before: null as (() => Promise<unknown>) | null, answers: true, stateAnswers: true, calls: [] as string[] };
    const session = () => ({ id: sessionId, object: 'checkout.session', mode: 'payment', livemode: false, status: page.state, url: page.state === 'open' ? `https://checkout.stripe.com/c/pay/${sessionId}` : null,
      payment_status: page.paid ? 'paid' : 'unpaid', payment_intent: page.paid || page.debit ? pi : null, amount_total: 2500 * people, currency: 'usd',
      metadata: { kind: 'registration', registration_id: String(id), request_id: requestId } });
    const fetcher = (async (url: string, init?: RequestInit) => {
      const call = `${init?.method ?? 'GET'} ${url.replace('https://api.stripe.com/v1/checkout/sessions', '').replace(sessionId, ':id')}`; page.calls.push(call);
      if (!page.answers) throw new TypeError('network');
      if (url.endsWith(`/payment_intents/${pi}`) && !page.stateAnswers) throw new TypeError('network');
      if (url.endsWith(`/payment_intents/${pi}`)) return Response.json({ id: pi, status: page.debit });
      if (call.endsWith('/expire')) {
        if (page.state !== 'open') return Response.json({ error: { type: 'invalid_request_error', message: 'not open' } }, { status: 400 });
        page.state = 'expired'; await page.before?.();
      }
      return Response.json(session());
    }) as unknown as typeof fetch;
    if (options.attached !== false) expect(await attachRegistrationCheckoutRequest(db, { requestId, registrationId: id, sessionId, sessionUrl: `https://checkout.stripe.com/c/pay/${sessionId}`, amountCents: 2500 * people, currency: 'usd' })).toBe(true);
    const pays = () => { page.state = 'complete'; page.paid = true; };
    const told: number[] = [];
    const event = (type: string) => handleStripeEvent({ db, env: ENV, fetcher: OFFLINE, onRegistrationConfirmed: async (who) => { told.push(who); await sendConfirmation(ENV, db, who); }, onWaitlistPromoted: (ids) => mailPromoted(ENV, db, ids),
      onRegistrationWithoutPlace: async (who, reason) => { await sendCancellation(ENV, db, who, { reason }); } }, stripeEvent(type, session()));
    const act = (fields: Record<string, string>, env = ENV) => { const form = new FormData(); for (const [name, value] of Object.entries({ registration_id: String(id), ...fields })) form.set(name, value);
      return runRegAdminAction({ db, env, user: staff, eventId, portal: false, defaultLocale: 'en', fetcher }, form); };
    /** Somebody else takes a place, or waits for one: with the ticket that costs nothing. */
    const other = async (waits = false) => (await createRegistration(db, { eventId, personId: null, name: waits ? 'Wanda' : 'Otto', email: `${waits ? 'wanda' : 'otto'}${++seq}@example.com`, status: 'confirmed', amountCents: 0, currency: 'usd',
      answers: [], attendees: [{ name: 'Other', ticketTypeId: free.id }], submissionKey: `${key}-${seq}`, allowWaitlist: waits })).id;
    /** A dispute of this payment, as Stripe reports it. */
    const dispute = (type: 'created' | 'closed', status: string, amount = 2500 * people, disputeId = `dp_${key}`) => handleStripeEvent({ db, env: ENV, fetcher: OFFLINE }, stripeEvent(`charge.dispute.${type}`, { id: disputeId, object: 'dispute', charge: `ch_${key}`, payment_intent: pi, status, amount, currency: 'usd' }, { id: `evt_${++seq}` }));
    const refunded = (amount: number) => handleStripeEvent({ db, env: ENV, fetcher: OFFLINE }, stripeEvent('charge.refunded', { id: `ch_${key}`, payment_intent: pi, amount: 2500 * people, amount_refunded: amount, metadata: {} }));
    /** As the site itself does it: the message is stored first and then worked on, with the mails that the site sends. */
    const delivered = async (type: string) => { const message = stripeEvent(type, session(), { id: `evt_${key}_${++seq}` }); const payloadJson = JSON.stringify(message);
      await receiveStripeEvent(db, { eventId: message.id, payloadJson, payloadSha256: await sha256Utf8(payloadJson), eventType: type, apiVersion: null, eventCreated: message.created, livemode: false }, new Date());
      return processStripeWebhookEvent(message.id, { env: ENV as never, fetcher: OFFLINE, openDb: (() => ({ db, backend: 'supabase', end: async () => {} })) as never }); };
    return { delivered, dispute, refunded, id, eventId, requestId, sessionId, pi, page, fetcher, resolved, pays, event, act, other, told, email: `${key}@example.com` };
  }
  const row = async (id: number) => (await sql.unsafe('SELECT status, stripe_payment_intent_id AS pi, cancelled_at, party_size, campus_id FROM registrations WHERE id = $1', [id]))[0];
  const people = async (id: number) => (await sql.unsafe('SELECT status FROM reg_attendees WHERE registration_id = $1 ORDER BY sort', [id])).map((person) => person.status);
  const request = async (id: number) => (await sql.unsafe('SELECT state, request_json, session_url FROM church_private.stripe_checkout_requests WHERE registration_id = $1', [id]))[0];
  const actions = async (id: number) => (await listActivity(db, id)).map((entry) => entry.action);
  const open = async (eventId: number) => (await listPaidNoPlace(db, 'en', eventId)).map((entry) => [entry.id, entry.open_cents]);

  describe('staff cancel', () => {
    it('closes the payment page first, then cancels, and nothing is left to ask Stripe', async () => {
      const reg = await pending({ people: 2 });
      expect(await reg.act({ action: 'cancel' })).toMatchObject({ kind: 'ok', notice: 'cancelled' });
      expect(reg.page.calls).toEqual(['POST /:id/expire']); expect(reg.page.state).toBe('expired');
      expect(await row(reg.id)).toMatchObject({ status: 'cancelled', pi: null });
      expect(await request(reg.id)).toEqual({ state: 'resolved', request_json: null, session_url: null });
      // Stripe's own message about the closed page changes nothing more.
      await reg.event('checkout.session.expired');
      expect(await people(reg.id)).toEqual(['cancelled', 'cancelled']); expect(await open(reg.eventId)).toEqual([]);
    });

    it('finds the page of a request whose answer was lost, and closes it', async () => {
      const reg = await pending({ attached: false });
      expect(await reg.act({ action: 'cancel' })).toMatchObject({ kind: 'ok' });
      expect(reg.page.calls).toEqual(['POST ', 'POST /:id/expire']); expect(reg.page.state).toBe('expired');
    });

    it.each(['cancel', 'remove_person'])('does not cancel when Stripe says that it was paid, or does not answer (%s)', async (action) => {
      const reg = await pending(); const [{ id: person }] = await sql.unsafe('SELECT id FROM reg_attendees WHERE registration_id = $1', [reg.id]);
      const [{ version }] = await sql.unsafe('SELECT version FROM registrations WHERE id = $1', [reg.id]);
      const fields = { action, version: String(version), attendee_id: String(person) };
      reg.page.answers = false;
      expect(await reg.act(fields)).toMatchObject({ kind: 'failed', code: 'payment_unreachable' });
      reg.page.answers = true; reg.pays();
      expect(await reg.act(fields)).toMatchObject({ kind: 'failed', code: 'payment_made' });
      expect(await row(reg.id)).toMatchObject({ status: 'pending' }); expect(await people(reg.id)).toEqual(['active']);
      await reg.event('checkout.session.completed');
      expect(await row(reg.id)).toMatchObject({ status: 'confirmed', pi: reg.pi });
      expect(mail.sent.map((message) => message.kind)).toEqual(['regConfirm']);
    });

    it.each(['cancel', 'remove_person'])('can cancel after two days although Stripe does not answer, not before (%s)', async (action) => {
      const reg = await pending(); reg.page.answers = false; const [{ id: person }] = await sql.unsafe('SELECT id FROM reg_attendees WHERE registration_id = $1', [reg.id]);
      const aged = async (time: string) => { await sql.unsafe('UPDATE registrations SET created_at = datetime(\'now\', $2) WHERE id = $1', [reg.id, time]); await sql.unsafe('UPDATE church_private.stripe_checkout_requests SET created_at = datetime(\'now\', $2) WHERE registration_id = $1', [reg.id, time]); };
      const act = async () => { const [{ version }] = await sql.unsafe('SELECT version FROM registrations WHERE id = $1', [reg.id]); return reg.act({ action, version: String(version), attendee_id: String(person) }); };
      await aged('-47 hours'); expect(await act()).toMatchObject({ kind: 'failed', code: 'payment_unreachable' }); expect(await row(reg.id)).toMatchObject({ status: 'pending' });
      await aged('-49 hours'); expect(await act()).toMatchObject({ kind: 'ok' }); expect(await row(reg.id)).toMatchObject({ status: 'cancelled' });
      // When Stripe answers, its answer counts, however old the registration is.
      const paid = await pending(); paid.pays(); await sql.unsafe("UPDATE church_private.stripe_checkout_requests SET created_at = datetime('now','-9 days') WHERE registration_id = $1", [paid.id]);
      expect(await paid.act({ action: 'cancel' })).toMatchObject({ kind: 'failed', code: 'payment_made' });
      // A bank payment was sent, and only its state cannot be read.
      const sent = await pending(); sent.page.state = 'complete'; sent.page.debit = 'processing'; sent.page.stateAnswers = false; await sql.unsafe("UPDATE church_private.stripe_checkout_requests SET created_at = datetime('now','-3 days') WHERE registration_id = $1", [sent.id]);
      expect(await sent.act({ action: 'cancel' })).toMatchObject({ kind: 'failed', code: 'payment_unreachable' });
    });

    it.each(['cancel', 'remove_person'])('cancels also when a colleague changes the registration while the page is being closed (%s)', async (action) => {
      const reg = await pending(); const [{ id: person, version }] = await sql.unsafe('SELECT a.id, r.version FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id WHERE r.id = $1', [reg.id]);
      reg.page.before = () => sql.unsafe("UPDATE registrations SET phone = '555-0100', version = version + 1 WHERE id = $1", [reg.id]);
      expect(await reg.act({ action, version: String(version), attendee_id: String(person) })).toMatchObject({ kind: 'ok' });
      expect(await row(reg.id)).toMatchObject({ status: 'cancelled' }); expect(mail.sent.map((message) => message.kind)).toEqual(['regCancelled']);
      // A registration that is paid in that moment is not cancelled.
      const paid = await pending(); const [before] = await sql.unsafe('SELECT version FROM registrations WHERE id = $1', [paid.id]);
      paid.page.before = async () => { await sql.unsafe("UPDATE registrations SET status = 'confirmed', version = version + 1 WHERE id = $1", [paid.id]); };
      expect(await paid.act({ action: 'cancel', version: String(before.version) })).toMatchObject({ kind: 'conflict' }); expect(await row(paid.id)).toMatchObject({ status: 'confirmed' });
    });

    it('waits for a bank payment that is on its way, and cancels when it has failed', async () => {
      const reg = await pending(); reg.page.state = 'complete'; reg.page.debit = 'processing';
      expect(await reg.act({ action: 'cancel' })).toMatchObject({ kind: 'failed', code: 'payment_made' });
      reg.page.debit = 'requires_payment_method'; expect(await reg.act({ action: 'cancel' })).toMatchObject({ kind: 'ok' }); expect(await row(reg.id)).toMatchObject({ status: 'cancelled' });
    });

    it('asks nothing of Stripe when somebody changed the registration since the panel was opened', async () => {
      const reg = await pending();
      expect(await reg.act({ action: 'cancel', version: '99' })).toMatchObject({ kind: 'conflict' });
      expect(reg.page.calls).toEqual([]); expect(reg.page.state).toBe('open'); expect(await row(reg.id)).toMatchObject({ status: 'pending' });
    });

    it('tells the person once and names the staff member, also when the message of Stripe cancels it first', async () => {
      const reg = await pending(); reg.page.before = () => reg.event('checkout.session.expired');
      const [{ version }] = await sql.unsafe('SELECT version FROM registrations WHERE id = $1', [reg.id]);
      expect(await reg.act({ action: 'cancel', version: String(version) })).toMatchObject({ kind: 'ok', notice: 'cancelled' });
      expect(mail.sent.map((message) => message.kind)).toEqual(['regCancelled']);
      expect((await listActivity(db, reg.id)).filter((entry) => entry.action === 'cancelled').map((entry) => entry.actor_person_id)).toEqual([staff.id]);
    });

    it('tells the person once when two people cancel at the same moment', async () => {
      const reg = await pending(); let second: Promise<unknown> | null = null;
      reg.page.before = async () => { if (!second) { second = reg.act({ action: 'cancel' }); expect(await second).toMatchObject({ kind: 'ok' }); } };
      expect(await reg.act({ action: 'cancel' })).toMatchObject({ kind: 'ok', notice: 'cancelled' });
      expect(mail.sent.map((message) => message.kind)).toEqual(['regCancelled']);
      expect((await actions(reg.id)).filter((action) => action === 'cancelled')).toHaveLength(1);
    });

    it('takes nobody out of a group while its payment is open, and the last person only after the page is closed', async () => {
      const group = await pending({ people: 2 }); const one = await pending();
      const removal = async (reg: typeof one) => { const [person] = await sql.unsafe('SELECT a.id, r.version FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id WHERE r.id = $1 ORDER BY a.sort DESC', [reg.id]);
        return reg.act({ action: 'remove_person', version: String(person.version), attendee_id: String(person.id) }); };
      expect(await removal(group)).toMatchObject({ kind: 'failed', code: 'payment_open' }); expect(group.page.calls).toEqual([]); expect(await people(group.id)).toEqual(['active', 'active']);
      expect(await removal(one)).toMatchObject({ kind: 'ok' }); expect(one.page.state).toBe('expired'); expect(await row(one.id)).toMatchObject({ status: 'cancelled' });
    });

    it('lets payment operations cancel only after the page is closed', async () => {
      const reg = await pending(); const confirm = `cancel-registration-${reg.id}`;
      const cancel = () => cancelPendingCheckoutRequest({ env: ENV, openDb: () => ({ db, backend: 'supabase', end: async () => {} }), fetcher: reg.fetcher } as never, reg.requestId, staff.id, confirm);
      reg.page.answers = false; expect(await cancel()).toEqual({ state: 'payment_unreachable' });
      reg.page.answers = true; reg.page.state = 'complete'; expect(await cancel()).toEqual({ state: 'payment_made' });
      expect(await row(reg.id)).toMatchObject({ status: 'pending' });
      reg.page.state = 'open'; expect(await cancel()).toEqual({ state: 'applied' });
      expect(await row(reg.id)).toMatchObject({ status: 'cancelled' }); expect(await people(reg.id)).toEqual(['cancelled']);
    });
  });

  describe('a payment that arrives after the cancellation', () => {
    /** As when the payment was already on its way while the page was closed. */
    const cancelled = async (options: Parameters<typeof pending>[0] = {}) => { const reg = await pending(options); await reg.act({ action: 'cancel' }); reg.pays(); mail.sent.length = 0; return reg; };

    it('gives the place back with its people while it is free, once, and sends the confirmation', async () => {
      const reg = await cancelled({ people: 2, capacity: 2 });
      expect(await reg.event('checkout.session.completed')).toEqual({ state: 'processed', outcome: 'registration_restored' });
      expect(await row(reg.id)).toMatchObject({ status: 'confirmed', pi: reg.pi, cancelled_at: null }); expect(await people(reg.id)).toEqual(['active', 'active']);
      expect(mail.sent.map((message) => [message.kind, message.to])).toEqual([['regConfirm', reg.email]]);
      await reg.event('checkout.session.completed');
      expect(mail.sent).toHaveLength(1); expect((await actions(reg.id)).filter((action) => action === 'paid_restored')).toHaveLength(1);
      expect(await open(reg.eventId)).toEqual([]);
    });

    it('tells the person later when the mail about the returned place failed', async () => {
      const reg = await cancelled(); mail.fail = true; await reg.event('checkout.session.completed'); mail.fail = false; expect(mail.sent).toEqual([]);
      await sql.unsafe("UPDATE registrations SET updated_at = datetime('now','-20 minutes'), created_at = datetime('now','-20 minutes') WHERE id = $1", [reg.id]);
      await sweepUnsentConfirmations(ENV, db); await sweepUnsentConfirmations(ENV, db);
      expect(mail.sent.filter((message) => message.to === reg.email).map((message) => message.kind)).toEqual(['regConfirm']);
    });

    it.each(['the place', 'one of two places'])('records it and shows "paid, no place" when somebody else has %s, and nothing is refunded by itself', async (what) => {
      const size = what === 'the place' ? 1 : 2; const reg = await cancelled({ people: size, capacity: size }); const winner = await reg.other(); const calls = reg.page.calls.length;
      expect(await reg.event('checkout.session.completed')).toEqual({ state: 'processed', outcome: 'registration_paid_no_place' });
      expect(await reg.event('checkout.session.completed')).toEqual({ state: 'processed', outcome: 'registration_payment_known' });
      expect(await row(reg.id)).toMatchObject({ status: 'cancelled', pi: reg.pi }); expect(await row(winner)).toMatchObject({ status: 'confirmed' });
      expect(await open(reg.eventId)).toEqual([[reg.id, 2500 * size]]); expect((await listPaidNoPlace(db, 'en')).map((entry) => entry.id)).toContain(reg.id);
      expect((await listPaidNoPlace(scopeDatabase(db, 7), 'en')).map((entry) => entry.id)).not.toContain(reg.id);
      expect((await actions(reg.id)).filter((action) => action === 'paid_no_place')).toHaveLength(1);
      expect(reg.page.calls).toHaveLength(calls);
      // One email: the money arrived, there is no place, and the office writes. Not a word about signing up again.
      expect(mail.sent.map((message) => [message.kind, message.to, message.subject])).toEqual([['regCancelled', reg.email, 'We received your payment: Gala']]);
      expect(mail.sent[0].text).toContain('The church office will be in touch'); expect(mail.sent[0].text).toContain(`$${25 * size}.00`); expect(mail.sent[0].text).not.toContain('register again'); expect(mail.sent[0].text).not.toContain('/register/manage');
      expect(await getRegistrationAdmin(db, reg.id, 'en')).toMatchObject({ hasStripePayment: true });
    });

    it.each(['the event was closed for good', 'the event is over', 'the waitlist moved up'])('has no place when %s', async (what) => {
      const reg = await pending({ capacity: 1 }); const waits = await reg.other(true); await reg.act({ action: 'cancel' }); reg.pays();
      if (what === 'the event was closed for good') await sql.unsafe('UPDATE reg_events SET active = 0, capacity = NULL WHERE id = $1', [reg.eventId]);
      if (what === 'the event is over') await sql.unsafe("UPDATE reg_events SET starts_at = datetime('now','-1 day'), capacity = NULL WHERE id = $1", [reg.eventId]);
      expect(await row(waits)).toMatchObject({ status: 'confirmed' });
      await reg.event('checkout.session.completed'); expect(await open(reg.eventId)).toEqual([[reg.id, 2500]]);
    });

    it('goes away with the full refund, or when staff settle it in another way', async () => {
      const refunded = await cancelled({ capacity: 1 }); await refunded.other(); await refunded.event('checkout.session.completed');
      const refund = (amountCents: number) => refundRegistration(ENV as never, db, { registrationId: refunded.id, amountCents, actor: staff.id }, { fetcher: (async () => Response.json({ id: 're_1', amount: amountCents, status: 'succeeded' })) as never });
      expect(await refund(1000)).toMatchObject({ ok: true }); expect(await open(refunded.eventId)).toEqual([[refunded.id, 1500]]);
      expect(await refund(1500)).toMatchObject({ ok: true }); expect(await open(refunded.eventId)).toEqual([]);
      const settled = await cancelled({ capacity: 1 }); await settled.other(); await settled.event('checkout.session.completed');
      expect(await settled.act({ action: 'settle_payment' })).toMatchObject({ kind: 'ok', notice: 'payment_settled' });
      expect(await settled.act({ action: 'settle_payment' })).toMatchObject({ kind: 'failed', code: 'not_editable' });
      expect(await open(settled.eventId)).toEqual([]);
    });

    it('takes only the payment of this registration, and has nothing to refund in the panel before one is recorded', async () => {
      const reg = await cancelled();
      expect(await getRegistrationAdmin(db, reg.id, 'en')).toMatchObject({ paymentMethod: 'stripe', hasStripePayment: false });
      const strange = (change: Record<string, unknown>) => handleStripeEvent({ db, env: ENV, fetcher: OFFLINE }, stripeEvent('checkout.session.completed', { id: reg.sessionId, mode: 'payment', payment_status: 'paid', payment_intent: reg.pi, amount_total: 2500, currency: 'usd',
        metadata: { kind: 'registration', registration_id: String(reg.id), request_id: reg.requestId }, ...change }));
      for (const change of [{ amount_total: 1 }, { currency: 'cad' }, { id: 'cs_test_other' }, { payment_intent: null }]) await strange(change);
      expect(await row(reg.id)).toMatchObject({ status: 'cancelled', pi: null }); expect(await open(reg.eventId)).toEqual([]);
    });
  });

  describe('the confirmation of a paid registration', () => {
    const pays: Array<[string, (reg: Awaited<ReturnType<typeof pending>>) => Promise<unknown>]> = [
      ['the message of Stripe', (reg) => { reg.pays(); return reg.event('checkout.session.completed'); }],
      ['the regular check', (reg) => { reg.pays(); return drainStripeCheckoutRecovery({ env: ENV, openDb: (() => ({ db, backend: 'supabase', end: async () => {} })) as never, now: () => new Date(Date.now() + 2 * DAY), limit: 100,
        createCheckout: vi.fn(async () => { throw new Error('not now'); }) as never, retrieveCheckout: vi.fn(async (_env, id) => { if (id !== reg.sessionId) throw new Error('not now'); return (await reg.fetcher(`https://api.stripe.com/v1/checkout/sessions/${id}`)).json(); }) as never }); }],
    ];
    const later = async (id: number) => { await sql.unsafe("UPDATE registrations SET updated_at = datetime('now','-20 minutes'), created_at = datetime('now','-20 minutes') WHERE id = $1", [id]); await sweepUnsentConfirmations(ENV, db); await sweepUnsentConfirmations(ENV, db); };
    const mine = (reg: { email: string }) => mail.sent.filter((message) => message.to === reg.email).map((message) => message.kind);
    it.each(pays)('is sent later when it could not be sent, once: %s', async (_, pay) => {
      const reg = await pending(); mail.fail = true; await pay(reg); mail.fail = false;
      expect(await row(reg.id)).toMatchObject({ status: 'confirmed', pi: reg.pi }); expect(mine(reg)).toEqual([]);
      await later(reg.id); expect(mine(reg)).toEqual(['regConfirm']);
      const [{ hash }] = await sql.unsafe('SELECT manage_token_hash AS hash FROM registrations WHERE id = $1', [reg.id]); expect(hash).toMatch(/^[0-9a-f]{64}$/);
    });
    it('is not sent again when it was sent, and earlier registrations get none', async () => {
      const reg = await pending(); reg.pays(); await reg.event('checkout.session.completed'); await later(reg.id); expect(mine(reg)).toEqual(['regConfirm']);
      const old = await pending(); await sql.unsafe("UPDATE registrations SET status = 'confirmed', stripe_payment_intent_id = $2, manage_token_hash = NULL WHERE id = $1", [old.id, old.pi]);
      await later(old.id); expect(mine(old)).toEqual([]);
    });
  });

  describe('a bank payment that fails', () => {
    it('frees the place and tells the person once, in the campus of the event', async () => {
      const reg = await pending({ capacity: 1, campus: 7 }); reg.page.state = 'complete'; const waits = await reg.other(true);
      await sql.unsafe('UPDATE registrations SET campus_id = 1 WHERE id = $1', [reg.id]); await sql.unsafe('UPDATE reg_attendees SET campus_id = 1 WHERE registration_id = $1', [reg.id]);
      await reg.event('checkout.session.async_payment_failed'); await reg.event('checkout.session.async_payment_failed');
      expect(await row(reg.id)).toMatchObject({ status: 'cancelled' }); expect(await row(waits)).toMatchObject({ status: 'confirmed' });
      const [message, ...more] = mail.sent.filter((sent) => sent.to === reg.email); expect(more).toEqual([]);
      expect(message).toMatchObject({ kind: 'regCancelled', subject: 'Your payment didn’t go through: Gala' }); expect(message.text).toContain('register again'); expect(message.text).not.toContain('/register/manage');
      expect(await sql.unsafe('SELECT campus_id FROM email_log WHERE to_email = $1', [reg.email])).toEqual([{ campus_id: 7 }]);
      expect((await actions(reg.id)).filter((action) => action === 'cancelled')).toHaveLength(1);
    });
    it('sends both emails once when the site works on the stored messages, in the campus of the event', async () => {
      const failed = await pending({ campus: 7 }); failed.page.state = 'complete'; const late = await pending({ capacity: 1, campus: 7 }); await late.act({ action: 'cancel' }); await late.other(); late.pays(); mail.sent.length = 0; await sql.unsafe('DELETE FROM email_log');
      for (const reg of [failed, late]) await sql.unsafe('UPDATE registrations SET campus_id = 1 WHERE id = $1', [reg.id]);
      for (let time = 0; time < 2; time++) { expect(await failed.delivered('checkout.session.async_payment_failed')).toMatchObject({ outcome: 'registration_cancelled' }); await late.delivered('checkout.session.completed'); }
      expect(mail.sent.map((message) => [message.to, message.subject])).toEqual([[failed.email, 'Your payment didn’t go through: Gala'], [late.email, 'We received your payment: Gala']]);
      expect(await sql.unsafe('SELECT to_email, kind, campus_id FROM email_log ORDER BY id')).toEqual([failed, late].map((reg) => ({ to_email: reg.email, kind: 'regCancelled', campus_id: 7 })));
    });
    it.each(['cancel', 'remove_person'])('tells the person once also when staff cancel in the same moment (%s)', async (action) => {
      const reg = await pending(); reg.page.before = () => reg.event('checkout.session.async_payment_failed'); const [{ id: person, version }] = await sql.unsafe('SELECT a.id, r.version FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id WHERE r.id = $1', [reg.id]);
      expect(await reg.act({ action, version: String(version), attendee_id: String(person) })).toMatchObject({ kind: 'ok' });
      expect(mail.sent.filter((message) => message.to === reg.email)).toHaveLength(1);
      // Staff first, then the message.
      const other = await pending(); const [row] = await sql.unsafe('SELECT a.id, r.version FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id WHERE r.id = $1', [other.id]);
      await other.act({ action, version: String(row.version), attendee_id: String(row.id) }); await other.event('checkout.session.async_payment_failed');
      expect(mail.sent.filter((message) => message.to === other.email)).toHaveLength(1);
    });
    it('tells the person when the message of Stripe comes again because the first try stopped', async () => {
      const reg = await pending(); reg.page.state = 'complete';
      await sql.unsafe("UPDATE registrations SET status = 'cancelled' WHERE id = $1", [reg.id]); // stopped after this
      await reg.event('checkout.session.async_payment_failed'); await reg.event('checkout.session.async_payment_failed');
      expect(mail.sent.map((message) => message.subject)).toEqual(['Your payment didn’t go through: Gala']);
    });
  });

  describe('a dispute of a registration payment', () => {
    const paid = async (people = 1) => { const reg = await pending({ people }); reg.pays(); await reg.event('checkout.session.completed'); return reg; };
    const money = async (id: number) => (await sql.unsafe('SELECT status, refunded_cents FROM registrations WHERE id = $1', [id]))[0];
    it('counts as returned when it is lost, once, and keeps the place', async () => {
      const reg = await paid();
      expect(await reg.dispute('created', 'needs_response')).toMatchObject({ state: 'ignored' }); expect(await money(reg.id)).toEqual({ status: 'confirmed', refunded_cents: 0 });
      expect(await reg.dispute('closed', 'lost')).toEqual({ state: 'processed', outcome: 'registration_dispute_lost' });
      expect(await reg.dispute('closed', 'lost')).toEqual({ state: 'processed', outcome: 'registration_dispute_known' });
      await reg.dispute('created', 'needs_response');
      expect(await money(reg.id)).toEqual({ status: 'confirmed', refunded_cents: 2500 }); expect(await people(reg.id)).toEqual(['active']);
      expect((await actions(reg.id)).filter((action) => action === 'refund')).toHaveLength(1);
      expect((await eventOverview(db, reg.eventId))!.revenue).toMatchObject({ collectedCents: 2500, refundedCents: 2500, netCents: 0 });
    });
    it('changes nothing when it is won or only was a warning', async () => {
      const reg = await paid(); for (const status of ['won', 'warning_closed']) expect(await reg.dispute('closed', status)).toMatchObject({ state: 'ignored' });
      expect(await money(reg.id)).toEqual({ status: 'confirmed', refunded_cents: 0 });
    });
    it('comes on top of earlier refunds, up to the full amount, in any order and however often it is reported', async () => {
      const reg = await paid(2); await reg.refunded(1000); await reg.dispute('closed', 'lost', 2000); expect(await money(reg.id)).toMatchObject({ refunded_cents: 3000 });
      await reg.dispute('closed', 'lost', 2000); await reg.refunded(1000); expect(await money(reg.id)).toMatchObject({ refunded_cents: 3000 });
      await reg.dispute('closed', 'lost', 4000, 'dp_second'); expect(await money(reg.id)).toMatchObject({ refunded_cents: 5000 });
      const late = await paid(); await late.dispute('closed', 'lost', 1500); await late.refunded(1000); expect(await money(late.id)).toMatchObject({ refunded_cents: 2500 });
      // The dispute is stored between the two steps of the refund.
      const both = await paid(2); const during = Object.create(db) as AppDb; let once = false;
      during.prepare = (text: string) => { const made = db.prepare(text); if (once || !text.includes("action = 'refund'")) return made; once = true;
        return { bind: (...values: unknown[]) => ({ all: async () => { const before = await made.bind(...values).all(); await both.dispute('closed', 'lost', 2000); return before; } }) } as never; };
      await handleStripeEvent({ db: during, env: ENV, fetcher: OFFLINE }, stripeEvent('charge.refunded', { id: 'ch_both', payment_intent: both.pi, amount: 5000, amount_refunded: 1000, metadata: {} }));
      expect(once).toBe(true); expect(await money(both.id)).toMatchObject({ refunded_cents: 3000 });
      const twice = await paid(2); await Promise.all([twice.dispute('closed', 'lost', 2000), twice.dispute('closed', 'lost', 2000)]); expect(await money(twice.id)).toMatchObject({ refunded_cents: 2000 });
    });
  });

  describe('a payment that is never made', () => {
    const recovery = (reg: Awaited<ReturnType<typeof pending>>) => drainStripeCheckoutRecovery({ env: ENV, openDb: (() => ({ db, backend: 'supabase', end: async () => {} })) as never, now: () => new Date(Date.now() + 2 * DAY), limit: 100,
      createCheckout: vi.fn(async () => { throw new Error('not now'); }) as never, retrieveCheckout: vi.fn(async (_env, id) => { if (id !== reg.sessionId) throw new Error('not now'); return (await reg.fetcher(`https://api.stripe.com/v1/checkout/sessions/${id}`)).json(); }) as never });
    const ends: Array<[string, boolean, (reg: Awaited<ReturnType<typeof pending>>) => Promise<unknown>]> = [
      ['Stripe says that the page expired', true, (reg) => { reg.page.state = 'expired'; return reg.event('checkout.session.expired'); }],
      ['the regular check finds the page expired', true, (reg) => { reg.page.state = 'expired'; return recovery(reg); }],
      ['payment operations cancel it', true, (reg) => cancelPendingCheckoutRequest({ env: ENV, openDb: () => ({ db, backend: 'supabase', end: async () => {} }), fetcher: reg.fetcher } as never, reg.requestId, staff.id, `cancel-registration-${reg.id}`)],
      ['Stripe refuses it', false, (reg) => continuePaidRegistrationCheckout(db, ENV as never, reg.resolved, reg.eventId, {
        createCheckout: async () => { throw new StripeError('refused', { stage: 'response', status: 400, type: 'invalid_request_error' }); },
        attachRequest: attachRegistrationCheckoutRequest, cancelRequest: cancelRegistrationCheckoutRequest, continueRequest: vi.fn() })],
    ];
    it.each(ends)('gives the place to the waitlist and tells the person, once: %s', async (_, attached, end) => {
      const reg = await pending({ capacity: 1, attached }); const waits = await reg.other(true); const later = await reg.other(true);
      expect(await row(waits)).toMatchObject({ status: 'waitlist' }); await sql.unsafe("UPDATE registrations SET confirmation_sent_at = '2026-01-01 00:00:00' WHERE id = ANY($1)", [[waits, later]]);
      await end(reg);
      expect(await row(reg.id)).toMatchObject({ status: 'cancelled' }); expect((await row(reg.id)).cancelled_at).not.toBeNull(); expect(await people(reg.id)).toEqual(['cancelled']);
      expect([(await row(waits)).status, (await row(later)).status]).toEqual(['confirmed', 'waitlist']);
      expect(mail.sent.map((message) => message.kind)).toEqual(['regPromoted']);
      await end(reg).catch(() => undefined); await sweepUnsentConfirmations(ENV, db); expect(mail.sent.filter((message) => message.kind === 'regPromoted')).toHaveLength(1);
    });

    it.each(['is over', 'was switched off'])('moves nobody up when the event %s', async (what) => {
      const reg = await pending({ capacity: 1 }); const waits = await reg.other(true);
      await sql.unsafe(what === 'is over' ? "UPDATE reg_events SET starts_at = datetime('now','-1 day') WHERE id = $1" : 'UPDATE reg_events SET active = 0 WHERE id = $1', [reg.eventId]);
      reg.page.state = 'expired'; await reg.event('checkout.session.expired');
      expect(await row(reg.id)).toMatchObject({ status: 'cancelled' }); expect(await row(waits)).toMatchObject({ status: 'waitlist' }); expect(mail.sent).toEqual([]); // and a page that only expired needs no mail
    });

    it('tells the person later when the mail failed', async () => {
      const reg = await pending({ capacity: 1 }); const waits = await reg.other(true); await sql.unsafe("UPDATE registrations SET confirmation_sent_at = '2026-01-01 00:00:00' WHERE id = $1", [waits]);
      mail.fail = true; reg.page.state = 'expired'; await reg.event('checkout.session.expired'); mail.fail = false; expect(mail.sent).toEqual([]);
      await sql.unsafe("UPDATE registrations SET updated_at = datetime('now','-20 minutes'), created_at = datetime('now','-20 minutes') WHERE id = $1", [waits]);
      await sweepUnsentConfirmations(ENV, db); await sweepUnsentConfirmations(ENV, db);
      expect(mail.sent.filter((message) => message.to.startsWith('wanda'))).toHaveLength(1);
    });
  });

  it('keeps a paid registration in the campus of the event, whatever campus is selected', async () => {
    for (const handle of [db, scopeDatabase(db, 7)]) {
      const reg = await pending({ campus: 7, db: handle });
      expect(await row(reg.id)).toMatchObject({ campus_id: 7 });
      expect(await sql.unsafe('SELECT a.campus_id AS a, q.campus_id AS q FROM reg_attendees a JOIN church_private.stripe_checkout_requests q ON q.registration_id = a.registration_id WHERE a.registration_id = $1', [reg.id])).toEqual([{ a: 7, q: 7 }]);
    }
  });
});
