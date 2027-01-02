// A super administrator invites somebody with a profile under People to sign in. The person confirms the address of the
// profile with the link in the email. Then the address belongs to the profile and the person can sign in, as an
// ordinary member. Opening the link changes nothing.
//
// Every rule is checked when the invitation is sent and again when it is confirmed, each time in the transaction that
// writes. Whoever opens a link that does not work learns only that. An open invitation is closed by the database when the
// profile or the address changes in another way (triggers in migration D1 0062 / Supabase 0056).
import { canPerformSensitivePersonAction } from './adminDb';
import { adultBirthday } from './adultRule';
import type { AppDb, AppStatement } from './appDb';
import { databaseErrorMentions, isUniqueViolation } from './dbErrors';
import { consumeIdentityInvitationLimit, constantTimeIdentityHashEqual, identityLinkHash, INVITATION_DAYS, newIdentityLink,
  type IdentityAuthEnv, type IdentityTrustedRequestContext } from './identityAuth';
import { exactIdentityPersonCanonicalKeyStatement, reindexIdentityPersonCanonicalKeysWithin } from './identityCanonical';
import { ADDRESS_RESERVED, hasEmailIdentityCollision, staffContactPointStatement, staffContactRecheckStatements } from './identityCollision';
import { normalizeEmail } from './identityNormalize';
import { upsertContactPoint } from './identityDb';
import type { SessionAssurance } from './sessionAssurance';
import { ACTOR, ADDRESS_RECOVERED, ADDRESS_RECOVERY, generationOf, guardedAudit, INVITATION_LEADERSHIP, isPlaceholder, locks, moveEmail, named, NO_ACCOUNT, RULES,
  SIGNUP_WAITING, uses, type Values } from './signupReview';

const SCOPE = 'signin-invitation';

/** Why a profile cannot be invited now, in the order in which the page says it. */
const BLOCKS = ['deleted', 'merged', 'has_account', 'inactive', 'no_address', 'child', 'rights', 'leadership', 'several_profiles',
  'address_has_account', 'recovery', 'address_recovered', 'address_recovery', 'signup_waiting', 'no_campus'] as const;
export type InvitationBlock = typeof BLOCKS[number];
/** The text for a reason: the same one where the administrator can do the same about it. */
export const invitationBlockText = <B extends string>(block: B) =>
  block === 'deleted' || block === 'merged' ? 'gone' : block === 'address_recovery' ? 'recovery' : block;
type SqlBlock = Exclude<InvitationBlock, 'no_address' | 'no_campus'>;

const MEMBER_OF = (campus: string) => `EXISTS (SELECT 1 FROM campuses z JOIN campus_memberships m ON m.campus_id=z.id AND m.active=1
  WHERE z.id=${campus} AND z.active=1 AND m.person_id=p.id)`;
/** SQL that is true for the profile `p` when the reason holds. */
const WHEN: Record<SqlBlock, string> = {
  deleted: RULES.deleted, merged: RULES.merged, has_account: RULES.verified_address, inactive: 'p.active<>1', child: RULES.child,
  rights: RULES.rights, leadership: INVITATION_LEADERSHIP, recovery: RULES.recovery,
  several_profiles: `EXISTS (SELECT 1 FROM people q WHERE q.id<>p.id AND ${uses('q')})`,
  address_has_account: `NOT ${NO_ACCOUNT}`, address_recovered: ADDRESS_RECOVERED, address_recovery: ADDRESS_RECOVERY, signup_waiting: SIGNUP_WAITING,
};
const SQL_BLOCKS = BLOCKS.filter((block): block is SqlBlock => block in WHEN);
/** The profile may be invited, and still has the address that the administrator saw. */
const MAY_BE_INVITED = `EXISTS (SELECT 1 FROM people p WHERE p.id=$person AND p.email=$email AND ${MEMBER_OF('$campus')}
  ${SQL_BLOCKS.map((block) => `AND NOT ${block === 'inactive' ? `(${WHEN[block]})` : WHEN[block]}`).join(' ')})`;

