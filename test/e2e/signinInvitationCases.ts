// Inviting somebody from their profile, the link in the email, and campus roles. Run against the built worker on D1
// (test/e2e) and PostgreSQL (test/e2e-pg). The rules are tested in test/support/signinInvitationSuite.ts. All people are made up.
import { env } from 'cloudflare:test';
import { afterAll, describe, expect, it, vi } from 'vitest';
import catalog from '../../config/capabilities.json';
import { savePerson } from '../../src/lib/adminDb';
import { CAMPUS_COOKIE, setCampusModules } from '../../src/lib/campusDb';
import { t } from '../../src/lib/i18n';
import { identityTrustedRequestContext } from '../../src/lib/identityAuth';
import { upsertContactPoint } from '../../src/lib/identityDb';
import { sendIdentityInvitation, sendIdentitySignupDecision } from '../../src/lib/identityNotify';
import { SESSION_COOKIE } from '../../src/lib/session';
import { sendSigninInvitation } from '../../src/lib/signinInvitation';
import { get, post } from './helpers';
import { decide, session, waiting, withDb } from './signupReviewCases';

const MAIL = { EMAIL_DEV_LOG: '1', APP_ORIGIN: 'https://church.example' };
const ERROR = t('en', 'auth.invite.error.title');
const ASK = t('en', 'auth.invite.confirm.title');
let sequence = 0;
const run = (sql: string, ...values: unknown[]) => withDb((db) => db.prepare(sql).bind(...values).run());
const number = (sql: string, ...values: unknown[]) => withDb(async (db) => Number(await db.prepare(sql).bind(...values).first('n')));
const mails = (kind: string, to: string) => number('SELECT COUNT(*) n FROM email_log WHERE kind=?1 AND to_email=?2', kind, to);
const openOnes = (id: number) => number("SELECT COUNT(*) n FROM identity_invitations WHERE person_id=?1 AND state='open'", id);

/** As staff add somebody under People. */
export async function person(name = "Maria O'Muster") {
  const email = `invited-${++sequence}@example.test`;
  const saved = await withDb((db) => savePerson(db, { id: null, firstName: '', lastName: '', displayName: name, email, phone: null, role: 'member', active: true,
    lang: null, birthday: null, address: null }, 'staff'));
  if (!saved.ok) throw new Error('not saved');
  return { id: saved.id, email };
}
type Who = { id: number; email: string };
export const change = async (who: Who, action: string, fields: Record<string, string> = {}, headers?: Record<string, string>) =>
  post(`/admin/people/${who.id}`, new URLSearchParams({ action, address: who.email, ...fields }).toString(), headers ?? await session());
export const invite = (who: Who, fields: Record<string, string> = { confirm: 'yes' }, headers?: Record<string, string>) => change(who, 'signin_invite', fields, headers);
async function profile(id: number, query = '', headers?: Record<string, string>) {
  const response = await get(`/admin/people/${id}${query}`, headers ?? await session()); const html = await response.text();
  expect(response.status).toBe(200); expect(html).not.toContain('admin.signinInvite.');
  return html;
}
/** What `send` writes into the email, from the log of the development mode. */
async function mailed(send: () => Promise<unknown>) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try { await send(); return log.mock.calls.map(([line]) => String(line)).find((line) => line.startsWith('[email dev-log]')) ?? ''; } finally { log.mockRestore(); }
}
const linkIn = (mail: string) => /https:\/\/church\.example(\/\S+)/.exec(mail)?.[1];
/** An invitation and the link in its email. */
export async function link(who: Who, campusId: number | null = null) {
  const time = Math.floor(Date.now() / 1000);
  const mail = await mailed(async () => {
    const sent = await withDb((db) => sendSigninInvitation(db, env as never, { personId: who.id, campusId, actorPersonId: 1, address: who.email, confirmed: true, householdIds: [],
      assurance: { schemaVersion: 2, sessionId: crypto.randomUUID(), authMethod: 'email_otp', authTime: time, stepUpTime: time },
      requestContext: identityTrustedRequestContext(new Headers({ 'CF-Connecting-IP': `198.18.60.${++sequence % 250}` }), `invite-pages-${sequence}`) },
    (delivery) => sendIdentityInvitation(MAIL, db, delivery, 'en', delivery.campusSlug)));
    expect(sent).toEqual({ status: 'sent' });
  });
  return linkIn(mail)!;
}
const text = async (path: string, headers = {}) => (await get(path, headers)).text();

