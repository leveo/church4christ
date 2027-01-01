// Admin data-access layer. Admin queries apply NO publish filter (editors see
// drafts) but always exclude soft-deleted rows. This slice starts the people
// section only; content/roster writers land in later slices. People carry no
// updated_by column and no revisions (v1 simplification, per spec).
import type { AppDb, AppStatement } from './appDb';
import type {
  PersonInput,
  MembershipStatus,
  BulletinInput,
  BulletinAnnouncementInput,
  ProgramRow,
  OfferingRow,
  AttendanceRow,
  SermonInput,
  PrayerSheetInput,
  PrayerSection,
  AnnouncementInput,
  EventInput,
} from './validate';
import { LOCALES, type Locale, type SupportedLocale } from './locales';
import { parseAdminAreasForRole } from './adminAreas';
import { normalizeEmail } from './identityNormalize';
import { hasRecentStepUp, type SessionAssurance } from './sessionAssurance';
import { ADDRESS_RESERVED, hasEmailIdentityCollision, staffContactPointStatement, staffContactRecheckStatements } from './identityCollision';
import { databaseErrorMentions, isUniqueViolation } from './dbErrors';
import { expireEndedRecoveries } from './identityRecoveryExpiry';

type Role = PersonInput['role'];

/** Row shape for the people list table. `active` is D1's raw 0/1 integer.
 *  `membership_status` and `household_name` back the directory's status badge +
 *  household column (people module); `household_name` is NULL when the person is
 *  in no live household. */
export interface PersonListRow {
  id: number;
  first_name: string;
  last_name: string;
  display_name: string;
  email: string;
  phone: string | null;
  role: Role;
  active: number;
  membership_status: MembershipStatus;
  household_name: string | null;
}

/** Full row for the edit form. */
export interface AdminPersonRow extends PersonListRow {
  lang: SupportedLocale | null;
  avatar_url: string | null;
  birthday: string | null;
  address: string | null;
  joined_on: string | null;
  finance: number; // finance-team flag (giving admin access); D1 raw 0/1
  super_admin: number; // D1 raw 0/1 — feeds the flags form's super-admin checkbox
  admin_areas: string | null; // CSV carrier — role-filtered before the areas fieldset or session use
}

export interface AdminVerifiedAuthContact {
  kind: 'email' | 'phone';
  displayValue: string;
  verifiedAt: string;
}

/** Directory filters (people module). serving/household are tri-state: undefined
 *  = no filter, true = has, false = lacks. */
export interface ListPeopleOpts {
  q?: string;
  status?: MembershipStatus;
  serving?: boolean;
  household?: boolean;
}

/** savePerson input: the parsed form plus the target id (null = create). */
export interface SavePersonInput extends PersonInput {
  id: number | null;
}

export type SavePersonResult =
  | { ok: true; id: number }
  | { ok: false; code?: 'identity_review_required'; errors: { email: string } };

// A person's live household is a LEFT JOIN through household_members (real
// members carry a unique person_id, so this yields at most one row per person);
// h.name is NULL when they belong to no live household.
const PERSON_LIST_SELECT = `SELECT p.id, p.first_name, p.last_name, p.display_name, p.email, p.phone,
         p.role, p.active, p.membership_status, h.name AS household_name
  FROM people p
  LEFT JOIN household_members hm ON hm.person_id = p.id
  LEFT JOIN households h ON h.id = hm.household_id AND h.deleted_at IS NULL`;

/**
 * Non-deleted people ordered by display_name, each with its membership_status and
 * live household name. With `q`, case-insensitively (LOWER() both sides) matches
 * display/first/last name or email; LIKE wildcards in the query are escaped so a
 * literal `%` or `_` searches for itself. The people-module directory filters
 * (status / serving via team_members / has-household) narrow the set when set.
 */
export async function listPeople(db: AppDb, opts: ListPeopleOpts = {}): Promise<PersonListRow[]> {
  const conditions = ['p.deleted_at IS NULL'];
  const binds: (string | number)[] = [];
  const q = opts.q?.trim();
  if (q) {
    const like = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
    conditions.push(
      `(LOWER(p.display_name) LIKE LOWER(?) ESCAPE '\\' OR LOWER(p.first_name) LIKE LOWER(?) ESCAPE '\\'
        OR LOWER(p.last_name) LIKE LOWER(?) ESCAPE '\\' OR LOWER(p.email) LIKE LOWER(?) ESCAPE '\\')`,
    );
    binds.push(like, like, like, like);
  }
  if (opts.status) {
    conditions.push('p.membership_status = ?');
    binds.push(opts.status);
  }
  if (opts.serving !== undefined) {
    conditions.push(
      `${opts.serving ? 'EXISTS' : 'NOT EXISTS'} (SELECT 1 FROM team_members tmb WHERE tmb.person_id = p.id)`,
    );
  }
  if (opts.household !== undefined) {
    conditions.push(opts.household ? 'h.id IS NOT NULL' : 'h.id IS NULL');
  }
  const { results } = await db
    .prepare(`${PERSON_LIST_SELECT} WHERE ${conditions.join(' AND ')} ORDER BY p.display_name`)
    .bind(...binds)
    .all<PersonListRow>();
  return results;
}

/** Count of non-deleted people (dashboard stat). */
export async function countPeople(db: AppDb): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM people WHERE deleted_at IS NULL`).first<{ n: number }>();
  return row?.n ?? 0;
}

/** A single non-deleted person for the edit form, with membership-profile depth
 *  (birthday/address/joined_on) and live household name. */
export async function getPerson(db: AppDb, id: number): Promise<AdminPersonRow | null> {
  return db
    .prepare(
      `SELECT p.id, p.first_name, p.last_name, p.display_name, p.email, p.phone,
              p.role, p.active, p.membership_status, p.lang, p.avatar_url, p.birthday, p.address, p.joined_on, p.finance,
              p.super_admin, p.admin_areas,
              h.name AS household_name
       FROM people p
       LEFT JOIN household_members hm ON hm.person_id = p.id
       LEFT JOIN households h ON h.id = hm.household_id AND h.deleted_at IS NULL
       WHERE p.id = ? AND p.deleted_at IS NULL`,
    )
    .bind(id)
    .first<AdminPersonRow>();
}

/** Verified authentication contacts are displayed separately from legacy and
 * notification-only reachability. Admin People never mutates this ownership. */
export async function listVerifiedAuthContacts(db: AppDb, personId: number): Promise<AdminVerifiedAuthContact[]> {
  const { results } = await db.prepare(`SELECT c.kind, c.display_value, o.verified_at
    FROM verified_contact_owners o
    JOIN contact_points c ON c.id=o.contact_point_id
    JOIN person_contact_links l ON l.person_id=o.person_id AND l.contact_point_id=c.id
      AND l.kind=c.kind AND l.ended_at IS NULL
    WHERE o.person_id=?1
    ORDER BY c.kind, c.normalized_value`).bind(personId).all<{
      kind: 'email' | 'phone'; display_value: string; verified_at: string;
    }>();
  return results.map((row) => ({ kind: row.kind, displayValue: row.display_value, verifiedAt: row.verified_at }));
}

/** Defense-in-depth gate for privilege and identity mutations. The request's
 * session evidence is necessary but not sufficient: the actor row is re-read
 * so a demoted, disabled, or deleted administrator cannot race stale locals. */
export async function canPerformSensitivePersonAction(
  db: AppDb,
  actorPersonId: number,
  assurance: SessionAssurance | null | undefined,
  nowEpochSeconds = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!hasRecentStepUp(assurance, nowEpochSeconds)) return false;
  const actor = await db.prepare(`SELECT 1 AS ok FROM people
    WHERE id=?1 AND role='admin' AND super_admin=1 AND active=1 AND deleted_at IS NULL
      AND identity_state='active' AND auth_disabled_at IS NULL`)
    .bind(actorPersonId).first<{ ok: number }>();
  return Boolean(actor);
}

/**
 * Create or update a person's administrative profile without granting identity.
 *  - Create (id null): any matching legacy person or contact point, including a
 *    soft-deleted/inactive/notification-only record, is routed to identity
 *    review. Clean creates are provisional and auth-disabled; their email is a
 *    notification contact only until a separate verified ownership flow runs.
 *  - Update: email, role, and active are identity/privilege fields and are never
 *    changed here, even when a forged caller supplies different values.
 * Every write is additionally guarded against a UNIQUE-constraint throw — a
 * double-submit can insert the email between the pre-check SELECT and the
 * write — and the race maps to the same field error, never a raw 500.
 * `editedBy` is accepted for API symmetry with the content writers; people
 * carry no updated_by column and no revisions in v1, so nothing records it.
 */
export async function savePerson(
  db: AppDb,
  input: SavePersonInput,
  editedBy: string,
): Promise<SavePersonResult> {
  void editedBy;
  if (input.id !== null) {
    await writePersonDemographics(db, input.id, input);
    return { ok: true, id: input.id };
  }

  const normalizedEmail = normalizeEmail(input.email);
  if (!normalizedEmail) return { ok: false, errors: { email: 'errors.emailInvalid' } };
  const reviewRequired: SavePersonResult = {
    ok: false,
    code: 'identity_review_required',
    errors: { email: 'errors.identityReviewRequired' },
  };
  if (await hasEmailIdentityCollision(db, normalizedEmail)) return reviewRequired;

  try {
    const cols = [
      'first_name', 'last_name', 'display_name', 'email', 'phone', 'role', 'active', 'lang',
      'identity_state', 'auth_disabled_at', 'provisional_source',
    ];
    const binds: (string | number | null)[] = [
      input.firstName,
      input.lastName,
      input.displayName,
      normalizedEmail,
      input.phone,
      input.role,
      input.active ? 1 : 0,
      input.lang,
      'provisional',
      new Date().toISOString(),
      'admin_people',
    ];
    appendMembershipColumns(cols, binds, input);
    const contact = { normalized: normalizedEmail, display: input.email.trim() };
    await db.batch([
      // A recovery that has ended no longer reserves its address.
      ...expireEndedRecoveries(db, new Date().toISOString().slice(0, 19).replace('T', ' ')),
      // Fails and rolls the whole batch back if somebody started to use the
      // address after the check above.
      staffContactPointStatement(db, contact),
      db.prepare(`INSERT INTO people (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).bind(...binds),
      ...staffContactRecheckStatements(db, contact),
      db.prepare(`INSERT INTO person_contact_links(person_id, contact_point_id, kind, source, notification_enabled)
        SELECT p.id, c.id, 'email', 'admin_people', 1
        FROM people p JOIN contact_points c ON c.kind='email' AND c.normalized_value=?1
        WHERE p.email=?1`).bind(normalizedEmail),
    ]);
    const created = await db.prepare(`SELECT id FROM people WHERE email=?1`).bind(normalizedEmail).first<{ id: number }>();
    if (!created) throw new Error('person_create_failed');
    return { ok: true, id: created.id };
  } catch (e) {
    if (isUniqueViolation(e) || databaseErrorMentions(e, ADDRESS_RESERVED)) return reviewRequired;
    throw e;
  }
}

