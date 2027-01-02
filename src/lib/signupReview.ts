// "Sign-ups to check": staff decide what happens to a sign-up whose confirmed address already belongs to a
// profile, a household or another system. One row per address, one decision for all its open requests.
//
// The case (identity_account_review_cases) carries the decision, the person who made it and the time. The internal
// record of a serving application (identity_business_intents) stays at "review" on purpose. Its triggers let a
// record go on only with a code from the mailbox, which keeps records from being attached without proof, and a staff
// decision is no such proof. Case and record share the operation number (signup_operation_id).
import { canPerformSensitivePersonAction } from './adminDb';
import type { AppDb, AppStatement } from './appDb';
import { signupObstacle } from './identityAccount';
import { exactIdentityPersonCanonicalKeyStatement } from './identityCanonical';
import { adultBirthday } from './adultRule';
import { findVerifiedContactOwner } from './identityDb';
import { IDENTITY_MERGE_REFERENCE_REGISTRY } from './identityMergeRegistry';
import { normalizeEmail } from './identityNormalize';
import { expireEndedRecoveries } from './identityRecoveryExpiry';
import { intLit } from './regAdminCore';
import type { SessionAssurance } from './sessionAssurance';

export const SIGNUP_REVIEW_DECISIONS = ['same_person', 'new_account', 'add_campus', 'decline', 'sign_up_again', 'close'] as const;
export type SignupReviewDecision = typeof SIGNUP_REVIEW_DECISIONS[number];
export type SignupReviewBlock =
  | 'several_profiles' | 'deleted' | 'merged' | 'verified_address' | 'recovery' | 'address_recovery'
  | 'child' | 'rights' | 'leadership' | 'other_campus' | 'inactive_owner' | 'deleted_owner' | 'address_recovered' | 'too_many_profiles';
export type PutBackBlock = 'account_in_use' | 'profile_changed' | 'recovery' | 'address_recovery';
export type SignupReviewRefusal = SignupReviewBlock | PutBackBlock | 'not_offered' | 'already_decided' | 'changed';

// The rules and steps below that are exported are also those of a sign-in invitation (signinInvitation.ts).
export type Values = Record<string, string | number | null>;

/** `$name` becomes a numbered parameter, so that one rule can be used in the page query and in the write. */
export function named(db: AppDb, sql: string, values: Values): AppStatement {
  const used: string[] = [];
  const text = sql.replace(/\$([a-z]+)/giu, (_, name: string) => {
    if (!(name in values)) throw new Error(`signup_review_parameter_${name}`);
    if (!used.includes(name)) used.push(name);
    return `?${used.indexOf(name) + 1}`;
  });
  const statement = db.prepare(text);
  return used.length ? statement.bind(...used.map((name) => values[name])) : statement;
}

// ---------------------------------------------------------------------------
// Rules. Each is SQL that is true for the profile `p`.
// ---------------------------------------------------------------------------

/** Uses the address now: an active link, or the email address of the profile, also of a deleted one. */
export const uses = (p: string) => `(EXISTS (SELECT 1 FROM person_contact_links l WHERE l.person_id=${p}.id AND l.contact_point_id=$contact AND l.ended_at IS NULL)
  OR EXISTS (SELECT 1 FROM identity_person_canonical_keys k WHERE k.person_id=${p}.id AND k.is_current=1 AND k.legacy_email_key=$address)
  OR lower(${p}.email)=$address)`;

/**
 * Leads something or has an open follow-up task, in any campus or only in these. A deleted team, group or ministry does
 * not count, nor a task about a deleted person: staff could not take it away there. For an `invitation`, a role that
 * has ended does not count, and a workflow template that gives new tasks to the person does: its page shows neither.
 */
function leads(campusIds?: readonly number[], invitation = false): string {
  const here = (column: string) => campusIds ? ` AND ${column} IN (${campusIds.map(intLit).join(',')})` : '';
  return `(EXISTS (SELECT 1 FROM team_members x JOIN teams t ON t.id=x.team_id AND t.deleted_at IS NULL${here('t.campus_id')} WHERE x.person_id=p.id AND x.is_leader=1)
    OR EXISTS (SELECT 1 FROM group_members x JOIN groups g ON g.id=x.group_id AND g.deleted_at IS NULL${here('g.campus_id')} WHERE x.person_id=p.id AND x.is_admin=1 AND x.removed_at IS NULL)
    OR EXISTS (SELECT 1 FROM ministries x WHERE x.leader_person_id=p.id AND x.deleted_at IS NULL${here('x.campus_id')})
    OR EXISTS (SELECT 1 FROM fellowships x WHERE x.coordinator_id=p.id${here('x.campus_id')})
    OR EXISTS (SELECT 1 FROM fellowship_members x WHERE x.person_id=p.id AND x.role='coordinator'${invitation ? ' AND x.active=1' : ''}${here('x.campus_id')})
    OR EXISTS (SELECT 1 FROM planning_event_coordinators x JOIN planning_events e ON e.id=x.event_id WHERE x.person_id=p.id${here('e.campus_id')})
    OR EXISTS (SELECT 1 FROM event_admins x JOIN reg_events e ON e.id=x.reg_event_id WHERE x.person_id=p.id${here('e.campus_id')})
    OR EXISTS (SELECT 1 FROM reg_event_access x JOIN reg_events e ON e.id=x.event_id WHERE x.person_id=p.id${here('e.campus_id')})
    OR EXISTS (SELECT 1 FROM workflow_tasks x JOIN workflow_runs w ON w.id=x.run_id AND w.status='active' JOIN people s ON s.id=w.person_id AND s.deleted_at IS NULL
      WHERE x.assignee_id=p.id AND x.status IN ('pending','in_progress')${here('x.campus_id')})
    OR EXISTS (SELECT 1 FROM learning_identity_links x JOIN learning_enrollments e ON e.identity_link_id=x.id
      WHERE x.person_id=p.id AND e.role='teacher'${invitation ? " AND e.state<>'inactive'" : ''}${here('e.campus_id')})${invitation ? `
    OR EXISTS (SELECT 1 FROM workflow_templates x WHERE x.default_assignee_id=p.id AND x.enabled=1)` : ''})`;
}

/**
 * What would count again in these campuses with an active membership: a leadership there, and for the main campus the
 * rights in the profile itself, from which the profile form writes that membership. A super administrator has them anyway.
 */
const returning = (campusIds: readonly number[]) => ({
  leadership: leads(campusIds),
  rights: `(p.super_admin=0 AND (p.role<>'member' OR p.finance=1 OR p.admin_areas<>'')
    AND EXISTS (SELECT 1 FROM campuses z WHERE z.is_default=1 AND z.id IN (${campusIds.map(intLit).join(',')})))`,
});

/** Staff switched the profile off. A hidden profile from a visitor card or a group was never switched on (regKnown.ts). */
const SWITCHED_OFF = `(p.active=0 AND NOT (p.identity_state='provisional' AND COALESCE(p.provisional_source,'') NOT IN ('admin_people','people_import')))`;
/**
 * What decides whether `p` can sign in, and which memberships in these campuses have ended. "Same person" changes all of
 * it, so the page sends it back and the write compares it: somebody who is switched off meanwhile is not let in.
 */
const stateOf = (campusIds: readonly number[]) => `(CAST(p.active AS TEXT)||'/'||p.identity_state||'/'||COALESCE(p.provisional_source,'')||'/'||COALESCE(p.auth_disabled_at,'')${
  campusIds.map((id) => `||CASE WHEN EXISTS (SELECT 1 FROM campus_memberships m WHERE m.person_id=p.id AND m.campus_id=${intLit(id)} AND m.active=0) THEN '/${intLit(id)}' ELSE '' END`).join('')})`;