type Person = { id: number; email: string; display_name: string; lang: string | null };
type Loaded = {
  person: Person; address: string | null; contactPointId: number | null; campus: { id: number; slug: string } | null;
  households: { id: number; name: string }[]; earlierTasks: boolean; blocks: InvitationBlock[];
};

const now = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const csv = (ids: readonly number[]) => ids.length ? `,${[...ids].sort((a, b) => a - b).join(',')},` : '';

/** SQL: the households to ask about: the person's own one if it has other members, and every one that uses the address. */
const HOUSEHOLDS = `(SELECT l.household_id FROM household_contact_links l WHERE l.contact_point_id=$contact AND l.ended_at IS NULL
  UNION SELECT me.household_id FROM household_members me JOIN households own ON own.id=me.household_id AND own.deleted_at IS NULL
    JOIN household_members x ON x.household_id=me.household_id AND x.id<>me.id WHERE me.person_id=$person)`;

async function load(db: AppDb, personId: number, campusId: number | null): Promise<Loaded | null> {
  const person = await db.prepare('SELECT id,email,display_name,lang FROM people WHERE id=?1').bind(personId).first<Person>();
  if (!person) return null;
  const normalized = normalizeEmail(person.email);
  const address = normalized === null || isPlaceholder(normalized) ? null : normalized;
  const contactPointId = address === null ? null
    : await db.prepare("SELECT id FROM contact_points WHERE kind='email' AND normalized_value=?1").bind(address).first<number>('id');
  const values: Values = { person: personId, contact: contactPointId ?? 0, address: address ?? '', adultborn: adultBirthday() };
  const [flags, campus, households] = await Promise.all([
    named(db, `SELECT ${SQL_BLOCKS.map((block) => `CASE WHEN ${WHEN[block]} THEN 1 ELSE 0 END ${block}`).join(',')},
      CASE WHEN EXISTS (SELECT 1 FROM workflow_tasks x JOIN workflow_runs w ON w.id=x.run_id
        JOIN people s ON s.id=w.person_id AND s.deleted_at IS NULL WHERE x.assignee_id=p.id) THEN 1 ELSE 0 END earlier_tasks FROM people p WHERE p.id=$person`, values)
      .first<Record<SqlBlock | 'earlier_tasks', number>>(),
    // The selected campus if the person belongs to it, else another open one of theirs, the main campus first.
    db.prepare(`SELECT c.id,c.slug FROM campuses c JOIN campus_memberships m ON m.campus_id=c.id AND m.person_id=?1 AND m.active=1 WHERE c.active=1
      ORDER BY CASE WHEN c.id=CAST(?2 AS INTEGER) THEN 0 ELSE 1 END,c.is_default DESC,c.id LIMIT 1`).bind(personId, campusId).first<{ id: number; slug: string }>(),
    named(db, `SELECT h.id,h.name FROM households h WHERE h.id IN ${HOUSEHOLDS} ORDER BY h.id`, values).all<{ id: number; name: string }>(),
  ]);
  const holds = (block: InvitationBlock) => block === 'no_address' ? address === null : block === 'no_campus' ? campus === null
    // The same address can be both; the page says it once.
    : block === 'address_recovery' ? flags?.address_recovery === 1 && flags.address_recovered !== 1 : flags?.[block] === 1;
  return { person, address, contactPointId, campus, households: households.results, earlierTasks: flags?.earlier_tasks === 1, blocks: BLOCKS.filter(holds) };
}

export type SigninInvitationView = Readonly<{
  address: string | null; blocks: InvitationBlock[];
  /** The person's household, and others that use the address. The administrator confirms that the person may sign in with this mailbox. */
  households: ReadonlyArray<Readonly<{ id: number; name: string }>>;
  /** The person had follow-up tasks and sees them after the confirmation, with names and notes. */
  earlierTasks: boolean;
  /** The newest invitation that still waits. `sent` is false when it is not known that the email went out, `works` when the link would be refused now. */
  open: Readonly<{ id: number; sent: boolean; works: boolean; createdAt: string; expiresAt: string; expired: boolean; invitedBy: string }> | null;
  /** The address can be corrected: nobody has confirmed it, or it is none that could get an email. */
  correctable: boolean;
}>;

