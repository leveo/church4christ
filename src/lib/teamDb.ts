// Page-scoped queries for the coordinator-facing serve pages (plans index,
// matrix, teams directory, team detail): service-type/team/position reads with
// localized names, team membership mutations, application review, the
// leader-facing "potential volunteers" union, and the matrix grid data.
//
// Ported from the reference stack (adminDb team/application functions, giftDb
// listPotentialVolunteers, db.getMatrix), adapted to church-cms: names come
// from *_i18n companion tables (via i18nJoin, en fallback), there is no
// congregation column, `team_members` has no id/deleted_at/updated_at (so add
// is INSERT-or-ignore and remove is a hard DELETE of the membership row), and
// `team_applications.decided_by` is TEXT (the decider's email).
//
// Authorization stays in the pages: every caller re-checks admin-or-leader of
// the target team (via SessionUser.leaderTeamIds or planDb.canEditPosition)
// before invoking a mutation here.
import { adultBirthday, adultSql } from './adultRule';
import { campusIdForDatabase, inCampus, scopeDatabase, unscopedDatabase } from './campusScope';
import type { AppDb, AppStatement, SnapshotBackend } from './appDb';
import { i18nJoin, type Locale } from './db';
import { todayInTz, CHURCH_TZ } from './dates';
import type { SupportedLocale } from './locales';
import { loadExtraI18n, saveExtraI18n, type ExtraTexts } from './i18nExtras';
import { leftCampus, listPlans, type PlanListRow } from './planDb';
import { recordCampusDb, staffCampusDb } from './staffCampus';
import { compareText, integerList, queryInChunks } from './sqlIn';

const TZ = CHURCH_TZ;

// ── Service types ──

export interface ServiceTypeRow {
  id: number;
  name: string;
  start_time: string | null;
  end_time: string | null;
}

/** Active service types, localized name with en fallback, in sort order. */
export async function listServiceTypes(db: AppDb, locale: Locale): Promise<ServiceTypeRow[]> {
  const stJ = i18nJoin('service_type_i18n', 'st', 'service_type_id', ['name'], locale);
  const { results } = await db
    .prepare(
      `SELECT st.id AS id, ${stJ.select}, st.start_time AS start_time, st.end_time AS end_time
       FROM service_types st
       ${stJ.joins}
       WHERE st.deleted_at IS NULL
       ORDER BY st.sort, st.id`,
    )
    .all<ServiceTypeRow>();
  return results;
}

export interface ServiceTypeAdminRow extends ServiceTypeRow {
  name_en: string;
  name_zh: string | null;
  sort: number;
  /** Names in the other supported languages (es, ja, ...): `{ code: { name } }`. */
  extra: ExtraTexts;
}

/** Non-deleted service types with BOTH locale names + sort, for the admin CRUD table. */
export async function listServiceTypesAdmin(db: AppDb): Promise<ServiceTypeAdminRow[]> {
  const { results } = await db
    .prepare(
      `SELECT st.id AS id, st.start_time AS start_time, st.end_time AS end_time, st.sort AS sort,
              en.name AS name_en, zh.name AS name_zh, COALESCE(en.name, zh.name) AS name
       FROM service_types st
       LEFT JOIN service_type_i18n en ON en.service_type_id = st.id AND en.locale = 'en'
       LEFT JOIN service_type_i18n zh ON zh.service_type_id = st.id AND zh.locale = 'zh'
       WHERE st.deleted_at IS NULL
       ORDER BY st.sort, st.id`,
    )
    .all<Omit<ServiceTypeAdminRow, 'extra'>>();
  const extras = await loadExtraI18n(db, 'service_type_i18n', 'service_type_id', ['name']);
  return results.map((row) => ({ ...row, extra: extras.get(String(row.id)) ?? {} }));
}

export interface ServiceTypeInput {
  nameEn: string;
  nameZh: string | null;
  /** Names in the other supported languages; a blank value removes that language's row. */
  extraNames?: Partial<Record<SupportedLocale, string>>;
  startTime: string | null;
  endTime: string | null;
  sort: number;
}

