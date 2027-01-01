import { NOTHING_LEFT_OUT, type LearningLeftOutSummary } from './learningLeftOut';
import type { AppDb, AppDbResult, AppStatement } from './appDb';
import {
  LEARNING_ERROR_CODES,
  LEARNING_LIMITS,
  learningValidation,
  normalizeLearningActivity,
  normalizeLearningConnectionUrlPolicy,
  normalizeLearningCourse,
  normalizeLearningProviderEnrollment,
  normalizeLearningProviderSubmission,
  normalizeLearningResource,
  type LearningActivity,
  type LearningConnectionUrlPolicy,
  type LearningErrorCode,
  type LearningProviderEnrollment,
  type LearningProviderKind,
  type LearningProviderSubmission,
  type LearningResource,
  type LearningSyncTrigger,
} from './learningModel';
import { canonicalLearningConnectionUrlPolicyProof } from './learningProvider';

export class LearningPersistenceError extends Error {
  readonly code = 'learning_persistence_failed' as const;
  constructor() { super('learning_persistence_failed'); this.name = 'LearningPersistenceError'; }
}

export class LearningIdentityConflictError extends Error {
  readonly code = 'learning_identity_conflict' as const;
  constructor() { super('learning_identity_conflict'); this.name = 'LearningIdentityConflictError'; }
}

/** The course was unmapped or its program archived while it was being read. */
export class LearningCourseInactiveError extends Error {
  readonly code = 'learning_course_inactive' as const;
  constructor() { super('learning_course_inactive'); this.name = 'LearningCourseInactiveError'; }
}

export class LearningSyncConflictError extends Error {
  readonly code = 'learning_sync_conflict' as const;
  constructor() { super('learning_sync_conflict'); this.name = 'LearningSyncConflictError'; }
}

export class LearningAtomicLimitError extends Error {
  readonly code = 'learning_limit_exceeded' as const;
  constructor() { super('learning_limit_exceeded'); this.name = 'LearningAtomicLimitError'; }
}

/**
 * Ceiling for one atomic reconciliation: linked enrollments, activities, resources,
 * and submissions together. Every set travels as one JSON parameter, so this bounds
 * payload size and memory rather than the number of statements.
 */
export const LEARNING_MAX_ATOMIC_ENTITIES = 4_000;

// The Learning sync keeps its own ceiling of 50 queries per Worker invocation, far below
// what D1 allows (1,000 on the Free plan, see docs/deploy.md). D1 limits one bound value to 2 MB. Keep these counts beside the statement builders
// so the planner and executed paths cannot drift apart.
const LEARNING_D1_FREE_QUERY_LIMIT = 50;
const LEARNING_D1_PAYLOAD_BYTE_LIMIT = 1_900_000;
const LEARNING_SYNC_START_QUERY_COUNT = 3;
const LEARNING_SYNC_TERMINAL_BATCH_QUERY_COUNT = 4;
const LEARNING_SYNC_EXPIRED_STATUS_QUERY_COUNT = 1;
const LEARNING_SYNC_EXPIRED_RECOVERY_QUERY_COUNT = LEARNING_SYNC_TERMINAL_BATCH_QUERY_COUNT
  + LEARNING_SYNC_EXPIRED_STATUS_QUERY_COUNT;
/** Finalization costs the same number of statements for any class size. */
const LEARNING_FINALIZATION_QUERY_COUNT = 14;
const LEARNING_IDENTITY_RECHECK_QUERY_COUNT = 1;
export const LEARNING_MAX_RESERVED_D1_QUERIES = LEARNING_D1_FREE_QUERY_LIMIT
  - LEARNING_SYNC_START_QUERY_COUNT - LEARNING_SYNC_TERMINAL_BATCH_QUERY_COUNT;

const persistenceFailure = (): never => { throw new LearningPersistenceError(); };
const invalid = (): never => { throw new LearningPersistenceError(); };

function assertQueryCount(actual: number, expected: number): void {
  if (actual !== expected) persistenceFailure();
}

type PayloadColumn = readonly [name: string, type: 'TEXT' | 'INTEGER'];

/** One JSON array parameter read as a typed row set, in the statement's own SQL dialect. */
function payloadRows(db: AppDb, parameter: string, columns: readonly PayloadColumn[]): string {
  return db.prepare('SELECT 1').dialect === 'postgres'
    ? `(SELECT ${columns.map(([name, type], index) => `CAST(item.value->>${index} AS ${type}) AS ${name}`).join(',')}
        FROM jsonb_array_elements(CAST(CAST(${parameter} AS TEXT) AS jsonb)) AS item(value))`
    : `(SELECT ${columns.map(([name, type], index) => `CAST(json_extract(item.value,'$[${index}]') AS ${type}) AS ${name}`).join(',')}
        FROM json_each(${parameter}) item)`;
}

/** Rows travel as plain arrays in column order: repeating the names would add half again to the size. */
function payload(
  columns: readonly PayloadColumn[],
  rows: readonly Record<string, string | number | null>[],
): string {
  const json = JSON.stringify(rows.map((row) => columns.map(([name]) => row[name])));
  if (learningValidation.utf8Bytes(json) > LEARNING_D1_PAYLOAD_BYTE_LIMIT) throw new LearningAtomicLimitError();
  return json;
}

/**
 * Only a live, unmerged person with an active membership in the campus that owns the
 * connection may hold a provider account or receive its records.
 */
export function learningEligiblePersonSql(person: string, campusId: string): string {
  return `${person}.active=1 AND ${person}.deleted_at IS NULL
    AND ${person}.identity_state='active' AND ${person}.merged_into_person_id IS NULL
    AND EXISTS (SELECT 1 FROM campus_memberships membership
      WHERE membership.person_id=${person}.id AND membership.campus_id=${campusId}
        AND membership.active=1)`;
}

function integer(value: unknown, minimum: number = 1, maximum: number = LEARNING_LIMITS.databaseInteger): number {
  try { return learningValidation.integer(value, minimum, maximum); } catch { return invalid(); }
}

function timestamp(value: unknown): string {
  try { return learningValidation.timestamp(value); } catch { return invalid(); }
}

function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  try { return learningValidation.exactRecord(value, keys); } catch { return invalid(); }
}

function array(value: unknown, maximum: number): readonly unknown[] {
  try { return learningValidation.dataArray(value, maximum); } catch { return invalid(); }
}

function provider(value: unknown): LearningProviderKind {
  try { return learningValidation.oneOf(value, ['google_classroom', 'canvas'] as const); } catch { return invalid(); }
}

function trigger(value: unknown): LearningSyncTrigger {
  try { return learningValidation.oneOf(value, ['manual', 'scheduled', 'notification'] as const); } catch { return invalid(); }
}

function errorCode(value: unknown): LearningErrorCode {
  try { return learningValidation.oneOf(value, LEARNING_ERROR_CODES); } catch { return invalid(); }
}

function bounded(value: unknown, maximum: number): string {
  try { return learningValidation.boundedString(value, 1, maximum); } catch { return invalid(); }
}

function externalId(value: unknown): string {
  try { return learningValidation.externalId(value); } catch { return invalid(); }
}

function resultRows(result: AppDbResult<unknown> | undefined, maximum: number): readonly Record<string, unknown>[] {
  if (!result || !Array.isArray(result.results) || result.results.length > maximum) persistenceFailure();
  const rows = result?.results;
  if (!rows) return persistenceFailure();
  return rows.map((item) => {
    if (!item || typeof item !== 'object') return persistenceFailure();
    return item as Record<string, unknown>;
  });
}

function oneRow(result: AppDbResult<unknown> | undefined): Record<string, unknown> | null {
  const rows = resultRows(result, 1);
  return rows.length === 0 ? null : rows[0];
}

async function learningUrlPolicyFingerprint(policy: LearningConnectionUrlPolicy): Promise<Uint8Array> {
  const canonical = canonicalLearningConnectionUrlPolicyProof(policy);
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical)));
}

export interface LearningProgramRecord {
  readonly programId: number;
  readonly slug: string;
  readonly displayName: string;
  readonly status: 'active' | 'archived';
}

function programRow(value: Record<string, unknown>): LearningProgramRecord {
  const status = value.status;
  if (status !== 'active' && status !== 'archived') persistenceFailure();
  return Object.freeze({
    programId: integer(value.program_id),
    slug: bounded(value.slug, 64),
    displayName: bounded(value.display_name, 200),
    status: status as LearningProgramRecord['status'],
  });
}

export async function createLearningProgram(
  db: AppDb,
  rawInput: { readonly slug: string; readonly displayName: string; readonly actorPersonId: number },
): Promise<LearningProgramRecord> {
  const input = exact(rawInput, ['slug', 'displayName', 'actorPersonId']);
  const slug = bounded(input.slug, 64);
  if (!/^[a-z][a-z0-9-]*$/u.test(slug)) invalid();
  const displayName = bounded(input.displayName, 200);
  const actor = integer(input.actorPersonId);
  try {
    const row = await db.prepare(`INSERT INTO learning_programs
      (slug,display_name,status,created_by_person_id,updated_by_person_id,created_at,updated_at)
      VALUES (?1,?2,'active',?3,?3,datetime('now'),datetime('now'))
      RETURNING id AS program_id,slug,display_name,status`)
      .bind(slug, displayName, actor).run();
    const created = oneRow(row);
    return created ? programRow(created) : persistenceFailure();
  } catch (error) {
    if (error instanceof LearningPersistenceError) throw error;
    throw new LearningPersistenceError();
  }
}

export interface LearningMappedCourseRecord {
  readonly courseId: number;
  readonly programId: number;
  readonly connectionId: number;
  readonly provider: LearningProviderKind;
  readonly externalCourseId: string;
  readonly displayName: string;
  readonly lifecycleState: 'active' | 'archived' | 'deleted';
  readonly lastSyncedAt: string | null;
}

function mappedCourseRow(value: Record<string, unknown>): LearningMappedCourseRecord {
  const kind = provider(value.provider);
  const lifecycleState = value.lifecycle_state;
  if (lifecycleState !== 'active' && lifecycleState !== 'archived' && lifecycleState !== 'deleted') persistenceFailure();
  if (value.last_synced_at !== null && typeof value.last_synced_at !== 'string') persistenceFailure();
  return Object.freeze({
    courseId: integer(value.course_id), programId: integer(value.program_id),
    connectionId: integer(value.connection_id), provider: kind,
    externalCourseId: externalId(value.external_course_id),
    displayName: bounded(value.display_name, LEARNING_LIMITS.courseDisplayNameBytes),
    lifecycleState: lifecycleState as LearningMappedCourseRecord['lifecycleState'],
    lastSyncedAt: value.last_synced_at as string | null,
  });
}