/** What the profile page shows to a super administrator. */
export async function getSigninInvitation(db: AppDb, input: { personId: number; campusId: number | null }): Promise<SigninInvitationView | null> {
  const loaded = await load(db, input.personId, input.campusId);
  if (!loaded) return null;
  const open = await db.prepare(`${INVITATION} WHERE i.person_id=?1 AND i.state='open'`).bind(input.personId)
    .first<Invitation>();
  return { address: loaded.address, blocks: loaded.blocks, households: loaded.households, earlierTasks: loaded.earlierTasks, correctable: correctable(loaded),
    open: open && { id: open.id, sent: open.sent_at !== null, works: await mayConfirm(db, open), createdAt: open.created_at, expiresAt: open.expires_at, expired: open.expires_at <= now(),
      invitedBy: open.inviter } };
}

type Actor = { personId: number; campusId: number | null; actorPersonId: number; assurance: SessionAssurance | null; nowEpochSeconds?: number };
export type InvitationRefusal = InvitationBlock | 'changed' | 'confirm' | 'confirm_household' | 'too_many';
type Refused = Readonly<{ status: 'step_up_required' }> | Readonly<{ status: 'refused'; reason: InvitationRefusal }>;
export type SendInvitationResult = Refused | Readonly<{ status: 'sent' | 'not_sent' }>;
export type InvitationDelivery = Readonly<{ to: string; lang: string | null; publicId: string; token: string; campusId: number; campusSlug: string }>;

const refused = (reason: InvitationRefusal) => ({ status: 'refused' as const, reason });
/** For PostgreSQL, in the order in which the other writers of an address take them. D1 runs one batch after the other. */
function lockAddress(db: AppDb, personId: number, contactPointId: number): AppStatement[] {
  return [...locks(db, [], [personId], contactPointId), ...(db.supportsRowLocks ? [
    db.prepare('SELECT pg_advisory_xact_lock(CAST(?1 AS bigint))').bind(contactPointId),
    db.prepare('SELECT pg_advisory_xact_lock(732,CAST(?1 AS integer))').bind(contactPointId),
    // A request for a recovery takes none of the locks above, but it refers to this row. So it waits here, or this waits for it.
    db.prepare('SELECT id FROM contact_points WHERE id=?1 FOR UPDATE').bind(contactPointId),
    db.prepare("SELECT id FROM identity_invitations WHERE state='open' AND (person_id=?1 OR contact_point_id=?2) ORDER BY id FOR UPDATE").bind(personId, contactPointId),
  ] : [])];
}
/** Another writer with other locks can be in the way. PostgreSQL then ends one of the two, which can simply run again. */
async function batch(db: AppDb, statements: AppStatement[]) {
  try { return await db.batch(statements); }
  catch (error) {
    if (!databaseErrorMentions(error, 'deadlock detected')) throw error;
    return db.batch(statements);
  }
}

/**
 * Sends an invitation, or sends it again: then the link before it does not work any more. `deliver` sends the email.
 * The caller has checked that emails can be sent at all.
 */
