// Which campus a staff change belongs to when All campuses is selected.
//
// Under All campuses the request database is not limited to a campus, so a new row
// would fall back to the column default (campus 1). A record that names no campus of
// its own (a new fund, a gift, a batch of statements) therefore needs one campus
// first. With a single active campus there is nothing to ask: that campus is used.
import type { AppDb } from './appDb';
import { campusIdForDatabase, scopeDatabase } from './campusScope';

export interface CampusChoice {
  id: number;
  slug: string;
  name: string;
}

/** Thrown before anything is written; pages answer it by asking for a campus. */
export class CampusRequiredError extends Error {
  constructor() {
    super('campus_required');
  }
}

/** The database to write through, or the campuses to choose from when that is open. */
export async function staffCampus(
  db: AppDb,
): Promise<{ db: AppDb; choices: null } | { db: null; choices: CampusChoice[] }> {
  if (campusIdForDatabase(db) !== null) return { db, choices: null };
  const { results } = await db
    .prepare('SELECT id, slug, name FROM campuses WHERE active = 1 ORDER BY id')
    .all<CampusChoice>();
  return results.length === 1
    ? { db: scopeDatabase(db, Number(results[0].id)), choices: null }
    : { db: null, choices: results };
}

/**
 * The database for changing a record that names its own campus. Under All campuses the
 * request database is not limited to one, so new rows of the record would fall back to
 * campus 1 and vanish from their campus.
 */
export async function recordCampusDb(
  db: AppDb,
  table: 'pledge_campaigns' | 'pledges' | 'mission_trips' | 'funds' | 'groups' | 'reg_events' | 'teams' | 'service_types' | 'ministries' | 'newcomer_submissions',
  id: number | string,
): Promise<AppDb> {
  if (campusIdForDatabase(db) !== null) return db;
  const campusId = await db.prepare(`SELECT campus_id FROM ${table} WHERE id = ?1`).bind(id).first<number>('campus_id');
  return campusId === null ? db : scopeDatabase(db, Number(campusId));
}

/** staffCampus() for write functions: the database of one campus, or CampusRequiredError. */
export async function staffCampusDb(db: AppDb): Promise<AppDb> {
  const target = await staffCampus(db);
  if (target.db === null) throw new CampusRequiredError();
  return target.db;
}
