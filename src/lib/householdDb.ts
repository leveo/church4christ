// Households (spec addendum §B). A household is a shared family card: real
// members carry a person_id (unique across all households — one household per
// real person), and dependents (children, or account-less adults) are name-only
// rows with person_id NULL. `is_primary` marks the household's primary contact;
// setPrimary keeps it exclusive.
//
// Authorization: mutating a household requires the actor to be an ADULT member
// of it, OR an admin. The self-service surfaces pass the signed-in person's id
// plus isAdmin=false; admin surfaces pass isAdmin=true (actorPersonId is then
// ignored for the check). The lib enforces this and throws 'not_authorized'
// when it fails; it throws 'already_in_household' when a real person would join
// a second household. All other reads/writes assume the caller already gated the
// route (route policy / adminOnly).
//
// Deletion model: leaveHousehold removes the caller's own row. When the last REAL
// member or the last adult leaves, the household is closed in the same step: it is
// soft-deleted (deleted_at) and its remaining rows are hard-deleted. Only rows with
// children's check-ins stay, without a person, so that the visit history survives.
// Staff never close a household: unlinkPerson, removeDependent and setMemberRole throw
// 'last_adult' and change nothing when only children would be left. Deleting a person's
// profile stays possible and keeps their row here. Such a row no longer counts as a
// member, and listHouseholdsWithoutAdult shows staff what is left.
// Every read of a household or its members must skip soft-deleted households.
import type { AppDb, AppStatement } from './appDb';
import { isForeignKeyViolation, isUniqueViolation } from './dbErrors';

export const HOUSEHOLD_ROLES = ['adult', 'child'] as const;
export type HouseholdRole = (typeof HOUSEHOLD_ROLES)[number];

export interface HouseholdInput {
  name: string;
  address: string | null;
  phone: string | null;
}

export interface HouseholdMember {
  id: number;
  household_id: number;
  person_id: number | null;
  display_name: string;
  role: HouseholdRole;
  is_primary: number; // 0 | 1
  is_owner: number; // 0 | 1
  created_at: string;
}

export interface HouseholdWithMembers {
  id: number;
  name: string;
  address: string | null;
  phone: string | null;
  created_at: string;
  updated_at: string;
  members: HouseholdMember[];
}

export interface HouseholdSummary {
  id: number;
  name: string;
  address: string | null;
  phone: string | null;
  member_count: number;
  owner_count: number;
  adult_count: number;
  created_at: string;
  updated_at: string;
}

const MEMBER_COL_NAMES = ['id', 'household_id', 'person_id', 'display_name', 'role', 'is_primary', 'is_owner', 'created_at'];
const MEMBER_COLS = MEMBER_COL_NAMES.join(', ');
const MEMBER_COLS_HM = MEMBER_COL_NAMES.map((c) => `hm.${c}`).join(', ');

/** The active (non-deleted) household_members row for a real person, or null. */
async function memberRowForPerson(db: AppDb, personId: number): Promise<HouseholdMember | null> {
  return db
    .prepare(
      `SELECT ${MEMBER_COLS_HM} FROM household_members hm
       JOIN households h ON h.id = hm.household_id
       WHERE hm.person_id = ? AND h.deleted_at IS NULL`,
    )
    .bind(personId)
    .first<HouseholdMember>();
}

/**
 * Statements that make adding a member and closing the household wait for each other on
 * Postgres. D1 runs batches one by one. A check-in only needs the household's key, so it
 * is not held up.
 */
function lockHousehold(db: AppDb, householdId: number) {
  return db.supportsRowLocks ? [
    db.prepare('SET TRANSACTION ISOLATION LEVEL READ COMMITTED'),
    db.prepare('SELECT id FROM households WHERE id = ? FOR NO KEY UPDATE').bind(householdId),
  ] : [];
}

/** Lock the household and then its members, in the same order as in a check-in. */
export function lockMembers(db: AppDb, householdId: number) {
  return db.supportsRowLocks ? [
    ...lockHousehold(db, householdId),
    db.prepare(`SELECT id FROM household_members WHERE household_id = ? ORDER BY id FOR UPDATE`).bind(householdId),
  ] : [];
}

