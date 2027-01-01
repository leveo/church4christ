// The campus of a sign-in link, and limits that count for the whole church (src/lib/identityAccount.ts, identityAuth.ts).
// Runs unchanged on D1 (test/signinCampus.test.ts) and PostgreSQL (test/pg/signinCampus.test.ts). All people are made up.
import { beforeAll, describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { beginRecovery, beginSignin, beginSignup, beginStepUp, completeSigninLink, confirmationCampus } from '../../src/lib/identityAccount';
import { identityTrustedRequestContext } from '../../src/lib/identityAuth';

const vars = { IDENTITY_VERIFICATION_SECRET: 'signin-campus-verification-secret-at-least-thirty-two-characters' };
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
  const begin = (email: string, campusId: number, requestContext = context()) => beginSignin(db, vars, { campusId, email, requestContext });

  beforeAll(async () => {
    await run(`INSERT INTO campuses(id,slug,name,active) VALUES(${NORTH},'suite-north','Suite North',1),(${EAST},'suite-east','Suite East',1),(${SHUT},'suite-shut','Suite Shut',0)`);
  });

  describe('the campus of a sign-in link', () => {
    it.each([
      ['the selected campus', [1, NORTH], false, NORTH, NORTH],
      ['the default campus first', [NORTH, 1], false, EAST, 1],
      ['the first own campus', [EAST, NORTH], false, 1, NORTH],
      ['not a closed campus', [SHUT, EAST], false, SHUT, EAST],
      ['a super administrator: the selected one', [EAST], true, NORTH, NORTH],
      ['a super administrator: not a closed one', [EAST], true, SHUT, EAST],
    ] as const)('%s', async (_name, campuses, administrator, selected, expected) => {
      const { id, email } = await account([...campuses], administrator);
      const { delivery } = await begin(email, selected);
      expect([delivery?.to, Number(delivery?.campus.id)]).toEqual([email, expected]);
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
  });
}
