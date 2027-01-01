// Signing in, and back in, when the browser has not selected a campus of the person: the email is sent, its
// link opens a campus where the person has access, and the page answers every address alike. Run against the
// built worker on D1 (test/e2e) and PostgreSQL (test/e2e-pg). Made-up data.
import { env } from 'cloudflare:test';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { CAMPUS_COOKIE } from '../../src/lib/campusDb';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { t } from '../../src/lib/i18n';
import { hmacIdentityValue } from '../../src/lib/identityAuth';
import { resolveIdentityDeviceCookie } from '../../src/lib/identityDeviceCookie';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

const NORTH = 101; // the lowest number, but not the default campus
const EAST = 102;
const SHUT = 103; // closed
const NORA = 9_801; // only in the north campus
const BOTH = 9_802; // in the main and the north campus
const AWAY = 9_803; // in the east and the north campus
const CLARA = 9_804; // only in the closed campus
const OFF = 9_805; // in the north campus, switched off
const ROOT = 9_806; // super administrator, member of the east campus
const LONE = 9_807; // super administrator without any membership
const mail = (person: number) => `signin.${person}@example.test`;
const vars = env as unknown as DbEnv & { SESSION_SECRET: string; IDENTITY_VERIFICATION_SECRET: string };

async function withDb<T>(run: (db: AppDb) => Promise<T>): Promise<T> {
  const opened = openDb(vars);
  try {
    return await run(opened.db);
  } finally {
    await opened.end();
  }
}
const run = (...statements: string[]) => withDb(async (db) => {
  for (const sql of statements) await db.prepare(sql).run();
});
const rows = <T = Record<string, unknown>>(sql: string) => withDb(async (db) => (await db.prepare(sql).all<T>()).results);

interface Browser { campus?: string; session?: string; device?: string }
const cookies = ({ campus, session, device }: Browser) => ({
  cookie: [campus && `${CAMPUS_COOKIE}=${campus}`, session, device].filter(Boolean).join('; '),
});
const session = async (person: number) => `${SESSION_COOKIE}=${await mintSession(vars.SESSION_SECRET, { id: person, sessionEpoch: 0 }, { authMethod: 'legacy' })}`;

/** The emails of one kind, once the work after the response is done. */
async function emails(kind: string, count: number) {
  const read = () => rows<{ campus_id: number; to_email: string }>(`SELECT campus_id,to_email FROM email_log WHERE kind='${kind}' ORDER BY id`);
  if (count) await vi.waitFor(async () => expect((await read()).length).toBeGreaterThanOrEqual(count), { timeout: 10_000, interval: 50 });
  else await new Promise((resolve) => setTimeout(resolve, 300));
  return read();
}
const askLink = (address: string, browser: Browser = {}, path = '/en/signin') => post(path, `email=${encodeURIComponent(address)}`, cookies(browser));

/** The address in the newest sign-in email. The database keeps only a hash of its secret, so the test sets a known one. */
async function linkFor(person: number): Promise<string> {
  const [issued] = await rows<{ id: number; public_id: string; slug: string }>(`SELECT i.id,i.public_id,c.slug FROM identity_challenges i JOIN campuses c ON c.id=i.campus_id
    WHERE i.person_id=${person} AND i.purpose='login' AND i.superseded_at IS NULL AND i.consumed_at IS NULL`);
  expect(issued).toBeDefined();
  const token = 'k'.repeat(43);
  const hash = await hmacIdentityValue(vars.IDENTITY_VERIFICATION_SECRET, 'link:login:web', `${issued.public_id}\0${person}\0${token}`);
  await run(`UPDATE identity_challenges SET token_hash='${hash}' WHERE id=${issued.id}`);
  return `/auth/${issued.public_id}.${token}?campus=${issued.slug}`;
}

