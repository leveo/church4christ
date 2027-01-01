// Limits for each person on the group pages: the people search, and new people with contact details.
import type { AppDb } from './appDb';
import { searchPeopleForGroup, type GroupPersonHit } from './groupDb';
import { takeTry } from './pickupLimit';

/** Searches of one person in ten minutes, over all groups: one every ten seconds without a pause. */
export const GROUP_SEARCHES = 60;

/**
 * Null when the person has used up the searches of this ten-minute window. The key of the counter
 * holds only the person number, so it counts over all campuses and needs no secret of its own.
 * The search itself needs the unscoped database.
 */
export async function limitedGroupSearch(
  rawDb: AppDb,
  input: { groupId: number; searcherId: number; q: string; now?: string },
): Promise<GroupPersonHit[] | null> {
  const taken = await takeTry(rawDb, {
    secret: 'group-search', scope: ['group-search', input.searcherId], limit: GROUP_SEARCHES, now: input.now,
  });
  return taken && searchPeopleForGroup(rawDb, input.groupId, input.q);
}

/** New people with an email or phone that one group leader can enter in an hour, over all groups. */
export const GROUP_CONTACT_ADDS = 30;

/** The same for staff who manage groups: one every twelve seconds for a whole hour. */
export const STAFF_CONTACT_ADDS = 300;

/**
 * Counts one new person with an email or phone, whatever becomes of it. False when the person
 * who adds has used up this hour. Call it before the contact details are looked at. Adding by
 * name only is not counted.
 */
export async function takeGroupContactAdd(
  rawDb: AppDb,
  input: { adderId: number; staff: boolean; now?: string },
): Promise<boolean> {
  return (await takeTry(rawDb, {
    secret: 'group-contact-add', scope: ['group-contact-add', input.adderId], hourly: true,
    limit: input.staff ? STAFF_CONTACT_ADDS : GROUP_CONTACT_ADDS, now: input.now,
  })) !== null;
}
