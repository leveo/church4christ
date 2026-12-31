// Staff-side Learning setup: programs, participant links, and the setup checklist.
// Every function takes the request's campus-scoped database.
import type { AppDb } from './appDb';
import {
  LearningPersistenceError,
  createLearningProgram,
  learningEligiblePersonSql,
  type LearningProgramRecord,
} from './learningDb';
import { LEARNING_LIMITS, learningValidation, type LearningProviderKind } from './learningModel';
import { queryInChunks } from './sqlIn';

const MAX_PROGRAMS = 200;
const MAX_LINKS = 2_000;
const PEOPLE_SEARCH_LIMIT = 20;

function positive(value: unknown): number {
  return learningValidation.integer(value, 1, LEARNING_LIMITS.databaseInteger);
}

export interface LearningStaffProgram {
  readonly programId: number;
  readonly displayName: string;
  readonly status: 'active' | 'archived';
  readonly courseCount: number;
}

export async function listLearningStaffPrograms(db: AppDb): Promise<readonly LearningStaffProgram[]> {
  const { results } = await db.prepare(`SELECT p.id AS program_id,p.display_name,p.status,
      (SELECT COUNT(*) FROM learning_courses c WHERE c.program_id=p.id AND c.deleted_at IS NULL) AS course_count
    FROM learning_programs p WHERE p.deleted_at IS NULL
    ORDER BY p.status,p.display_name,p.id LIMIT ${MAX_PROGRAMS}`).all<Record<string, unknown>>();
  return results.map((row) => Object.freeze({
    programId: positive(row.program_id),
    displayName: String(row.display_name),
    status: row.status === 'archived' ? 'archived' as const : 'active' as const,
    courseCount: Number(row.course_count),
  }));
}

/** The name staff typed, or null when it is empty, too long, or contains control characters. */
export function learningProgramName(value: string | null): string | null {
  const name = (value ?? '').normalize('NFC').trim();
  if (name === '' || /[\u0000-\u001f\u007f]/u.test(name)) return null;
  return learningValidation.utf8Bytes(name) <= 200 ? name : null;
}

/** Only the length is wrong, so staff can be told exactly that. */
export function learningProgramNameTooLong(value: string): boolean {
  const name = value.normalize('NFC').trim();
  return !/[\u0000-\u001f\u007f]/u.test(name) && learningValidation.utf8Bytes(name) > 200;
}

/**
 * The stored slug is unique across the whole installation and appears nowhere in the
 * interface, so it is generated: two campuses can both have a "Sunday School".
 */
export function createLearningStaffProgram(
  db: AppDb,
  input: { readonly displayName: string; readonly actorPersonId: number },
): Promise<LearningProgramRecord> {
  return createLearningProgram(db, {
    slug: `program-${crypto.randomUUID()}`, displayName: input.displayName, actorPersonId: input.actorPersonId,
  });
}

async function changedOne(statement: ReturnType<AppDb['prepare']>): Promise<boolean> {
  return (await statement.all()).results.length === 1;
}

export function renameLearningProgram(
  db: AppDb,
  input: { readonly programId: number; readonly displayName: string; readonly actorPersonId: number },
): Promise<boolean> {
  return changedOne(db.prepare(`UPDATE learning_programs
    SET display_name=?1,updated_by_person_id=?2,updated_at=datetime('now')
    WHERE id=?3 AND deleted_at IS NULL RETURNING id`)
    .bind(input.displayName, positive(input.actorPersonId), positive(input.programId)));
}

/** Archiving is reversible: members stop seeing the program's courses and synchronization skips them. */
export function setLearningProgramStatus(
  db: AppDb,
  input: { readonly programId: number; readonly status: 'active' | 'archived'; readonly actorPersonId: number },
): Promise<boolean> {
  return changedOne(db.prepare(`UPDATE learning_programs
    SET status=?1,updated_by_person_id=?2,updated_at=datetime('now')
    WHERE id=?3 AND deleted_at IS NULL AND status<>?1 RETURNING id`)
    .bind(input.status, positive(input.actorPersonId), positive(input.programId)));
}

export interface LearningStaffCourse {
  readonly courseId: number;
  readonly displayName: string;
  readonly connectionId: number;
  readonly provider: LearningProviderKind;
  readonly externalCourseId: string;
}

