// "May be somebody you know": a hint for staff on a registration that belongs to no person. A guest whose address the
// church already has gets the place without an account and without a link to the known person (see
// completeGuestRegistration). This compares the address when the page opens. It stores nothing.
import type { AppDb } from './appDb';
import { adminAreaForPath, hasAreaAccess } from './adminAreas';
import type { SessionUser } from './types';
import { intLit } from './regAdminCore';

export interface KnownAddress {
  kind: 'person' | 'household';
  /** Null for a profile that this person's People pages do not show: then the hint has no name and no link. */
  name: string | null;
  personId: number | null;
  /** Staff switched the profile off. A hidden profile from a visitor card or a group was never switched on. */
  deactivated: boolean;
}

/** The hint says that an address is in People, so it is only for staff who may open People. */
export function mayKnowPeople(user: SessionUser | null): boolean {
  return hasAreaAccess(user, adminAreaForPath('/admin/people')!);
}

/**
 * Who has the addresses of these registrations now, in the campus of the registration. `db` is the unscoped database,
 * because a hidden or deactivated profile is missing in the scoped one; every read names the campus itself.
 * `allCampuses`: the session works with all campuses, where People also shows profiles that are switched off.
 */
export const knownAddresses = (db: AppDb, registrationIds: readonly number[], allCampuses: boolean) =>
  knownFor(db, 'registrations', 'email', registrationIds, allCampuses);

/** The same for gifts without a person, by the donor's address. Giving is on PostgreSQL only. */
export const knownDonors = (db: AppDb, giftIds: readonly number[], allCampuses: boolean) =>
  knownFor(db, 'gifts', 'donor_email', giftIds, allCampuses);

async function knownFor(
  db: AppDb, table: 'registrations' | 'gifts', column: 'email' | 'donor_email', ids: readonly number[], allCampuses: boolean,
): Promise<Map<number, KnownAddress[]>> {
  const known = new Map<number, KnownAddress[]>();
  if (ids.length === 0) return known;
  const guests = `${table} r WHERE r.person_id IS NULL AND r.id IN (${ids.map(intLit).join(',')})`;
  const { results } = await db.prepare(
    `WITH guests AS (SELECT r.id, r.campus_id, lower(r.${column}) AS email FROM ${guests}),
     matches AS (
       SELECT g.id AS record_id, g.campus_id, l.person_id FROM guests g
         JOIN contact_points c ON c.kind = 'email' AND c.normalized_value = g.email
         JOIN person_contact_links l ON l.contact_point_id = c.id AND l.ended_at IS NULL
       UNION
       SELECT g.id, g.campus_id, p.id FROM guests g JOIN people p ON p.email = g.email)
     SELECT m.record_id AS record_id, 'person' AS kind, p.id AS id, p.display_name AS name, p.active AS active,
            CASE WHEN p.active = 0 AND p.identity_state = 'provisional' AND p.provisional_source NOT IN ('admin_people', 'people_import')
              THEN 1 ELSE 0 END AS hidden, cm.active AS here
       FROM matches m
       JOIN people p ON p.id = m.person_id AND p.deleted_at IS NULL AND p.identity_state <> 'merged'
       JOIN campus_memberships cm ON cm.person_id = p.id AND cm.campus_id = m.campus_id AND (cm.active = 1 OR p.active = 0)
     UNION ALL
     SELECT g.id, 'household', h.id, h.name, 1, 0, 1 FROM guests g
       JOIN contact_points c ON c.kind = 'email' AND c.normalized_value = g.email
       JOIN household_contact_links l ON l.contact_point_id = c.id AND l.campus_id = g.campus_id AND l.ended_at IS NULL
       JOIN households h ON h.id = l.household_id AND h.campus_id = g.campus_id AND h.deleted_at IS NULL
     ORDER BY 1, 2 DESC, 3`,
  ).all<{ record_id: number; kind: KnownAddress['kind']; id: number; name: string; active: number; hidden: number; here: number }>();
  for (const row of results) {
    const shown = Number(row.hidden) === 0 && (Number(row.here) === 1 || allCampuses);
    const list = known.get(Number(row.record_id)) ?? [];
    list.push({
      kind: row.kind,
      name: shown ? row.name : null,
      personId: shown && row.kind === 'person' ? Number(row.id) : null,
      deactivated: Number(row.active) === 0 && Number(row.hidden) === 0,
    });
    known.set(Number(row.record_id), list);
  }
  return known;
}
