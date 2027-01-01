// Sign-up when the church already knows something about the address or the name.
// Runs unchanged on D1 (test/signupExistingProfile.test.ts) and PostgreSQL (test/pg/signupExistingProfile.test.ts).
// All people are made up.
import { describe, expect, it } from 'vitest';
import { savePerson, softDeletePerson } from '../../src/lib/adminDb';
import type { AppDb } from '../../src/lib/appDb';
import {
  beginContactChange, beginSignin, beginSignup, claimSignupSessionDelivery, completeContactChange, completeVerifiedSignup, recentStepUpContext,
} from '../../src/lib/identityAccount';
import { refreshIdentityPersonCanonicalKeys } from '../../src/lib/identityCanonical';
import { identityTrustedRequestContext } from '../../src/lib/identityAuth';
import { beginTeamApplicationIntent, completeTeamApplicationIntent, createNewcomerObservationIntent } from '../../src/lib/identityBusinessIntent';
import { beginSourceClaim, completeSourceClaim } from '../../src/lib/identityClaim';
import { ensureActivePersonContactLink, upsertContactPoint } from '../../src/lib/identityDb';
import { registerIdentitySource } from '../../src/lib/identityGateway';
import type { IdentitySource } from '../../src/lib/identitySourceRegistry';
import { commitPeopleImport, PeopleImportConflictError } from '../../src/lib/peopleImportDb';
import { parsePeopleImport, PEOPLE_IMPORT_HEADERS } from '../../src/lib/peopleImport';
import { findRegistrationForPerson } from '../../src/lib/regManage';

const vars = {
  IDENTITY_VERIFICATION_SECRET: 'signup-suite-verification-secret-at-least-thirty-two-characters',
  IDENTITY_SOURCE_KEY_SECRET: 'signup-suite-stable-source-secret-at-least-thirty-two-characters',
  IDENTITY_SOURCE_KEY_ID: 'v1',
};
const now = '2036-01-01 00:00:00';
const later = '2036-01-01 00:01:00';
const digest = 'a'.repeat(64);
const POLICY = {
  giving: 'signed_in_or_claim', registration: 'signed_in_or_claim', team: 'signed_in_or_claim',
  group: 'observation_only', newcomer: 'observation_only', import: 'observation_only', planning_center: 'external_review',
} as const;

