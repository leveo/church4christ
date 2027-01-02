// Decisions about a sign-up whose address the church already knows (src/lib/signupReview.ts).
// Runs unchanged on D1 (test/signupReview.test.ts) and PostgreSQL (test/pg/signupReview.test.ts). All people are made up.
import { describe, expect, it } from 'vitest';
import { savePerson } from '../../src/lib/adminDb';
import type { AppDb } from '../../src/lib/appDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { beginRecovery, beginSignin, beginSignup, completeRecoveryRequest, completeSigninLink, completeVerifiedSignup } from '../../src/lib/identityAccount';
import { identityTrustedRequestContext } from '../../src/lib/identityAuth';
import { beginGivingContinuation, beginRegistrationContinuation, completeGivingContinuation, completeRegistrationContinuation } from '../../src/lib/identityBusinessContinuation';
import { beginTeamApplicationIntent, completeTeamApplicationIntent, createNewcomerObservationIntent } from '../../src/lib/identityBusinessIntent';
import { ensureActivePersonContactLink, upsertContactPoint } from '../../src/lib/identityDb';
import { approveIdentityRecovery } from '../../src/lib/identityRecovery';
import { deliverIdentityRecoveryNotifications } from '../../src/lib/identityRecoveryOutbox';
import { listRegistrationsForPerson } from '../../src/lib/regDb';
import { knownAddresses } from '../../src/lib/regKnown';
import { findRegistrationForPerson } from '../../src/lib/regManage';
import { commitPeopleImport, preflightPeopleImport, PeopleImportConflictError } from '../../src/lib/peopleImportDb';
import { parsePeopleImport, PEOPLE_IMPORT_HEADERS } from '../../src/lib/peopleImport';
import {
  decideSignupReview, getSignupReview, listDecidedSignupReviews, listSignupReviews, putBackSignupAddress, type SignupReviewDecision,
} from '../../src/lib/signupReview';

const vars = {
  IDENTITY_VERIFICATION_SECRET: 'review-suite-verification-secret-at-least-thirty-two-characters',
  IDENTITY_SOURCE_KEY_SECRET: 'review-suite-stable-source-secret-at-least-thirty-two-characters',
  IDENTITY_SOURCE_KEY_ID: 'v1',
  IDENTITY_RECOVERY_KEY_SECRET: 'review-suite-recovery-key-secret-at-least-thirty-two-characters',
  IDENTITY_RECOVERY_KEY_ID: 'v1',
  EMAIL_FROM: 'church@example.test', APP_ORIGIN: 'https://church.example',
};
const NOW = 2_000_000_000;
const recent = { schemaVersion: 2 as const, sessionId: crypto.randomUUID(), authMethod: 'email_otp' as const, authTime: NOW - 5, stepUpTime: NOW - 5 };