export async function mapLearningCourse(
  db: AppDb,
  rawInput: {
    readonly programId: number;
    readonly course: unknown;
    readonly urlPolicy: LearningConnectionUrlPolicy;
  },
): Promise<LearningMappedCourseRecord> {
  const input = exact(rawInput, ['programId', 'course', 'urlPolicy']);
  const programId = integer(input.programId);
  let policy: LearningConnectionUrlPolicy;
  let course;
  try {
    policy = normalizeLearningConnectionUrlPolicy(input.urlPolicy);
    course = normalizeLearningCourse(input.course, policy);
  } catch { return invalid(); }
  try {
    const result = await db.prepare(`INSERT INTO learning_courses
      (campus_id,program_id,connection_id,provider,external_course_id,display_name,launch_url,lifecycle_state,
       provider_updated_at,last_synced_at,created_at,updated_at)
      SELECT c.campus_id,?1,?2,?3,?4,?5,?6,?7,?8,?9,datetime('now'),datetime('now')
      FROM learning_programs p JOIN learning_provider_connections c ON c.id=?2
      WHERE p.id=?1 AND p.status='active' AND p.deleted_at IS NULL AND p.campus_id=c.campus_id
        AND c.provider=?3 AND c.status='active' AND c.deleted_at IS NULL
        AND ((?3='canvas' AND c.base_url=?10)
          OR (?3='google_classroom' AND c.base_url IS NULL AND ?10 IS NULL))
      ON CONFLICT(connection_id,external_course_id) DO NOTHING
      RETURNING id AS course_id,program_id,connection_id,provider,external_course_id,
        display_name,lifecycle_state,last_synced_at`)
      .bind(
        programId, course.connectionId, course.provider, course.externalCourseId, course.displayName,
        course.launchUrl, course.lifecycleState, course.providerUpdatedAt, course.lastSyncedAt,
        policy.baseUrl,
      ).run();
    const created = oneRow(result);
    if (!created) persistenceFailure();
    return mappedCourseRow(created as Record<string, unknown>);
  } catch (error) {
    if (error instanceof LearningPersistenceError) throw error;
    throw new LearningPersistenceError();
  }
}

export interface LearningIdentityRecord {
  readonly identityLinkId: number;
  readonly connectionId: number;
  readonly personId: number;
  readonly externalUserId: string;
  readonly status: 'active' | 'disabled' | 'conflict';
}

function identityRow(value: Record<string, unknown>): LearningIdentityRecord {
  const status = value.status;
  if (status !== 'active' && status !== 'disabled' && status !== 'conflict') persistenceFailure();
  return Object.freeze({
    identityLinkId: integer(value.identity_link_id), connectionId: integer(value.connection_id),
    personId: integer(value.person_id), externalUserId: externalId(value.external_user_id),
    status: status as LearningIdentityRecord['status'],
  });
}

/**
 * Record that one provider account belongs to one church person. Callers must have staff
 * confirmation. Within a connection an account and a person can each hold one link, so any
 * other pairing is a conflict and is never overwritten. A link does not wait for a running
 * synchronization, which keeps using the links it started with.
 */
export async function linkLearningIdentity(
  db: AppDb,
  rawInput: {
    readonly connectionId: number;
    readonly provider: LearningProviderKind;
    readonly externalUserId: string;
    readonly personId: number;
    readonly actorPersonId?: number;
  },
): Promise<LearningIdentityRecord> {
  const input = exact(rawInput, [
    'connectionId', 'provider', 'externalUserId', 'personId',
    ...(Object.hasOwn(rawInput, 'actorPersonId') ? ['actorPersonId'] : []),
  ]);
  const connectionId = integer(input.connectionId);
  const kind = provider(input.provider);
  const externalUserId = externalId(input.externalUserId);
  const personId = integer(input.personId);
  const actorPersonId = input.actorPersonId === undefined ? null : integer(input.actorPersonId);
  const existing = `SELECT i.id AS identity_link_id,i.connection_id,i.person_id,i.external_user_id,i.status
    FROM learning_identity_links i JOIN learning_provider_connections c ON c.id=i.connection_id
    WHERE i.connection_id=?1 AND c.provider=?4 AND (i.external_user_id=?2 OR i.person_id=?3)
    ORDER BY i.id LIMIT 2`;
  // Written with the link, and only when this call is the one that creates it.
  const audit = actorPersonId === null ? [] : [
    db.prepare(`INSERT INTO identity_audit_events
      (campus_id,event_type,actor_person_id,subject_person_id,metadata_json)
      SELECT c.campus_id,'learning_identity_linked',?1,p.id,?2
      FROM learning_provider_connections c JOIN people p ON p.id=?3
      WHERE c.id=?4 AND c.provider=?5 AND c.deleted_at IS NULL
        AND ${learningEligiblePersonSql('p', 'c.campus_id')}
        AND NOT EXISTS (SELECT 1 FROM learning_identity_links i WHERE i.connection_id=?4
          AND (i.external_user_id=?6 OR i.person_id=?3))`).bind(
        actorPersonId, JSON.stringify({ connectionId, provider: kind, externalUserId }), personId,
        connectionId, kind, externalUserId,
      ),
  ];
  try {
    const results = await db.batch([
      // Serializes with another staff member's link or unlink on PostgreSQL.
      db.prepare('UPDATE learning_provider_connections SET revision=revision WHERE id=?1').bind(connectionId),
      ...audit,
      db.prepare(`INSERT INTO learning_identity_links
        (campus_id,connection_id,person_id,external_user_id,status,created_at,updated_at)
        SELECT c.campus_id,c.id,p.id,?2,'active',datetime('now'),datetime('now')
        FROM learning_provider_connections c JOIN people p ON p.id=?1
        WHERE c.id=?3 AND c.provider=?4 AND c.deleted_at IS NULL
          AND ${learningEligiblePersonSql('p', 'c.campus_id')}
        ON CONFLICT DO NOTHING`).bind(personId, externalUserId, connectionId, kind),
      db.prepare(existing).bind(connectionId, externalUserId, personId, kind),
    ]);
    if (!Array.isArray(results) || results.length !== 3 + audit.length) persistenceFailure();
    const rows = resultRows(results[2 + audit.length], 2);
    const matching = rows.find((row) => row.external_user_id === externalUserId && row.person_id === personId);
    if (matching && rows.length === 1 && matching.status === 'active') return identityRow(matching);
    if (rows.length > 0) throw new LearningIdentityConflictError();
    return persistenceFailure();
  } catch (error) {
    if (error instanceof LearningIdentityConflictError || error instanceof LearningPersistenceError) throw error;
    throw new LearningPersistenceError();
  }
}

export interface LearningSyncLease {
  readonly runId: number;
  readonly marker: string;
  readonly connectionId: number;
  readonly provider: LearningProviderKind;
  readonly courseId: number;
  readonly externalCourseId: string;
  readonly trigger: LearningSyncTrigger;
  readonly startedAt: string;
  readonly leaseExpiresAt: string;
}

function lease(value: unknown): LearningSyncLease {
  const row = exact(value, [
    'runId', 'marker', 'connectionId', 'provider', 'courseId', 'externalCourseId', 'trigger', 'startedAt',
    'leaseExpiresAt',
  ]);
  const markerValue = row.marker;
  if (typeof markerValue !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(markerValue)) invalid();
  const marker = markerValue as string;
  return Object.freeze({
    runId: integer(row.runId), marker, connectionId: integer(row.connectionId),
    provider: provider(row.provider), courseId: integer(row.courseId),
    externalCourseId: externalId(row.externalCourseId), trigger: trigger(row.trigger),
    startedAt: timestamp(row.startedAt), leaseExpiresAt: timestamp(row.leaseExpiresAt),
  });
}

export async function startLearningSync(
  db: AppDb,
  rawInput: {
    readonly connectionId: number;
    readonly provider: LearningProviderKind;
    readonly courseId: number;
    readonly externalCourseId: string;
    readonly trigger: LearningSyncTrigger;
    readonly startedAt: string;
    readonly urlPolicy: LearningConnectionUrlPolicy;
    readonly leaseExpiresAt: string;
  },
): Promise<LearningSyncLease> {
  const input = exact(rawInput, [
    'connectionId', 'provider', 'courseId', 'externalCourseId', 'trigger', 'startedAt', 'urlPolicy',
    'leaseExpiresAt',
  ]);
  const connectionId = integer(input.connectionId);
  const kind = provider(input.provider);
  const courseId = integer(input.courseId);
  const courseExternalId = externalId(input.externalCourseId);
  const triggerType = trigger(input.trigger);
  const startedAt = timestamp(input.startedAt);
  const leaseExpiresAt = timestamp(input.leaseExpiresAt);
  if (Date.parse(leaseExpiresAt) <= Date.parse(startedAt)) invalid();
  let policy: LearningConnectionUrlPolicy;
  try { policy = normalizeLearningConnectionUrlPolicy(input.urlPolicy); } catch { return invalid(); }
  if (policy.connectionId !== connectionId || policy.provider !== kind) invalid();
  const policyFingerprint = await learningUrlPolicyFingerprint(policy);
  const marker = crypto.randomUUID();
  const recoveryMarker = crypto.randomUUID();
  try {
    const statements = [
      db.prepare(`UPDATE learning_provider_connections
        SET operation_marker=?1,operation_expires_at=?6
        WHERE id=?2 AND provider=?3 AND status='active' AND deleted_at IS NULL
          AND ((?3='canvas' AND base_url=?8)
            OR (?3='google_classroom' AND base_url IS NULL AND ?8 IS NULL))
          AND (operation_marker IS NULL OR (
            operation_expires_at IS NOT NULL AND operation_expires_at<=?7
            AND EXISTS (SELECT 1 FROM learning_sync_runs stale
              WHERE stale.connection_id=?2 AND stale.lease_marker=operation_marker
                AND stale.status='running' AND stale.lease_expires_at<=?7)
          )) AND EXISTS (
            SELECT 1 FROM learning_courses c JOIN learning_programs p ON p.id=c.program_id
            WHERE c.id=?4 AND c.connection_id=?2
              AND c.provider=?3 AND c.external_course_id=?5 AND c.deleted_at IS NULL
              AND p.status='active' AND p.deleted_at IS NULL
          )`).bind(
          marker, connectionId, kind, courseId, courseExternalId,
          leaseExpiresAt, startedAt, policy.baseUrl,
        ),
      db.prepare(`UPDATE learning_sync_runs SET status='cancelled',finished_at=?1,
        error_code=NULL,finalization_marker=COALESCE(finalization_marker,?2)
        WHERE connection_id=?3 AND status='running' AND lease_expires_at<=?1
          AND lease_marker<>?4 AND EXISTS (
            SELECT 1 FROM learning_provider_connections c
            WHERE c.id=?3 AND c.operation_marker=?4 AND c.operation_expires_at=?5
          )`).bind(startedAt, recoveryMarker, connectionId, marker, leaseExpiresAt),
      db.prepare(`INSERT INTO learning_sync_runs
        (campus_id,connection_id,course_id,trigger_type,status,started_at,attempt_count,
         scanned_count,changed_count,removed_count,event_count,error_code,lease_marker,lease_expires_at,
         url_policy_fingerprint)
        SELECT c.campus_id,c.id,?2,?3,'running',?4,1,0,0,0,0,NULL,?6,?7,?8
        FROM learning_provider_connections c
        WHERE c.id=?1 AND c.provider=?5 AND c.operation_marker=?6 AND c.operation_expires_at=?7
        RETURNING id AS run_id`).bind(
          connectionId, courseId, triggerType, startedAt, kind, marker, leaseExpiresAt,
          policyFingerprint,
        ),
    ];
    assertQueryCount(statements.length, LEARNING_SYNC_START_QUERY_COUNT);
    const results = await db.batch(statements);
    if (!Array.isArray(results) || results.length !== LEARNING_SYNC_START_QUERY_COUNT) persistenceFailure();
    const started = oneRow(results[2]);
    if (!started) throw new LearningSyncConflictError();
    return lease({
      runId: started.run_id, marker, connectionId, provider: kind, courseId,
      externalCourseId: courseExternalId, trigger: triggerType, startedAt, leaseExpiresAt,
    });
  } catch (error) {
    if (error instanceof LearningSyncConflictError || error instanceof LearningPersistenceError) throw error;
    throw new LearningPersistenceError();
  }
}

