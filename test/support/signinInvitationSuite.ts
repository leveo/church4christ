// Invitations to sign in from a profile (src/lib/signinInvitation.ts).
// Runs unchanged on D1 (test/signinInvitation.test.ts) and PostgreSQL (test/pg/signinInvitation.test.ts). All people are made up.
import { describe, expect, it, vi } from 'vitest';
import { getPerson, savePerson, setPersonFlags, softDeletePerson } from '../../src/lib/adminDb';
import type { AppDb } from '../../src/lib/appDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { loadSessionUser } from '../../src/lib/currentUser';
import { createHousehold, linkPersonToHousehold } from '../../src/lib/householdDb';
import { beginRecovery, beginSignin, beginSignup, completeRecoveryRequest, completeSigninLink, completeVerifiedSignup } from '../../src/lib/identityAccount';
import { beginRegistrationContinuation, completeRegistrationContinuation } from '../../src/lib/identityBusinessContinuation';
import { identityTrustedRequestContext } from '../../src/lib/identityAuth';
import {
  confirmSigninInvitation, correctProfileAddress, getSigninInvitation, peekSigninInvitation, sendSigninInvitation, withdrawSigninInvitation,
  type InvitationDelivery,
} from '../../src/lib/signinInvitation';
import { decideSignupReview, getSignupReview, putBackSignupAddress } from '../../src/lib/signupReview';
import { listWorkflowTemplates } from '../../src/lib/workflowDb';

const vars = {
  IDENTITY_VERIFICATION_SECRET: 'invitation-suite-verification-secret-at-least-thirty-two-characters',
  IDENTITY_RECOVERY_KEY_SECRET: 'invitation-suite-recovery-key-secret-at-least-thirty-two-characters', IDENTITY_RECOVERY_KEY_ID: 'v1',
};
const SOURCE = { IDENTITY_SOURCE_KEY_SECRET: 'invitation-suite-stable-source-secret-at-least-thirty-two-characters', IDENTITY_SOURCE_KEY_ID: 'v1' };
const NOW = 2_000_000_000;
const recent = { schemaVersion: 2 as const, sessionId: crypto.randomUUID(), authMethod: 'email_otp' as const, authTime: NOW - 5, stepUpTime: NOW - 5 };
const CHILD = `${new Date().getFullYear() - 10}-01-01`;

type Who = { id: number; email: string };
/** What the PostgreSQL file uses for its tests with two connections. */
export type InvitationTools = Readonly<{
  person: () => Promise<Who>; contactOf: (email: string) => Promise<number>; next: () => number; peek: (link: InvitationLink) => Promise<boolean>;
  send: (who: Who, through?: AppDb) => Promise<{ status: string; reason?: string }>;
  invited: () => Promise<Who & { link: InvitationLink }>;
  confirm: (link: InvitationLink) => Promise<{ personId: number } | null>;
  stateOf: (publicId: string) => Promise<{ state: string; reason: string | null } | null>;
  owners: (personId: number) => Promise<number | null>;
}>;
export type InvitationLink = { publicId: string; token: string; campusId: number };