/**
 * A mapped course this staff member may work on; null also covers another campus's course.
 * A connection that waits to be authorized again is included, so links can still be removed;
 * its participants cannot be read, and so nobody can be linked, until it is active.
 */
export async function getLearningStaffCourse(db: AppDb, courseId: number): Promise<LearningStaffCourse | null> {
  const row = await db.prepare(`SELECT course.id AS course_id,course.display_name,course.connection_id,
      course.provider,course.external_course_id
    FROM learning_courses course
    JOIN learning_provider_connections connection ON connection.id=course.connection_id
      AND connection.provider=course.provider
    WHERE course.id=?1 AND course.deleted_at IS NULL
      AND connection.status IN ('active','error') AND connection.deleted_at IS NULL`)
    .bind(positive(courseId)).first<Record<string, unknown>>();
  if (row === null) return null;
  return Object.freeze({
    courseId: positive(row.course_id), displayName: String(row.display_name),
    connectionId: positive(row.connection_id),
    provider: learningValidation.oneOf(row.provider, ['google_classroom', 'canvas'] as const),
    externalCourseId: learningValidation.externalId(row.external_course_id),
  });
}

export interface LearningStaffLink {
  readonly identityLinkId: number;
  readonly externalUserId: string;
  readonly personId: number;
  /** Changes with every unlink of this person, so a page opened before one can be told apart. */
  readonly version: number;
  /** Null when the person is not visible in this campus any more. */
  readonly personName: string | null;
  /** False when the person was deleted, merged, deactivated, or left the campus, or the link is not active. */
  readonly usable: boolean;
  /** True while the last synchronization found this participant in the course being viewed. */
  readonly synced: boolean;
}

/**
 * The id of the newest unlink that was recorded for this person on this connection, or 0. Both
 * databases can give a new link the id of a deleted one, but audit entries are never deleted, so
 * their ids are never used again. Every unlink writes one: after it, no earlier version returns.
 */
function linkVersionSql(entriesOfConnection: string, personId: string): string {
  return `COALESCE((SELECT MAX(unlinked.id) FROM identity_audit_events unlinked
    WHERE unlinked.subject_person_id=${personId} AND unlinked.event_type='learning_identity_unlinked'
      AND unlinked.metadata_json LIKE ${entriesOfConnection}),0)`;
}

export async function listLearningStaffLinks(
  db: AppDb,
  course: LearningStaffCourse,
): Promise<readonly LearningStaffLink[]> {
  const { results } = await db.prepare(`SELECT link.id,link.external_user_id,link.person_id,
      ${linkVersionSql(`'{"connectionId":' || link.connection_id || ',%'`, 'link.person_id')} AS version,
      person.display_name AS person_name,
      CASE WHEN link.status='active' AND person.id IS NOT NULL
        AND ${learningEligiblePersonSql('person', 'connection.campus_id')} THEN 1 ELSE 0 END AS usable,
      CASE WHEN EXISTS (SELECT 1 FROM learning_enrollments enrollment
        WHERE enrollment.identity_link_id=link.id AND enrollment.course_id=?2
          AND enrollment.state<>'inactive') THEN 1 ELSE 0 END AS synced
    FROM learning_identity_links link
    JOIN learning_provider_connections connection ON connection.id=link.connection_id
    LEFT JOIN people person ON person.id=link.person_id
    WHERE link.connection_id=?1 ORDER BY link.id LIMIT ${MAX_LINKS}`)
    .bind(course.connectionId, course.courseId).all<Record<string, unknown>>();
  return results.map((row) => Object.freeze({
    identityLinkId: positive(row.id), externalUserId: String(row.external_user_id),
    personId: positive(row.person_id), version: Number(row.version),
    personName: typeof row.person_name === 'string' ? row.person_name : null,
    usable: Number(row.usable) === 1, synced: Number(row.synced) === 1,
  }));
}

export interface LearningPersonChoice {
  readonly personId: number;
  readonly displayName: string;
  readonly email: string | null;
}

function personChoice(row: Record<string, unknown>): LearningPersonChoice {
  return Object.freeze({
    personId: positive(row.id), displayName: String(row.display_name),
    email: typeof row.email === 'string' && row.email !== '' ? row.email : null,
  });
}