export const RULES = {
  deleted: 'p.deleted_at IS NOT NULL',
  merged: "(p.identity_state='merged' OR p.merged_into_person_id IS NOT NULL OR EXISTS (SELECT 1 FROM person_merge_redirects r WHERE r.loser_person_id=p.id))",
  // Account recovery warns every verified address of a profile and waits for it, so none is taken away here.
  verified_address: 'EXISTS (SELECT 1 FROM verified_contact_owners v WHERE v.person_id=p.id)',
  recovery: "EXISTS (SELECT 1 FROM identity_recovery_cases r WHERE r.person_id=p.id AND r.state='open' AND r.expires_at>datetime('now'))",
  // The same rule as for adding somebody to a group: the household role, or less than 18 years old.
  child: "(COALESCE(p.birthday,'')>$adultborn OR EXISTS (SELECT 1 FROM household_members x WHERE x.person_id=p.id AND x.role='child'))",
  rights: `(p.role<>'member' OR p.finance=1 OR p.super_admin=1 OR p.admin_areas<>'' OR EXISTS (
    SELECT 1 FROM campus_memberships m WHERE m.person_id=p.id AND (m.role<>'member' OR m.finance=1 OR m.admin_areas<>'')))`,
  leadership: leads(),
} as const;
/** The leadership that an invitation to sign in refuses. */
export const INVITATION_LEADERSHIP = leads(undefined, true);
type ProfileRule = keyof typeof RULES;
const SAME_PERSON_RULES: ProfileRule[] = ['deleted', 'merged', 'child', 'verified_address', 'recovery', 'rights', 'leadership'];
const NEW_ACCOUNT_RULES: ProfileRule[] = ['merged', 'verified_address', 'recovery'];
/** What the page says instead of `verified_address` when the owner cannot sign in. */
const OWNER_BLOCKS: SignupReviewBlock[] = ['inactive_owner', 'deleted_owner'];
/** More profiles than this would need too many statements in one decision. */
const MAX_PROFILES = 10;

/**
 * A recovery reserves the address, also after it has succeeded; the database then refuses any other link to it. One
 * that has ended is marked as expired in the batch of the decision, which releases the address.
 */
export const ADDRESS_RECOVERED = `EXISTS (SELECT 1 FROM identity_recovery_holds h JOIN identity_recovery_cases r ON r.id=h.case_id
    WHERE h.reachable_contact_point_id=$contact AND r.state='approved')`;
export const ADDRESS_RECOVERY = `(${ADDRESS_RECOVERED}
  OR EXISTS (SELECT 1 FROM identity_recovery_holds h JOIN identity_recovery_cases r ON r.id=h.case_id
    WHERE h.reachable_contact_point_id=$contact AND r.state='open' AND r.expires_at>datetime('now'))
  OR EXISTS (SELECT 1 FROM identity_recovery_cases r WHERE r.contact_point_id=$contact AND r.state='open' AND r.expires_at>datetime('now')))`;

export const ACTOR = `EXISTS (SELECT 1 FROM people a WHERE a.id=$actor AND a.role='admin' AND a.super_admin=1 AND a.active=1
  AND a.deleted_at IS NULL AND a.identity_state='active' AND a.auth_disabled_at IS NULL)`;
/** Every request of the decision still waits. Another administrator, with one campus selected, can have decided only some of them. */
const allOpen = (open: readonly CaseRow[]) =>
  open.length === 0 ? '(1=0)' : `(SELECT count(*) FROM identity_account_review_cases c WHERE c.state='open' AND c.id IN (${open.map((row) => intLit(row.id)).join(',')}))=${open.length}`;
export const NO_ACCOUNT = 'NOT EXISTS (SELECT 1 FROM verified_contact_owners v WHERE v.contact_point_id=$contact)';

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

type CaseRow = {
  id: number; campus_id: number; campus_name: string; campus_slug: string; campus_active: number; state: 'open' | 'approved' | 'rejected' | 'dismissed'; resolution: string | null;
  created_at: string; resolved_at: string | null; reviewer_name: string | null; operation_id: string; observation_id: number;
  reserved_person_id: number; requested_display_name: string; requested_normalized_name: string; challenge_id: number;
  contact_point_id: number; address: string; team_id: number | null; position_id: number | null; message: string | null;
  team_name: string | null; team_open: number;
};
// A guest who registered for an event or gave a gift did not ask for an account, so those records are not in the list.
const ASKS_FOR_ACCOUNT = `op.operation_id=c.operation_id AND op.kind='signup' AND NOT EXISTS (
    SELECT 1 FROM identity_business_intents g WHERE g.signup_operation_id=op.operation_id AND g.kind IN ('registration','giving_checkout'))`;
/** A sign-up with the address is in the list. */
export const SIGNUP_WAITING = `EXISTS (SELECT 1 FROM identity_account_review_cases c JOIN identity_account_operations op ON ${ASKS_FOR_ACCOUNT}
  JOIN identity_challenges h ON h.id=op.challenge_id WHERE c.state='open' AND h.contact_point_id=$contact)`;
const CASES = `SELECT c.id,c.campus_id,cs.name campus_name,cs.slug campus_slug,cs.active campus_active,c.state,c.resolution,c.created_at,c.resolved_at,
    reviewer.display_name reviewer_name,op.operation_id,op.observation_id,op.reserved_person_id,op.requested_display_name,
    op.requested_normalized_name,op.challenge_id,ch.contact_point_id,cp.normalized_value address,ti.team_id,ti.position_id,ti.message,
    (SELECT n.name FROM team_i18n n WHERE n.team_id=ti.team_id ORDER BY CASE n.locale WHEN $lang THEN 0 WHEN 'en' THEN 1 ELSE 2 END,n.locale LIMIT 1) team_name,
    CASE WHEN EXISTS (SELECT 1 FROM teams t WHERE t.id=ti.team_id AND t.campus_id=c.campus_id AND t.deleted_at IS NULL) THEN 1 ELSE 0 END team_open
  FROM identity_account_review_cases c
  JOIN identity_account_operations op ON ${ASKS_FOR_ACCOUNT}
  JOIN identity_challenges ch ON ch.id=op.challenge_id
  JOIN contact_points cp ON cp.id=ch.contact_point_id
  JOIN campuses cs ON cs.id=c.campus_id
  LEFT JOIN people reviewer ON reviewer.id=c.reviewer_person_id
  LEFT JOIN identity_business_intents bi ON bi.signup_operation_id=op.operation_id AND bi.kind='team_application'
  LEFT JOIN identity_team_application_intents ti ON ti.intent_id=bi.intent_id`;
const IN_SCOPE = '(CAST($campus AS INTEGER) IS NULL OR c.campus_id=$campus)';

export type SignupReviewRow = Readonly<{
  caseId: number; address: string; names: string[]; campuses: string[]; requests: number; application: boolean; latestAt: string;
}>;
export type DecidedSignupReview = Readonly<{
  caseId: number; address: string; name: string; campus: string; resolution: string; decidedAt: string; decidedBy: string | null;
}>;

/** Open sign-ups, one row for each address, the newest first. `campusId` null means all campuses. */
export async function listSignupReviews(db: AppDb, campusId: number | null): Promise<SignupReviewRow[]> {
  const { results } = await named(db, `${CASES} WHERE c.state='open' AND ${IN_SCOPE} ORDER BY c.created_at DESC,c.id DESC LIMIT 500`,
    { campus: campusId, lang: 'en' }).all<CaseRow>();
  const rows = new Map<number, { caseId: number; address: string; names: string[]; campuses: string[]; requests: number; application: boolean; latestAt: string }>();
  for (const item of results) {
    const row = rows.get(item.contact_point_id) ?? { caseId: item.id, address: item.address, names: [], campuses: [], requests: 0, application: false, latestAt: item.created_at };
    row.requests++;
    if (!row.names.includes(item.requested_display_name)) row.names.push(item.requested_display_name);
    if (!row.campuses.includes(item.campus_name)) row.campuses.push(item.campus_name);
    if (item.team_id !== null) row.application = true;
    rows.set(item.contact_point_id, row);
  }
  return [...rows.values()];
}

