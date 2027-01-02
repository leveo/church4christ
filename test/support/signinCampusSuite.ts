// The campus of a sign-in link, and limits that count for the whole church (src/lib/identityAccount.ts, identityAuth.ts).
// Runs unchanged on D1 (test/signinCampus.test.ts) and PostgreSQL (test/pg/signinCampus.test.ts). All people are made up.
import { beforeAll, describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import {
  beginContactChange, beginRecovery, beginSignin, beginSignup, beginStepUp, completeRecoveryRequest, completeSigninLink, completeStepUp, completeVerifiedSignup, confirmationCampus, recentStepUpContext,
} from '../../src/lib/identityAccount';
import { identityCodesPaused, identityTrustedRequestContext } from '../../src/lib/identityAuth';
import { ensureIdentityRecoveryKeyConfiguration } from '../../src/lib/identityRecoveryKey';

const vars = {
  IDENTITY_VERIFICATION_SECRET: 'signin-campus-verification-secret-at-least-thirty-two-characters',
  // The PostgreSQL suites share one database, which accepts one recovery key: that of signupReviewSuite.
  IDENTITY_RECOVERY_KEY_SECRET: 'review-suite-recovery-key-secret-at-least-thirty-two-characters',
  IDENTITY_RECOVERY_KEY_ID: 'v1',
};
const NORTH = 871_001;
const EAST = 871_002;
const SHUT = 871_003;

export function signinCampusSuite(openDb: () => AppDb): void {
  const statements: string[] = [];
  const db: AppDb = {
    get supportsRowLocks() { return openDb().supportsRowLocks; },
    prepare: (sql) => { statements.push(sql); return openDb().prepare(sql); },
    batch: (list) => openDb().batch(list),
  };
  let sequence = 871_100;
  const next = () => ++sequence;
  const context = (ip = `198.19.${Math.floor(next() / 240) % 200}.${sequence % 240 + 1}`, device = `signin-campus-${sequence}`) => (
    identityTrustedRequestContext(new Headers({ 'CF-Connecting-IP': ip }), device));
  const run = (sql: string, ...values: unknown[]) => db.prepare(sql).bind(...values).run();

  async function account(campuses: number[], administrator = false) {
    const id = next(); const email = `signin-campus-${id}@example.test`;
    await run(`INSERT INTO people(id,home_campus_id,display_name,email,role,super_admin) VALUES(?1,?2,?3,?4,?5,?6)`, id, campuses[0] ?? 1, `Person ${id}`, email,
      administrator ? 'admin' : 'member', administrator ? 1 : 0);
    await run('UPDATE campus_memberships SET active=0 WHERE person_id=?1', id);
    for (const campus of campuses) {
      await run(`INSERT INTO campus_memberships(campus_id,person_id,active) VALUES(?1,?2,1)
        ON CONFLICT(campus_id,person_id) DO UPDATE SET active=1`, campus, id);
    }
    await run("INSERT INTO contact_points(id,kind,normalized_value,display_value) VALUES(?1,'email',?2,?2)", id, email);
    await run("INSERT INTO person_contact_links(person_id,contact_point_id,kind,source,is_primary,notification_enabled) VALUES(?1,?1,'email','test',1,1)", id);
    await run("INSERT INTO verified_contact_owners(contact_point_id,person_id,verification_method) VALUES(?1,?1,'admin_review')", id);
    return { id, email };
  }
  const begin = (email: string, campusId: number, requestContext = context(), now?: string) => beginSignin(db, vars, { campusId, email, requestContext, now });
  const nobody = () => `nobody-${next()}@example.test`;
  const otherCode = (code: string) => (code === '000000' ? '111111' : '000000');
  /** The number of statements that the database runs, also inside a batch. */
  const steps = async <T>(work: () => Promise<T>) => {
    statements.length = 0;
    const result = await work().catch((error: Error) => error.message);
    return { result, steps: statements.length };
  };

  beforeAll(async () => {
    await run(`INSERT INTO campuses(id,slug,name,active) VALUES(${NORTH},'suite-north','Suite North',1),(${EAST},'suite-east','Suite East',1),(${SHUT},'suite-shut','Suite Shut',0)`);
    await ensureIdentityRecoveryKeyConfiguration(db, vars);
  });

  describe('the campus of a sign-in link', () => {
    it.each([
      ['the selected campus', [1, NORTH], false, NORTH, NORTH, NORTH],
      ['the default campus first', [NORTH, 1], false, EAST, 1, 1],
      ['the first own campus', [EAST, NORTH], false, 1, NORTH, NORTH],
      ['not a closed campus', [SHUT, EAST], false, SHUT, EAST, EAST],
      ['a super administrator: the selected one, listed in an own one', [EAST], true, NORTH, NORTH, EAST],
      ['a super administrator: the selected one, listed there for a member', [1, NORTH], true, NORTH, NORTH, NORTH],
      ['a super administrator: not a closed one', [EAST], true, SHUT, EAST, EAST],
    ] as const)('%s', async (_name, campuses, administrator, selected, expected, listed) => {
      const { id, email } = await account([...campuses], administrator);
      const { delivery } = await begin(email, selected);
      expect([delivery?.to, Number(delivery?.campus.id), Number(delivery?.listedIn)]).toEqual([email, expected, listed]);
      const link = { publicId: delivery!.publicId, token: delivery!.token };
      const wrong = expected === EAST ? NORTH : EAST;
      expect(await completeSigninLink(db, vars, { ...link, campusId: wrong })).toEqual({ status: 'invalid' });
      expect(await completeSigninLink(db, vars, { ...link, campusId: expected })).toMatchObject({ status: 'authenticated', personId: id });
    });

    it.each([['no membership', []], ['only a closed campus', [SHUT]]] as const)('no email with %s, also for a super administrator', async (_name, campuses) => {
      for (const administrator of [false, true]) {
        const { email } = await account([...campuses], administrator);
        for (const campus of [1, NORTH, SHUT]) expect((await begin(email, campus)).delivery).toBeNull();
      }
    });

    it('a link stops working when the access to its campus ends', async () => {
      const changes = ['UPDATE campus_memberships SET active=0 WHERE person_id=?1', "UPDATE people SET role='member',super_admin=0 WHERE id=?1", 'UPDATE people SET active=0 WHERE id=?1'];
      for (const change of changes) {
        const { id, email } = await account([EAST], true);
        const { delivery } = await begin(email, NORTH);
        await run(change, id);
        expect(await completeSigninLink(db, vars, { campusId: NORTH, publicId: delivery!.publicId, token: delivery!.token })).toEqual({ status: 'invalid' });
      }
    });

    it('only the newest link works, also when the earlier one was for another campus', async () => {
      const { email } = await account([1, NORTH]);
      const earlier = (await begin(email, 1)).delivery!; const newest = (await begin(email, NORTH)).delivery!;
      expect(await completeSigninLink(db, vars, { campusId: 1, publicId: earlier.publicId, token: earlier.token })).toEqual({ status: 'invalid' });
      expect(await completeSigninLink(db, vars, { campusId: NORTH, publicId: newest.publicId, token: newest.token })).toMatchObject({ status: 'authenticated' });
    });

    it('two requests at the same time leave one link', async () => {
      for (let round = 0; round < 8; round++) {
        const { id, email } = await account([1, NORTH]);
        await Promise.all([begin(email, 1), begin(email, NORTH)]);
        expect(Number(await db.prepare(`SELECT count(*) n FROM identity_challenges WHERE contact_point_id=?1 AND superseded_at IS NULL`).bind(id).first<number>('n'))).toBe(1);
      }
    });

    it('runs the same statements for every address', async () => {
      const off = await account([NORTH]); await run('UPDATE people SET active=0 WHERE id=?1', off.id);
      const addresses = [`nobody-${next()}@example.test`, off.email, (await account([SHUT])).email, (await account([NORTH])).email, (await account([1])).email, (await account([EAST], true)).email];
      const seen: string[][] = [];
      for (const email of addresses) {
        statements.length = 0;
        await begin(email, 1);
        seen.push([...statements]);
      }
      for (const list of seen) expect(list).toEqual(seen[0]);
    });
  });

  it('a person confirms an address only in a campus of their own', async () => {
    const { id } = await account([EAST, NORTH], true); const nobody = await account([], true);
    const chosen = async (person: number, selected: number | null) => Number((await confirmationCampus(db, person, selected))?.id ?? 0);
    expect([await chosen(id, EAST), await chosen(id, 1), await chosen(id, null), await chosen(nobody.id, 1)]).toEqual([EAST, NORTH, NORTH, 0]);
  });

  describe('the limits on emails count for the whole church', () => {
    it('one address in turn and at the same time', async () => {
      const turn = await account([1, NORTH, EAST]);
      const sent: boolean[] = [];
      for (const campus of [1, NORTH, EAST, 1, NORTH]) sent.push((await begin(turn.email, campus)).delivery !== null);
      expect(sent).toEqual([true, true, true, false, false]);
      const once = await account([1, NORTH, EAST]);
      const both = await Promise.all([1, NORTH, EAST, 1, NORTH, EAST].map((campus) => begin(once.email, campus)));
      expect(both.filter(({ delivery }) => delivery !== null).length).toBeLessThanOrEqual(3);
      const counted = await db.prepare(`SELECT MAX(count) n FROM identity_rate_limits WHERE scope='otp_request_contact' AND campus_id<>1`).first<number>('n');
      expect(counted).toBeNull();
    });

    it('one address over sign-in, sign-up, recovery and a confirmation through the database of a campus', async () => {
      const { id, email } = await account([1, NORTH]);
      await begin(email, 1);
      await beginSignup(db, vars, { campusId: EAST, email, displayName: 'Somebody', requestContext: context() });
      await beginStepUp(scopeDatabase(db, NORTH), vars, { campusId: NORTH, personId: id, requestContext: context() });
      await expect(beginRecovery(db, vars, { campusId: EAST, accountEmail: email, reachableEmail: email, requestContext: context() })).rejects.toThrow('identity_rate_limited');
      await expect(beginStepUp(scopeDatabase(db, NORTH), vars, { campusId: NORTH, personId: id, requestContext: context() })).rejects.toThrow('identity_rate_limited');
      expect((await begin(email, NORTH)).delivery).toBeNull();
    });

    it('one device and one network', async () => {
      const campuses = [1, NORTH, EAST];
      const attempts = async (count: number, by: (index: number) => ReturnType<typeof context>) => {
        let sent = 0;
        for (let index = 0; index < count; index++) {
          if ((await begin((await account([1])).email, campuses[index % 3], by(index))).delivery) sent++;
        }
        return sent;
      };
      expect(await attempts(14, () => context(undefined, 'one-device'))).toBe(12);
      expect(await attempts(22, () => context('203.0.113.71'))).toBe(20);
    });

    const signup = (email: string, campusId = EAST, requestContext = context(), now?: string) => (
      beginSignup(db, vars, { campusId, email, displayName: 'Somebody', requestContext, now }));

    it.each([2, 3])('a sign-in link is sent after %i requests for a code', async (requests) => {
      const { id, email } = await account([NORTH]);
      const codes = [];
      for (let index = 0; index < requests; index++) codes.push(await signup(email, [1, EAST, NORTH][index]).then(() => 'sent', (error: Error) => error.message));
      expect(codes).toEqual(['sent', 'sent', 'identity_rate_limited'].slice(0, requests));
      const { delivery } = await begin(email, 1);
      expect(await completeSigninLink(db, vars, { campusId: NORTH, publicId: delivery!.publicId, token: delivery!.token })).toMatchObject({ status: 'authenticated', personId: id });
      expect((await begin(email, 1)).delivery).toBeNull();
    });

    it('a request that the network or device limit refuses does not count for the address', async () => {
      const { email } = await account([NORTH]); const network = '203.0.113.72';
      for (let index = 0; index < 20; index++) await begin(nobody(), 1, context(network));
      for (let index = 0; index < 3; index++) {
        expect((await begin(email, 1, context(network))).delivery).toBeNull();
        await expect(signup(email, 1, context(network))).rejects.toThrow('identity_rate_limited');
      }
      for (let index = 0; index < 3; index++) expect((await begin(email, 1)).delivery).not.toBeNull();
    });

    it('a signed-in person confirms an address after two codes that somebody else asked for', async () => {
      const { id, email } = await account([NORTH]);
      await signup(email); await signup(email, 1);
      const { delivery } = await beginStepUp(scopeDatabase(db, NORTH), vars, { campusId: NORTH, personId: id, requestContext: context() });
      expect(await completeStepUp(scopeDatabase(db, NORTH), vars, { campusId: NORTH, personId: id, publicId: delivery.publicId, code: delivery.code })).toMatchObject({ status: 'verified' });
    });

    it('codes of a signed-in person count only in the total', async () => {
      const { id, email } = await account([NORTH]);
      const time = Math.floor(Date.now() / 1000);
      const recentStepUp = recentStepUpContext(id, { schemaVersion: 2, sessionId: crypto.randomUUID(), authMethod: 'email_otp', authTime: time, stepUpTime: time });
      for (let index = 0; index < 3; index++) await beginStepUp(db, vars, { campusId: NORTH, personId: id, requestContext: context() });
      await expect(beginStepUp(db, vars, { campusId: NORTH, personId: id, requestContext: context() })).rejects.toThrow('identity_rate_limited');
      const target = nobody();
      for (let index = 0; index < 3; index++) await beginContactChange(db, vars, { campusId: NORTH, personId: id, newEmail: target, recentStepUp, requestContext: context() });
      await expect(beginContactChange(db, vars, { campusId: NORTH, personId: id, newEmail: target, recentStepUp, requestContext: context() })).rejects.toThrow('identity_rate_limited');
      expect((await begin(email, NORTH)).delivery).toBeNull();
    });

    describe('wrong codes in one day', () => {
      const at = (day: number, minute: number) => new Date(Date.UTC(2033, 2, day, 0, minute)).toISOString().slice(0, 19).replace('T', ' ');
      const enter = (begun: Awaited<ReturnType<typeof signup>>, campusId: number, code: string, now: string, on: AppDb = db) => (
        completeVerifiedSignup(on, vars, { campusId, operationId: begun.public.operationId, publicId: begun.delivery.publicId, code, now }));
      const paused = (begun: Awaited<ReturnType<typeof signup>>, campusId: number, now: string) => identityCodesPaused(db, { campusId, publicId: begun.delivery.publicId, now });

      it('20 for an address; the sign-in link and a confirmation still work, and codes again the next day', async () => {
        const { id, email } = await account([1, NORTH, EAST]);
        for (let window = 0; window < 4; window++) {
          const campus = [1, NORTH, EAST, 1][window]; const now = at(1, window * 15);
          const begun = await signup(email, campus, context(), now);
          for (let wrong = 0; wrong < 5; wrong++) {
            expect(await paused(begun, campus, now)).toBe(false);
            expect(await enter(begun, campus, otherCode(begun.delivery.code), now)).toEqual({ status: 'invalid' });
          }
          expect(await paused(begun, campus, now)).toBe(window === 3);
        }
        // A right and a wrong code are answered alike, in every campus, and the entry is not counted.
        const now = at(1, 60);
        for (const campus of [NORTH, EAST]) {
          const begun = await signup(email, campus, context(), now);
          const entries = [];
          for (const code of [otherCode(begun.delivery.code), begun.delivery.code]) entries.push(await steps(() => enter(begun, campus, code, now)));
          expect(entries[0].result).toEqual({ status: 'invalid' });
          expect(entries[1]).toEqual(entries[0]);
          expect(await enter(begun, campus, begun.delivery.code, now, scopeDatabase(db, campus))).toEqual({ status: 'invalid' });
          expect(await paused(begun, campus, now)).toBe(true);
          expect(await db.prepare('SELECT attempts FROM identity_challenges WHERE public_id=?1').bind(begun.delivery.publicId).first<number>('attempts')).toBe(0);
        }
        const link = (await begin(email, NORTH, context(), now)).delivery!;
        expect(await completeSigninLink(db, vars, { campusId: NORTH, publicId: link.publicId, token: link.token, now })).toMatchObject({ status: 'authenticated', personId: id });
        const later = at(1, 75);
        const own = (await beginStepUp(db, vars, { campusId: NORTH, personId: id, requestContext: context(), now: later })).delivery;
        expect(await completeStepUp(db, vars, { campusId: NORTH, personId: id, publicId: own.publicId, code: own.code, now: later })).toMatchObject({ status: 'verified' });
        const tomorrow = await signup(email, NORTH, context(), at(2, 0));
        expect(await paused(tomorrow, NORTH, at(2, 0))).toBe(false);
        expect(await enter(tomorrow, NORTH, tomorrow.delivery.code, at(2, 0))).toMatchObject({ status: 'authenticated', personId: id });
      });

      it.each([
        ['address', 'a new code', 'UPDATE identity_challenges SET consumed_at'], ['network', 'a new code', 'UPDATE identity_challenges SET consumed_at'],
        ['address', 'a code that is entered again', 'UPDATE identity_challenges SET attempts=attempts WHERE'],
        ['network', 'a code that is entered again', 'UPDATE identity_challenges SET attempts=attempts WHERE'],
      ])('the %s limit, reached by another entry at the same moment, also refuses %s', async (kind, entry, write) => {
        const now = at(8, 0);
        const reach = async (publicId: string) => {
          const challenge = await db.prepare('SELECT requester_bucket_hash hash,context_json context FROM identity_challenges WHERE public_id=?1').bind(publicId).first<{ hash: string; context: string }>();
          await run(`INSERT INTO identity_rate_limits(campus_id,bucket_hash,scope,window_started_at,count,expires_at) VALUES((SELECT MIN(id) FROM campuses),?1,?2,?3,?4,?5)`,
            kind === 'address' ? challenge!.hash : JSON.parse(challenge!.context).network, `otp_failure_day_${kind}`, at(8, 0), kind === 'address' ? 20 : 100, at(9, 0));
        };
        for (const reached of [false, true]) {
          const begun = await signup(nobody(), 1, context(), now);
          if (entry !== 'a new code') {
            // The code is used, but the account is not stored yet.
            const broken: AppDb = { prepare: (sql) => db.prepare(sql), batch: async () => { throw new Error('made-up interruption'); } };
            expect(await enter(begun, 1, begun.delivery.code, now, broken)).toEqual({ status: 'invalid' });
          }
          let met = 0;
          const late: AppDb = { batch: (list) => db.batch(list), prepare: (sql) => {
            const inner = db.prepare(sql);
            if (!sql.includes(write)) return inner;
            return { bind: (...values: unknown[]) => { const bound = inner.bind(...values); return { run: async () => {
              met++;
              if (reached) await reach(begun.delivery.publicId);
              return bound.run();
            } }; } } as unknown as typeof inner;
          } };
          expect((await enter(begun, 1, begun.delivery.code, now, late)).status).toBe(reached ? 'invalid' : 'authenticated');
          expect(met).toBe(1);
          if (reached) expect(await steps(() => enter(begun, 1, begun.delivery.code, now))).toEqual(await steps(() => enter(begun, 1, otherCode(begun.delivery.code), now)));
        }
      });

      it('wrong codes of a signed-in person do not count', async () => {
        const { id, email } = await account([NORTH]);
        for (let window = 0; window < 5; window++) {
          const now = at(3, window * 15);
          const { delivery } = await beginStepUp(db, vars, { campusId: NORTH, personId: id, requestContext: context(), now });
          for (let wrong = 0; wrong < 5; wrong++) await completeStepUp(db, vars, { campusId: NORTH, personId: id, publicId: delivery.publicId, code: otherCode(delivery.code), now });
        }
        const now = at(3, 75); const begun = await signup(email, NORTH, context(), now);
        expect(await enter(begun, NORTH, begun.delivery.code, now)).toMatchObject({ status: 'authenticated', personId: id });
      });

      it('100 for the network address that asked for the codes', async () => {
        const network = '203.0.113.73';
        for (let address = 0; address < 20; address++) {
          const email = nobody(); const campus = [1, NORTH, EAST][address % 3];
          const begun = await signup(email, campus, context(network), at(5, 0));
          expect(await paused(begun, campus, at(5, 0))).toBe(false);
          for (let wrong = 0; wrong < 5; wrong++) await enter(begun, campus, otherCode(begun.delivery.code), at(5, 0));
        }
        const { id, email } = await account([NORTH]);
        const begun = await signup(email, NORTH, context(network), at(5, 15));
        expect(await enter(begun, NORTH, begun.delivery.code, at(5, 15))).toEqual({ status: 'invalid' });
        expect(await paused(begun, NORTH, at(5, 15))).toBe(true);
        const link = (await begin(email, NORTH, context(network), at(5, 15))).delivery!;
        expect(await completeSigninLink(db, vars, { campusId: NORTH, publicId: link.publicId, token: link.token, now: at(5, 15) })).toMatchObject({ status: 'authenticated', personId: id });
        const elsewhere = await signup(email, NORTH, context(), at(5, 30));
        expect(await enter(elsewhere, NORTH, elsewhere.delivery.code, at(5, 30))).toMatchObject({ status: 'authenticated', personId: id });
        const tomorrow = await signup(email, NORTH, context(network), at(6, 0));
        expect(await enter(tomorrow, NORTH, tomorrow.delivery.code, at(6, 0))).toMatchObject({ status: 'authenticated', personId: id });
      });
    });
  });

  it('the last step of a recovery is the same for every address, also with a wrong recovery key', async () => {
    const off = await account([NORTH]); await run('UPDATE people SET active=0 WHERE id=?1', off.id);
    const several = await account([NORTH]); const second = next();
    await run("INSERT INTO contact_points(id,kind,normalized_value,display_value) VALUES(?1,'email',?2,?2)", second, `signin-campus-${second}@example.test`);
    await run("INSERT INTO person_contact_links(person_id,contact_point_id,kind,source,is_primary,notification_enabled) VALUES(?1,?2,'email','test',0,1)", several.id, second);
    await run("INSERT INTO verified_contact_owners(contact_point_id,person_id,verification_method) VALUES(?2,?1,'admin_review')", several.id, second);
    const addresses = [[nobody(), 0], [off.email, 0], [(await account([EAST])).email, 1], [(await account([NORTH])).email, 1], [several.email, 2]] as const;
    const seen: Record<'wrongKey' | 'wrongCode' | 'done', unknown[]> = { wrongKey: [], wrongCode: [], done: [] };
    for (const [email, notices] of addresses) {
      const begun = await beginRecovery(db, vars, { campusId: EAST, accountEmail: email, reachableEmail: nobody(), requestContext: context() });
      const finish = (code: string, env = vars) => steps(() => completeRecoveryRequest(db, env, {
        campusId: EAST, operationId: begun.public.operationId, publicId: begun.delivery.publicId, code }));
      seen.wrongKey.push(await finish(begun.delivery.code, { ...vars, IDENTITY_RECOVERY_KEY_SECRET: 'another-recovery-key-secret-at-least-thirty-two-characters' }));
      seen.wrongCode.push(await finish(otherCode(begun.delivery.code)));
      const done = await finish(begun.delivery.code); // a wrong key did not use the code up
      const { status, recoveryCaseId } = done.result as { status: string; recoveryCaseId: number };
      seen.done.push([done.steps, status]);
      expect(Number(await db.prepare("SELECT count(*) n FROM identity_recovery_notification_outbox WHERE case_id=?1 AND category='request_old_contact'").bind(recoveryCaseId).first<number>('n'))).toBe(notices);
    }
    for (const list of Object.values(seen)) for (const answer of list) expect(answer).toEqual(list[0]);
    expect([seen.wrongKey[0], seen.wrongCode[0], seen.done[0]]).toEqual([
      expect.objectContaining({ result: 'identity_recovery_key_configuration_mismatch' }), expect.objectContaining({ result: { status: 'invalid' } }), [expect.any(Number), 'review']]);
  });
}