// A person holds at most one account per connection, so those already linked are not offered.
const LINKABLE_PERSON = `EXISTS (SELECT 1 FROM learning_provider_connections connection
    WHERE connection.id=?1 AND ${learningEligiblePersonSql('person', 'connection.campus_id')})
  AND NOT EXISTS (SELECT 1 FROM learning_identity_links taken
    WHERE taken.connection_id=?1 AND taken.person_id=person.id)`;

export async function searchLearningPeople(
  db: AppDb,
  input: { readonly connectionId: number; readonly query: string },
): Promise<readonly LearningPersonChoice[]> {
  const query = input.query.trim().slice(0, 100);
  if (query === '') return [];
  const like = `%${query.replace(/[%_\\]/gu, '\\$&')}%`;
  const { results } = await db.prepare(`SELECT person.id,person.display_name,person.email FROM people person
    WHERE ${LINKABLE_PERSON}
      AND (LOWER(person.display_name) LIKE LOWER(?2) ESCAPE '\\' OR LOWER(person.email) LIKE LOWER(?2) ESCAPE '\\')
    ORDER BY person.display_name,person.id LIMIT ${PEOPLE_SEARCH_LIMIT}`)
    .bind(positive(input.connectionId), like).all<Record<string, unknown>>();
  return results.map(personChoice);
}

/**
 * People whose own verified email equals a provider email. This is a hint for staff, never a
 * link. An address copied from an old record ('legacy_unique') was not proved by its owner, so
 * it is not enough, and neither is a matching name. An address that another person's record or a
 * household also uses says nothing about who holds the account, so nobody is suggested for it.
 *
 * That other person or household can belong to another campus, which `db` hides. Only for this,
 * `unscopedDb` is asked whether such a use exists anywhere. The answer is never passed on: staff
 * see the same page as when no address matches.
 */
export async function suggestLearningPeople(
  db: AppDb,
  unscopedDb: AppDb,
  input: { readonly connectionId: number; readonly emails: readonly string[] },
): Promise<ReadonlyMap<string, LearningPersonChoice>> {
  const connectionId = positive(input.connectionId);
  const rows = await queryInChunks([...new Set(input.emails)], (placeholders, chunk) => (
    db.prepare(`SELECT contact.normalized_value,person.id,person.display_name,person.email
      FROM contact_points contact
      JOIN verified_contact_owners owner ON owner.contact_point_id=contact.id
      JOIN people person ON person.id=owner.person_id
      WHERE ${LINKABLE_PERSON} AND contact.kind='email' AND owner.verification_method<>'legacy_unique'
        AND contact.normalized_value IN (${placeholders})`)
      .bind(connectionId, ...chunk).all<Record<string, unknown>>()
  ));
  const shared = new Set((await queryInChunks(rows.map((row) => String(row.normalized_value)), (placeholders, chunk) => (
    unscopedDb.prepare(`SELECT contact.normalized_value
      FROM contact_points contact
      JOIN verified_contact_owners owner ON owner.contact_point_id=contact.id
      WHERE contact.kind='email' AND contact.normalized_value IN (${placeholders})
        AND (EXISTS (SELECT 1 FROM person_contact_links shared
            WHERE shared.contact_point_id=contact.id AND shared.ended_at IS NULL AND shared.person_id<>owner.person_id)
          OR EXISTS (SELECT 1 FROM household_contact_links household
            WHERE household.contact_point_id=contact.id AND household.ended_at IS NULL)
          OR EXISTS (SELECT 1 FROM people other
            WHERE other.email=contact.normalized_value AND other.id<>owner.person_id AND other.deleted_at IS NULL)
          OR EXISTS (SELECT 1 FROM newcomer_submissions card
            WHERE card.email=contact.normalized_value AND card.deleted_at IS NULL
              AND (card.linked_person_id IS NULL OR card.linked_person_id<>owner.person_id)))`)
      .bind(...chunk).all<Record<string, unknown>>()
  ))).map((row) => String(row.normalized_value)));
  return new Map(rows.filter((row) => !shared.has(String(row.normalized_value)))
    .map((row) => [String(row.normalized_value), personChoice(row)]));
}

export interface UnlinkedLearningIdentity {
  readonly externalUserId: string;
  readonly personId: number;
}