/** The last decisions, so that a wrong one can be found and put back. */
export async function listDecidedSignupReviews(db: AppDb, campusId: number | null): Promise<DecidedSignupReview[]> {
  const { results } = await named(db, `${CASES} WHERE c.state<>'open' AND c.resolution<>'with_other_request' AND ${IN_SCOPE}
    ORDER BY c.resolved_at DESC,c.id DESC LIMIT 30`, { campus: campusId, lang: 'en' }).all<CaseRow>();
  return results.map((row) => ({ caseId: row.id, address: row.address, name: row.requested_display_name, campus: row.campus_name,
    resolution: row.resolution ?? '', decidedAt: row.resolved_at ?? '', decidedBy: row.reviewer_name }));
}

export type SignupReviewProfile = Readonly<{
  id: number; name: string; deleted: boolean;
  /** Staff switched it off; "same person" makes it active again. */
  inactive: boolean;
  /** Goes back with the decision, see `stateOf`. Empty for a profile of another campus. */
  state: string;
  lang: string | null; blocks: SignupReviewBlock[];
  /** Null for a profile of another campus: the row says only that. */
  holds: Readonly<{
    household: string | null; householdMembers: number; managesHousehold: boolean; followUps: number; followUpTemplates: number; children: number; groups: number; teams: number; registrations: number; gifts: number;
    notes: number; newcomerCards: number; birthday: boolean; postalAddress: boolean; phone: boolean; planningCenter: boolean;
  }> | null;
}>;
export type SignupReview = Readonly<{
  caseId: number; campusId: number; campusSlug: string; state: CaseRow['state']; resolution: string | null; decidedAt: string | null; decidedBy: string | null;
  address: string; contactPointId: number;
  /** The name index is not finished, so a profile with this address can be missing. Each reading goes on with it. */
  indexing: boolean;
  /** The campuses where the person can sign in after an approval. Requests with another name do not count. */
  campuses: ReadonlyArray<Readonly<{ id: number; name: string }>>;
  requests: ReadonlyArray<Readonly<{ caseId: number; name: string; campus: string; at: string; team: string | null; message: string | null; filed: boolean }>>;
  /** Profiles that use the address now, and people who had it before. */
  profiles: SignupReviewProfile[]; earlier: ReadonlyArray<Readonly<{ id: number; name: string; deleted: boolean }>>;
  households: string[]; planningCenter: boolean;
  /**
   * The account that has this address by now. The name is empty for an account of another campus. `missing` lists those of
   * `campuses` in which the account is no active member, so that the person cannot sign in there.
   */
  account: Readonly<{ id: number; name: string; lang: string | null; missing: ReadonlyArray<Readonly<{ id: number; name: string }>> }> | null;
  /** The decisions that make sense here. A list that is not empty says why one is refused. */
  decisions: Partial<Record<SignupReviewDecision, SignupReviewBlock[]>>;
  putBack: Readonly<{ blocks: PutBackBlock[] }> | null;
}>;

type Loaded = { view: SignupReview; primary: CaseRow; open: CaseRow[]; releases: Release[] };

async function load(db: AppDb, input: { caseId: number; campusId: number | null; lang?: string }): Promise<Loaded | null> {
  if (!Number.isSafeInteger(input.caseId) || input.caseId < 1 || input.caseId > 2_147_483_647) return null;
  const lang = input.lang ?? 'en';
  let primary = await named(db, `${CASES} WHERE c.id=$case AND ${IN_SCOPE}`, { case: input.caseId, campus: input.campusId, lang }).first<CaseRow>();
  if (!primary) return null;
  const open = primary.state !== 'open' ? [] : (await named(db, `${CASES} WHERE ch.contact_point_id=$contact AND c.state='open' AND ${IN_SCOPE}
    ORDER BY c.created_at DESC,c.id DESC`, { contact: primary.contact_point_id, campus: input.campusId, lang }).all<CaseRow>()).results;
  // Decided between these two readings: read it again as a decided one.
  if (primary.state === 'open' && open.length === 0) return load(db, input);
  // The newest request speaks for the address, whichever one was opened.
  primary = open[0] ?? primary;
  const contact = { id: primary.contact_point_id, kind: 'email' as const, normalizedValue: primary.address, displayValue: primary.address };
  const shown = open.length ? open : [primary];
  const campuses = campusesOf(shown, primary);
  const base = {
    caseId: primary.id, campusId: primary.campus_id, campusSlug: primary.campus_slug, state: primary.state, resolution: primary.resolution,
    decidedAt: primary.resolved_at, decidedBy: primary.reviewer_name, address: primary.address, contactPointId: contact.id, indexing: false, campuses,
    requests: shown.map((row) => ({ caseId: row.id, name: row.requested_display_name, campus: row.campus_name, at: row.created_at,
      team: row.team_name, message: row.message, filed: files(row, primary) })),
  };
  if (primary.state !== 'open') {
    const releases = primary.resolution === 'new_account' ? await releasesOf(db, primary) : [];
    return { primary, open, releases, view: { ...base, profiles: [], earlier: [], households: [], planningCenter: false, account: null, decisions: {},
      putBack: releases.length ? { blocks: await putBackBlocks(db, primary, releases) } : null } };
  }

  // Also finishes the name and email index, which the search for profiles below reads.
  const obstacle = await signupObstacle(db, contact);
  const values: Values = { contact: contact.id, address: contact.normalizedValue, campus: input.campusId, adultborn: adultBirthday() };
  const [owner, profiles, earlier, others] = await Promise.all([
    findVerifiedContactOwner(db, { kind: 'email', value: contact.normalizedValue }),
    readProfiles(db, values, campuses.map((campus) => campus.id)),
    named(db, `SELECT p.id,p.display_name name,CASE WHEN p.deleted_at IS NULL THEN 0 ELSE 1 END deleted FROM people p
      WHERE NOT ${uses('p')} AND (EXISTS (SELECT 1 FROM person_contact_links e WHERE e.person_id=p.id AND e.contact_point_id=$contact)
        OR EXISTS (SELECT 1 FROM identity_observations o WHERE o.linked_person_id=p.id AND o.normalized_email=$address))
        AND (CAST($campus AS INTEGER) IS NULL OR EXISTS (SELECT 1 FROM campus_memberships m WHERE m.person_id=p.id AND m.campus_id=$campus))
      ORDER BY p.id LIMIT 10`, values).all<{ id: number; name: string; deleted: number }>(),
    named(db, `SELECT 'household' kind,h.name FROM household_contact_links l JOIN households h ON h.id=l.household_id WHERE l.contact_point_id=$contact
        AND (CAST($campus AS INTEGER) IS NULL OR l.campus_id=$campus)
      UNION SELECT 'planning_center',NULL FROM identity_observations o WHERE o.normalized_email=$address AND o.source='planning_center'
      UNION SELECT 'address_recovery',CASE WHEN ${ADDRESS_RECOVERED} THEN 'done' END FROM campuses z WHERE z.is_default=1 AND ${ADDRESS_RECOVERY}`, values)
      .all<{ kind: string; name: string | null }>(),
  ]);
  const account = owner ? await named(db, `SELECT p.id,CASE WHEN CAST($scope AS INTEGER) IS NULL
      OR EXISTS (SELECT 1 FROM campus_memberships m WHERE m.person_id=p.id AND m.campus_id=$scope) THEN p.display_name ELSE '' END name,p.lang FROM people p WHERE p.id=$person`,
  { person: owner.personId, scope: input.campusId }).first<{ id: number; name: string; lang: string | null }>() : null;
  const member = new Set(account ? (await db.prepare('SELECT campus_id id FROM campus_memberships WHERE person_id=?1 AND active=1')
    .bind(account.id).all<{ id: number }>()).results.map((row) => row.id) : []);
  const missing = campuses.filter((campus) => !member.has(campus.id));
  const indexing = obstacle === 'canonical_registry_stale';

  const reserved: SignupReviewBlock[] = others.results.filter((row) => row.kind === 'address_recovery')
    .map((row) => row.name === 'done' ? 'address_recovered' : 'address_recovery');
  const decisions: SignupReview['decisions'] = {};
  if (indexing) { /* The sign-up itself waits for the index as well. */ }
  else if (account) {
    // The same mailbox as the account. Without a membership the person could not sign in in the campus of the request.
    // A family can share it, so staff can also decline.
    if (missing.length) { decisions.add_campus = account.name === '' ? ['other_campus'] : await returningBlocks(db, account.id, missing.map((campus) => campus.id)); decisions.decline = []; }
    else {
      decisions.close = [];
      // Somebody with another name asked for another campus, and this account does not open it.
      if (open.some((row) => !member.has(row.campus_id))) decisions.decline = [];
    }
  }
  else if (obstacle === null) decisions.sign_up_again = [];
  else {
    const only = (rules: readonly SignupReviewBlock[]) => profiles.flatMap((profile) => profile.blocks.filter((block) => rules.includes(block)));
    if (profiles.length === 1) decisions.same_person = [...new Set([...only([...SAME_PERSON_RULES, ...OWNER_BLOCKS, 'other_campus']), ...reserved])];
    if (profiles.length > 1) decisions.same_person = ['several_profiles'];
    decisions.new_account = [...new Set([...only([...NEW_ACCOUNT_RULES, ...OWNER_BLOCKS, 'other_campus']), ...reserved])];
    if (profiles.length > MAX_PROFILES) decisions.new_account = ['too_many_profiles'];
    decisions.decline = [];
  }
  return { primary, open, releases: [], view: { ...base, indexing, profiles, decisions, putBack: null,
    earlier: earlier.results.map((row) => ({ id: row.id, name: row.name, deleted: row.deleted === 1 })),
    households: others.results.filter((row) => row.kind === 'household').map((row) => row.name ?? ''),
    planningCenter: others.results.some((row) => row.kind === 'planning_center'),
    account: account ? { ...account, missing } : null } };
}

