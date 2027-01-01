// Who counts as an adult when people are added to groups and serving teams. A child has the
// household role 'child', or a birthday less than 18 years ago (the age limit of the Planning
// Center converter); somebody with neither is an adult. A person belongs to one household only,
// which may be in another campus, so the condition needs the unscoped database.
import { todayInTz } from './dates';

/** SQL condition for the alias `person`; bind adultBirthday() at `mark`. */
export function adultSql(person: string, mark: string): string {
  return `((${person}.birthday IS NULL OR ${person}.birthday <= ${mark})
  AND NOT EXISTS (SELECT 1 FROM household_members hm WHERE hm.person_id = ${person}.id AND hm.role = 'child'))`;
}

/** The latest birthday of an adult. */
export function adultBirthday(): string {
  const [year, ...monthDay] = todayInTz().split('-');
  return [Number(year) - 18, ...monthDay].join('-');
}