export async function heartbeatLearningSync(
  db: AppDb,
  rawLease: LearningSyncLease,
  rawInput: { readonly heartbeatAt: string; readonly leaseExpiresAt: string },
): Promise<LearningSyncLease> {
  const own = lease(rawLease);
  const input = exact(rawInput, ['heartbeatAt', 'leaseExpiresAt']);
  const heartbeatAt = timestamp(input.heartbeatAt);
  const leaseExpiresAt = timestamp(input.leaseExpiresAt);
  if (Date.parse(heartbeatAt) < Date.parse(own.startedAt)
    || Date.parse(heartbeatAt) >= Date.parse(own.leaseExpiresAt)
    || Date.parse(leaseExpiresAt) <= Date.parse(heartbeatAt)) invalid();
  try {
    const results = await db.batch([
      db.prepare(`UPDATE learning_provider_connections SET revision=-1
        WHERE id=?1 AND (
          provider<>?2 OR operation_marker IS NULL OR operation_marker<>?3
          OR operation_expires_at IS NULL OR operation_expires_at<=?4
          OR NOT EXISTS (SELECT 1 FROM learning_sync_runs r
            WHERE r.id=?5 AND r.connection_id=?1 AND r.course_id=?6
              AND r.status='running' AND r.lease_marker=?3
              AND r.finalization_marker IS NULL AND r.lease_expires_at>?4)
        )`).bind(
          own.connectionId, own.provider, own.marker, heartbeatAt, own.runId, own.courseId,
        ),
      db.prepare(`UPDATE learning_sync_runs SET lease_expires_at=?1
        WHERE id=?2 AND connection_id=?3 AND course_id=?4 AND status='running'
          AND lease_marker=?5 AND finalization_marker IS NULL AND lease_expires_at>?6
        RETURNING id AS run_id`).bind(
          leaseExpiresAt, own.runId, own.connectionId, own.courseId, own.marker, heartbeatAt,
        ),
      db.prepare(`UPDATE learning_provider_connections SET operation_expires_at=?1,updated_at=?2
        WHERE id=?3 AND provider=?4 AND operation_marker=?5 AND operation_expires_at>?2
          AND EXISTS (SELECT 1 FROM learning_sync_runs r
            WHERE r.id=?6 AND r.lease_marker=?5 AND r.lease_expires_at=?1
              AND r.status='running' AND r.finalization_marker IS NULL)
        RETURNING id AS connection_id`).bind(
          leaseExpiresAt, heartbeatAt, own.connectionId, own.provider, own.marker, own.runId,
        ),
    ]);
    if (!Array.isArray(results) || results.length !== 3
      || !oneRow(results[1]) || !oneRow(results[2])) throw new LearningSyncConflictError();
    return lease({ ...own, leaseExpiresAt });
  } catch (error) {
    if (error instanceof LearningSyncConflictError || error instanceof LearningPersistenceError) throw error;
    throw new LearningPersistenceError();
  }
}

export interface ResolvedLearningEnrollment {
  readonly providerEnrollment: LearningProviderEnrollment;
  readonly personId: number;
}

export interface ResolvedLearningSubmission {
  readonly providerSubmission: LearningProviderSubmission;
  readonly personId: number;
}

interface NormalizedSnapshot {
  readonly course: ReturnType<typeof normalizeLearningCourse>;
  readonly urlPolicy: LearningConnectionUrlPolicy;
  readonly syncedAt: string;
  readonly enrollments: readonly ResolvedLearningEnrollment[];
  readonly activities: readonly LearningActivity[];
  readonly resources: readonly LearningResource[];
  readonly submissions: readonly ResolvedLearningSubmission[];
  readonly leftOut: LearningLeftOutSummary;
}

function sameCourse(value: { connectionId: number; provider: LearningProviderKind; externalCourseId: string }, own: LearningSyncLease): boolean {
  return value.connectionId === own.connectionId && value.provider === own.provider
    && value.externalCourseId === own.externalCourseId;
}

function normalizedLeftOut(rawValue: unknown): LearningLeftOutSummary {
  const value = exact(rawValue, [
    'skippedCount', 'withheldCount', 'unknownAudienceCount', 'postponedCount', 'continueFrom', 'kept',
  ]);
  return Object.freeze({
    skippedCount: integer(value.skippedCount, 0, LEARNING_LIMITS.maxSyncItems),
    withheldCount: integer(value.withheldCount, 0, LEARNING_LIMITS.maxSyncItems),
    unknownAudienceCount: integer(value.unknownAudienceCount, 0, LEARNING_LIMITS.maxSyncItems),
    postponedCount: integer(value.postponedCount, 0, LEARNING_LIMITS.maxSyncItems),
    continueFrom: value.continueFrom === null ? null : integer(value.continueFrom),
    kept: Object.freeze(array(value.kept, LEARNING_LIMITS.maxSyncItems).map((candidate) => {
      const [scope, first, second] = array(candidate, 3);
      if (!['activity', 'activities', 'withheld', 'person', 'resource', 'submission'].includes(scope as string)
        || ![first, second].every((item) => item === null || typeof item === 'string')) invalid();
      return candidate as LearningLeftOutSummary['kept'][number];
    })),
  });
}

function normalizedSnapshot(rawValue: unknown, own: LearningSyncLease): NormalizedSnapshot {
  const hasLeftOut = rawValue !== null && typeof rawValue === 'object' && Object.hasOwn(rawValue, 'leftOut');
  const value = exact(rawValue, [
    'course', 'urlPolicy', 'syncedAt', 'enrollments', 'activities', 'resources', 'submissions',
    ...(hasLeftOut ? ['leftOut'] : []),
  ]);
  let urlPolicy: LearningConnectionUrlPolicy;
  let courseValue;
  try {
    urlPolicy = normalizeLearningConnectionUrlPolicy(value.urlPolicy);
    courseValue = normalizeLearningCourse(value.course, urlPolicy);
  } catch { return invalid(); }
  if (!sameCourse(courseValue, own)) invalid();
  const syncedAt = timestamp(value.syncedAt);
  if (Date.parse(syncedAt) < Date.parse(own.startedAt)) invalid();
  const rawEnrollments = array(value.enrollments, LEARNING_LIMITS.maxSyncItems);
  const rawActivities = array(value.activities, LEARNING_LIMITS.maxSyncItems);
  const rawResources = array(value.resources, LEARNING_LIMITS.maxSyncItems);
  const rawSubmissions = array(value.submissions, LEARNING_LIMITS.maxSyncItems);
  if (rawEnrollments.length + rawActivities.length + rawResources.length + rawSubmissions.length
    > LEARNING_MAX_ATOMIC_ENTITIES) throw new LearningAtomicLimitError();

  const externalUserIds = new Set<string>();
  const externalEnrollmentIds = new Set<string>();
  const personKeys = new Set<number>();
  const enrollments = rawEnrollments.map((candidate) => {
    const row = exact(candidate, ['providerEnrollment', 'personId']);
    let providerEnrollment: LearningProviderEnrollment;
    try { providerEnrollment = normalizeLearningProviderEnrollment(row.providerEnrollment); } catch { return invalid(); }
    const personId = integer(row.personId);
    if (!sameCourse(providerEnrollment, own)) invalid();
    if (externalUserIds.has(providerEnrollment.externalUserId)
      || externalEnrollmentIds.has(providerEnrollment.externalEnrollmentId)) invalid();
    if (personKeys.has(personId)) invalid();
    externalUserIds.add(providerEnrollment.externalUserId);
    externalEnrollmentIds.add(providerEnrollment.externalEnrollmentId);
    personKeys.add(personId);
    return Object.freeze({ providerEnrollment, personId });
  });
  const enrollmentByExternalId = new Map(enrollments.map((item) => [item.providerEnrollment.externalEnrollmentId, item]));

  const activityIds = new Set<string>();
  const activities = rawActivities.map((candidate) => {
    let item: LearningActivity;
    try { item = normalizeLearningActivity(candidate, urlPolicy); } catch { return invalid(); }
    if (!sameCourse(item, own) || activityIds.has(item.externalActivityId)) invalid();
    activityIds.add(item.externalActivityId);
    return item;
  });
  const activityById = new Map(activities.map((item) => [item.externalActivityId, item]));

  const resourceIds = new Set<string>();
  const resources = rawResources.map((candidate) => {
    let item: LearningResource;
    try { item = normalizeLearningResource(candidate, urlPolicy); } catch { return invalid(); }
    if (!sameCourse(item, own) || !activityIds.has(item.externalActivityId)) invalid();
    const key = `${item.externalActivityId}\u0000${item.externalResourceId}`;
    if (resourceIds.has(key)) invalid();
    resourceIds.add(key);
    return item;
  });

  const submissionIds = new Set<string>();
  const submissions = rawSubmissions.map((candidate) => {
    const row = exact(candidate, ['providerSubmission', 'personId']);
    let providerSubmission: LearningProviderSubmission;
    try { providerSubmission = normalizeLearningProviderSubmission(row.providerSubmission); } catch { return invalid(); }
    const personId = integer(row.personId);
    const linkedEnrollment = enrollmentByExternalId.get(providerSubmission.externalEnrollmentId);
    const linkedActivity = activityById.get(providerSubmission.externalActivityId);
    if (!sameCourse(providerSubmission, own)
      || !linkedEnrollment || linkedEnrollment.personId !== personId
      || linkedEnrollment.providerEnrollment.externalUserId !== providerSubmission.externalUserId
      || !linkedActivity || (linkedActivity.kind !== 'assignment' && linkedActivity.kind !== 'quiz')) invalid();
    const key = `${providerSubmission.externalActivityId}\u0000${providerSubmission.externalEnrollmentId}`;
    if (submissionIds.has(key)) invalid();
    submissionIds.add(key);
    return Object.freeze({ providerSubmission, personId });
  });
  return Object.freeze({
    course: courseValue, urlPolicy, syncedAt,
    enrollments: Object.freeze(enrollments), activities: Object.freeze(activities),
    resources: Object.freeze(resources), submissions: Object.freeze(submissions),
    leftOut: hasLeftOut ? normalizedLeftOut(value.leftOut) : NOTHING_LEFT_OUT,
  });
}

