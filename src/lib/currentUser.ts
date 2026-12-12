import { toSupportedLocale } from './locales';
// Loads the request's SessionUser from D1: the person row plus their team
// memberships, mapped to the shape middleware attaches as `Astro.locals.user`.
// The person row is re-read on every request so deactivation (active=0),
// soft-delete, and a session_epoch bump (signout) take effect immediately.
// The middleware loads only the person here (one query): the teams that count are the
// ones in the request's campus, which applyCampusContextToUser reads. Ported from the reference stack's getActivePersonById +
// getPersonTeamIds, adapted to the role model and the team_members schema
// (which — unlike the reference stack — has no soft-delete column, so only teams.deleted_at
// is filtered).
import { parseAdminAreasForRole } from './adminAreas';
import type { AppDb } from './appDb';
import type { SessionUser } from './types';

/** A signed-in person before a campus is chosen, so without their teams. */
export type SessionPerson = Omit<SessionUser, 'memberTeamIds' | 'leaderTeamIds'>;

interface PersonAuthRow {
  id: number;
  email: string;
  display_name: string;
  role: 'member' | 'editor' | 'admin';
  finance: number;
  lang: string | null;
  super_admin: number;
  admin_areas: string;
}

const PERSON_AUTH_COLS = 'id, email, display_name, role, finance, lang, super_admin, admin_areas';

/** A person's member ∪ leader team ids, excluding soft-deleted teams. */
async function loadTeamIds(
  db: AppDb,
  personId: number,
): Promise<{ memberTeamIds: number[]; leaderTeamIds: number[] }> {
  const { results } = await db
    .prepare(
      `SELECT tm.team_id, tm.is_leader
       FROM team_members tm
       JOIN teams t ON t.id = tm.team_id AND t.deleted_at IS NULL
       WHERE tm.person_id = ?`,
    )
    .bind(personId)
    .all<{ team_id: number; is_leader: number }>();
  return {
    memberTeamIds: results.map((r) => r.team_id),
    leaderTeamIds: results.filter((r) => r.is_leader === 1).map((r) => r.team_id),
  };
}

function toSessionPerson(person: PersonAuthRow): SessionPerson {
  return {
    id: person.id,
    email: person.email,
    displayName: person.display_name,
    role: person.role,
    isAdmin: person.role === 'admin',
    isEditor: person.role === 'editor',
    isSuperAdmin: person.role === 'admin' && person.super_admin === 1,
    adminAreas: parseAdminAreasForRole(person.admin_areas, person.role),
    finance: person.finance,
    lang: toSupportedLocale(person.lang),
  };
}

/**
 * Load the person behind a verified session. The person must be active, not
 * soft-deleted, and carry the epoch the session was minted at — an epoch bump
 * (signout / forced logout) revokes every older cookie. Returns null when any of
 * those checks fail.
 */
export async function loadSessionPerson(
  db: AppDb,
  personId: number,
  epoch: number,
): Promise<SessionPerson | null> {
  const person = await db
    .prepare(
      `SELECT ${PERSON_AUTH_COLS} FROM people
       WHERE id = ? AND active = 1 AND deleted_at IS NULL AND session_epoch = ?
         AND identity_state = 'active'
         AND auth_disabled_at IS NULL
         AND merged_into_person_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM person_merge_redirects redirects
           WHERE redirects.loser_person_id = people.id
         )`,
    )
    .bind(personId, epoch)
    .first<PersonAuthRow>();
  return person ? toSessionPerson(person) : null;
}

/** {@link loadSessionPerson} plus their team ids across every campus (a second query). */
export async function loadSessionUser(
  db: AppDb,
  personId: number,
  epoch: number,
): Promise<SessionUser | null> {
  const person = await loadSessionPerson(db, personId, epoch);
  return person && { ...person, ...(await loadTeamIds(db, person.id)) };
}

/**
 * Dev-only: attach a person by email with no session cookie, for the
 * AUTH_DEV_BYPASS_EMAIL middleware shortcut. Active + non-deleted only; there is
 * no epoch to check since no cookie is involved. Returns null if no such person.
 */
export async function loadSessionUserByEmail(db: AppDb, email: string): Promise<SessionUser | null> {
  const person = await db
    .prepare(
      `SELECT ${PERSON_AUTH_COLS} FROM people
       WHERE email = ? AND active = 1 AND deleted_at IS NULL
         AND identity_state = 'active'
         AND auth_disabled_at IS NULL
         AND merged_into_person_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM person_merge_redirects redirects
           WHERE redirects.loser_person_id = people.id
         )`,
    )
    .bind(email.trim().toLowerCase())
    .first<PersonAuthRow>();
  if (!person) return null;
  return { ...toSessionPerson(person), ...(await loadTeamIds(db, person.id)) };
}