/** The row's person still has a profile, or the row is name-only. */
const live = (row: string) =>
  `NOT EXISTS (SELECT 1 FROM people gone WHERE gone.id = ${row}.person_id AND gone.deleted_at IS NOT NULL)`;

const ANOTHER_ADULT = `EXISTS (SELECT 1 FROM household_members adult
  WHERE adult.household_id = me.household_id AND adult.id <> me.id AND adult.role = 'adult' AND ${live('adult')})`;

/** `me` is the last adult and there are other members, so only children would be left. */
const LAST_ADULT = `me.role = 'adult' AND NOT ${ANOTHER_ADULT}
  AND EXISTS (SELECT 1 FROM household_members other
    WHERE other.household_id = me.household_id AND other.id <> me.id AND ${live('other')})`;

/** For a write to household_members: the row it changes is not the last adult of the children. */
export const NOT_LAST_ADULT =
  `NOT EXISTS (SELECT 1 FROM household_members me WHERE me.id = household_members.id AND ${LAST_ADULT})`;

/**
 * Run one write that ends with NOT_LAST_ADULT, and whatever follows it, in one batch. Throws
 * 'last_adult' when that condition is why nothing changed, and 'has_checkins' when the row has
 * check-ins and cannot be deleted. Two requests at once wait for each other.
 */
async function guardLastAdult(
  db: AppDb, member: { id: number; household_id: number; created_at: string },
  write: AppStatement, ...after: AppStatement[]
): Promise<boolean> {
  const locks = lockMembers(db, member.household_id);
  const results = await db.batch([...locks,
    db.prepare(`SELECT me.id FROM household_members me
      WHERE me.id = ? AND me.household_id = ? AND me.created_at = ? AND ${LAST_ADULT}`)
      .bind(member.id, member.household_id, member.created_at),
    write, ...after]).catch((e: unknown) => {
    // Visits point at their member, so a row with visits cannot be deleted.
    throw isForeignKeyViolation(e) ? new Error('has_checkins') : e;
  });
  const [last, written] = results.slice(locks.length);
  if (written.meta.changes === 0 && last.results.length > 0) throw new Error('last_adult');
  return written.meta.changes > 0;
}

/**
 * Insert a member unless the household was closed meanwhile, or the adult who adds
 * them (`actor`) has left it. Returns the new id or null.
 */
async function insertMember(
  db: AppDb, householdId: number, personId: number | null, displayName: string, role: HouseholdRole, actor: number | null = null,
): Promise<number | null> {
  const locks = lockHousehold(db, householdId);
  const results = await db.batch<{ id: number }>([...locks, db.prepare(
    `INSERT INTO household_members (household_id, person_id, display_name, role, is_primary)
     SELECT h.id, ?, ?, ?, 0 FROM households h WHERE h.id = ? AND h.deleted_at IS NULL
       ${actor === null ? '' : `AND EXISTS (SELECT 1 FROM household_members a
         WHERE a.household_id = h.id AND a.person_id = ? AND a.role = 'adult')`}
     RETURNING id`,
  ).bind(personId, displayName, role, householdId, ...(actor === null ? [] : [actor]))]);
  return results[locks.length].results[0]?.id ?? null;
}

/**
 * Throw 'not_authorized' unless the actor may mutate this household. Admins may
 * always; otherwise the actor must be an ADULT member of the household. Children
 * and account-less adults (name-only rows) can never be actors — they have no
 * person_id — so an adult account is required.
 */
async function assertCanEdit(
  db: AppDb,
  householdId: number,
  actorPersonId: number,
  isAdmin: boolean,
): Promise<void> {
  if (isAdmin) return;
  const row = await db
    .prepare(
      `SELECT 1 FROM household_members
       WHERE household_id = ? AND person_id = ? AND role = 'adult'`,
    )
    .bind(householdId, actorPersonId)
    .first();
  if (!row) throw new Error('not_authorized');
}

/**
 * Create a household and add the creator as its adult + primary member (their
 * display_name is copied from the people row). Throws 'already_in_household' if
 * the creator already belongs to one. Returns the new household id.
 */