async function hashEvent(parts: readonly string[], guard: () => void): Promise<string> {
  guard();
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  guard();
  return `sync_${[...digest].map((value) => value.toString(16).padStart(2, '0')).join('')}`;
}

interface PendingEvent {
  readonly sourceEventId: string;
  readonly eventType: 'enrolled' | 'course_completed' | 'assignment_submitted' | 'quiz_submitted' | 'submission_returned';
  readonly externalEnrollmentId: string;
  readonly externalActivityId: string | null;
  readonly activityKind: 'assignment' | 'quiz' | null;
  readonly occurredAt: string;
}

/**
 * The whole invocation must fit this ceiling: starting the run, the finalization batch,
 * and the expired-lease recovery that follows a rejected batch.
 */
const LEARNING_SYNC_MAXIMUM_QUERY_COUNT = LEARNING_SYNC_START_QUERY_COUNT
  + LEARNING_FINALIZATION_QUERY_COUNT + LEARNING_SYNC_EXPIRED_RECOVERY_QUERY_COUNT;

async function eventsFor(
  snapshot: NormalizedSnapshot,
  own: LearningSyncLease,
  guard: () => void,
): Promise<readonly PendingEvent[]> {
  const events: PendingEvent[] = [];
  for (const item of snapshot.enrollments) {
    const enrollment = item.providerEnrollment;
    const eventType = enrollment.state === 'active' ? 'enrolled'
      : enrollment.state === 'completed' ? 'course_completed' : null;
    if (!eventType) continue;
    const sourceEventId = await hashEvent([
      own.provider, String(own.connectionId), own.externalCourseId,
      enrollment.externalEnrollmentId, eventType,
    ], guard);
    events.push(Object.freeze({
      sourceEventId, eventType, externalEnrollmentId: enrollment.externalEnrollmentId,
      externalActivityId: null, activityKind: null, occurredAt: snapshot.syncedAt,
    }));
  }
  const activityById = new Map(snapshot.activities.map((item) => [item.externalActivityId, item]));
  for (const item of snapshot.submissions) {
    const submission = item.providerSubmission;
    const candidateActivity = activityById.get(submission.externalActivityId);
    if (!candidateActivity || (candidateActivity.kind !== 'assignment' && candidateActivity.kind !== 'quiz')) invalid();
    const activity = candidateActivity as LearningActivity & { readonly kind: 'assignment' | 'quiz' };
    const append = async (
      eventType: PendingEvent['eventType'],
      occurredAt: string,
    ): Promise<void> => {
      const sourceEventId = await hashEvent([
        own.provider, String(own.connectionId), own.externalCourseId,
        submission.externalActivityId, submission.externalEnrollmentId,
        eventType, String(submission.attemptNumber), occurredAt,
      ], guard);
      events.push(Object.freeze({
        sourceEventId, eventType, externalEnrollmentId: submission.externalEnrollmentId,
        externalActivityId: submission.externalActivityId, activityKind: activity.kind, occurredAt,
      }));
    };
    if ((submission.status === 'submitted' || submission.status === 'returned') && submission.submittedAt) {
      await append(activity.kind === 'quiz' ? 'quiz_submitted' : 'assignment_submitted', submission.submittedAt);
    }
    if (submission.status === 'returned' && submission.returnedAt) {
      await append('submission_returned', submission.returnedAt);
    }
  }
  return Object.freeze(events);
}

function activeLeaseGuard(db: AppDb, own: LearningSyncLease, at: string): AppStatement {
  // A lost, forged, or expired lease deliberately violates the revision CHECK
  // so the whole AppDb batch rolls back on SQLite/D1 and PostgreSQL.
  return db.prepare(`UPDATE learning_provider_connections SET revision=-1
    WHERE id=?1 AND (
      provider<>?2 OR status<>'active' OR deleted_at IS NOT NULL
      OR operation_marker IS NULL OR operation_marker<>?3
      OR operation_expires_at IS NULL OR operation_expires_at<=?4
      OR NOT EXISTS (SELECT 1 FROM learning_sync_runs r
        WHERE r.id=?5 AND r.connection_id=?1 AND r.course_id=?6
          AND r.status='running' AND r.lease_marker=?3
          AND r.finalization_marker IS NULL AND r.lease_expires_at>?4)
    )`).bind(own.connectionId, own.provider, own.marker, at, own.runId, own.courseId);
}

const ENROLLMENT_PAYLOAD: readonly PayloadColumn[] = [
  ['external_user_id', 'TEXT'], ['external_enrollment_id', 'TEXT'], ['person_id', 'INTEGER'],
  ['role', 'TEXT'], ['state', 'TEXT'],
];
const ACTIVITY_PAYLOAD: readonly PayloadColumn[] = [
  ['external_activity_id', 'TEXT'], ['title', 'TEXT'], ['kind', 'TEXT'], ['lifecycle_state', 'TEXT'],
  ['launch_url', 'TEXT'], ['due_at', 'TEXT'], ['published_at', 'TEXT'], ['provider_updated_at', 'TEXT'],
];
const RESOURCE_PAYLOAD: readonly PayloadColumn[] = [
  ['external_activity_id', 'TEXT'], ['external_resource_id', 'TEXT'], ['title', 'TEXT'], ['kind', 'TEXT'],
  ['launch_url', 'TEXT'], ['youtube_video_id', 'TEXT'], ['mime_type', 'TEXT'], ['size_bytes', 'INTEGER'],
  ['provider_updated_at', 'TEXT'],
];
const SUBMISSION_PAYLOAD: readonly PayloadColumn[] = [
  ['external_activity_id', 'TEXT'], ['external_enrollment_id', 'TEXT'], ['external_user_id', 'TEXT'],
  ['person_id', 'INTEGER'], ['status', 'TEXT'], ['late', 'INTEGER'], ['attempt_number', 'INTEGER'],
  ['submitted_at', 'TEXT'], ['returned_at', 'TEXT'], ['provider_updated_at', 'TEXT'],
];
const EVENT_PAYLOAD: readonly PayloadColumn[] = [
  ['source_event_id', 'TEXT'], ['event_type', 'TEXT'], ['external_enrollment_id', 'TEXT'],
  ['external_activity_id', 'TEXT'], ['activity_kind', 'TEXT'], ['occurred_at', 'TEXT'],
];

const KEPT_PAYLOAD: readonly PayloadColumn[] = [['scope', 'TEXT'], ['first_id', 'TEXT'], ['second_id', 'TEXT']];

/**
 * What has to stay stored although this answer does not contain it, because its row could not be
 * read (see learningLeftOut.ts). `kept` is the row set, the other names are SQL expressions.
 */
function keptSql(kept: string) {
  const some = (condition: string): string => `EXISTS (SELECT 1 FROM ${kept} k WHERE ${condition})`;
  // These two sets are read once per statement. Asking them again for every stored row would make a
  // large class, where hundreds of people wait for the next run, too slow to be written.
  const shared = (id: string): string => `${id} NOT IN (SELECT k.first_id FROM ${kept} k WHERE k.scope='withheld')`;
  const waiting = (enrollmentId: string): string => `${enrollmentId} IN (SELECT k.second_id FROM ${kept} k
      WHERE k.scope='submission' AND k.first_id IS NULL AND k.second_id IS NOT NULL)`;
  const named = (id: string): string => some(`(k.scope='activity' AND k.first_id=${id})
      OR (k.scope='activities' AND substr(${id},1,length(k.first_id))=k.first_id)`);
  const person = (enrollmentId: string): string => some(
    `k.scope='person' AND (k.first_id IS NULL OR k.first_id=${enrollmentId})`,
  );
  return {
    person,
    activity: (activityId: string): string => `(${shared(activityId)} AND ${named(activityId)})`,
    resource: (activityId: string, resourceId: string): string => `(${shared(activityId)} AND (${named(activityId)}
      OR ${some(`k.scope='resource' AND (k.first_id IS NULL OR k.first_id=${activityId})
        AND (k.second_id IS NULL OR k.second_id=${resourceId})`)}))`,
    submission: (activityId: string, enrollmentId: string): string => `(${shared(activityId)} AND (${waiting(enrollmentId)}
      OR ${named(activityId)}
      OR ${person(enrollmentId)}
      OR ${some(`k.scope='submission' AND (k.first_id IS NULL OR k.first_id=${activityId})
        AND (k.second_id IS NULL OR k.second_id=${enrollmentId})`)}))`,
  };
}

/**
 * True when a resolved enrollment has no active link between exactly that provider
 * account and that eligible person. Synchronization never creates or repairs a link:
 * only the confirmed staff action does.
 */
