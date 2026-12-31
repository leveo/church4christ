import { afterAll, describe, expect, it, vi } from 'vitest';

// The account module also owns recovery, whose delivery module imports the Workers `cloudflare:email` runtime.
vi.mock('../../src/lib/identityRecoveryOutbox', () => ({ prepareIdentityRecoveryNotification: async () => null }));

import { beginSignup, completeVerifiedSignup } from '../../src/lib/identityAccount';
import { identityTrustedRequestContext } from '../../src/lib/identityAuth';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { decideSignupReview, putBackSignupAddress } from '../../src/lib/signupReview';
import { signupReviewSuite } from '../support/signupReviewSuite';
import { hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('decisions about sign-ups (PostgreSQL)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  const db = hasPg ? new PgAdapter(sql) : (null as never);
  afterAll(async () => { await sql?.end(); });
  signupReviewSuite(() => db, 'supabase');

  it('waits for an entry that is still being saved before it closes the new account', async () => {
    const vars = { IDENTITY_VERIFICATION_SECRET: 'review-lock-verification-secret-at-least-thirty-two-characters' }; const email = 'unfinished-entry@example.test';
    await sql`INSERT INTO people(id,display_name,email,role,super_admin,active) VALUES(859001,'Suite Admin','lock-admin@example.test','admin',1,1),(859002,'Known Person',${email},'member',0,0)`;
    await sql`INSERT INTO groups(id,name) VALUES(859003,'Suite Group')`;
    const begun = await beginSignup(db, vars, { campusId: 1, email, displayName: 'Maria Muster', requestContext: identityTrustedRequestContext(new Headers({ 'CF-Connecting-IP': '198.18.7.7' }), 'review-lock') });
    const signup = await completeVerifiedSignup(db, vars, { campusId: 1, operationId: begun.public.operationId, publicId: begun.delivery.publicId, code: begun.delivery.code });
    const actor = { caseId: signup.status === 'review' ? signup.reviewCaseId : 0, campusId: null, actorPersonId: 859001, nowEpochSeconds: 2_000_000_000,
      assurance: { schemaVersion: 2 as const, sessionId: crypto.randomUUID(), authMethod: 'email_otp' as const, authTime: 1_999_999_990, stepUpTime: 1_999_999_990 } };
    const decided = await decideSignupReview(db, { ...actor, decision: 'new_account', profileIds: [859002] });
    const account = decided.status === 'done' ? decided.personId! : 0;

    // Of their own: the suite's client has two connections, and the decision waits on one of them.
    const other = pgClient(); const staff = await other.reserve();
    try {
      await staff`BEGIN`;
      await staff`INSERT INTO group_members(group_id,person_id,display_name) VALUES(859003,${account},'New')`;
      const back = putBackSignupAddress(db, { ...actor, actorEmail: 'lock-admin@example.test' });
      // The decision has passed its first check, which cannot see the entry, and waits for the locked person.
      await vi.waitFor(async () => expect((await other`SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'`)[0].n).toBe(1), { timeout: 10_000 });
      await staff`COMMIT`;
      expect(await back).toEqual({ status: 'refused', reason: 'account_in_use' });
    } finally { staff.release(); await other.end(); }
  });
});
