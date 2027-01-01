// The pages "Sign-ups to check". Run against the built worker on D1 (test/e2e) and PostgreSQL (test/e2e-pg).
// The decisions themselves are tested in test/support/signupReviewSuite.ts. All people are made up.
import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { beginSignup, completeVerifiedSignup } from '../../src/lib/identityAccount';
import { identityTrustedRequestContext } from '../../src/lib/identityAuth';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

const vars = env as unknown as { SESSION_SECRET: string; IDENTITY_VERIFICATION_SECRET?: string };
export const LIST = '/admin/people/identity/signups';

export async function withDb<T>(run: (db: AppDb) => Promise<T>): Promise<T> {
  const opened = openDb(env as unknown as DbEnv);
  try { return await run(opened.db); } finally { await opened.end(); }
}
/** A super administrator who confirmed their address just now, or an hour ago. */
export const session = async (id = 1, minutesAgo = 0) => {
  const time = Math.floor(Date.now() / 1000) - minutesAgo * 60;
  return { cookie: `${SESSION_COOKIE}=${await mintSession(vars.SESSION_SECRET, { id, sessionEpoch: 0 }, { authMethod: 'email_otp', authTime: time, stepUpTime: time })}` };
};
let sequence = 97_100;
export async function waiting(options: { profile?: string; campusId?: number; name?: string } = {}) {
  const id = ++sequence; const email = `signup-${id}@example.test`;
  return withDb(async (db) => {
    if (options.profile !== undefined) {
      await db.prepare(`INSERT INTO people(id,display_name,email,active${options.profile ? ',role,finance' : ''}) VALUES(?1,?2,?3,0${options.profile})`).bind(id, `Known <b>${id}`, email).run();
      await db.prepare('INSERT INTO campus_memberships(campus_id,person_id) VALUES(1,?1) ON CONFLICT DO NOTHING').bind(id).run();
    }
    const campusId = options.campusId ?? 1;
    const begun = await beginSignup(db, vars, { campusId, email, displayName: options.name ?? 'Maria Muster',
      requestContext: identityTrustedRequestContext(new Headers({ 'CF-Connecting-IP': `198.18.7.${id % 250}` }), `signup-pages-${id}`) });
    const result = await completeVerifiedSignup(db, vars, { campusId, operationId: begun.public.operationId, publicId: begun.delivery.publicId, code: begun.delivery.code });
    return { id, email, caseId: result.status === 'review' ? result.reviewCaseId : 0 };
  });
}
export const decide = async (caseId: number, action: string, profiles: number[] = [], headers?: Record<string, string>, confirm = 'yes') =>
  post(`${LIST}/${caseId}`, new URLSearchParams([['action', action], ['confirm', confirm], ...profiles.map((id) => ['profile', String(id)])]).toString(), headers ?? await session());
/** The state of the profile that the form of the page carries. */
export const shown = async (caseId: number) => /name="profile_state" value="([^"]*)"/.exec(await page(`${LIST}/${caseId}`))![1];
export const samePerson = async (caseId: number, id: number, state?: string) => post(`${LIST}/${caseId}`,
  new URLSearchParams({ action: 'same_person', confirm: 'yes', profile: String(id), profile_state: state ?? await shown(caseId) }).toString(), await session());
const page = async (path: string, headers?: Record<string, string>) => {
  const response = await get(path, headers ?? await session()); const html = await response.text();
  expect(response.status, path).toBe(200);
  expect(html).not.toContain('admin.signupReview.');
  return html;
};
const stateOf = (caseId: number) => withDb((db) => db.prepare('SELECT state FROM identity_account_review_cases WHERE id=?1').bind(caseId).first<string>('state'));
const emails = (to: string) => withDb(async (db) => (await db.prepare("SELECT status FROM email_log WHERE kind='identitySignupDecision' AND to_email=?1 ORDER BY id").bind(to).all<{ status: string }>()).results.map((row) => row.status));