function missingIdentitySql(db: AppDb, enrollments: string, connectionId: string): string {
  return `EXISTS (SELECT 1 FROM ${payloadRows(db, enrollments, ENROLLMENT_PAYLOAD)} p
    WHERE NOT EXISTS (SELECT 1 FROM learning_identity_links i
      JOIN people person ON person.id=i.person_id
      JOIN learning_provider_connections owner ON owner.id=i.connection_id
      WHERE i.connection_id=${connectionId} AND i.external_user_id=p.external_user_id
        AND i.person_id=p.person_id AND i.status='active'
        AND ${learningEligiblePersonSql('person', 'owner.campus_id')}))`;
}

/**
 * The order in which the linked people of a class are read: by people.id, starting where the last
 * complete synchronization stopped. So whoever did not fit then is the first now, and nobody waits
 * longer than it takes to go around once. The order never depends on what is stored about somebody.
 */
export function learningContinueOrderSql(personId: string, connectionId: string, externalCourseId: string): string {
  return `CASE WHEN ${personId}>=COALESCE((SELECT run.continue_from FROM learning_sync_runs run
      WHERE run.id=(SELECT MAX(latest.id) FROM learning_sync_runs latest
        JOIN learning_courses course ON course.id=latest.course_id
        WHERE course.connection_id=${connectionId} AND course.external_course_id=${externalCourseId}
          AND latest.status='succeeded')),0) THEN 0 ELSE 1 END,${personId}`;
}

/** True while the course is mapped and its program is not archived. */
function activeCourseSql(courseId: string, connectionId: string): string {
  return `(SELECT 1 FROM learning_courses active_course
    JOIN learning_programs active_program ON active_program.id=active_course.program_id
    WHERE active_course.id=${courseId} AND active_course.connection_id=${connectionId}
      AND active_course.deleted_at IS NULL
      AND active_program.status='active' AND active_program.deleted_at IS NULL)`;
}

/** Tell a rejected finalization apart: did the course or a link change, or did storage fail? */
async function refusedBecause(
  db: AppDb, own: LearningSyncLease, enrollments: string,
): Promise<'course' | 'identity' | null> {
  const row = await db.prepare(`SELECT CASE WHEN NOT EXISTS ${activeCourseSql('?3', '?1')} THEN 'course'
      WHEN ${missingIdentitySql(db, '?2', '?1')} THEN 'identity' ELSE '' END AS reason`)
    .bind(own.connectionId, enrollments, own.courseId).first<Record<string, unknown>>();
  return row?.reason === 'course' || row?.reason === 'identity' ? row.reason : null;
}

export interface LearningSyncCompletion {
  readonly runId: number;
  readonly status: 'succeeded';
  readonly scannedCount: number;
  readonly changedCount: number;
  readonly removedCount: number;
  readonly eventCount: number;
}

