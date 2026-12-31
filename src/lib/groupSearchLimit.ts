// The people search of the group pages, with a limit for each person who searches.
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