async function upsertServiceTypeI18n(db: AppDb, id: number, locale: Locale, name: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO service_type_i18n (service_type_id, locale, name) VALUES (?1, ?2, ?3)
       ON CONFLICT(service_type_id, locale) DO UPDATE SET name = excluded.name`,
    )
    .bind(id, locale, name)
    .run();
}

/**
 * Create (id null) or update a service type + its i18n names. Returns the id. Under All campuses, one that
 * exists keeps its campus, and a new one needs a campus first (CampusRequiredError).
 */
export async function saveServiceType(db: AppDb, id: number | null, input: ServiceTypeInput): Promise<number> {
  db = id ? await recordCampusDb(db, 'service_types', id) : await staffCampusDb(db);
  let stId = id;
  if (stId) {
    const saved = await db
      .prepare(`UPDATE service_types SET start_time = ?1, end_time = ?2, sort = ?3, deleted_at = NULL WHERE id = ?4`)
      .bind(input.startTime, input.endTime, input.sort, stId)
      .run();
    if (saved.meta.changes === 0) return stId; // not in the selected campus
  } else {
    const row = await db
      .prepare(`INSERT INTO service_types (start_time, end_time, sort) VALUES (?1, ?2, ?3) RETURNING id`)
      .bind(input.startTime, input.endTime, input.sort)
      .first<{ id: number }>();
    stId = row!.id;
  }
  await upsertServiceTypeI18n(db, stId, 'en', input.nameEn);
  if (input.nameZh) await upsertServiceTypeI18n(db, stId, 'zh', input.nameZh);
  await saveExtraI18n(
    db,
    'service_type_i18n',
    'service_type_id',
    stId,
    Object.fromEntries(Object.entries(input.extraNames ?? {}).map(([code, name]) => [code, { name }])),
    'name',
  );
  return stId;
}

export async function softDeleteServiceType(db: AppDb, id: number): Promise<void> {
  await db.prepare(`UPDATE service_types SET deleted_at = datetime('now') WHERE id = ?`).bind(id).run();
}

// ── Team soft-delete / restore (admin teams page) ──

export interface TeamAdminRow extends TeamSummary {
  deleted_at: string | null;
}

/** All teams INCLUDING soft-deleted ones, for the admin teams list. */
export async function listTeamsAdmin(db: AppDb, locale: Locale): Promise<TeamAdminRow[]> {
  const tmJ = i18nJoin('team_i18n', 'tm', 'team_id', ['name'], locale);
  const minJ = i18nJoin('ministry_i18n', 'min', 'ministry_id', ['name'], locale);
  const today = todayInTz(TZ);
  const { results } = await db
    .prepare(
      `SELECT tm.id AS id, COALESCE(tm_l.name, tm_d.name) AS name, tm.deleted_at AS deleted_at,
              min.id AS ministry_id, min.slug AS ministry_slug,
              COALESCE(min_l.name, min_d.name) AS ministry_name,
              (SELECT COUNT(*) FROM team_members
                 JOIN people ON people.id = team_members.person_id AND people.deleted_at IS NULL
                 WHERE team_members.team_id = tm.id) AS member_count,
              (SELECT COUNT(*) FROM team_members
                 JOIN people ON people.id = team_members.person_id AND people.deleted_at IS NULL
                 WHERE team_members.team_id = tm.id AND team_members.is_leader = 1) AS leader_count,
              (SELECT COUNT(*) FROM plan_positions pp
                 JOIN plans ON plans.id = pp.plan_id AND plans.deleted_at IS NULL AND plans.plan_date >= ?1
                 JOIN positions pos ON pos.id = pp.position_id AND pos.deleted_at IS NULL AND pos.team_id = tm.id
                 WHERE pp.open_signup = 1) AS open_slots
       FROM teams tm
       ${tmJ.joins}
       LEFT JOIN ministries min ON min.id = tm.ministry_id
       ${minJ.joins}
       ORDER BY tm.deleted_at IS NOT NULL, tm.sort, tm.id`,
    )
    .bind(today)
    .all<TeamAdminRow>();
  return results;
}

export async function softDeleteTeam(db: AppDb, id: number): Promise<void> {
  await db.prepare(`UPDATE teams SET deleted_at = datetime('now') WHERE id = ?`).bind(id).run();
}

export async function restoreTeam(db: AppDb, id: number): Promise<void> {
  await db.prepare(`UPDATE teams SET deleted_at = NULL WHERE id = ?`).bind(id).run();
}

// ── Teams directory ──

export interface TeamSummary {
  id: number;
  name: string;
  ministry_id: number | null;
  ministry_slug: string | null;
  ministry_name: string | null;
  member_count: number;
  leader_count: number;
  /** Open-signup plan positions on future, non-deleted plans of this team. */
  open_slots: number;
}

/** All teams with localized names, their ministry, member/leader counts, and an open-slot count. */
export async function listTeamSummaries(db: AppDb, locale: Locale): Promise<TeamSummary[]> {
  const tmJ = i18nJoin('team_i18n', 'tm', 'team_id', ['name'], locale);
  const minJ = i18nJoin('ministry_i18n', 'min', 'ministry_id', ['name'], locale);
  const today = todayInTz(TZ);
  const { results } = await db
    .prepare(
      `SELECT tm.id AS id, COALESCE(tm_l.name, tm_d.name) AS name,
              min.id AS ministry_id, min.slug AS ministry_slug,
              COALESCE(min_l.name, min_d.name) AS ministry_name,
              (SELECT COUNT(*) FROM team_members
                 JOIN people ON people.id = team_members.person_id AND people.deleted_at IS NULL
                 WHERE team_members.team_id = tm.id) AS member_count,
              (SELECT COUNT(*) FROM team_members
                 JOIN people ON people.id = team_members.person_id AND people.deleted_at IS NULL
                 WHERE team_members.team_id = tm.id AND team_members.is_leader = 1) AS leader_count,
              (SELECT COUNT(*) FROM plan_positions pp
                 JOIN plans ON plans.id = pp.plan_id AND plans.deleted_at IS NULL AND plans.plan_date >= ?1
                 JOIN positions pos ON pos.id = pp.position_id AND pos.deleted_at IS NULL AND pos.team_id = tm.id
                 WHERE pp.open_signup = 1) AS open_slots
       FROM teams tm
       ${tmJ.joins}
       LEFT JOIN ministries min ON min.id = tm.ministry_id AND min.deleted_at IS NULL
       ${minJ.joins}
       WHERE tm.deleted_at IS NULL
       ORDER BY tm.sort, tm.id`,
    )
    .bind(today)
    .all<TeamSummary>();
  return results;
}

export interface TeamDetailRow {
  id: number;
  name: string;
  ministry_id: number | null;
  ministry_slug: string | null;
  ministry_name: string | null;
  /** The ministry's category — drives the potential-volunteers match. */
  category: string | null;
}

/** One non-deleted team with its localized name and ministry (null-safe). */
export async function getTeam(db: AppDb, id: number, locale: Locale): Promise<TeamDetailRow | null> {
  const tmJ = i18nJoin('team_i18n', 'tm', 'team_id', ['name'], locale);
  const minJ = i18nJoin('ministry_i18n', 'min', 'ministry_id', ['name'], locale);
  return db
    .prepare(
      `SELECT tm.id AS id, COALESCE(tm_l.name, tm_d.name) AS name,
              min.id AS ministry_id, min.slug AS ministry_slug,
              COALESCE(min_l.name, min_d.name) AS ministry_name, min.category AS category
       FROM teams tm
       ${tmJ.joins}
       LEFT JOIN ministries min ON min.id = tm.ministry_id AND min.deleted_at IS NULL
       ${minJ.joins}
       WHERE tm.id = ? AND tm.deleted_at IS NULL`,
    )
    .bind(id)
    .first<TeamDetailRow>();
}

export interface MinistryOption {
  id: number;
  name: string;
  category: string;
  campus_id: number;
}

/** Active ministries as select options (id + localized name), in sort order. */
export async function listMinistryOptions(db: AppDb, locale: Locale): Promise<MinistryOption[]> {
  const minJ = i18nJoin('ministry_i18n', 'min', 'ministry_id', ['name'], locale);
  const { results } = await db
    .prepare(
      `SELECT min.id AS id, COALESCE(min_l.name, min_d.name) AS name, min.category AS category,
              min.campus_id AS campus_id
       FROM ministries min
       ${minJ.joins}
       WHERE min.active = 1 AND min.deleted_at IS NULL
       ORDER BY min.sort, min.id`,
    )
    .all<MinistryOption>();
  return results;
}

export interface CreateTeamArgs {
  ministryId: number | null;
  nameEn: string;
  nameZh?: string | null;
  /** Names in the other supported languages (es, ja, ...). */
  extraNames?: Partial<Record<SupportedLocale, string>>;
  sort?: number;
}

/**
 * Create a team + its i18n names (en required; zh only when provided), in the campus of its
 * ministry. Without a ministry, All campuses needs a campus first (CampusRequiredError). Returns
 * the id, or null when the ministry is not among those of `db`.
 */
export async function createTeam(db: AppDb, args: CreateTeamArgs): Promise<number | null> {
  const { ministryId, nameEn, nameZh = null, sort = 0 } = args;
  if (ministryId === null) db = await staffCampusDb(db);
  else {
    const campusId = ministryId > 2_147_483_647 ? null : await db
      .prepare('SELECT campus_id FROM ministries WHERE id = ? AND deleted_at IS NULL')
      .bind(ministryId)
      .first<number>('campus_id');
    if (campusId === null) return null;
    if (campusIdForDatabase(db) === null) db = scopeDatabase(db, Number(campusId));
  }
  const created = await db
    .prepare(`INSERT INTO teams (ministry_id, sort) VALUES (?, ?) RETURNING id`)
    .bind(ministryId, sort)
    .first<{ id: number }>();
  const teamId = created!.id;
  const stmts = [
    db.prepare(`INSERT INTO team_i18n (team_id, locale, name) VALUES (?, 'en', ?)`).bind(teamId, nameEn),
  ];
  if (nameZh) {
    stmts.push(db.prepare(`INSERT INTO team_i18n (team_id, locale, name) VALUES (?, 'zh', ?)`).bind(teamId, nameZh));
  }
  await db.batch(stmts);
  await saveExtraI18n(
    db,
    'team_i18n',
    'team_id',
    teamId,
    Object.fromEntries(Object.entries(args.extraNames ?? {}).filter(([, name]) => name).map(([code, name]) => [code, { name }])),
    'name',
  );
  return teamId;
}

// ── Members ──

export interface TeamMemberRow {
  person_id: number;
  display_name: string;
  /** Null for somebody who does not belong to the campus now. */
  email: string | null;
  is_leader: number;
  /** 1 when the person does not belong to the campus of the team now. Only for those who manage the team. */
  left_campus: number;
}

/** A team's roster (leaders first), excluding soft-deleted people. Whoever is in the team is listed, whatever campus the row names. */
export async function listTeamMembers(db: AppDb, teamId: number): Promise<TeamMemberRow[]> {
  const { results } = await unscopedDatabase(db)
    .prepare(
      `SELECT own.person_id AS person_id, people.display_name AS display_name, people.email AS email,
              own.is_leader AS is_leader, ${leftCampus('own.person_id', 'tm.campus_id')} AS left_campus
       FROM team_members own
       JOIN teams tm ON tm.id = own.team_id${inCampus(db, 'tm.campus_id')}
       JOIN people ON people.id = own.person_id AND people.deleted_at IS NULL
       WHERE own.team_id = ?
       ORDER BY own.is_leader DESC, people.display_name, people.id`,
    )
    .bind(teamId)
    .all<TeamMemberRow>();
  return results.map((row) => ({ ...row, email: Number(row.left_campus) ? null : row.email }));
}

/** The team and the change, for an entry in the audit history. */
const auditDetail = (teamId: number): string => JSON.stringify({ teamId });

/** Two changes of one team at the same moment wait for each other here, so each is recorded once. */
const lockTeam = (db: AppDb, teamId: number): AppStatement =>
  unscopedDatabase(db).prepare(`UPDATE teams SET sort = sort WHERE id = ?${inCampus(db, 'campus_id')}`).bind(teamId);

/**
 * The first statements of a change in a team. D1 runs one change at a time. On PostgreSQL the
 * change waits here for others of the same person, and the next statements see what those saved.
 * An UPDATE locks its row first and then, in a trigger, the number of the person; so this does the
 * same with the profile. Whoever changes a campus membership takes that second lock too.
 */
const lockPerson = (db: AppDb, personId: number): AppStatement[] => (db.supportsRowLocks
  ? [
      unscopedDatabase(db).prepare('SET TRANSACTION ISOLATION LEVEL READ COMMITTED'),
      unscopedDatabase(db).prepare('SELECT id FROM people WHERE id = ? FOR KEY SHARE').bind(personId),
      unscopedDatabase(db).prepare('SELECT pg_advisory_xact_lock(CAST(? AS BIGINT))').bind(personId),
    ]
  : []);

/**
 * SQL for the write itself: the person can join the team, by the same rule as getTeamCandidate().
 * `anyAge` when staff with full serving rights have confirmed somebody under 18.
 */
const canJoin = (person: string, team: string, anyAge: boolean): string => `EXISTS (SELECT 1 FROM people p
           JOIN teams jt ON jt.id = ${team} AND jt.deleted_at IS NULL
           JOIN campus_memberships cm ON cm.person_id = p.id AND cm.campus_id = jt.campus_id AND cm.active = 1
           WHERE p.id = ${person} AND p.deleted_at IS NULL AND p.active = 1${anyAge ? '' : ` AND ${adultSql('p', `'${adultBirthday()}'`)}`})`;

/**
 * The statements that add a person to a team, with an entry in the audit history when they were
 * not in it. Both rows get the campus of the team, also under All campuses, and both check the
 * person again. With an application, both depend on its approval. The last one changes a row when
 * the person is in the team now.
 */
export function addMemberStatements(
  db: AppDb,
  input: { teamId: number; personId: number; actorId: number | null; leader?: boolean; applicationId?: number; anyAge?: boolean },
): AppStatement[] {
  // An application is approved in the statement before these.
  const approved = input.applicationId === undefined ? '' : ` AND EXISTS (
    SELECT 1 FROM team_applications ta WHERE ta.id = ${integerList([input.applicationId])} AND ta.status = 'A')`;
  const leader = input.leader ? 1 : 0;
  const all = unscopedDatabase(db);
  const here = inCampus(db, 'tm.campus_id');
  const anyAge = input.anyAge ?? false;
  return [
    ...lockPerson(db, input.personId),
    lockTeam(db, input.teamId),
    all
      .prepare(
        `INSERT INTO identity_audit_events (campus_id, event_type, actor_person_id, subject_person_id, metadata_json)
         SELECT tm.campus_id, 'team_member_added', CAST(?1 AS INTEGER), CAST(?2 AS INTEGER), CAST(?3 AS TEXT) FROM teams tm
         WHERE tm.id = ?4 AND tm.deleted_at IS NULL${here}${approved} AND ${canJoin('?2', '?4', anyAge)}
           AND NOT EXISTS (SELECT 1 FROM team_members own WHERE own.team_id = ?4 AND own.person_id = ?2)`,
      )
      .bind(input.actorId, input.personId, auditDetail(input.teamId), input.teamId),
    all
      .prepare(
        `INSERT INTO team_members (campus_id, team_id, person_id, is_leader)
         SELECT tm.campus_id, tm.id, CAST(?1 AS INTEGER), ${leader} FROM teams tm
         WHERE tm.id = ?2 AND tm.deleted_at IS NULL${here}${approved} AND ${canJoin('?1', '?2', anyAge)}
         ON CONFLICT(team_id, person_id) DO UPDATE SET campus_id = excluded.campus_id${input.leader ? ', is_leader = 1' : ''}`,
      )
      .bind(input.personId, input.teamId),
  ];
}

/** Runs addMemberStatements(); false when the person cannot join the team (any more). */
export async function addMember(db: AppDb, input: Parameters<typeof addMemberStatements>[1]): Promise<boolean> {
  const results = await db.batch(addMemberStatements(db, input));
  return results[results.length - 1].meta.changes > 0;
}

/** Idempotent add: somebody who is in the team already stays as they are. False when they cannot join the team. */
export async function addTeamMember(
  db: AppDb, teamId: number, personId: number, actorId: number | null, anyAge = false,
): Promise<boolean> {
  return addMember(db, { teamId, personId, actorId, anyAge });
}

/** Limits a change of team_members to teams of the campus of `db`. */
const ofTeam = (db: AppDb): string =>
  ` AND EXISTS (SELECT 1 FROM teams tm WHERE tm.id = team_members.team_id${inCampus(db, 'tm.campus_id')})`;

/** Remove a membership row (team_members has no soft-delete column), with an entry in the audit history. */
export async function removeTeamMember(db: AppDb, teamId: number, personId: number, actorId: number): Promise<void> {
  const all = unscopedDatabase(db);
  await db.batch([
    ...lockPerson(db, personId),
    lockTeam(db, teamId),
    all
      .prepare(
        `INSERT INTO identity_audit_events (campus_id, event_type, actor_person_id, subject_person_id, metadata_json)
         SELECT tm.campus_id, 'team_member_removed', CAST(?1 AS INTEGER), own.person_id, CAST(?2 AS TEXT)
         FROM team_members own JOIN teams tm ON tm.id = own.team_id${inCampus(db, 'tm.campus_id')}
         WHERE own.team_id = ?3 AND own.person_id = ?4`,
      )
      .bind(actorId, auditDetail(teamId), teamId, personId),
    all.prepare(`DELETE FROM team_members WHERE team_id = ? AND person_id = ?${ofTeam(db)}`).bind(teamId, personId),
  ]);
}

// ── Who can join a team ──

export interface TeamCandidate {
  id: number;
  display_name: string;
  /** 1 when the records list this person as under 18. Only for staff with full serving rights. */
  young: number;
}

const CANDIDATES = `SELECT p.id AS id, p.display_name AS display_name,
    CASE WHEN ${adultSql('p', '?1')} THEN 0 ELSE 1 END AS young
  FROM people p
  WHERE p.deleted_at IS NULL AND p.active = 1
    AND EXISTS (SELECT 1 FROM campus_memberships cm WHERE cm.person_id = p.id AND cm.active = 1
      AND cm.campus_id = `;
const TEAM_CAMPUS = '(SELECT tm.campus_id FROM teams tm WHERE tm.id = ?2 AND tm.deleted_at IS NULL))';
const candidateCampus = (target: { teamId: number } | { campusId: number }): [string, number] =>
  ('teamId' in target ? [TEAM_CAMPUS, target.teamId] : ['?2)', target.campusId]);

/** The active people of the team's campus (or of the campus itself). Leaves out everybody under 18 unless `anyAge`. Needs the unscoped database. */
export async function listTeamCandidates(
  rawDb: AppDb,
  target: { teamId: number } | { campusId: number },
  anyAge: boolean,
): Promise<TeamCandidate[]> {
  const [campus, id] = candidateCampus(target);
  const { results } = await rawDb
    .prepare(`${CANDIDATES}${campus} ORDER BY p.display_name, p.id`)
    .bind(adultBirthday(), id)
    .all<TeamCandidate>();
  return anyAge ? results : results.filter((person) => Number(person.young) === 0);
}

/** One active person of the team's campus (or of the campus itself), or null. Needs the unscoped database. */
export async function getTeamCandidate(
  rawDb: AppDb,
  target: { teamId: number } | { campusId: number },
  personId: number | null,
): Promise<TeamCandidate | null> {
  // PostgreSQL refuses to compare a number above its integer range.
  if (personId === null || personId > 2_147_483_647) return null;
  const [campus, id] = candidateCampus(target);
  const row = await rawDb
    .prepare(`${CANDIDATES}${campus} AND p.id = ?3`)
    .bind(adultBirthday(), id, personId)
    .first<TeamCandidate>();
  return row && { ...row, young: Number(row.young) };
}

/** Only an active person who belongs to the campus of the team becomes its leader. */
export async function setTeamLeader(db: AppDb, teamId: number, personId: number, isLeader: boolean): Promise<void> {
  await db.batch([...lockPerson(db, personId), unscopedDatabase(db)
    .prepare(`UPDATE team_members SET is_leader = ? WHERE team_id = ? AND person_id = ?${ofTeam(db)}${isLeader ? ` AND ${canJoin('team_members.person_id', 'team_members.team_id', true)}` : ''}`)
    .bind(isLeader ? 1 : 0, teamId, personId)]);
}

export interface PositionRow {
  id: number;
  name: string;
  sort: number;
}

/** A team's non-deleted positions, localized, in sort order. */
export async function listTeamPositions(db: AppDb, teamId: number, locale: Locale): Promise<PositionRow[]> {
  const posJ = i18nJoin('position_i18n', 'pos', 'position_id', ['name'], locale);
  const { results } = await db
    .prepare(
      `SELECT pos.id AS id, ${posJ.select}, pos.sort AS sort
       FROM positions pos
       ${posJ.joins}
       WHERE pos.team_id = ? AND pos.deleted_at IS NULL
       ORDER BY pos.sort, pos.id`,
    )
    .bind(teamId)
    .all<PositionRow>();
  return results;
}

export interface PersonOption {
  id: number;
  display_name: string;
}

/** Active, non-deleted people for the add-member select. */
export async function listActivePeople(db: AppDb): Promise<PersonOption[]> {
  const { results } = await db
    .prepare(
      `SELECT id, display_name FROM people
       WHERE active = 1 AND deleted_at IS NULL
       ORDER BY display_name`,
    )
    .all<PersonOption>();
  return results;
}

// ── Applications ──

export interface ApplicationRow {
  id: number;
  person_id: number;
  person_name: string;
  /** Null for an applicant who does not belong to the campus now. */
  person_email: string | null;
  team_id: number;
  team_name: string;
  position_name: string | null;
  message: string | null;
  status: 'P' | 'A' | 'R';
  created_at: string;
  /** 1 when the applicant has ever completed the spiritual-gifts quiz. */
  has_gifts: number;
}

/** The same applications for the list and for its number. */
const pendingApplications = (db: AppDb): string => `FROM team_applications ta
       JOIN people ON people.id = ta.person_id AND people.deleted_at IS NULL
       JOIN teams tm ON tm.id = ta.team_id${inCampus(db, 'tm.campus_id')}`;

/** Pending applications for the given teams (localized team/position names, gift
 *  badge flag), oldest first. */
export async function listPendingApplicationsForTeams(
  db: AppDb,
  teamIds: number[],
  locale: Locale,
): Promise<ApplicationRow[]> {
  if (teamIds.length === 0) return [];
  const posJ = i18nJoin('position_i18n', 'pos', 'position_id', ['name'], locale);
  const tmJ = i18nJoin('team_i18n', 'tm', 'team_id', ['name'], locale);
  return queryInChunks(teamIds, (marks, chunk) => unscopedDatabase(db)
    .prepare(
      `SELECT ta.id AS id, ta.person_id AS person_id, people.display_name AS person_name,
              CASE WHEN ${leftCampus('ta.person_id', 'tm.campus_id')} = 1 THEN NULL ELSE people.email END AS person_email, ta.team_id AS team_id,
              COALESCE(tm_l.name, tm_d.name) AS team_name,
              COALESCE(pos_l.name, pos_d.name) AS position_name,
              ta.message AS message, ta.status AS status, ta.created_at AS created_at,
              EXISTS(SELECT 1 FROM gift_results gr WHERE gr.person_id = ta.person_id AND gr.campus_id = tm.campus_id) AS has_gifts
       ${pendingApplications(db)}
       ${tmJ.joins}
       LEFT JOIN positions pos ON pos.id = ta.position_id
       ${posJ.joins}
       WHERE ta.status = 'P' AND ta.team_id IN (${marks})
       ORDER BY ta.created_at, ta.id`,
    )
    .bind(...chunk)
    .all<ApplicationRow>(),
  (a, b) => compareText(a.created_at, b.created_at) || a.id - b.id);
}

/**
 * The ids of those applications that a team leader cannot decide, because the applicant is not
 * among the people a leader can add. Staff with full serving rights decide them. Needs the
 * unscoped database.
 */
export async function applicationsForStaff(rawDb: AppDb, applications: readonly { id: number }[]): Promise<Set<number>> {
  const rows = await queryInChunks(applications.map((a) => a.id), (marks, chunk) => rawDb
    .prepare(
      `SELECT ta.id AS id FROM team_applications ta
       JOIN people p ON p.id = ta.person_id
       JOIN teams tm ON tm.id = ta.team_id
       WHERE NOT (p.deleted_at IS NULL AND p.active = 1 AND ${adultSql('p', '?')}
           AND EXISTS (SELECT 1 FROM campus_memberships cm
             WHERE cm.person_id = p.id AND cm.campus_id = tm.campus_id AND cm.active = 1))
         AND ta.id IN (${marks})`,
    )
    .bind(adultBirthday(), ...chunk)
    .all<{ id: number }>());
  return new Set(rows.map((row) => Number(row.id)));
}

/** Number of pending applications for the given teams: as many as listPendingApplicationsForTeams() returns. */
export async function countPendingApplicationsForTeams(db: AppDb, teamIds: number[]): Promise<number> {
  const counts = await queryInChunks(teamIds, (marks, chunk) =>
    unscopedDatabase(db)
      .prepare(`SELECT COUNT(*) AS n ${pendingApplications(db)} WHERE ta.status = 'P' AND ta.team_id IN (${marks})`)
      .bind(...chunk)
      .all<{ n: number }>(),
  );
  return counts.reduce((sum, row) => sum + Number(row.n), 0);
}

export interface PersonApplicationRow {
  id: number;
  team_id: number;
  team_name: string;
  position_name: string | null;
  status: 'P' | 'A' | 'R';
  created_at: string;
}

/** Every application a person has made (any status), newest first, with localized
 *  team/position names — the person-centric list on the admin person page. */
export async function listApplicationsForPerson(
  db: AppDb,
  personId: number,
  locale: Locale,
): Promise<PersonApplicationRow[]> {
  const posJ = i18nJoin('position_i18n', 'pos', 'position_id', ['name'], locale);
  const tmJ = i18nJoin('team_i18n', 'tm', 'team_id', ['name'], locale);
  const { results } = await db
    .prepare(
      `SELECT ta.id AS id, ta.team_id AS team_id, COALESCE(tm_l.name, tm_d.name) AS team_name,
              COALESCE(pos_l.name, pos_d.name) AS position_name, ta.status AS status,
              ta.created_at AS created_at
       FROM team_applications ta
       JOIN teams tm ON tm.id = ta.team_id
       ${tmJ.joins}
       LEFT JOIN positions pos ON pos.id = ta.position_id
       ${posJ.joins}
       WHERE ta.person_id = ?
       ORDER BY ta.created_at DESC, ta.id DESC`,
    )
    .bind(personId)
    .all<PersonApplicationRow>();
  return results;
}

/** All non-deleted team ids (for admin-scope application review). */
export async function listAllTeamIds(db: AppDb): Promise<number[]> {
  const { results } = await db.prepare(`SELECT id FROM teams WHERE deleted_at IS NULL`).all<{ id: number }>();
  return results.map((r) => r.id);
}

/** True when the person already has a PENDING application for this team. */
export async function hasPendingApplication(db: AppDb, personId: number, teamId: number): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS x FROM team_applications WHERE person_id = ? AND team_id = ? AND status = 'P'`)
    .bind(personId, teamId)
    .first<{ x: number }>();
  return row !== null;
}

