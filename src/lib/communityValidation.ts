import type { AppDb } from './appDb';
import { errorText } from './errorText';
import { campusIdForDatabase } from './campusScope';
import { t } from './i18n';
import type { Locale } from './locales';

/** A message written for the person using the form; any other error is internal. */
export class CommunityInputError extends Error {}

/** What a community admin page shows for a failed action; unexpected errors are only logged. */
export function communityActionError(error: unknown, lang: Locale): string {
  if (error instanceof CommunityInputError) return error.message;
  console.error('community admin action failed', errorText(error));
  return t(lang, 'admin.builder.err.saveFailed');
}

export function requireCampus(db: AppDb): number {
  const campusId = campusIdForDatabase(db);
  if (campusId === null)
    throw new CommunityInputError('Select a campus before making changes.');
  return campusId;
}
export function positiveId(value: unknown): number {
  const id =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value)
        ? Number(value)
        : NaN;
  if (!Number.isSafeInteger(id) || id <= 0)
    throw new CommunityInputError('Choose a valid record.');
  return id;
}
export function cleanText(value: string, max: number, required = true): string {
  const result = value.trim();
  if (
    (required && !result) ||
    result.length > max ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(result)
  ) {
    throw new CommunityInputError(`Enter ${required ? '1' : '0'} to ${max} characters.`);
  }
  return result;
}
export async function requirePerson(
  db: AppDb,
  personId: number,
): Promise<void> {
  requireCampus(db);
  if (
    !(await db
      .prepare(
        'SELECT id FROM people WHERE id=? AND active=1 AND deleted_at IS NULL',
      )
      .bind(positiveId(personId))
      .first())
  ) {
    throw new CommunityInputError('Choose an active member of this campus.');
  }
}
export async function requireFellowship(
  db: AppDb,
  fellowshipId: number | null,
): Promise<void> {
  requireCampus(db);
  if (
    fellowshipId !== null &&
    !(await db
      .prepare('SELECT id FROM fellowships WHERE id=? AND active=1')
      .bind(positiveId(fellowshipId))
      .first())
  ) {
    throw new CommunityInputError('Choose an active fellowship in this campus.');
  }
}
export function utcTime(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{3})?)?Z$/.test(value))
    throw new CommunityInputError('Enter a valid UTC date and time.');
  const time = new Date(value);
  if (
    !Number.isFinite(time.getTime()) ||
    time.toISOString().slice(0, 10) !== value.slice(0, 10)
  )
    throw new CommunityInputError('Enter a valid UTC date and time.');
  return time.toISOString();
}
