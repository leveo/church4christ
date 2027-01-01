// Whose registration is it? The one rule for every member-facing lookup: the list under My events,
// one registration, the calendars, the dashboard and the event prayers.

/**
 * A registration linked to a person belongs to that person only, whatever address it carries.
 *
 * A registration without a link counts for the account that holds its address as sign-in address,
 * if it is not older than the time when the account got the address. That time is
 * verified_contact_owners.verified_at, which is written with every new owner of an address: at
 * sign-up, a confirmed change of address, an approved recovery, or setup. For accounts from before
 * 1.2.0 migration 0028 wrote the time of that upgrade ('legacy_unique'); the real time is unknown
 * and earlier, so only registrations after the upgrade count. An account without such a row gets
 * no registration by address.
 *
 * Arguments are SQL: the name the registrations table has in the query, and the placeholders of
 * the person id and the account's email.
 */
export function ownRegistrationSql(table: 'registrations' | 'r', person: string, email: string): string {
  return `(${table}.person_id = ${person} OR (${table}.person_id IS NULL AND LOWER(${table}.email) = LOWER(${email})
    AND EXISTS (SELECT 1 FROM verified_contact_owners address_owner
      JOIN contact_points address ON address.id = address_owner.contact_point_id AND address.kind = 'email'
      WHERE address_owner.person_id = ${person} AND address.normalized_value = LOWER(${table}.email)
        AND address_owner.verified_at <= ${table}.created_at)))`;
}