export async function completeLearningCourseSync(
  db: AppDb,
  rawLease: LearningSyncLease,
  rawSnapshot: unknown,
  guard: () => void = () => undefined,
  rawReservedInvocationQueries = 0,
): Promise<LearningSyncCompletion> {
  guard();
  const own = lease(rawLease);
  const reservedInvocationQueries = integer(
    rawReservedInvocationQueries, 0, LEARNING_MAX_RESERVED_D1_QUERIES,
  );
  const snapshot = normalizedSnapshot(rawSnapshot, own);
  guard();
  if (Date.parse(snapshot.syncedAt) >= Date.parse(own.leaseExpiresAt)) {
    throw new LearningSyncConflictError();
  }
  if (LEARNING_SYNC_MAXIMUM_QUERY_COUNT + reservedInvocationQueries > LEARNING_D1_FREE_QUERY_LIMIT) {
    throw new LearningAtomicLimitError();
  }
  const events = await eventsFor(snapshot, own, guard);
  const policyFingerprint = await learningUrlPolicyFingerprint(snapshot.urlPolicy);
  guard();
  const finalizationMarker = crypto.randomUUID();
  const enrollmentJson = payload(ENROLLMENT_PAYLOAD, snapshot.enrollments.map(({ providerEnrollment: item, personId }) => ({
    external_user_id: item.externalUserId, external_enrollment_id: item.externalEnrollmentId,
    person_id: personId, role: item.role, state: item.state,
  })));
  const activityJson = payload(ACTIVITY_PAYLOAD, snapshot.activities.map((item) => ({
    external_activity_id: item.externalActivityId, title: item.title, kind: item.kind,
    lifecycle_state: item.lifecycleState, launch_url: item.launchUrl, due_at: item.dueAt,
    published_at: item.publishedAt, provider_updated_at: item.providerUpdatedAt,
  })));
  const resourceJson = payload(RESOURCE_PAYLOAD, snapshot.resources.map((item) => ({
    external_activity_id: item.externalActivityId, external_resource_id: item.externalResourceId,
    title: item.title, kind: item.kind, launch_url: item.launchUrl, youtube_video_id: item.youtubeVideoId,
    mime_type: item.mimeType, size_bytes: item.sizeBytes, provider_updated_at: item.providerUpdatedAt,
  })));
  const submissionJson = payload(SUBMISSION_PAYLOAD, snapshot.submissions.map(({ providerSubmission: item, personId }) => ({
    external_activity_id: item.externalActivityId, external_enrollment_id: item.externalEnrollmentId,
    external_user_id: item.externalUserId, person_id: personId, status: item.status, late: item.late,
    attempt_number: item.attemptNumber, submitted_at: item.submittedAt, returned_at: item.returnedAt,
    provider_updated_at: item.providerUpdatedAt,
  })));
  const eventJson = payload(EVENT_PAYLOAD, events.map((item) => ({
    source_event_id: item.sourceEventId, event_type: item.eventType,
    external_enrollment_id: item.externalEnrollmentId, external_activity_id: item.externalActivityId,
    activity_kind: item.activityKind, occurred_at: item.occurredAt,
  })));
  const keptJson = payload(KEPT_PAYLOAD, snapshot.leftOut.kept.map(([scope, first, second]) => ({
    scope, first_id: first, second_id: second,
  })));
  const kept = (parameter: string) => keptSql(payloadRows(db, parameter, KEPT_PAYLOAD));
  const rows = {
    enrollments: (parameter: string) => payloadRows(db, parameter, ENROLLMENT_PAYLOAD),
    activities: (parameter: string) => payloadRows(db, parameter, ACTIVITY_PAYLOAD),
    resources: (parameter: string) => payloadRows(db, parameter, RESOURCE_PAYLOAD),
    submissions: (parameter: string) => payloadRows(db, parameter, SUBMISSION_PAYLOAD),
    events: (parameter: string) => payloadRows(db, parameter, EVENT_PAYLOAD),
  };
  // Every write below applies only while this run holds the claim made by the second statement.
  const claimed = (runId: string, marker: string): string => `EXISTS (SELECT 1 FROM learning_sync_runs claim
    WHERE claim.id=${runId} AND claim.status='running' AND claim.finalization_marker=${marker})`;
  // The course owns the campus of everything stored under it. Synchronization runs outside a
  // staff request, so the campus is written explicitly instead of relying on request scoping.
  const courseCampus = (courseId: string): string =>
    `(SELECT owner.campus_id FROM learning_courses owner WHERE owner.id=${courseId})`;

  const scannedCount = snapshot.enrollments.length + snapshot.activities.length
    + snapshot.resources.length + snapshot.submissions.length;

  // CROSS JOIN keeps the payload as the outer loop on SQLite, so it is parsed once per statement.
  const statements: AppStatement[] = [
    // Touching the connection row serializes finalization with staff linking and unlinking on
    // PostgreSQL. A lost lease, an archived program, a changed link, or a changed activity kind
    // violates the revision CHECK, which rolls the whole batch back on both backends.
    db.prepare(`UPDATE learning_provider_connections SET revision=CASE WHEN
        provider<>?2 OR status<>'active' OR deleted_at IS NOT NULL
        OR operation_marker IS NULL OR operation_marker<>?3
        OR operation_expires_at IS NULL OR operation_expires_at<=?4
        OR NOT EXISTS (SELECT 1 FROM learning_sync_runs r
          WHERE r.id=?5 AND r.connection_id=?1 AND r.course_id=?6
            AND r.status='running' AND r.lease_marker=?3
            AND r.finalization_marker IS NULL AND r.lease_expires_at>?4)
        OR NOT EXISTS ${activeCourseSql('?6', '?1')}
        OR ${missingIdentitySql(db, '?7', '?1')}
        OR EXISTS (SELECT 1 FROM ${rows.enrollments('?7')} p
          CROSS JOIN learning_identity_links i CROSS JOIN learning_enrollments e
          WHERE i.connection_id=?1 AND i.external_user_id=p.external_user_id AND e.course_id=?6
            AND ((e.external_enrollment_id=p.external_enrollment_id AND e.identity_link_id<>i.id)
              OR (e.external_enrollment_id<>p.external_enrollment_id AND e.identity_link_id=i.id)))
        OR EXISTS (SELECT 1 FROM ${rows.activities('?8')} p CROSS JOIN learning_activities a
          WHERE a.course_id=?6 AND a.external_activity_id=p.external_activity_id AND a.kind<>p.kind)
      THEN -1 ELSE revision END WHERE id=?1`).bind(
        own.connectionId, own.provider, own.marker, snapshot.syncedAt, own.runId, own.courseId,
        enrollmentJson, activityJson,
      ),
    // Claim the run and count what this generation changes, before anything is written.
    // A snapshot has the course of its activity, so its course is not asked for again below: with old table
    // statistics PostgreSQL then read every snapshot of the class for each person and activity.
    db.prepare(`UPDATE learning_sync_runs SET finalization_marker=?1,
        changed_count=
          (SELECT COUNT(*) FROM ${rows.enrollments('?9')} p WHERE NOT EXISTS (
            SELECT 1 FROM learning_enrollments e
            JOIN learning_identity_links i ON i.id=e.identity_link_id AND i.connection_id=e.connection_id
            WHERE e.course_id=?4 AND e.connection_id=?3 AND e.external_enrollment_id=p.external_enrollment_id
              AND i.person_id=p.person_id AND i.external_user_id=p.external_user_id AND i.status='active'
              AND e.role=p.role AND e.state=p.state))
          +(SELECT COUNT(*) FROM ${rows.activities('?10')} p WHERE NOT EXISTS (
            SELECT 1 FROM learning_activities a
            WHERE a.course_id=?4 AND a.external_activity_id=p.external_activity_id
              AND a.title=p.title AND a.kind=p.kind AND a.lifecycle_state=p.lifecycle_state
              AND a.launch_url=p.launch_url AND a.due_at IS NOT DISTINCT FROM p.due_at
              AND a.published_at IS NOT DISTINCT FROM p.published_at
              AND a.provider_updated_at IS NOT DISTINCT FROM p.provider_updated_at))
          +(SELECT COUNT(*) FROM ${rows.resources('?11')} p WHERE NOT EXISTS (
            SELECT 1 FROM learning_resources r JOIN learning_activities a ON a.id=r.activity_id
            WHERE a.course_id=?4 AND a.external_activity_id=p.external_activity_id
              AND r.external_resource_id=p.external_resource_id AND r.title=p.title AND r.kind=p.kind
              AND r.launch_url=p.launch_url AND r.youtube_video_id IS NOT DISTINCT FROM p.youtube_video_id
              AND r.mime_type IS NOT DISTINCT FROM p.mime_type
              AND r.size_bytes IS NOT DISTINCT FROM p.size_bytes
              AND r.provider_updated_at IS NOT DISTINCT FROM p.provider_updated_at))
          +(SELECT COUNT(*) FROM ${rows.submissions('?12')} p WHERE NOT EXISTS (
            SELECT 1 FROM learning_activities a CROSS JOIN learning_enrollments e
            CROSS JOIN learning_submission_snapshots s
            WHERE a.course_id=?4 AND a.external_activity_id=p.external_activity_id
              AND e.course_id=?4 AND e.external_enrollment_id=p.external_enrollment_id
              AND s.activity_id=a.id AND s.enrollment_id=e.id AND s.status=p.status
              AND s.late=p.late AND s.attempt_number=p.attempt_number
              AND s.submitted_at IS NOT DISTINCT FROM p.submitted_at
              AND s.returned_at IS NOT DISTINCT FROM p.returned_at
              AND s.provider_updated_at IS NOT DISTINCT FROM p.provider_updated_at)),
        removed_count=
          (SELECT COUNT(*) FROM learning_enrollments e WHERE e.course_id=?4 AND e.state<>'inactive'
            AND e.external_enrollment_id NOT IN (
              SELECT p.external_enrollment_id FROM ${rows.enrollments('?9')} p)
            AND NOT ${kept('?14').person('e.external_enrollment_id')})
          +(SELECT COUNT(*) FROM learning_activities a WHERE a.course_id=?4 AND a.lifecycle_state<>'deleted'
            AND a.external_activity_id NOT IN (
              SELECT p.external_activity_id FROM ${rows.activities('?10')} p)
            AND NOT ${kept('?14').activity('a.external_activity_id')})
          +(SELECT COUNT(*) FROM learning_resources r JOIN learning_activities a ON a.id=r.activity_id
            WHERE a.course_id=?4 AND (a.external_activity_id,r.external_resource_id) NOT IN (
              SELECT p.external_activity_id,p.external_resource_id FROM ${rows.resources('?11')} p)
            AND NOT ${kept('?14').resource('a.external_activity_id', 'r.external_resource_id')})
          +(SELECT COUNT(*) FROM learning_submission_snapshots s
            JOIN learning_activities a ON a.id=s.activity_id
            JOIN learning_enrollments e ON e.id=s.enrollment_id
            WHERE s.course_id=?4 AND (a.external_activity_id,e.external_enrollment_id) NOT IN (
              SELECT p.external_activity_id,p.external_enrollment_id FROM ${rows.submissions('?12')} p)
            AND NOT ${kept('?14').submission('a.external_activity_id', 'e.external_enrollment_id')}),
        event_count=(SELECT COUNT(*) FROM ${rows.events('?13')} p WHERE NOT EXISTS (
          SELECT 1 FROM learning_activity_events ev
          WHERE ev.connection_id=?3 AND ev.source_event_id=p.source_event_id))
      WHERE id=?2 AND connection_id=?3 AND course_id=?4 AND status='running'
        AND lease_marker=?5 AND lease_expires_at>?6 AND finalization_marker IS NULL
        AND url_policy_fingerprint=?8
        AND EXISTS (SELECT 1 FROM learning_provider_connections c
          WHERE c.id=?3 AND c.provider=?7 AND c.operation_marker=?5
            AND c.operation_expires_at>?6 AND c.status='active' AND c.deleted_at IS NULL)
      RETURNING id AS run_id`).bind(
        finalizationMarker, own.runId, own.connectionId, own.courseId, own.marker, snapshot.syncedAt,
        own.provider, policyFingerprint, enrollmentJson, activityJson, resourceJson, submissionJson, eventJson,
        keptJson,
      ),
    db.prepare(`INSERT INTO learning_enrollments
      (campus_id,connection_id,course_id,identity_link_id,external_enrollment_id,role,state,
       last_synced_at,created_at,updated_at)
      SELECT ${courseCampus('?2')},i.connection_id,?2,i.id,p.external_enrollment_id,p.role,p.state,?3,?3,?3
      FROM ${rows.enrollments('?4')} p CROSS JOIN learning_identity_links i
      WHERE i.connection_id=?1 AND i.external_user_id=p.external_user_id AND i.person_id=p.person_id
        AND i.status='active' AND ${claimed('?5', '?6')}
      ON CONFLICT(course_id,external_enrollment_id) DO UPDATE SET
        campus_id=excluded.campus_id,role=excluded.role,state=excluded.state,
        last_synced_at=excluded.last_synced_at,updated_at=excluded.updated_at`).bind(
        own.connectionId, own.courseId, snapshot.syncedAt, enrollmentJson, own.runId, finalizationMarker,
      ),
    db.prepare(`INSERT INTO learning_activities
      (campus_id,course_id,external_activity_id,title,kind,lifecycle_state,launch_url,due_at,published_at,
       provider_updated_at,last_synced_at,created_at,updated_at)
      SELECT ${courseCampus('?1')},?1,p.external_activity_id,p.title,p.kind,p.lifecycle_state,p.launch_url,
        p.due_at,p.published_at,p.provider_updated_at,?2,?2,?2
      FROM ${rows.activities('?3')} p WHERE ${claimed('?4', '?5')}
      ON CONFLICT(course_id,external_activity_id) DO UPDATE SET
        campus_id=excluded.campus_id,title=excluded.title,lifecycle_state=excluded.lifecycle_state,
        launch_url=excluded.launch_url,due_at=excluded.due_at,published_at=excluded.published_at,
        provider_updated_at=excluded.provider_updated_at,last_synced_at=excluded.last_synced_at,
        updated_at=excluded.updated_at`).bind(
        own.courseId, snapshot.syncedAt, activityJson, own.runId, finalizationMarker,
      ),
    db.prepare(`INSERT INTO learning_activity_events
      (campus_id,id,connection_id,provider,source_event_id,event_type,person_id,identity_link_id,
       enrollment_id,course_id,activity_id,activity_kind,occurred_at,ingested_at)
      SELECT ${courseCampus('?3')},p.source_event_id,e.connection_id,?2,p.source_event_id,p.event_type,
        i.person_id,i.id,e.id,e.course_id,a.id,p.activity_kind,p.occurred_at,?4
      FROM ${rows.events('?5')} p
      CROSS JOIN learning_enrollments e
      CROSS JOIN learning_identity_links i
      LEFT JOIN learning_activities a ON a.course_id=e.course_id
        AND a.external_activity_id=p.external_activity_id
      WHERE e.course_id=?3 AND e.connection_id=?1 AND e.external_enrollment_id=p.external_enrollment_id
        AND i.id=e.identity_link_id AND i.connection_id=e.connection_id AND i.status='active'
        AND ((p.external_activity_id IS NULL AND a.id IS NULL)
          OR (p.external_activity_id IS NOT NULL AND a.id IS NOT NULL))
        AND ${claimed('?6', '?7')}
      ON CONFLICT(connection_id,source_event_id) DO NOTHING`).bind(
        own.connectionId, own.provider, own.courseId, snapshot.syncedAt, eventJson, own.runId,
        finalizationMarker,
      ),
    db.prepare(`INSERT INTO learning_resources
      (campus_id,activity_id,external_resource_id,title,kind,launch_url,youtube_video_id,mime_type,
       size_bytes,provider_updated_at,created_at,updated_at)
      SELECT ${courseCampus('?1')},a.id,p.external_resource_id,p.title,p.kind,p.launch_url,
        p.youtube_video_id,p.mime_type,p.size_bytes,p.provider_updated_at,?2,?2
      FROM ${rows.resources('?3')} p CROSS JOIN learning_activities a
      WHERE a.course_id=?1 AND a.external_activity_id=p.external_activity_id AND ${claimed('?4', '?5')}
      ON CONFLICT(activity_id,external_resource_id) DO UPDATE SET
        campus_id=excluded.campus_id,title=excluded.title,kind=excluded.kind,launch_url=excluded.launch_url,
        youtube_video_id=excluded.youtube_video_id,mime_type=excluded.mime_type,
        size_bytes=excluded.size_bytes,provider_updated_at=excluded.provider_updated_at,
        updated_at=excluded.updated_at`).bind(
        own.courseId, snapshot.syncedAt, resourceJson, own.runId, finalizationMarker,
      ),
    db.prepare(`DELETE FROM learning_resources WHERE activity_id IN (
        SELECT a.id FROM learning_activities a WHERE a.course_id=?1
      ) AND (activity_id,external_resource_id) NOT IN (
        SELECT a.id,p.external_resource_id FROM ${rows.resources('?2')} p CROSS JOIN learning_activities a
        WHERE a.course_id=?1 AND a.external_activity_id=p.external_activity_id
      ) AND NOT EXISTS (SELECT 1 FROM learning_activities a WHERE a.id=learning_resources.activity_id
        AND ${kept('?5').resource('a.external_activity_id', 'learning_resources.external_resource_id')})
      AND ${claimed('?3', '?4')}`).bind(own.courseId, resourceJson, own.runId, finalizationMarker, keptJson),
    db.prepare(`INSERT INTO learning_submission_snapshots
      (campus_id,course_id,activity_id,activity_kind,enrollment_id,status,late,attempt_number,
       submitted_at,returned_at,provider_updated_at,synced_at)
      SELECT ${courseCampus('?1')},a.course_id,a.id,a.kind,e.id,p.status,p.late,p.attempt_number,
        p.submitted_at,p.returned_at,p.provider_updated_at,?2
      FROM ${rows.submissions('?3')} p
      CROSS JOIN learning_activities a CROSS JOIN learning_enrollments e
      CROSS JOIN learning_identity_links i
      WHERE a.course_id=?1 AND a.external_activity_id=p.external_activity_id
        AND a.kind IN ('assignment','quiz')
        AND e.course_id=?1 AND e.external_enrollment_id=p.external_enrollment_id
        AND i.id=e.identity_link_id AND i.person_id=p.person_id
        AND i.external_user_id=p.external_user_id AND i.status='active'
        AND ${claimed('?4', '?5')}
      ON CONFLICT(activity_id,enrollment_id) DO UPDATE SET
        campus_id=excluded.campus_id,activity_kind=excluded.activity_kind,status=excluded.status,
        late=excluded.late,attempt_number=excluded.attempt_number,submitted_at=excluded.submitted_at,
        returned_at=excluded.returned_at,provider_updated_at=excluded.provider_updated_at,
        synced_at=excluded.synced_at`).bind(
        own.courseId, snapshot.syncedAt, submissionJson, own.runId, finalizationMarker,
      ),
    db.prepare(`DELETE FROM learning_submission_snapshots WHERE course_id=?1
      AND (activity_id,enrollment_id) NOT IN (
        SELECT a.id,e.id FROM ${rows.submissions('?2')} p
        CROSS JOIN learning_activities a CROSS JOIN learning_enrollments e
        WHERE a.course_id=?1 AND a.external_activity_id=p.external_activity_id
          AND e.course_id=?1 AND e.external_enrollment_id=p.external_enrollment_id
      ) AND NOT EXISTS (SELECT 1 FROM learning_activities a CROSS JOIN learning_enrollments e
        WHERE a.id=learning_submission_snapshots.activity_id AND e.id=learning_submission_snapshots.enrollment_id
          AND ${kept('?5').submission('a.external_activity_id', 'e.external_enrollment_id')})
      AND ${claimed('?3', '?4')}`).bind(own.courseId, submissionJson, own.runId, finalizationMarker, keptJson),
    db.prepare(`UPDATE learning_enrollments SET state='inactive',last_synced_at=?1,updated_at=?1
      WHERE course_id=?2 AND (last_synced_at IS NULL OR last_synced_at<>?1)
        AND NOT ${kept('?5').person('external_enrollment_id')}
        AND EXISTS (SELECT 1 FROM learning_sync_runs r
          WHERE r.id=?3 AND r.status='running' AND r.finalization_marker=?4)`)
      .bind(snapshot.syncedAt, own.courseId, own.runId, finalizationMarker, keptJson),
    db.prepare(`UPDATE learning_activities SET lifecycle_state='deleted',last_synced_at=?1,updated_at=?1
      WHERE course_id=?2 AND (last_synced_at IS NULL OR last_synced_at<>?1)
        AND NOT ${kept('?5').activity('external_activity_id')}
        AND EXISTS (SELECT 1 FROM learning_sync_runs r
          WHERE r.id=?3 AND r.status='running' AND r.finalization_marker=?4)`)
      .bind(snapshot.syncedAt, own.courseId, own.runId, finalizationMarker, keptJson),
    db.prepare(`UPDATE learning_courses SET display_name=?1,launch_url=?2,lifecycle_state=?3,
      provider_updated_at=?4,last_synced_at=?5,updated_at=?5
      WHERE id=?6 AND connection_id=?7 AND provider=?8 AND external_course_id=?9
        AND EXISTS (SELECT 1 FROM learning_sync_runs r
          WHERE r.id=?10 AND r.status='running' AND r.finalization_marker=?11)`)
      .bind(
        snapshot.course.displayName, snapshot.course.launchUrl, snapshot.course.lifecycleState,
        snapshot.course.providerUpdatedAt, snapshot.syncedAt, own.courseId,
        own.connectionId, own.provider, own.externalCourseId, own.runId, finalizationMarker,
      ),
    db.prepare(`UPDATE learning_sync_runs SET status='succeeded',finished_at=?1,
      scanned_count=?2,skipped_count=?8,withheld_count=?9,unknown_audience_count=?10,
      postponed_count=?11,continue_from=?12,error_code=NULL
      WHERE id=?4 AND connection_id=?3 AND course_id=?5 AND status='running'
        AND finalization_marker=?6 AND lease_marker=?7 AND lease_expires_at>?1
      RETURNING id AS run_id,changed_count,removed_count,event_count`).bind(
        snapshot.syncedAt, scannedCount, own.connectionId, own.runId, own.courseId,
        finalizationMarker, own.marker, snapshot.leftOut.skippedCount, snapshot.leftOut.withheldCount,
        snapshot.leftOut.unknownAudienceCount, snapshot.leftOut.postponedCount, snapshot.leftOut.continueFrom,
      ),
    db.prepare(`UPDATE learning_provider_connections SET operation_marker=NULL,status='active',
      operation_expires_at=NULL,last_successful_sync_at=?1,last_error_code=NULL,updated_at=?1
      WHERE id=?2 AND provider=?3 AND operation_marker=?4
        AND EXISTS (SELECT 1 FROM learning_sync_runs r
          WHERE r.id=?5 AND r.status='succeeded' AND r.finalization_marker=?6)`)
      .bind(
        snapshot.syncedAt, own.connectionId, own.provider, own.marker,
        own.runId, finalizationMarker,
      ),
  ];

  guard();
  assertQueryCount(statements.length, LEARNING_FINALIZATION_QUERY_COUNT);
  try {
    const results = await db.batch(statements);
    if (!Array.isArray(results) || results.length !== statements.length) persistenceFailure();
    const claimResult = oneRow(results[1]);
    const runResult = oneRow(results[results.length - 2]);
    if (!claimResult || integer(claimResult.run_id) !== own.runId
      || !runResult || integer(runResult.run_id) !== own.runId) throw new LearningSyncConflictError();
    return Object.freeze({
      runId: own.runId, status: 'succeeded' as const, scannedCount,
      changedCount: integer(runResult.changed_count, 0, LEARNING_LIMITS.maxSyncItems),
      removedCount: integer(runResult.removed_count, 0, LEARNING_LIMITS.maxSyncItems),
      eventCount: integer(runResult.event_count, 0, LEARNING_LIMITS.maxSyncItems),
    });
  } catch (error) {
    if (error instanceof LearningSyncConflictError || error instanceof LearningPersistenceError) throw error;
    // Only the wording of the failure depends on this read, so skip it when the budget is spent.
    if (LEARNING_SYNC_MAXIMUM_QUERY_COUNT + LEARNING_IDENTITY_RECHECK_QUERY_COUNT
      + reservedInvocationQueries <= LEARNING_D1_FREE_QUERY_LIMIT) {
      let reason: Awaited<ReturnType<typeof refusedBecause>> = null;
      try { reason = await refusedBecause(db, own, enrollmentJson); } catch { /* keep the storage failure */ }
      if (reason === 'course') throw new LearningCourseInactiveError();
      if (reason === 'identity') throw new LearningIdentityConflictError();
    }
    throw new LearningPersistenceError();
  }
}