export function signupReviewCases() {
  it('opens only for super administrators', async () => {
    const { caseId } = await waiting({ profile: '' });
    const admin = 97_050;
    await withDb(async (db) => {
      await db.prepare("INSERT INTO people(id,display_name,email,role,active) VALUES(?1,'Campus Admin','campus-admin-97050@example.test','admin',1)").bind(admin).run();
      await db.prepare(`INSERT INTO campus_memberships(campus_id,person_id,role,admin_areas) VALUES(1,?1,'admin','people')
        ON CONFLICT(campus_id,person_id) DO UPDATE SET role='admin',admin_areas='people'`).bind(admin).run();
    });
    for (const id of [admin, 3]) {
      for (const path of [LIST, `${LIST}/${caseId}`]) expect((await get(path, await session(id))).status, `${id} ${path}`).toBe(403);
      expect((await decide(caseId, 'decline', [], await session(id))).status).toBe(403);
    }
    expect((await get('/admin/people', await session(admin))).status).toBe(200);
    expect(await (await get('/admin/people', await session(admin))).text()).not.toContain(LIST);
    expect(await page('/admin/people')).toContain(`href="${LIST}"`);
    expect(await stateOf(caseId)).toBe('open');
    for (const path of ['0', 'x', '1e3', '99999999999', '999999']) expect((await get(`${LIST}/${path}`, await session())).status, path).toBe(404);
  });

  it('approves the same person, sends one email and lists the decision', async () => {
    const { id, email, caseId } = await waiting({ profile: '' });
    expect(await page(LIST)).toContain(`href="${LIST}/${caseId}">${email}</a>`);
    const html = await page(`${LIST}/${caseId}`);
    expect(html).toContain('Maria Muster'); expect(html).toContain(`Known &lt;b&gt;${id}`); expect(html).toContain(`href="/admin/people/${id}"`);
    // Without the tick, or for other profiles than the page showed, nothing happens.
    expect(await (await decide(caseId, 'same_person', [id], undefined, '')).text()).toContain('Please tick the box');
    expect(await (await decide(caseId, 'same_person', [3])).text()).toContain('Nothing was changed');
    expect(await (await decide(caseId, 'anything', [id])).text()).toContain('Nothing was changed');
    expect(await stateOf(caseId)).toBe('open'); expect(await emails(email)).toEqual([]);

    // Without the state of the profile that the page showed.
    expect(await (await decide(caseId, 'same_person', [id])).text()).toContain('Nothing was changed'); expect(await stateOf(caseId)).toBe('open');
    const done = await samePerson(caseId, id);
    expect(done.status).toBe(303); expect(done.headers.get('location')).toBe(`${LIST}/${caseId}?result=sent`);
    const after = await page(`${LIST}/${caseId}?result=sent`);
    expect(after).toContain('We sent the person an email'); expect(after).toContain('Same person'); expect(after).not.toContain('name="action"');
    expect(await emails(email)).toHaveLength(1);
    expect(await withDb((db) => db.prepare('SELECT active n FROM people WHERE id=?1').bind(id).first<number>('n'))).toBe(1);
    const again = await decide(caseId, 'same_person', [id]);
    expect(await again.text()).toContain('already decided'); expect(await emails(email)).toHaveLength(1);
    expect(await page(LIST)).toContain('Recently decided');
  });

  it('warns about a profile that is not active, and does not open one that was switched off after the page was opened', async () => {
    const { id, email, caseId } = await waiting({ profile: '' }); const set = (sql: string) => withDb((db) => db.prepare(`UPDATE people SET ${sql} WHERE id=?1`).bind(id).run());
    const warning = 'This profile is not active. Find out why first'; const birthday = 'No birthday is stored: make sure that this is an adult.';
    await set("identity_state='provisional',provisional_source='newcomer',auth_disabled_at='2026-01-01 00:00:00'");
    const hidden = await page(`${LIST}/${caseId}`);
    expect(hidden).not.toContain(warning); expect(hidden).not.toContain('>Inactive<'); expect(hidden).toContain(birthday); expect(hidden).toContain('You cannot take this decision back');
    await set("active=1,provisional_source='people_import',birthday='1980-01-01'");
    const before = await page(`${LIST}/${caseId}`); expect(before).not.toContain(warning); expect(before).not.toContain(birthday);
    const state = await shown(caseId); await set('active=0');
    const refused = await (await samePerson(caseId, id, state)).text();
    expect(refused).toContain('Nothing was changed'); expect(refused).toContain(warning); expect(refused).toContain('>Inactive<');
    expect(await stateOf(caseId)).toBe('open'); expect(await emails(email)).toEqual([]);
    expect((await samePerson(caseId, id)).status).toBe(303); expect(await stateOf(caseId)).toBe('approved');
  });

  it('names the campuses of the requests, the household manager, and where to remove rights', async () => {
    const campusId = 97_011; await withDb((db) => db.prepare("INSERT INTO campuses(id,slug,name) VALUES(?1,'signup-lake','Signup Lake') ON CONFLICT DO NOTHING").bind(campusId).run());
    const { id, email, caseId } = await waiting({ profile: ",'editor',0" });
    expect(await page(`${LIST}/${caseId}`)).toContain('under “Campus management”'); expect(await page(`${LIST}/${caseId}`)).not.toContain('Afterwards the person can sign in here');
    await withDb(async (db) => {
      await db.prepare('INSERT INTO households(id,name) VALUES(?1,\'Suite Family\')').bind(id).run();
      await db.prepare("INSERT INTO household_members(household_id,person_id,display_name,role,is_primary,is_owner) VALUES(?1,?1,'Known','adult',1,1)").bind(id).run();
      const begun = await beginSignup(db, vars, { campusId, email, displayName: 'Maria Muster', requestContext: identityTrustedRequestContext(new Headers({ 'CF-Connecting-IP': '198.18.8.1' }), 'signup-pages-lake') });
      await completeVerifiedSignup(db, vars, { campusId, operationId: begun.public.operationId, publicId: begun.delivery.publicId, code: begun.delivery.code });
    });
    const newest = (await get(`${LIST}/${caseId}`, await session())).headers.get('location') ?? `${LIST}/${caseId}`;
    const html = await page(newest);
    expect(html).toContain('Manages the household'); expect(html).toMatch(/Afterwards the person can sign in here: [^<]*Signup Lake/);
  });

  it('gives a new account and puts the address back', async () => {
    const { id, email, caseId } = await waiting({ profile: '' });
    expect((await decide(caseId, 'new_account', [id])).headers.get('location')).toContain('result=sent');
    expect(await withDb((db) => db.prepare('SELECT email FROM people WHERE id=?1').bind(id).first<string>('email'))).toMatch(/@identity\.invalid$/);
    expect(await page(`${LIST}/${caseId}`)).toContain('value="put_back"');
    expect((await decide(caseId, 'put_back')).status).toBe(303);
    expect(await withDb((db) => db.prepare('SELECT email FROM people WHERE id=?1').bind(id).first<string>('email'))).toBe(email);
    expect(await page(`${LIST}/${caseId}`)).toContain('Address put back');
    expect(await emails(email)).toHaveLength(2);
  });

  it('keeps an earlier registration out of My events of a new account, and staff see who has the address now', async () => {
    const { id, email, caseId } = await waiting({ profile: '' }); const event = 97_800;
    await withDb(async (db) => {
      await db.prepare("INSERT INTO reg_events(id,starts_at,price_cents,currency,active) VALUES(?1,'2036-06-01 00:00:00',0,'usd',1)").bind(event).run();
      for (const [registration, person] of [[event, null], [event + 1, id]]) await db.prepare(`INSERT INTO registrations(id,event_id,person_id,name,email,status,amount_cents,currency,submission_key,created_at)
        VALUES(?1,?2,?3,'Typed Name',?4,'confirmed',0,'usd',?5,'2026-01-05 10:00:00')`).bind(registration, event, person, email, `pages-${registration}`).run();
    });
    const hint = async () => { const html = await page(`/admin/registration/${event}`); expect(html).toContain('May be somebody you know'); return /href="\/admin\/people\/(\d+)"/.exec(html.slice(html.indexOf('May be somebody you know')))?.[1]; };
    await decide(caseId, 'new_account', [id]);
    const account = (await withDb((db) => db.prepare('SELECT id FROM people WHERE email=?1').bind(email).first<number>('id')))!;
    expect(account).not.toBe(id); expect(await hint()).toBe(String(account));
    const as = await session(account);
    for (const registration of [event, event + 1]) {
      expect(await page('/en/my/events', as)).not.toContain(`/en/my/events/${registration}"`);
      expect((await get(`/en/my/events/${registration}`, as)).status).toBe(404);
    }
    await decide(caseId, 'put_back');
    expect(await hint()).toBe(String(id));
    expect(await withDb((db) => db.prepare('SELECT email FROM people WHERE id=?1').bind(id).first<string>('email'))).toBe(email);
    expect(await page(`/admin/registration/${event}`)).not.toContain(`href="/admin/people/${account}"`);
  });

  it('says why a decision is refused and what staff can do', async () => {
    const { id, caseId } = await waiting({ profile: ",'admin',1" });
    const html = await page(`${LIST}/${caseId}`);
    expect(html).toContain('Not possible now'); expect(html).toContain('has admin or finance rights, perhaps in another campus');
    expect(html).not.toContain('value="same_person"'); expect(html).toContain('value="new_account"');
    expect(await (await decide(caseId, 'same_person', [id])).text()).toContain('has admin or finance rights');
    expect(await stateOf(caseId)).toBe('open');
  });

  it('asks for a recent confirmation of the administrator’s own address', async () => {
    const { id, caseId } = await waiting({ profile: '' }); const old = await session(1, 60);
    for (const headers of [old, { cookie: `${old.cookie}; c4c_campus=main` }]) {
      const html = await page(`${LIST}/${caseId}`, headers);
      expect(html).not.toContain('name="action" value='); expect(html).toContain('first confirm your own email address');
      const link = /href="(\/en\/reauth\?campus=[^"]+)"/.exec(html)?.[1];
      expect(link).toBeTruthy();
      // The page behind the link sends the code, also when All campuses is selected.
      const sent = await post(link!, '_action=begin', headers);
      expect(sent.status).toBe(200); expect(await sent.text()).toContain('name="public_id"');
    }
    const refused = await decide(caseId, 'same_person', [id], old);
    expect(await refused.text()).toContain('first confirm your own email address'); expect(await stateOf(caseId)).toBe('open');
  });

  it('shows a selected campus only its own requests', async () => {
    const campusId = 97_010;
    await withDb((db) => db.prepare("INSERT INTO campuses(id,slug,name) VALUES(?1,'signup-hill','Signup Hill') ON CONFLICT DO NOTHING").bind(campusId).run());
    const { email, caseId } = await waiting({ profile: '', campusId }); const { cookie } = await session();
    const main = { cookie: `${cookie}; c4c_campus=main` }; const hill = { cookie: `${cookie}; c4c_campus=signup-hill` };
    expect(await page(LIST, main)).not.toContain(email); expect((await get(`${LIST}/${caseId}`, main)).status).toBe(404);
    expect(await page(LIST, hill)).toContain(email);
    // The profile belongs to the other campus, so its name stays hidden and the page says what to select.
    const html = await page(`${LIST}/${caseId}`, hill);
    expect(html).not.toContain('Known &lt;b&gt;'); expect(html).toContain('Select “All campuses”');
  });
}