/**
 * Create a pending application. The partial UNIQUE index (person_id, team_id
 * WHERE status='P') makes a concurrent duplicate a 0-change no-op instead of a
 * 500 — callers pre-check hasPendingApplication for the friendly message.
 */
export async function createApplication(
  db: AppDb,
  personId: number,
  teamId: number,
  positionId: number | null,
  message: string | null,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO team_applications (person_id, team_id, position_id, message) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(person_id, team_id) WHERE status = 'P' DO NOTHING`,
    )
    .bind(personId, teamId, positionId, message)
    .run();
}

/**
 * Approve/reject a pending application. Pass `expectedTeamId` (the team the
 * caller is authorized for) so a leader can't decide another team's application
 * by posting its id. The status flip (guarded by `status = 'P'` so a
 * double-submit can't double-process) and the approve-path membership insert
 * run in one batch; an approval checks the applicant again there (`anyAge` as in
 * canJoin). Returns the application's person/team, or null when it was not pending,
 * not on the expected team, or the applicant cannot join.
 */
export async function decideApplication(
  db: AppDb,
  applicationId: number,
  approve: boolean,
  decider: { id: number; email: string },
  expectedTeamId?: number,
  anyAge = false,
): Promise<{ person_id: number; team_id: number } | null> {
  const all = unscopedDatabase(db);
  const row = await all
    .prepare(
      `SELECT ta.person_id AS person_id, ta.team_id AS team_id ${pendingApplications(db)}
       WHERE ta.id = ?1 AND ta.status = 'P'${expectedTeamId != null ? ' AND ta.team_id = ?2' : ''}`,
    )
    .bind(...(expectedTeamId != null ? [applicationId, expectedTeamId] : [applicationId]))
    .first<{ person_id: number; team_id: number }>();
  if (!row) return null;

  // The team too, so that an application is not approved for a team that is archived at the same moment.
  const statements = approve ? [...lockPerson(db, row.person_id), lockTeam(db, row.team_id)] : [];
  const decision = statements.length;
  statements.push(all
    .prepare(
      `UPDATE team_applications SET status = ?1, decided_by = ?2, decided_at = datetime('now')
       WHERE id = ?3 AND status = 'P'${approve ? ` AND ${canJoin('team_applications.person_id', 'team_applications.team_id', anyAge)}` : ''}`,
    )
    .bind(approve ? 'A' : 'R', decider.email, applicationId));
  if (approve) {
    statements.push(...addMemberStatements(db, {
      teamId: row.team_id, personId: row.person_id, actorId: decider.id, applicationId, anyAge,
    }));
  }
  const results = await db.batch(statements);
  return results[decision].meta.changes > 0 ? row : null;
}

/**
 * Before an application is decided: 'staff' when this has to wait for somebody with full serving
 * rights (`anyAge`), or when the applicant cannot be added to the team; the name when staff are
 * about to approve somebody under 18; otherwise 'ok'. Staff can decline every application.
 */
export async function checkApplication(
  db: AppDb,
  rawDb: AppDb,
  input: { applicationId: number; teamId: number; approve: boolean; anyAge: boolean },
): Promise<'ok' | 'staff' | 'inactive' | { young: string }> {
  if (input.anyAge && !input.approve) return 'ok';
  const personId = await rawDb
    .prepare(`SELECT ta.person_id AS person_id ${pendingApplications(db)} WHERE ta.id = ?1 AND ta.team_id = ?2 AND ta.status = 'P'`)
    .bind(input.applicationId, input.teamId)
    .first<number>('person_id');
  if (personId === null) return 'ok'; // decided meanwhile; decideApplication does nothing
  const person = await getTeamCandidate(rawDb, { teamId: input.teamId }, Number(personId));
  if (!input.anyAge) return person?.young === 0 ? 'ok' : 'staff';
  if (!person) return 'inactive';
  return person.young ? { young: person.display_name } : 'ok';
}

/**
 * Checks an application and decides it. The write checks the applicant once more; when they changed
 * in between, the answer is the one of a new check. 'decided' also means that there is a result to
 * send; 'ok' that somebody else has decided already.
 */
export async function reviewApplication(
  db: AppDb,
  rawDb: AppDb,
  input: { applicationId: number; teamId: number; approve: boolean; anyAge: boolean; confirmed: boolean; decider: { id: number; email: string } },
): Promise<'decided' | 'ok' | 'staff' | 'inactive' | { young: string }> {
  for (let attempt = 0; ; attempt++) {
    const check = await checkApplication(db, rawDb, input);
    if (typeof check === 'object' ? !input.confirmed : check !== 'ok') return check;
    const anyAge = input.anyAge && input.confirmed;
    if (await decideApplication(db, input.applicationId, input.approve, input.decider, input.teamId, anyAge)) return 'decided';
    if (attempt > 0) return 'ok';
  }
}

/** The team of a pending application in the campus of `db`, or null. */
export async function applicationTeam(db: AppDb, applicationId: number): Promise<number | null> {
  const teamId = await unscopedDatabase(db)
    .prepare(`SELECT ta.team_id AS team_id ${pendingApplications(db)} WHERE ta.id = ? AND ta.status = 'P'`)
    .bind(applicationId)
    .first<number>('team_id');
  return teamId === null ? null : Number(teamId);
}

/**
 * Whether a team leader needs this person's contact details: the person is in a team that
 * the leader leads now, has a pending application there, or an assignment from today on
 * that they have not declined. The caller handles inactive people and staff.
 */
export async function leaderMayContact(db: AppDb, leaderId: number, personId: number): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS x FROM team_members lead
       JOIN teams tm ON tm.id = lead.team_id AND tm.deleted_at IS NULL
       WHERE lead.person_id = ?1 AND lead.is_leader = 1
         AND (EXISTS (SELECT 1 FROM team_members own WHERE own.team_id = tm.id AND own.person_id = ?2)
           OR EXISTS (SELECT 1 FROM team_applications ta
             WHERE ta.team_id = tm.id AND ta.person_id = ?2 AND ta.status = 'P')
           OR EXISTS (SELECT 1 FROM roster_assignments ra
             JOIN positions pos ON pos.id = ra.position_id AND pos.team_id = tm.id
             JOIN plans ON plans.id = ra.plan_id AND plans.deleted_at IS NULL AND plans.plan_date >= ?3
             WHERE ra.person_id = ?2 AND ra.deleted_at IS NULL AND ra.status != 'D'))
       LIMIT 1`,
    )
    .bind(leaderId, personId, todayInTz(CHURCH_TZ))
    .first<{ x: number }>();
  return row !== null;
}