export async function setPersonAvatar(db: AppDb, personId: number, avatarUrl: string | null): Promise<void> {
  await db
    .prepare(`UPDATE people SET avatar_url = ?1, updated_at = datetime('now') WHERE id = ?2 AND deleted_at IS NULL`)
    .bind(avatarUrl, personId)
    .run();
}

// The membership-profile depth (birthday/address/membership_status/joined_on) is
// written ONLY when the form was parsed with { admin: true } (membershipStatus is
// then present). Self-service saves parse without it and persist birthday/address
// through their own scoped UPDATE, and must never touch status/joined_on — so a
// self-service save leaves these four columns exactly as the admin last set them.
function appendMembershipColumns(
  cols: string[],
  binds: (string | number | null)[],
  input: PersonInput,
): void {
  if (input.membershipStatus === undefined) return;
  cols.push('birthday', 'address', 'membership_status', 'joined_on');
  binds.push(input.birthday, input.address, input.membershipStatus, input.joinedOn ?? null);
}

// Administrative demographics deliberately exclude email and privilege fields.
function writePersonDemographics(db: AppDb, id: number, input: PersonInput): Promise<unknown> {
  const cols = ['first_name', 'last_name', 'display_name', 'phone', 'lang'];
  const binds: (string | number | null)[] = [
    input.firstName,
    input.lastName,
    input.displayName,
    input.phone,
    input.lang,
  ];
  appendMembershipColumns(cols, binds, input);
  const assignments = cols.map((c) => `${c} = ?`).join(', ');
  return db
    .prepare(`UPDATE people SET ${assignments}, updated_at = datetime('now') WHERE id = ? AND deleted_at IS NULL`)
    .bind(...binds, id)
    .run();
}

/** True when this person is the LAST active super admin — the guard that keeps
 *  grant management from being bricked (spec §5). */
async function isLastSuperAdmin(db: AppDb, id: number): Promise<boolean> {
  const target = await db
    .prepare(`SELECT super_admin FROM people WHERE id = ? AND role = 'admin' AND active = 1 AND deleted_at IS NULL`)
    .bind(id)
    .first<{ super_admin: number }>();
  if (!target || target.super_admin !== 1) return false;
  const others = await db
    .prepare(`SELECT COUNT(*) AS n FROM people WHERE role = 'admin' AND super_admin = 1 AND active = 1 AND deleted_at IS NULL AND id != ?`)
    .bind(id)
    .first<{ n: number }>();
  return (others?.n ?? 0) === 0;
}

// Atomic backstop for the last-super-admin guard. isLastSuperAdmin above is a
// separate read before the UPDATE, so two concurrent demotions of the only two
// super admins could both pass that pre-check and leave zero active super admins.
// Appending this condition to the UPDATE's WHERE clause closes the gap: the row
// updates only if the target is NOT currently an active super admin, OR another
// active super admin still exists. SQLite and Postgres both evaluate one UPDATE
// statement atomically, so a raced write degrades to a silent no-op instead of
// violating the invariant — the pre-check above already gives the clean
// `last_super_admin` error in the normal (non-raced, sequential) case. `people.id`
// refers to the outer UPDATE's target row (no alias needed there); `p2` is the
// correlated subquery's own alias.
const KEEPS_A_SUPER_ADMIN = `(super_admin = 0 OR role != 'admin' OR active = 0 OR deleted_at IS NOT NULL
  OR (SELECT COUNT(*) FROM people p2
      WHERE p2.role = 'admin' AND p2.super_admin = 1 AND p2.active = 1
        AND p2.deleted_at IS NULL AND p2.id != people.id) > 0)`;

/**
 * Update just the role, active, finance, superAdmin, and/or adminAreas flags
 * (each written only when present, so a caller can touch one without
 * clobbering the others). Deactivation (active = 0) takes effect on the
 * person's next request — the middleware reloads the row and its `active = 1`
 * check rejects an inactive session. `finance` grants the giving-admin
 * (finance) route class; `superAdmin` grants full access + grant management;
 * `adminAreas` is the shared grant carrier, validated against the target's
 * resulting role before storage: admins may hold every legal grant, while
 * member/editor rows retain only the narrowly scoped Newcomers grant.
 * Refuses (throws `Error('last_super_admin')`) any change that would leave
 * zero active super admins — see isLastSuperAdmin.
 */