export function signinInvitationCases() {
  it('sends, sends again and withdraws from the profile', async () => {
    const who = await person();
    const before = await profile(who.id);
    expect(before).toContain(`I am sure that ${who.email} belongs to Maria O&#39;Muster.`); expect(before).toContain('value="signin_invite"'); expect(before).not.toContain('value="signin_withdraw"');
    expect(await (await invite(who, {})).text()).toContain('Please tick every box'); expect(await openOnes(who.id)).toBe(0);
    const sent = await invite(who);
    expect([sent.status, sent.headers.get('location')]).toEqual([303, `/admin/people/${who.id}?invitation=sent#signin-invitation`]);
    const after = await profile(who.id, '?invitation=sent');
    for (const shown of ['The invitation was sent.', `sent an invitation to ${who.email} on`, 'Send again', 'the earlier link stops working', 'value="signin_withdraw"']) expect(after).toContain(shown);
    expect(await mails('identityInvitation', who.email)).toBe(1);
    expect((await invite(who)).status).toBe(303); expect(await openOnes(who.id)).toBe(1); expect(await mails('identityInvitation', who.email)).toBe(2);

    await run('UPDATE identity_invitations SET sent_at=NULL WHERE person_id=?1', who.id); expect(await profile(who.id)).toContain('It is not certain that the last invitation was sent');

    const old = /name="invitation" value="(\d+)"/.exec(after)![1];
    expect(await (await change(who, 'signin_withdraw', { invitation: old })).text()).toContain('Something has changed meanwhile'); expect(await openOnes(who.id)).toBe(1);
    const now = /name="invitation" value="(\d+)"/.exec(await profile(who.id))![1];
    expect((await change(who, 'signin_withdraw', { invitation: now })).headers.get('location')).toContain('invitation=withdrawn'); expect(await openOnes(who.id)).toBe(0);
    expect(await profile(who.id, '?invitation=withdrawn')).toContain('The invitation was withdrawn.');
  });

  it('only a super administrator with a recent confirmation can do it', async () => {
    const who = await person(); const admin = 97_950;
    await run("INSERT INTO people(id,display_name,email,role,active) VALUES(?1,'Campus Admin','campus-admin-97950@example.test','admin',1)", admin);
    await run(`INSERT INTO campus_memberships(campus_id,person_id,role,admin_areas) VALUES(1,?1,'admin','people')
      ON CONFLICT(campus_id,person_id) DO UPDATE SET role='admin',admin_areas='people'`, admin);
    const shown = await get(`/admin/people/${who.id}`, await session(admin));
    expect(shown.status).toBe(200); expect(await shown.text()).not.toContain('id="signin-invitation"');
    const actions = [['signin_invite', { confirm: 'yes' }], ['signin_withdraw', { invitation: '1' }], ['address_correct', { new_address: 'other@example.test' }]] as const;
    for (const [action, fields] of actions) expect((await change(who, action, fields, await session(admin))).status, action).toBe(403);
    const late = await session(1, 11); const page = await profile(who.id, '', late);
    expect(page).toContain('first confirm your own email address'); for (const [action] of actions) expect(page).not.toContain(`value="${action}"`);
    for (const [action, fields] of actions) expect(await (await change(who, action, fields, late)).text(), action).toContain('first confirm your own email address');
    expect(await openOnes(who.id)).toBe(0); expect(await number('SELECT COUNT(*) n FROM people WHERE id=?1 AND email=?2', who.id, who.email)).toBe(1);
  });

  it('says why somebody cannot be invited and what to do first', async () => {
    const who = await person();
    await run('UPDATE people SET finance=1 WHERE id=?1', who.id);
    const html = await profile(who.id);
    expect(html).toContain('or admin or finance rights'); expect(html).toContain('under “Campus management”'); expect(html).not.toContain('value="signin_invite"');
    expect(await (await invite(who)).text()).toContain('or admin or finance rights'); expect(await openOnes(who.id)).toBe(0);
    // Somebody who can sign in already has nothing of this on the page, and a form from an older page is answered.
    const ready = await person(); await post(await link(ready), ''); expect(await profile(ready.id)).not.toContain('id="signin-invitation"');
    expect(await (await invite(ready)).text()).toContain('has a confirmed address');
  });

  it('shows a household with the same address and asks about it', async () => {
    const who = await person(); const household = 97_960;
    await run("INSERT INTO households(id,name) VALUES(?1,'Muster <b>Family')", household);
    await withDb((db) => upsertContactPoint(db, { kind: 'email', value: who.email }));
    await run(`INSERT INTO household_contact_links(household_id,contact_point_id,source) SELECT ?1,id,'staff' FROM contact_points WHERE normalized_value=?2`, household, who.email);
    const html = await profile(who.id);
    expect(html).toContain('uses the same address: Muster &lt;b&gt;Family.'); expect(html).toContain(`name="household_shown" value="${household}"`);
    expect(await (await invite(who)).text()).toContain('Please tick every box'); expect(await openOnes(who.id)).toBe(0);
    expect((await invite(who, { confirm: 'yes', household: 'yes', household_shown: String(household) })).status).toBe(303);
  });

  it('names a workflow template that gives new tasks, whose page shows the person, and mentions tasks from before', async () => {
    const who = await person('Tessa Template'); const template = 97_962;
    const headers = await session(); headers.cookie += `; ${CAMPUS_COOKIE}=main`;
    expect(await profile(who.id)).not.toContain('had follow-up tasks before');
    await run("INSERT INTO workflow_templates(id,campus_id,name,steps_json,trigger_type,enabled,default_assignee_id) VALUES(?1,1,'Welcome Suite','[]','member_added',1,?2)", template, who.id);
    const html = await profile(who.id); expect(html).toContain('pause the template under “Workflows”'); expect(html).not.toContain('value="signin_invite"');
    expect(await text('/admin/workflows', headers)).toMatch(/Welcome Suite<\/p>[^]{0,200}Enabled[^]{0,60}Default assignee: Tessa Template/);
    expect((await post('/admin/workflows', `action=toggle&template_id=${template}&enabled=0`, headers)).status).toBe(303);
    expect(await profile(who.id)).toContain('value="signin_invite"');
    await run("INSERT INTO workflow_runs(id,campus_id,template_id,person_id,name,request_key,status) VALUES('suite-run',1,?1,1,'Suite Run','suite-run','completed')", template);
    await run(`INSERT INTO workflow_tasks(id,campus_id,run_id,step_index,title,assignee_id,due_at,next_reminder_at,status,notes)
      VALUES('suite-task',1,'suite-run',0,'Call',?1,'2036-01-01 00:00:00','2036-01-01 00:00:00','completed','made up')`, who.id);
    expect(await profile(who.id)).toMatch(/Tessa Template had follow-up tasks before\.[^<]*“My follow-up tasks”[^<]*notes\.<\/p>[^]{0,120}name="confirm"/);
    expect((await invite(who)).status).toBe(303);
  });

  it('opens the correction for an address that cannot get any email', async () => {
    const who = await person(); await run("UPDATE people SET email='not an address' WHERE id=?1", who.id); const email = `usable-${++sequence}@example.test`;
    const html = await profile(who.id); expect(html).toContain('no email address that could get the invitation'); expect(html).toMatch(/<details class="mt-5" open/);
    expect(/name="action" value="address_correct">\s*<input type="hidden" name="address" value(="")?>/.test(html)).toBe(true);
    expect((await change({ ...who, email: '' }, 'address_correct', { new_address: email })).headers.get('location')).toContain('invitation=corrected');
    expect(await profile(who.id)).toContain(`I am sure that ${email} belongs to`);
  });

  it('corrects a mistyped address, which ends the open invitation', async () => {
    const who = await person(); const old = await link(who); const taken = await person(); const next = `corrected-${++sequence}@example.test`;
    expect(await (await change(who, 'address_correct', { new_address: 'not an address' })).text()).toContain('Please enter a valid email address');
    expect(await (await change(who, 'address_correct', { new_address: taken.email })).text()).toContain('Somebody has this address already');
    expect((await change(who, 'address_correct', { new_address: next })).headers.get('location')).toContain('invitation=corrected');
    expect(await text(old)).toContain(ERROR); expect(await openOnes(who.id)).toBe(0);
    expect(await profile(who.id, '?invitation=corrected')).toContain(`I am sure that ${next} belongs to`);
    const signedIn = await post(await link({ id: who.id, email: next }), '');
    expect(signedIn.status).toBe(303);
  });

  it('a site without email says so and claims nothing', async () => {
    const who = await person(); const vars = env as unknown as Record<string, string>; const sink = vars.EMAIL_E2E_SINK;
    vars.EMAIL_E2E_SINK = '';
    try {
      const html = await profile(who.id);
      expect(html).toContain('This site cannot send invitations yet'); expect(html).not.toContain('value="signin_invite"');
      const refused = await invite(who); const answer = await refused.text();
      expect(refused.status).toBe(200); expect(answer).toContain('This site cannot send invitations yet'); expect(answer).not.toContain('The invitation was sent.');
      expect(await openOnes(who.id)).toBe(0); expect(await mails('identityInvitation', who.email)).toBe(0);
    } finally { vars.EMAIL_E2E_SINK = sink; }
  });

  it('the link asks first, works once and signs the person in as an ordinary member', async () => {
    const who = await person(); const path = await link(who);
    expect(path).toMatch(/^\/auth\/invite\/[0-9a-f-]{36}\.[\w-]+\?campus=main$/);
    // Opening it, also twice, for somebody else who is signed in, or with another campus remembered, changes nothing.
    for (const headers of [{}, { cookie: `${CAMPUS_COOKIE}=gone` }, await session(3)]) {
      const page = await get(path, headers);
      expect([page.status, page.headers.get('cache-control'), page.headers.get('referrer-policy'), page.headers.get('set-cookie')]).toEqual([200, 'no-store', 'strict-origin', null]);
      const html = await page.text(); expect(html).toContain(ASK); for (const hidden of [who.email, "Maria O'Muster"]) expect(html).not.toContain(hidden);
    }
    expect(await openOnes(who.id)).toBe(1); expect(await number('SELECT COUNT(*) n FROM verified_contact_owners WHERE person_id=?1', who.id)).toBe(0);

    const done = await post(path, '');
    expect([done.status, done.headers.get('location')]).toEqual([303, '/en/my/opportunities']);
    const cookie = new RegExp(`${SESSION_COOKIE}=[^;]+`).exec(done.headers.get('set-cookie') ?? '')![0];
    expect((await get(done.headers.get('location')!, { cookie })).status).toBe(200);
    expect((await get('/admin', { cookie })).status).toBe(403);
    for (const again of [await get(path), await post(path, '')]) { expect([again.status, again.headers.get('set-cookie')]).toEqual([200, null]); expect(await again.text()).toContain(ERROR); }
    expect(await profile(who.id)).toContain(who.email);
  });

  it('gives every link that does not work the same answer', async () => {
    const earlier = await person(); const replaced = await link(earlier); await run('DELETE FROM identity_rate_limits'); const newest = await link(earlier);
    const expired = await person(); const late = await link(expired); await run("UPDATE identity_invitations SET expires_at='2020-01-01 00:00:00' WHERE person_id=?1", expired.id);
    const rights = await person(); const promoted = await link(rights); await run("UPDATE people SET role='admin' WHERE id=?1", rights.id);
    const moved = await person(); const closed = 97_969; await run("INSERT INTO campuses(id,slug,name) VALUES(?1,'invite-closed','Invite Closed')", closed);
    await run('INSERT INTO campus_memberships(campus_id,person_id) VALUES(?1,?2)', closed, moved.id);
    const shut = await link(moved, closed); expect(shut).toContain('campus=invite-closed'); expect(await text(shut)).toContain(ASK);
    await run('UPDATE campuses SET active=0 WHERE id=?1', closed);
    const page = await profile(moved.id); expect(page).toContain('does not work at the moment'); expect(page).not.toContain('the earlier link stops working');
    const links = [replaced, late, promoted, newest.replace(/\?.*/, ''), newest.replace('campus=main', 'campus=gone'), newest.replace(/\.[\w-]+/, '.aaaaaaaaaaaaaaaaaaaaaaaa'), '/auth/invite/unknown?campus=main', shut];
    const answers = new Set<string>();
    for (const path of links) for (const response of [await get(path), await post(path, '')]) {
      expect(response.headers.get('set-cookie'), path).toBeNull();
      const html = await response.text();
      expect(response.status, path).toBe(200); expect(html, path).toContain(ERROR); answers.add(/<main[\s\S]*<\/main>/.exec(html)![0]);
      expect(html).not.toContain(ASK);
    }
    expect(answers.size).toBe(1);
    // Also for somebody who is signed in, or whose browser remembers a campus.
    for (const path of [replaced, shut, newest.replace('campus=main', 'campus=gone')]) for (const headers of [await session(3), { cookie: `${CAMPUS_COOKIE}=gone` }]) {
      const response = await get(path, headers); expect(response.status, path).toBe(200); expect(await response.text(), path).toContain(ERROR);
    }
    expect(await text(newest)).toContain(ASK);
  });

  it('campus roles need the same recent confirmation as the roles in a profile', async () => {
    const who = await person(); const late = await session(1, 11);
    const body = `action=membership&campusId=1&personId=${who.id}&role=editor&active=on`;
    const stored = () => number("SELECT COUNT(*) n FROM campus_memberships WHERE person_id=?1 AND role='editor'", who.id);
    const before = await text('/admin/campuses?campusId=1', late);
    expect(before).toContain('To change who belongs to a campus and with which role, first confirm'); expect(before).not.toContain('value="membership"');
    const refused = await post('/admin/campuses', body, late); expect(refused.status).toBe(403); expect(await stored()).toBe(0);
    expect(await text('/admin/campuses?campusId=1', await session())).toContain('value="membership"');
    expect((await post('/admin/campuses', body, await session())).headers.get('location')).toContain('saved=membership'); expect(await stored()).toBe(1);
  });

  describe('every preset without Groups', () => {
    const ids: number[] = [];
    // The files share one PostgreSQL database, and others expect a single open campus.
    afterAll(() => run(`UPDATE campuses SET active=0 WHERE id IN (${ids.join(',')})`));

    it.each(Object.entries(catalog.presets))('%s: an invitation leads to a page that opens, and so does "Please sign up again"', async (name, preset) => {
      const campusId = 97_970 + ids.length; ids.push(campusId); const slug = `invite-${name}`;
      const modules = new Set<string>(preset.modules.filter((key) => key !== 'groups'));
      await run('INSERT INTO campuses(id,slug,name) VALUES(?1,?2,?3)', campusId, slug, `Invite ${name}`);
      await withDb((db) => setCampusModules(db, campusId, modules));
      const who = await person(); await run('INSERT INTO campus_memberships(campus_id,person_id) VALUES(?1,?2)', campusId, who.id);
      const done = await post(await link(who, campusId), '');
      const landing = done.headers.get('location')!;
      expect([done.status, landing]).toEqual([303, `/en/${modules.has('portal') ? 'my/opportunities' : modules.has('serve') ? 'my' : 'profile'}?campus=${slug}`]);
      const cookie = new RegExp(`${SESSION_COOKIE}=[^;]+`).exec(done.headers.get('set-cookie') ?? '')![0];
      expect((await get(landing, { cookie })).status).toBe(200);

      const mail = await mailed(() => withDb((db) => sendIdentitySignupDecision(MAIL, db, { to: who.email, locale: 'en', notice: 'again', campusSlug: slug, modules })));
      const again = linkIn(mail);
      if (modules.has('serve')) { expect(again).toBe(`/en/serve/apply?campus=${slug}`); expect((await get(again!)).status).toBe(200); }
      else { expect(again).toBeUndefined(); expect(mail).toContain('contact the church office'); }
      expect((await get(`/en/signup?campus=${slug}`)).status).toBe(404); // why the email does not name it
    });

    it('the page "Sign-ups to check" passes the features of the campus to this email', async () => {
      const campusId = 97_990; ids.push(campusId); await run("INSERT INTO campuses(id,slug,name) VALUES(?1,'invite-decision','Invite Decision')", campusId);
      const everything = new Set<string>(Object.values(catalog.presets).flatMap((preset) => preset.modules));
      const vars = env as unknown as Record<string, unknown>; const before = { sink: vars.EMAIL_E2E_SINK, email: vars.EMAIL, from: vars.EMAIL_FROM };
      try {
        for (const [off, kept, closed] of [[[], '/signup?campus=invite-decision'], [['groups'], '/serve/apply?campus=invite-decision'], [[], 'contact the church office', true]] as const) {
          await withDb((db) => setCampusModules(db, campusId, new Set([...everything].filter((key) => !(off as readonly string[]).includes(key)))));
          const { id, email, caseId } = await waiting({ profile: '', campusId });
          await run('UPDATE people SET email=?1 WHERE id=?2', `other-${email}`, id);
          if (closed) await run('UPDATE campuses SET active=0 WHERE id=?1', campusId);
          const sent: string[] = []; Object.assign(vars, { EMAIL_E2E_SINK: '', EMAIL_FROM: 'church@example.test',
            EMAIL: { send: async (mail: { raw: ReadableStream }) => { sent.push(await new Response(mail.raw).text()); } } });
          const done = await decide(caseId, 'sign_up_again'); Object.assign(vars, { EMAIL_E2E_SINK: before.sink, EMAIL: before.email, EMAIL_FROM: before.from });
          expect(done.headers.get('location')).toContain('result=sent'); expect(sent).toHaveLength(1);
          const mail = [...sent[0].matchAll(/base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/g)].map((part) => atob(part[1].replace(/\s/g, ''))).join('\n');
          expect(mail).toContain(kept); if (closed) expect(mail).not.toContain('invite-decision');
        }
      } finally { Object.assign(vars, { EMAIL_E2E_SINK: before.sink, EMAIL: before.email, EMAIL_FROM: before.from }); }
    });
  });
}
