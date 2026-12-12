// How real Postgres constraint errors are classified: the cases of test/constraintErrors.d1.test.ts, plus the
// Stripe checkout writer, whose SQL runs on Postgres only. Self-skips without DATABASE_URL.
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { resolveRegistrationCheckoutRequest } from '../../src/lib/stripeCheckoutRequests';
import { CONSTRAINT_ERROR_CASES, defineConstraintErrorCases, raiseRealError } from '../shared/constraintErrorCases';
import { DATABASE_URL, hasPg, pgClient, resetSchema } from './helpers';

describe.skipIf(!hasPg)('constraint error classification (Postgres)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  let db: AppDb;

  beforeAll(async () => {
    await resetSchema(sql);
    execFileSync(process.execPath, ['scripts/db/migrate-supabase.mjs'], {
      env: { ...process.env, SUPABASE_DB_URL: DATABASE_URL }, encoding: 'utf8',
    });
    db = new PgAdapter(sql);
  });
  afterAll(async () => {
    await sql?.end();
  });

  defineConstraintErrorCases('postgres', () => db);

  // Only a unique violation can mean that another request stored this checkout first, so only then is the
  // stored request read again. Without a stored winner the original error always reaches the caller.
  it.each(CONSTRAINT_ERROR_CASES)('Stripe checkout looks for a concurrent winner after $name: code 23505 only', async (example) => {
    const error = await raiseRealError(db, example.statements);
    const [event] = await sql.unsafe(
      `INSERT INTO reg_events (starts_at, price_cents, currency) VALUES (datetime('now', '+1 day'), 2500, 'usd') RETURNING id`,
    );
    let lookups = 0;
    const failingWrites: AppDb = {
      prepare(text) {
        if (/FROM church_private\.stripe_checkout_requests q/.test(text)) lookups += 1;
        return db.prepare(text);
      },
      batch: () => Promise.reject(error),
    };
    const caught = await resolveRegistrationCheckoutRequest(failingWrites, {
      requestId: '00000000-0000-4000-8000-000000097001',
      eventId: event.id as number,
      personId: null,
      name: 'Case Person',
      email: 'case-person@example.test',
      amountCents: 2500,
      currency: 'usd',
      answers: [],
      eventTitle: 'Case Event',
      locale: 'en',
      appOrigin: 'http://localhost:4321',
    }).then(() => null, (thrown: unknown) => thrown);
    expect(caught).toBe(error);
    expect(lookups).toBe(example.code === '23505' ? 2 : 1);
  });
});