export async function sendSigninInvitation(db: AppDb, env: IdentityAuthEnv, input: Actor & {
  /** The address that the page showed. */
  address: string;
  confirmed: boolean;
  /** The households that the page showed and the administrator confirmed. */
  householdIds: number[];
  requestContext: IdentityTrustedRequestContext;
}, deliver: (delivery: InvitationDelivery) => Promise<boolean>): Promise<SendInvitationResult> {
  if (!await canPerformSensitivePersonAction(db, input.actorPersonId, input.assurance, input.nowEpochSeconds)) return { status: 'step_up_required' };
  // Finishes the index of addresses, which finds another profile with the same one.
  if (!(await reindexIdentityPersonCanonicalKeysWithin(db)).complete) return refused('changed');
  const loaded = await load(db, input.personId, input.campusId);
  if (!loaded) return refused('changed');
  if (loaded.blocks.length) return refused(loaded.blocks[0]);
  const address = loaded.address!; const campus = loaded.campus!; const { person } = loaded;
  if (address !== input.address) return refused('changed');
  if (!input.confirmed) return refused('confirm');
  if (loaded.households.some((household) => !input.householdIds.includes(household.id))) return refused('confirm_household');
  if (!await consumeIdentityInvitationLimit(db, env, { campusId: campus.id, email: address, requestContext: input.requestContext })) return refused('too_many');

  const contact = loaded.contactPointId ?? (await upsertContactPoint(db, { kind: 'email', value: person.email })).id;
  const link = await newIdentityLink(env, SCOPE);
  const households = csv(loaded.households.map((household) => household.id));
  const values: Values = { person: person.id, email: person.email, contact, address, campus: campus.id, actor: input.actorPersonId, adultborn: adultBirthday(), households };
  try {
    await batch(db, [
      ...lockAddress(db, person.id, contact),
      guardedAudit(db, 'signin_invitation_created', `${ACTOR} AND ${MAY_BE_INVITED} AND ${HOUSEHOLDS_CONFIRMED('$households')}`,
        { ...values, subject: person.id, metadata: JSON.stringify({ households: loaded.households.length }) }),
      db.prepare(`UPDATE identity_invitations SET state='closed',close_reason='replaced',closed_at=datetime('now'),closed_by_person_id=?1
        WHERE state='open' AND (person_id=?2 OR contact_point_id=?3)`).bind(input.actorPersonId, person.id, contact),
      db.prepare(`INSERT INTO identity_invitations(public_id,campus_id,person_id,contact_point_id,invited_by_person_id,token_hash,household_ids,expires_at)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8)`).bind(link.publicId, campus.id, person.id, contact, input.actorPersonId, link.hash, households,
        new Date(Date.now() + INVITATION_DAYS * 86_400_000).toISOString().slice(0, 19).replace('T', ' ')),
    ]);
  } catch (error) {
    const reason = (await load(db, input.personId, input.campusId))?.blocks[0];
    if (!reason) console.error('invitation was not stored', error instanceof Error ? error.message : 'unknown');
    return refused(reason ?? 'changed');
  }
  const sent = await deliver({ to: address, lang: person.lang, publicId: link.publicId, token: link.token, campusId: campus.id, campusSlug: campus.slug })
    .catch((error: unknown) => { console.error('invitation was not sent', error instanceof Error ? error.message : 'unknown'); return false; });
  await (sent ? db.prepare("UPDATE identity_invitations SET sent_at=datetime('now') WHERE public_id=?1").bind(link.publicId)
    : db.prepare("UPDATE identity_invitations SET state='closed',close_reason='not_sent',closed_at=datetime('now') WHERE public_id=?1 AND state='open'").bind(link.publicId)).run();
  return { status: sent ? 'sent' : 'not_sent' };
}

/** SQL: every household to ask about now is in the list that the administrator confirmed. */
function HOUSEHOLDS_CONFIRMED(list: string): string {
  return `NOT EXISTS (SELECT 1 FROM households h WHERE h.id IN ${HOUSEHOLDS} AND CAST(${list} AS TEXT) NOT LIKE '%,'||CAST(h.id AS TEXT)||',%')`;
}

export type WithdrawInvitationResult = Readonly<{ status: 'step_up_required' | 'withdrawn' | 'changed' }>;

