export const tables = ['people', 'campus_memberships', 'households', 'household_members', 'groups', 'group_members',
  'checkin_events', 'checkins', 'reg_events', 'registrations'];
// PostgreSQL rules on these tables call one of our functions that calls another by
// its bare name. A plain pg_restore or psql import has no lookup path for the inner
// call, so it rejects the rows and leaves the table empty. Ours sets that path.
export const nestedRuleTables = ['newcomer_activity', 'service_attendance', 'service_type_checkin_events'];
export const notEmpty = 'Target is not empty. No data was replaced. Choose a new, empty database.';
export const interrupted = 'Restore did not finish or could not be verified. The target may be incomplete. Do not use it or retry there. Check the backup and permissions, then start again with a new empty database.';

// Check both the foreign keys and the association between a check-in and its household.
const links = [
  ['campus_memberships', 'person_id', 'people'],
  ['household_members', 'person_id', 'people'],
  ['household_members', 'household_id', 'households'],
  ['group_members', 'person_id', 'people'],
  ['group_members', 'group_id', 'groups'],
  ['checkins', 'event_id', 'checkin_events'],
  ['checkins', 'household_member_id', 'household_members', 'AND p.household_id=c.household_id'],
  ['registrations', 'event_id', 'reg_events'],
  ['registrations', 'person_id', 'people'],
];
export const brokenLinks = links.map(([child, key, parent, extra = '']) =>
  `EXISTS (SELECT 1 FROM ${child} c WHERE c.${key} IS NOT NULL AND NOT EXISTS
    (SELECT 1 FROM ${parent} p WHERE p.id=c.${key} ${extra}))`).join(' OR ');
