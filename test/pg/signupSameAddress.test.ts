import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The account module also owns recovery, whose delivery module imports the Workers `cloudflare:email` runtime.
vi.mock('../../src/lib/identityRecoveryOutbox', () => ({ prepareIdentityRecoveryNotification: async () => null }));

import { savePerson } from '../../src/lib/adminDb';
import type { AppDb } from '../../src/lib/appDb';
import { beginSignup, completeVerifiedSignup } from '../../src/lib/identityAccount';
import { identityTrustedRequestContext } from '../../src/lib/identityAuth';
import { createNewcomerObservationIntent } from '../../src/lib/identityBusinessIntent';
import { commitPeopleImport } from '../../src/lib/peopleImportDb';
import { parsePeopleImport, PEOPLE_IMPORT_HEADERS } from '../../src/lib/peopleImport';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { hasPg, inFlight, pgClient } from './helpers';

const vars = {
  IDENTITY_VERIFICATION_SECRET: 'same-address-verification-secret-at-least-thirty-two-characters',
  IDENTITY_SOURCE_KEY_SECRET: 'same-address-stable-source-secret-at-least-thirty-two-characters',
  IDENTITY_SOURCE_KEY_ID: 'v1',
};
const HOLD = 'SELECT pg_advisory_xact_lock(9001,1)';

// Two requests for one address, on connections of their own. The first one has written everything and is not yet
// committed when the second one checks. All people are made up.
describe.skipIf(!hasPg)('one address, two requests at the same moment (PostgreSQL)', () => {
  const clients = hasPg ? [pgClient(), pgClient(), pgClient()] : [];
  const [firstSql, secondSql, control] = clients;
  const second = hasPg ? new PgAdapter(secondSql) : (null as never);
  afterAll(async () => { await Promise.all(clients.map((client) => client.end())); });

  /** Keeps the transaction that links the address open until the test lets it go. */
  const held = (): AppDb => {
    const db = new PgAdapter(firstSql);
    return { supportsRowLocks: true, prepare: (sql) => db.prepare(sql), batch: (statements) => db.batch(
      statements.some((statement) => (statement as unknown as { sqlText: string }).sqlText.includes('INSERT INTO person_contact_links'))
        ? [...statements, db.prepare(HOLD)] : statements) };
  };
  const waiting = async () => (await control`SELECT count(*)::int n FROM pg_stat_activity
    WHERE datname=current_database() AND wait_event_type='Lock'`)[0].n;
  let sequence = 0;
  type Request = (db: AppDb, email: string) => Promise<() => Promise<unknown>>;

  const signUp: Request = async (db, email) => {
    const begun = await beginSignup(second, vars, { campusId: 1, email, displayName: 'Maria Muster',
      requestContext: identityTrustedRequestContext(new Headers({ 'CF-Connecting-IP': `198.18.8.${++sequence}` }), `same-address-${sequence}`) });
    return async () => (await completeVerifiedSignup(db, vars, { campusId: 1, operationId: begun.public.operationId,
      publicId: begun.delivery.publicId, code: begun.delivery.code })).status;
  };
  const visitorCard: Request = async (db, email) => async () => (await createNewcomerObservationIntent(db, vars, {
    campusId: 1, intentId: crypto.randomUUID(), backend: 'supabase',
    intake: { name: 'Maria Muster', email, phone: null, locale: 'en', visitDate: '2026-12-27', serviceTypeId: null, contactConsent: true, answers: [] },
  })).status;
  const staffForm: Request = async (db, email) => async () => {
    const saved = await savePerson(db, { id: null, firstName: '', lastName: '', displayName: 'Added Person', email, phone: null,
      role: 'member', active: true, lang: null, birthday: null, address: null }, 'staff');
    return saved.ok ? 'added' : saved.code;
  };
  const staffFile: Request = async (db, email) => {
    const row: Record<string, string> = { record_type: 'person', display_name: 'Added Person', email };
    const parsed = parsePeopleImport(new TextEncoder().encode(
      `${PEOPLE_IMPORT_HEADERS.join(',')}\n${PEOPLE_IMPORT_HEADERS.map((header) => row[header] ?? '').join(',')}`), { today: '2026-12-31' });
    expect(parsed.errors).toEqual([]);
    return () => commitPeopleImport(db, 'supabase', parsed).then(() => 'added', (error: Error) => error.constructor.name);
  };

  beforeAll(async () => { if (hasPg) expect(await (await signUp(second, 'settle-index@example.test'))()).toBe('authenticated'); });

  it.each([
    ['a visitor card', visitorCard, 'consumed', 'a sign-up', signUp, 'review'],
    ['a sign-up', signUp, 'authenticated', 'a visitor card', visitorCard, 'review'],
    ['a visitor card', visitorCard, 'consumed', 'a person from the staff form', staffForm, 'identity_review_required'],
    ['a person from the staff form', staffForm, 'added', 'a visitor card', visitorCard, 'review'],
    ['a visitor card', visitorCard, 'consumed', 'an imported person', staffFile, 'PeopleImportConflictError'],
    ['an imported person', staffFile, 'added', 'a visitor card', visitorCard, 'review'],
    ['a sign-up', signUp, 'authenticated', 'a person from the staff form', staffForm, 'identity_review_required'],
    ['a person from the staff form', staffForm, 'added', 'a sign-up', signUp, 'review'],
    ['a sign-up', signUp, 'authenticated', 'an imported person', staffFile, 'PeopleImportConflictError'],
    ['an imported person', staffFile, 'added', 'a sign-up', signUp, 'review'],
  ] as const)('case %#: the address goes to one person only', async (_first, open, opened, _second, late, refused) => {
    const email = `same-address-${++sequence}@example.test`;
    // The address is known already, for example from a sign-up that was not finished.
    await signUp(second, email);
    const [one, two] = [await open(held(), email), await late(second, email)];
    const gate = await control.reserve();
    let results: unknown[];
    try {
      await gate`SELECT pg_advisory_lock(9001,1)`;
      const saving = inFlight(one());
      await vi.waitFor(async () => expect(await waiting()).toBe(1), { timeout: 10_000 });
      const checking = inFlight(two());
      await vi.waitFor(async () => expect(await waiting()).toBe(2), { timeout: 10_000 });
      await gate`SELECT pg_advisory_unlock(9001,1)`;
      results = await Promise.all([saving, checking]);
    } finally { await gate`SELECT pg_advisory_unlock_all()`; gate.release(); }
    expect(results).toEqual([opened, refused]);
    expect((await control`SELECT count(DISTINCT l.person_id)::int n FROM person_contact_links l
      JOIN contact_points c ON c.id=l.contact_point_id WHERE c.normalized_value=${email}`)[0].n).toBe(1);
  });
});