export async function createHousehold(
  db: AppDb,
  input: HouseholdInput,
  creatorPersonId: number,
): Promise<number> {
  if (await memberRowForPerson(db, creatorPersonId)) throw new Error('already_in_household');
  const person = await db
    .prepare(`SELECT display_name FROM people WHERE id = ?`)
    .bind(creatorPersonId)
    .first<{ display_name: string }>();
  if (!person) throw new Error('person_not_found');

  const created = await db
    .prepare(`INSERT INTO households (name, address, phone) VALUES (?, ?, ?) RETURNING id`)
    .bind(input.name, input.address, input.phone)
    .first<{ id: number }>();
  const householdId = created!.id;

  try {
    await db
      .prepare(
        `INSERT INTO household_members (household_id, person_id, display_name, role, is_primary)
         VALUES (?, ?, ?, 'adult', 1)`,
      )
      .bind(householdId, creatorPersonId, person.display_name)
      .run();
  } catch (e) {
    // Pre-check ↔ INSERT race: the creator joined another household between the
    // SELECT and this INSERT, so the partial UNIQUE(person_id) index fired.
    // Remove the just-created (member-less) household and surface the same
    // clean error the pre-check would have.
    if (isUniqueViolation(e)) {
      await db.prepare(`DELETE FROM households WHERE id = ?`).bind(householdId).run();
      throw new Error('already_in_household');
    }
    throw e;
  }
  return householdId;
}

/**
 * The household a person belongs to, with all members ordered primary → other
 * adults → children (then oldest first), including name-only dependents. Returns
 * null when the person is not in any (live) household.
 */
export async function getHouseholdForPerson(
  db: AppDb,
  personId: number,
): Promise<HouseholdWithMembers | null> {
  const membership = await memberRowForPerson(db, personId);
  if (!membership) return null;
  return getHousehold(db, membership.household_id);
}

/**
 * Like {@link getHouseholdForPerson} but each member's `display_name` is the
 * LIVE `people.display_name` for real members (person_id set) and the stored
 * name for dependents. This is the self-service surface's read — a real member
 * who later renames their account shows the current name, and no member's email
 * is ever selected (privacy rule: never render another member's email). Members
 * whose profile was deleted are left out.
 */
export async function getLiveHouseholdForPerson(
  db: AppDb,
  personId: number,
): Promise<HouseholdWithMembers | null> {
  const membership = await memberRowForPerson(db, personId);
  if (!membership) return null;
  const h = await db
    .prepare(
      `SELECT id, name, address, phone, created_at, updated_at
       FROM households WHERE id = ? AND deleted_at IS NULL`,
    )
    .bind(membership.household_id)
    .first<Omit<HouseholdWithMembers, 'members'>>();
  if (!h) return null;
  const { results } = await db
    .prepare(
      `SELECT hm.id AS id, hm.household_id AS household_id, hm.person_id AS person_id,
              COALESCE(p.display_name, hm.display_name) AS display_name,
              hm.role AS role, hm.is_primary AS is_primary, hm.is_owner AS is_owner, hm.created_at AS created_at
       FROM household_members hm
       LEFT JOIN people p ON p.id = hm.person_id AND p.deleted_at IS NULL
       WHERE hm.household_id = ? AND ${live('hm')}
       ORDER BY hm.is_primary DESC, hm.role ASC, hm.created_at, hm.id`,
    )
    .bind(membership.household_id)
    .all<HouseholdMember>();
  return { ...h, members: results };
}

/** A household by id with its ordered members, or null if missing/soft-deleted. */
export async function getHousehold(db: AppDb, householdId: number): Promise<HouseholdWithMembers | null> {
  const h = await db
    .prepare(
      `SELECT id, name, address, phone, created_at, updated_at
       FROM households WHERE id = ? AND deleted_at IS NULL`,
    )
    .bind(householdId)
    .first<Omit<HouseholdWithMembers, 'members'>>();
  if (!h) return null;
  // is_primary DESC → primary first; role ASC → 'adult' before 'child'.
  const { results } = await db
    .prepare(
      `SELECT ${MEMBER_COLS} FROM household_members
       WHERE household_id = ?
       ORDER BY is_primary DESC, role ASC, created_at, id`,
    )
    .bind(householdId)
    .all<HouseholdMember>();
  return { ...h, members: results };
}

/**
 * Update a household's name/address/phone. Actor must be an adult member or an
 * admin (throws 'not_authorized' otherwise). Returns true when a live row was
 * updated.
 */