/** The link stops working. `changed` when the invitation that the page showed is not open any more. */
export async function withdrawSigninInvitation(db: AppDb, input: Actor & { invitationId: number }): Promise<WithdrawInvitationResult> {
  if (!await canPerformSensitivePersonAction(db, input.actorPersonId, input.assurance, input.nowEpochSeconds)) return { status: 'step_up_required' };
  const row = !Number.isSafeInteger(input.invitationId) || input.invitationId > 2_147_483_647 ? null
    : await db.prepare("SELECT campus_id,contact_point_id FROM identity_invitations WHERE id=?1 AND person_id=?2 AND state='open'")
      .bind(input.invitationId, input.personId).first<{ campus_id: number; contact_point_id: number }>();
  if (!row) return { status: 'changed' };
  const values: Values = { invitation: input.invitationId, actor: input.actorPersonId, campus: row.campus_id, contact: row.contact_point_id };
  try {
    await batch(db, [
      ...lockAddress(db, input.personId, row.contact_point_id),
      guardedAudit(db, 'signin_invitation_withdrawn', `${ACTOR} AND EXISTS (SELECT 1 FROM identity_invitations i WHERE i.id=$invitation AND i.state='open')`,
        { ...values, subject: input.personId, metadata: '{}' }),
      db.prepare(`UPDATE identity_invitations SET state='closed',close_reason='withdrawn',closed_at=datetime('now'),closed_by_person_id=?1 WHERE id=?2 AND state='open'`)
        .bind(input.actorPersonId, input.invitationId),
    ]);
  } catch (error) {
    console.error('invitation was not withdrawn', error instanceof Error ? error.message : 'unknown');
    return { status: 'changed' };
  }
  return { status: 'withdrawn' };
}

// ---------------------------------------------------------------------------
// The link
// ---------------------------------------------------------------------------

type LinkInput = { publicId: string; token: string; campusId: number };
type Invitation = { id: number; campus_id: number; person_id: number; contact_point_id: number; invited_by_person_id: number; token_hash: string;
  address: string; email: string; display_name: string; sent_at: string | null; created_at: string; expires_at: string; inviter: string };
const INVITATION = `SELECT i.id,i.campus_id,i.person_id,i.contact_point_id,i.invited_by_person_id,i.token_hash,i.sent_at,i.created_at,i.expires_at,
  c.normalized_value address,p.email,p.display_name,a.display_name inviter
  FROM identity_invitations i JOIN contact_points c ON c.id=i.contact_point_id JOIN people p ON p.id=i.person_id JOIN people a ON a.id=i.invited_by_person_id`;
const invitationValues = (row: Invitation): Values => ({ invitation: row.id, inviter: row.invited_by_person_id, person: row.person_id, email: row.email,
  contact: row.contact_point_id, address: row.address, campus: row.campus_id, adultborn: adultBirthday() });
const mayConfirm = async (db: AppDb, row: Invitation) => normalizeEmail(row.email) === row.address
  && await named(db, `SELECT CASE WHEN ${MAY_CONFIRM(db)} THEN 1 ELSE 0 END ok`, invitationValues(row)).first<number>('ok') === 1;

/** SQL: the time at which the database runs the statement. On PostgreSQL datetime('now') is the start of the transaction, before it waited for a lock. */
const CLOCK = (db: AppDb) => db.supportsRowLocks ? "to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS')" : "datetime('now')";
/** All rules again, and that the administrator who sent it still is one. */
const MAY_CONFIRM = (db: AppDb) => `EXISTS (SELECT 1 FROM identity_invitations i WHERE i.id=$invitation AND i.state='open' AND i.expires_at>${CLOCK(db)}
    AND ${HOUSEHOLDS_CONFIRMED('i.household_ids')})
  AND ${ACTOR.replaceAll('$actor', '$inviter')} AND ${MAY_BE_INVITED}`;

