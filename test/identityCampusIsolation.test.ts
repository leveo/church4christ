// A business intent, its receipt and an OTP failure claim belong to one campus. The real
// functions run on the unscoped database and filter by campus themselves, so each case here
// holds every secret of campus 1 (intent id, public id, code) and presents it to campus B.
import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { scopeDatabase } from '../src/lib/campusScope';
import {
  consumeEmailOtpChallenge,
  identityTrustedRequestContext,
  issueEmailOtpChallenge,
  verifyConsumedEmailOtpChallenge,
} from '../src/lib/identityAuth';
import { beginSignup, completeVerifiedSignup } from '../src/lib/identityAccount';
import { identityGatewaySessionContext } from '../src/lib/identityGateway';
import {
  beginGivingContinuation,
  beginRegistrationContinuation,
  completeGivingContinuation,
  completeRegistrationContinuation,
  expireIdentityBusinessContinuations,
  signupOperationPublicId,
} from '../src/lib/identityBusinessContinuation';
import {
  beginTeamApplicationIntent,
  claimTeamApplicationSessionDelivery,
  completeTeamApplicationIntent,
  consumeSignedInTeamApplicationIntent,
  createNewcomerObservationIntent,
} from '../src/lib/identityBusinessIntent';

const A = 1;
const B = 87_002;
const vars = {
  IDENTITY_VERIFICATION_SECRET: 'campus-isolation-verification-secret-at-least-thirty-two-characters',
  IDENTITY_SOURCE_KEY_SECRET: 'campus-isolation-stable-source-key-at-least-thirty-two-characters',
  IDENTITY_SOURCE_KEY_ID: 'v1',
  STRIPE_MODE: 'test',
};
const BEGIN = '2032-01-01 00:00:00';
const LATER = '2032-01-01 00:01:00';
let sequence = 1_870_000_000;
const next = () => ++sequence;
const requestContext = (device = `campus-isolation-${next()}`) => identityTrustedRequestContext(
  new Headers({ 'CF-Connecting-IP': '203.0.113.187' }), device,
);

beforeAll(async () => {
  await env.DB.prepare("INSERT INTO campuses(id,slug,name) VALUES(?1,'isolation-b','Isolation B')").bind(B).run();
});

/** A new address: a second request with the same one sends a signup to review, in its own campus or another. */
const otherEmail = () => `isolation-other-${next()}@example.test`;

async function team(campusId: number): Promise<number> {
  const id = next();
  await env.DB.prepare('INSERT INTO teams(id,campus_id,sort) VALUES(?1,?2,0)').bind(id, campusId).run();
  return id;
}

/** Everything the three tables hold for one intent and its signup challenge. */
async function stored(intentId: string): Promise<string> {
  const intents = await env.DB.prepare('SELECT * FROM identity_business_intents WHERE intent_id=?1').bind(intentId).all();
  const receipts = await env.DB.prepare('SELECT * FROM identity_business_intent_receipts WHERE intent_id=?1').bind(intentId).all();
  const claims = await env.DB.prepare(`SELECT * FROM identity_otp_failure_claims WHERE challenge_id=(
    SELECT challenge_id FROM identity_account_operations WHERE operation_id=?1) ORDER BY claim_id`).bind(intentId).all();
  expect(intents.results).toHaveLength(1);
  return JSON.stringify([intents.results, receipts.results, claims.results]);
}

function issued<T extends { status: string }>(begun: T): Extract<T, { status: 'verification_required' }> {
  if (begun.status !== 'verification_required') throw new Error(`expected a delivery, got ${begun.status}`);
  return begun as Extract<T, { status: 'verification_required' }>;
}

async function beginTeam() {
  const intentId = crypto.randomUUID();
  const input = {
    campusId: A, intentId, teamId: await team(A), positionId: null, message: 'Campus A only', name: `Isolation Volunteer ${next()}`,
    email: `isolation-team-${next()}@example.test`, phone: null, requestContext: requestContext(), now: BEGIN,
  };
  const { delivery } = issued(await beginTeamApplicationIntent(env.DB, vars, input));
  return { input, intentId, proof: { intentId, publicId: delivery.publicId, code: delivery.code } };
}