export function signinInvitationSuite(openDb: () => AppDb, more?: (tools: InvitationTools) => void): void {
  const db: AppDb = {
    get supportsRowLocks() { return openDb().supportsRowLocks; },
    prepare: (sql) => openDb().prepare(sql), batch: (statements) => openDb().batch(statements),
  };
  let sequence = 960_000;
  const next = () => ++sequence;
  const address = (label: string) => `${label}-${next()}@example.test`;
  const context = () => identityTrustedRequestContext(
    new Headers({ 'CF-Connecting-IP': `198.19.${100 + Math.floor(next() / 240) % 100}.${sequence % 240 + 1}` }), `invitation-suite-${sequence}`);
  const run = (sql: string, ...values: unknown[]) => db.prepare(sql).bind(...values).run();
  const value = (sql: string, ...values: unknown[]) => db.prepare(sql).bind(...values).first<number>('n');
  const laterOn = () => run('DELETE FROM identity_rate_limits');

  async function administrator() {
    const id = next();
    await run("INSERT INTO people(id,display_name,email,role,super_admin,active) VALUES(?1,'Suite Admin',?2,'admin',1,1)", id, `admin-${id}@example.test`);
    return id;
  }
  /** As staff add somebody under People. */
  async function person(email = address('invited')) {
    const saved = await savePerson(db, { id: null, firstName: '', lastName: '', displayName: 'Maria Muster', email, phone: null, role: 'member', active: true,
      lang: null, birthday: null, address: null }, 'staff');
    if (!saved.ok) throw new Error('not saved');
    return { id: saved.id, email };
  }
  async function campus() {
    const id = next(); await run('INSERT INTO campuses(id,slug,name) VALUES(?1,?2,?3)', id, `invite-${id}`, `Invite ${id}`); return id;
  }
  const joins = (campusId: number, personId: number) => run('INSERT INTO campus_memberships(campus_id,person_id,active) VALUES(?1,?2,1)', campusId, personId);
  const contactOf = async (email: string) => (await value("SELECT id n FROM contact_points WHERE kind='email' AND normalized_value=?1", email))!;

  type Options = { actor?: number; campusId?: number | null; households?: number[]; through?: AppDb; address?: string; confirmed?: boolean; fails?: boolean; stepUp?: boolean; limited?: boolean; throws?: boolean };
  async function send(who: { id: number; email: string }, options: Options = {}) {
    if (!options.limited) await laterOn();
    let delivery: InvitationDelivery | null = null;
    const result = await sendSigninInvitation(options.through ?? db, vars, { personId: who.id, campusId: options.campusId ?? null, actorPersonId: options.actor ?? await administrator(),
      assurance: options.stepUp === false ? { ...recent, stepUpTime: NOW - 700 } : recent, nowEpochSeconds: NOW, address: options.address ?? who.email, confirmed: options.confirmed ?? true,
      householdIds: options.households ?? [], requestContext: context() }, async (mail) => { delivery = mail; if (options.throws) throw new Error('suite'); return !options.fails; });
    return { result, delivery: delivery as InvitationDelivery | null };
  }
  type Link = { publicId: string; token: string; campusId: number };
  async function invited(options: Options & { who?: { id: number; email: string } } = {}) {
    const who = options.who ?? await person(); const actor = options.actor ?? await administrator();
    const { result, delivery } = await send(who, { ...options, actor });
    expect(result).toEqual({ status: 'sent' });
    const campusId = (await value('SELECT campus_id n FROM identity_invitations WHERE public_id=?1', delivery!.publicId))!;
    return { ...who, actor, link: { publicId: delivery!.publicId, token: delivery!.token, campusId } as Link, delivery: delivery! };
  }
  const peek = (link: Link) => peekSigninInvitation(db, vars, link);
  const confirm = (link: Link, through: AppDb = db) => confirmSigninInvitation(through, vars, link);
  const withdraw = async (personId: number, actor: number, through: AppDb = db) => withdrawSigninInvitation(through, { personId, campusId: null, actorPersonId: actor, assurance: recent,
    nowEpochSeconds: NOW, invitationId: (await getSigninInvitation(db, { personId, campusId: null }))?.open?.id ?? 0 });
  const stateOf = (publicId: string) => db.prepare('SELECT state,close_reason reason FROM identity_invitations WHERE public_id=?1').bind(publicId).first<{ state: string; reason: string | null }>();
  const owners = (personId: number) => value('SELECT count(*) n FROM verified_contact_owners WHERE person_id=?1', personId);
  async function signsIn(email: string, campusId = 1) {
    await laterOn();
    const { delivery } = await beginSignin(db, vars, { campusId, email, requestContext: context() });
    if (!delivery) return null;
    const result = await completeSigninLink(db, vars, { campusId, publicId: delivery.publicId, token: delivery.token });
    return result.status === 'authenticated' ? result.personId : null;
  }
  async function signUp(email: string) {
    await laterOn();
    const begun = await beginSignup(db, vars, { campusId: 1, email, displayName: 'Maria Muster', requestContext: context() });
    return completeVerifiedSignup(db, vars, { campusId: 1, operationId: begun.public.operationId, publicId: begun.delivery.publicId, code: begun.delivery.code });
  }
  /** Does something between the checks and the write. Only the write has an audit entry. */
  const between = (change: () => Promise<unknown>): AppDb => {
    let writing = false; let done = false;
    return { get supportsRowLocks() { return db.supportsRowLocks; },
      prepare: (sql) => { writing ||= sql.includes('INSERT INTO identity_audit_events') && sql.includes('CASE WHEN'); return db.prepare(sql); },
      batch: async (statements) => { if (writing && !done) { done = true; await change(); } return db.batch(statements); } };
  };
  /** The link does not work, and nobody got an account. */
  async function isNeutral(personId: number, link: Link) {
    expect(await peek(link)).toBe(false); expect(await confirm(link)).toBeNull();
    expect(await owners(personId)).toBe(0);
  }

  more?.({ person, contactOf, next, peek, send: async (who, through) => (await send(who, through ? { through } : {})).result, invited, confirm, stateOf, owners });

  describe('the way from the profile to the first sign-in', () => {
    it('leaves the same account as a sign-up does', async () => {
      const before = await invited();
      await run("UPDATE identity_person_canonical_keys SET is_current=0 WHERE person_id=?1", before.id);
      const epoch = (await value('SELECT session_epoch n FROM people WHERE id=?1', before.id))!;
      // A session from before the confirmation ends with it.
      expect(await confirm(before.link)).toEqual({ personId: before.id, sessionEpoch: epoch + 1 });
      expect(await value('SELECT session_epoch n FROM people WHERE id=?1', before.id)).toBe(epoch + 1);
      const rows = async (who: { id: number; email: string }) => {
        const contact = await contactOf(who.email);
        const all = async (sql: string, ...values: unknown[]) => JSON.parse(JSON.stringify((await db.prepare(sql).bind(...values).all()).results)) as unknown[];
        return {
          person: await all('SELECT role,finance,super_admin,admin_areas,active,identity_state,auth_disabled_at,provisional_source,deleted_at FROM people WHERE id=?1', who.id),
          owner: await all("SELECT CASE WHEN person_id=?1 THEN 'self' END person,verification_method FROM verified_contact_owners WHERE contact_point_id=?2", who.id, contact),
          claims: await all("SELECT generation,expected_person_id,CASE WHEN resulting_person_id=?1 THEN 'self' END result,operation FROM contact_owner_mutation_claims WHERE contact_point_id=?2", who.id, contact),
          events: await all("SELECT CASE WHEN person_id=?1 THEN 'self' END person,previous_person_id,event_type,actor_person_id FROM contact_ownership_events WHERE contact_point_id=?2", who.id, contact),
          links: await all("SELECT CASE WHEN contact_point_id=?2 THEN 'own' END contact,kind,is_primary,notification_enabled,ended_at FROM person_contact_links WHERE person_id=?1 AND ended_at IS NULL", who.id, contact),
          index: await all("SELECT is_current,CASE WHEN legacy_email_key=?2 THEN 'own' END address FROM identity_person_canonical_keys WHERE person_id=?1", who.id, who.email),
          memberships: await all('SELECT campus_id,role,finance,admin_areas,active FROM campus_memberships WHERE person_id=?1', who.id),
        };
      };
      // Before the sign-up, which brings the index up to date for everybody.
      const own = await rows(before);
      const email = address('signed-up'); const account = await signUp(email); if (account.status !== 'authenticated') throw new Error(account.status);
      expect(own).toEqual(await rows({ id: account.personId, email }));
      for (const [name, list] of Object.entries(own)) expect(list, name).toHaveLength(1);
    });

    it('lets a person whom staff added sign in, as an ordinary member', async () => {
      const who = await person(); expect(await signsIn(who.email)).toBeNull();
      const { link, delivery } = await invited({ who });
      expect(delivery).toMatchObject({ to: who.email, lang: null });
      expect((await getSigninInvitation(db, { personId: who.id, campusId: null }))?.open).toMatchObject({ sent: true, expired: false, invitedBy: 'Suite Admin' });
      const done = await confirm(link);
      expect(done).toMatchObject({ personId: who.id });
      expect(await loadSessionUser(db, who.id, done!.sessionEpoch)).toMatchObject({ id: who.id, role: 'member', isSuperAdmin: false });
      expect(await signsIn(who.email)).toBe(who.id);
      expect(await db.prepare('SELECT identity_state,auth_disabled_at,provisional_source,active,role,super_admin,admin_areas FROM people WHERE id=?1').bind(who.id).first())
        .toEqual({ identity_state: 'active', auth_disabled_at: null, provisional_source: null, active: 1, role: 'member', super_admin: 0, admin_areas: '' });
      expect(await value("SELECT count(*) n FROM identity_audit_events WHERE subject_person_id=?1 AND event_type LIKE 'signin_invitation_%'", who.id)).toBe(2);
      // Rights come after that, as for everybody with an account.
      await setPersonFlags(db, who.id, { role: 'admin', adminAreas: ['people'] });
      expect(await signsIn(who.email)).toBe(who.id);
    });

    it('changes nothing when the link is opened', async () => {
      const { id, link } = await invited();
      const snapshot = async () => JSON.stringify(await Promise.all([db.prepare('SELECT * FROM people WHERE id=?1').bind(id).first(),
        db.prepare('SELECT * FROM identity_invitations WHERE person_id=?1').bind(id).first(), db.prepare('SELECT count(*) n FROM identity_audit_events').first(),
        db.prepare('SELECT count(*) n FROM identity_rate_limits').first()]));
      const before = await snapshot();
      for (let count = 0; count < 3; count++) expect(await peek(link)).toBe(true);
      expect(await snapshot()).toBe(before); expect(await owners(id)).toBe(0);
    });

    it('works once, and two presses at the same moment confirm it once', async () => {
      const { id, link } = await invited();
      const results = await Promise.all([confirm(link), confirm(link)]);
      expect(results.filter(Boolean)).toHaveLength(1); expect(await owners(id)).toBe(1);
      expect(await confirm(link)).toBeNull(); expect(await peek(link)).toBe(false);
      expect(await value("SELECT count(*) n FROM identity_audit_events WHERE subject_person_id=?1 AND event_type='signin_invitation_confirmed'", id)).toBe(1);
    });

    it('works for seven days', async () => {
      const { id, link } = await invited();
      const days = (Date.parse(`${(await db.prepare('SELECT expires_at FROM identity_invitations WHERE public_id=?1').bind(link.publicId).first<string>('expires_at'))!.replace(' ', 'T')}Z`) - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(6.99); expect(days).toBeLessThan(7.01);
      await run("UPDATE identity_invitations SET expires_at='2026-01-01 00:00:00' WHERE public_id=?1", link.publicId);
      expect((await getSigninInvitation(db, { personId: id, campusId: null }))?.open).toMatchObject({ expired: true });
      await isNeutral(id, link);
    });

    it('takes only its own token and campus', async () => {
      const first = await invited(); const second = await invited();
      for (const link of [{ ...first.link, token: second.link.token }, { ...first.link, campusId: await campus() }, { ...first.link, publicId: crypto.randomUUID() }]) await isNeutral(first.id, link);
      expect(await confirm(first.link)).toMatchObject({ personId: first.id });
    });

    it('replaces the earlier link when it is sent again', async () => {
      const first = await invited(); const again = await invited({ who: first });
      expect(await stateOf(first.link.publicId)).toEqual({ state: 'closed', reason: 'replaced' });
      await isNeutral(first.id, first.link); expect(await confirm(again.link)).toMatchObject({ personId: first.id });
    });

    it('uses the selected campus of the person, otherwise another open one of theirs', async () => {
      const who = await person(); const [selected, closed] = [await campus(), await campus()];
      await joins(selected, who.id); await joins(closed, who.id); await run('UPDATE campuses SET active=0 WHERE id=?1', closed);
      expect((await invited({ who, campusId: selected })).link.campusId).toBe(selected);
      const other = await invited({ who, campusId: closed }); expect(other.link.campusId).toBe(1);
      expect(await confirm(other.link)).not.toBeNull(); expect(await signsIn(who.email, selected)).toBe(who.id);
    });
  });

  describe('sending', () => {
    it('needs a super administrator with a recent confirmation', async () => {
      const who = await person(); const actor = await administrator();
      expect((await send(who, { actor, stepUp: false })).result).toEqual({ status: 'step_up_required' });
      for (const change of ['super_admin=0', "role='member'", 'active=0']) { const weak = await administrator(); await run(`UPDATE people SET ${change} WHERE id=?1`, weak);
        expect((await send(who, { actor: weak })).result).toEqual({ status: 'step_up_required' }); }
      const late = await administrator();
      const taken = await send(who, { actor: late, through: between(() => run('UPDATE people SET super_admin=0 WHERE id=?1', late)) });
      expect(taken.result).toEqual({ status: 'refused', reason: 'changed' }); expect(taken.delivery).toBeNull();
      const { actor: sender, link } = await invited({ who });
      const stale = { personId: who.id, campusId: null, actorPersonId: sender, assurance: { ...recent, stepUpTime: NOW - 700 }, nowEpochSeconds: NOW, invitationId: 1 };
      expect(await withdrawSigninInvitation(db, stale)).toEqual({ status: 'step_up_required' });
      expect(await correctProfileAddress(db, { ...stale, address: who.email, newAddress: address('new') })).toEqual({ status: 'step_up_required' });
      expect(await peek(link)).toBe(true);
    });

    it('needs the confirmation and the address that the page showed', async () => {
      const who = await person();
      expect((await send(who, { confirmed: false })).result).toEqual({ status: 'refused', reason: 'confirm' });
      expect((await send(who, { address: 'other@example.test' })).result).toEqual({ status: 'refused', reason: 'changed' });
      expect(await value('SELECT count(*) n FROM identity_invitations WHERE person_id=?1', who.id)).toBe(0);
    });

    it('leaves no open invitation when the email could not be sent, and none before it either', async () => {
      const first = await invited(); const { result, delivery } = await send(first, { fails: true });
      expect(result).toEqual({ status: 'not_sent' });
      await isNeutral(first.id, { ...first.link, publicId: delivery!.publicId, token: delivery!.token }); await isNeutral(first.id, first.link);
      expect((await getSigninInvitation(db, { personId: first.id, campusId: null }))?.open).toBeNull();
    });

    it('is limited for an address, and a refused one leaves the link before it alone', async () => {
      const who = await person(); await laterOn(); const sent = [];
      for (let count = 0; count < 4; count++) sent.push((await send(who, { limited: true })));
      expect(sent.map((item) => item.result.status === 'refused' ? item.result.reason : item.result.status)).toEqual(['sent', 'sent', 'sent', 'too_many']);
      expect(await peek({ publicId: sent[2].delivery!.publicId, token: sent[2].delivery!.token, campusId: 1 })).toBe(true);
    });

    it('leaves one open invitation when two administrators send at the same moment', async () => {
      const who = await person(); await laterOn();
      const both = await Promise.all([send(who, { limited: true }), send(who, { limited: true })]);
      const works = await Promise.all(both.map((item) => item.delivery ? peek({ publicId: item.delivery.publicId, token: item.delivery.token, campusId: 1 }) : false));
      expect(works.filter(Boolean)).toHaveLength(1);
      expect(await value("SELECT count(*) n FROM identity_invitations WHERE person_id=?1 AND state='open'", who.id)).toBe(1);
    });
  });

  it('first finishes the index of addresses after a large import, and goes on with the next try', async () => {
    const who = await person(); const first = sequence; sequence += 1100;
    for (let from = first + 1; from <= sequence; from += 100) await db.batch(Array.from({ length: 100 }, (_, n) =>
      db.prepare("INSERT INTO people(id,display_name,email) VALUES(?1,'Imported',?2)").bind(from + n, `imported-${from + n}@example.test`)));
    await run('UPDATE identity_person_canonical_keys SET is_current=0 WHERE person_id BETWEEN ?1 AND ?2', first + 1, sequence);
    expect((await send(who)).result).toEqual({ status: 'refused', reason: 'changed' });
    expect(await value('SELECT count(*) n FROM identity_person_canonical_keys WHERE is_current=0')).toBeLessThan(1100);
    expect((await send(who)).result).toEqual({ status: 'sent' });
  });

  it('ends the invitation when the email fails with an error', async () => {
    const who = await person(); const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try { expect((await send(who, { throws: true })).result).toEqual({ status: 'not_sent' }); } finally { error.mockRestore(); }
    expect((await getSigninInvitation(db, { personId: who.id, campusId: null }))?.open).toBeNull();
  });

  it('lets somebody confirm whose address is stored with capitals and spaces', async () => {
    const who = await person(); await run('UPDATE people SET email=?1 WHERE id=?2', ` ${who.email.toUpperCase()} `, who.id);
    expect(await confirm((await invited({ who })).link)).toMatchObject({ personId: who.id }); expect(await signsIn(who.email)).toBe(who.id);
  });

  it('does not confirm when the seven days end while the write waits', async () => {
    const { id, link } = await invited();
    await run('UPDATE identity_invitations SET expires_at=?1 WHERE public_id=?2', new Date(Date.now() + 2_000).toISOString().slice(0, 19).replace('T', ' '), link.publicId);
    expect(await confirm(link, between(() => new Promise((resolve) => setTimeout(resolve, 2_500))))).toBeNull();
    expect(await owners(id)).toBe(0); expect(await stateOf(link.publicId)).toMatchObject({ state: 'open' });
    expect(await value("SELECT count(*) n FROM identity_audit_events WHERE subject_person_id=?1 AND event_type='signin_invitation_confirmed'", id)).toBe(0);
  });

  describe('the page says whether the link still works', () => {
    const works = async (id: number) => (await getSigninInvitation(db, { personId: id, campusId: null }))?.open?.works;
    it.each<[string, (sent: { id: number; actor: number; campusId: number }) => Promise<unknown>, (sent: { id: number; actor: number; campusId: number }) => Promise<unknown>]>([
      ['a role', ({ id }) => run("UPDATE people SET role='editor' WHERE id=?1", id), ({ id }) => run("UPDATE people SET role='member' WHERE id=?1", id)],
      ['a sender who is no super administrator any more', ({ actor }) => run('UPDATE people SET super_admin=0 WHERE id=?1', actor), ({ actor }) => run('UPDATE people SET super_admin=1 WHERE id=?1', actor)],
      ['a closed campus', ({ campusId }) => run('UPDATE campuses SET active=0 WHERE id=?1', campusId), ({ campusId }) => run('UPDATE campuses SET active=1 WHERE id=?1', campusId)],
    ])('%s', async (_name, change, undo) => {
      const who = await person(); const campusId = await campus(); await joins(campusId, who.id);
      const { id, actor, link } = await invited({ who, campusId }); expect(link.campusId).toBe(campusId); expect(await works(id)).toBe(true);
      const sent = { id, actor, campusId }; await change(sent); expect(await works(id)).toBe(false); await isNeutral(id, link);
      await undo(sent); expect(await works(id)).toBe(true); expect(await confirm(link)).toMatchObject({ personId: id });
      await run('UPDATE campuses SET active=0 WHERE id=?1', campusId);
    });
  });

  describe('the household of the person', () => {
    const household = (id: number) => createHousehold(db, { name: 'Own Family', address: null, phone: null }, id);
    it('is shown when somebody else belongs to it, and has to be confirmed', async () => {
      const who = await person(); const own = await household(who.id);
      expect((await getSigninInvitation(db, { personId: who.id, campusId: null }))?.households).toEqual([]);
      const other = await person(); await linkPersonToHousehold(db, own, other.id);
      for (const id of [who.id, other.id]) expect((await getSigninInvitation(db, { personId: id, campusId: null }))?.households).toEqual([{ id: own, name: 'Own Family' }]);
      expect((await send(who)).result).toEqual({ status: 'refused', reason: 'confirm_household' });
      expect(await confirm((await invited({ who, households: [own] })).link)).toMatchObject({ personId: who.id });
    });
    it('stops the link when somebody joined it after the administrator looked', async () => {
      const { id, link } = await invited(); const own = await household(id); expect(await peek(link)).toBe(true);
      await linkPersonToHousehold(db, own, (await person()).id); await isNeutral(id, link);
    });
    it('is not asked about when it was deleted', async () => {
      const who = await person(); const own = await household(who.id); await linkPersonToHousehold(db, own, (await person()).id);
      await run("UPDATE households SET deleted_at='2026-01-01 00:00:00' WHERE id=?1", own);
      expect((await send(who)).result).toEqual({ status: 'sent' });
    });
  });

  describe('a household with the same address', () => {
    async function household(email: string, name = 'Muster Family') {
      const id = next(); await run('INSERT INTO households(id,name) VALUES(?1,?2)', id, name);
      await run("INSERT INTO household_contact_links(campus_id,household_id,contact_point_id,source) VALUES(1,?1,?2,'suite')", id, await contactOf(email)); return id;
    }
    it('is shown and has to be confirmed', async () => {
      const who = await person(); const id = await household(who.email);
      expect(await getSigninInvitation(db, { personId: who.id, campusId: null })).toMatchObject({ blocks: [], households: [{ id, name: 'Muster Family' }] });
      expect((await send(who)).result).toEqual({ status: 'refused', reason: 'confirm_household' });
      expect(await confirm((await invited({ who, households: [id] })).link)).toMatchObject({ personId: who.id });
    });
    it('stops the link, or the sending, when it was added after the administrator looked', async () => {
      const { id, email, link } = await invited(); await household(email); await isNeutral(id, link);
      const who = await person(); const late = await send(who, { through: between(() => household(who.email)) });
      expect(late.result).toEqual({ status: 'refused', reason: 'changed' }); expect(late.delivery).toBeNull();
      const other = await invited(); expect(await confirm(other.link, between(() => household(other.email)))).toBeNull(); expect(await owners(other.id)).toBe(0);
    });
  });

  // Each state that refuses an invitation: before it is sent, while it is sent, after it was sent, and while it is confirmed.
  const team = async (id: number) => { const number = next(); await run('INSERT INTO teams(id,sort) VALUES(?1,0)', number);
    await run('INSERT INTO team_members(team_id,person_id,is_leader) VALUES(?1,?2,1)', number, id); };
  const event = async () => { const id = next(); await run("INSERT INTO reg_events(id,campus_id,starts_at,price_cents,currency,active) VALUES(?1,1,'2036-01-01 00:00:00',0,'usd',1)", id); return id; };
  const coordinates = async (id: number, active = 1) => { const number = next(); await run("INSERT INTO fellowships(id,campus_id,slug,name) VALUES(?1,1,?2,'Suite')", number, `invite-${number}`);
    await run("INSERT INTO fellowship_members(fellowship_id,person_id,role,active) VALUES(?1,?2,'coordinator',?3)", number, id, active); return number; };
  const teaches = async (id: number, state = 'active') => {
    const number = next();
    await run("INSERT INTO learning_provider_connections(id,provider,display_name,status) VALUES(?1,'google_classroom','Suite','active')", number);
    await run("INSERT INTO learning_programs(id,slug,display_name,status) VALUES(?1,?2,'Suite','active')", number, `suite-${number}`);
    await run(`INSERT INTO learning_courses(id,program_id,connection_id,provider,external_course_id,display_name,launch_url,lifecycle_state)
      VALUES(?1,?1,?1,'google_classroom','suite','Suite','https://classroom.google.com/c/suite','active')`, number);
    await run("INSERT INTO learning_identity_links(id,connection_id,person_id,external_user_id) VALUES(?1,?1,?2,'suite')", number, id);
    await run(`INSERT INTO learning_enrollments(id,connection_id,course_id,identity_link_id,external_enrollment_id,role,state) VALUES(?1,?1,?1,?1,'suite','teacher',?2)`, number, state);
    return number;
  };
  const template = async (id: number, enabled = 1) => { const number = next();
    await run("INSERT INTO workflow_templates(id,campus_id,name,steps_json,trigger_type,enabled,default_assignee_id) VALUES(?1,1,'Suite Template','[]','member_added',?2,?3)", number, enabled, id); return number; };
  const task = async (assignee: number, status: string, gone = false) => {
    const number = next(); const workflow = crypto.randomUUID(); const about = await person(address('about'));
    await run("INSERT INTO workflow_templates(id,campus_id,name,steps_json,trigger_type) VALUES(?1,1,'Suite Workflow','[]','manual')", number);
    await run("INSERT INTO workflow_runs(id,campus_id,template_id,person_id,name,request_key,status) VALUES(?1,1,?2,?3,'Suite Run',?1,'active')", workflow, number, about.id);
    await run(`INSERT INTO workflow_tasks(id,campus_id,run_id,step_index,title,assignee_id,due_at,next_reminder_at,status,notes)
      VALUES(?1,1,?2,0,'Call',?3,'2036-01-01 00:00:00','2036-01-01 00:00:00',?4,'made up')`, crypto.randomUUID(), workflow, assignee, status);
    if (gone) await softDeletePerson(db, about.id);
  };
  const states: Record<string, [string, (who: { id: number; email: string }) => Promise<unknown>]> = {
    'a role': ['rights', ({ id }) => run("UPDATE people SET role='editor' WHERE id=?1", id)],
    'the finance right': ['rights', ({ id }) => run('UPDATE people SET finance=1 WHERE id=?1', id)],
    'an area': ['rights', ({ id }) => run("UPDATE people SET admin_areas='newcomers' WHERE id=?1", id)],
    'a campus role': ['rights', ({ id }) => run("UPDATE campus_memberships SET role='admin' WHERE person_id=?1", id)],
    'a role in a campus that ended': ['rights', async ({ id }) => { const other = await campus(); await run("INSERT INTO campus_memberships(campus_id,person_id,role,active) VALUES(?1,?2,'editor',0)", other, id); }],
    'a team to lead': ['leadership', ({ id }) => team(id)],
    'a group to lead': ['leadership', async ({ id }) => { const group = next(); await run("INSERT INTO groups(id,name) VALUES(?1,'Suite Group')", group);
      await run("INSERT INTO group_members(group_id,person_id,display_name,is_admin) VALUES(?1,?2,'Known',1)", group, id); }],
    'a ministry to lead': ['leadership', ({ id }) => run("INSERT INTO ministries(id,slug,category,leader_person_id) VALUES(?1,?2,'test',?3)", next(), `invite-${sequence}`, id)],
    'a community to coordinate': ['leadership', ({ id }) => run("INSERT INTO fellowships(id,campus_id,slug,name,coordinator_id) VALUES(?1,1,?2,'Suite',?3)", next(), `invite-${sequence}`, id)],
    'a community to coordinate as a member': ['leadership', ({ id }) => coordinates(id)],
    'a planning event to coordinate': ['leadership', async ({ id }) => { const number = next(); await run("INSERT INTO planning_events(id,title_en,event_date,start_time) VALUES(?1,'Suite','2036-01-01','09:00')", number);
      await run('INSERT INTO planning_event_coordinators(event_id,person_id) VALUES(?1,?2)', number, id); }],
    'an event to administer': ['leadership', async ({ id }) => run('INSERT INTO event_admins(reg_event_id,person_id) VALUES(?1,?2)', await event(), id)],
    'access to an event': ['leadership', async ({ id }) => run("INSERT INTO reg_event_access(event_id,person_id,role) VALUES(?1,?2,'viewer')", await event(), id)],
    'a course to teach': ['leadership', ({ id }) => teaches(id)],
    'an open follow-up task': ['leadership', ({ id }) => task(id, 'pending')],
    'a workflow template that gives new tasks': ['leadership', ({ id }) => template(id)],
    'the birthday of a child': ['child', ({ id }) => run('UPDATE people SET birthday=?1 WHERE id=?2', CHILD, id)],
    'the household role of a child': ['child', async ({ id }) => { const number = next(); await run("INSERT INTO households(id,name) VALUES(?1,'Child Family')", number);
      await run("INSERT INTO household_members(household_id,person_id,display_name,role,is_primary) VALUES(?1,?2,'Known','child',0)", number, id); }],
    'a switched-off profile': ['inactive', ({ id }) => setPersonFlags(db, id, { active: false })],
    'a deleted profile': ['deleted', ({ id }) => softDeletePerson(db, id)],
    'another profile with the address': ['several_profiles', async ({ email }) => { const other = await person();
      await run("INSERT INTO person_contact_links(person_id,contact_point_id,kind,source) VALUES(?1,?2,'email','suite')", other.id, await contactOf(email)); }],
    'a sign-up to check': ['signup_waiting', async ({ email }) => expect(await signUp(email)).toMatchObject({ status: 'review' })],
    'an account recovery that wants the address': ['address_recovery', async ({ email }) => {
      const account = await signUp(address('recovering')); if (account.status !== 'authenticated') throw new Error(account.status);
      const accountEmail = (await db.prepare('SELECT email FROM people WHERE id=?1').bind(account.personId).first<string>('email'))!;
      const begun = await beginRecovery(db, vars, { campusId: 1, accountEmail, reachableEmail: email, requestContext: context() });
      expect(await completeRecoveryRequest(db, vars, { campusId: 1, operationId: begun.public.operationId, publicId: begun.delivery.publicId, code: begun.delivery.code })).toMatchObject({ status: 'review' });
    }],
    'an account recovery for the profile': ['recovery', ({ id }) => run("INSERT INTO identity_recovery_cases(id,campus_id,person_id,requester_bucket_hash,expires_at) VALUES(?1,1,?2,?3,'2036-01-01 00:00:00')", next(), id, 'b'.repeat(64))],
    'no campus': ['no_campus', ({ id }) => run('UPDATE campus_memberships SET active=0 WHERE person_id=?1', id)],
  };
  const closes: Record<string, string> = { 'a switched-off profile': 'profile_changed', 'a deleted profile': 'profile_changed', 'a sign-up to check': 'signup_review',
    'an account recovery that wants the address': 'recovery', 'an account recovery for the profile': 'recovery' };

  describe.each(Object.entries(states))('with %s', (name, [reason, change]) => {
    it('is not sent', async () => {
      const who = await person(); await change(who);
      expect((await getSigninInvitation(db, { personId: who.id, campusId: null }))?.blocks).toContain(reason);
      const { result, delivery } = await send(who); expect(result).toEqual({ status: 'refused', reason }); expect(delivery).toBeNull();
    });
    it('is not sent either when that happens in the last moment', async () => {
      const who = await person(); const { result, delivery } = await send(who, { through: between(() => change(who)) });
      expect(result).toEqual({ status: 'refused', reason }); expect(delivery).toBeNull();
      expect(await value('SELECT count(*) n FROM identity_invitations WHERE person_id=?1', who.id)).toBe(0);
    });
    it('the link stops working', async () => {
      const { link, ...who } = await invited(); await change(who); await isNeutral(who.id, link);
      expect(await stateOf(link.publicId)).toEqual(closes[name] ? { state: 'closed', reason: closes[name] } : { state: 'open', reason: null });
    });
    it('the confirmation is refused when that happens in the last moment', async () => {
      const { link, ...who } = await invited(); let changed = false;
      expect(await confirm(link, between(async () => { await change(who); changed = true; }))).toBeNull(); expect(changed).toBe(true); expect(await owners(who.id)).toBe(0);
    });
  });

  it('a role that has ended is no reason to refuse, nor a workflow template that is paused', async () => {
    const who = await person(); const view = async () => (await getSigninInvitation(db, { personId: who.id, campusId: null }))!;
    const community = await coordinates(who.id); const course = await teaches(who.id); const workflow = await template(who.id);
    for (const end of [
      () => run('UPDATE fellowship_members SET active=0 WHERE fellowship_id=?1', community),
      () => run("UPDATE learning_enrollments SET state='inactive' WHERE id=?1", course),
      () => run('UPDATE workflow_templates SET enabled=0 WHERE id=?1', workflow),
    ]) { expect((await view()).blocks).toEqual(['leadership']); await end(); }
    expect((await view()).blocks).toEqual([]); expect(await confirm((await invited({ who })).link)).toMatchObject({ personId: who.id });
  });

  it('says that the person will see follow-up tasks from before', async () => {
    const view = async (id: number) => (await getSigninInvitation(db, { personId: id, campusId: null }))!;
    for (const status of ['completed', 'cancelled']) {
      const who = await person(); expect((await view(who.id)).earlierTasks).toBe(false);
      await task(who.id, status); expect(await view(who.id)).toMatchObject({ blocks: [], earlierTasks: true });
      expect((await send(who)).result).toEqual({ status: 'sent' });
    }
    // "My follow-up tasks" does not show a task about somebody who was deleted.
    const other = await person(); await task(other.id, 'completed', true); expect((await view(other.id)).earlierTasks).toBe(false);
  });

  it('the list of templates names the person also after the membership in that campus has ended', async () => {
    const who = await person(); const workflow = await template(who.id);
    await run('UPDATE campus_memberships SET active=0 WHERE person_id=?1 AND campus_id=1', who.id);
    expect((await getSigninInvitation(db, { personId: who.id, campusId: null }))!.blocks).toContain('leadership');
    const name = (await getPerson(db, who.id))!.display_name;
    expect((await listWorkflowTemplates(scopeDatabase(db, 1))).find((row) => row.id === workflow)).toMatchObject({ default_assignee_name: name });
  });

  describe('a closed invitation', () => {
    it('stays closed when the reason is gone', async () => {
      const { id, link } = await invited(); await setPersonFlags(db, id, { active: false }); await setPersonFlags(db, id, { active: true }); await isNeutral(id, link);
      await expect(run("UPDATE identity_invitations SET state='open',closed_at=NULL,close_reason=NULL WHERE public_id=?1", link.publicId)).rejects.toThrow(/identity_invitation_final/);
    });
    it('is closed when the profile takes part in a merge, on either side', async () => {
      const [loser, canonical] = [await invited(), await invited()];
      await run("UPDATE people SET identity_state='merged',merged_into_person_id=?1,active=0 WHERE id=?2", canonical.id, loser.id);
      for (const { id, link } of [loser, canonical]) { expect(await stateOf(link.publicId)).toEqual({ state: 'closed', reason: 'profile_changed' }); await isNeutral(id, link); }
    });
    it('follows the administrator who sent it, and the campus', async () => {
      const sent = await invited(); await setPersonFlags(db, sent.actor, { superAdmin: false }); await isNeutral(sent.id, sent.link);
      const who = await person(); const place = await campus(); await joins(place, who.id); const there = await invited({ who, campusId: place });
      await run('UPDATE campuses SET active=0 WHERE id=?1', place); await isNeutral(who.id, there.link);
    });
    it('makes way for a decision under "Sign-ups to check"', async () => {
      const { id, email, link } = await invited(); const signup = await signUp(email); expect(signup.status).toBe('review');
      const caseId = signup.status === 'review' ? signup.reviewCaseId : 0; const view = await getSignupReview(db, { caseId, campusId: null });
      expect(await decideSignupReview(db, { caseId, campusId: null, decision: 'same_person', profileIds: [id], profileState: view!.profiles[0].state, actorPersonId: await administrator(),
        assurance: recent, nowEpochSeconds: NOW })).toMatchObject({ status: 'done', personId: id });
      expect(await owners(id)).toBe(1); expect(await confirm(link)).toBeNull(); expect(await signsIn(email)).toBe(id);
    });
    it('a profile that lost its address there, and got it back, can be invited', async () => {
      const who = await invited(); const signup = await signUp(who.email); const caseId = signup.status === 'review' ? signup.reviewCaseId : 0; const actorPersonId = await administrator();
      const actor = { caseId, campusId: null, actorPersonId, assurance: recent, nowEpochSeconds: NOW };
      expect(await decideSignupReview(db, { ...actor, decision: 'new_account', profileIds: [who.id] })).toMatchObject({ status: 'done' });
      expect((await getSigninInvitation(db, { personId: who.id, campusId: null }))?.blocks).toEqual(['no_address']);
      expect(await putBackSignupAddress(db, { ...actor, actorEmail: 'admin@example.test' })).toMatchObject({ status: 'done' });
      await isNeutral(who.id, who.link); expect(await confirm((await invited({ who })).link)).toMatchObject({ personId: who.id });
    });
    it('is not closed by the registration of a guest with the same address', async () => {
      const { email, link } = await invited(); await laterOn(); const event = next(); const starts = '2036-01-01 00:00:00'; const env = { ...vars, ...SOURCE, STRIPE_MODE: 'test' };
      await run("INSERT INTO reg_events(id,campus_id,starts_at,price_cents,currency,active) VALUES(?1,1,?2,0,'usd',1)", event, starts);
      const begun = await beginRegistrationContinuation(db, env, { campusId: 1, intentId: crypto.randomUUID(), name: 'Typed Name', email, locale: 'en', answers: [],
        requestContext: context(), event: { id: event, title: 'Suite Event', price_cents: 0, currency: 'usd', active: 1, closes_at: null, starts_at: starts } });
      if (begun.status !== 'verification_required') throw new Error(begun.status);
      expect(await completeRegistrationContinuation(db, env, { campusId: 1, intentId: begun.intentId, publicId: begun.delivery.publicId, code: begun.delivery.code,
        appOrigin: 'https://church.example' })).toMatchObject({ status: 'done', guest: true });
      expect(await peek(link)).toBe(true);
    });
  });

  describe('withdrawing', () => {
    it('stops the link, and a second press says that it is gone', async () => {
      const { id, actor, link } = await invited(); expect(await withdraw(id, actor)).toEqual({ status: 'withdrawn' });
      expect(await stateOf(link.publicId)).toEqual({ state: 'closed', reason: 'withdrawn' }); await isNeutral(id, link);
      expect(await withdraw(id, actor)).toEqual({ status: 'changed' });
    });
    it('does not stop the invitation of somebody else', async () => {
      const mine = await invited(); const other = await invited();
      const invitationId = (await getSigninInvitation(db, { personId: other.id, campusId: null }))!.open!.id;
      expect(await withdrawSigninInvitation(db, { personId: mine.id, campusId: null, actorPersonId: mine.actor, assurance: recent, nowEpochSeconds: NOW, invitationId })).toEqual({ status: 'changed' });
      for (const { link } of [mine, other]) expect(await peek(link)).toBe(true);
    });
    it('and confirming at the same moment: one of the two happens', async () => {
      for (let round = 0; round < 6; round++) {
        const { id, actor, link } = await invited(); const pair = [() => confirm(link), () => withdraw(id, actor)] as const;
        const results = round % 2 ? await Promise.all([pair[0](), pair[1]()]) : (await Promise.all([pair[1](), pair[0]()])).reverse();
        const confirmed = results[0] !== null; const withdrawn = (results[1] as { status: string }).status === 'withdrawn';
        expect(confirmed).not.toBe(withdrawn); expect(await owners(id)).toBe(confirmed ? 1 : 0);
        expect((await stateOf(link.publicId))?.state).toBe(confirmed ? 'confirmed' : 'closed');
      }
    });
    it('two administrators at the same moment: one withdraws it', async () => {
      const { id, actor } = await invited(); const other = await administrator();
      expect((await Promise.all([withdraw(id, actor), withdraw(id, other)])).map((item) => item.status).sort()).toEqual(['changed', 'withdrawn']);
    });
    it('in the last moment before a confirmation or a second withdrawal', async () => {
      const { id, actor, link } = await invited(); expect(await confirm(link, between(() => withdraw(id, actor)))).toBeNull(); expect(await owners(id)).toBe(0);
      const other = await invited(); expect(await withdraw(other.id, other.actor, between(() => confirm(other.link)))).toEqual({ status: 'changed' }); expect(await owners(other.id)).toBe(1);
    });
  });

  describe('somebody with an account', () => {
    it('is not invited, and the address of an account is not either', async () => {
      const { link, ...who } = await invited(); await confirm(link);
      expect((await send(who)).result).toEqual({ status: 'refused', reason: 'has_account' });
      expect((await getSigninInvitation(db, { personId: who.id, campusId: null }))).toMatchObject({ correctable: false, open: null });
      // The account has the address; an older profile still names it.
      const other = await person(); await run('DELETE FROM person_contact_links WHERE person_id=?1', other.id);
      const contact = await contactOf(other.email); await run("INSERT INTO person_contact_links(person_id,contact_point_id,kind,source) VALUES(?1,?2,'email','suite')", who.id, contact);
      await run("INSERT INTO verified_contact_owners(contact_point_id,person_id,verification_method) VALUES(?1,?2,'email_link')", contact, who.id);
      expect((await getSigninInvitation(db, { personId: other.id, campusId: null }))?.blocks).toContain('address_has_account');
    });
    it('gets no second account when the address is confirmed elsewhere first', async () => {
      const { link, ...who } = await invited(); const contact = await contactOf(who.email);
      await run("INSERT INTO verified_contact_owners(contact_point_id,person_id,verification_method) VALUES(?1,?2,'email_link')", contact, who.id);
      expect(await stateOf(link.publicId)).toEqual({ state: 'closed', reason: 'address_in_use' }); expect(await peek(link)).toBe(false); expect(await confirm(link)).toBeNull();
    });
  });

  describe('correcting a mistyped address', () => {
    const correct = async (who: { id: number; email: string }, newAddress: string, through: AppDb = db) => correctProfileAddress(through, { personId: who.id, campusId: null,
      actorPersonId: await administrator(), assurance: recent, nowEpochSeconds: NOW, address: who.email, newAddress });
    it('closes the invitation, and the next one goes to the new address', async () => {
      const wrong = await invited(); const email = address('right');
      expect(await correct(wrong, `  ${email.toUpperCase()} `)).toEqual({ status: 'corrected' });
      expect(await getPerson(db, wrong.id)).toMatchObject({ email }); await isNeutral(wrong.id, wrong.link);
      expect(await stateOf(wrong.link.publicId)).toEqual({ state: 'closed', reason: 'profile_changed' });
      const right = await invited({ who: { id: wrong.id, email } }); expect(right.delivery.to).toBe(email);
      expect(await confirm(right.link)).toMatchObject({ personId: wrong.id });
      expect(await signsIn(email)).toBe(wrong.id); expect(await signsIn(wrong.email)).toBeNull();
      // The address counts as confirmed now.
      expect(await correct({ id: wrong.id, email }, address('again'))).toEqual({ status: 'changed' });
    });
    it('refuses an address that somebody has or had, one that is not valid, and a page that is not current', async () => {
      const who = await person(); const other = await person();
      for (const [email, status] of [[other.email, 'in_use'], ['no address', 'invalid'], ['x@identity.invalid', 'invalid'], [who.email, 'changed']]) expect(await correct(who, email)).toEqual({ status });
      expect(await correct({ ...who, email: 'old@example.test' }, address('new'))).toEqual({ status: 'changed' });
      expect(await getPerson(db, who.id)).toMatchObject({ email: who.email });
    });
    it('refuses it when somebody else takes the address in the last moment, or the profile changes', async () => {
      const who = await person(); const email = address('wanted');
      expect(await correct(who, email, between(() => person(email)))).toEqual({ status: 'in_use' });
      const confirmed = await invited(); expect(await correct(confirmed, address('late'), between(() => confirm(confirmed.link)))).toEqual({ status: 'changed' });
      expect(await getPerson(db, confirmed.id)).toMatchObject({ email: confirmed.email }); expect(await signsIn(confirmed.email)).toBe(confirmed.id);
    });
    describe.each(['an address that is not valid', 'the placeholder after "Different person"'])('from %s', (kind) => {
      async function unusable() {
        const who = await person(); const actorPersonId = await administrator(); let putBack = async (): Promise<unknown> => null;
        if (kind === 'an address that is not valid') await run("UPDATE people SET email='maria at example' || CAST(?1 AS TEXT) WHERE id=?2", String(who.id), who.id);
        else {
          const signup = await signUp(who.email); const actor = { caseId: signup.status === 'review' ? signup.reviewCaseId : 0, campusId: null, actorPersonId, assurance: recent, nowEpochSeconds: NOW };
          expect(await decideSignupReview(db, { ...actor, decision: 'new_account', profileIds: [who.id] })).toMatchObject({ status: 'done' });
          putBack = () => putBackSignupAddress(db, { ...actor, actorEmail: 'admin@example.test' });
        }
        return { id: who.id, email: '', putBack };
      }
      const points = () => value("SELECT count(*) n FROM contact_points WHERE kind='email'");
      it('leads to an invitation, and the old value becomes no contact', async () => {
        const who = await unusable(); expect(await getSigninInvitation(db, { personId: who.id, campusId: null })).toMatchObject({ address: null, blocks: ['no_address'], correctable: true });
        const before = (await points())!; const email = address('usable');
        expect(await correct(who, email)).toEqual({ status: 'corrected' }); expect(await points()).toBe(before + 1);
        expect(await getPerson(db, who.id)).toMatchObject({ email }); expect(await confirm((await invited({ who: { id: who.id, email } })).link)).toMatchObject({ personId: who.id });
        // The profile has another address now, so the earlier one cannot be put back.
        if (kind !== 'an address that is not valid') expect(await who.putBack()).toEqual({ status: 'refused', reason: 'profile_changed' });
      });
      it('keeps every other check', async () => {
        const who = await unusable(); const stored = (await getPerson(db, who.id))!.email;
        expect(await correct({ ...who, email: 'old@example.test' }, address('new'))).toEqual({ status: 'changed' });
        expect(await correct(who, (await person()).email)).toEqual({ status: 'in_use' }); expect(await correct(who, 'no address')).toEqual({ status: 'invalid' });
        expect(await getPerson(db, who.id)).toMatchObject({ email: stored });
        expect(await correct(who, address('late'), between(() => run("UPDATE people SET email='other at example' || CAST(?1 AS TEXT) WHERE id=?2", String(who.id), who.id)))).toEqual({ status: 'changed' });
        await states['an account recovery for the profile'][1](who); expect(await correct(who, address('new'))).toEqual({ status: 'changed' });
        const gone = await unusable(); await softDeletePerson(db, gone.id); expect(await correct(gone, address('new'))).toEqual({ status: 'changed' });
        const owner = await unusable(); const contact = await contactOf((await person()).email);
        await run("INSERT INTO person_contact_links(person_id,contact_point_id,kind,source) VALUES(?1,?2,'email','suite')", owner.id, contact);
        await run("INSERT INTO verified_contact_owners(contact_point_id,person_id,verification_method) VALUES(?1,?2,'email_link')", contact, owner.id);
        expect(await correct(owner, address('new'))).toEqual({ status: 'changed' });
      });
    });
    it('is not possible for a deleted profile or one in a recovery', async () => {
      for (const name of ['a deleted profile', 'an account recovery for the profile', 'an account recovery that wants the address']) {
        const who = await person(); await states[name][1](who); expect(await correct(who, address('new'))).toEqual({ status: 'changed' });
      }
    });
  });
}