export async function failLearningSync(
  db: AppDb,
  rawLease: LearningSyncLease,
  rawInput: { readonly finishedAt: string; readonly errorCode: LearningErrorCode },
): Promise<void> {
  const own = lease(rawLease);
  const input = exact(rawInput, ['finishedAt', 'errorCode']);
  const finishedAt = timestamp(input.finishedAt);
  if (Date.parse(finishedAt) < Date.parse(own.startedAt)) invalid();
  if (Date.parse(finishedAt) >= Date.parse(own.leaseExpiresAt)) throw new LearningSyncConflictError();
  const safeCode = errorCode(input.errorCode);
  const finalizationMarker = crypto.randomUUID();
  try {
    const statements = [
      activeLeaseGuard(db, own, finishedAt),
      db.prepare(`UPDATE learning_sync_runs SET finalization_marker=?1
        WHERE id=?2 AND connection_id=?3 AND course_id=?4 AND status='running'
          AND lease_marker=?5 AND lease_expires_at>?6 AND finalization_marker IS NULL
          AND EXISTS (SELECT 1 FROM learning_provider_connections c
            WHERE c.id=?3 AND c.provider=?7 AND c.operation_marker=?5
              AND c.operation_expires_at>?6 AND c.status='active' AND c.deleted_at IS NULL)
        RETURNING id AS run_id`).bind(
          finalizationMarker, own.runId, own.connectionId, own.courseId,
          own.marker, finishedAt, own.provider,
        ),
      db.prepare(`UPDATE learning_sync_runs
        SET status=CASE WHEN ?1='cancelled' THEN 'cancelled' ELSE 'failed' END,
          finished_at=?2,error_code=CASE WHEN ?1='cancelled' THEN NULL ELSE ?1 END
        WHERE id=?3 AND connection_id=?4 AND course_id=?5 AND status='running'
          AND lease_marker=?6 AND finalization_marker=?7 AND lease_expires_at>?2
        RETURNING id AS run_id`).bind(
          safeCode, finishedAt, own.runId, own.connectionId, own.courseId,
          own.marker, finalizationMarker,
        ),
      db.prepare(`UPDATE learning_provider_connections SET operation_marker=NULL,operation_expires_at=NULL,
        status=CASE WHEN ?1='authentication_required' THEN 'error' ELSE status END,
        last_error_code=CASE WHEN ?1='cancelled' THEN last_error_code ELSE ?1 END,updated_at=?2
        WHERE id=?3 AND provider=?4 AND operation_marker=?5
          AND EXISTS (SELECT 1 FROM learning_sync_runs r
            WHERE r.id=?6 AND r.finalization_marker=?7 AND r.status IN ('failed','cancelled'))`)
        .bind(
          safeCode, finishedAt, own.connectionId, own.provider, own.marker,
          own.runId, finalizationMarker,
        ),
    ];
    assertQueryCount(statements.length, LEARNING_SYNC_TERMINAL_BATCH_QUERY_COUNT);
    const results = await db.batch(statements);
    if (!Array.isArray(results) || results.length !== LEARNING_SYNC_TERMINAL_BATCH_QUERY_COUNT
      || !oneRow(results[1]) || !oneRow(results[2])) throw new LearningSyncConflictError();
  } catch (error) {
    if (error instanceof LearningSyncConflictError || error instanceof LearningPersistenceError) throw error;
    throw new LearningPersistenceError();
  }
}

/**
 * Terminalize only a lease whose deadline has already elapsed. This path never
 * owns a snapshot generation; it can claim only the still-running expired run.
 */