/** Follow the link the way a browser does, and then open a page without a campus in its address. */
async function signIn(path: string, browser: Browser = {}) {
  const page = await get(path, cookies(browser));
  expect([page.status, (await page.text()).includes(t('en', 'auth.confirm.title'))]).toEqual([200, true]);
  const done = await post(path, '', cookies(browser));
  const set = done.headers.get('set-cookie') ?? '';
  const own = new RegExp(`${SESSION_COOKIE}=[^;]+`).exec(set)?.[0];
  const campus = new RegExp(`${CAMPUS_COOKIE}=([^;]*)`).exec(set)?.[1] ?? browser.campus;
  const landed = await get(done.headers.get('location') ?? '', cookies({ campus, session: own }));
  await landed.text();
  const next = await get('/en/settings/security', cookies({ campus, session: own }));
  await next.text();
  return { statuses: [done.status, landed.status, next.status], location: done.headers.get('location'), campus, session: own };
}

export function signinCampusCases() {
  beforeAll(async () => {
    const people = [[NORA, NORTH], [BOTH, 1], [AWAY, EAST], [CLARA, SHUT], [OFF, NORTH], [ROOT, EAST], [LONE, EAST]];
    await run(
      `INSERT INTO campuses(id,slug,name,active) VALUES(${NORTH},'signin-north','Signin North',1),(${EAST},'signin-east','Signin East',1),(${SHUT},'signin-shut','Signin Shut',0)`,
      ...people.flatMap(([id, home]) => [
        `INSERT INTO people(id,home_campus_id,display_name,email,lang) VALUES(${id},${home},'Signin ${id}','${mail(id)}','en')`,
        `INSERT INTO contact_points(id,kind,normalized_value,display_value) VALUES(${id},'email','${mail(id)}','${mail(id)}')`,
        `INSERT INTO person_contact_links(person_id,contact_point_id,kind,source,is_primary,notification_enabled) VALUES(${id},${id},'email','test',1,1)`,
        `INSERT INTO verified_contact_owners(contact_point_id,person_id,verification_method) VALUES(${id},${id},'legacy_unique')`,
      ]),
      `INSERT INTO campus_memberships(campus_id,person_id,active) VALUES(${NORTH},${BOTH},1),(${NORTH},${AWAY},1)`,
      `UPDATE people SET active=0 WHERE id=${OFF}`,
      `UPDATE people SET role='admin',super_admin=1 WHERE id IN (${ROOT},${LONE})`,
      `UPDATE campus_memberships SET active=0 WHERE person_id=${LONE}`,
    );
  });
  // The files share one PostgreSQL database, and others expect a single open campus.
  afterAll(() => run(`UPDATE campuses SET active=0 WHERE id IN (${NORTH},${EAST})`));
  beforeEach(() => run('DELETE FROM identity_rate_limits', 'DELETE FROM email_log'));

  describe('a sign-in email reaches everybody who may sign in', () => {
    it.each([
      ['a member of another campus, nothing selected', NORA, undefined, NORTH],
      ['a member of another campus, the main campus selected', NORA, 'main', NORTH],
      ['a member of the selected campus', NORA, 'signin-north', NORTH],
      ['several campuses, nothing selected', BOTH, undefined, 1],
      ['several campuses, one of them selected', BOTH, 'signin-north', NORTH],
      ['several campuses, a campus without access selected', BOTH, 'signin-east', 1],
      ['several campuses without the default one', AWAY, undefined, NORTH],
      ['a super administrator, nothing selected', ROOT, undefined, 1],
      ['a super administrator who is no member of the selected campus', ROOT, 'signin-north', NORTH],
      ['All campuses left over after signing out', ROOT, 'all', 1],
      ['a campus that was closed since', NORA, 'signin-shut', NORTH],
    ] as const)('%s', async (_name, person, campus, expected) => {
      // The page forgets a remembered campus that no longer works.
      const opened = await get('/en/signin', cookies({ campus }));
      await opened.text();
      const kept = (opened.headers.get('set-cookie') ?? '').includes(`${CAMPUS_COOKIE}=`) ? undefined : campus;
      const asked = await askLink(mail(person), { campus: kept });
      expect([asked.status, (await asked.text()).includes(t('en', 'signin.sentTitle'))]).toEqual([200, true]);
      expect(await emails('identitySignin', 1)).toEqual([{ campus_id: expected, to_email: mail(person) }]);
      const [{ slug }] = await rows<{ slug: string }>(`SELECT slug FROM campuses WHERE id=${expected}`);
      const link = await linkFor(person);
      expect(link).toContain(`?campus=${slug}`);
      const signedIn = await signIn(link, { campus: kept });
      expect(signedIn).toMatchObject({ statuses: [303, 200, 200], location: `/en/my/opportunities?campus=${slug}` });
      const again = await post(link, '', cookies({ campus: kept }));
      expect((await again.text()).includes(t('en', 'auth.confirm.title'))).toBe(false); // used once
    });

    it('a super administrator signs out in a campus without being a member, and back in', async () => {
      const headers = cookies({ campus: 'signin-north', session: await session(ROOT) });
      const out = await post('/signout', '', headers);
      expect([out.status, (out.headers.get('set-cookie') ?? '').includes(CAMPUS_COOKIE)]).toEqual([303, false]);
      expect(await rows(`SELECT session_epoch FROM people WHERE id=${ROOT}`)).toEqual([{ session_epoch: 1 }]); // on every device
      await askLink(mail(ROOT), { campus: 'signin-north' });
      expect(await emails('identitySignin', 1)).toHaveLength(1);
      expect((await signIn(await linkFor(ROOT), { campus: 'signin-north' })).campus).toBe('signin-north');
      await run(`UPDATE people SET session_epoch=0 WHERE id=${ROOT}`);
    });

    it('under All campuses, for the administrator and for somebody else', async () => {
      const browser = { campus: 'all', session: await session(ROOT) };
      await askLink(mail(ROOT), browser);
      await askLink(mail(NORA), browser);
      expect((await emails('identitySignin', 2)).map(({ campus_id }) => campus_id).sort()).toEqual([1, NORTH]);
    });

    it('remembers the campus of the link only in place of one without access', async () => {
      await askLink(mail(NORA), { campus: 'main' });
      expect((await signIn(await linkFor(NORA), { campus: 'main' })).campus).toBe('signin-north');
      await askLink(mail(BOTH));
      const other = await signIn(await linkFor(BOTH), { campus: 'signin-north' });
      expect([other.location, other.campus]).toEqual(['/en/my/opportunities?campus=main', 'signin-north']);
    });
  });

  describe('the sign-in page tells nothing about an address', () => {
    const device = async () => (await resolveIdentityDeviceCookie(vars, undefined)).cookieValue;
    it.each([[undefined, '/en/signin'], ['main', '/en/signin'], ['signin-east', '/en/signin?next=%2Fen%2Fmy'], [undefined, '/en/signin?campus=signin-north']])(
      'selected %s, address %s', async (campus, path) => {
        const browser = { campus, device: `c4c_identity_device=${await device()}` };
        const answers: unknown[] = [];
        for (const address of ['nobody.at.all@example.test', ...[NORA, BOTH, AWAY, CLARA, OFF, ROOT, LONE].map(mail)]) {
          await run('DELETE FROM identity_rate_limits');
          const res = await askLink(address, browser, path);
          answers.push([res.status, Object.fromEntries(res.headers), await res.text()]);
        }
        for (const answer of answers) expect(answer).toEqual(answers[0]);
        expect(JSON.stringify(answers[0])).not.toMatch(/Signin (?:North|East|Shut)|signin-(?:east|shut)/);
        expect((await emails('identitySignin', 4)).map(({ to_email }) => to_email).sort()).toEqual([NORA, BOTH, AWAY, ROOT].map(mail));
      });

    it('sends nothing to an account without an open campus or that is switched off', async () => {
      for (const person of [CLARA, OFF, LONE]) await askLink(mail(person));
      expect(await emails('identitySignin', 0)).toEqual([]);
    });
  });

  it('counts the emails to one address over all campuses', async () => {
    for (const campus of ['main', 'signin-north', 'signin-east', undefined, 'signin-north']) {
      const res = await askLink(mail(NORA), { campus });
      expect([res.status, (await res.text()).includes(t('en', 'signin.sentTitle'))]).toEqual([200, true]);
    }
    await emails('identitySignin', 3);
    expect(await emails('identitySignin', 0)).toHaveLength(3);
  });

  it('account recovery finds an account of another campus and shows nothing of it', async () => {
    const begin = async (account: string, reachable: string) => {
      const res = await post('/en/recover', new URLSearchParams({ action: 'begin', account_email: account, reachable_email: reachable }).toString());
      return [res.status, (await res.text()).replaceAll(/value="[0-9a-f-]{36}"/g, 'value=""')];
    };
    expect(await begin(mail(NORA), 'reach.nora@example.test')).toEqual(await begin('nobody@example.test', 'reach.nobody@example.test'));
    expect((await emails('identityRecoveryOtp', 2)).map(({ campus_id }) => campus_id)).toEqual([1, 1]);
    expect(await rows(`SELECT campus_id,target_person_id FROM identity_account_operations WHERE kind='recovery' ORDER BY target_person_id`))
      .toEqual(expect.arrayContaining([{ campus_id: 1, target_person_id: NORA }, { campus_id: 1, target_person_id: null }]));

    // The code leads to the same page, and the notice to the owner is listed only in the owner's campus.
    const finish = async (person: number | null) => {
      const [op] = await rows<{ operation_id: string; public_id: string }>(`SELECT op.operation_id,c.public_id FROM identity_account_operations op
        JOIN identity_challenges c ON c.id=op.challenge_id WHERE op.kind='recovery' AND op.target_person_id ${person ? `=${person}` : 'IS NULL'}`);
      const hash = await hmacIdentityValue(vars.IDENTITY_VERIFICATION_SECRET, 'otp:recovery:web', `${op.public_id}\0${0}\0${'123456'}`);
      await run(`UPDATE identity_challenges SET code_hash='${hash}' WHERE public_id='${op.public_id}'`);
      const res = await post('/en/recover', new URLSearchParams({ action: 'verify', operation_id: op.operation_id, public_id: op.public_id, code: '123456' }).toString());
      return [res.status, await res.text()];
    };
    const known = await finish(NORA);
    expect(known).toEqual(await finish(null));
    expect(known[1]).toContain(t('en', 'recovery.receivedTitle'));
    expect(await emails('identityRecoveryRequested', 1)).toEqual([{ campus_id: NORTH, to_email: mail(NORA) }]);
  });

  it.each(['signin-north', 'all', 'signin-east'])('a super administrator confirms the own address while %s is selected', async (campus) => {
    const own = cookies({ campus, session: await session(ROOT) });
    const started = await post('/en/reauth', '_action=begin', own);
    const html = await started.text();
    expect([started.status, /name="public_id" value="[0-9a-f-]{36}"/.test(html)]).toEqual([200, true]);
    expect(await emails('identityStepUpOtp', 1)).toEqual([{ campus_id: EAST, to_email: mail(ROOT) }]);
    const publicId = /name="public_id" value="([^"]+)"/.exec(html)![1];
    const hash = await hmacIdentityValue(vars.IDENTITY_VERIFICATION_SECRET, 'otp:step_up:web', `${publicId}\0${ROOT}\0${'123456'}`);
    await run(`UPDATE identity_challenges SET code_hash='${hash}' WHERE public_id='${publicId}'`);
    const done = await post('/en/reauth?next=%2Fen%2Fsettings%2Fsecurity', `_action=complete&public_id=${publicId}&code=123456`, own);
    expect([done.status, done.headers.get('location')]).toEqual([303, '/en/settings/security']);
    const confirmed = /c4c_session=[^;]+/.exec(done.headers.get('set-cookie') ?? '')![0];
    const change = await post('/en/settings/security', `_action=beginChange&new_email=new.${campus}@example.test`, cookies({ campus, session: confirmed }));
    expect([change.status, (await change.text()).includes('name="operation_id"')]).toEqual([200, true]);
    expect(await emails('identityContactChangeOtp', 1)).toEqual([{ campus_id: EAST, to_email: `new.${campus}@example.test` }]);
  });
}