export async function getSignupReview(db: AppDb, input: { caseId: number; campusId: number | null; lang?: string }): Promise<SignupReview | null> {
  return (await load(db, input))?.view ?? null;
}

async function returningBlocks(db: AppDb, personId: number, campusIds: number[]): Promise<SignupReviewBlock[]> {
  const rules = returning(campusIds);
  const row = await named(db, `SELECT CASE WHEN ${rules.rights} THEN 1 ELSE 0 END rights,CASE WHEN ${rules.leadership} THEN 1 ELSE 0 END leadership
    FROM people p WHERE p.id=$person`, { person: personId }).first<{ rights: number; leadership: number }>();
  return (['rights', 'leadership'] as const).filter((rule) => row?.[rule] === 1);
}

/** One mailbox can serve a family, so only requests with the name of the newest one are for the same person. */
const sameName = (row: CaseRow, primary: CaseRow) => row.requested_normalized_name === primary.requested_normalized_name;
function files(row: CaseRow, primary: CaseRow): boolean {
  return row.team_id !== null && row.team_open === 1 && sameName(row, primary);
}
function campusesOf(open: CaseRow[], primary: CaseRow): { id: number; name: string }[] {
  return [...new Map(open.filter((row) => sameName(row, primary)).map((row) => [row.campus_id, { id: row.campus_id, name: row.campus_name }])).values()];
}

function blocksOf(row: Record<string, unknown>): SignupReviewBlock[] {
  const blocks = (Object.keys(RULES) as ProfileRule[]).filter((rule) => row[rule] === 1);
  if (row.verified_address !== 1 || row.merged === 1 || (row.deleted !== 1 && row.active === 1)) return blocks;
  return [row.deleted === 1 ? 'deleted_owner' : 'inactive_owner', ...blocks.filter((block) => block !== 'deleted' && block !== 'verified_address')];
}