async function beginGiving(now = BEGIN) {
  const input = {
    campusId: A, intentId: crypto.randomUUID(), fundId: 1, fundName: 'General', amountCents: 2500, currency: 'usd',
    frequency: 'once' as const, locale: 'en' as const, name: `Isolation Donor ${next()}`, email: `isolation-giving-${next()}@example.test`,
    requestContext: requestContext(), now,
  };
  const { delivery } = issued(await beginGivingContinuation(env.DB, vars, input));
  return { input, proof: { intentId: input.intentId, publicId: delivery.publicId, code: delivery.code } };
}

describe('a business intent cannot cross campuses', () => {
  it('refuses a campus A team application in campus B before and after campus A consumes it', async () => {
    const { input, intentId, proof } = await beginTeam();
    const before = await stored(intentId);

    expect(await completeTeamApplicationIntent(env.DB, vars, { campusId: B, ...proof, now: LATER })).toEqual({ status: 'invalid' });
    // The expiry statement has no campus predicate of its own; it must stay behind the campus lookup.
    expect(await completeTeamApplicationIntent(env.DB, vars, { campusId: B, ...proof, now: '2033-01-01 00:00:00' }))
      .toEqual({ status: 'invalid' });
    expect(await claimTeamApplicationSessionDelivery(env.DB, vars, { campusId: B, ...proof })).toBeNull();
    await expect(beginTeamApplicationIntent(env.DB, vars, { ...input, campusId: B, teamId: await team(B), email: otherEmail() }))
      .rejects.toThrow('identity_business_intent_conflict');
    expect(await stored(intentId)).toBe(before);

    const consumed = await completeTeamApplicationIntent(env.DB, vars, { campusId: A, ...proof, now: LATER });
    expect(consumed.status).toBe('consumed');
    const after = await stored(intentId);
    expect(JSON.parse(after)[1]).toEqual([expect.objectContaining({ campus_id: A, intent_id: intentId })]);

    expect(await completeTeamApplicationIntent(env.DB, vars, { campusId: B, ...proof, now: LATER })).toEqual({ status: 'invalid' });
    expect(await claimTeamApplicationSessionDelivery(env.DB, vars, { campusId: B, ...proof })).toBeNull();
    expect(await stored(intentId)).toBe(after);
  });

  it('refuses a campus A newcomer intent in campus B', async () => {
    const intentId = crypto.randomUUID();
    const input = {
      campusId: A, intentId, backend: 'd1' as const,
      intake: {
        name: 'Isolation Newcomer', email: `isolation-newcomer-${next()}@example.test`, phone: null, locale: 'en' as const,
        visitDate: '2032-01-01', serviceTypeId: null, contactConsent: true, answers: [],
      },
    };
    expect((await createNewcomerObservationIntent(env.DB, vars, input)).status).toBe('consumed');
    const before = await stored(intentId);
    const other = await createNewcomerObservationIntent(env.DB, vars, { ...input, campusId: B })
      .catch((error: Error) => error.message);
    expect(other).not.toMatchObject({ status: 'consumed' });
    expect(await stored(intentId)).toBe(before);
    expect(await env.DB.prepare('SELECT count(*) n FROM newcomer_submissions WHERE id=?1 AND campus_id=?2')
      .bind(intentId, B).first<number>('n')).toBe(0);
  });

  it('refuses a campus A giving continuation in campus B', async () => {
    const { input, proof } = await beginGiving();
    const before = await stored(input.intentId);
    expect(await completeGivingContinuation(env.DB, vars, { campusId: B, ...proof, now: LATER })).toEqual({ status: 'invalid' });
    expect(await completeGivingContinuation(env.DB, vars, { campusId: B, ...proof, now: '2033-01-01 00:00:00' }))
      .toEqual({ status: 'invalid' });
    await expect(beginGivingContinuation(env.DB, vars, { ...input, campusId: B })).rejects.toThrow('identity_continuation');
    expect(await signupOperationPublicId(env.DB, B, input.intentId)).toBeNull();
    expect(await stored(input.intentId)).toBe(before);
    expect(await signupOperationPublicId(env.DB, A, input.intentId)).toBe(proof.publicId);
  });

  it('refuses a campus A registration continuation in campus B, and campus A can still finish it', async () => {
    const eventId = next(); const intentId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO reg_events(id,starts_at,price_cents,currency,closes_at,active)
        VALUES(?1,'2032-02-01 00:00:00',0,'usd','2032-01-31 00:00:00',1)`).bind(eventId),
      env.DB.prepare("INSERT INTO reg_event_i18n(event_id,locale,title) VALUES(?1,'en','Isolation Event')").bind(eventId),
    ]);
    const input = {
      campusId: A, intentId, name: 'Isolation Guest', email: `isolation-registration-${next()}@example.test`,
      locale: 'en' as const, answers: [], requestContext: requestContext(), now: BEGIN,
      event: { id: eventId, title: 'Isolation Event', price_cents: 0, currency: 'usd', active: 1,
        closes_at: '2032-01-31 00:00:00', starts_at: '2032-02-01 00:00:00' },
    };
    const { delivery } = issued(await beginRegistrationContinuation(env.DB, vars, input));
    const proof = { intentId, publicId: delivery.publicId, code: delivery.code, appOrigin: 'https://church.example.test' };
    const before = await stored(intentId);
    expect(await completeRegistrationContinuation(env.DB, vars, { campusId: B, ...proof, now: LATER })).toEqual({ status: 'invalid' });
    await expect(beginRegistrationContinuation(env.DB, vars, { ...input, campusId: B, email: otherEmail() })).rejects.toThrow('identity_continuation');
    expect(await stored(intentId)).toBe(before);
    expect(await completeRegistrationContinuation(env.DB, vars, { campusId: A, ...proof, now: LATER }))
      .toMatchObject({ status: 'done', registrationStatus: 'confirmed' });
  });
});

describe('failed codes stay in their campus', () => {
  it('keeps a campus A challenge and its failure budget out of campus B', async () => {
    const email = `isolation-otp-${next()}@example.test`;
    const context = requestContext('isolation-shared-device');
    const issue = (campusId: number) => issueEmailOtpChallenge(env.DB, vars, {
      campusId, email, purpose: 'signup', requestContext: context, now: BEGIN,
    });
    const consume = (campusId: number, challenge: { publicId: string }, code: string) => consumeEmailOtpChallenge(env.DB, vars, {
      campusId, publicId: challenge.publicId, purpose: 'signup', code, now: LATER,
    });
    const claims = (campusId: number) => env.DB.prepare(`SELECT count(*) n FROM identity_otp_failure_claims
      WHERE campus_id=?1 AND challenge_id IN (SELECT id FROM identity_challenges WHERE public_id IN (?2,?3))`)
      .bind(campusId, inA.publicId, inB.publicId).first<number>('n');
    const inA = await issue(A);
    const inB = await issue(B);

    // The right code, but presented to the other campus: not accepted, and not counted as a guess.
    expect((await consume(B, inA, inA.code)).ok).toBe(false);
    expect([await claims(A), await claims(B)]).toEqual([0, 0]);

    const wrong = inA.code === '000000' ? '000001' : '000000';
    for (let attempt = 0; attempt < 6; attempt += 1) await consume(A, inA, wrong);
    expect([await claims(A), await claims(B)]).toEqual([5, 0]);
    expect((await consume(A, inA, inA.code)).ok).toBe(false);
    expect((await consume(B, inB, inB.code)).ok).toBe(true);
    // The replay check counts the claims itself, in SQL, for the challenge's own campus.
    const replay = { publicId: inB.publicId, purpose: 'signup' as const, code: inB.code, now: LATER };
    expect((await verifyConsumedEmailOtpChallenge(env.DB, vars, { campusId: B, ...replay })).ok).toBe(true);
    expect((await verifyConsumedEmailOtpChallenge(env.DB, vars, { campusId: A, ...replay })).ok).toBe(false);
  });
});

describe('a campus-scoped database', () => {
  it('hides campus A rows from campus B even in a statement without a campus filter', async () => {
    const { intentId, proof } = await beginTeam();
    await completeTeamApplicationIntent(env.DB, vars, { campusId: A, ...proof, code: proof.code === '000000' ? '000001' : '000000', now: LATER });
    expect((await completeTeamApplicationIntent(env.DB, vars, { campusId: A, ...proof, now: LATER })).status).toBe('consumed');
    const before = await stored(intentId);
    const inA = scopeDatabase(env.DB, A);
    const inB = scopeDatabase(env.DB, B);
    const challenge = '(SELECT challenge_id FROM identity_account_operations o WHERE o.operation_id=?1)';
    for (const [table, where] of [
      ['identity_business_intents', 'intent_id=?1'],
      ['identity_business_intent_receipts', 'intent_id=?1'],
      ['identity_otp_failure_claims', `challenge_id=${challenge}`],
    ]) {
      const count = `SELECT count(*) n FROM ${table} WHERE ${where}`;
      expect(await inA.prepare(count).bind(intentId).first<number>('n'), table).toBe(1);
      // No filter at all, so nothing but the rewrite can hide the rows.
      expect(await inB.prepare(`SELECT count(*) n FROM ${table}`).first<number>('n'), table).toBe(0);
    }
    const touched = await inB.prepare("UPDATE identity_business_intents SET updated_at='2000-01-01 00:00:00' WHERE intent_id=?1")
      .bind(intentId).run();
    expect(touched.meta.changes).toBe(0);
    expect(await stored(intentId)).toBe(before);
  });

  it('still consumes a signed-in application in its own campus', async () => {
    // Signup itself needs the unscoped database: it activates a person who is not yet a member.
    const signup = await beginSignup(env.DB, vars, {
      campusId: A, displayName: 'Scoped Member', email: otherEmail(), requestContext: requestContext(), now: BEGIN,
    });
    const member = await completeVerifiedSignup(env.DB, vars, {
      campusId: A, operationId: signup.public.operationId, publicId: signup.delivery.publicId, code: signup.delivery.code, now: LATER,
    });
    if (member.status !== 'authenticated') throw new Error('test member unavailable');
    const input = {
      campusId: A, intentId: crypto.randomUUID(), teamId: await team(A), positionId: null, message: null,
      session: identityGatewaySessionContext({ personId: member.personId, campusId: A, sessionEpoch: member.sessionEpoch }),
    };
    const db = scopeDatabase(env.DB, A);
    const first = await consumeSignedInTeamApplicationIntent(db, vars, input);
    expect(first).toMatchObject({ status: 'consumed', personId: member.personId });
    expect(await consumeSignedInTeamApplicationIntent(db, vars, input)).toEqual(first);
  });

  it('limits an expiry sweep to its campus, while the scheduled sweep covers every campus', async () => {
    const { input } = await beginGiving('2031-01-01 00:00:00');
    const state = () => env.DB.prepare('SELECT state FROM identity_business_intents WHERE intent_id=?1')
      .bind(input.intentId).first<string>('state');
    const sweep = { now: '2031-06-01 00:00:00' };
    expect(await expireIdentityBusinessContinuations(scopeDatabase(env.DB, B), sweep)).toEqual({ scanned: 0, expired: 0 });
    expect(await state()).toBe('pending_verification');
    // src/worker.ts passes the unscoped database.
    expect((await expireIdentityBusinessContinuations(env.DB, sweep)).expired).toBeGreaterThanOrEqual(1);
    expect(await state()).toBe('expired');
  });
});
