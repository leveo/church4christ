// Whose registration is it? The one rule for every member-facing lookup: the list under My events,
// one registration, the calendars, the dashboard and the event prayers.

/**
 * A registration linked to a person belongs to that person only, whatever address it carries.
 * The address counts only for a registration without a link (person_id IS NULL).
 * Arguments are SQL: the column prefix ('r.' or '') and the placeholders of the person id and the email.
 */
export function ownRegistrationSql(prefix: '' | 'r.', person: string, email: string): string {
  return `(${prefix}person_id = ${person} OR (${prefix}person_id IS NULL AND LOWER(${prefix}email) = LOWER(${email})))`;
}