async function readProfiles(db: AppDb, values: Values, campusIds: number[]): Promise<SignupReviewProfile[]> {
  const count = (from: string) => `(SELECT count(*) FROM ${from})`;
  const flag = (rule: string) => `CASE WHEN ${rule} THEN 1 ELSE 0 END`;
  const rules = Object.keys(RULES) as ProfileRule[];
  type Row = Record<string, number> & { name: string; state: string; lang: string | null; household: string | null };
  const { results } = await named(db, `SELECT p.id,p.display_name name,p.lang,p.active,${flag(SWITCHED_OFF)} switched_off,${stateOf(campusIds)} state,
      ${rules.map((rule) => `${flag(RULES[rule])} ${rule}`).join(',')},
      ${flag('CAST($campus AS INTEGER) IS NOT NULL AND NOT EXISTS (SELECT 1 FROM campus_memberships m WHERE m.person_id=p.id AND m.campus_id=$campus)')} other_campus,
      (SELECT h.name FROM household_members hm JOIN households h ON h.id=hm.household_id AND h.deleted_at IS NULL WHERE hm.person_id=p.id) household,
      ${count('household_members x JOIN household_members me ON me.household_id=x.household_id WHERE me.person_id=p.id')} household_members,
      ${flag('EXISTS (SELECT 1 FROM household_members x JOIN households h ON h.id=x.household_id AND h.deleted_at IS NULL WHERE x.person_id=p.id AND x.is_owner=1)')} manages_household,
      ${count('workflow_tasks x WHERE x.assignee_id=p.id')} follow_ups,
      ${count('workflow_templates x WHERE x.default_assignee_id=p.id')} follow_up_templates,
      ${count("household_members x JOIN household_members me ON me.household_id=x.household_id WHERE me.person_id=p.id AND x.role='child'")} children,
      ${count('group_members x WHERE x.person_id=p.id AND x.removed_at IS NULL')} groups_count,
      ${count('team_members x WHERE x.person_id=p.id')} teams_count,
      ${count('registrations x WHERE x.person_id=p.id')} registrations_count,
      ${db.supportsRowLocks ? count('gifts x WHERE x.person_id=p.id') : '0'} gifts_count,
      ${count('person_notes x WHERE x.person_id=p.id AND x.deleted_at IS NULL')} notes_count,
      ${count('newcomer_submissions x WHERE x.linked_person_id=p.id')} newcomer_count,
      ${flag('p.birthday IS NOT NULL')} birthday,${flag("p.address IS NOT NULL AND p.address<>''")} postal_address,
      ${flag("(p.phone IS NOT NULL AND p.phone<>'') OR EXISTS (SELECT 1 FROM person_contact_links x WHERE x.person_id=p.id AND x.kind='phone' AND x.ended_at IS NULL)")} phone,
      ${flag('EXISTS (SELECT 1 FROM planning_center_person_mappings x WHERE x.person_id=p.id)')} planning_center
    FROM people p WHERE ${uses('p')} ORDER BY p.id LIMIT ${MAX_PROFILES + 1}`, values).all<Row>();
  return results.map((row) => {
    const elsewhere = row.other_campus === 1;
    return {
      id: row.id, name: elsewhere ? '' : row.name, deleted: row.deleted === 1, lang: row.lang,
      inactive: !elsewhere && row.switched_off === 1, state: elsewhere ? '' : row.state,
      blocks: elsewhere ? ['other_campus'] : blocksOf(row),
      holds: elsewhere ? null : {
        household: row.household, householdMembers: row.household_members, managesHousehold: row.manages_household === 1,
        followUps: row.follow_ups, followUpTemplates: row.follow_up_templates, children: row.children, groups: row.groups_count, teams: row.teams_count,
        registrations: row.registrations_count, gifts: row.gifts_count, notes: row.notes_count, newcomerCards: row.newcomer_count, birthday: row.birthday === 1,
        postalAddress: row.postal_address === 1, phone: row.phone === 1, planningCenter: row.planning_center === 1,
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Deciding
// ---------------------------------------------------------------------------

export type SignupReviewResult =
  | Readonly<{ status: 'step_up_required' }>
  | Readonly<{ status: 'refused'; reason: SignupReviewRefusal }>
  | Readonly<{ status: 'done'; personId: number | null; notice: 'ready' | 'declined' | 'again' | null; to: string; lang: string | null; campusId: number; campusSlug: string;
    /** False for a closed campus: no link of the site opens there. */
    campusOpen: boolean }>;
type Actor = { caseId: number; campusId: number | null; actorPersonId: number; assurance: SessionAssurance | null; nowEpochSeconds?: number };

/**
 * PostgreSQL locks the cases and then the people, so that a second decision waits here and then finds the case
 * closed, and nothing can be added to a locked person meanwhile. D1 runs one batch after the other. A decision about
 * the address comes after the account recoveries that have ended, in the order of identityRecoveryExpiry.ts.
 */
export function locks(db: AppDb, caseIds: number[], personIds: number[], contactPointId: number | null = null): AppStatement[] {
  const ended = contactPointId === null ? [] : expireEndedRecoveries(db, new Date().toISOString().slice(0, 19).replace('T', ' '), contactPointId);
  if (!db.supportsRowLocks) return ended;
  const rows = (table: string, ids: number[]) => ids.length
    ? [db.prepare(`SELECT id FROM ${table} WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id FOR UPDATE`).bind(...ids)] : [];
  return [db.prepare('SET TRANSACTION ISOLATION LEVEL READ COMMITTED'), ...ended, ...rows('identity_account_review_cases', caseIds), ...rows('people', personIds)];
}

/** The audit entry is the check: without a campus it is refused, and the whole batch with it. */
export function guardedAudit(db: AppDb, event: string, condition: string, values: Values & { subject: number | null; metadata: string }): AppStatement {
  return named(db, `INSERT INTO identity_audit_events(campus_id,event_type,actor_person_id,subject_person_id,contact_point_id,metadata_json)
    SELECT CASE WHEN ${condition} THEN CAST($campus AS INTEGER) ELSE NULL END,'${event}',CAST($actor AS INTEGER),CAST($subject AS INTEGER),
      CAST($contact AS INTEGER),CAST($metadata AS TEXT)`, values);
}

function closeCases(db: AppDb, primary: CaseRow, open: CaseRow[], actor: number, state: string, resolution: string, personId: number | null): AppStatement[] {
  return open.flatMap((row) => {
    const main = row.id === primary.id;
    return [
      db.prepare(`UPDATE identity_account_review_cases SET state=?1,resolution=?2,reviewer_person_id=?3,resolved_at=datetime('now') WHERE id=?4 AND state='open'`)
        .bind(main ? state : 'dismissed', main ? resolution : 'with_other_request', actor, row.id),
      main && personId !== null
        ? db.prepare("UPDATE identity_observations SET status='linked',linked_person_id=?1,updated_at=datetime('now') WHERE id=?2").bind(personId, row.observation_id)
        : db.prepare("UPDATE identity_observations SET status='dismissed',updated_at=datetime('now') WHERE id=?1 AND linked_person_id IS NULL").bind(row.observation_id),
    ];
  });
}

/** The confirmed address becomes the sign-in address of the person. An active link must exist. */
function ownership(db: AppDb, primary: CaseRow, generation: number, personId: number, previous: number | null, actor: number): AppStatement[] {
  return [
    db.prepare(`INSERT INTO contact_owner_mutation_claims(contact_point_id,generation,expected_person_id,resulting_person_id,operation)
      VALUES(?1,?2,NULL,?3,'assign')`).bind(primary.contact_point_id, generation + 1, personId),
    db.prepare(`INSERT INTO verified_contact_owners(contact_point_id,person_id,verification_method,challenge_id)
      VALUES(?1,?2,'admin_review',?3)`).bind(primary.contact_point_id, personId, primary.challenge_id),
    db.prepare(`INSERT INTO contact_ownership_events(contact_point_id,person_id,previous_person_id,event_type,actor_person_id,reason)
      VALUES(?1,?2,?3,?4,?5,'signup_review')`).bind(primary.contact_point_id, personId, previous, previous === null ? 'verified' : 'transferred', actor),
  ];
}

function applications(db: AppDb, primary: CaseRow, open: CaseRow[], personId: number): AppStatement[] {
  return open.filter((row) => files(row, primary)).map((row) => db.prepare(`INSERT INTO team_applications(campus_id,person_id,team_id,position_id,message,status)
    SELECT t.campus_id,CAST(?1 AS INTEGER),t.id,(SELECT q.id FROM positions q WHERE q.id=CAST(?2 AS INTEGER) AND q.team_id=t.id AND q.deleted_at IS NULL),CAST(?3 AS TEXT),'P'
    FROM teams t WHERE t.id=?4 AND t.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM team_members m WHERE m.team_id=t.id AND m.person_id=CAST(?1 AS INTEGER))
    ON CONFLICT(person_id,team_id) WHERE status='P' DO NOTHING`).bind(personId, row.position_id, row.message, row.team_id));
}

export async function generationOf(db: AppDb, contactPointId: number): Promise<number> {
  return await db.prepare('SELECT COALESCE(MAX(generation),0) n FROM contact_owner_mutation_claims WHERE contact_point_id=?1')
    .bind(contactPointId).first<number>('n') ?? 0;
}

const not = (rules: readonly ProfileRule[]) => rules.map((rule) => `AND NOT ${RULES[rule]}`).join(' ');
const IN_CAMPUS = '(CAST($scope AS INTEGER) IS NULL OR EXISTS (SELECT 1 FROM campus_memberships m WHERE m.person_id=p.id AND m.campus_id=$scope))';

async function samePerson(db: AppDb, { primary, open, view }: Loaded, input: Actor): Promise<AppStatement[]> {
  const [profile] = view.profiles; const actor = input.actorPersonId;
  const campusIds = view.campuses.map((campus) => campus.id);
  const person = await db.prepare(`SELECT p.email,p.display_name,p.active,p.identity_state,p.provisional_source,p.auth_disabled_at,${stateOf(campusIds)} state FROM people p WHERE p.id=?1`)
    .bind(profile.id).first<{ email: string; display_name: string; active: number; identity_state: string; provisional_source: string | null; auth_disabled_at: string | null; state: string }>();
  if (person?.state !== profile.state) throw new Error('signup_review_profile_changed');
  const ended = (await db.prepare('SELECT campus_id id FROM campus_memberships WHERE person_id=?1 AND active=0').bind(profile.id).all<{ id: number }>())
    .results.map((row) => row.id).filter((id) => campusIds.includes(id));
  // The decision cannot be put back, so the audit history keeps what the profile was.
  const before = { active: person.active, identityState: person.identity_state, provisionalSource: person.provisional_source, authDisabledAt: person.auth_disabled_at, endedCampusIds: ended };
  const values: Values = { case: primary.id, contact: primary.contact_point_id, address: primary.address, actor, campus: primary.campus_id, scope: input.campusId, person: profile.id, state: profile.state, adultborn: adultBirthday() };
  const former = normalizeEmail(person.email);
  const keep = former !== null && former !== primary.address && !isPlaceholder(former) ? former : null;
  return [
    ...locks(db, open.map((row) => row.id), [profile.id], primary.contact_point_id),
    guardedAudit(db, 'signup_review_same_person', `${allOpen(open)} AND ${ACTOR} AND ${NO_ACCOUNT} AND NOT ${ADDRESS_RECOVERY}
      AND (SELECT count(*) FROM people q WHERE ${uses('q')})=1
      AND EXISTS (SELECT 1 FROM people p WHERE p.id=$person AND ${uses('p')} ${not(SAME_PERSON_RULES)} AND ${IN_CAMPUS} AND ${stateOf(campusIds)}=$state)`,
    { ...values, subject: profile.id, metadata: JSON.stringify({ caseId: primary.id, campusIds, before }) }),
    // Another email address of the profile stays on it as a contact.
    ...(keep === null ? [] : [
      db.prepare("INSERT INTO contact_points(kind,normalized_value,display_value) VALUES('email',?1,?2) ON CONFLICT(kind,normalized_value) DO NOTHING").bind(keep, person.email.trim()),
      db.prepare(`INSERT INTO person_contact_links(person_id,contact_point_id,kind,source,is_primary,notification_enabled)
        SELECT CAST(?1 AS INTEGER),c.id,'email','signup_review',0,1 FROM contact_points c WHERE c.kind='email' AND c.normalized_value=?2
          AND NOT EXISTS (SELECT 1 FROM person_contact_links l WHERE l.person_id=CAST(?1 AS INTEGER) AND l.contact_point_id=c.id AND l.ended_at IS NULL)`).bind(profile.id, keep),
    ]),
    db.prepare(`UPDATE people SET email=?1,active=1,identity_state='active',auth_disabled_at=NULL,provisional_source=NULL,
      identity_version=identity_version+1,session_epoch=session_epoch+1,updated_at=datetime('now') WHERE id=?2`).bind(primary.address, profile.id),
    exactIdentityPersonCanonicalKeyStatement(db, { personId: profile.id, email: primary.address, displayName: person.display_name }),
    db.prepare("UPDATE person_contact_links SET is_primary=0 WHERE person_id=?1 AND kind='email' AND ended_at IS NULL AND is_primary=1").bind(profile.id),
    db.prepare(`INSERT INTO person_contact_links(person_id,contact_point_id,kind,source,is_primary,notification_enabled)
      SELECT CAST(?1 AS INTEGER),c.id,'email','signup_review',0,1 FROM contact_points c WHERE c.id=?2
        AND NOT EXISTS (SELECT 1 FROM person_contact_links l WHERE l.person_id=CAST(?1 AS INTEGER) AND l.contact_point_id=c.id AND l.ended_at IS NULL)`)
      .bind(profile.id, primary.contact_point_id),
    db.prepare('UPDATE person_contact_links SET is_primary=1 WHERE person_id=?1 AND contact_point_id=?2 AND ended_at IS NULL').bind(profile.id, primary.contact_point_id),
    ...ownership(db, primary, await generationOf(db, primary.contact_point_id), profile.id, null, actor),
    // An ordinary member of the campuses where the person signed up. Other campuses do not change. A membership is made
    // active again only if it had ended before, not if it ends in this moment.
    ...campusIds.map((id) => db.prepare(`INSERT INTO campus_memberships(campus_id,person_id,role,finance,admin_areas,active) VALUES(?1,?2,'member',0,'',1)
      ON CONFLICT(campus_id,person_id) DO ${ended.includes(id) ? "UPDATE SET active=1,updated_at=datetime('now')" : 'NOTHING'}`).bind(id, profile.id)),
    ...applications(db, primary, open, profile.id),
    ...closeCases(db, primary, open, actor, 'approved', 'same_person', profile.id),
  ];
}

const placeholder = () => `released+${crypto.randomUUID()}@identity.invalid`;
export const isPlaceholder = (email: string) => email.endsWith('@identity.invalid');

async function newAccount(db: AppDb, { primary, open, view }: Loaded, input: Actor): Promise<AppStatement[]> {
  const actor = input.actorPersonId; const ids = view.profiles.map((profile) => profile.id); const campusIds = view.campuses.map((campus) => campus.id);
  const values: Values = { case: primary.id, contact: primary.contact_point_id, address: primary.address, actor, campus: primary.campus_id, scope: input.campusId };
  const rows = (await named(db, `SELECT p.id,p.email,p.display_name,l.id link,l.is_primary,l.notification_enabled FROM people p
    LEFT JOIN person_contact_links l ON l.person_id=p.id AND l.contact_point_id=$contact AND l.ended_at IS NULL WHERE ${uses('p')} ORDER BY p.id`, values)
    .all<{ id: number; email: string; display_name: string; link: number | null; is_primary: number | null; notification_enabled: number | null }>()).results;
  if (rows.length !== ids.length || rows.some((row) => !ids.includes(row.id))) throw new Error('signup_review_profiles_changed');
  return [
    ...locks(db, open.map((row) => row.id), ids, primary.contact_point_id),
    guardedAudit(db, 'signup_review_new_account', `${allOpen(open)} AND ${ACTOR} AND ${NO_ACCOUNT} AND NOT ${ADDRESS_RECOVERY}
      AND (SELECT count(*) FROM people q WHERE ${uses('q')})=${ids.length}`,
    { ...values, subject: null, metadata: JSON.stringify({ caseId: primary.id, personId: primary.reserved_person_id, campusIds }) }),
    ...rows.flatMap((row) => {
      const byEmail = normalizeEmail(row.email) === primary.address; const email = placeholder();
      const release: Release = { caseId: primary.id, byEmail, byLink: row.link !== null, primary: row.is_primary === 1, notify: row.notification_enabled !== 0 };
      return [
        guardedAudit(db, 'signup_review_address_released', `EXISTS (SELECT 1 FROM people p WHERE p.id=$subject AND ${uses('p')} ${not(NEW_ACCOUNT_RULES)} AND ${IN_CAMPUS})`,
          { ...values, subject: row.id, metadata: JSON.stringify(release) }),
        db.prepare("UPDATE person_contact_links SET ended_at=datetime('now'),is_primary=0 WHERE person_id=?1 AND contact_point_id=?2 AND ended_at IS NULL")
          .bind(row.id, primary.contact_point_id),
        ...(byEmail ? moveEmail(db, row.id, row.display_name, email) : []),
      ];
    }),
    db.prepare(`INSERT INTO people(id,display_name,email,role,active,home_campus_id,membership_status,identity_state)
      VALUES(?1,?2,?3,'member',1,?4,'visitor','active')`).bind(primary.reserved_person_id, primary.requested_display_name, primary.address, primary.campus_id),
    // The home campus has its membership already.
    ...campusIds.map((id) => db.prepare(`INSERT INTO campus_memberships(campus_id,person_id,role,finance,admin_areas,active) VALUES(?1,?2,'member',0,'',1)
      ON CONFLICT(campus_id,person_id) DO NOTHING`).bind(id, primary.reserved_person_id)),
    exactIdentityPersonCanonicalKeyStatement(db, { personId: primary.reserved_person_id, email: primary.address, displayName: primary.requested_display_name }),
    db.prepare(`INSERT INTO person_contact_links(person_id,contact_point_id,kind,source,is_primary,notification_enabled)
      VALUES(?1,?2,'email','signup_review',1,1)`).bind(primary.reserved_person_id, primary.contact_point_id),
    ...ownership(db, primary, await generationOf(db, primary.contact_point_id), primary.reserved_person_id, ids[0] ?? null, actor),
    ...applications(db, primary, open, primary.reserved_person_id),
    ...closeCases(db, primary, open, actor, 'approved', 'new_account', primary.reserved_person_id),
  ];
}

/** Every sign-in, link and code of the person ends with the address. */
export function moveEmail(db: AppDb, personId: number, displayName: string, email: string): AppStatement[] {
  return [
    db.prepare(`UPDATE people SET email=?1,identity_version=identity_version+1,session_epoch=session_epoch+1,updated_at=datetime('now') WHERE id=?2`).bind(email, personId),
    exactIdentityPersonCanonicalKeyStatement(db, { personId, email, displayName }),
  ];
}

/** The account with this address becomes an ordinary member of the campuses of the requests. Nothing else changes. */
function addCampus(db: AppDb, { primary, open, view }: Loaded, input: Actor): AppStatement[] {
  const account = view.account!; const actor = input.actorPersonId; const back = returning(account.missing.map((campus) => campus.id));
  return [
    ...locks(db, open.map((row) => row.id), [account.id]),
    guardedAudit(db, 'signup_review_campus_added', `${allOpen(open)} AND ${ACTOR} AND EXISTS (SELECT 1 FROM people p
      JOIN verified_contact_owners v ON v.person_id=p.id AND v.contact_point_id=$contact
      WHERE p.id=$subject AND p.active=1 AND p.deleted_at IS NULL AND p.identity_state='active' AND p.auth_disabled_at IS NULL AND ${IN_CAMPUS}
        AND NOT ${back.rights} AND NOT ${back.leadership})`,
    { case: primary.id, contact: primary.contact_point_id, actor, campus: primary.campus_id, scope: input.campusId, subject: account.id,
      metadata: JSON.stringify({ caseId: primary.id, campusIds: account.missing.map((campus) => campus.id) }) }),
    // Rights from an earlier membership do not come back.
    ...account.missing.map((campus) => db.prepare(`INSERT INTO campus_memberships(campus_id,person_id,role,finance,admin_areas,active) VALUES(?1,?2,'member',0,'',1)
      ON CONFLICT(campus_id,person_id) DO UPDATE SET role='member',finance=0,admin_areas='',active=1,updated_at=datetime('now') WHERE campus_memberships.active=0`)
      .bind(campus.id, account.id)),
    ...applications(db, primary, open, account.id),
    ...closeCases(db, primary, open, actor, 'approved', 'campus_added', account.id),
  ];
}

const CLOSED = {
  decline: ['rejected', 'declined', 'declined'], sign_up_again: ['dismissed', 'sign_up_again', 'again'], close: ['dismissed', 'has_account', null],
} as const;

export async function decideSignupReview(db: AppDb, input: Actor & {
  decision: SignupReviewDecision;
  /** The profiles that the page showed. A decision about others is refused. */
  profileIds: number[];
  /** For "same person": the state of the profile that the page showed. */
  profileState?: string;
}): Promise<SignupReviewResult> {
  if (!await canPerformSensitivePersonAction(db, input.actorPersonId, input.assurance, input.nowEpochSeconds)) return { status: 'step_up_required' };
  const loaded = await load(db, input);
  if (!loaded) return { status: 'refused', reason: 'changed' };
  const { primary, open, view } = loaded; const { decision } = input;
  if (view.state !== 'open') return { status: 'refused', reason: 'already_decided' };
  // The page showed another newest request, or other profiles, than there are now.
  if (primary.id !== input.caseId || view.profiles.map((profile) => profile.id).join() !== [...input.profileIds].sort((a, b) => a - b).join()) {
    return { status: 'refused', reason: 'changed' };
  }
  const blocks = view.decisions[decision];
  if (!blocks) return { status: 'refused', reason: 'not_offered' };
  if (blocks.length) return { status: 'refused', reason: blocks[0] };
  if (decision === 'same_person' && input.profileState !== view.profiles[0].state) return { status: 'refused', reason: 'changed' };
  let personId: number | null = null;
  try {
    if (decision === 'same_person') { personId = view.profiles[0].id; await db.batch(await samePerson(db, loaded, input)); }
    else if (decision === 'new_account') { personId = primary.reserved_person_id; await db.batch(await newAccount(db, loaded, input)); }
    else if (decision === 'add_campus') { personId = view.account!.id; await db.batch(addCampus(db, loaded, input)); }
    else {
      const [state, resolution] = CLOSED[decision];
      await db.batch([
        ...locks(db, open.map((row) => row.id), []),
        guardedAudit(db, `signup_review_${resolution}`, `${allOpen(open)} AND ${ACTOR}`, { case: primary.id, contact: primary.contact_point_id,
          actor: input.actorPersonId, campus: primary.campus_id, subject: view.account?.id ?? null, metadata: JSON.stringify({ caseId: primary.id }) }),
        ...closeCases(db, primary, open, input.actorPersonId, state, resolution, null),
      ]);
    }
  } catch (error) {
    return refusalAfter(db, input, decision, error);
  }
  return { status: 'done', personId, to: primary.address, campusId: primary.campus_id, campusSlug: primary.campus_slug, campusOpen: primary.campus_active === 1,
    notice: decision === 'same_person' || decision === 'new_account' || decision === 'add_campus' ? 'ready' : CLOSED[decision][2],
    lang: decision === 'same_person' ? view.profiles[0].lang : decision === 'add_campus' ? view.account!.lang : null };
}

/** Nothing was stored. Says what is in the way now, which another decision or change may have added meanwhile. */
async function refusalAfter(db: AppDb, input: Actor, decision: SignupReviewDecision, error: unknown): Promise<SignupReviewResult> {
  const now = (await load(db, input))?.view;
  if (now && now.state !== 'open') return { status: 'refused', reason: 'already_decided' };
  const block = now?.decisions[decision]?.[0];
  if (block) return { status: 'refused', reason: block };
  console.error('sign-up decision was not stored', error instanceof Error ? error.message : 'unknown');
  return { status: 'refused', reason: 'changed' };
}

// ---------------------------------------------------------------------------
// Putting an address back
// ---------------------------------------------------------------------------

/** How the profile had the address, kept in the audit history. The address itself is only named by its number. */
type Release = { caseId: number; byEmail: boolean; byLink: boolean; primary: boolean; notify: boolean; personId?: number };

async function releasesOf(db: AppDb, primary: CaseRow): Promise<Release[]> {
  const { results } = await db.prepare(`SELECT subject_person_id,metadata_json FROM identity_audit_events
    WHERE event_type='signup_review_address_released' AND contact_point_id=?1 ORDER BY id`).bind(primary.contact_point_id)
    .all<{ subject_person_id: number; metadata_json: string }>();
  return results.map((row) => ({ ...JSON.parse(row.metadata_json) as Release, personId: row.subject_person_id })).filter((row) => row.caseId === primary.id);
}

// Rows that every new account has, or that only record what happened to it. All other references count as use.
const BOOKKEEPING = new Set(['campus_memberships', 'contact_owner_mutation_claims', 'contact_ownership_events', 'identity_account_operations',
  'identity_account_proof_uses', 'identity_audit_events', 'identity_challenge_proof_uses', 'identity_challenges', 'identity_observations',
  'identity_person_canonical_keys', 'identity_session_delivery_claims', 'identity_session_epoch_claims', 'person_contact_links', 'tokens',
  'verified_contact_owners']);

/** True when something belongs to the account `p`, from the same list of references that a merge uses. */
function inUse(db: AppDb): string {
  const references = IDENTITY_MERGE_REFERENCE_REGISTRY
    .filter(({ table, backend }) => !BOOKKEEPING.has(table) && !table.includes('.') && (backend !== 'postgres' || db.supportsRowLocks))
    // A pending application is withdrawn when the address goes back.
    .map(({ table, column }) => `EXISTS (SELECT 1 FROM ${table} x WHERE x.${column}=p.id${table === 'team_applications' ? " AND x.status<>'P'" : ''})`);
  const groups: string[] = [];
  // D1 allows a limited depth for one expression.
  for (let start = 0; start < references.length; start += 30) groups.push(`(${references.slice(start, start + 30).join(' OR ')})`);
  return `(p.birthday IS NOT NULL OR COALESCE(p.address,'')<>'' OR COALESCE(p.phone,'')<>'' OR COALESCE(p.avatar_url,'')<>''
    OR ${RULES.rights} OR ${groups.join(' OR ')})`;
}
/** The new account `p` still has the address and no other one. */
const HAS_ONLY_THIS_ADDRESS = `(EXISTS (SELECT 1 FROM verified_contact_owners v WHERE v.contact_point_id=$contact AND v.person_id=p.id)
  AND NOT EXISTS (SELECT 1 FROM verified_contact_owners v WHERE v.person_id=p.id AND v.contact_point_id<>$contact)
  AND NOT EXISTS (SELECT 1 FROM person_contact_links l WHERE l.contact_point_id=$contact AND l.person_id<>p.id AND l.ended_at IS NULL))`;
const RETURNABLE = (release: Release) => `NOT ${RULES.merged} AND NOT ${RULES.verified_address}${release.byEmail ? " AND p.email LIKE 'released+%@identity.invalid'" : ''}`;

async function putBackBlocks(db: AppDb, primary: CaseRow, releases: Release[]): Promise<PutBackBlock[]> {
  const values: Values = { contact: primary.contact_point_id, person: primary.reserved_person_id };
  const row = await named(db, `SELECT CASE WHEN ${HAS_ONLY_THIS_ADDRESS} AND NOT ${inUse(db)} THEN 1 ELSE 0 END unused,
      CASE WHEN ${RULES.recovery} THEN 1 ELSE 0 END recovery,CASE WHEN ${ADDRESS_RECOVERY} THEN 1 ELSE 0 END address_recovery
    FROM people p WHERE p.id=$person`, values).first<{ unused: number; recovery: number; address_recovery: number }>();
  const blocks: PutBackBlock[] = [];
  if (row?.unused !== 1) blocks.push('account_in_use');
  if (row?.recovery === 1) blocks.push('recovery');
  if (row?.address_recovery === 1) blocks.push('address_recovery');
  for (const release of releases) {
    const ready = await named(db, `SELECT 1 ok FROM people p WHERE p.id=$person AND ${RETURNABLE(release)}`, { person: release.personId! }).first<number>('ok');
    if (ready !== 1 && !blocks.includes('profile_changed')) blocks.push('profile_changed');
  }
  return blocks;
}

/** Undoes "different person" while nothing belongs to the new account: it is closed, and the old profile has its address again. */
export async function putBackSignupAddress(db: AppDb, input: Actor & { actorEmail: string }): Promise<SignupReviewResult> {
  if (!await canPerformSensitivePersonAction(db, input.actorPersonId, input.assurance, input.nowEpochSeconds)) return { status: 'step_up_required' };
  const loaded = await load(db, input);
  if (!loaded?.view.putBack) return { status: 'refused', reason: 'not_offered' };
  if (loaded.view.putBack.blocks.length) return { status: 'refused', reason: loaded.view.putBack.blocks[0] };
  const { primary, releases } = loaded; const account = primary.reserved_person_id; const contact = primary.contact_point_id;
  const people = (await db.prepare(`SELECT id,display_name FROM people WHERE id IN (${[account, ...releases].map(() => '?').join(',')})`)
    .bind(account, ...releases.map((release) => release.personId!)).all<{ id: number; display_name: string }>()).results;
  const nameOf = (id: number) => people.find((person) => person.id === id)?.display_name ?? '';
  const values: Values = { case: primary.id, contact, actor: input.actorPersonId, campus: primary.campus_id };
  try {
    await db.batch([
      ...locks(db, [primary.id], [account, ...releases.map((release) => release.personId!)].sort((a, b) => a - b), contact),
      guardedAudit(db, 'signup_review_account_closed', `${ACTOR} AND NOT ${ADDRESS_RECOVERY}
        AND EXISTS (SELECT 1 FROM identity_account_review_cases c WHERE c.id=$case AND c.state='approved' AND c.resolution='new_account')
        AND EXISTS (SELECT 1 FROM people p WHERE p.id=$subject AND ${HAS_ONLY_THIS_ADDRESS} AND NOT ${RULES.recovery} AND NOT ${inUse(db)})`,
      { ...values, subject: account, metadata: JSON.stringify({ caseId: primary.id }) }),
      db.prepare(`INSERT INTO contact_owner_mutation_claims(contact_point_id,generation,expected_person_id,resulting_person_id,operation)
        VALUES(?1,?2,?3,NULL,'revoke')`).bind(contact, await generationOf(db, contact) + 1, account),
      db.prepare('DELETE FROM verified_contact_owners WHERE contact_point_id=?1 AND person_id=?2').bind(contact, account),
      db.prepare("UPDATE person_contact_links SET ended_at=datetime('now'),is_primary=0 WHERE person_id=?1 AND contact_point_id=?2 AND ended_at IS NULL").bind(account, contact),
      db.prepare(`INSERT INTO contact_ownership_events(contact_point_id,person_id,previous_person_id,event_type,actor_person_id,reason)
        VALUES(?1,NULL,?2,'revoked',?3,'signup_review_put_back')`).bind(contact, account, input.actorPersonId),
      db.prepare("UPDATE people SET active=0,auth_disabled_at=datetime('now'),deleted_at=datetime('now') WHERE id=?1").bind(account),
      // After that change: PostgreSQL marks the index row as outdated with every change of a person.
      ...moveEmail(db, account, nameOf(account), placeholder()),
      db.prepare('UPDATE campus_memberships SET active=0 WHERE person_id=?1').bind(account),
      db.prepare("UPDATE identity_challenges SET superseded_at=datetime('now') WHERE person_id=?1 AND superseded_at IS NULL").bind(account),
      db.prepare("UPDATE tokens SET used_at=datetime('now') WHERE person_id=?1 AND used_at IS NULL").bind(account),
      db.prepare("UPDATE team_applications SET status='R',decided_by=?1,decided_at=datetime('now') WHERE person_id=?2 AND status='P'").bind(input.actorEmail, account),
      ...releases.flatMap((release) => [
        guardedAudit(db, 'signup_review_address_returned', `EXISTS (SELECT 1 FROM people p WHERE p.id=$subject AND ${RETURNABLE(release)})`,
          { contact, actor: input.actorPersonId, campus: primary.campus_id, subject: release.personId!, metadata: JSON.stringify({ caseId: primary.id }) }),
        ...(release.byEmail ? moveEmail(db, release.personId!, nameOf(release.personId!), primary.address) : []),
        ...(release.byLink ? [db.prepare(`INSERT INTO person_contact_links(person_id,contact_point_id,kind,source,is_primary,notification_enabled)
          SELECT CAST(?1 AS INTEGER),CAST(?2 AS INTEGER),'email','signup_review',CASE WHEN CAST(?3 AS INTEGER)=1 AND NOT EXISTS (
            SELECT 1 FROM person_contact_links l WHERE l.person_id=CAST(?1 AS INTEGER) AND l.kind='email' AND l.ended_at IS NULL AND l.is_primary=1) THEN 1 ELSE 0 END,CAST(?4 AS INTEGER)`)
          .bind(release.personId!, contact, release.primary ? 1 : 0, release.notify ? 1 : 0)] : []),
      ]),
      db.prepare("UPDATE identity_observations SET status='dismissed',linked_person_id=NULL,updated_at=datetime('now') WHERE id=?1").bind(primary.observation_id),
      db.prepare(`UPDATE identity_account_review_cases SET state='rejected',resolution='put_back',reviewer_person_id=?1,resolved_at=datetime('now') WHERE id=?2`)
        .bind(input.actorPersonId, primary.id),
    ]);
  } catch (error) {
    const now = (await load(db, input))?.view;
    if (now?.resolution === 'put_back') return { status: 'refused', reason: 'already_decided' };
    const block = now?.putBack?.blocks[0];
    if (!block) console.error('address was not put back', error instanceof Error ? error.message : 'unknown');
    return { status: 'refused', reason: block ?? 'changed' };
  }
  return { status: 'done', personId: releases[0].personId!, notice: 'declined', to: primary.address, lang: null, campusId: primary.campus_id, campusSlug: primary.campus_slug, campusOpen: primary.campus_active === 1 };
}