// ── Potential volunteers (leader recruiting aid) ──

export interface PotentialVolunteer {
  person_id: number;
  display_name: string;
  via_interest: number;
  via_gift: number;
}

/**
 * People a leader could recruit for a ministry `category`: those who expressed
 * interest in it (person_interests) UNION those whose most recent gifts-quiz
 * result recommended it (so a retake that drops the category removes them),
 * badged by source, excluding current members of `excludeTeamId` and inactive
 * or soft-deleted people.
 */
export async function listPotentialVolunteers(
  db: AppDb,
  category: string,
  excludeTeamId: number,
  backend: SnapshotBackend = 'd1',
): Promise<PotentialVolunteer[]> {
  // Recommendations are JSON arrays stored in TEXT on both backends, but the
  // table-valued JSON function is provider-specific. Keep exact element matching.
  const recommendations = backend === 'supabase'
    ? 'jsonb_array_elements_text(CAST(gift_results.recommended_json AS jsonb)) AS recommendation(value)'
    : 'json_each(gift_results.recommended_json) AS recommendation';
  const { results } = await db
    .prepare(
      `WITH candidates AS (
         SELECT person_id, 1 AS via_interest, 0 AS via_gift FROM person_interests WHERE category = ?1
         UNION ALL
         SELECT gift_results.person_id, 0 AS via_interest, 1 AS via_gift
         FROM gift_results, ${recommendations}
         WHERE recommendation.value = ?1
           AND gift_results.id = (SELECT id FROM gift_results g2 WHERE g2.person_id = gift_results.person_id
                                  ORDER BY g2.created_at DESC, g2.id DESC LIMIT 1)
       )
       SELECT people.id AS person_id, people.display_name AS display_name,
              MAX(candidates.via_interest) AS via_interest, MAX(candidates.via_gift) AS via_gift
       FROM candidates
       JOIN people ON people.id = candidates.person_id AND people.active = 1 AND people.deleted_at IS NULL
       WHERE people.id NOT IN (SELECT person_id FROM team_members WHERE team_id = ?2)
       GROUP BY people.id, people.display_name
       ORDER BY people.display_name`,
    )
    .bind(category, excludeTeamId)
    .all<PotentialVolunteer>();
  return results;
}