export async function updateHousehold(
  db: AppDb,
  householdId: number,
  input: HouseholdInput,
  actorPersonId: number,
  isAdmin: boolean,
): Promise<boolean> {
  await assertCanEdit(db, householdId, actorPersonId, isAdmin);
  const r = await db
    .prepare(
      `UPDATE households SET name = ?, address = ?, phone = ?, updated_at = datetime('now')
       WHERE id = ? AND deleted_at IS NULL`,
    )
    .bind(input.name, input.address, input.phone, householdId)
    .run();
  return r.meta.changes > 0;
}

/**
 * Add a name-only dependent (person_id NULL) to a household. Actor must be an
 * adult member or an admin. Returns the new member id. Throws 'member_changed' when
 * the household was closed, or the actor left it, meanwhile.
 */
export async function addDependent(
  db: AppDb,
  householdId: number,
  displayName: string,
  role: HouseholdRole,
  actorPersonId: number,
  isAdmin: boolean,
): Promise<number> {
  await assertCanEdit(db, householdId, actorPersonId, isAdmin);
  const created = await insertMember(db, householdId, null, displayName, role, isAdmin ? null : actorPersonId);
  if (created === null) throw new Error('member_changed');
  return created;
}

/**
 * SQLite can give a removed member's id to the next one, so a form sends the
 * created_at it was rendered with next to the id. Throws 'member_changed' when the
 * row under that id is another person by now. Callers without a form omit it.
 */
export function sameMember(row: { created_at: string }, createdAt: string | undefined): void {
  if (createdAt !== undefined && row.created_at !== createdAt) throw new Error('member_changed');
}

/**
 * Remove a dependent (name-only, person_id NULL) member. Actor must be an adult
 * member of that household or an admin. Throws 'not_a_dependent' if the target
 * carries a person_id (real members leave via leaveHousehold / unlinkPerson).
 * Returns true when a row was deleted.
 */
export async function removeDependent(
  db: AppDb,
  memberId: number,
  actorPersonId: number,
  isAdmin: boolean,
  createdAt?: string,
): Promise<boolean> {
  const member = await db
    .prepare(`SELECT hm.household_id, hm.person_id, hm.created_at FROM household_members hm
              JOIN households h ON h.id = hm.household_id
              WHERE hm.id = ? AND h.deleted_at IS NULL`)
    .bind(memberId)
    .first<{ household_id: number; person_id: number | null; created_at: string }>();
  if (!member) return false;
  if (member.person_id !== null) throw new Error('not_a_dependent');
  await assertCanEdit(db, member.household_id, actorPersonId, isAdmin);
  sameMember(member, createdAt);
  return guardLastAdult(db, { id: memberId, ...member },
    db.prepare(`DELETE FROM household_members WHERE id = ? AND created_at = ? AND ${NOT_LAST_ADULT}`).bind(memberId, member.created_at));
}

/**
 * A person leaves their household: their own membership row is removed. The household
 * is closed (see the deletion model above) when no other REAL member remains, or when
 * the last adult leaves. Otherwise, when no primary contact remains, the oldest
 * adult REAL member becomes it. One batch, so a failure changes nothing. Returns
 * true when the person had a membership to remove.
 */
export async function leaveHousehold(db: AppDb, personId: number): Promise<boolean> {
  const membership = await memberRowForPerson(db, personId);
  if (!membership) return false;
  const { id, household_id: householdId } = membership;
  // The statements after the locks see the last committed writer, so an adult who leaves
  // or joins, or a child who is checked in, counts.
  const locks = lockMembers(db, householdId);
  const closed = `EXISTS (SELECT 1 FROM households h WHERE h.id = household_members.household_id AND h.deleted_at IS NOT NULL)`;
  const visited = `EXISTS (SELECT 1 FROM checkins c WHERE c.household_member_id = household_members.id)`;
  const results = await db.batch([
    ...locks,
    db.prepare(
      `UPDATE households SET deleted_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ? AND deleted_at IS NULL
         AND EXISTS (SELECT 1 FROM household_members me WHERE me.id = ? AND me.household_id = ? AND me.person_id = ?
           AND NOT (
             EXISTS (SELECT 1 FROM household_members other
               WHERE other.household_id = me.household_id AND other.id <> me.id AND other.person_id IS NOT NULL AND ${live('other')})
             AND (me.role = 'child' OR ${ANOTHER_ADULT})))`,
    ).bind(householdId, id, householdId, personId),
    // Visits point at their member, so those rows stay with the closed household.
    db.prepare(`UPDATE household_members SET person_id = NULL, is_primary = 0, is_owner = 0
      WHERE household_id = ? AND ${closed} AND ${visited}`).bind(householdId),
    db.prepare(`DELETE FROM household_members WHERE household_id = ? AND ${closed} AND NOT ${visited}`).bind(householdId),
    db.prepare(`DELETE FROM household_members WHERE id = ? AND household_id = ? AND person_id = ?`).bind(id, householdId, personId),
    nextContact(db, householdId),
  ]);
  const [close, , , left] = results.slice(locks.length);
  return close.meta.changes > 0 || left.meta.changes > 0;
}