export function signupReviewSuite(openDb: () => AppDb, backend: 'd1' | 'supabase'): void {
  const db: AppDb = {
    get supportsRowLocks() { return openDb().supportsRowLocks; },
    prepare: (sql) => openDb().prepare(sql), batch: (statements) => openDb().batch(statements),
  };
  let sequence = 860_000;
  const next = () => ++sequence;
  const address = (label: string) => `${label}-${next()}@example.test`;
  const context = () => identityTrustedRequestContext(
    new Headers({ 'CF-Connecting-IP': `198.18.${100 + Math.floor(next() / 240) % 100}.${sequence % 240 + 1}` }), `review-suite-${sequence}`);
  const run = (sql: string, ...values: unknown[]) => db.prepare(sql).bind(...values).run();
  const value = (sql: string, ...values: unknown[]) => db.prepare(sql).bind(...values).first<number>('n');
  const row = (sql: string, ...values: unknown[]) => db.prepare(sql).bind(...values).first();

  async function administrator() {
    const id = next();
    await run("INSERT INTO people(id,display_name,email,role,super_admin,active) VALUES(?1,'Suite Admin',?2,'admin',1,1)", id, `admin-${id}@example.test`);
    return id;
  }
  /** A hidden profile, as a visitor card or a group stores it. Staff never switched it on or off. */
  const HIDDEN = { active: 0, identity_state: 'provisional', provisional_source: 'newcomer', auth_disabled_at: '2026-01-01 00:00:00' };
  async function person(email: string, columns: Record<string, string | number | null> = {}) {
    const id = next(); const all = { id, display_name: `Known Person ${id}`, email, ...HIDDEN, ...columns };
    await run(`INSERT INTO people(${Object.keys(all).join(',')}) VALUES(${Object.keys(all).map((_, i) => `?${i + 1}`).join(',')})`, ...Object.values(all));
    return id;
  }
  /** What staff leave when they switch off somebody who could sign in before accounts needed a confirmed address. */
  const SWITCHED_OFF = { active: 0, identity_state: 'active', provisional_source: null, auth_disabled_at: null };
  async function campus() {
    const id = next();
    await run('INSERT INTO campuses(id,slug,name) VALUES(?1,?2,?3)', id, `review-${id}`, `Review ${id}`);
    return id;
  }
  /** As if the last request for a code was a while ago. */
  const laterOn = () => run('DELETE FROM identity_rate_limits');
  async function signUp(email: string, displayName = 'Maria Muster', campusId = 1) {
    await laterOn();
    const begun = await beginSignup(db, vars, { campusId, email, displayName, requestContext: context() });
    return completeVerifiedSignup(db, vars, { campusId, operationId: begun.public.operationId, publicId: begun.delivery.publicId, code: begun.delivery.code });
  }
  async function review(email: string, displayName?: string, campusId?: number) {
    const result = await signUp(email, displayName, campusId);
    if (result.status !== 'review') throw new Error(`expected a review, got ${result.status}`);
    return result.reviewCaseId;
  }
  async function apply(email: string, name = 'Maria Muster') {
    const teamId = next(); const intentId = crypto.randomUUID();
    await run('INSERT INTO teams(id,campus_id,sort) VALUES(?1,1,0)', teamId);
    const begun = await beginTeamApplicationIntent(db, vars, { campusId: 1, intentId, teamId, positionId: null, message: 'I would like to help', name, email, phone: null, requestContext: context() });
    if (begun.status !== 'verification_required') throw new Error(begun.status);
    expect(await completeTeamApplicationIntent(db, vars, { campusId: 1, intentId, publicId: begun.delivery.publicId, code: begun.delivery.code })).toEqual({ status: 'review' });
    const caseId = await value(`SELECT c.id n FROM identity_account_review_cases c JOIN identity_business_intents i ON i.signup_operation_id=c.operation_id WHERE i.intent_id=?1`, intentId);
    return { teamId, intentId, caseId: caseId! };
  }
  async function signsIn(email: string, campusId = 1) {
    await laterOn();
    const { delivery } = await beginSignin(db, vars, { campusId, email, requestContext: context() });
    if (!delivery) return null;
    const result = await completeSigninLink(db, vars, { campusId, publicId: delivery.publicId, token: delivery.token });
    return result.status === 'authenticated' ? result.personId : null;
  }
  async function decide(caseId: number, decision: SignupReviewDecision, options: { through?: AppDb; actor?: number; campusId?: number | null } = {}) {
    const campusId = options.campusId ?? null; const view = await getSignupReview(db, { caseId, campusId });
    return decideSignupReview(options.through ?? db, { caseId, campusId, decision, profileIds: view!.profiles.map((profile) => profile.id), profileState: view!.profiles[0]?.state,
      actorPersonId: options.actor ?? await administrator(), assurance: recent, nowEpochSeconds: NOW });
  }
  const putBack = async (caseId: number, through: AppDb = db) => putBackSignupAddress(through, { caseId, campusId: null, actorPersonId: await administrator(),
    actorEmail: 'admin@example.test', assurance: recent, nowEpochSeconds: NOW });
  const caseOf = (id: number) => row('SELECT state,resolution FROM identity_account_review_cases WHERE id=?1', id);
  const owners = (email: string) => value(`SELECT count(*) n FROM verified_contact_owners o JOIN contact_points c ON c.id=o.contact_point_id WHERE c.normalized_value=?1`, email);
  const audits = (type: string, subject: number) => value('SELECT count(*) n FROM identity_audit_events WHERE event_type=?1 AND subject_person_id=?2', type, subject);
  /** Does something between the check and the write. Only a decision prepares an audit entry. */
  const between = (change: () => Promise<unknown>): AppDb => {
    let deciding = false; let done = false;
    return { get supportsRowLocks() { return db.supportsRowLocks; },
      prepare: (sql) => { deciding ||= sql.includes('INSERT INTO identity_audit_events'); return db.prepare(sql); },
      batch: async (statements) => { if (deciding && !done) { done = true; await change(); } return db.batch(statements); } };
  };
  const importFamily = async (email: string) => {
    const file = [{ record_type: 'person', display_name: 'Maria Muster', email, active: 'true', household_key: 'f', household_name: 'Muster', household_role: 'adult', household_primary: 'true' },
      { record_type: 'dependent', display_name: 'Kim Muster', household_key: 'f', household_role: 'child', household_primary: 'false' }] as Record<string, string>[];
    await commitPeopleImport(db, backend, parsePeopleImport(new TextEncoder().encode(
      [PEOPLE_IMPORT_HEADERS.join(','), ...file.map((item) => PEOPLE_IMPORT_HEADERS.map((header) => item[header] ?? '').join(','))].join('\n')), { today: '2026-12-31' }));
    return (await value('SELECT id n FROM people WHERE email=?1', email))!;
  };

  /** A guest registers for a free event with an address that the church already has: stored without a person. */
  async function guestRegisters(email: string, campusId = 1) {
    await laterOn();
    const event = next(); const starts = '2036-01-01 00:00:00';
    await run("INSERT INTO reg_events(id,campus_id,starts_at,price_cents,currency,active) VALUES(?1,?2,?3,0,'usd',1)", event, campusId, starts);
    const begun = await beginRegistrationContinuation(db, { ...vars, STRIPE_MODE: 'test' }, { campusId, intentId: crypto.randomUUID(), name: 'Typed Name', email, locale: 'en', answers: [], requestContext: context(),
      event: { id: event, title: 'Suite Event', price_cents: 0, currency: 'usd', active: 1, closes_at: null, starts_at: starts } });
    if (begun.status !== 'verification_required') throw new Error(begun.status);
    const done = await completeRegistrationContinuation(db, { ...vars, STRIPE_MODE: 'test' }, { campusId, intentId: begun.intentId, publicId: begun.delivery.publicId, code: begun.delivery.code, appOrigin: vars.APP_ORIGIN });
    expect(done).toMatchObject({ status: 'done', guest: true });
    expect(await row('SELECT person_id,campus_id FROM registrations WHERE id=?1', done.registrationId)).toEqual({ person_id: null, campus_id: campusId });
    return { id: done.registrationId!, event, operationId: begun.operationId };
  }
  async function guestGives(email: string) {
    await laterOn();
    const begun = await beginGivingContinuation(db, { ...vars, STRIPE_MODE: 'test' }, { campusId: 1, intentId: crypto.randomUUID(), fundId: 1, fundName: 'General', amountCents: 1_000, currency: 'usd', frequency: 'once',
      name: 'Typed Name', email, locale: 'en', requestContext: context() });
    if (begun.status !== 'verification_required') throw new Error(begun.status);
    await completeGivingContinuation(db, { ...vars, STRIPE_MODE: 'test' }, { campusId: 1, intentId: begun.intentId, publicId: begun.delivery.publicId, code: begun.delivery.code });
    return begun.operationId;
  }

  /** An account recovery that wants the address and has a first approval. It ends seven days after `at`. */
  async function reserve(email: string, at = '2036-01-01') {
    const account = await signUp(address('recovering')); if (account.status !== 'authenticated') throw new Error(account.status);
    const accountEmail = (await db.prepare('SELECT email FROM people WHERE id=?1').bind(account.personId).first<string>('email'))!;
    const begun = await beginRecovery(db, vars, { campusId: 1, accountEmail, reachableEmail: email, now: `${at} 00:00:00`, requestContext: context() });
    const asked = await completeRecoveryRequest(db, vars, { campusId: 1, operationId: begun.public.operationId, publicId: begun.delivery.publicId, code: begun.delivery.code, now: `${at} 00:01:00` });
    if (asked.status !== 'review') throw new Error(asked.status);
    const time = Math.floor(Date.parse(`${at}T00:02:00Z`) / 1000);
    const held = await approveIdentityRecovery(db, vars, { campusId: 1, caseId: asked.recoveryCaseId, actorPersonId: await administrator(), now: `${at} 00:02:00`,
      assurance: { ...recent, authTime: time, stepUpTime: time } });
    expect(held.status).toBe('holding');
    return asked.recoveryCaseId;
  }
  const recoveryState = (id: number) => db.prepare('SELECT state FROM identity_recovery_cases WHERE id=?1').bind(id).first<string>('state');

  describe('an address that an account recovery has reserved', () => {
    const entry = (email: string) => ({ id: null, firstName: '', lastName: '', displayName: 'Added Person', email, phone: null, role: 'member' as const, active: true, lang: null, birthday: null, address: null });
    const file = (email: string) => { const item: Record<string, string> = { record_type: 'person', display_name: 'Added Person', email };
      return parsePeopleImport(new TextEncoder().encode([PEOPLE_IMPORT_HEADERS.join(','), PEOPLE_IMPORT_HEADERS.map((header) => item[header] ?? '').join(',')].join('\n')), { today: '2026-12-31' }); };

    it('gives staff who add or import a person the same answer as another address in use', async () => {
      const email = address('reserved'); await reserve(email);
      expect(await savePerson(db, entry(email), 'staff')).toMatchObject({ ok: false, code: 'identity_review_required', errors: { email: 'errors.identityReviewRequired' } });
      expect((await preflightPeopleImport(db, file(email))).errors).toMatchObject([{ code: 'identity_review_required', field: 'email' }]);
      await expect(commitPeopleImport(db, backend, file(email))).rejects.toBeInstanceOf(PeopleImportConflictError);
      expect(await value('SELECT count(*) n FROM people WHERE email=?1', email)).toBe(0);
    });

    it('also when the recovery reserves it after the check', async () => {
      for (const add of [(through: AppDb, email: string) => savePerson(through, entry(email), 'staff').then((saved) => saved.ok ? 'added' : saved.code),
        (through: AppDb, email: string) => commitPeopleImport(through, backend, file(email)).then(() => 'added', (error: Error) => error.constructor.name)]) {
        const email = address('reserved-late'); let done = false;
        const late: AppDb = { get supportsRowLocks() { return db.supportsRowLocks; }, prepare: (sql) => db.prepare(sql),
          batch: async (statements) => { if (!done) { done = true; await reserve(email); } return db.batch(statements); } };
        expect(['identity_review_required', 'PeopleImportConflictError']).toContain(await add(late, email));
        expect(await value('SELECT count(*) n FROM people WHERE email=?1', email)).toBe(0);
      }
    });

    it('is free again after the recovery has ended', async () => {
      const [form, upload] = [address('ended-form'), address('ended-file')]; const ended = [await reserve(form, '2025-01-01'), await reserve(upload, '2025-01-01')];
      expect(await savePerson(db, entry(form), 'staff')).toMatchObject({ ok: true });
      expect(await commitPeopleImport(db, backend, file(upload))).toMatchObject({ people: 1 });
      for (const id of ended) expect(await recoveryState(id)).toBe('expired');
    });

    it.each(['same_person', 'new_account'] as const)('is decided as %s once the recovery has ended, not before', async (decision) => {
      const open = address('open-recovery'); await person(open); await reserve(open);
      expect(await decide(await review(open), decision)).toEqual({ status: 'refused', reason: 'address_recovery' });
      const email = address('ended-recovery'); await person(email); const caseId = await review(email); const ended = await reserve(email, '2025-01-01');
      expect(await decide(caseId, decision)).toMatchObject({ status: 'done' });
      expect(await recoveryState(ended)).toBe('expired'); expect(await owners(email)).toBe(1);
    });
  });

  describe('a child', () => {
    it.each(['household role', 'birthday'])('gets no account this way, and a parent with the same address gets a new one: %s', async (kind) => {
      const email = address('child'); const birthday = `${new Date().getFullYear() - 10}-01-01`;
      const id = kind === 'birthday' ? await person(email, { birthday }) : await person(email);
      if (kind !== 'birthday') { const household = next(); await run("INSERT INTO households(id,name) VALUES(?1,'Child Family')", household);
        await run("INSERT INTO household_members(household_id,person_id,display_name,role,is_primary) VALUES(?1,?2,'Known','child',0)", household, id); }
      const caseId = await review(email);
      expect(await decide(caseId, 'same_person')).toEqual({ status: 'refused', reason: 'child' });
      const done = await decide(caseId, 'new_account'); expect(done).toMatchObject({ status: 'done' });
      expect(await signsIn(email)).toBe(done.status === 'done' ? done.personId : 0);
      expect(await value("SELECT count(*) n FROM people WHERE id=?1 AND identity_state='active' AND active=1 AND email=?2", id, email)).toBe(0);
    });

    it('is refused in the database when the birthday is entered after the check', async () => {
      const email = address('child-late'); const id = await person(email); const caseId = await review(email);
      expect(await decide(caseId, 'same_person', { through: between(() => run('UPDATE people SET birthday=?1 WHERE id=?2', `${new Date().getFullYear() - 10}-01-01`, id)) }))
        .toEqual({ status: 'refused', reason: 'child' });
      expect(await owners(email)).toBe(0);
    });
  });

  const leads: Record<string, (id: number) => Promise<unknown>> = {
    'role': (id) => run("UPDATE people SET role='editor' WHERE id=?1", id),
    'finance': (id) => run('UPDATE people SET finance=1 WHERE id=?1', id),
    'area': (id) => run("UPDATE people SET admin_areas='newcomers' WHERE id=?1", id),
    'campus role': (id) => run("UPDATE campus_memberships SET role='admin',active=0 WHERE person_id=?1", id),
    'team leader': async (id) => { const team = next(); await run('INSERT INTO teams(id,sort) VALUES(?1,0)', team); await run('INSERT INTO team_members(team_id,person_id,is_leader) VALUES(?1,?2,1)', team, id); },
    'group leader': async (id) => { const group = next(); await run("INSERT INTO groups(id,name) VALUES(?1,'Suite Group')", group);
      await run("INSERT INTO group_members(group_id,person_id,display_name,is_admin) VALUES(?1,?2,'Known',1)", group, id); },
    'ministry leader': (id) => run("INSERT INTO ministries(id,slug,category,leader_person_id) VALUES(?1,?2,'test',?3)", next(), `suite-${sequence}`, id),
    'community coordinator': (id) => run("INSERT INTO fellowships(id,campus_id,slug,name,coordinator_id) VALUES(?1,1,?2,'Suite',?3)", next(), `suite-${sequence}`, id),
  };

  describe('the list', () => {
    it('does not name an account of another campus', async () => {
      const email = address('account-elsewhere'); const other = await campus();
      const account = await signUp(email, 'Max Muster', other); const caseId = await review(email);
      const id = account.status === 'authenticated' ? account.personId : 0;
      expect((await getSignupReview(db, { caseId, campusId: 1 }))!.account).toMatchObject({ id, name: '', missing: [{ id: 1 }] });
      expect((await getSignupReview(db, { caseId, campusId: null }))!.account).toMatchObject({ id, name: 'Max Muster', missing: [{ id: 1 }] });
    });

    it('makes an account of another campus an ordinary member where the person signed up', async () => {
      const email = address('add-campus'); const other = await campus(); const third = await campus();
      const account = await signUp(email, 'Max Muster', other); const id = account.status === 'authenticated' ? account.personId : 0;
      // Rights of an earlier membership must not come back.
      await run("INSERT INTO campus_memberships(campus_id,person_id,role,finance,admin_areas,active) VALUES(1,?1,'editor',1,'newcomers',0)", id);
      const elsewhere = await review(email, 'Max Muster', third);
      expect(await decide(elsewhere, 'add_campus', { campusId: third })).toEqual({ status: 'refused', reason: 'other_campus' });
      const application = await apply(email, 'Max Muster'); const { caseId } = application;
      expect(await signsIn(email)).toBeNull();
      const view = (await getSignupReview(db, { caseId, campusId: null }))!;
      expect(view.account!.missing.map((item) => item.id).sort((a, b) => a - b)).toEqual([1, third]);
      expect(Object.keys(view.decisions)).toEqual(['add_campus', 'decline']);
      const results = await Promise.all([decide(view.caseId, 'add_campus'), decide(view.caseId, 'add_campus')]);
      expect(results.filter((result) => result.status === 'done')).toMatchObject([{ personId: id, notice: 'ready' }]);
      expect(results).toContainEqual({ status: 'refused', reason: 'already_decided' });
      for (const place of [1, third]) expect(await row('SELECT role,finance,admin_areas,active FROM campus_memberships WHERE campus_id=?1 AND person_id=?2', place, id))
        .toEqual({ role: 'member', finance: 0, admin_areas: '', active: 1 });
      expect(await signsIn(email)).toBe(id); expect(await signsIn(email, third)).toBe(id);
      expect(await value('SELECT count(*) n FROM team_applications WHERE person_id=?1 AND team_id=?2', id, application.teamId)).toBe(1);
      expect(await audits('signup_review_campus_added', id)).toBe(1); expect(await caseOf(view.caseId)).toEqual({ state: 'approved', resolution: 'campus_added' });
    });

    it('adds no campus when the account is switched off after the check', async () => {
      const email = address('add-campus-late'); const account = await signUp(email, 'Max Muster', await campus()); const id = account.status === 'authenticated' ? account.personId : 0;
      const caseId = await review(email);
      expect(await decide(caseId, 'add_campus', { through: between(() => run('UPDATE people SET active=0 WHERE id=?1', id)) })).toMatchObject({ status: 'refused' });
      expect(await value('SELECT count(*) n FROM campus_memberships WHERE person_id=?1 AND campus_id=1', id)).toBe(0);
      expect(await caseOf(caseId)).toMatchObject({ state: 'open' });
    });

    it('does not give a leadership or rights in the added campus back', async () => {
      for (const [kind, reason] of [['team leader', 'leadership'], ['group leader', 'leadership'], ['ministry leader', 'leadership'], ['community coordinator', 'leadership'], ['event access', 'leadership'], ['role', 'rights']] as const) {
        const lead = async (id: number) => {
          if (kind !== 'event access') return leads[kind](id);
          const event = next(); await run("INSERT INTO reg_events(id,starts_at,price_cents,currency,active) VALUES(?1,'2036-01-01 00:00:00',0,'usd',1)", event);
          return run("INSERT INTO reg_event_access(event_id,person_id,role) VALUES(?1,?2,'desk')", event, id);
        };
        const account = async (email: string) => { const result = await signUp(email, 'Max Muster', await campus()); return result.status === 'authenticated' ? result.personId : 0; };
        const email = address('led-there'); await lead(await account(email));
        expect(await decide(await review(email), 'add_campus'), kind).toEqual({ status: 'refused', reason });
        const late = address('led-there-late'); const id = await account(late); const caseId = await review(late);
        expect(await decide(caseId, 'add_campus', { through: between(() => lead(id)) }), kind).toEqual({ status: 'refused', reason });
        expect(await value('SELECT count(*) n FROM campus_memberships WHERE person_id=?1 AND campus_id=1 AND active=1', id)).toBe(0);
      }
      // A leadership in another campus does not change and is no reason.
      const email = address('leads-elsewhere'); const other = await campus(); const result = await signUp(email, 'Max Muster', other); const id = result.status === 'authenticated' ? result.personId : 0;
      const team = next(); await run('INSERT INTO teams(id,campus_id,sort) VALUES(?1,?2,0)', team, other); await run('INSERT INTO team_members(campus_id,team_id,person_id,is_leader) VALUES(?1,?2,?3,1)', other, team, id);
      expect(await decide(await review(email), 'add_campus')).toMatchObject({ status: 'done', personId: id });
    });

    it('leaves out event registrations and gifts, which did not ask for an account', async () => {
      const email = address('guest'); await person(email);
      const place = await guestRegisters(email); const old = await guestRegisters(email); const gift = await guestGives(email);
      const caseFor = async (operation: string) => (await value('SELECT id n FROM identity_account_review_cases WHERE operation_id=?1', operation))!;
      const [stored, earlier, given] = [await caseFor(place.operationId), await caseFor(old.operationId), await caseFor(gift)];
      expect(await caseOf(stored)).toEqual({ state: 'dismissed', resolution: 'guest_registration' });
      // Before 1.9.4 these records stayed open. A gift whose payment page could not be opened stays open too.
      await run("UPDATE identity_account_review_cases SET state='open',resolution=NULL,resolved_at=NULL WHERE id IN (?1,?2)", earlier, given);
      expect(await caseOf(given)).toEqual({ state: 'open', resolution: null });
      const mine = <T extends { address: string }>(rows: T[]) => rows.filter((item) => item.address === email);
      for (const campusId of [null, 1]) {
        expect(mine(await listSignupReviews(db, campusId))).toEqual([]); expect(mine(await listDecidedSignupReviews(db, campusId))).toEqual([]);
        for (const caseId of [stored, earlier, given]) expect(await getSignupReview(db, { caseId, campusId })).toBeNull();
      }
      // A sign-up with the same address is one request and is decided alone.
      const caseId = await review(email); expect(mine(await listSignupReviews(db, null))).toMatchObject([{ caseId, requests: 1 }]);
      expect(await decide(caseId, 'same_person')).toMatchObject({ status: 'done' });
      for (const open of [earlier, given]) expect(await caseOf(open)).toEqual({ state: 'open', resolution: null });
      expect(mine(await listDecidedSignupReviews(db, null))).toMatchObject([{ caseId, resolution: 'same_person' }]);
    });

    it('has one row for each address and shows a campus only its own requests', async () => {
      const email = address('list'); const other = await campus(); await person(email);
      const first = await review(email); const second = await review(email, 'Max Muster', other);
      const mine = (rows: Awaited<ReturnType<typeof listSignupReviews>>) => rows.filter((item) => item.address === email);
      const [all] = mine(await listSignupReviews(db, null));
      expect(mine(await listSignupReviews(db, null))).toHaveLength(1);
      expect(all).toMatchObject({ requests: 2, application: false }); expect([...all.names].sort()).toEqual(['Maria Muster', 'Max Muster']);
      expect(mine(await listSignupReviews(db, 1))).toMatchObject([{ caseId: first, requests: 1, names: ['Maria Muster'] }]);
      expect(await getSignupReview(db, { caseId: second, campusId: 1 })).toBeNull();
    });

    it('shows nothing about a profile of another campus and decides it under all campuses', async () => {
      const other = await campus(); const email = address('elsewhere'); const id = await person(email, { home_campus_id: other }); const caseId = await review(email);
      const view = await getSignupReview(db, { caseId, campusId: 1 });
      expect(view).toMatchObject({ profiles: [{ id, name: '', holds: null, blocks: ['other_campus'] }], decisions: { same_person: ['other_campus'], new_account: ['other_campus'], decline: [] } });
      expect(await decide(caseId, 'same_person', { campusId: 1 })).toEqual({ status: 'refused', reason: 'other_campus' });
      expect(await decide(caseId, 'same_person')).toMatchObject({ status: 'done', personId: id });
      expect(await signsIn(email)).toBe(id);
      expect(await row('SELECT active,role FROM campus_memberships WHERE person_id=?1 AND campus_id=1', id)).toEqual({ active: 1, role: 'member' });
    });
  });

  describe('a profile with a newcomer card', () => {
    async function card(email: string) {
      const saved = await createNewcomerObservationIntent(db, vars, { campusId: 1, intentId: crypto.randomUUID(), backend, intake: { name: 'Maria Muster', email,
        phone: '+14155550' + String(next()).slice(-3), locale: 'en', visitDate: '2026-12-27', serviceTypeId: null, contactConsent: true, answers: [] } });
      if (saved.status !== 'consumed') throw new Error(saved.status);
      return saved.provisionalPersonId;
    }

    it('gets the account when it is the same person, and the card stays with the profile', async () => {
      const email = address('card-same'); const id = await card(email); const caseId = await review(email);
      expect(await getSignupReview(db, { caseId, campusId: 1 })).toMatchObject({ profiles: [{ id, blocks: [], holds: { newcomerCards: 1, phone: true } }], decisions: { same_person: [], new_account: [], decline: [] } });
      expect(await decide(caseId, 'same_person')).toMatchObject({ status: 'done', personId: id });
      expect(await signsIn(email)).toBe(id);
      expect(await value('SELECT count(*) n FROM newcomer_submissions WHERE linked_person_id=?1', id)).toBe(1);
      expect(await row('SELECT email,active,identity_state FROM people WHERE id=?1', id)).toEqual({ email, active: 1, identity_state: 'active' });
    });

    it('keeps the card when somebody else gets the account, and the address can be put back', async () => {
      const email = address('card-other'); const id = await card(email); const caseId = await review(email);
      const done = await decide(caseId, 'new_account'); expect(done).toMatchObject({ status: 'done' });
      const account = done.status === 'done' ? done.personId : null;
      expect(account).not.toBe(id); expect(await signsIn(email)).toBe(account);
      expect(await value('SELECT count(*) n FROM newcomer_submissions WHERE linked_person_id=?1', id)).toBe(1);
      expect(await putBack(caseId)).toMatchObject({ status: 'done' });
      expect(await signsIn(email)).toBeNull();
      expect(await value(`SELECT count(*) n FROM person_contact_links l JOIN contact_points c ON c.id=l.contact_point_id
        WHERE l.person_id=?1 AND c.normalized_value=?2 AND l.ended_at IS NULL`, id, email)).toBe(1);
    });
  });

  describe('same person', () => {
    it('opens an imported profile with its family and files the application', async () => {
      const email = address('import'); const id = await importFamily(email); const { teamId, intentId, caseId } = await apply(email);
      const view = await getSignupReview(db, { caseId, campusId: null });
      expect(view).toMatchObject({ decisions: { same_person: [], new_account: [], decline: [] },
        profiles: [{ id, holds: { household: 'Muster', householdMembers: 2, children: 1 } }], requests: [{ message: 'I would like to help', filed: true }] });
      expect(await signsIn(email)).toBeNull();
      expect(await decide(caseId, 'same_person')).toMatchObject({ status: 'done', personId: id, notice: 'ready', to: email });
      expect(await signsIn(email)).toBe(id);
      expect(await signUp(email)).toMatchObject({ status: 'authenticated', personId: id, created: false });
      expect(await caseOf(caseId)).toEqual({ state: 'approved', resolution: 'same_person' });
      expect(await row("SELECT status,message FROM team_applications WHERE person_id=?1 AND team_id=?2", id, teamId)).toEqual({ status: 'P', message: 'I would like to help' });
      // The internal record keeps waiting for a code; the case carries the decision.
      expect(await row('SELECT state,result_person_id FROM identity_business_intents WHERE intent_id=?1', intentId)).toEqual({ state: 'review', result_person_id: null });
      expect(await audits('signup_review_same_person', id)).toBe(1);
      expect(await value('SELECT count(*) n FROM household_members WHERE person_id=?1', id)).toBe(1);
    });

    it('opens a profile that has the address only as a contact and keeps its other address as a contact', async () => {
      const email = address('contact'); const former = address('former'); const id = await person(former); const point = await upsertContactPoint(db, { kind: 'email', value: email });
      await ensureActivePersonContactLink(db, { personId: id, contactPointId: point.id, kind: 'email', source: 'test' });
      expect(await decide(await review(email), 'same_person')).toMatchObject({ status: 'done' });
      expect(await signsIn(email)).toBe(id); expect(await signsIn(former)).toBeNull();
      const links = await db.prepare(`SELECT c.normalized_value address,l.is_primary FROM person_contact_links l JOIN contact_points c ON c.id=l.contact_point_id
        WHERE l.person_id=?1 AND l.ended_at IS NULL ORDER BY l.is_primary DESC`).bind(id).all();
      expect(links.results).toEqual([{ address: email, is_primary: 1 }, { address: former, is_primary: 0 }]);
    });

    it('closes all requests of the address and files only applications under the same name', async () => {
      const email = address('family'); const id = await person(email);
      const other = await apply(email, 'Max Muster'); const mine = await apply(email);
      const view = await getSignupReview(db, { caseId: mine.caseId, campusId: null });
      // Both requests have the same second as their time; the page names the one that speaks for the address.
      const [main, second] = view!.caseId === mine.caseId ? [mine, other] : [other, mine];
      expect(await decide(main.caseId, 'same_person')).toMatchObject({ status: 'done' });
      expect(await caseOf(second.caseId)).toEqual({ state: 'dismissed', resolution: 'with_other_request' });
      expect((await db.prepare('SELECT team_id FROM team_applications WHERE person_id=?1').bind(id).all()).results).toEqual([{ team_id: main.teamId }]);
    });

    it.each(Object.keys(leads))('is refused for a profile with rights or a leadership: %s', async (kind) => {
      const email = address('leader'); const id = await person(email); await leads[kind](id); const caseId = await review(email);
      expect(await decide(caseId, 'same_person')).toMatchObject({ status: 'refused', reason: /leader|coordinator/.test(kind) ? 'leadership' : 'rights' });
      expect(await owners(email)).toBe(0); expect(await caseOf(caseId)).toMatchObject({ state: 'open' });
    });
    it.each(Object.keys(leads))('is refused in the database when this appears after the check: %s', async (kind) => {
      const email = address('late'); const id = await person(email); const caseId = await review(email); await getSignupReview(db, { caseId, campusId: null });
      expect(await decide(caseId, 'same_person', { through: between(() => leads[kind](id)) })).toMatchObject({ status: 'refused', reason: /leader|coordinator/.test(kind) ? 'leadership' : 'rights' });
      expect(await owners(email)).toBe(0); expect(await caseOf(caseId)).toMatchObject({ state: 'open' }); expect(await audits('signup_review_same_person', id)).toBe(0);
    });

    it('is refused for a deleted profile, for several profiles and for a profile with an account', async () => {
      const deleted = address('deleted'); await person(deleted, { deleted_at: '2026-01-01 00:00:00' });
      expect(await decide(await review(deleted), 'same_person')).toEqual({ status: 'refused', reason: 'deleted' });
      const shared = address('shared'); await person(shared); const second = await person(address('second')); const point = await upsertContactPoint(db, { kind: 'email', value: shared });
      await ensureActivePersonContactLink(db, { personId: second, contactPointId: point.id, kind: 'email', source: 'test' });
      expect(await decide(await review(shared), 'same_person')).toEqual({ status: 'refused', reason: 'several_profiles' });
      const account = await signUp(address('account')); const extra = address('extra'); const extraPoint = await upsertContactPoint(db, { kind: 'email', value: extra });
      await ensureActivePersonContactLink(db, { personId: account.status === 'authenticated' ? account.personId : 0, contactPointId: extraPoint.id, kind: 'email', source: 'test' });
      const caseId = await review(extra);
      expect(await decide(caseId, 'same_person')).toEqual({ status: 'refused', reason: 'verified_address' });
      expect(await decide(caseId, 'new_account')).toEqual({ status: 'refused', reason: 'verified_address' });
    });

    it('says that the owner of a confirmed address cannot sign in now', async () => {
      for (const [column, set, reason] of [['active', 0, 'inactive_owner'], ['deleted_at', '2026-01-01 00:00:00', 'deleted_owner']] as const) {
        const email = address('owner-off'); const account = await signUp(email); const id = account.status === 'authenticated' ? account.personId : 0;
        await run(`UPDATE people SET ${column}=?1 WHERE id=?2`, set, id); const caseId = await review(email);
        for (const decision of ['same_person', 'new_account'] as const) expect(await decide(caseId, decision)).toEqual({ status: 'refused', reason });
        expect((await getSignupReview(db, { caseId, campusId: null }))!.decisions).toEqual({ same_person: [reason], new_account: [reason], decline: [] });
      }
    });

    it('does not count a deleted team, group or ministry as a leadership', async () => {
      const email = address('led-before'); const id = await person(email); const caseId = await review(email);
      for (const kind of ['team leader', 'group leader', 'ministry leader']) await leads[kind](id);
      expect(await decide(caseId, 'same_person')).toEqual({ status: 'refused', reason: 'leadership' });
      await run("UPDATE teams SET deleted_at='2026-01-01 00:00:00' WHERE id IN (SELECT team_id FROM team_members WHERE person_id=?1)", id);
      await run("UPDATE groups SET deleted_at='2026-01-01 00:00:00' WHERE id IN (SELECT group_id FROM group_members WHERE person_id=?1)", id);
      await run("UPDATE ministries SET deleted_at='2026-01-01 00:00:00' WHERE leader_person_id=?1", id);
      expect(await decide(caseId, 'same_person')).toMatchObject({ status: 'done', personId: id });
    });

    it('says what to do when more than ten profiles use the address', async () => {
      const email = address('many'); const point = await upsertContactPoint(db, { kind: 'email', value: email }); const ids: number[] = [];
      for (let i = 0; i < 11; i++) { ids.push(await person(address('many-other')));
        await ensureActivePersonContactLink(db, { personId: ids[i], contactPointId: point.id, kind: 'email', source: 'test' }); }
      const caseId = await review(email); expect(await decide(caseId, 'new_account')).toEqual({ status: 'refused', reason: 'too_many_profiles' });
      await run("UPDATE person_contact_links SET ended_at=datetime('now') WHERE person_id=?1", ids[0]);
      expect(await decide(caseId, 'new_account')).toMatchObject({ status: 'done' });
    });

    it('says that an address of a finished recovery cannot be used again', async () => {
      const email = address('recovered'); const recovery = await reserve(email); const time = Math.floor(Date.parse('2036-01-02T00:03:00Z') / 1000);
      await deliverIdentityRecoveryNotifications(db, { ...vars, EMAIL_DEV_LOG: '1' }, { caseId: recovery, now: '2036-01-01 00:02:30' });
      const completed = await approveIdentityRecovery(db, vars, { campusId: 1, caseId: recovery, actorPersonId: await administrator(), now: '2036-01-02 00:03:00',
        assurance: { ...recent, authTime: time, stepUpTime: time } });
      if (completed.status !== 'completed') throw new Error(completed.status);
      // The account moves to another address, and somebody else has this one now.
      await run('DELETE FROM verified_contact_owners WHERE person_id=?1', completed.personId);
      await run("UPDATE person_contact_links SET ended_at=datetime('now') WHERE person_id=?1", completed.personId);
      await run('UPDATE people SET email=?1 WHERE id=?2', address('moved-on'), completed.personId);
      const caseId = await review(email);
      expect(await decide(caseId, 'same_person').then((result) => result.status)).toBe('refused');
      expect(await decide(caseId, 'new_account')).toEqual({ status: 'refused', reason: 'address_recovered' });
      expect(await decide(caseId, 'decline')).toMatchObject({ status: 'done' });
    });

    it('is refused when a second profile gets the address after the check', async () => {
      const email = address('late-second'); await person(email); const second = await person(address('late-other')); const caseId = await review(email);
      const point = await upsertContactPoint(db, { kind: 'email', value: email });
      expect(await decide(caseId, 'same_person', { through: between(() => ensureActivePersonContactLink(db, { personId: second, contactPointId: point.id, kind: 'email', source: 'test' })) }))
        .toEqual({ status: 'refused', reason: 'several_profiles' });
      expect(await owners(email)).toBe(0);
    });
  });

  describe('what the page says about a profile before it is opened', () => {
    const profileOf = async (caseId: number) => (await getSignupReview(db, { caseId, campusId: null }))!.profiles[0];
    const metadata = async (type: string, subject: number) => JSON.parse((await db.prepare('SELECT metadata_json FROM identity_audit_events WHERE event_type=?1 AND subject_person_id=?2')
      .bind(type, subject).first<string>('metadata_json'))!) as Record<string, unknown>;

    it('names a profile that staff switched off, and keeps its earlier state in the audit history', async () => {
      for (const [form, before] of [
        [SWITCHED_OFF, { active: 0, identityState: 'active', provisionalSource: null, authDisabledAt: null }],
        [{ provisional_source: 'people_import' }, { active: 0, identityState: 'provisional', provisionalSource: 'people_import', authDisabledAt: HIDDEN.auth_disabled_at }],
        [{ provisional_source: 'admin_people' }, { active: 0, identityState: 'provisional', provisionalSource: 'admin_people', authDisabledAt: HIDDEN.auth_disabled_at }],
      ] as const) {
        const email = address('switched-off'); const id = await person(email, form); const caseId = await review(email);
        await run('UPDATE campus_memberships SET active=0 WHERE person_id=?1', id);
        expect(await profileOf(caseId)).toMatchObject({ id, inactive: true, blocks: [] });
        expect(await decide(caseId, 'same_person')).toMatchObject({ status: 'done', personId: id });
        expect(await metadata('signup_review_same_person', id)).toEqual({ caseId, campusIds: [1], before: { ...before, endedCampusIds: [1] } });
        expect(await signsIn(email)).toBe(id);
      }
    });

    it('does not call a hidden profile or an active one switched off', async () => {
      for (const form of [{}, { provisional_source: 'team_application' }, { provisional_source: 'group' }, { active: 1, provisional_source: 'people_import' }] as Record<string, string | number>[]) {
        const email = address('hidden'); await person(email, form); expect(await profileOf(await review(email))).toMatchObject({ inactive: false, blocks: [] });
      }
    });

    const changes: Record<string, (id: number) => Promise<unknown>> = {
      'is switched off': (id) => run('UPDATE people SET active=0 WHERE id=?1', id),
      'may no longer sign in': (id) => run("UPDATE people SET auth_disabled_at='2026-12-31 00:00:00' WHERE id=?1", id),
      'loses the membership in the campus': (id) => run('UPDATE campus_memberships SET active=0 WHERE person_id=?1 AND campus_id=1', id),
      'was hidden and is now switched off by staff': (id) => run("UPDATE people SET active=0,identity_state='active',provisional_source=NULL WHERE id=?1", id),
    };
    it.each(Object.keys(changes))('does not let in somebody who, after the page was opened, %s', async (kind) => {
      const unchanged = async (id: number, email: string, caseId: number, before: unknown) => {
        expect(await row('SELECT * FROM people WHERE id=?1', id)).toEqual(before); expect(await owners(email)).toBe(0);
        expect(await caseOf(caseId)).toMatchObject({ state: 'open' }); expect(await audits('signup_review_same_person', id)).toBe(0);
        expect(await signsIn(email)).toBeNull();
      };
      const ready = async () => { const email = address('meanwhile'); const id = await person(email, { active: 1, provisional_source: 'people_import' }); return { email, id, caseId: await review(email) }; };
      // Before the form arrives.
      const first = await ready(); const shown = await profileOf(first.caseId); await changes[kind](first.id); let before = await row('SELECT * FROM people WHERE id=?1', first.id);
      const form = { caseId: first.caseId, campusId: null, decision: 'same_person' as const, profileIds: [first.id], actorPersonId: await administrator(), assurance: recent, nowEpochSeconds: NOW };
      for (const profileState of [shown.state, undefined, '']) expect(await decideSignupReview(db, { ...form, profileState })).toEqual({ status: 'refused', reason: 'changed' });
      await unchanged(first.id, first.email, first.caseId, before);
      // Between the check and the write.
      const second = await ready();
      expect(await decide(second.caseId, 'same_person', { through: between(async () => { await changes[kind](second.id); before = await row('SELECT * FROM people WHERE id=?1', second.id); }) }))
        .toEqual({ status: 'refused', reason: 'changed' });
      await unchanged(second.id, second.email, second.caseId, before);
      expect(await value('SELECT active n FROM campus_memberships WHERE person_id=?1 AND campus_id=1', second.id)).toBe(kind.startsWith('loses') ? 0 : 1);
      // With the page as it is now, staff can still decide.
      expect(await decide(first.caseId, 'same_person')).toMatchObject({ status: 'done', personId: first.id }); expect(await signsIn(first.email)).toBe(first.id);
    });

    /** A follow-up about somebody else, given to this person. */
    async function task(assignee: number, status: string, campusId = 1, runStatus = 'active') {
      const template = next(); const workflow = crypto.randomUUID(); const id = crypto.randomUUID(); const about = await person(address('about'));
      await run("INSERT INTO workflow_templates(id,campus_id,name,steps_json,trigger_type) VALUES(?1,?2,'Suite Workflow','[]','manual')", template, campusId);
      await run("INSERT INTO workflow_runs(id,campus_id,template_id,person_id,name,request_key,status) VALUES(?1,?2,?3,?4,'Suite Run',?1,?5)", workflow, campusId, template, about, runStatus);
      await run(`INSERT INTO workflow_tasks(id,campus_id,run_id,step_index,title,assignee_id,due_at,next_reminder_at,status,notes)
        VALUES(?1,?2,?3,0,'Call',?4,'2036-01-01 00:00:00','2036-01-01 00:00:00',?5,'made up')`, id, campusId, workflow, assignee, status);
      return { id, about };
    }

    it.each(['pending', 'in_progress'])('refuses a profile with an open follow-up task until somebody else has it: %s', async (status) => {
      const email = address('follow-up'); const id = await person(email); const caseId = await review(email); const open = await task(id, status);
      expect(await profileOf(caseId)).toMatchObject({ blocks: ['leadership'], holds: { followUps: 1 } });
      expect(await decide(caseId, 'same_person')).toEqual({ status: 'refused', reason: 'leadership' });
      await run('UPDATE workflow_tasks SET assignee_id=?1 WHERE id=?2', await administrator(), open.id);
      expect(await decide(caseId, 'same_person', { through: between(() => task(id, status)) })).toEqual({ status: 'refused', reason: 'leadership' });
      await run('UPDATE workflow_tasks SET assignee_id=?1 WHERE assignee_id=?2', await administrator(), id);
      expect(await decide(caseId, 'same_person')).toMatchObject({ status: 'done', personId: id });
    });

    it('shows completed tasks and templates, which are no reason to refuse', async () => {
      const email = address('followed-up'); const id = await person(email); const caseId = await review(email);
      await task(id, 'completed'); await task(id, 'cancelled', 1, 'cancelled');
      // Staff do not see a task about a deleted person and could not give it to somebody else.
      const { about } = await task(id, 'pending'); await run("UPDATE people SET deleted_at='2026-01-01 00:00:00' WHERE id=?1", about);
      await run("INSERT INTO workflow_templates(id,campus_id,name,steps_json,trigger_type,default_assignee_id) VALUES(?1,1,'Suite Template','[]','manual',?2)", next(), id);
      expect(await profileOf(caseId)).toMatchObject({ blocks: [], holds: { followUps: 3, followUpTemplates: 1 } });
      expect(await decide(caseId, 'same_person')).toMatchObject({ status: 'done', personId: id });
    });

    it('refuses to add a campus where the account still has an open follow-up task, not another one', async () => {
      const email = address('follow-up-there'); const other = await campus(); const account = await signUp(email, 'Max Muster', other); const id = account.status === 'authenticated' ? account.personId : 0;
      await task(id, 'pending', other); const there = await task(id, 'pending'); const caseId = await review(email);
      expect(await decide(caseId, 'add_campus')).toEqual({ status: 'refused', reason: 'leadership' });
      await run("UPDATE workflow_tasks SET status='completed' WHERE id=?1", there.id);
      expect(await decide(caseId, 'add_campus')).toMatchObject({ status: 'done', personId: id });
    });

    it('says who manages the household, and whether a birthday is stored', async () => {
      const email = address('manager'); const id = await importFamily(email); const caseId = await review(email);
      await run('UPDATE household_members SET is_owner=0 WHERE person_id=?1', id);
      expect(await profileOf(caseId)).toMatchObject({ holds: { managesHousehold: false, birthday: false } });
      await run('UPDATE household_members SET is_owner=1 WHERE person_id=?1', id); await run("UPDATE people SET birthday='1980-01-01' WHERE id=?1", id);
      expect(await profileOf(caseId)).toMatchObject({ blocks: [], holds: { managesHousehold: true, birthday: true } });
    });
  });

  describe('requests from two campuses', () => {
    /** The newest request is the one of the main campus. */
    async function requests(email: string, otherName: string) {
      const [same, another] = [await campus(), await campus()];
      const old = [await review(email, 'Maria Muster', same), await review(email, otherName, another)]; const caseId = await review(email);
      for (const id of old) await run("UPDATE identity_account_review_cases SET created_at='2026-01-01 00:00:00' WHERE id=?1", id);
      return { same, another, old, caseId };
    }
    const memberships = async (id: number) => (await db.prepare('SELECT campus_id id FROM campus_memberships WHERE person_id=?1 AND active=1 ORDER BY campus_id').bind(id).all<{ id: number }>()).results.map((item) => item.id);

    it.each(['same_person', 'new_account'] as const)('open each campus that was asked for under the same name, and no other: %s', async (decision) => {
      const email = address('two-campuses'); const id = await person(email); const asked = await requests(email, 'Max Muster');
      const view = (await getSignupReview(db, { caseId: asked.caseId, campusId: null }))!;
      expect(view.caseId).toBe(asked.caseId); expect(view.campuses.map((item) => item.id).sort((a, b) => a - b)).toEqual([1, asked.same]);
      const done = await decide(asked.caseId, decision); expect(done).toMatchObject({ status: 'done' }); const personId = done.status === 'done' ? done.personId! : 0;
      expect(personId === id).toBe(decision === 'same_person'); expect(await memberships(personId)).toEqual([1, asked.same]);
      expect(await signsIn(email)).toBe(personId); expect(await signsIn(email, asked.same)).toBe(personId); expect(await signsIn(email, asked.another)).toBeNull();
      for (const closed of asked.old) expect(await caseOf(closed)).toEqual({ state: 'dismissed', resolution: 'with_other_request' });
    });

    it('decides only the selected campus when one is selected', async () => {
      const email = address('one-campus'); const id = await person(email); const other = await campus(); const there = await review(email, 'Maria Muster', other); const caseId = await review(email);
      expect(await decide(caseId, 'same_person', { campusId: 1 })).toMatchObject({ status: 'done' });
      expect(await memberships(id)).toEqual([1]); expect(await caseOf(there)).toMatchObject({ state: 'open' });
      expect(await decide(there, 'add_campus')).toMatchObject({ status: 'done', personId: id }); expect(await memberships(id)).toEqual([1, other]);
    });

    it('add to an account only the campuses that were asked for under the newest name', async () => {
      const email = address('two-campuses-account'); const home = await campus(); const account = await signUp(email, 'Maria Muster', home);
      const id = account.status === 'authenticated' ? account.personId : 0;
      // The requests come on different days; the limit for one address counts over all campuses.
      const asked = await requests(email, 'Max Muster');
      expect((await getSignupReview(db, { caseId: asked.caseId, campusId: null }))!.account!.missing.map((item) => item.id).sort((a, b) => a - b)).toEqual([1, asked.same]);
      expect(await decide(asked.caseId, 'add_campus')).toMatchObject({ status: 'done', personId: id }); expect(await memberships(id)).toEqual([1, home, asked.same].sort((a, b) => a - b));
      // When only the request with another name is for a campus without the account, staff can still decline it.
      const shared = address('two-campuses-close'); const member = await signUp(shared, 'Maria Muster', home);
      const { caseId } = await requests(shared, 'Max Muster');
      const places = (await getSignupReview(db, { caseId, campusId: null }))!.campuses;
      for (const place of places) await run('INSERT INTO campus_memberships(campus_id,person_id) VALUES(?1,?2)', place.id, member.status === 'authenticated' ? member.personId : 0);
      expect((await getSignupReview(db, { caseId, campusId: null }))!.decisions).toEqual({ close: [], decline: [] });
    });
  });

  describe('a name index that is not finished', () => {
    it('offers no decision, and each reading goes on until every profile is found', async () => {
      const email = address('indexing'); const id = await person(email); const caseId = await review(email); const first = 1_500_000_000;
      const shown = (await getSignupReview(db, { caseId, campusId: null }))!; expect(shown).toMatchObject({ indexing: false, decisions: { same_person: [] } });
      // A large change: more people than one reading prepares. The last one has the same address, written with a space.
      await run(`INSERT INTO people(id,display_name,email) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1100)
        SELECT ${first}+i,'Filler '||i,CASE WHEN i=1100 THEN ' '||CAST(?1 AS TEXT) ELSE 'filler-'||i||'@example.test' END FROM n`, email);
      const form = { caseId, campusId: null, decision: 'same_person' as const, profileIds: [id], profileState: shown.profiles[0].state, actorPersonId: 0, assurance: recent, nowEpochSeconds: NOW };
      await run('UPDATE identity_person_canonical_keys SET is_current=0 WHERE person_id BETWEEN ?1 AND ?2', first + 1, first + 1100);
      expect(await decideSignupReview(db, { ...form, actorPersonId: await administrator() })).toEqual({ status: 'refused', reason: 'not_offered' });
      await run('UPDATE identity_person_canonical_keys SET is_current=0 WHERE person_id BETWEEN ?1 AND ?2', first + 1, first + 1100);
      expect(await getSignupReview(db, { caseId, campusId: null })).toMatchObject({ indexing: true, decisions: {} });
      const ready = (await getSignupReview(db, { caseId, campusId: null }))!;
      expect(ready.profiles.map((profile) => profile.id)).toEqual([id, first + 1100]);
      expect(ready).toMatchObject({ indexing: false, decisions: { same_person: ['several_profiles'], new_account: [], decline: [] } });
      expect(await owners(email)).toBe(0);
    });
  });

  describe('different person', () => {
    it.each(['a profile', 'a deleted profile', 'a profile with the address as contact'])('gives the address of %s to a new account, and back again', async (kind) => {
      const email = address('recycled'); const linked = kind.endsWith('contact');
      const former = linked ? address('keeps') : email;
      const id = kind === 'a deleted profile' ? await person(former, { deleted_at: '2026-01-01 00:00:00' }) : linked ? await person(former) : await importFamily(former);
      if (linked) await ensureActivePersonContactLink(db, { personId: id, contactPointId: (await upsertContactPoint(db, { kind: 'email', value: email })).id, kind: 'email', source: 'test' });
      const linksOf = () => db.prepare(`SELECT c.normalized_value address,l.is_primary,l.notification_enabled FROM person_contact_links l JOIN contact_points c ON c.id=l.contact_point_id
        WHERE l.person_id=?1 AND l.ended_at IS NULL ORDER BY 1`).bind(id).all().then(({ results }) => results);
      const before = { person: await row('SELECT email,active,deleted_at FROM people WHERE id=?1', id), links: await linksOf() };
      const { caseId, teamId } = await apply(email);
      const result = await decide(caseId, 'new_account'); expect(result).toMatchObject({ status: 'done', notice: 'ready' });
      const account = result.status === 'done' ? result.personId! : 0; expect(account).not.toBe(id);
      expect(await signsIn(email)).toBe(account);
      expect(await value('SELECT count(*) n FROM household_members WHERE person_id=?1', account)).toBe(0);
      expect(await value("SELECT count(*) n FROM team_applications WHERE person_id=?1 AND status='P'", account)).toBe(1);
      expect(await value('SELECT count(*) n FROM person_contact_links l JOIN contact_points c ON c.id=l.contact_point_id WHERE l.person_id=?1 AND l.ended_at IS NULL AND c.normalized_value=?2', id, email)).toBe(0);
      expect(await audits('signup_review_address_released', id)).toBe(1);
      expect(await row("SELECT person_id,previous_person_id FROM contact_ownership_events WHERE person_id=?1 AND event_type='transferred'", account)).toEqual({ person_id: account, previous_person_id: id });
      expect(JSON.stringify((await db.prepare('SELECT metadata_json FROM identity_audit_events WHERE subject_person_id=?1').bind(id).all()).results)).not.toContain('@');

      expect(await getSignupReview(db, { caseId, campusId: null })).toMatchObject({ state: 'approved', putBack: { blocks: [] } });
      expect((await listDecidedSignupReviews(db, null)).find((item) => item.caseId === caseId)).toMatchObject({ resolution: 'new_account', decidedBy: 'Suite Admin' });
      expect(await putBack(caseId)).toMatchObject({ status: 'done', personId: id, notice: 'declined', to: email });
      expect({ person: await row('SELECT email,active,deleted_at FROM people WHERE id=?1', id), links: await linksOf() }).toEqual(before);
      expect(await owners(email)).toBe(0); expect(await signsIn(email)).toBeNull();
      expect(await row('SELECT active FROM people WHERE id=?1 AND deleted_at IS NOT NULL AND auth_disabled_at IS NOT NULL', account)).toEqual({ active: 0 });
      expect(await row('SELECT status FROM team_applications WHERE person_id=?1 AND team_id=?2', account, teamId)).toEqual({ status: 'R' });
      expect(await audits('signup_review_address_returned', id)).toBe(1); expect(await caseOf(caseId)).toEqual({ state: 'rejected', resolution: 'put_back' });
      expect(await putBack(caseId)).toEqual({ status: 'refused', reason: 'not_offered' });
      // The old profile can now be opened for its own person.
      if (kind !== 'a deleted profile') { expect(await decide(await review(email), 'same_person')).toMatchObject({ status: 'done', personId: id }); expect(await signsIn(email)).toBe(id); }
    });

    const uses: Record<string, (id: number) => Promise<unknown>> = {
      'a group': async (id) => { const group = next(); await run("INSERT INTO groups(id,name) VALUES(?1,'Suite Group')", group); await run("INSERT INTO group_members(group_id,person_id,display_name) VALUES(?1,?2,'New')", group, id); },
      'a phone number': (id) => run("UPDATE people SET phone='+15550100' WHERE id=?1", id),
      'a note': (id) => run("INSERT INTO person_notes(person_id,author_email,body) VALUES(?1,'admin@example.test','made up')", id),
      'a right': (id) => run("UPDATE people SET admin_areas='newcomers' WHERE id=?1", id),
    };
    it.each(Object.keys(uses))('does not put the address back when the new account has %s', async (kind) => {
      const email = address('used'); const id = await person(email); const caseId = await review(email); const result = await decide(caseId, 'new_account');
      const account = result.status === 'done' ? result.personId! : 0;
      expect(await putBack(caseId, between(() => uses[kind](account)))).toEqual({ status: 'refused', reason: 'account_in_use' });
      expect(await putBack(caseId)).toEqual({ status: 'refused', reason: 'account_in_use' });
      expect(await signsIn(email)).toBe(account); expect(await audits('signup_review_address_returned', id)).toBe(0);
    });

    it('does not put the address back to a profile that has another sign-in address by now', async () => {
      const email = address('moved'); const id = await person(email); const caseId = await review(email); await decide(caseId, 'new_account');
      const elsewhere = address('new-address'); const point = await upsertContactPoint(db, { kind: 'email', value: elsewhere });
      await ensureActivePersonContactLink(db, { personId: id, contactPointId: point.id, kind: 'email', source: 'test' });
      expect(await decide(await review(elsewhere), 'same_person')).toMatchObject({ status: 'done', personId: id });
      expect(await putBack(caseId)).toEqual({ status: 'refused', reason: 'profile_changed' });
    });

    it('is refused while a recovery uses the profile or the address', async () => {
      const email = address('recovering'); const id = await person(email); const caseId = await review(email); const bucket = 'b'.repeat(64);
      await run("INSERT INTO identity_recovery_cases(id,campus_id,person_id,state,requester_bucket_hash,expires_at) VALUES(?1,1,?2,'open',?3,'2036-01-01 00:00:00')", next(), id, bucket);
      expect(await decide(caseId, 'new_account')).toEqual({ status: 'refused', reason: 'recovery' });
      expect(await decide(caseId, 'same_person')).toEqual({ status: 'refused', reason: 'recovery' });
      const target = address('reserved'); await person(target); const second = await review(target); const point = await upsertContactPoint(db, { kind: 'email', value: target });
      await run("INSERT INTO identity_recovery_cases(id,campus_id,contact_point_id,state,requester_bucket_hash,expires_at) VALUES(?1,1,?2,'open',?3,'2036-01-01 00:00:00')", next(), point.id, bucket);
      expect(await decide(second, 'new_account')).toEqual({ status: 'refused', reason: 'address_recovery' });
      expect(await decide(second, 'decline')).toMatchObject({ status: 'done' });
    });
  });

  describe('when no profile uses the address', () => {
    it.each(['household', 'planning center', 'former link', 'linked record'])('offers a new account for a %s, because signing up again would lead here again', async (kind) => {
      const email = address('no-profile'); const point = await upsertContactPoint(db, { kind: 'email', value: email });
      if (kind === 'household') { const id = next(); await run("INSERT INTO households(id,name) VALUES(?1,'Suite Family')", id);
        await run("INSERT INTO household_contact_links(campus_id,household_id,contact_point_id,source) VALUES(1,?1,?2,'test')", id, point.id); }
      if (kind === 'planning center') await run("INSERT INTO identity_observations(campus_id,source,source_key,normalized_email,status) VALUES(1,'planning_center',?1,?2,'provisional')", crypto.randomUUID(), email);
      if (kind === 'former link') { const id = await person(address('was')); await ensureActivePersonContactLink(db, { personId: id, contactPointId: point.id, kind: 'email', source: 'test' });
        await run('UPDATE person_contact_links SET ended_at=?1 WHERE person_id=?2', '2026-01-01 00:00:00', id); }
      if (kind === 'linked record') await run("INSERT INTO identity_observations(campus_id,source,source_key,normalized_email,status,linked_person_id) VALUES(1,'signup',?1,?2,'linked',?3)",
        crypto.randomUUID(), email, await person(address('record')));
      const caseId = await review(email); const view = await getSignupReview(db, { caseId, campusId: null });
      expect(view).toMatchObject({ profiles: [], decisions: { new_account: [], decline: [] } }); expect(view!.decisions).not.toHaveProperty('sign_up_again');
      expect(await decide(caseId, 'sign_up_again')).toEqual({ status: 'refused', reason: 'not_offered' });
      const result = await decide(caseId, 'new_account'); expect(result).toMatchObject({ status: 'done', notice: 'ready' });
      expect(await signsIn(email)).toBe(result.status === 'done' ? result.personId : -1);
      expect((await getSignupReview(db, { caseId, campusId: null }))!.putBack).toBeNull();
    });

    it('asks to sign up again when nothing stands against it any more', async () => {
      const email = address('free'); const id = await person(email); const caseId = await review(email);
      await run('UPDATE people SET email=?1 WHERE id=?2', address('corrected'), id);
      expect((await getSignupReview(db, { caseId, campusId: null }))!.decisions).toEqual({ sign_up_again: [] });
      expect(await decide(caseId, 'sign_up_again')).toMatchObject({ status: 'done', notice: 'again', personId: null, campusOpen: true });
      expect(await signUp(email)).toMatchObject({ status: 'authenticated', created: true });
    });

    it('only closes a request when the address has an account by now', async () => {
      const email = address('has-account'); const id = await person(email); const caseId = await review(email);
      await run('UPDATE people SET email=?1 WHERE id=?2', address('corrected'), id); const account = await signUp(email);
      expect(await getSignupReview(db, { caseId, campusId: null })).toMatchObject({ decisions: { close: [] }, account: { missing: [] } });
      expect(await decide(caseId, 'add_campus')).toEqual({ status: 'refused', reason: 'not_offered' });
      expect(await decide(caseId, 'close')).toMatchObject({ status: 'done', notice: null }); expect(await caseOf(caseId)).toEqual({ state: 'dismissed', resolution: 'has_account' });
      expect(await signsIn(email)).toBe(account.status === 'authenticated' ? account.personId : -1);
    });
  });

  describe('event registrations after a decision', () => {
    const LONG_AGO = '2026-01-05 10:00:00'; const LATER = '2036-01-01 10:00:00';
    /** A registration that staff entered, or one linked to a profile. */
    const registration = async (email: string, personId: number | null, made: string) => {
      const event = next(); const id = next();
      await run("INSERT INTO reg_events(id,starts_at,price_cents,currency,active) VALUES(?1,'2036-06-01 00:00:00',0,'usd',1)", event);
      await run("INSERT INTO registrations(id,event_id,person_id,name,email,status,amount_cents,currency,submission_key,created_at) VALUES(?1,?2,?3,'Entered Name',?4,'confirmed',0,'usd',?5,?6)",
        id, event, personId, email, `suite-${id}`, made);
      return id;
    };
    const made = (id: number, at: string) => run('UPDATE registrations SET created_at=?1 WHERE id=?2', at, id);
    /** What the account reaches under My events: the list and each page. Both have to agree. */
    const sees = async (personId: number, email: string, ids: number[], campusId = 1) => {
      const scoped = scopeDatabase(db, campusId); const listed = (await listRegistrationsForPerson(scoped, 'en', personId, email)).map((item) => item.id);
      const opened: number[] = []; for (const id of ids) if (await findRegistrationForPerson(scoped, id, personId, email)) opened.push(id);
      expect([...listed].sort((a, b) => a - b)).toEqual([...opened].sort((a, b) => a - b));
      return opened;
    };
    const hint = async (id: number) => ((await knownAddresses(db, [id], false)).get(id) ?? []).map((known) => known.personId);

    it('shows the same person what is linked to the profile, and by address only what came later', async () => {
      const email = address('events-same'); const id = await person(email); const guest = await guestRegisters(email); await made(guest.id, LONG_AGO);
      const linked = await registration(email, id, LONG_AGO); const caseId = await review(email);
      expect(await decide(caseId, 'same_person')).toMatchObject({ status: 'done', personId: id });
      const later = await registration(email, null, LATER);
      expect(await sees(id, email, [guest.id, linked, later])).toEqual([linked, later]);
      expect(await hint(guest.id)).toEqual([id]);
    });

    it('shows a different person nothing of the time before, and the hint follows the address there and back', async () => {
      const email = address('events-other'); const id = await person(email); const guest = await guestRegisters(email); await made(guest.id, LONG_AGO);
      await run('UPDATE people SET active=1 WHERE id=?1', id); await run('UPDATE campus_memberships SET active=1 WHERE person_id=?1', id);
      const point = await upsertContactPoint(db, { kind: 'email', value: email });
      await ensureActivePersonContactLink(db, { personId: id, contactPointId: point.id, kind: 'email', source: 'test' });
      const linked = await registration(email, id, LONG_AGO); const linkedLater = await registration(email, id, LATER); const caseId = await review(email);
      expect(await hint(guest.id)).toEqual([id]);
      const done = await decide(caseId, 'new_account'); const account = done.status === 'done' ? done.personId! : 0;
      expect(account).toBeGreaterThan(0); expect(account).not.toBe(id);
      const all = [guest.id, linked, linkedLater];
      expect(await sees(account, email, all)).toEqual([]); expect(await hint(guest.id)).toEqual([account]);
      const former = (await db.prepare('SELECT email FROM people WHERE id=?1').bind(id).first<string>('email'))!;
      expect(await sees(id, former, all)).toEqual([linked, linkedLater]);
      expect(await putBack(caseId)).toMatchObject({ status: 'done' });
      expect(await hint(guest.id)).toEqual([id]);
      expect(await sees(id, email, all)).toEqual([linked, linkedLater]); expect(await sees(account, email, all)).toEqual([]);
    });

    it('shows an account, once it has the campus, the registrations there since it confirmed the address', async () => {
      const email = address('events-campus'); const other = await campus(); const account = await signUp(email, 'Max Muster', other); const id = account.status === 'authenticated' ? account.personId : 0;
      const before = await guestRegisters(email); await made(before.id, LONG_AGO); const after = await guestRegisters(email); await made(after.id, LATER);
      expect(await hint(after.id)).toEqual([]);
      expect(await decide(await review(email), 'add_campus')).toMatchObject({ status: 'done', personId: id });
      expect(await sees(id, email, [before.id, after.id])).toEqual([after.id]); expect(await sees(id, email, [before.id, after.id], other)).toEqual([]);
      expect(await hint(after.id)).toEqual([id]);
    });

    it('does not let a stored guest registration change what staff can decide', async () => {
      const email = address('events-first'); const id = await person(email); await guestRegisters(email); const caseId = await review(email);
      expect(await getSignupReview(db, { caseId, campusId: 1 })).toMatchObject({ requests: [{ caseId }], profiles: [{ id, blocks: [] }], decisions: { same_person: [], new_account: [], decline: [] } });
      // The profile gets another address: nothing uses this one any more, so a new sign-up finishes by itself.
      await run('UPDATE people SET email=?1 WHERE id=?2', address('corrected'), id);
      expect((await getSignupReview(db, { caseId, campusId: 1 }))!.decisions).toEqual({ sign_up_again: [] });
      expect(await decide(caseId, 'sign_up_again')).toMatchObject({ status: 'done', notice: 'again' }); expect(await signUp(email)).toMatchObject({ status: 'authenticated' });
    });
  });

  describe('who may decide, and when', () => {
    it.each(['same_person', 'new_account', 'decline'] as const)('stores nothing of a decision when another campus has just decided one of the requests: %s', async (decision) => {
      const email = address('two-scopes'); const other = await campus(); const id = await person(email); const first = await apply(email); const second = await review(email, 'Maria Muster', other);
      // The same second as time: make the one of the other campus the newest.
      await run("UPDATE identity_account_review_cases SET created_at='2026-01-01 00:00:00' WHERE id=?1", first.caseId);
      expect((await getSignupReview(db, { caseId: first.caseId, campusId: null }))!.caseId).toBe(second);
      expect(await decide(second, decision, { through: between(() => decide(first.caseId, 'decline', { campusId: 1 })) })).toEqual({ status: 'refused', reason: 'changed' });
      expect(await caseOf(first.caseId)).toEqual({ state: 'rejected', resolution: 'declined' }); expect(await caseOf(second)).toEqual({ state: 'open', resolution: null });
      expect(await value('SELECT count(*) n FROM team_applications WHERE team_id=?1', first.teamId)).toBe(0); expect(await owners(email)).toBe(0);
      expect(await decide(second, 'same_person')).toMatchObject({ status: 'done', personId: id });
      expect(await value('SELECT count(*) n FROM team_applications WHERE team_id=?1', first.teamId)).toBe(0);
    });

    it.each(['same_person', 'new_account', 'decline'] as const)('stores nothing of a decision when the request is decided while it is being read: %s', async (decision) => {
      const email = address('while-reading'); const id = await person(email); const caseId = await review(email); let reads = 0;
      const view = (await getSignupReview(db, { caseId, campusId: null }))!; const actorPersonId = await administrator();
      // The first reading finds the request open; the second one looks for all open requests of the address.
      const reading: AppDb = { get supportsRowLocks() { return db.supportsRowLocks; }, batch: (statements) => db.batch(statements),
        prepare: (sql) => {
          if (!/ch\.contact_point_id=\?\d+ AND c\.state='open'/u.test(sql) || reads++ > 0) return db.prepare(sql);
          return { bind: (...values: unknown[]) => ({ all: async () => { await decide(caseId, 'decline'); return db.prepare(sql).bind(...values).all(); } }) } as unknown as ReturnType<AppDb['prepare']>;
        } };
      expect(await decideSignupReview(reading, { caseId, campusId: null, decision, profileIds: [id], profileState: view.profiles[0].state, actorPersonId, assurance: recent, nowEpochSeconds: NOW }))
        .toEqual({ status: 'refused', reason: 'already_decided' });
      expect(reads).toBeGreaterThan(0); expect(await owners(email)).toBe(0); expect(await caseOf(caseId)).toEqual({ state: 'rejected', resolution: 'declined' });
      expect(await value('SELECT count(*) n FROM identity_audit_events WHERE actor_person_id=?1', actorPersonId)).toBe(0);
    });

    it('needs a super administrator with a recent email confirmation, also in the write itself', async () => {
      const email = address('actor'); await person(email); const caseId = await review(email); const actor = await administrator();
      const input = { caseId, campusId: null, decision: 'decline' as const, profileIds: [], actorPersonId: actor, nowEpochSeconds: NOW };
      expect(await decideSignupReview(db, { ...input, assurance: null })).toEqual({ status: 'step_up_required' });
      expect(await decideSignupReview(db, { ...input, assurance: { ...recent, authTime: NOW - 5_000, stepUpTime: NOW - 700 } })).toEqual({ status: 'step_up_required' });
      expect(await decideSignupReview(db, { ...input, assurance: recent, actorPersonId: await person(address('member'), { active: 1, identity_state: 'active', provisional_source: null, auth_disabled_at: null }) })).toEqual({ status: 'step_up_required' });
      expect(await decide(caseId, 'decline', { actor, through: between(() => run('UPDATE people SET super_admin=0 WHERE id=?1', actor)) })).toEqual({ status: 'refused', reason: 'changed' });
      expect(await caseOf(caseId)).toMatchObject({ state: 'open' });
    });

    it('refuses a decision about other profiles than the page showed', async () => {
      const email = address('stale-page'); await person(email); const caseId = await review(email);
      expect(await decideSignupReview(db, { caseId, campusId: null, decision: 'new_account', profileIds: [1], actorPersonId: await administrator(), assurance: recent, nowEpochSeconds: NOW }))
        .toEqual({ status: 'refused', reason: 'changed' });
    });

    it('declines without a change to the profile, and a later sign-up is a new request', async () => {
      const email = address('declined'); const id = await person(email); const caseId = await review(email); const before = await row('SELECT * FROM people WHERE id=?1', id);
      expect(await decide(caseId, 'decline')).toMatchObject({ status: 'done', notice: 'declined' });
      expect(await row('SELECT * FROM people WHERE id=?1', id)).toEqual(before); expect(await owners(email)).toBe(0);
      expect(await decide(caseId, 'same_person').catch(() => null)).toEqual({ status: 'refused', reason: 'already_decided' });
      expect(await review(email)).not.toBe(caseId);
    });

    /** Holds back the write of each decision until all have passed their checks. */
    function together(requests: number) {
      let arrived = 0; let release = () => {}; const gate = new Promise<void>((resolve) => { release = resolve; });
      return () => between(() => { if (++arrived === requests) release(); return gate; });
    }
    it.each([['same_person', 'same_person'], ['same_person', 'decline'], ['decline', 'same_person'], ['new_account', 'same_person'], ['new_account', 'new_account'], ['decline', 'new_account'], ['decline', 'decline']] as const)(
      'stores only one of two decisions at the same moment: %s and %s', async (one, two) => {
        const email = address('same-moment'); const id = await person(email); const caseId = await review(email); await getSignupReview(db, { caseId, campusId: null });
        const [a, b] = [await administrator(), await administrator()]; await getSignupReview(db, { caseId, campusId: null }); const gated = together(2);
        const results = await Promise.all([decide(caseId, one, { through: gated(), actor: a }), decide(caseId, two, { through: gated(), actor: b })]);
        expect(results.map((result) => result.status).sort()).toEqual(['done', 'refused']);
        expect(results.find((result) => result.status === 'refused')).toEqual({ status: 'refused', reason: 'already_decided' });
        const winner = results[0].status === 'done' ? one : two;
        expect(await caseOf(caseId)).toMatchObject({ resolution: winner === 'decline' ? 'declined' : winner }); expect(await owners(email)).toBe(winner === 'decline' ? 0 : 1);
        expect(await value("SELECT count(*) n FROM identity_audit_events WHERE metadata_json LIKE ?1 AND event_type IN ('signup_review_same_person','signup_review_new_account','signup_review_declined')", `{"caseId":${caseId}%`)).toBe(1);
        const kept = await row('SELECT email FROM people WHERE id=?1', id) as { email: string };
        expect(kept.email === email).toBe(winner !== 'new_account');
      });

    it('puts an address back only once when two administrators do it at the same moment', async () => {
      const email = address('back-twice'); const id = await person(email); const caseId = await review(email); await decide(caseId, 'new_account');
      await getSignupReview(db, { caseId: await review(address('back-twice-other')).catch(() => caseId), campusId: null }); const gated = together(2);
      const results = await Promise.all([putBack(caseId, gated()), putBack(caseId, gated())]);
      expect(results.map((result) => result.status).sort()).toEqual(['done', 'refused']); expect(await audits('signup_review_address_returned', id)).toBe(1);
    });
  });
}