export async function recoverExpiredLearningSync(
  db: AppDb,
  rawLease: LearningSyncLease,
  rawInput: { readonly finishedAt: string; readonly errorCode: LearningErrorCode },
): Promise<void> {
  const own = lease(rawLease);
  const input = exact(rawInput, ['finishedAt', 'errorCode']);
  const finishedAt = timestamp(input.finishedAt);
  if (Date.parse(finishedAt) < Date.parse(own.leaseExpiresAt)) invalid();
  const safeCode = errorCode(input.errorCode);
  const finalizationMarker = crypto.randomUUID();
  try {
    const statements = [
      db.prepare(`UPDATE learning_sync_runs SET finalization_marker=?1
        WHERE id=?2 AND connection_id=?3 AND course_id=?4 AND status='running'
          AND lease_marker=?5 AND lease_expires_at<=?6 AND finalization_marker IS NULL
          AND EXISTS (SELECT 1 FROM learning_provider_connections c
            WHERE c.id=?3 AND c.provider=?7 AND c.operation_marker=?5
              AND c.operation_expires_at IS NOT NULL AND c.operation_expires_at<=?6)
        RETURNING id AS run_id`).bind(
          finalizationMarker, own.runId, own.connectionId, own.courseId,
          own.marker, finishedAt, own.provider,
        ),
      db.prepare(`UPDATE learning_sync_runs
        SET status=CASE WHEN ?1='cancelled' THEN 'cancelled' ELSE 'failed' END,
          finished_at=?2,error_code=CASE WHEN ?1='cancelled' THEN NULL ELSE ?1 END
        WHERE id=?3 AND connection_id=?4 AND course_id=?5 AND status='running'
          AND lease_marker=?6 AND lease_expires_at<=?2 AND finalization_marker=?7
        RETURNING id AS run_id`).bind(
          safeCode, finishedAt, own.runId, own.connectionId, own.courseId,
          own.marker, finalizationMarker,
        ),
      db.prepare(`UPDATE learning_provider_connections
        SET operation_marker=NULL,operation_expires_at=NULL,
          status=CASE WHEN ?1='authentication_required' THEN 'error' ELSE status END,
          last_error_code=CASE WHEN ?1='cancelled' THEN last_error_code ELSE ?1 END,updated_at=?2
        WHERE id=?3 AND provider=?4 AND operation_marker=?5
          AND operation_expires_at IS NOT NULL AND operation_expires_at<=?2
          AND EXISTS (SELECT 1 FROM learning_sync_runs r
            WHERE r.id=?6 AND r.finalization_marker=?7 AND r.status IN ('failed','cancelled'))
        RETURNING id AS connection_id`).bind(
          safeCode, finishedAt, own.connectionId, own.provider, own.marker,
          own.runId, finalizationMarker,
        ),
      db.prepare(`UPDATE learning_provider_connections SET revision=-1
        WHERE id=?1 AND provider=?2 AND operation_marker=?3
          AND EXISTS (SELECT 1 FROM learning_sync_runs r
            WHERE r.id=?4 AND r.finalization_marker=?5
              AND r.status IN ('failed','cancelled'))`).bind(
          own.connectionId, own.provider, own.marker, own.runId, finalizationMarker,
        ),
    ];
    assertQueryCount(statements.length, LEARNING_SYNC_TERMINAL_BATCH_QUERY_COUNT);
    const results = await db.batch(statements);
    if (!Array.isArray(results) || results.length !== LEARNING_SYNC_TERMINAL_BATCH_QUERY_COUNT) persistenceFailure();
    if (oneRow(results[0]) && oneRow(results[1]) && oneRow(results[2])) return;
    const statusStatements = [db.prepare(`SELECT status FROM learning_sync_runs
      WHERE id=?1 AND connection_id=?2 AND course_id=?3 AND lease_marker=?4`)
      .bind(own.runId, own.connectionId, own.courseId, own.marker)];
    assertQueryCount(statusStatements.length, LEARNING_SYNC_EXPIRED_STATUS_QUERY_COUNT);
    const observed = await statusStatements[0].first<Record<string, unknown>>();
    if (observed && (
      observed.status === 'succeeded' || observed.status === 'failed' || observed.status === 'cancelled'
    )) {
      return;
    }
    throw new LearningSyncConflictError();
  } catch (error) {
    if (error instanceof LearningSyncConflictError || error instanceof LearningPersistenceError) throw error;
    throw new LearningPersistenceError();
  }
}

export interface LearningSyncRunRecord {
  readonly runId: number;
  readonly connectionId: number;
  readonly courseId: number | null;
  readonly trigger: LearningSyncTrigger;
  readonly status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly scannedCount: number;
  readonly changedCount: number;
  readonly removedCount: number;
  readonly eventCount: number;
  readonly errorCode: string | null;
}

export async function getLearningSyncRun(db: AppDb, rawRunId: number): Promise<LearningSyncRunRecord | null> {
  const runId = integer(rawRunId);
  try {
    const value = await db.prepare(`SELECT id AS run_id,connection_id,course_id,trigger_type,status,
      started_at,finished_at,scanned_count,changed_count,removed_count,event_count,error_code
      FROM learning_sync_runs WHERE id=?1`).bind(runId).first<Record<string, unknown>>();
    if (value === null) return null;
    const status = value.status;
    if (status !== 'running' && status !== 'succeeded' && status !== 'failed' && status !== 'cancelled') persistenceFailure();
    if (value.finished_at !== null && typeof value.finished_at !== 'string') persistenceFailure();
    if (value.error_code !== null && typeof value.error_code !== 'string') persistenceFailure();
    return Object.freeze({
      runId: integer(value.run_id), connectionId: integer(value.connection_id),
      courseId: value.course_id === null ? null : integer(value.course_id), trigger: trigger(value.trigger_type),
      status: status as LearningSyncRunRecord['status'],
      startedAt: timestamp(value.started_at), finishedAt: value.finished_at as string | null,
      scannedCount: integer(value.scanned_count, 0, LEARNING_LIMITS.maxSyncItems),
      changedCount: integer(value.changed_count, 0, LEARNING_LIMITS.maxSyncItems),
      removedCount: integer(value.removed_count, 0, LEARNING_LIMITS.maxSyncItems),
      eventCount: integer(value.event_count, 0, LEARNING_LIMITS.maxSyncItems),
      errorCode: value.error_code as string | null,
    });
  } catch (error) {
    if (error instanceof LearningPersistenceError) throw error;
    throw new LearningPersistenceError();
  }
}

export interface LearningEnrollmentRecord {
  readonly enrollmentId: number;
  readonly courseId: number;
  readonly connectionId: number;
  readonly personId: number;
  readonly externalUserId: string;
  readonly externalEnrollmentId: string;
  readonly role: 'student' | 'teacher' | 'observer';
  readonly state: 'active' | 'invited' | 'completed' | 'inactive';
}

export async function listLearningEnrollmentsForPerson(
  db: AppDb,
  rawInput: { readonly courseId: number; readonly personId: number },
): Promise<readonly LearningEnrollmentRecord[]> {
  const input = exact(rawInput, ['courseId', 'personId']);
  const courseId = integer(input.courseId);
  const personId = integer(input.personId);
  try {
    const result = await db.prepare(`SELECT e.id AS enrollment_id,e.course_id,e.connection_id,
      i.person_id,i.external_user_id,e.external_enrollment_id,e.role,e.state
      FROM learning_enrollments e JOIN learning_identity_links i
        ON i.id=e.identity_link_id AND i.connection_id=e.connection_id
      JOIN learning_courses c ON c.id=e.course_id AND c.connection_id=e.connection_id
      JOIN learning_programs lp ON lp.id=c.program_id
      JOIN learning_provider_connections pc ON pc.id=c.connection_id AND pc.provider=c.provider
      WHERE e.course_id=?1 AND i.person_id=?2 AND i.status='active'
        AND e.state='active' AND c.deleted_at IS NULL AND c.lifecycle_state='active'
        AND lp.status='active' AND lp.deleted_at IS NULL
        AND pc.status='active' AND pc.deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM people person WHERE person.id=i.person_id
          AND ${learningEligiblePersonSql('person', 'pc.campus_id')})
      ORDER BY e.id LIMIT 100`).bind(courseId, personId).all();
    return Object.freeze(resultRows(result, 100).map((row) => {
      const role = row.role;
      const state = row.state;
      if (role !== 'student' && role !== 'teacher' && role !== 'observer') persistenceFailure();
      if (state !== 'active' && state !== 'invited' && state !== 'completed' && state !== 'inactive') persistenceFailure();
      return Object.freeze({
        enrollmentId: integer(row.enrollment_id), courseId: integer(row.course_id),
        connectionId: integer(row.connection_id), personId: integer(row.person_id),
        externalUserId: externalId(row.external_user_id),
        externalEnrollmentId: externalId(row.external_enrollment_id),
        role: role as LearningEnrollmentRecord['role'],
        state: state as LearningEnrollmentRecord['state'],
      });
    }));
  } catch (error) {
    if (error instanceof LearningPersistenceError) throw error;
    throw new LearningPersistenceError();
  }
}

/**
 * Nobody keeps access to a course that is not mapped. Used while a course is unmapped, after it was
 * marked, and while one is mapped again, before the mark is taken away: the next synchronization
 * then decides who belongs to it.
 */
export function endUnmappedLearningEnrollments(
  db: AppDb,
  input: {
    readonly connectionId: number; readonly externalCourseId: string;
    readonly revision: number; readonly marker: string;
  },
): AppStatement {
  return db.prepare(`UPDATE learning_enrollments SET state='inactive',updated_at=datetime('now')
    WHERE state<>'inactive' AND course_id IN (SELECT course.id FROM learning_courses course
      WHERE course.connection_id=?1 AND course.external_course_id=?2 AND course.deleted_at IS NOT NULL)
      AND EXISTS (SELECT 1 FROM learning_provider_connections connection
        WHERE connection.id=?1 AND connection.revision=?3 AND connection.operation_marker=?4)`)
    .bind(input.connectionId, input.externalCourseId, input.revision, input.marker);
}

export interface LostLearningCourse {
  readonly externalCourseId: string;
  readonly displayName: string;
}

/** Mapped courses that the provider did not list: deleted there, or closed to the connected account. */
export async function lostLearningCourses(
  db: AppDb,
  connectionId: number,
  listed: ReadonlySet<string>,
): Promise<readonly LostLearningCourse[]> {
  const { results } = await db.prepare(`SELECT external_course_id,display_name FROM learning_courses
    WHERE connection_id=?1 AND deleted_at IS NULL ORDER BY display_name,id LIMIT 1000`)
    .bind(connectionId).all<Record<string, unknown>>();
  return Object.freeze(results.filter((row) => !listed.has(String(row.external_course_id))).map((row) => Object.freeze({
    externalCourseId: String(row.external_course_id), displayName: String(row.display_name),
  })));
}