/** The invitation of a link, or null for a link that is unknown, or not for this campus, or of an address that the profile does not have. */
async function invitationOf(db: AppDb, env: IdentityAuthEnv, input: LinkInput): Promise<{ row: Invitation; values: Values } | null> {
  const hash = await identityLinkHash(env, SCOPE, input.publicId, input.token);
  const row = await db.prepare(`${INVITATION} WHERE i.public_id=?1`).bind(input.publicId).first<Invitation>();
  if (!constantTimeIdentityHashEqual(row?.token_hash, hash) || !row || row.campus_id !== input.campusId || normalizeEmail(row.email) !== row.address) return null;
  return { row, values: invitationValues(row) };
}

/** For the page behind the link. It only reads. */
export async function peekSigninInvitation(db: AppDb, env: IdentityAuthEnv, input: LinkInput): Promise<boolean> {
  const found = await invitationOf(db, env, input);
  return found !== null && mayConfirm(db, found.row);
}

/** The button behind the link. Null for every link that does not work, whatever the reason. */
export async function confirmSigninInvitation(db: AppDb, env: IdentityAuthEnv, input: LinkInput): Promise<Readonly<{ personId: number; sessionEpoch: number }> | null> {
  const found = await invitationOf(db, env, input);
  if (!found) return null;
  const { row, values } = found; const person = row.person_id; const contact = row.contact_point_id;
  try {
    const results = await batch(db, [
      ...lockAddress(db, person, contact),
      // Nothing below happens unless this is stored.
      guardedAudit(db, 'signin_invitation_confirmed', MAY_CONFIRM(db), { ...values, actor: null, subject: person, metadata: JSON.stringify({ invitationId: row.id }) }),
      // Before the changes that close an open invitation.
      db.prepare("UPDATE identity_invitations SET state='confirmed',closed_at=datetime('now') WHERE id=?1 AND state='open'").bind(row.id),
      db.prepare(`UPDATE people SET identity_state='active',auth_disabled_at=NULL,provisional_source=NULL,
        identity_version=identity_version+1,session_epoch=session_epoch+1,updated_at=datetime('now') WHERE id=?1`).bind(person),
      exactIdentityPersonCanonicalKeyStatement(db, { personId: person, email: row.email, displayName: row.display_name }),
      db.prepare("UPDATE person_contact_links SET is_primary=0 WHERE person_id=?1 AND kind='email' AND ended_at IS NULL AND is_primary=1").bind(person),
      linkStatement(db, person, contact, 'signin_invitation'),
      db.prepare('UPDATE person_contact_links SET is_primary=1 WHERE person_id=?1 AND contact_point_id=?2 AND ended_at IS NULL').bind(person, contact),
      db.prepare(`INSERT INTO contact_owner_mutation_claims(contact_point_id,generation,expected_person_id,resulting_person_id,operation)
        VALUES(?1,?2,NULL,?3,'assign')`).bind(contact, await generationOf(db, contact) + 1, person),
      db.prepare("INSERT INTO verified_contact_owners(contact_point_id,person_id,verification_method) VALUES(?1,?2,'email_link')").bind(contact, person),
      db.prepare(`INSERT INTO contact_ownership_events(contact_point_id,person_id,event_type,reason) VALUES(?1,?2,'verified','signin_invitation')`).bind(contact, person),
      // The session belongs to this state. A sign-out everywhere after it ends the session.
      db.prepare('SELECT session_epoch FROM people WHERE id=?1').bind(person),
    ]);
    const epoch = (results[results.length - 1]?.results as { session_epoch: number }[] | undefined)?.[0]?.session_epoch;
    return epoch === undefined ? null : { personId: person, sessionEpoch: epoch };
  } catch (error) {
    console.error('invitation was not confirmed', error instanceof Error ? error.message : 'unknown');
    return null;
  }
}

function linkStatement(db: AppDb, personId: number, contactPointId: number, source: string): AppStatement {
  return db.prepare(`INSERT INTO person_contact_links(person_id,contact_point_id,kind,source,is_primary,notification_enabled)
    SELECT CAST(?1 AS INTEGER),c.id,'email',CAST(?3 AS TEXT),0,1 FROM contact_points c WHERE c.id=?2
      AND NOT EXISTS (SELECT 1 FROM person_contact_links l WHERE l.person_id=CAST(?1 AS INTEGER) AND l.contact_point_id=c.id AND l.ended_at IS NULL)`)
    .bind(personId, contactPointId, source);
}