// ── Matrix (next N plans × positions grid) ──

export interface MatrixNeedRow {
  plan_id: number;
  position_id: number;
  needed: number;
  open_signup: number;
}

export interface MatrixRow {
  position_id: number;
  position_name: string;
  team_id: number;
  team_name: string;
}

export interface MatrixAssignmentRow {
  id: number;
  plan_id: number;
  position_id: number;
  person_id: number;
  person_name: string;
  status: 'U' | 'C' | 'D';
  /** 1 when the person does not belong to the campus of the plan now. Only for those who manage the team. */
  left_campus: number;
}

export interface MatrixData {
  plans: PlanListRow[];
  rows: MatrixRow[];
  needs: MatrixNeedRow[];
  assignments: MatrixAssignmentRow[];
}

/**
 * Grid data for one service type: the next `limit` plans from `fromDate`, the
 * distinct positions those plans need (rows, grouped by team in team/position
 * sort order, localized), every need cell, and every live assignment.
 */
export async function getMatrix(
  db: AppDb,
  serviceTypeId: number,
  fromDate: string,
  limit: number,
  locale: Locale,
): Promise<MatrixData> {
  const plans = await listPlans(db, serviceTypeId, locale, { from: fromDate, limit });
  if (plans.length === 0) return { plans, rows: [], needs: [], assignments: [] };
  const ids = plans.map((p) => p.id);
  const placeholders = ids.map(() => '?').join(',');
  const posJ = i18nJoin('position_i18n', 'pos', 'position_id', ['name'], locale);
  const tmJ = i18nJoin('team_i18n', 'tm', 'team_id', ['name'], locale);

  const all = unscopedDatabase(db); // the plans were found above; the rest follows from their ids
  const [{ results: needs }, { results: rows }, { results: assignments }] = await Promise.all([
    all
      .prepare(`SELECT plan_id, position_id, needed, open_signup FROM plan_positions WHERE plan_id IN (${placeholders})`)
      .bind(...ids)
      .all<MatrixNeedRow>(),
    all
      .prepare(
        `SELECT position_id, position_name, team_id, team_name
         FROM (
           SELECT DISTINCT pos.id AS position_id, COALESCE(pos_l.name, pos_d.name) AS position_name,
                  tm.id AS team_id, COALESCE(tm_l.name, tm_d.name) AS team_name,
                  tm.sort AS team_sort, pos.sort AS position_sort
           FROM plan_positions pp
           JOIN positions pos ON pos.id = pp.position_id AND pos.deleted_at IS NULL
           ${posJ.joins}
           JOIN teams tm ON tm.id = pos.team_id AND tm.deleted_at IS NULL${inCampus(db, 'tm.campus_id')}
           ${tmJ.joins}
           WHERE pp.plan_id IN (${placeholders})
         ) matrix_rows
         ORDER BY team_sort, team_id, position_sort, position_id`,
      )
      .bind(...ids)
      .all<MatrixRow>(),
    all
      .prepare(
        `SELECT ra.id AS id, ra.plan_id AS plan_id, ra.position_id AS position_id,
                ra.person_id AS person_id, people.display_name AS person_name, ra.status AS status,
                ${leftCampus('ra.person_id', 'fit.campus_id')} AS left_campus
         FROM roster_assignments ra
         JOIN plans ON plans.id = ra.plan_id
         JOIN service_types fit ON fit.id = plans.service_type_id
         JOIN people ON people.id = ra.person_id
         WHERE ra.plan_id IN (${placeholders}) AND ra.deleted_at IS NULL
         ORDER BY ra.id`,
      )
      .bind(...ids)
      .all<MatrixAssignmentRow>(),
  ]);
  return { plans, rows, needs, assignments };
}

// ── Plans-index fill summary ──

export interface PlanFill {
  plan_id: number;
  /** Sum of `needed` across the plan's positions. */
  needed: number;
  /** Non-declined live assignees, capped per position at its `needed`. */
  filled: number;
}

/** Per-plan filled/needed totals for the plans list. */
export async function listPlanFills(db: AppDb, planIds: number[]): Promise<PlanFill[]> {
  return queryInChunks(planIds, (marks, chunk) => unscopedDatabase(db)
    .prepare(
      `SELECT pp.plan_id AS plan_id, SUM(pp.needed) AS needed,
              SUM(MIN(pp.needed,
                (SELECT COUNT(*) FROM roster_assignments ra
                 WHERE ra.plan_id = pp.plan_id AND ra.position_id = pp.position_id
                   AND ra.status != 'D' AND ra.deleted_at IS NULL))) AS filled
       FROM plan_positions pp
       JOIN plans ON plans.id = pp.plan_id${inCampus(db, 'plans.campus_id')}
       WHERE pp.plan_id IN (${marks})
       GROUP BY pp.plan_id`,
    )
    .bind(...chunk)
    .all<PlanFill>());
}