export async function setPersonFlags(
  db: AppDb,
  id: number,
  flags: { role?: Role; active?: boolean; finance?: boolean; superAdmin?: boolean; adminAreas?: string[] },
): Promise<void> {
  // Refuse any change that would leave zero active super admins: unsetting the
  // flag, demoting the role, or deactivating — each on the last super admin.
  const losesSuper =
    flags.superAdmin === false || (flags.role !== undefined && flags.role !== 'admin') || flags.active === false;
  if (losesSuper && (await isLastSuperAdmin(db, id))) throw new Error('last_super_admin');

  const sets: string[] = [];
  const binds: (string | number)[] = [];
  if (flags.role !== undefined) {
    sets.push('role = ?');
    binds.push(flags.role);
  }
  if (flags.active !== undefined) {
    sets.push('active = ?');
    binds.push(flags.active ? 1 : 0);
  }
  if (flags.finance !== undefined) {
    sets.push('finance = ?');
    binds.push(flags.finance ? 1 : 0);
  }
  if (flags.superAdmin !== undefined) {
    sets.push('super_admin = ?');
    binds.push(flags.superAdmin ? 1 : 0);
  }

  // Filter grants against the RESULTING target role, never the actor or the
  // pre-update role. A role-only demotion also sanitizes stored legacy grants,
  // preserving Newcomers while preventing later accidental reactivation.
  let roleForAreas = flags.role;
  let areasCsv = flags.adminAreas?.join(',');
  const sanitizeDemotion = flags.role !== undefined && flags.role !== 'admin' && flags.adminAreas === undefined;
  if ((areasCsv !== undefined && roleForAreas === undefined) || sanitizeDemotion) {
    const target = await db
      .prepare(`SELECT role, admin_areas FROM people WHERE id = ? AND deleted_at IS NULL`)
      .bind(id)
      .first<{ role: Role; admin_areas: string }>();
    roleForAreas ??= target?.role;
    if (sanitizeDemotion) areasCsv = target?.admin_areas ?? '';
  }
  if (areasCsv !== undefined && roleForAreas !== undefined) {
    sets.push('admin_areas = ?');
    binds.push(parseAdminAreasForRole(areasCsv, roleForAreas).join(','));
  }
  if (sets.length === 0) return;
  sets.push("updated_at = datetime('now')");
  binds.push(id);
  // The atomic backstop only needs to apply when this write could remove super
  // status (see KEEPS_A_SUPER_ADMIN); a write that can't lose super status can't
  // race the invariant, so it skips the extra correlated-subquery cost.
  const where = losesSuper ? `id = ? AND ${KEEPS_A_SUPER_ADMIN}` : 'id = ?';
  const update = db.prepare(`UPDATE people SET ${sets.join(', ')} WHERE ${where}`).bind(...binds);
  // The pre-campus permission fields remain the source of truth for the
  // upgraded default campus. Keep its membership synchronized so existing
  // permission screens and API callers cannot create two conflicting roles. Somebody who
  // does not belong to the default campus joins it only with a role or grant for it, and
  // without one that campus decides whether somebody of another campus is active there.
  const syncDefaultCampus = db.prepare(
    `INSERT INTO campus_memberships
       (campus_id, person_id, role, finance, admin_areas, active)
     SELECT c.id, p.id, p.role, p.finance, p.admin_areas,
       CASE WHEN p.home_campus_id = c.id OR p.role <> 'member' OR p.finance = 1 OR p.admin_areas <> ''
         THEN p.active ELSE cm.active END
     FROM campuses c JOIN people p ON p.id = ?1
     LEFT JOIN campus_memberships cm ON cm.campus_id = c.id AND cm.person_id = p.id
     WHERE c.is_default = 1
       AND (cm.person_id IS NOT NULL OR p.role <> 'member' OR p.finance = 1 OR p.admin_areas <> '')
     ON CONFLICT(campus_id, person_id) DO UPDATE SET
       role = excluded.role,
       finance = excluded.finance,
       admin_areas = excluded.admin_areas,
       active = excluded.active,
       updated_at = datetime('now')`,
  ).bind(id);
  // A profile that was created inactive, for example by a group or the newcomer form, has an
  // inactive membership in that campus, and nobody would find it there. A membership that was
  // changed since then, or belongs to another campus, stays as it is: that campus decides.
  const activateCampus = db.prepare(
    `UPDATE campus_memberships SET active = 1, updated_at = datetime('now')
     WHERE person_id = ?1 AND active = 0 AND updated_at = created_at
       AND campus_id = (SELECT home_campus_id FROM people WHERE id = ?1)`,
  ).bind(id);
  await db.batch(flags.active === true ? [update, activateCampus, syncDefaultCampus] : [update, syncDefaultCampus]);
}

/** Soft-delete: hides the person from listPeople and revokes their session
 *  (middleware rejects a deleted_at row). Assignment history is preserved.
 *  Refuses (throws `Error('last_super_admin')`) when the target is the last
 *  active super admin — see isLastSuperAdmin. */
export async function softDeletePerson(db: AppDb, id: number): Promise<void> {
  if (await isLastSuperAdmin(db, id)) throw new Error('last_super_admin');
  // A soft-delete always removes any super-admin status the row currently has, so
  // the atomic backstop (see KEEPS_A_SUPER_ADMIN) always applies here.
  await db
    .prepare(
      `UPDATE people SET deleted_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND ${KEEPS_A_SUPER_ADMIN}`,
    )
    .bind(id)
    .run();
}

// ===========================================================================
// Content: bulletins / sermons / prayer sheets (editor ∪ admin). Every save is
// a single db.batch (upsert + child rows + a full-snapshot revisions row) so a
// partial write can never publish half a record. Admin reads apply NO publish
// filter (editors see drafts) but always exclude soft-deleted rows.
// ===========================================================================

/**
 * Raised by resolveDateSlot when the target date slot is already held by a LIVE
 * row (a real conflict). saveBulletin/saveSermon/savePrayerSheet catch it and
 * map it to a `{ <dateField>: 'errors.dateTaken' }` field error — never a 500.
 */
export class DuplicateDateError extends Error {
  constructor() {
    super('duplicate date');
    this.name = 'DuplicateDateError';
  }
}

/**
 * Resolve which row id a save may write for a UNIQUE date slot (bulletins/
 * sermons keyed on (service_type_id, date); prayer sheets on sheet_date),
 * clearing any soft-deleted occupant that would otherwise collide with the
 * UNIQUE index:
 *  - insert onto a soft-deleted slot → adopt that row's id, so the caller's
 *    upsert becomes an UPDATE that revives the original row (its revision
 *    history is preserved);
 *  - update moving onto a slot held only by a soft-deleted row → hard-delete
 *    that occupant (and its child rows) so the update can proceed; its
 *    snapshots stay in `revisions`;
 *  - a LIVE occupant is always a real conflict → DuplicateDateError.
 * `id IS DISTINCT FROM ?`: with a NULL id (insert) it matches every row in the
 * slot; with a numeric id (update) it excludes the row being updated. Postgres
 * rejects SQLite's `IS NOT <expr>` null-safe form, so use the SQL-standard
 * `IS DISTINCT FROM`, which both D1/SQLite and Postgres accept with identical
 * semantics.
 */
async function resolveDateSlot(
  db: AppDb,
  table: string,
  matchCols: string[],
  matchVals: (string | number)[],
  id: number | null,
  childFk?: { table: string; col: string },
): Promise<number | null> {
  const where = matchCols.map((c, i) => `${c} = ?${i + 1}`).join(' AND ');
  const idParam = matchCols.length + 1;
  const row = await db
    .prepare(`SELECT id, deleted_at FROM ${table} WHERE ${where} AND id IS DISTINCT FROM ?${idParam}`)
    .bind(...matchVals, id)
    .first<{ id: number; deleted_at: string | null }>();
  if (!row) return id;
  if (row.deleted_at === null) throw new DuplicateDateError();
  if (id === null) return row.id; // revive: the upsert adopts this soft-deleted row's id
  const clears: AppStatement[] = [];
  if (childFk) clears.push(db.prepare(`DELETE FROM ${childFk.table} WHERE ${childFk.col} = ?1`).bind(row.id));
  clears.push(db.prepare(`DELETE FROM ${table} WHERE id = ?1`).bind(row.id));
  await db.batch(clears);
  return id;
}

/** Versioned revision snapshot: `{ v: 1, input }` so Task 4's restoreRevision
 *  can evolve the shape behind the version tag. `id` is dropped from the input
 *  (entity_id already records which row it belongs to). */
function snapshot<T extends { id: number | null }>(input: T): string {
  const { id: _id, ...content } = input;
  return JSON.stringify({ v: 1, input: content });
}

async function softDeleteContent(db: AppDb, table: string, id: number, editedBy: string): Promise<void> {
  await db
    .prepare(`UPDATE ${table} SET deleted_at = datetime('now'), updated_at = datetime('now'), updated_by = ?2 WHERE id = ?1`)
    .bind(id, editedBy)
    .run();
}

/** Service types (id + localized name, en fallback) for the form <select>s. */
export async function listServiceTypeOptions(db: AppDb, locale: Locale): Promise<{ id: number; name: string }[]> {
  const { results } = await db
    .prepare(
      `SELECT st.id AS id, COALESCE(l.name, d.name, '') AS name
       FROM service_types st
       LEFT JOIN service_type_i18n l ON l.service_type_id = st.id AND l.locale = ?1
       LEFT JOIN service_type_i18n d ON d.service_type_id = st.id AND d.locale = 'en'
       WHERE st.deleted_at IS NULL
       ORDER BY st.sort, st.id`,
    )
    .bind(locale)
    .all<{ id: number; name: string }>();
  return results;
}

// ── Bulletins ──────────────────────────────────────────────────────────────

export interface SaveBulletinInput extends BulletinInput {
  id: number | null;
}
export type SaveBulletinResult = { ok: true; id: number } | { ok: false; errors: { bulletin_date: string } };

export interface BulletinListRow {
  id: number;
  service_type_id: number;
  bulletin_date: string;
  status: 'draft' | 'published';
  publish_at: string | null;
  updated_by: string | null;
  updated_at: string;
  serviceTypeName: string;
}

/** All non-deleted bulletins (drafts included), newest date first, en service
 *  name, optionally scoped to one service type (the ?service= filter). */