/** Members of a closed household are history and cannot be changed. */
const IN_OPEN_HOUSEHOLD = `EXISTS (SELECT 1 FROM households h WHERE h.id = household_members.household_id AND h.deleted_at IS NULL)`;

/** The oldest adult with an account becomes the primary contact when there is none. */
function nextContact(db: AppDb, householdId: number): AppStatement {
  return db.prepare(
    `UPDATE household_members SET is_primary = 1
     WHERE id = (SELECT next.id FROM household_members next
         WHERE next.household_id = ? AND next.person_id IS NOT NULL AND next.role = 'adult' AND ${live('next')}
         ORDER BY next.created_at, next.id LIMIT 1)
       AND NOT EXISTS (SELECT 1 FROM household_members contact WHERE contact.household_id = ? AND contact.is_primary = 1)
       AND ${IN_OPEN_HOUSEHOLD}`,
  ).bind(householdId, householdId);
}

// ---------------------------------------------------------------------------
// Admin-only operations (callers gate on adminOnly).
// ---------------------------------------------------------------------------

/**
 * Link an existing real person into a household as a member (default role
 * 'adult', non-primary; display_name copied from the people row). Throws
 * 'household_not_found' when the household is missing or soft-deleted, and
 * 'already_in_household' if the person already belongs to one (including the
 * pre-check ↔ INSERT race, mapped from the partial UNIQUE(person_id) index).
 * Returns the new member id.
 */
export async function linkPersonToHousehold(
  db: AppDb,
  householdId: number,
  personId: number,
  role: HouseholdRole = 'adult',
): Promise<number> {
  const household = await db
    .prepare(`SELECT 1 FROM households WHERE id = ? AND deleted_at IS NULL`)
    .bind(householdId)
    .first();
  if (!household) throw new Error('household_not_found');
  if (await memberRowForPerson(db, personId)) throw new Error('already_in_household');
  const person = await db
    .prepare(`SELECT display_name FROM people WHERE id = ?`)
    .bind(personId)
    .first<{ display_name: string }>();
  if (!person) throw new Error('person_not_found');
  try {
    const created = await insertMember(db, householdId, personId, person.display_name, role);
    if (created === null) throw new Error('household_not_found');
    return created;
  } catch (e) {
    if (isUniqueViolation(e)) throw new Error('already_in_household'); // pre-check ↔ INSERT race
    throw e;
  }
}

/**
 * Remove a real person's membership row (staff). Throws 'last_adult' and changes nothing
 * when only children would be left. Returns true when removed.
 */
export async function unlinkPerson(db: AppDb, personId: number): Promise<boolean> {
  const member = await memberRowForPerson(db, personId);
  if (!member) return false;
  return guardLastAdult(db, member,
    db.prepare(`DELETE FROM household_members WHERE id = ? AND household_id = ? AND person_id = ? AND ${NOT_LAST_ADULT}`)
      .bind(member.id, member.household_id, personId),
    nextContact(db, member.household_id));
}

/**
 * Set a member's role (adult/child). Throws 'last_adult' when the last adult of a household
 * with other members would become a child. Returns true when a row changed.
 */