// ---------------------------------------------------------------------------
// A mistyped address
// ---------------------------------------------------------------------------

/** Also a profile whose address cannot get any email: the correction is its only way out. */
const correctable = ({ blocks }: Loaded) => !(['deleted', 'merged', 'has_account', 'address_has_account', 'recovery', 'address_recovered', 'address_recovery'] as const).some((block) => blocks.includes(block));
const CORRECTABLE = `EXISTS (SELECT 1 FROM people p WHERE p.id=$subject AND p.email=$email AND NOT ${RULES.deleted} AND NOT ${RULES.merged}
  AND NOT ${RULES.verified_address} AND NOT ${RULES.recovery}) AND ${NO_ACCOUNT} AND NOT ${ADDRESS_RECOVERY}`;
export type CorrectAddressResult = Readonly<{ status: 'step_up_required' | 'corrected' | 'changed' | 'invalid' | 'in_use' }>;

/**
 * Replaces an address that nobody has confirmed. The new one must be free, as for a new profile. The change closes an
 * open invitation, and the link of the profile to the old address ends, so staff still see who had it.
 */
export async function correctProfileAddress(db: AppDb, input: Actor & { address: string; newAddress: string }): Promise<CorrectAddressResult> {
  if (!await canPerformSensitivePersonAction(db, input.actorPersonId, input.assurance, input.nowEpochSeconds)) return { status: 'step_up_required' };
  const next = normalizeEmail(input.newAddress);
  if (next === null || isPlaceholder(next)) return { status: 'invalid' };
  const loaded = await load(db, input.personId, input.campusId);
  if (!loaded || !correctable(loaded) || (loaded.address ?? '') !== input.address || next === loaded.address) return { status: 'changed' };
  if (await hasEmailIdentityCollision(db, next)) return { status: 'in_use' };
  const { person } = loaded;
  // An address that cannot get any email has no contact point, and gets none.
  const old = loaded.address === null ? null : loaded.contactPointId ?? (await upsertContactPoint(db, { kind: 'email', value: person.email })).id;
  const campus = loaded.campus?.id ?? await db.prepare('SELECT id FROM campuses WHERE is_default=1').first<number>('id');
  const contact = { normalized: next, display: input.newAddress.trim() };
  try {
    await batch(db, [
      ...(old === null ? locks(db, [], [person.id]) : lockAddress(db, person.id, old)),
      guardedAudit(db, 'person_address_corrected', `${ACTOR} AND ${CORRECTABLE}`, { actor: input.actorPersonId, campus, contact: old, email: person.email,
        subject: person.id, metadata: '{}' }),
      staffContactPointStatement(db, contact),
      ...(old === null ? [] : [
        db.prepare("UPDATE person_contact_links SET ended_at=datetime('now'),is_primary=0 WHERE person_id=?1 AND contact_point_id=?2 AND ended_at IS NULL").bind(person.id, old)]),
      ...moveEmail(db, person.id, person.display_name, next),
      ...staffContactRecheckStatements(db, contact),
      db.prepare(`INSERT INTO person_contact_links(person_id,contact_point_id,kind,source,notification_enabled)
        SELECT CAST(?1 AS INTEGER),c.id,'email','admin_people',1 FROM contact_points c WHERE c.kind='email' AND c.normalized_value=?2`).bind(person.id, next),
    ]);
  } catch (error) {
    if (isUniqueViolation(error) || databaseErrorMentions(error, ADDRESS_RESERVED)) return { status: 'in_use' };
    console.error('address was not corrected', error instanceof Error ? error.message : 'unknown');
    return { status: 'changed' };
  }
  return { status: 'corrected' };
}