export function signupExistingProfileSuite(openDb: () => AppDb, backend: 'd1' | 'supabase'): void {
  const db: AppDb = {
    prepare: (sql) => openDb().prepare(sql),
    batch: (statements) => openDb().batch(statements),
  };
  let sequence = 820_000;
  const next = () => ++sequence;
  const address = (label: string) => `${label}-${next()}@example.test`;
  const context = () => identityTrustedRequestContext(
    new Headers({ 'CF-Connecting-IP': `198.51.${100 + Math.floor(next() / 240) % 100}.${sequence % 240 + 1}` }), `signup-suite-${sequence}`);
  const visitorCard = (email: string) => createNewcomerObservationIntent(db, vars, { campusId: 1, intentId: crypto.randomUUID(), backend,
    intake: { name: 'Maria Muster', email, phone: null, locale: 'en', visitDate: '2026-12-27', serviceTypeId: null, contactConsent: true, answers: [] } });
  const count = async (sql: string, ...values: unknown[]) => db.prepare(sql).bind(...values).first<number>('n');

  async function begin(email: string, displayName = 'Maria Muster', campusId = 1) {
    const begun = await beginSignup(db, vars, { campusId, email, displayName, requestContext: context(), now });
    return { campusId, operationId: begun.public.operationId, publicId: begun.delivery.publicId, code: begun.delivery.code, now: later };
  }
  /** As if the last request was a while ago. */
  const nextWindow = () => db.prepare('DELETE FROM identity_rate_limits').run();
  const signUp = async (email: string, displayName?: string) => completeVerifiedSignup(db, vars, await begin(email, displayName));
  const casesFor = (email: string) => count(`SELECT count(*) n FROM identity_account_review_cases r
    JOIN identity_account_operations o ON o.operation_id=r.operation_id JOIN identity_challenges c ON c.id=o.challenge_id
    JOIN contact_points p ON p.id=c.contact_point_id WHERE p.normalized_value=?1`, email);
  const accountsFor = (email: string) => count(`SELECT count(*) n FROM verified_contact_owners o
    JOIN contact_points c ON c.id=o.contact_point_id WHERE c.normalized_value=?1`, email);
  async function profile(email: string, displayName = 'Maria Muster', deleted = false) {
    const id = next();
    await db.prepare('INSERT INTO people(id,display_name,email,active,deleted_at) VALUES(?1,?2,?3,0,?4)')
      .bind(id, displayName, email, deleted ? now : null).run();
    return id;
  }
  async function campus() {
    const id = next();
    await db.prepare('INSERT INTO campuses(id,slug,name) VALUES(?1,?2,?3)').bind(id, `suite-${id}`, `Suite ${id}`).run();
    return id;
  }
  const source = (kind: IdentitySource, email: string) => registerIdentitySource(db, vars, {
    campusId: 1, source: kind, sourceRecordKey: crypto.randomUUID(), email, name: 'Maria Muster',
    attachmentPolicy: POLICY[kind], sourceDigest: digest,
  });
  const linkedTo = (sourceRecordId: number) => db.prepare('SELECT state,linked_person_id FROM identity_source_records WHERE id=?1')
    .bind(sourceRecordId).first();
  const unlinked = { state: 'unlinked', linked_person_id: null };

  /** An open account review from an earlier release. */
  async function leaveOpenReview(email: string, reason: string) {
    const op = await begin(email);
    const row = await db.prepare(`SELECT o.challenge_id,o.observation_id,c.contact_point_id FROM identity_account_operations o
      JOIN identity_challenges c ON c.id=o.challenge_id WHERE o.operation_id=?1`).bind(op.operationId)
      .first<{ challenge_id: number; observation_id: number; contact_point_id: number }>();
    const caseId = next();
    await db.prepare('UPDATE identity_challenges SET consumed_at=?1 WHERE id=?2').bind(later, row!.challenge_id).run();
    await db.batch([
      db.prepare("INSERT INTO identity_account_proof_uses(challenge_id,operation_id,contact_point_id,person_id,proof_category) VALUES(?1,?2,?3,NULL,'signup_review')")
        .bind(row!.challenge_id, op.operationId, row!.contact_point_id),
      db.prepare("INSERT INTO identity_account_review_cases(id,campus_id,operation_id,reason_code,risk) VALUES(?1,1,?2,?3,'high')").bind(caseId, op.operationId, reason),
      db.prepare("UPDATE identity_observations SET status='review' WHERE id=?1").bind(row!.observation_id),
      db.prepare("UPDATE identity_account_operations SET state='review',result_case_id=?1 WHERE operation_id=?2").bind(caseId, op.operationId),
      db.prepare('UPDATE identity_challenges SET ownership_consumed_at=?1 WHERE id=?2').bind(later, row!.challenge_id),
    ]);
    return caseId;
  }

  const importFile = (people: Partial<Record<(typeof PEOPLE_IMPORT_HEADERS)[number], string>>[]) => parsePeopleImport(new TextEncoder().encode(
    [PEOPLE_IMPORT_HEADERS.join(','), ...people.map((row) => PEOPLE_IMPORT_HEADERS.map((header) => row[header] ?? '').join(','))].join('\n')), { today: '2026-12-31' });

  describe('who gets an account without a review', () => {
    it('gives two people with the same name one account each', async () => {
      await profile(address('same-name-profile'), 'Alice\u0301 张');
      const [first, second] = [address('same-name'), address('same-name')];
      const one = await signUp(first, 'Alicé 张'); const two = await signUp(second, 'Alicé 张');
      expect(one).toMatchObject({ status: 'authenticated', created: true });
      expect(two).toMatchObject({ status: 'authenticated', created: true });
      expect(one.status === 'authenticated' && two.status === 'authenticated' && one.personId !== two.personId).toBe(true);
      expect(await casesFor(first)).toBe(0); expect(await casesFor(second)).toBe(0);
    });

    it.each(['giving', 'registration', 'team', 'group', 'newcomer', 'import'] as const)(
      'creates the account after an earlier %s record and leaves that record unlinked', async (kind) => {
        const email = address(`earlier-${kind}`); const record = await source(kind, email);
        expect(await signUp(email)).toMatchObject({ status: 'authenticated', created: true });
        expect(await linkedTo(record.sourceRecordId)).toEqual(unlinked);
        expect(await db.prepare('SELECT status,linked_person_id FROM identity_observations WHERE id=?1').bind(record.observationId).first())
          .toEqual({ status: 'provisional', linked_person_id: null });
      });

    it('creates one account when several codes were requested, in this campus and in another', async () => {
      const email = address('unused-code'); const other = await campus();
      const old = await begin(email, 'Maria Muster'); await begin(email, 'Maria Muster', other);
      await nextWindow();
      expect(await signUp(email)).toMatchObject({ status: 'authenticated', created: true });
      expect(await completeVerifiedSignup(db, vars, old)).toEqual({ status: 'invalid' });
      expect(await accountsFor(email)).toBe(1);
    });

    it.each(['name_collision', 'external_collision', 'multiple_signals', 'canonical_registry_stale'])(
      'lets a person with an open %s review sign up again and does not touch the old case', async (reason) => {
        const email = address('open-review'); const caseId = await leaveOpenReview(email, reason);
        const again = await begin(email); const result = await completeVerifiedSignup(db, vars, again);
        expect(result).toMatchObject({ status: 'authenticated', created: true });
        expect(await claimSignupSessionDelivery(db, vars, again)).toEqual({ sessionEpoch: 0 });
        expect(await db.prepare('SELECT state,reason_code FROM identity_account_review_cases WHERE id=?1').bind(caseId).first())
          .toEqual({ state: 'open', reason_code: reason });
        const signin = await beginSignin(db, vars, { campusId: 1, email, requestContext: context(), now: later });
        expect(signin.delivery).toMatchObject({ to: email });
      });

    it('keeps the limit of two codes for one address', async () => {
      const email = address('limit');
      for (let request = 0; request < 2; request++) await begin(email);
      await expect(begin(email)).rejects.toThrow('identity_rate_limited');
    });
  });

  describe('what still goes to review', () => {
    it.each(['profile', 'deleted profile', 'linked address', 'ended link', 'household address', 'planning_center record', 'record of a person'])(
      '%s', async (kind) => {
        const email = address('still-review'); const point = await upsertContactPoint(db, { kind: 'email', value: email });
        if (kind === 'profile' || kind === 'deleted profile') await profile(email, 'Other Name', kind === 'deleted profile');
        if (kind === 'linked address' || kind === 'ended link') {
          const personId = await profile(address('linked'), 'Other Name');
          await ensureActivePersonContactLink(db, { personId, contactPointId: point.id, kind: 'email', source: 'test' });
          if (kind === 'ended link') await db.prepare('UPDATE person_contact_links SET ended_at=?1 WHERE person_id=?2').bind(now, personId).run();
        }
        if (kind === 'household address') {
          const householdId = next();
          await db.prepare("INSERT INTO households(id,name) VALUES(?1,'Suite Family')").bind(householdId).run();
          await db.prepare("INSERT INTO household_contact_links(campus_id,household_id,contact_point_id,source) VALUES(1,?1,?2,'test')").bind(householdId, point.id).run();
        }
        if (kind === 'planning_center record') await source('planning_center', email);
        if (kind === 'record of a person') await db.prepare(`INSERT INTO identity_observations(campus_id,source,source_key,normalized_email,status,linked_person_id)
          VALUES(1,'signup',?1,?2,'linked',?3)`).bind(crypto.randomUUID(), email, await profile(address('record-owner'), 'Other Name')).run();
        expect(await signUp(email)).toMatchObject({ status: 'review' });
        expect(await accountsFor(email)).toBe(0); expect(await casesFor(email)).toBe(1);
      });

    it.each(['linked address', 'household address', 'profile', 'planning_center record', 'record of a person'])(
      'refuses in the database when a %s appears after the check', async (kind) => {
        const email = address('late'); const op = await begin(email); const rejections: string[] = []; let injected = false;
        const late: AppDb = {
          prepare: (sql) => db.prepare(sql),
          batch: async (statements) => {
            // The first batch of this test is the account batch: the index is up to date.
            if (!injected) {
              injected = true;
              const point = await upsertContactPoint(db, { kind: 'email', value: email });
              // In another letter case only the index finds the profile, not the unique address of people.
              if (kind === 'profile') { await profile(email.toUpperCase(), 'Other Name'); await refreshIdentityPersonCanonicalKeys(db); }
              else if (kind === 'planning_center record') await source('planning_center', email);
              else if (kind === 'record of a person') await db.prepare(`INSERT INTO identity_observations(campus_id,source,source_key,normalized_email,status,linked_person_id)
                VALUES(1,'signup',?1,?2,'linked',?3)`).bind(crypto.randomUUID(), email, settled).run();
              else if (kind === 'linked address') await ensureActivePersonContactLink(db, { personId: settled, contactPointId: point.id, kind: 'email', source: 'test' });
              else await db.prepare("INSERT INTO household_contact_links(campus_id,household_id,contact_point_id,source) VALUES(1,?1,?2,'test')").bind(household, point.id).run();
            }
            try { return await db.batch(statements); } catch (error) { rejections.push(String((error as Error).message)); throw error; }
          },
        };
        const settled = await profile(address('settled'), 'Other Name'); const household = next();
        await db.prepare("INSERT INTO households(id,name) VALUES(?1,'Late Family')").bind(household).run();
        expect(await signUp(address('settle-index'))).toMatchObject({ status: 'authenticated' });
        expect(await completeVerifiedSignup(late, vars, op)).toMatchObject({ status: 'review' });
        expect(rejections[0]).toContain('identity_signup_review_required');
        expect(await accountsFor(email)).toBe(0);
      });

    it('shows a registration without a person only from the time when the account got its address', async () => {
      const first = address('owner'); const second = address('owner-new');
      const event = await db.prepare("INSERT INTO reg_events(starts_at) VALUES('2036-06-01 10:00:00') RETURNING id").first<number>('id');
      const hour = (offset: number) => new Date(Date.now() + offset * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
      const registration = async (email: string, createdAt: string) => Number(await db.prepare(`INSERT INTO registrations(event_id,name,email,status,submission_key,created_at)
        VALUES(?1,'Maria Muster',?2,'confirmed',?3,?4) RETURNING id`).bind(event, email, crypto.randomUUID(), createdAt).first<number>('id'));
      const account = await signUp(first);
      const personId = account.status === 'authenticated' ? account.personId : 0;
      const sees = async (id: number, email: string) => (await findRegistrationForPerson(db, id, personId, email)) !== null;
      const before = await registration(first, hour(-1)); const after = await registration(first, hour(1));
      const secondBefore = await registration(second, hour(-1)); const secondAfter = await registration(second, hour(1));
      expect([await sees(before, first), await sees(after, first)]).toEqual([false, true]);
      const at = 2_082_758_400;
      const begun = await beginContactChange(db, vars, { campusId: 1, personId, newEmail: second, requestContext: context(), now,
        recentStepUp: recentStepUpContext(personId, { schemaVersion: 2, sessionId: crypto.randomUUID(), authMethod: 'email_otp', authTime: at, stepUpTime: at }, at) });
      expect(await completeContactChange(db, vars, { campusId: 1, personId, operationId: begun.public.operationId,
        publicId: begun.delivery.publicId, code: begun.delivery.code, now: later })).toMatchObject({ status: 'changed' });
      expect([await sees(after, second), await sees(secondBefore, second), await sees(secondAfter, second)]).toEqual([false, false, true]);
    });

    it('keeps the rule of a contact change for a record without a person', async () => {
      const email = address('mover'); const account = await signUp(email); const target = address('new-address');
      await begin(target);
      const personId = account.status === 'authenticated' ? account.personId : 0; const at = 2_082_758_400;
      const begun = await beginContactChange(db, vars, { campusId: 1, personId, newEmail: target, requestContext: context(), now,
        recentStepUp: recentStepUpContext(personId, { schemaVersion: 2, sessionId: crypto.randomUUID(), authMethod: 'email_otp', authTime: at, stepUpTime: at }, at) });
      expect(await completeContactChange(db, vars, { campusId: 1, personId, operationId: begun.public.operationId,
        publicId: begun.delivery.publicId, code: begun.delivery.code, now: later })).toMatchObject({ status: 'review' });
    });
  });

  describe('one account for one address', () => {
    /** Holds back the first account batch of each request until all have passed their checks. */
    function together(requests: number) {
      let arrived = 0; let release = () => {}; const gate = new Promise<void>((resolve) => { release = resolve; });
      return (): AppDb => {
        let first = true;
        return {
          prepare: (sql) => db.prepare(sql),
          batch: async (statements) => {
            if (first) { first = false; if (++arrived === requests) release(); await gate; }
            return db.batch(statements);
          },
        };
      };
    }

    it('when two sign-ups in one campus finish at the same moment', async () => {
      const email = address('same-moment'); await signUp(address('settle-index'));
      const first = await begin(email);
      // The first code is entered but its account is not stored yet. A second code is then sent.
      const broken: AppDb = { prepare: (sql) => db.prepare(sql), batch: async () => { throw new Error('made-up interruption'); } };
      expect(await completeVerifiedSignup(broken, vars, first)).toEqual({ status: 'invalid' });
      const second = await begin(email); const gated = together(2);
      const results = await Promise.all([first, second].map((op) => completeVerifiedSignup(gated(), vars, op)));
      expect(results.map((result) => result.status).sort()).toEqual(['authenticated', 'invalid']);
      expect(await accountsFor(email)).toBe(1); expect(await casesFor(email)).toBe(0);
      expect(await count('SELECT count(*) n FROM people WHERE email=?1', email)).toBe(1);
      // A new code then leads to the same account.
      await nextWindow();
      const winner = results.find((result) => result.status === 'authenticated');
      expect(await signUp(email)).toMatchObject({ status: 'authenticated', created: false, personId: winner?.status === 'authenticated' ? winner.personId : 0 });
    });

    it('when the same code is sent twice and the second request reads the operation before the first one ends', async () => {
      const op = await begin(address('double-submit')); let first: ReturnType<typeof completeVerifiedSignup> | undefined;
      const second: AppDb = { batch: (statements) => db.batch(statements), prepare: (sql) => {
        const inner = db.prepare(sql);
        if (!sql.includes('UPDATE identity_challenges SET consumed_at') || first) return inner;
        return { bind: (...values: unknown[]) => { const bound = inner.bind(...values); return { ...bound, run: async () => {
          first = completeVerifiedSignup(db, vars, op); await first; return bound.run();
        } }; } } as unknown as typeof inner;
      } };
      const result = await completeVerifiedSignup(second, vars, op);
      expect(result).toMatchObject({ status: 'authenticated', created: true }); expect(await first).toEqual(result);
    });

    it('when two sign-ups in different campuses finish at the same moment', async () => {
      const email = address('two-campuses'); const other = await campus(); await signUp(address('settle-index'));
      const operations = [await begin(email), await begin(email, 'Maria Muster', other)]; const gated = together(2);
      const results = await Promise.all(operations.map((op) => completeVerifiedSignup(gated(), vars, op)));
      expect(results.map((result) => result.status).sort()).toEqual(['authenticated', 'review']);
      expect(await accountsFor(email)).toBe(1);
      expect(await count('SELECT count(*) n FROM people WHERE email=?1', email)).toBe(1);
    });
  });

  describe('a later claim or continuation for the address', () => {
    async function claim(record: { sourceRecordKey: string }, kind: 'giving' | 'registration') {
      const begun = await beginSourceClaim(db, vars, { campusId: 1, source: kind, sourceRecordKey: record.sourceRecordKey, expectedVersion: 1,
        sourceDigest: digest, mode: 'otp', requestContext: context(), now });
      return { campusId: 1, operationId: begun.public.operationId, publicId: begun.delivery.publicId, now: later,
        code: begun.delivery.kind === 'otp' ? begun.delivery.code : '' };
    }

    it.each(['giving', 'registration'] as const)('does not attach an earlier %s record with the new account as the only proof', async (kind) => {
      const email = address('claim-before'); const record = await source(kind, email);
      const { code, ...pending } = await claim(record, kind); const signup = await begin(email);
      expect(await completeVerifiedSignup(db, vars, signup)).toMatchObject({ status: 'authenticated', created: true });
      expect(await completeSourceClaim(db, vars, { ...pending, proof: { kind: 'otp', code }, signupOperationId: signup.operationId }))
        .toMatchObject({ status: 'review' });
      expect(await linkedTo(record.sourceRecordId)).toEqual({ state: 'review', linked_person_id: null });
    });

    it.each(['giving', 'registration'] as const)('attaches an earlier %s record to the owner only with a claim code of its own', async (kind) => {
      const email = address('claim-after'); const record = await source(kind, email); const account = await signUp(email);
      const { code, ...pending } = await claim(record, kind);
      const wrong = code === '000000' ? '111111' : '000000';
      expect(await completeSourceClaim(db, vars, { ...pending, proof: { kind: 'otp', code: wrong } })).toEqual({ status: 'invalid' });
      expect(await linkedTo(record.sourceRecordId)).toEqual(unlinked);
      expect(await completeSourceClaim(db, vars, { ...pending, proof: { kind: 'otp', code } }))
        .toEqual({ status: 'attached', personId: account.status === 'authenticated' ? account.personId : 0 });
    });

    it('does not finish an earlier form with its old code once the address has an account', async () => {
      const email = address('old-form'); const teamId = next(); const intentId = crypto.randomUUID();
      await db.prepare('INSERT INTO teams(id,campus_id,sort) VALUES(?1,1,0)').bind(teamId).run();
      const begun = await beginTeamApplicationIntent(db, vars, { campusId: 1, intentId, teamId, positionId: null, message: 'Made up',
        name: 'Maria Muster', email, phone: null, requestContext: context(), now });
      const delivery = begun.status === 'verification_required' ? begun.delivery : { publicId: '', code: '' };
      expect(await signUp(email)).toMatchObject({ status: 'authenticated' });
      expect(await completeTeamApplicationIntent(db, vars, { campusId: 1, intentId, publicId: delivery.publicId, code: delivery.code, now: later }))
        .toEqual({ status: 'invalid' });
      expect(await count('SELECT count(*) n FROM team_applications WHERE team_id=?1', teamId)).toBe(0);
      expect(await db.prepare(`SELECT s.state,s.linked_person_id FROM identity_business_intents i JOIN identity_source_records s ON s.id=i.source_record_id
        WHERE i.intent_id=?1`).bind(intentId).first()).toEqual(unlinked);
    });
  });

  describe('the name and email index', () => {
    const outdated = () => count('SELECT count(*) n FROM identity_person_canonical_keys WHERE is_current=0 OR normalization_version<>1');

    it('asks for the same code again while the index is not finished, without a review case', async () => {
      const tag = next();
      await db.prepare(`INSERT INTO people(display_name,email)
        WITH RECURSIVE rows_to_add(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM rows_to_add WHERE i<1100)
        SELECT 'Bulk ' || i, 'bulk-' || CAST(?1 AS TEXT) || '-' || i || '@example.test' FROM rows_to_add`).bind(String(tag)).run();
      const email = address('index'); const teamId = next(); const intentId = crypto.randomUUID();
      await db.prepare('INSERT INTO teams(id,campus_id,sort) VALUES(?1,1,0)').bind(teamId).run();
      const begun = await beginTeamApplicationIntent(db, vars, { campusId: 1, intentId, teamId, positionId: null, message: 'Made up',
        name: 'Maria Muster', email, phone: null, requestContext: context(), now });
      const delivery = begun.status === 'verification_required' ? begun.delivery : { publicId: '', code: '' };
      const input = { campusId: 1, intentId, publicId: delivery.publicId, code: delivery.code, now: later };
      expect(await completeTeamApplicationIntent(db, vars, input)).toEqual({ status: 'retry' });
      expect(await casesFor(email)).toBe(0); expect(await accountsFor(email)).toBe(0);
      expect(await db.prepare('SELECT state FROM identity_business_intents WHERE intent_id=?1').bind(intentId).first('state')).toBe('pending_verification');
      expect(await completeTeamApplicationIntent(db, vars, input)).toMatchObject({ status: 'consumed', createdIdentity: true });
    });

    it('is finished although one person has a name that is too long for it', async () => {
      const id = await profile(address('long-name'), '张'.repeat(200));
      expect(await signUp(address('after-long-name'))).toMatchObject({ status: 'authenticated', created: true });
      expect(await db.prepare('SELECT is_current,normalized_name_key FROM identity_person_canonical_keys WHERE person_id=?1').bind(id).first())
        .toEqual({ is_current: 1, normalized_name_key: null });
    });

    it('is brought up to date by the next sign-up after a large change', async () => {
      const tag = String(next());
      await db.prepare(`INSERT INTO people(display_name,email)
        WITH RECURSIVE rows_to_add(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM rows_to_add WHERE i<300)
        SELECT 'Later ' || i, 'later-' || CAST(?1 AS TEXT) || '-' || i || '@example.test' FROM rows_to_add`).bind(tag).run();
      expect(await outdated()).toBeGreaterThanOrEqual(300);
      const email = address('after-update');
      expect(await signUp(email)).toMatchObject({ status: 'authenticated', created: true });
      expect(await outdated()).toBe(0); expect(await casesFor(email)).toBe(0);
    });

    it('sends an address that it cannot hold to review', async () => {
      // 190 letters of three bytes each: a valid address of fewer than 254 characters and more than 512 bytes.
      const email = `${'張'.repeat(190)}${next()}@example.test`; await profile(email.replace('@example', '@EXAMPLE'));
      expect(await signUp(email)).toMatchObject({ status: 'review' });
      expect(await accountsFor(email)).toBe(0);
    });

    it('is finished by the import itself, and an imported person still goes to review with the imported address', async () => {
      await signUp(address('settle-index')); expect(await outdated()).toBe(0);
      const emails = [address('import-Ä'), address('import'), address('import')];
      const family = { record_type: 'person', household_key: 'family', household_role: 'adult', active: 'true' };
      const parsed = importFile([
        { ...family, display_name: 'Änne Muster', email: emails[0], household_name: `Muster ${next()}`, household_primary: 'true' },
        { ...family, display_name: 'Bodo Muster', email: emails[1], household_primary: 'false' },
        { record_type: 'person', display_name: 'Cora Solo', email: emails[2], active: 'true' },
      ]);
      expect(parsed.errors).toEqual([]);
      expect(await commitPeopleImport(db, backend, parsed)).toMatchObject({ people: 3, households: 1 });
      expect(await outdated()).toBe(0);
      expect(await db.prepare(`SELECT k.legacy_email_key email,k.normalized_name_key name FROM identity_person_canonical_keys k
        JOIN people p ON p.id=k.person_id WHERE p.email=?1`).bind(emails[0].toLowerCase()).first())
        .toEqual({ email: emails[0].toLowerCase(), name: 'änne muster' });
      expect(await signUp(emails[2], 'Cora Solo')).toMatchObject({ status: 'review' });
      // What the guide offers until then: another address gives a separate account.
      const account = await signUp(address('cora-other'), 'Cora Solo');
      expect(account).toMatchObject({ status: 'authenticated', created: true });
      expect(await count('SELECT count(*) n FROM people WHERE display_name=?1', 'Cora Solo')).toBe(2);
    });
  });

  describe('staff who add a person', () => {
    const person = (email: string) => ({ id: null, firstName: '', lastName: '', displayName: 'Added Person', email, phone: null,
      role: 'member' as const, active: true, lang: null, birthday: null, address: null });
    const csv = (email: string) => importFile([{ record_type: 'person', display_name: 'Added Person', email }]);

    it('can add a person who did not finish a sign-up, and the profile then holds the address', async () => {
      const [form, file] = [address('staff-form'), address('staff-file')];
      const pending = await begin(form); await begin(file);
      expect(await savePerson(db, person(form), 'staff')).toMatchObject({ ok: true });
      expect(await commitPeopleImport(db, backend, csv(file))).toMatchObject({ people: 1 });
      for (const email of [form, file]) expect(await count(`SELECT count(*) n FROM person_contact_links l JOIN contact_points c ON c.id=l.contact_point_id
        WHERE c.normalized_value=?1`, email)).toBe(1);
      expect(await completeVerifiedSignup(db, vars, pending)).toMatchObject({ status: 'review' });
    });

    it('cannot use an address from a visitor card, and neither can a sign-up', async () => {
      const email = address('visitor-card'); expect(await visitorCard(email)).toMatchObject({ status: 'consumed' });
      expect(await savePerson(db, person(email), 'staff')).toMatchObject({ ok: false, code: 'identity_review_required' });
      expect(await signUp(email)).toMatchObject({ status: 'review' });
    });

    it('still cannot use an address that belongs to a person or a household', async () => {
      const owned = address('staff-owned'); await signUp(owned);
      const deleted = address('staff-deleted'); const added = await savePerson(db, person(deleted), 'staff');
      if (added.ok) await softDeletePerson(db, added.id);
      const shared = address('staff-household'); const point = await upsertContactPoint(db, { kind: 'email', value: shared }); const household = next();
      await db.prepare("INSERT INTO households(id,name) VALUES(?1,'Staff Family')").bind(household).run();
      await db.prepare("INSERT INTO household_contact_links(campus_id,household_id,contact_point_id,source) VALUES(1,?1,?2,'test')").bind(household, point.id).run();
      for (const email of [owned, deleted, shared]) {
        expect(await savePerson(db, person(email), 'staff')).toMatchObject({ ok: false, code: 'identity_review_required' });
        await expect(commitPeopleImport(db, backend, csv(email))).rejects.toBeInstanceOf(PeopleImportConflictError);
      }
    });

    it('stops as a whole when somebody starts to use the address after the check', async () => {
      const email = address('staff-late'); const point = await upsertContactPoint(db, { kind: 'email', value: email });
      const household = next(); await db.prepare("INSERT INTO households(id,name) VALUES(?1,'Late Staff Family')").bind(household).run();
      const late: AppDb = { prepare: (sql) => db.prepare(sql), batch: async (statements) => {
        await db.prepare("INSERT INTO household_contact_links(campus_id,household_id,contact_point_id,source) VALUES(1,?1,?2,'test')").bind(household, point.id).run();
        return db.batch(statements);
      } };
      expect(await savePerson(late, person(email), 'staff')).toMatchObject({ ok: false, code: 'identity_review_required' });
      expect(await count('SELECT count(*) n FROM people WHERE email=?1', email)).toBe(0);
    });
  });
}