/**
 * Undo one link completely, so a mistake leaves nothing behind: the person loses the courses at
 * once, records stored under the link are deleted, and both the account and the person can be
 * linked again. The audit entry stays.
 *
 * A link id can be used again after an unlink, so every statement also names the account, the
 * person, and the link version that staff saw. Null means that this exact link is not there (any more).
 */
export async function unlinkLearningIdentity(
  db: AppDb,
  input: {
    readonly connectionId: number; readonly identityLinkId: number;
    readonly externalUserId: string; readonly personId: number; readonly version: number;
    readonly actorPersonId: number;
  },
): Promise<UnlinkedLearningIdentity | null> {
  const connectionId = positive(input.connectionId);
  const identityLinkId = positive(input.identityLinkId);
  const externalUserId = learningValidation.externalId(input.externalUserId);
  const personId = positive(input.personId);
  const version = learningValidation.integer(input.version, 0, LEARNING_LIMITS.databaseInteger);
  const actor = positive(input.actorPersonId);
  const seen = [identityLinkId, connectionId, externalUserId, personId, version, `{"connectionId":${connectionId},%`] as const;
  const sameVersion = `${linkVersionSql('?6', '?4')}=?5`;
  const link = await db.prepare(`SELECT connection.provider
    FROM learning_identity_links link JOIN learning_provider_connections connection ON connection.id=link.connection_id
    WHERE link.id=?1 AND link.connection_id=?2 AND link.external_user_id=?3 AND link.person_id=?4
      AND connection.deleted_at IS NULL AND ${sameVersion}`)
    .bind(...seen).first<Record<string, unknown>>();
  if (link === null) return null;
  // The connection id comes first: linkVersionSql finds the entries of a connection by it.
  const metadata = JSON.stringify({
    connectionId, identityLinkId, provider: link.provider, externalUserId,
  });
  try {
    const results = await db.batch<Record<string, unknown>>([
      // Serializes with a synchronization that is being written on PostgreSQL.
      db.prepare('UPDATE learning_provider_connections SET revision=revision WHERE id=?1').bind(connectionId),
      // Only 'disabled' is what allows the append-only events of this link to be deleted.
      db.prepare(`UPDATE learning_identity_links SET status='disabled',updated_at=datetime('now')
        WHERE id=?1 AND connection_id=?2 AND external_user_id=?3 AND person_id=?4 AND ${sameVersion}`)
        .bind(...seen),
      db.prepare(`DELETE FROM learning_activity_events WHERE identity_link_id=?1 AND connection_id=?2
        AND EXISTS (SELECT 1 FROM learning_identity_links link
          WHERE link.id=?1 AND link.connection_id=?2 AND link.external_user_id=?3 AND link.person_id=?4)
        AND ${sameVersion}`).bind(...seen),
      db.prepare(`DELETE FROM learning_identity_links
        WHERE id=?1 AND connection_id=?2 AND external_user_id=?3 AND person_id=?4 AND ${sameVersion} RETURNING id`)
        .bind(...seen),
      // Last, because this entry is what changes the version. If the version is still the one staff
      // saw and the link is gone, the statement above removed it.
      db.prepare(`INSERT INTO identity_audit_events
        (campus_id,event_type,actor_person_id,subject_person_id,metadata_json)
        SELECT connection.campus_id,'learning_identity_unlinked',?7,?4,?8
        FROM learning_provider_connections connection
        WHERE connection.id=?2 AND ${sameVersion} AND NOT EXISTS (SELECT 1 FROM learning_identity_links link
          WHERE link.id=?1 AND link.connection_id=?2 AND link.external_user_id=?3 AND link.person_id=?4)`)
        .bind(...seen, actor, metadata),
    ]);
    if (results[3]?.results.length !== 1) return null;
  } catch { throw new LearningPersistenceError(); }
  return Object.freeze({ externalUserId, personId });
}

export interface LearningSetupState {
  /** Connections that exist and are not disconnected. */
  readonly connections: number;
  readonly activeConnections: number;
  readonly firstActiveConnection: { readonly connectionId: number; readonly provider: LearningProviderKind } | null;
  readonly activePrograms: number;
  readonly mappedCourses: number;
  readonly firstCourseId: number | null;
  readonly linkedPeople: number;
  /** Linked people who may have access but have no stored course yet: a synchronization brings them in. */
  readonly waitingForSync: number;
  readonly peopleWithCourses: number;
  /** The newest failure among courses whose own latest finished synchronization failed. */
  readonly lastSyncError: { readonly code: string; readonly courseName: string } | null;
}