export async function listBulletins(db: AppDb, opts: { serviceTypeId?: number } = {}): Promise<BulletinListRow[]> {
  const filtered = opts.serviceTypeId !== undefined;
  const { results } = await db
    .prepare(
      `SELECT b.id AS id, b.service_type_id AS service_type_id, b.bulletin_date AS bulletin_date,
              b.status AS status, b.publish_at AS publish_at, b.updated_by AS updated_by, b.updated_at AS updated_at,
              COALESCE(sti.name, '') AS "serviceTypeName"
       FROM bulletins b
       LEFT JOIN service_type_i18n sti ON sti.service_type_id = b.service_type_id AND sti.locale = 'en'
       WHERE b.deleted_at IS NULL ${filtered ? 'AND b.service_type_id = ?1' : ''}
       ORDER BY b.bulletin_date DESC, b.id DESC`,
    )
    .bind(...(filtered ? [opts.serviceTypeId as number] : []))
    .all<BulletinListRow>();
  return results;
}

export interface BulletinEditData {
  id: number;
  serviceTypeId: number;
  bulletinDate: string;
  serviceTimeLabel: string | null;
  program: ProgramRow[];
  offering: OfferingRow[];
  attendance: AttendanceRow[];
  memoryVerse: string | null;
  flowers: string | null;
  status: 'draft' | 'published';
  publishAt: string | null;
  announcements: BulletinAnnouncementInput[];
  updatedAt: string;
}

interface BulletinDbRow {
  id: number;
  service_type_id: number;
  bulletin_date: string;
  service_time_label: string | null;
  program_json: string | null;
  offering_json: string | null;
  attendance_json: string | null;
  memory_verse: string | null;
  flowers: string | null;
  status: 'draft' | 'published';
  publish_at: string | null;
  updated_at: string;
}