export async function setMemberRole(
  db: AppDb, memberId: number, role: HouseholdRole, createdAt?: string,
): Promise<boolean> {
  const member = await db.prepare(`SELECT id, household_id, created_at FROM household_members
    WHERE id = ? AND created_at = COALESCE(?, created_at) AND ${IN_OPEN_HOUSEHOLD}`)
    .bind(memberId, createdAt ?? null).first<{ id: number; household_id: number; created_at: string }>();
  if (!member) return false;
  return guardLastAdult(db, member, db.prepare(
    `UPDATE household_members SET role = ? WHERE id = ? AND created_at = ? AND ${IN_OPEN_HOUSEHOLD}
       ${role === 'child' ? `AND ${NOT_LAST_ADULT}` : ''}`,
  ).bind(role, memberId, member.created_at));
}

/**
 * Make one member the household's primary contact, clearing any other primary in
 * the same household (primary is exclusive). Returns true when the target member
 * exists in the household.
 */
export async function setPrimary(
  db: AppDb, householdId: number, memberId: number, createdAt?: string,
): Promise<boolean> {
  // Lock the household's members in id order first, as a check-in does. An UPDATE
  // alone locks them in table order, which can deadlock with it on Postgres.
  const locks = db.supportsRowLocks ? [db.prepare(
    `SELECT id FROM household_members WHERE household_id = ? ORDER BY id FOR UPDATE`,
  ).bind(householdId)] : [];
  const results = await db.batch([...locks, db.prepare(
    `UPDATE household_members SET is_primary = CASE WHEN id = ? THEN 1 ELSE 0 END
     WHERE household_id = ? AND ${IN_OPEN_HOUSEHOLD} AND EXISTS (
       SELECT 1 FROM household_members target
       WHERE target.id = ? AND target.household_id = ? AND target.created_at = COALESCE(?, target.created_at)
     )`,
  ).bind(memberId, householdId, memberId, householdId, createdAt ?? null)]);
  return results[locks.length].meta.changes > 0;
}

/**
 * List live households with member counts (dependents included) for the admin
 * directory, name-ordered. People whose profile was deleted are not counted. An optional
 * case-insensitive name substring filters.
 */
export async function listHouseholds(db: AppDb, opts: { q?: string } = {}): Promise<HouseholdSummary[]> {
  const q = (opts.q ?? '').trim();
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const { results } = await db
    .prepare(
      `SELECT h.id, h.name, h.address, h.phone, h.created_at, h.updated_at,
              COUNT(hm.id) AS member_count,
              (SELECT COUNT(*) FROM household_members hm2
               WHERE hm2.household_id = h.id AND hm2.is_owner = 1 AND ${live('hm2')}) AS owner_count,
              (SELECT COUNT(*) FROM household_members hm3
               WHERE hm3.household_id = h.id AND hm3.role = 'adult' AND ${live('hm3')}) AS adult_count
       FROM households h
       LEFT JOIN household_members hm ON hm.household_id = h.id AND ${live('hm')}
       WHERE h.deleted_at IS NULL
         AND (?1 = '' OR LOWER(h.name) LIKE LOWER(?2) ESCAPE '\\')
       GROUP BY h.id, h.name, h.address, h.phone, h.created_at, h.updated_at
       ORDER BY h.name, h.id`,
    )
    .bind(q, like)
    .all<HouseholdSummary>();
  return results;
}

export interface HouseholdWithoutAdult {
  id: number;
  name: string;
  members: { person_id: number | null; display_name: string }[];
}

/** Open households with members but no adult, for example after a profile was deleted. */
export async function listHouseholdsWithoutAdult(db: AppDb): Promise<HouseholdWithoutAdult[]> {
  const { results } = await db.prepare(
    `SELECT h.id, h.name, hm.person_id, COALESCE(p.display_name, hm.display_name) AS display_name
     FROM households h
     JOIN household_members hm ON hm.household_id = h.id
     LEFT JOIN people p ON p.id = hm.person_id AND p.deleted_at IS NULL
     WHERE h.deleted_at IS NULL AND ${live('hm')}
       AND NOT EXISTS (SELECT 1 FROM household_members adult
         WHERE adult.household_id = h.id AND adult.role = 'adult' AND ${live('adult')})
     ORDER BY h.name, h.id, hm.created_at, hm.id`,
  ).all<{ id: number; name: string; person_id: number | null; display_name: string }>();
  const found: HouseholdWithoutAdult[] = [];
  for (const { id, name, ...member } of results) {
    if (found.at(-1)?.id !== id) found.push({ id, name, members: [] });
    found.at(-1)!.members.push(member);
  }
  return found;
}