export async function getLearningSetupState(db: AppDb): Promise<LearningSetupState> {
  const liveCourse = `course.deleted_at IS NULL AND course.lifecycle_state='active'
    AND program.status='active' AND program.deleted_at IS NULL
    AND connection.status='active' AND connection.deleted_at IS NULL`;
  const courseJoin = `learning_courses course
    JOIN learning_programs program ON program.id=course.program_id
    JOIN learning_provider_connections connection ON connection.id=course.connection_id`;
  const activeLink = `learning_identity_links link
    JOIN learning_provider_connections connection ON connection.id=link.connection_id
    WHERE link.status='active' AND connection.status='active' AND connection.deleted_at IS NULL`;
  const [counts, connection, run] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT
      (SELECT COUNT(*) FROM learning_provider_connections c WHERE c.deleted_at IS NULL) AS connections,
      (SELECT COUNT(*) FROM learning_provider_connections c
        WHERE c.deleted_at IS NULL AND c.status='active') AS active_connections,
      (SELECT COUNT(*) FROM learning_programs p WHERE p.deleted_at IS NULL AND p.status='active') AS programs,
      (SELECT COUNT(*) FROM ${courseJoin} WHERE ${liveCourse}) AS courses,
      (SELECT MIN(course.id) FROM ${courseJoin} WHERE ${liveCourse}) AS first_course,
      (SELECT COUNT(*) FROM ${activeLink}) AS links,
      (SELECT COUNT(*) FROM ${activeLink} AND NOT EXISTS (
        SELECT 1 FROM learning_enrollments e WHERE e.identity_link_id=link.id)
        AND EXISTS (SELECT 1 FROM people person WHERE person.id=link.person_id
          AND ${learningEligiblePersonSql('person', 'connection.campus_id')})) AS waiting,
      (SELECT COUNT(DISTINCT e.identity_link_id) FROM learning_enrollments e
        JOIN learning_identity_links i ON i.id=e.identity_link_id AND i.status='active'
        JOIN learning_courses course ON course.id=e.course_id
        JOIN learning_programs program ON program.id=course.program_id
        JOIN learning_provider_connections connection ON connection.id=course.connection_id
        WHERE e.state='active' AND ${liveCourse}) AS with_courses`),
    db.prepare(`SELECT c.id,c.provider FROM learning_provider_connections c
      WHERE c.deleted_at IS NULL AND c.status='active' ORDER BY c.id LIMIT 1`),
    // Judged course by course: a class that keeps failing must not be hidden by another that succeeds.
    db.prepare(`SELECT r.error_code,course.display_name FROM learning_courses course
      JOIN learning_programs program ON program.id=course.program_id
        AND program.status='active' AND program.deleted_at IS NULL
      JOIN learning_provider_connections c ON c.id=course.connection_id AND c.deleted_at IS NULL
      JOIN learning_sync_runs r ON r.id=(SELECT MAX(latest.id) FROM learning_sync_runs latest
        WHERE latest.course_id=course.id AND latest.status IN ('succeeded','failed'))
      WHERE course.deleted_at IS NULL AND course.lifecycle_state='active' AND r.status='failed'
      ORDER BY r.id DESC LIMIT 1`),
  ]);
  const row = counts.results[0];
  const first = connection.results[0];
  const last = run.results[0];
  return Object.freeze({
    connections: Number(row.connections), activeConnections: Number(row.active_connections),
    firstActiveConnection: first === undefined ? null : Object.freeze({
      connectionId: positive(first.id),
      provider: learningValidation.oneOf(first.provider, ['google_classroom', 'canvas'] as const),
    }),
    activePrograms: Number(row.programs), mappedCourses: Number(row.courses),
    firstCourseId: row.first_course === null ? null : positive(Number(row.first_course)),
    linkedPeople: Number(row.links), waitingForSync: Number(row.waiting),
    peopleWithCourses: Number(row.with_courses),
    lastSyncError: last === undefined ? null : Object.freeze({
      code: String(last.error_code ?? 'internal_error'), courseName: String(last.display_name),
    }),
  });
}