function parseArr<T>(json: string | null): T[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

/** A single non-deleted bulletin plus its announcements, for the edit form. */
export async function getBulletinForEdit(db: AppDb, id: number): Promise<BulletinEditData | null> {
  const row = await db
    .prepare(
      `SELECT id, service_type_id, bulletin_date, service_time_label, program_json, offering_json,
              attendance_json, memory_verse, flowers, status, publish_at, updated_at
       FROM bulletins WHERE id = ?1 AND deleted_at IS NULL`,
    )
    .bind(id)
    .first<BulletinDbRow>();
  if (!row) return null;
  const { results } = await db
    .prepare(`SELECT title, body, link_url, link_label FROM bulletin_announcements WHERE bulletin_id = ?1 ORDER BY seq, id`)
    .bind(id)
    .all<{ title: string; body: string; link_url: string | null; link_label: string | null }>();
  return {
    id: row.id,
    serviceTypeId: row.service_type_id,
    bulletinDate: row.bulletin_date,
    serviceTimeLabel: row.service_time_label,
    program: parseArr<ProgramRow>(row.program_json),
    offering: parseArr<OfferingRow>(row.offering_json),
    attendance: parseArr<AttendanceRow>(row.attendance_json),
    memoryVerse: row.memory_verse,
    flowers: row.flowers,
    status: row.status,
    publishAt: row.publish_at,
    announcements: results.map((a) => ({
      title: a.title,
      body: a.body,
      linkUrl: a.link_url,
      linkLabel: a.link_label,
    })),
    updatedAt: row.updated_at,
  };
}

/**
 * Create or update a bulletin in ONE transaction: upsert the row, rewrite its
 * announcements (DELETE + re-INSERT), and write a full-snapshot revision. The
 * (service_type_id, bulletin_date) slot is UNIQUE, so the announcement/revision
 * statements resolve the row id by that slot — identical for insert and update.
 * A duplicate LIVE date maps to `errors.dateTaken` (also on the pre-check ↔
 * INSERT race), never a raw 500.
 */
export async function saveBulletin(db: AppDb, input: SaveBulletinInput, editedBy: string): Promise<SaveBulletinResult> {
  let id: number | null;
  try {
    id = await resolveDateSlot(
      db,
      'bulletins',
      ['service_type_id', 'bulletin_date'],
      [input.serviceTypeId, input.bulletinDate],
      input.id,
      { table: 'bulletin_announcements', col: 'bulletin_id' },
    );
  } catch (e) {
    if (e instanceof DuplicateDateError) return { ok: false, errors: { bulletin_date: 'errors.dateTaken' } };
    throw e;
  }

  const programJson = JSON.stringify(input.program);
  const offeringJson = JSON.stringify(input.offering);
  const attendanceJson = JSON.stringify(input.attendance);
  const upsert =
    id === null
      ? db
          .prepare(
            `INSERT INTO bulletins (service_type_id, bulletin_date, service_time_label, program_json, offering_json,
                  attendance_json, memory_verse, flowers, status, publish_at, updated_by, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, datetime('now')) RETURNING id`,
          )
          .bind(
            input.serviceTypeId,
            input.bulletinDate,
            input.serviceTimeLabel,
            programJson,
            offeringJson,
            attendanceJson,
            input.memoryVerse,
            input.flowers,
            input.status,
            input.publishAt,
            editedBy,
          )
      : db
          .prepare(
            `UPDATE bulletins SET service_type_id = ?1, bulletin_date = ?2, service_time_label = ?3, program_json = ?4,
                  offering_json = ?5, attendance_json = ?6, memory_verse = ?7, flowers = ?8, status = ?9, publish_at = ?10,
                  deleted_at = NULL, updated_by = ?11, updated_at = datetime('now') WHERE id = ?12`,
          )
          .bind(
            input.serviceTypeId,
            input.bulletinDate,
            input.serviceTimeLabel,
            programJson,
            offeringJson,
            attendanceJson,
            input.memoryVerse,
            input.flowers,
            input.status,
            input.publishAt,
            editedBy,
            id,
          );

  try {
    // Run the upsert first (INSERT ... RETURNING id / UPDATE) so we can capture the
    // new id portably; the child statements below then reference the parent row by
    // its unique (service_type_id, bulletin_date) key inside one atomic batch.
    const inserted = await upsert.first<{ id: number }>();
    await db.batch([
      db
        .prepare(
          `DELETE FROM bulletin_announcements
           WHERE bulletin_id = (SELECT id FROM bulletins WHERE service_type_id = ?1 AND bulletin_date = ?2)`,
        )
        .bind(input.serviceTypeId, input.bulletinDate),
      ...input.announcements.map((a, i) =>
        db
          .prepare(
            `INSERT INTO bulletin_announcements (bulletin_id, seq, title, body, link_url, link_label)
             SELECT id, ?3, ?4, ?5, ?6, ?7 FROM bulletins WHERE service_type_id = ?1 AND bulletin_date = ?2`,
          )
          .bind(input.serviceTypeId, input.bulletinDate, i + 1, a.title, a.body, a.linkUrl, a.linkLabel),
      ),
      db
        .prepare(
          `INSERT INTO revisions (entity, entity_id, snapshot_json, edited_by)
           SELECT 'bulletin', id, ?3, ?4 FROM bulletins WHERE service_type_id = ?1 AND bulletin_date = ?2`,
        )
        .bind(input.serviceTypeId, input.bulletinDate, snapshot(input), editedBy),
    ]);
    return { ok: true, id: id ?? inserted!.id };
  } catch (e) {
    if (isUniqueViolation(e)) return { ok: false, errors: { bulletin_date: 'errors.dateTaken' } };
    throw e;
  }
}

export async function softDeleteBulletin(db: AppDb, id: number, editedBy: string): Promise<void> {
  await softDeleteContent(db, 'bulletins', id, editedBy);
}

// ── Sermons ────────────────────────────────────────────────────────────────

export interface SaveSermonInput extends SermonInput {
  id: number | null;
}
export type SaveSermonResult = { ok: true; id: number } | { ok: false; errors: { sermon_date: string } };

export interface SermonListRow {
  id: number;
  service_type_id: number;
  sermon_date: string;
  title: string;
  speaker: string;
  status: 'draft' | 'published';
  updated_by: string | null;
  updated_at: string;
  serviceTypeName: string;
}

/** All non-deleted sermons (drafts included), newest date first, en service
 *  name, optionally scoped to a year (the ?year= filter). */
export async function listSermons(db: AppDb, opts: { year?: number } = {}): Promise<SermonListRow[]> {
  const filtered = opts.year !== undefined;
  const { results } = await db
    .prepare(
      `SELECT s.id AS id, s.service_type_id AS service_type_id, s.sermon_date AS sermon_date, s.title AS title,
              s.speaker AS speaker, s.status AS status, s.updated_by AS updated_by, s.updated_at AS updated_at,
              COALESCE(sti.name, '') AS "serviceTypeName"
       FROM sermons s
       LEFT JOIN service_type_i18n sti ON sti.service_type_id = s.service_type_id AND sti.locale = 'en'
       WHERE s.deleted_at IS NULL ${filtered ? "AND substr(s.sermon_date, 1, 4) = ?1" : ''}
       ORDER BY s.sermon_date DESC, s.id DESC`,
    )
    .bind(...(filtered ? [String(opts.year)] : []))
    .all<SermonListRow>();
  return results;
}

/** Distinct years with at least one non-deleted sermon, newest first. */
export async function listSermonYears(db: AppDb): Promise<number[]> {
  const { results } = await db
    .prepare(
      `SELECT DISTINCT CAST(substr(sermon_date, 1, 4) AS INTEGER) AS year
       FROM sermons WHERE deleted_at IS NULL ORDER BY year DESC`,
    )
    .all<{ year: number }>();
  return results.map((r) => r.year);
}

export interface SermonEditData extends SermonInput {
  id: number;
  updatedAt: string;
}

export async function getSermonForEdit(db: AppDb, id: number): Promise<SermonEditData | null> {
  const row = await db
    .prepare(
      `SELECT id, service_type_id, sermon_date, title, speaker, scripture, youtube_id, series, status, updated_at
       FROM sermons WHERE id = ?1 AND deleted_at IS NULL`,
    )
    .bind(id)
    .first<{
      id: number;
      service_type_id: number;
      sermon_date: string;
      title: string;
      speaker: string;
      scripture: string | null;
      youtube_id: string | null;
      series: string | null;
      status: 'draft' | 'published';
      updated_at: string;
    }>();
  if (!row) return null;
  return {
    id: row.id,
    serviceTypeId: row.service_type_id,
    sermonDate: row.sermon_date,
    title: row.title,
    speaker: row.speaker,
    scripture: row.scripture,
    youtubeId: row.youtube_id,
    series: row.series,
    status: row.status,
    updatedAt: row.updated_at,
  };
}

/** Create or update a sermon in ONE transaction (upsert + revision snapshot).
 *  Sermons have no child rows. Duplicate LIVE (service_type, date) → dateTaken. */
export async function saveSermon(db: AppDb, input: SaveSermonInput, editedBy: string): Promise<SaveSermonResult> {
  let id: number | null;
  try {
    id = await resolveDateSlot(db, 'sermons', ['service_type_id', 'sermon_date'], [input.serviceTypeId, input.sermonDate], input.id);
  } catch (e) {
    if (e instanceof DuplicateDateError) return { ok: false, errors: { sermon_date: 'errors.dateTaken' } };
    throw e;
  }
  const upsert =
    id === null
      ? db
          .prepare(
            `INSERT INTO sermons (service_type_id, sermon_date, title, speaker, scripture, youtube_id, series, status, updated_by, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, datetime('now')) RETURNING id`,
          )
          .bind(
            input.serviceTypeId,
            input.sermonDate,
            input.title,
            input.speaker,
            input.scripture,
            input.youtubeId,
            input.series,
            input.status,
            editedBy,
          )
      : db
          .prepare(
            `UPDATE sermons SET service_type_id = ?1, sermon_date = ?2, title = ?3, speaker = ?4, scripture = ?5,
                  youtube_id = ?6, series = ?7, status = ?8, deleted_at = NULL, updated_by = ?9, updated_at = datetime('now')
             WHERE id = ?10`,
          )
          .bind(
            input.serviceTypeId,
            input.sermonDate,
            input.title,
            input.speaker,
            input.scripture,
            input.youtubeId,
            input.series,
            input.status,
            editedBy,
            id,
          );
  try {
    // Upsert first (INSERT ... RETURNING id / UPDATE) to capture the id portably;
    // the revision row then references the parent by its unique key.
    const inserted = await upsert.first<{ id: number }>();
    await db
      .prepare(
        `INSERT INTO revisions (entity, entity_id, snapshot_json, edited_by)
         SELECT 'sermon', id, ?3, ?4 FROM sermons WHERE service_type_id = ?1 AND sermon_date = ?2`,
      )
      .bind(input.serviceTypeId, input.sermonDate, snapshot(input), editedBy)
      .run();
    return { ok: true, id: id ?? inserted!.id };
  } catch (e) {
    if (isUniqueViolation(e)) return { ok: false, errors: { sermon_date: 'errors.dateTaken' } };
    throw e;
  }
}

export async function softDeleteSermon(db: AppDb, id: number, editedBy: string): Promise<void> {
  await softDeleteContent(db, 'sermons', id, editedBy);
}

// ── Prayer sheets ────────────────────────────────────────────────────────────

export interface SavePrayerSheetInput extends PrayerSheetInput {
  id: number | null;
}
export type SavePrayerSheetResult = { ok: true; id: number } | { ok: false; errors: { sheet_date: string } };

export interface PrayerSheetListRow {
  id: number;
  sheet_date: string;
  locale: Locale | null;
  status: 'draft' | 'published';
  publish_at: string | null;
  updated_by: string | null;
  updated_at: string;
}

export async function listPrayerSheets(db: AppDb): Promise<PrayerSheetListRow[]> {
  const { results } = await db
    .prepare(
      `SELECT id, sheet_date, locale, status, publish_at, updated_by, updated_at
       FROM prayer_sheets WHERE deleted_at IS NULL ORDER BY sheet_date DESC, id DESC`,
    )
    .all<PrayerSheetListRow>();
  return results;
}

export interface PrayerSheetEditData extends PrayerSheetInput {
  id: number;
  updatedAt: string;
}

export async function getPrayerSheetForEdit(db: AppDb, id: number): Promise<PrayerSheetEditData | null> {
  const row = await db
    .prepare(
      `SELECT id, sheet_date, locale, sections_json, status, publish_at, updated_at
       FROM prayer_sheets WHERE id = ?1 AND deleted_at IS NULL`,
    )
    .bind(id)
    .first<{
      id: number;
      sheet_date: string;
      locale: Locale | null;
      sections_json: string | null;
      status: 'draft' | 'published';
      publish_at: string | null;
      updated_at: string;
    }>();
  if (!row) return null;
  return {
    id: row.id,
    sheetDate: row.sheet_date,
    locale: row.locale,
    sections: parseArr<PrayerSection>(row.sections_json),
    status: row.status,
    publishAt: row.publish_at,
    updatedAt: row.updated_at,
  };
}

/** Create or update a prayer sheet in ONE transaction (upsert + revision
 *  snapshot). sheet_date is UNIQUE (single column). Duplicate LIVE date →
 *  dateTaken. */
export async function savePrayerSheet(db: AppDb, input: SavePrayerSheetInput, editedBy: string): Promise<SavePrayerSheetResult> {
  let id: number | null;
  try {
    id = await resolveDateSlot(db, 'prayer_sheets', ['sheet_date'], [input.sheetDate], input.id);
  } catch (e) {
    if (e instanceof DuplicateDateError) return { ok: false, errors: { sheet_date: 'errors.dateTaken' } };
    throw e;
  }
  const sectionsJson = JSON.stringify(input.sections);
  const upsert =
    id === null
      ? db
          .prepare(
            `INSERT INTO prayer_sheets (sheet_date, locale, sections_json, status, publish_at, updated_by, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, datetime('now')) RETURNING id`,
          )
          .bind(input.sheetDate, input.locale, sectionsJson, input.status, input.publishAt, editedBy)
      : db
          .prepare(
            `UPDATE prayer_sheets SET sheet_date = ?1, locale = ?2, sections_json = ?3, status = ?4, publish_at = ?5,
                  deleted_at = NULL, updated_by = ?6, updated_at = datetime('now') WHERE id = ?7`,
          )
          .bind(input.sheetDate, input.locale, sectionsJson, input.status, input.publishAt, editedBy, id);
  try {
    // Upsert first (INSERT ... RETURNING id / UPDATE) to capture the id portably;
    // the revision row then references the parent by its unique sheet_date key.
    const inserted = await upsert.first<{ id: number }>();
    await db
      .prepare(
        `INSERT INTO revisions (entity, entity_id, snapshot_json, edited_by)
         SELECT 'prayer_sheet', id, ?2, ?3 FROM prayer_sheets WHERE sheet_date = ?1`,
      )
      .bind(input.sheetDate, snapshot(input), editedBy)
      .run();
    return { ok: true, id: id ?? inserted!.id };
  } catch (e) {
    if (isUniqueViolation(e)) return { ok: false, errors: { sheet_date: 'errors.dateTaken' } };
    throw e;
  }
}

export async function softDeletePrayerSheet(db: AppDb, id: number, editedBy: string): Promise<void> {
  await softDeleteContent(db, 'prayer_sheets', id, editedBy);
}

// ── Dashboard ────────────────────────────────────────────────────────────────

export interface StatusCounts {
  published: number;
  draft: number;
}

/** Published / draft counts for a content table (soft-deleted rows excluded). */
export async function countContentByStatus(db: AppDb, table: 'bulletins' | 'sermons' | 'prayer_sheets'): Promise<StatusCounts> {
  const { results } = await db
    .prepare(`SELECT status, COUNT(*) AS n FROM ${table} WHERE deleted_at IS NULL GROUP BY status`)
    .all<{ status: string; n: number }>();
  const counts: StatusCounts = { published: 0, draft: 0 };
  for (const r of results) {
    if (r.status === 'published') counts.published = r.n;
    else if (r.status === 'draft') counts.draft = r.n;
  }
  return counts;
}

export interface WeekPrepRow {
  service_type_id: number;
  name: string;
  bulletin_id: number | null;
  bulletin_status: string | null;
  sermon_id: number | null;
  sermon_status: string | null;
}

/** Per service type on `date`: is there a (non-deleted) bulletin and sermon?
 *  Powers the dashboard "this week prep" checklist. */
export async function listWeekPrep(db: AppDb, date: string, locale: Locale): Promise<WeekPrepRow[]> {
  const { results } = await db
    .prepare(
      `SELECT st.id AS service_type_id, COALESCE(l.name, d.name, '') AS name,
              b.id AS bulletin_id, b.status AS bulletin_status,
              s.id AS sermon_id, s.status AS sermon_status
       FROM service_types st
       LEFT JOIN service_type_i18n l ON l.service_type_id = st.id AND l.locale = ?2
       LEFT JOIN service_type_i18n d ON d.service_type_id = st.id AND d.locale = 'en'
       LEFT JOIN bulletins b ON b.service_type_id = st.id AND b.bulletin_date = ?1 AND b.deleted_at IS NULL
       LEFT JOIN sermons s ON s.service_type_id = st.id AND s.sermon_date = ?1 AND s.deleted_at IS NULL
       WHERE st.deleted_at IS NULL
       ORDER BY st.sort, st.id`,
    )
    .bind(date, locale)
    .all<WeekPrepRow>();
  return results;
}

export interface RecentRevisionRow {
  id: number;
  entity: string;
  /** number for the integer-id entities, string for custom_page (UUID ids) —
   *  see normalizeEntityId. */
  entity_id: number | string;
  edited_by: string;
  edited_at: string;
}

/** revisions.entity_id read normalization. D1 declares the column INTEGER
 *  (affinity-only, so custom_page UUID ids store — and read back — as TEXT),
 *  but the Postgres port widened the column itself to TEXT
 *  (migrations-supabase/0004), where the driver returns EVERY entity_id as a
 *  string. Normalizing at the read seam keeps the two backends identical:
 *  canonical integer ids come back as JS numbers everywhere, custom_page UUIDs
 *  stay strings. */
export function normalizeEntityId(v: number | string): number | string {
  return typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
}

/** The most recent revision rows across all entities (dashboard activity). */
export async function listRecentRevisions(db: AppDb, limit: number): Promise<RecentRevisionRow[]> {
  const { results } = await db
    .prepare(`SELECT id, entity, entity_id, edited_by, edited_at FROM revisions ORDER BY edited_at DESC, id DESC LIMIT ?1`)
    .bind(limit)
    .all<RecentRevisionRow>();
  return results.map((r) => ({ ...r, entity_id: normalizeEntityId(r.entity_id) }));
}

// ===========================================================================
// News: home announcements + upcoming events (editor ∪ admin). These carry NO
// draft/publish or soft-delete columns — they are visibility-windowed by the
// `active` flag + optional starts_at/ends_at (see publicDb). The admin model is
// therefore HARD delete. Each save upserts the row, rewrites its i18n companion
// rows via DELETE + re-INSERT, and appends a full-snapshot revision. For an
// INSERT the parent row is written first (RETURNING id) so the child + revision
// statements can reference the new id by bind — portable across backends and free
// of the race an old greatest-rowid last-insert-id subquery would carry.
// ===========================================================================

/** Insert one i18n title (announcements) or title+blurb (events) row per locale
 *  that carries a title. `idExpr` is the parent-id placeholder — a `?` bind for
 *  both the insert (new id) and update paths. */
function i18nInserts(
  db: AppDb,
  table: 'announcement_i18n' | 'event_i18n',
  fk: string,
  idExpr: string,
  idBind: number | null,
  titles: Partial<Record<Locale, string>>,
  blurbs?: Partial<Record<Locale, string>>,
): AppStatement[] {
  const bindId = (extra: (string | number | null)[]) => (idBind === null ? extra : [idBind, ...extra]);
  return LOCALES.filter((loc) => titles[loc] !== undefined).map((loc) =>
    blurbs
      ? db
          .prepare(`INSERT INTO ${table} (${fk}, locale, title, blurb) VALUES (${idExpr}, ?, ?, ?)`)
          .bind(...bindId([loc, titles[loc] as string, blurbs[loc] ?? '']))
      : db
          .prepare(`INSERT INTO ${table} (${fk}, locale, title) VALUES (${idExpr}, ?, ?)`)
          .bind(...bindId([loc, titles[loc] as string])),
  );
}

// ── Announcements ────────────────────────────────────────────────────────────

export interface SaveAnnouncementInput extends AnnouncementInput {
  id: number | null;
}

export interface AnnouncementAdminRow {
  id: number;
  title_en: string;
  title_zh: string;
  url: string | null;
  sort: number;
  active: number;
  starts_at: string | null;
  ends_at: string | null;
}

/** Every announcement (active AND inactive), both-locale titles for display, in
 *  sort order — the admin list shows the full set, not just the windowed ones. */
export async function listAnnouncements(db: AppDb): Promise<AnnouncementAdminRow[]> {
  const { results } = await db
    .prepare(
      `SELECT a.id AS id, COALESCE(en.title, '') AS title_en, COALESCE(zh.title, '') AS title_zh,
              a.url AS url, a.sort AS sort, a.active AS active, a.starts_at AS starts_at, a.ends_at AS ends_at
       FROM announcements a
       LEFT JOIN announcement_i18n en ON en.announcement_id = a.id AND en.locale = 'en'
       LEFT JOIN announcement_i18n zh ON zh.announcement_id = a.id AND zh.locale = 'zh'
       ORDER BY a.sort, a.id`,
    )
    .all<AnnouncementAdminRow>();
  return results;
}

/** Create or update an announcement in ONE transaction (upsert + i18n rewrite +
 *  revision snapshot). No unique business key, so no dateTaken path. */
export async function saveAnnouncement(db: AppDb, input: SaveAnnouncementInput, editedBy: string): Promise<{ id: number }> {
  const active = input.active ? 1 : 0;
  if (input.id === null) {
    // Insert the parent first (RETURNING id) so the i18n + revision children can
    // reference the new id by bind — portable, and free of the old last-insert-id race.
    const created = await db
      .prepare(`INSERT INTO announcements (url, sort, active, starts_at, ends_at) VALUES (?1, ?2, ?3, ?4, ?5) RETURNING id`)
      .bind(input.url, input.sort, active, input.startsAt, input.endsAt)
      .first<{ id: number }>();
    const newId = created!.id;
    await db.batch([
      ...i18nInserts(db, 'announcement_i18n', 'announcement_id', '?', newId, input.titles),
      db
        .prepare(`INSERT INTO revisions (entity, entity_id, snapshot_json, edited_by) VALUES ('announcement', ?1, ?2, ?3)`)
        .bind(newId, snapshot(input), editedBy),
    ]);
    return { id: newId };
  }
  await db.batch([
    // Upsert by id: a normal edit UPDATEs the live row; restoring a revision of a
    // HARD-DELETED announcement recreates it under the SAME id (the row is gone,
    // so the ON CONFLICT never fires) — see restoreRevision. Runs first in the
    // batch so the i18n inserts below always have a parent row.
    db
      .prepare(
        `INSERT INTO announcements (id, url, sort, active, starts_at, ends_at) VALUES (?6, ?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET url = ?1, sort = ?2, active = ?3, starts_at = ?4, ends_at = ?5`,
      )
      .bind(input.url, input.sort, active, input.startsAt, input.endsAt, input.id),
    db.prepare(`DELETE FROM announcement_i18n WHERE announcement_id = ?1`).bind(input.id),
    ...i18nInserts(db, 'announcement_i18n', 'announcement_id', '?', input.id, input.titles),
    db
      .prepare(`INSERT INTO revisions (entity, entity_id, snapshot_json, edited_by) VALUES ('announcement', ?1, ?2, ?3)`)
      .bind(input.id, snapshot(input), editedBy),
  ]);
  return { id: input.id };
}

/** Hard-delete an announcement and its i18n rows, snapshotting what was removed
 *  into revisions ({ v:1, deleted:… }) so the record survives in history. */
export async function deleteAnnouncement(db: AppDb, id: number, editedBy: string): Promise<void> {
  const row = await db
    .prepare(`SELECT url, sort, active, starts_at, ends_at FROM announcements WHERE id = ?1`)
    .bind(id)
    .first<{ url: string | null; sort: number; active: number; starts_at: string | null; ends_at: string | null }>();
  if (!row) return;
  const { results: titles } = await db
    .prepare(`SELECT locale, title FROM announcement_i18n WHERE announcement_id = ?1`)
    .bind(id)
    .all<{ locale: string; title: string }>();
  const deleted = {
    titles: Object.fromEntries(titles.map((t) => [t.locale, t.title])),
    url: row.url,
    sort: row.sort,
    active: row.active === 1,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
  };
  await db.batch([
    db
      .prepare(`INSERT INTO revisions (entity, entity_id, snapshot_json, edited_by) VALUES ('announcement', ?1, ?2, ?3)`)
      .bind(id, JSON.stringify({ v: 1, deleted }), editedBy),
    db.prepare(`DELETE FROM announcement_i18n WHERE announcement_id = ?1`).bind(id),
    db.prepare(`DELETE FROM announcements WHERE id = ?1`).bind(id),
  ]);
}

/** Flip an announcement's active flag (quick list action, no snapshot). */
export async function toggleAnnouncementActive(db: AppDb, id: number): Promise<void> {
  await db.prepare(`UPDATE announcements SET active = 1 - active WHERE id = ?1`).bind(id).run();
}

// ── Events ───────────────────────────────────────────────────────────────────

export interface SaveEventInput extends EventInput {
  id: number | null;
}

export interface EventAdminRow {
  id: number;
  title_en: string;
  title_zh: string;
  blurb_en: string;
  blurb_zh: string;
  image_key: string | null;
  url: string | null;
  sort: number;
  active: number;
  starts_at: string | null;
  ends_at: string | null;
}

/** Every event (active AND inactive), both-locale title/blurb + image key, in
 *  sort order. */
export async function listEvents(db: AppDb): Promise<EventAdminRow[]> {
  const { results } = await db
    .prepare(
      `SELECT e.id AS id, COALESCE(en.title, '') AS title_en, COALESCE(zh.title, '') AS title_zh,
              COALESCE(en.blurb, '') AS blurb_en, COALESCE(zh.blurb, '') AS blurb_zh,
              e.image_key AS image_key, e.url AS url, e.sort AS sort, e.active AS active,
              e.starts_at AS starts_at, e.ends_at AS ends_at
       FROM events e
       LEFT JOIN event_i18n en ON en.event_id = e.id AND en.locale = 'en'
       LEFT JOIN event_i18n zh ON zh.event_id = e.id AND zh.locale = 'zh'
       ORDER BY e.sort, e.id`,
    )
    .all<EventAdminRow>();
  return results;
}

/** Create or update an event in ONE transaction (upsert + i18n title/blurb
 *  rewrite + revision snapshot). image_key is stored as passed by the page (the
 *  page resolves upload / removal before calling this). */
export async function saveEvent(db: AppDb, input: SaveEventInput, editedBy: string): Promise<{ id: number }> {
  const active = input.active ? 1 : 0;
  if (input.id === null) {
    // Insert the parent first (RETURNING id) so the i18n + revision children can
    // reference the new id by bind — portable, and free of the old last-insert-id race.
    const created = await db
      .prepare(`INSERT INTO events (image_key, url, sort, active, starts_at, ends_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) RETURNING id`)
      .bind(input.imageKey, input.url, input.sort, active, input.startsAt, input.endsAt)
      .first<{ id: number }>();
    const newId = created!.id;
    await db.batch([
      ...i18nInserts(db, 'event_i18n', 'event_id', '?', newId, input.titles, input.blurbs),
      db
        .prepare(`INSERT INTO revisions (entity, entity_id, snapshot_json, edited_by) VALUES ('event', ?1, ?2, ?3)`)
        .bind(newId, snapshot(input), editedBy),
    ]);
    return { id: newId };
  }
  await db.batch([
    // Upsert by id — same recreate-under-same-id behavior as saveAnnouncement, so
    // restoring a revision of a hard-deleted event brings it back under its id.
    db
      .prepare(
        `INSERT INTO events (id, image_key, url, sort, active, starts_at, ends_at) VALUES (?7, ?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO UPDATE SET image_key = ?1, url = ?2, sort = ?3, active = ?4, starts_at = ?5, ends_at = ?6`,
      )
      .bind(input.imageKey, input.url, input.sort, active, input.startsAt, input.endsAt, input.id),
    db.prepare(`DELETE FROM event_i18n WHERE event_id = ?1`).bind(input.id),
    ...i18nInserts(db, 'event_i18n', 'event_id', '?', input.id, input.titles, input.blurbs),
    db
      .prepare(`INSERT INTO revisions (entity, entity_id, snapshot_json, edited_by) VALUES ('event', ?1, ?2, ?3)`)
      .bind(input.id, snapshot(input), editedBy),
  ]);
  return { id: input.id };
}

/** Hard-delete an event and its i18n rows, snapshotting what was removed into
 *  revisions. The R2 object at image_key is left in place — keys are
 *  content-addressed and may be shared by another event. */
export async function deleteEvent(db: AppDb, id: number, editedBy: string): Promise<void> {
  const row = await db
    .prepare(`SELECT image_key, url, sort, active, starts_at, ends_at FROM events WHERE id = ?1`)
    .bind(id)
    .first<{ image_key: string | null; url: string | null; sort: number; active: number; starts_at: string | null; ends_at: string | null }>();
  if (!row) return;
  const { results: rows } = await db
    .prepare(`SELECT locale, title, blurb FROM event_i18n WHERE event_id = ?1`)
    .bind(id)
    .all<{ locale: string; title: string; blurb: string }>();
  const deleted = {
    titles: Object.fromEntries(rows.map((r) => [r.locale, r.title])),
    blurbs: Object.fromEntries(rows.map((r) => [r.locale, r.blurb])),
    imageKey: row.image_key,
    url: row.url,
    sort: row.sort,
    active: row.active === 1,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
  };
  await db.batch([
    db
      .prepare(`INSERT INTO revisions (entity, entity_id, snapshot_json, edited_by) VALUES ('event', ?1, ?2, ?3)`)
      .bind(id, JSON.stringify({ v: 1, deleted }), editedBy),
    db.prepare(`DELETE FROM event_i18n WHERE event_id = ?1`).bind(id),
    db.prepare(`DELETE FROM events WHERE id = ?1`).bind(id),
  ]);
}

/** Flip an event's active flag (quick list action, no snapshot). */
export async function toggleEventActive(db: AppDb, id: number): Promise<void> {
  await db.prepare(`UPDATE events SET active = 1 - active WHERE id = ?1`).bind(id).run();
}

// ===========================================================================
// Prayer wall (editor ∪ admin; kanban triage of public prayer_requests). Ported
// from the reference stack. prayer_requests has no updated_at column — cards order by
// created_at DESC and derive recency from prayer_activity, where every move /
// pray / comment is logged with the acting staff email. Public message text is
// ALWAYS escaped by the page (never set:html).
// ===========================================================================

export const PRAYER_STATUSES = ['new', 'praying', 'long_term', 'waiting', 'answered', 'cancelled'] as const;
export type PrayerStatus = (typeof PRAYER_STATUSES)[number];

export interface PrayerRequestRow {
  id: number;
  name: string;
  email: string;
  message: string;
  status: PrayerStatus;
  created_at: string;
  activity_count: number;
}
export interface PrayerActivityRow {
  id: number;
  request_id: number;
  author: string;
  kind: 'prayed' | 'comment' | 'moved';
  body: string | null;
  created_at: string;
}
/** The six kanban columns; every status key is always present (empty array when
 *  no cards), so the page can iterate PRAYER_STATUSES without guarding. */
export type PrayerBoard = Record<PrayerStatus, PrayerRequestRow[]>;

/**
 * All prayer requests grouped into the six kanban columns, newest first, each
 * carrying its prayer_activity count for the card badge. Active columns are
 * always complete; the two TERMINAL columns (answered/cancelled) hide cards
 * older than 90 days unless `all` is set — that's the '显示全部' toggle.
 */
export async function listPrayerRequests(db: AppDb, opts: { all?: boolean } = {}): Promise<PrayerBoard> {
  const where = opts.all
    ? ''
    : `WHERE r.status NOT IN ('answered','cancelled') OR r.created_at >= datetime('now','-90 days') `;
  const { results } = await db
    .prepare(
      `SELECT r.id, r.name, r.email, r.message, r.status, r.created_at,
              (SELECT COUNT(*) FROM prayer_activity a WHERE a.request_id = r.id) AS activity_count
       FROM prayer_requests r ${where}ORDER BY r.created_at DESC, r.id DESC`,
    )
    .all<PrayerRequestRow>();
  const board = Object.fromEntries(PRAYER_STATUSES.map((s) => [s, [] as PrayerRequestRow[]])) as PrayerBoard;
  for (const row of results) (board[row.status] ?? board.new).push(row);
  return board;
}

/** One request's full activity log (all kinds), oldest-first for the card details. */
export async function listPrayerActivity(db: AppDb, id: number): Promise<PrayerActivityRow[]> {
  const { results } = await db
    .prepare(
      `SELECT id, request_id, author, kind, body, created_at FROM prayer_activity
       WHERE request_id = ?1 ORDER BY created_at, id`,
    )
    .bind(id)
    .all<PrayerActivityRow>();
  return results;
}

/** Move a request to `newStatus`, logging a 'moved' activity row (body = the new
 *  status). A no-op move (same status) logs nothing; a vanished id is a silent
 *  no-op. An unknown status is rejected — the page pre-checks the enum too. */
export async function movePrayerRequest(db: AppDb, id: number, newStatus: string, author: string): Promise<void> {
  if (!(PRAYER_STATUSES as readonly string[]).includes(newStatus)) throw new Error(`invalid prayer status: ${newStatus}`);
  const r = await db
    .prepare(`UPDATE prayer_requests SET status = ?1 WHERE id = ?2 AND status IS DISTINCT FROM ?1`)
    .bind(newStatus, id)
    .run();
  if (r.meta.changes > 0) {
    await db
      .prepare(`INSERT INTO prayer_activity (request_id, author, kind, body) VALUES (?1, ?2, 'moved', ?3)`)
      .bind(id, author, newStatus)
      .run();
  }
}

/** Log that `author` prayed for this request (🙏). */
export async function markPrayed(db: AppDb, id: number, author: string): Promise<void> {
  await db
    .prepare(`INSERT INTO prayer_activity (request_id, author, kind, body) VALUES (?1, ?2, 'prayed', NULL)`)
    .bind(id, author)
    .run();
}

/** Log a staff comment (💬). Body is trimmed + clamped to 2000 chars; empty
 *  comments are rejected (the page also guards before calling). */
export async function addPrayerComment(db: AppDb, id: number, author: string, body: string): Promise<void> {
  const text = body.trim().slice(0, 2000);
  if (!text) throw new Error('prayer comment body required');
  await db
    .prepare(`INSERT INTO prayer_activity (request_id, author, kind, body) VALUES (?1, ?2, 'comment', ?3)`)
    .bind(id, author, text)
    .run();
}

/** Hard-delete a request and its activity in ONE batch (activity first — the FK
 *  has no cascade). Removed permanently; there is no revision for prayer rows. */
export async function deletePrayerRequest(db: AppDb, id: number): Promise<void> {
  await db.batch([
    db.prepare(`DELETE FROM prayer_activity WHERE request_id = ?1`).bind(id),
    db.prepare(`DELETE FROM prayer_requests WHERE id = ?1`).bind(id),
  ]);
}

/** Count of untriaged ('new') requests — the dashboard badge + intro line. */
export async function countNewPrayerRequests(db: AppDb): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM prayer_requests WHERE status = 'new'`).first<{ n: number }>();
  return row?.n ?? 0;
}

// ===========================================================================
// Revisions (read + restore). The WRITE side lives inside each content save
// (a {v:1,input} snapshot) and each hard delete (a {v:1,deleted} snapshot).
// ===========================================================================

export interface RevisionRow {
  id: number;
  edited_by: string;
  edited_at: string;
  snapshot_json: string;
}

/** The most recent revisions for one entity row, newest first, capped at 50. */
export async function listRevisions(db: AppDb, entity: string, entityId: number | string): Promise<RevisionRow[]> {
  const { results } = await db
    .prepare(
      `SELECT id, edited_by, edited_at, snapshot_json FROM revisions
       WHERE entity = ?1 AND entity_id = ?2 ORDER BY edited_at DESC, id DESC LIMIT 50`,
    )
    .bind(entity, entityId)
    .all<RevisionRow>();
  return results;
}

/** One revision by id (used to validate + read a snapshot before restoring).
 *  entity_id is number | string (custom_page uses UUID ids; the pg column is
 *  TEXT) — normalized so integer ids are numbers on both backends. */
export async function getRevision(db: AppDb, id: number): Promise<{ entity: string; entity_id: number | string; snapshot_json: string } | null> {
  const row = await db
    .prepare(`SELECT entity, entity_id, snapshot_json FROM revisions WHERE id = ?1`)
    .bind(id)
    .first<{ entity: string; entity_id: number | string; snapshot_json: string }>();
  return row ? { ...row, entity_id: normalizeEntityId(row.entity_id) } : null;
}

export type RestoreResult =
  | { ok: true }
  | { ok: false; error: 'not_found' | 'date_taken' | 'id_occupied' | 'bad_snapshot' };

/**
 * Restore a past revision by re-saving its snapshot through the entity's OWN save
 * function — which appends a NEW revision, so history is never rewritten. Handles
 * both a normal {v:1,input} snapshot and a {v:1,deleted} one (identical content
 * shape). Announcements/events are hard-deleted, so their save recreates the row
 * under the original id (saveAnnouncement/saveEvent upsert by id). Failure modes,
 * never a 500:
 *  - not_found: no such revision, or it belongs to a different entity;
 *  - bad_snapshot: corrupt JSON or an unknown snapshot version (only v:1 is known);
 *  - id_occupied: a {v:1,deleted} announcement/event restore whose original id has
 *    been REUSED by a newer live row (SQLite rowids are max(id)+1, so deleting the
 *    highest-id row lets the next insert take its id) — refuse rather than clobber;
 *  - date_taken: the snapshot's UNIQUE date now collides with another live row.
 */
export async function restoreRevision(db: AppDb, entity: string, revisionId: number, editedBy: string): Promise<RestoreResult> {
  const rev = await getRevision(db, revisionId);
  if (!rev || rev.entity !== entity) return { ok: false, error: 'not_found' };

  let content: Record<string, unknown> | undefined;
  let fromDeleted = false;
  try {
    const parsed = JSON.parse(rev.snapshot_json) as { v?: unknown; input?: unknown; deleted?: unknown };
    if (parsed.v !== 1) return { ok: false, error: 'bad_snapshot' };
    const c = parsed.input ?? parsed.deleted;
    fromDeleted = parsed.input === undefined && parsed.deleted !== undefined;
    if (c && typeof c === 'object') content = c as Record<string, unknown>;
  } catch {
    return { ok: false, error: 'bad_snapshot' }; // corrupt JSON
  }
  if (!content) return { ok: false, error: 'bad_snapshot' };

  const id = rev.entity_id;
  // Every entity this switch can restore has an integer id; a non-numeric
  // entity_id (a custom_page UUID — not restorable here) is treated like an
  // entity mismatch. Also narrows `id` to number for the save calls below.
  if (typeof id !== 'number') return { ok: false, error: 'not_found' };

  // Rowid-reuse guard: restoring a deleted-item snapshot would upsert under the
  // original id, but that id may now belong to a NEWER live announcement/event.
  // A deleted snapshot means "this row was removed" — if something live sits at
  // the id now, it is a different item, so refuse instead of overwriting it.
  if (fromDeleted && (entity === 'announcement' || entity === 'event')) {
    const table = entity === 'announcement' ? 'announcements' : 'events';
    const live = await db.prepare(`SELECT 1 AS x FROM ${table} WHERE id = ?1`).bind(id).first<{ x: number }>();
    if (live) return { ok: false, error: 'id_occupied' };
  }
  switch (entity) {
    case 'bulletin': {
      const r = await saveBulletin(db, { ...(content as unknown as BulletinInput), id }, editedBy);
      return r.ok ? { ok: true } : { ok: false, error: 'date_taken' };
    }
    case 'sermon': {
      const r = await saveSermon(db, { ...(content as unknown as SermonInput), id }, editedBy);
      return r.ok ? { ok: true } : { ok: false, error: 'date_taken' };
    }
    case 'prayer_sheet': {
      const r = await savePrayerSheet(db, { ...(content as unknown as PrayerSheetInput), id }, editedBy);
      return r.ok ? { ok: true } : { ok: false, error: 'date_taken' };
    }
    case 'announcement':
      await saveAnnouncement(db, { ...(content as unknown as AnnouncementInput), id }, editedBy);
      return { ok: true };
    case 'event':
      await saveEvent(db, { ...(content as unknown as EventInput), id }, editedBy);
      return { ok: true };
    default:
      return { ok: false, error: 'not_found' };
  }
}
