import { execFileSync } from 'node:child_process';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { PgAdapter } from '../../src/lib/pgAdapter';
import {
  attachRegistrationCheckoutRequest,
  buildRegistrationCheckoutParams,
  cancelRegistrationCheckoutRequest,
  continueRegistrationCheckoutRequest,
  ownsRecoverableRegistrationCheckoutRequest,
  parseCheckoutRequestId,
  registrationCheckoutIdempotencyKey,
  registrationCheckoutRenderPolicy,
  registrationCheckoutRequestDigest,
  resolveRegistrationCheckoutRequest,
  type RegistrationCheckoutRequestInput,
} from '../../src/lib/stripeCheckoutRequests';
import { DATABASE_URL, hasPg, pgClient } from './helpers';

const REQUEST_A = '00000000-0000-4000-8000-000000000801';
const REQUEST_B = '00000000-0000-4000-8000-000000000802';
const REQUEST_C = '00000000-0000-4000-8000-000000000803';

describe.skipIf(!hasPg)('durable registration Checkout requests (Postgres)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  let db: AppDb;

  beforeAll(async () => {
    execFileSync('node', ['scripts/db/seed-supabase.mjs'], {
      env: { ...process.env, SUPABASE_DB_URL: DATABASE_URL },
      encoding: 'utf8',
    });
    db = new PgAdapter(sql);
  });

  beforeEach(async () => {
    await sql.unsafe(`
      TRUNCATE church_private.stripe_checkout_requests,
        reg_answers, registrations, reg_question_i18n, reg_questions,
        reg_event_i18n, reg_events RESTART IDENTITY CASCADE
    `);
  });

  afterAll(async () => {
    await sql?.end();
  });

  const event = async (capacity: number | null = null) => {
    const [row] = await sql.unsafe(
      `INSERT INTO reg_events (starts_at, capacity, price_cents, currency)
       VALUES (datetime('now', '+1 day'), $1, 2500, 'usd') RETURNING id`,
      [capacity],
    );
    await sql.unsafe(`INSERT INTO reg_event_i18n (event_id, locale, title) VALUES ($1, 'en', 'Summer Retreat')`, [row.id]);
    return row.id as number;
  };

  const question = async (eventId: number) => {
    const [row] = await sql.unsafe(
      `INSERT INTO reg_questions (event_id, sort, type, required) VALUES ($1, 1, 'text', 0) RETURNING id`,
      [eventId],
    );
    return row.id as number;
  };

  const input = (
    requestId: string,
    eventId: number,
    overrides: Partial<RegistrationCheckoutRequestInput> = {},
  ): RegistrationCheckoutRequestInput => ({
    requestId,
    eventId,
    personId: null,
    name: 'Ada Lovelace',
    email: 'ada@example.com',
    amountCents: 2500,
    currency: 'usd',
    answers: [],
    eventTitle: 'Summer Retreat',
    locale: 'en',
    appOrigin: 'http://localhost:4321',
    ...overrides,
  });

  // Staff save while the request waits for the lock on the event: everything the request read before is old then.
  describe('a price that changes between the check and the lock', () => {
    const during = (change: () => Promise<unknown>): AppDb => ({
      prepare: (text: string) => db.prepare(text),
      batch: async (statements: never) => { await change(); return db.batch(statements); },
    }) as unknown as AppDb;
    const stored = async () => (await sql.unsafe(`SELECT (SELECT COUNT(*) FROM registrations)::int AS r, (SELECT COUNT(*) FROM church_private.stripe_checkout_requests)::int AS q`))[0];

    it.each([
      ['another price', 'UPDATE reg_events SET price_cents = 3000'],
      ['free now', 'UPDATE reg_events SET price_cents = NULL'],
      ['another currency', "UPDATE reg_events SET currency = 'eur'"],
      ['ticket types now', "INSERT INTO reg_ticket_types (event_id, sort, price_cents, active) SELECT id, 0, 4000, 1 FROM reg_events"],
    ])('%s: nothing is stored', async (_what, change) => {
      const id = await event();
      await expect(resolveRegistrationCheckoutRequest(during(() => sql.unsafe(change)), input(REQUEST_A, id))).rejects.toThrow('checkout_price_changed');
      expect(await stored()).toEqual({ r: 0, q: 0 });
    });

    it.each([
      ['the price of a chosen ticket', 'UPDATE reg_ticket_types SET price_cents = 5000 WHERE sort = 0', true],
      ['a chosen ticket that is no longer sold', 'UPDATE reg_ticket_types SET active = 0 WHERE sort = 0', true],
      ['the price of another ticket', 'UPDATE reg_ticket_types SET price_cents = 5000 WHERE sort = 1', false],
    ])('%s', async (_what, change, refused) => {
      const id = await event();
      const [adult, child] = await sql.unsafe(`INSERT INTO reg_ticket_types (event_id, sort, price_cents, active) VALUES ($1, 0, 4000, 1), ($1, 1, 1000, 1) RETURNING id`, [id]);
      const request = resolveRegistrationCheckoutRequest(during(() => sql.unsafe(change)), input(REQUEST_A, id, {
        tickets: [{ ticketTypeId: adult.id, unitAmountCents: 4000, label: 'Adult' }, { ticketTypeId: child.id, unitAmountCents: 1000, label: 'Child' }],
        party: { phone: null, attendees: [{ name: 'Ada', personId: null, ticketTypeId: adult.id }] },
      }));
      if (refused) { await expect(request).rejects.toThrow('checkout_price_changed'); expect(await stored()).toEqual({ r: 0, q: 0 }); }
      else expect(await request).toMatchObject({ kind: 'create' });
    });
  });

  it('strictly accepts only canonical RFC 4122 version-4 request UUIDs', () => {
    expect(parseCheckoutRequestId(REQUEST_A)).toBe(REQUEST_A);
    expect(parseCheckoutRequestId('abcdefab-cdef-4abc-8abc-abcdefabcdef')).toBe('abcdefab-cdef-4abc-8abc-abcdefabcdef');
    for (const value of [
      undefined,
      null,
      '',
      ` ${REQUEST_A}`,
      'ABCDEFAB-CDEF-4ABC-8ABC-ABCDEFABCDEF',
      '00000000-0000-1000-8000-000000000801',
      '00000000-0000-4000-7000-000000000801',
      '00000000000040008000000000000801',
    ]) {
      expect(() => parseCheckoutRequestId(value)).toThrow('checkout_request_id_invalid');
    }
  });

  it('proves a recoverable request owns only its pending registration seat for the same event', async () => {
    const ownedEvent = await event(1);
    const otherEvent = await event(1);
    const created = await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, ownedEvent));
    if (created.kind !== 'create') throw new Error('expected create');

    expect(await ownsRecoverableRegistrationCheckoutRequest(db, REQUEST_A, ownedEvent)).toBe(true);
    expect(await ownsRecoverableRegistrationCheckoutRequest(db, REQUEST_C, ownedEvent)).toBe(false);
    expect(await ownsRecoverableRegistrationCheckoutRequest(db, REQUEST_A, otherEvent)).toBe(false);

    await sql.unsafe(
      `UPDATE church_private.stripe_checkout_requests
       SET state='attached',request_json=NULL,session_url='https://checkout.stripe.com/c/pay/cs_test_owned'
       WHERE request_id=$1`,
      [REQUEST_A],
    );
    expect(await ownsRecoverableRegistrationCheckoutRequest(db, REQUEST_A, ownedEvent)).toBe(true);
    await sql.unsafe(
      `UPDATE church_private.stripe_checkout_requests
       SET state='manual_review',session_url=NULL WHERE request_id=$1`,
      [REQUEST_A],
    );
    expect(await ownsRecoverableRegistrationCheckoutRequest(db, REQUEST_A, ownedEvent)).toBe(true);

    await sql.unsafe(
      `UPDATE church_private.stripe_checkout_requests
       SET state='resolved' WHERE request_id=$1`,
      [REQUEST_A],
    );
    expect(await ownsRecoverableRegistrationCheckoutRequest(db, REQUEST_A, ownedEvent)).toBe(false);
    await sql.unsafe(
      `UPDATE church_private.stripe_checkout_requests
       SET state='manual_review' WHERE request_id=$1`,
      [REQUEST_A],
    );

    await sql.unsafe(`UPDATE registrations SET status='cancelled' WHERE id=$1`, [created.registrationId]);
    expect(await ownsRecoverableRegistrationCheckoutRequest(db, REQUEST_A, ownedEvent)).toBe(false);
    await sql.unsafe(`UPDATE registrations SET status='confirmed' WHERE id=$1`, [created.registrationId]);
    expect(await ownsRecoverableRegistrationCheckoutRequest(db, REQUEST_A, ownedEvent)).toBe(false);
  });

  it('rejects malformed ownership probes before preparing a private query', async () => {
    const prepare = vi.fn();
    expect(await ownsRecoverableRegistrationCheckoutRequest(
      { prepare } as unknown as AppDb,
      'not-a-uuid',
      7,
    )).toBe(false);
    expect(await ownsRecoverableRegistrationCheckoutRequest({ prepare } as unknown as AppDb, null, 7)).toBe(false);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('charges the per-person price times the party: amount, line-item quantity, attendee rows, phone and locale', async () => {
    const eventId = await event();
    const party = {
      phone: ' 555 0100 ',
      attendees: [{ name: 'Ada Lovelace', personId: null }, { name: 'Bob', personId: null }, { name: 'Cy', personId: null }],
    };
    const result = await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId, { party, locale: 'zh' }));
    if (result.kind !== 'create') throw new Error('expected create');
    expect(result.requestJson.line_items).toEqual([
      { quantity: 3, price_data: { currency: 'usd', unit_amount: 2500, product_data: { name: 'Summer Retreat' } } },
    ]);
    const [registration] = await sql.unsafe(
      'SELECT status, amount_cents, party_size, phone, locale, manage_token_hash FROM registrations WHERE id = $1',
      [result.registrationId],
    );
    expect(registration).toMatchObject({ status: 'pending', amount_cents: 7500, party_size: 3, phone: '555 0100', locale: 'zh', manage_token_hash: null });
    const attendees = await sql.unsafe('SELECT name, sort, status FROM reg_attendees WHERE registration_id = $1 ORDER BY sort', [result.registrationId]);
    expect(attendees.map((a) => [a.name, a.sort, a.status])).toEqual([['Ada Lovelace', 0, 'active'], ['Bob', 1, 'active'], ['Cy', 2, 'active']]);

    // The same request replays from the stored pair (its quantity/amount are re-checked); a different party conflicts.
    const replay = await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId, { party, locale: 'zh' }));
    expect(replay).toMatchObject({ kind: 'create', registrationId: result.registrationId });
    expect(await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId, {
      party: { ...party, attendees: party.attendees.slice(0, 2) },
    }))).toEqual({ kind: 'conflict' });

    // A tampered stored quantity is refused as a corrupt request.
    await sql.unsafe(
      `UPDATE church_private.stripe_checkout_requests SET request_json = replace(request_json, '"quantity":3', '"quantity":1') WHERE request_id = $1`,
      [REQUEST_A],
    );
    await expect(continueRegistrationCheckoutRequest(db, REQUEST_A, eventId)).rejects.toThrow('checkout_request_corrupt');
  });

  it('digests the party only when one is given, so single-person requests keep their digest', async () => {
    const base = input(REQUEST_A, 7);
    const single = await registrationCheckoutRequestDigest(base);
    const withParty = await registrationCheckoutRequestDigest({
      ...base, party: { phone: null, attendees: [{ name: 'Ada Lovelace', personId: null }] },
    });
    const bigger = await registrationCheckoutRequestDigest({
      ...base, party: { phone: null, attendees: [{ name: 'Ada Lovelace', personId: null }, { name: 'Bob', personId: null }] },
    });
    expect(new Set([single, withParty, bigger]).size).toBe(3);
    expect(await registrationCheckoutRequestDigest({
      ...base, party: { phone: '  ', attendees: [{ name: ' Ada Lovelace ', personId: null }] },
    })).toBe(withParty);
  });

  it('hashes one stable normalized event/identity/amount/currency/sorted-answer representation', async () => {
    const base = input(REQUEST_A, 7, {
      personId: 42,
      name: '  Ada Lovelace  ',
      email: ' ADA@Example.COM ',
      currency: ' USD ',
      answers: [[2, 'yes'], [1, ' Blue ']],
    });
    const digest = await registrationCheckoutRequestDigest(base);
    expect(digest).toBe('980a620ea5cecc4516ed95d05c907cad5aa24557f883f188ea6461408e8c475d');
    expect(await registrationCheckoutRequestDigest({
      ...base,
      answers: [[1, 'Blue'], [2, 'yes']],
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      currency: 'usd',
      eventTitle: 'A renamed event does not alter a submitted identity',
      locale: 'zh',
      appOrigin: 'https://new-origin.example',
    })).toBe(digest);
  });

  it('persists registration, answers, and the minimal reproducible request in one atomic pair', async () => {
    const eventId = await event();
    const questionId = await question(eventId);
    const result = await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId, {
      answers: [[questionId, '  Blue  ']],
    }));

    expect(result.kind).toBe('create');
    if (result.kind !== 'create') throw new Error('expected create');
    expect(result.requestId).toBe(REQUEST_A);
    expect(registrationCheckoutIdempotencyKey(result.requestId)).toBe(`church4christ:registration:${REQUEST_A}`);
    expect(result.requestJson).toEqual(buildRegistrationCheckoutParams({
      ...input(REQUEST_A, eventId),
      registrationId: result.registrationId,
    }));
    expect(result.requestJson).toMatchObject({
      mode: 'payment',
      customer_email: 'ada@example.com',
      metadata: { kind: 'registration', registration_id: String(result.registrationId), request_id: REQUEST_A },
      payment_intent_data: {
        metadata: { kind: 'registration', registration_id: String(result.registrationId), request_id: REQUEST_A },
      },
    });
    expect(result.requestJson).not.toHaveProperty('expires_at');
    expect(result.requestJson.cancel_url).toBe(
      `http://localhost:4321/en/register/${eventId}?error=waiting&checkoutRequestId=${REQUEST_A}`,
    );

    const [registration] = await sql.unsafe(
      `SELECT event_id, name, email, status, amount_cents, currency, submission_key, confirmation_no, party_size
       FROM registrations WHERE id=$1`,
      [result.registrationId],
    );
    expect(registration).toMatchObject({
      event_id: eventId,
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      status: 'pending',
      amount_cents: 2500,
      currency: 'usd',
      submission_key: `checkout:${REQUEST_A}`, // derived from the request id, so a retry converges
      confirmation_no: expect.stringMatching(/^R\d\d-0001$/),
      party_size: 1,
    });
    expect(await sql.unsafe(`SELECT name, status, sort FROM reg_attendees WHERE registration_id=$1`, [result.registrationId]))
      .toEqual([{ name: 'Ada Lovelace', status: 'active', sort: 0 }]);
    expect(await sql.unsafe(`SELECT question_id, value FROM reg_answers WHERE registration_id=$1`, [result.registrationId]))
      .toEqual([{ question_id: questionId, value: 'Blue' }]);

    const [request] = await sql.unsafe(
      `SELECT request_id, request_sha256, registration_id, request_json, state, session_url
       FROM church_private.stripe_checkout_requests WHERE request_id=$1`,
      [REQUEST_A],
    );
    expect(request).toMatchObject({
      request_id: REQUEST_A,
      registration_id: result.registrationId,
      state: 'creating',
      session_url: null,
      request_json: JSON.stringify(result.requestJson),
    });
    expect(request.request_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(request.request_json).not.toMatch(/secret|signature|authorization|card|headers/i);
  });

  it('numbers paid registrations from the shared per-event counter and counts party_size against capacity', async () => {
    const eventId = await event(4);
    await sql.unsafe(
      `INSERT INTO registrations (event_id, name, email, status, submission_key, party_size, confirmation_no)
       VALUES ($1, 'Big party', 'party@example.com', 'confirmed', 'party-key-0000001', 3, 'R00-0099')`,
      [eventId],
    );
    await sql.unsafe(`UPDATE reg_events SET next_confirmation = 100 WHERE id = $1`, [eventId]);

    // 3 seats held + this 1 = 4 of 4: fits, and takes number 100.
    const first = await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId));
    expect(first.kind).toBe('create');
    const [row] = await sql.unsafe(`SELECT confirmation_no FROM registrations WHERE id=$1`, [(first as { registrationId: number }).registrationId]);
    expect(row.confirmation_no).toMatch(/^R\d\d-0100$/);

    // One more would be 5 of 4: refused, and nothing (not even the counter) is written.
    await expect(resolveRegistrationCheckoutRequest(db, input(REQUEST_B, eventId, { email: 'late@example.com' })))
      .rejects.toThrow('event_full');
    expect(await sql.unsafe(`SELECT count(*)::int n FROM registrations WHERE event_id=$1`, [eventId])).toEqual([{ n: 2 }]);
    expect(await sql.unsafe(`SELECT next_confirmation FROM reg_events WHERE id=$1`, [eventId])).toEqual([{ next_confirmation: 101 }]);
  });

  it('returns a capacity-one Stripe cancellation to an owned actionable retry with the same UUID', async () => {
    const eventId = await event(1);
    const created = await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId));
    if (created.kind !== 'create') throw new Error('expected create');
    const cancel = new URL(created.requestJson.cancel_url);
    expect(cancel.search).toBe(`?error=waiting&checkoutRequestId=${REQUEST_A}`);
    const requestId = cancel.searchParams.get('checkoutRequestId');
    const ownsWaitingSeat = await ownsRecoverableRegistrationCheckoutRequest(db, requestId, eventId);
    expect(registrationCheckoutRenderPolicy({
      paid: true,
      capacity: 1,
      takenCount: 1,
      error: cancel.searchParams.get('error'),
      checkoutRequestId: requestId,
      ownsWaitingSeat,
    })).toEqual({ checkoutRequestId: REQUEST_A, isFull: false, reused: true });
  });

  it('returns conflict for the same UUID with a different digest and changes neither row', async () => {
    const eventId = await event();
    const first = await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId));
    expect(first.kind).toBe('create');
    const before = await sql.unsafe(
      `SELECT r.id, r.name, r.email, r.status, q.request_sha256, q.request_json, q.state, q.session_url
       FROM registrations r JOIN church_private.stripe_checkout_requests q ON q.registration_id=r.id
       WHERE q.request_id=$1`,
      [REQUEST_A],
    );

    expect(await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId, { name: 'Grace Hopper' })))
      .toEqual({ kind: 'conflict' });
    expect(await sql.unsafe(
      `SELECT r.id, r.name, r.email, r.status, q.request_sha256, q.request_json, q.state, q.session_url
       FROM registrations r JOIN church_private.stripe_checkout_requests q ON q.registration_id=r.id
       WHERE q.request_id=$1`,
      [REQUEST_A],
    )).toEqual(before);
  });

  it('checks capacity in the pair transaction and rolls back registration, answers, and request together', async () => {
    const eventId = await event(1);
    const questionId = await question(eventId);
    await sql.unsafe(
      `INSERT INTO registrations (event_id, name, email, status, amount_cents, currency, submission_key)
       VALUES ($1, 'Existing', 'existing@example.com', 'pending', 2500, 'usd', 'fixture-existing')`,
      [eventId],
    );

    await expect(resolveRegistrationCheckoutRequest(db, input(REQUEST_B, eventId, {
      answers: [[questionId, 'Answer']],
    }))).rejects.toThrow('event_full');
    expect((await sql.unsafe(`SELECT count(*)::int AS count FROM registrations WHERE event_id=$1`, [eventId]))[0].count).toBe(1);
    expect((await sql.unsafe(`SELECT count(*)::int AS count FROM reg_answers`))[0].count).toBe(0);
    expect((await sql.unsafe(
      `SELECT count(*)::int AS count FROM church_private.stripe_checkout_requests WHERE request_id=$1`,
      [REQUEST_B],
    ))[0].count).toBe(0);
  });

  it('reloads the uniqueness-race winner and applies the same digest/state matrix', async () => {
    const eventId = await event();
    const [left, right] = await Promise.all([
      resolveRegistrationCheckoutRequest(db, input(REQUEST_C, eventId)),
      resolveRegistrationCheckoutRequest(db, input(REQUEST_C, eventId)),
    ]);
    expect(left.kind).toBe('create');
    expect(right.kind).toBe('create');
    if (left.kind !== 'create' || right.kind !== 'create') throw new Error('expected create');
    expect(right.registrationId).toBe(left.registrationId);
    expect(right.requestJson).toEqual(left.requestJson);
    expect((await sql.unsafe(`SELECT count(*)::int AS count FROM registrations WHERE event_id=$1`, [eventId]))[0].count).toBe(1);
    expect((await sql.unsafe(
      `SELECT count(*)::int AS count FROM church_private.stripe_checkout_requests WHERE request_id=$1`,
      [REQUEST_C],
    ))[0].count).toBe(1);
  });

  it('serializes a capacity-one race without exposing a deadlock or overselling', async () => {
    const eventId = await event(1);
    const otherSql = pgClient();
    const otherDb = new PgAdapter(otherSql);
    const gateSql = postgres(DATABASE_URL, { max: 1, fetch_types: false, onnotice: () => {}, connection: { TimeZone: 'UTC' } });
    try {
      await sql.unsafe(`
        CREATE FUNCTION test_checkout_capacity_barrier() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock_shared(8808);
          RETURN NEW;
        END $$;
        CREATE TRIGGER test_checkout_capacity_barrier
        AFTER INSERT ON registrations
        FOR EACH ROW EXECUTE FUNCTION test_checkout_capacity_barrier()
      `);
      await gateSql.unsafe(`SELECT pg_advisory_lock(8808)`);
      const pending = Promise.all([
        resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId))
          .then((result) => result.kind)
          .catch((error: Error) => error.message),
        resolveRegistrationCheckoutRequest(otherDb, input(REQUEST_B, eventId, { email: 'other@example.com' }))
          .then((result) => result.kind)
          .catch((error: Error) => error.message),
      ]);
      let waiting = 0;
      for (let attempt = 0; attempt < 100 && waiting < 2; attempt += 1) {
        // Before the fix both contenders wait on this advisory trigger. After
        // the fix one waits there while the other waits on the earlier event
        // row lock. Either way, two ungranted locks proves both database
        // transactions are active before the coordinator releases the gate.
        // pg_locks is cluster-wide; count only this database's sessions so
        // suites running in other workers' databases cannot inflate it.
        const [row] = await sql.unsafe(`SELECT count(*)::int AS count FROM pg_locks l
          JOIN pg_stat_activity a ON a.pid=l.pid
          WHERE l.granted=false AND a.datname=current_database()`);
        waiting = row.count as number;
        if (waiting < 2) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(2);
      await gateSql.unsafe(`SELECT pg_advisory_unlock(8808)`);
      const outcomes = await pending;
      expect(outcomes.sort()).toEqual(['create', 'event_full']);
      expect(outcomes).not.toContain('deadlock detected');
      expect((await sql.unsafe(`SELECT count(*)::int AS count FROM registrations WHERE event_id=$1`, [eventId]))[0].count).toBe(1);
      expect((await sql.unsafe(
        `SELECT count(*)::int AS count
         FROM church_private.stripe_checkout_requests q
         JOIN registrations r ON r.id=q.registration_id WHERE r.event_id=$1`,
        [eventId],
      ))[0].count).toBe(1);
    } finally {
      await gateSql.unsafe(`SELECT pg_advisory_unlock_all()`);
      await sql.unsafe(`DROP TRIGGER IF EXISTS test_checkout_capacity_barrier ON registrations`);
      await sql.unsafe(`DROP FUNCTION IF EXISTS test_checkout_capacity_barrier()`);
      await gateSql.end();
      await otherSql.end();
    }
  });

  it('replays a stored request created from any supported language, not only English and Chinese', async () => {
    const eventId = await event();
    const created = await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId, { locale: 'ja' }));
    if (created.kind !== 'create') throw new Error('expected create');
    expect(created.requestJson.success_url).toBe('http://localhost:4321/ja/register/done?ok=1&paid=1');
    expect(await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId, { locale: 'ja' }))).toEqual(created);
  });

  it('applies the exact pending reuse matrix without a second registration', async () => {
    const eventId = await event();
    const created = await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId));
    if (created.kind !== 'create') throw new Error('expected create');
    expect(await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId))).toEqual(created);

    await sql.unsafe(
      `UPDATE church_private.stripe_checkout_requests SET state='attached', request_json=NULL, session_url=$2 WHERE request_id=$1`,
      [REQUEST_A, 'https://checkout.stripe.com/c/pay/cs_test_one?prefilled=true#checkout'],
    );
    expect(await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId))).toEqual({
      kind: 'redirect', registrationId: created.registrationId,
      checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_one?prefilled=true#checkout',
    });

    await sql.unsafe(`UPDATE church_private.stripe_checkout_requests SET session_url=NULL WHERE request_id=$1`, [REQUEST_A]);
    expect(await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId))).toEqual({
      kind: 'waiting', registrationId: created.registrationId,
    });

    await sql.unsafe(
      `UPDATE church_private.stripe_checkout_requests SET state='manual_review', request_json=NULL, session_url=NULL WHERE request_id=$1`,
      [REQUEST_A],
    );
    expect(await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId))).toEqual({
      kind: 'review', registrationId: created.registrationId, reason: 'manual_review',
    });
    expect((await sql.unsafe(`SELECT count(*)::int AS count FROM registrations WHERE event_id=$1`, [eventId]))[0].count).toBe(1);
  });

  it('continues only the exact event request from durable state without browser identity fields', async () => {
    const eventId = await event();
    const otherEventId = await event();
    const created = await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId));
    if (created.kind !== 'create') throw new Error('expected create');

    expect(await continueRegistrationCheckoutRequest(db, REQUEST_A, eventId)).toEqual(created);
    expect(await continueRegistrationCheckoutRequest(db, REQUEST_A, otherEventId)).toEqual({ kind: 'conflict' });
    expect(await continueRegistrationCheckoutRequest(db, REQUEST_B, eventId)).toEqual({ kind: 'conflict' });

    await sql.unsafe(
      `UPDATE church_private.stripe_checkout_requests
       SET state='attached', request_json=NULL, session_url=$2 WHERE request_id=$1`,
      [REQUEST_A, 'https://checkout.stripe.com/c/pay/cs_test_continue'],
    );
    expect(await continueRegistrationCheckoutRequest(db, REQUEST_A, eventId)).toEqual({
      kind: 'redirect',
      registrationId: created.registrationId,
      checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_continue',
    });

    await sql.unsafe(`UPDATE registrations SET status='confirmed' WHERE id=$1`, [created.registrationId]);
    expect(await continueRegistrationCheckoutRequest(db, REQUEST_A, eventId)).toEqual({
      kind: 'done', registrationId: created.registrationId,
    });
    expect(await sql.unsafe(
      `SELECT state, request_json, session_url FROM church_private.stripe_checkout_requests WHERE request_id=$1`,
      [REQUEST_A],
    )).toEqual([{ state: 'resolved', request_json: null, session_url: null }]);
  });

  it('atomically attaches the verified session and clears canonical JSON before redirect', async () => {
    const eventId = await event();
    const created = await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId));
    if (created.kind !== 'create') throw new Error('expected create');
    const [beforeAttach] = await sql.unsafe(
      `SELECT next_reconcile_at FROM church_private.stripe_checkout_requests WHERE request_id=$1`,
      [REQUEST_A],
    );
    expect(await attachRegistrationCheckoutRequest(db, {
      requestId: REQUEST_A,
      registrationId: created.registrationId,
      sessionId: 'cs_test_attached',
      sessionUrl: 'https://checkout.stripe.com/c/pay/cs_test_attached',
      amountCents: 2500,
      currency: 'usd',
    })).toBe(true);
    expect(await sql.unsafe(`
      SELECT r.status,r.stripe_checkout_session_id,q.state,q.request_json,q.session_url,q.next_reconcile_at
      FROM registrations r JOIN church_private.stripe_checkout_requests q ON q.registration_id=r.id
      WHERE q.request_id=$1
    `, [REQUEST_A])).toEqual([{
      status: 'pending',
      stripe_checkout_session_id: 'cs_test_attached',
      state: 'attached',
      request_json: null,
      session_url: 'https://checkout.stripe.com/c/pay/cs_test_attached',
      next_reconcile_at: beforeAttach.next_reconcile_at,
    }]);
    expect(await attachRegistrationCheckoutRequest(db, {
      requestId: REQUEST_A,
      registrationId: created.registrationId,
      sessionId: 'cs_test_other',
      sessionUrl: 'https://checkout.stripe.com/c/pay/cs_test_other',
      amountCents: 2500,
      currency: 'usd',
    })).toBe(false);
  });

  it('atomically cancels the pending pair and clears private recovery data for definitive failures', async () => {
    const eventId = await event();
    const created = await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId));
    if (created.kind !== 'create') throw new Error('expected create');
    expect(await cancelRegistrationCheckoutRequest(db, REQUEST_A, created.registrationId)).toBe(true);
    expect(await sql.unsafe(`
      SELECT r.status,q.state,q.request_json,q.session_url,q.next_reconcile_at
      FROM registrations r JOIN church_private.stripe_checkout_requests q ON q.registration_id=r.id
      WHERE q.request_id=$1
    `, [REQUEST_A])).toEqual([{
      status: 'cancelled', state: 'resolved', request_json: null, session_url: null, next_reconcile_at: null,
    }]);
  });

  it('fails closed when stored create parameters are incomplete, extended, or registration-mismatched', async () => {
    const eventId = await event();
    const created = await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId));
    if (created.kind !== 'create') throw new Error('expected create');
    const valid = created.requestJson;
    const corrupt: unknown[] = [
      { metadata: valid.metadata, payment_intent_data: valid.payment_intent_data },
      { ...valid, customer: 'cus_unexpected' },
      {
        ...valid,
        line_items: [{ ...valid.line_items[0], price_data: { ...valid.line_items[0].price_data, secret: 'not-allowed' } }],
      },
      {
        ...valid,
        line_items: [{ ...valid.line_items[0], price_data: { ...valid.line_items[0].price_data, unit_amount: 9999 } }],
      },
      {
        ...valid,
        line_items: [{ ...valid.line_items[0], price_data: { ...valid.line_items[0].price_data, currency: 'cad' } }],
      },
      { ...valid, customer_email: 'attacker@example.com' },
      { ...valid, success_url: 'https://evil.example/en/register/done?ok=1&paid=1' },
      { ...valid, cancel_url: `https://church.example/en/register/${eventId + 1}` },
      { ...valid, line_items: [] },
    ];

    for (const requestJson of corrupt) {
      await sql.unsafe(
        `UPDATE church_private.stripe_checkout_requests SET request_json=$2 WHERE request_id=$1`,
        [REQUEST_A, JSON.stringify(requestJson)],
      );
      await expect(resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId)))
        .rejects.toThrow('checkout_request_corrupt');
    }
  });

  it('rejects a stored redirect unless it is a credential-free default-port checkout.stripe.com HTTPS URL', async () => {
    const eventId = await event();
    const created = await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId));
    if (created.kind !== 'create') throw new Error('expected create');
    for (const checkoutUrl of [
      'https://user:pass@checkout.stripe.com/c/pay/cs_test_one',
      'https://evil.example/c/pay/cs_test_one',
      'https://checkout.stripe.com:444/c/pay/cs_test_one',
    ]) {
      await sql.unsafe(
        `UPDATE church_private.stripe_checkout_requests
         SET state='attached', request_json=NULL, session_url=$2 WHERE request_id=$1`,
        [REQUEST_A, checkoutUrl],
      );
      await expect(resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId)))
        .rejects.toThrow('checkout_request_corrupt');
    }
  });

  it('converges confirmed/cancelled terminal cleanup and never exposes retained request JSON or URL', async () => {
    const eventId = await event();
    const done = await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId));
    const expired = await resolveRegistrationCheckoutRequest(db, input(REQUEST_B, eventId, { email: 'second@example.com' }));
    if (done.kind !== 'create' || expired.kind !== 'create') throw new Error('expected create');

    await sql.unsafe(`UPDATE registrations SET status='confirmed' WHERE id=$1`, [done.registrationId]);
    await sql.unsafe(
      `UPDATE church_private.stripe_checkout_requests SET state='attached', request_json=NULL, session_url='https://checkout.test/done' WHERE request_id=$1`,
      [REQUEST_A],
    );
    expect(await resolveRegistrationCheckoutRequest(db, input(REQUEST_A, eventId))).toEqual({
      kind: 'done', registrationId: done.registrationId,
    });

    await sql.unsafe(`UPDATE registrations SET status='cancelled' WHERE id=$1`, [expired.registrationId]);
    await sql.unsafe(
      `UPDATE church_private.stripe_checkout_requests SET state='attached', request_json=NULL, session_url='https://checkout.test/expired' WHERE request_id=$1`,
      [REQUEST_B],
    );
    expect(await resolveRegistrationCheckoutRequest(db, input(REQUEST_B, eventId, { email: 'second@example.com' })))
      .toEqual({ kind: 'expired' });

    expect(await sql.unsafe(
      `SELECT request_id, state, request_json, session_url
       FROM church_private.stripe_checkout_requests WHERE request_id IN ($1,$2) ORDER BY request_id`,
      [REQUEST_A, REQUEST_B],
    )).toEqual([
      { request_id: REQUEST_A, state: 'resolved', request_json: null, session_url: null },
      { request_id: REQUEST_B, state: 'resolved', request_json: null, session_url: null },
    ]);
  });
});
