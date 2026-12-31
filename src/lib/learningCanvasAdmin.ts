import type { AppDb, AppStatement } from './appDb';
import {
  LearningCanvasAuthConflictError,
  loadCanvasCredential,
  loadCanvasCredentialForAdmin,
  refreshCanvasAccessToken,
  rotateCanvasCredential,
} from './learningCanvasAuth';
import { commitCanvasDisconnect, recoverCanvasDisconnectCleanup } from './learningCanvasCleanup';
import { createCanvasProvider, fetchCanvasAuthoritativeCourse } from './learningCanvasProvider';
import type { LearningCredentialKeyRing } from './learningCredentials';
import { getLearningConnection, type LearningConnectionRecord } from './learningConnectionDb';
import {
  endUnmappedLearningEnrollments,
  lostLearningCourses,
  type LostLearningCourse,
  type LearningMappedCourseRecord,
  type LearningProgramRecord,
} from './learningDb';
import {
  LEARNING_LIMITS,
  LearningProviderError,
  learningValidation,
  type LearningConnectionUrlPolicy,
  type LearningCourse,
  type LearningErrorCode,
} from './learningModel';
import {
  invokeLearningProvider,
  type LearningOperationContext,
  type LearningProviderPage,
} from './learningProvider';
import { requireAllowedCanvasOrigin } from './learningCanvasOrigins';
import { CANVAS_LIVE_EVENTS_JWKS_URL } from './learningProviderUrls';

const MAX_ADMIN_COURSES = 1_000;
const REFRESH_SKEW_MS = 5 * 60 * 1_000;
type AdminFetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export class LearningCanvasAdminError extends Error {
  readonly code = 'learning_canvas_admin_failed' as const;
  constructor() { super('learning_canvas_admin_failed'); this.name = 'LearningCanvasAdminError'; }
}

export class LearningCanvasAdminConflictError extends Error {
  readonly code = 'learning_canvas_admin_conflict' as const;
  constructor() { super('learning_canvas_admin_conflict'); this.name = 'LearningCanvasAdminConflictError'; }
}

const invalid = (): never => { throw new LearningCanvasAdminError(); };

interface CanvasAdminEnvironment {
  readonly connectionId: number;
  readonly allowedOrigins: readonly string[];
  readonly clientId: string;
  readonly clientSecret: string;
  readonly keyRing: LearningCredentialKeyRing;
  readonly fetcher: AdminFetcher;
  readonly signal: AbortSignal;
  readonly now: () => number;
}

function integer(value: unknown, minimum = 1): number {
  try { return learningValidation.integer(value, minimum, LEARNING_LIMITS.databaseInteger); } catch { return invalid(); }
}

function externalId(value: unknown): string {
  try { return learningValidation.externalId(value); } catch { return invalid(); }
}

function environment(value: CanvasAdminEnvironment): CanvasAdminEnvironment {
  let row: Record<string, unknown>;
  try {
    row = learningValidation.exactRecord(value, [
      'connectionId', 'allowedOrigins', 'clientId', 'clientSecret', 'keyRing', 'fetcher', 'signal', 'now',
    ]);
  } catch { return invalid(); }
  if (
    typeof row.clientId !== 'string' || row.clientId.length < 1
    || typeof row.clientSecret !== 'string' || row.clientSecret.length < 1
    || typeof row.fetcher !== 'function'
    || !(row.signal instanceof AbortSignal)
    || typeof row.now !== 'function'
  ) invalid();
  if (!Array.isArray(row.allowedOrigins) || !Object.isFrozen(row.allowedOrigins)) invalid();
  return Object.freeze({
    connectionId: integer(row.connectionId),
    allowedOrigins: row.allowedOrigins as readonly string[],
    clientId: row.clientId as string,
    clientSecret: row.clientSecret as string,
    keyRing: row.keyRing as LearningCredentialKeyRing,
    fetcher: row.fetcher as AdminFetcher,
    signal: row.signal as AbortSignal,
    now: row.now as () => number,
  });
}

function epoch(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) invalid();
  return value as number;
}

function urlPolicy(connectionId: number, baseUrl: string): LearningConnectionUrlPolicy {
  return Object.freeze({
    connectionId, provider: 'canvas', baseUrl,
    providerLaunchOrigins: Object.freeze([baseUrl]),
    providerFileOrigins: Object.freeze([baseUrl]),
    externalLinkOrigins: Object.freeze([baseUrl]),
  });
}

function operation(
  connectionId: number,
  nowEpochMs: number,
  externalCourseId: string | null,
  signal: AbortSignal,
): LearningOperationContext {
  return Object.freeze({
    scope: Object.freeze({
      connectionId, provider: 'canvas' as const, externalCourseId,
      externalActivityId: null, externalEnrollmentId: null,
    }),
    startedAt: new Date(nowEpochMs).toISOString(),
    deadlineAt: new Date(nowEpochMs + 30_000).toISOString(),
    maxPages: 20,
    maxItems: MAX_ADMIN_COURSES,
    maxRawBytes: LEARNING_LIMITS.maxSyncBytes,
    maxNormalizedBytes: LEARNING_LIMITS.maxSyncBytes,
    maxUniqueKeyBytes: LEARNING_LIMITS.maxSyncBytes,
    signal,
  });
}

async function providerContext(db: AppDb, rawInput: CanvasAdminEnvironment, allowError = false) {
  const input = environment(rawInput);
  if (input.signal.aborted) invalid();
  const nowEpochMs = epoch(input.now());
  const connection = (await getLearningConnection(db, input.connectionId, { includeDeleted: false })) ?? invalid();
  if (
    connection.provider !== 'canvas'
    || (connection.status !== 'active' && (!allowError || connection.status !== 'error'))
  ) invalid();
  let loaded = allowError
    ? await loadCanvasCredentialForAdmin(db, { connectionId: input.connectionId, keyRing: input.keyRing })
    : await loadCanvasCredential(db, { connectionId: input.connectionId, keyRing: input.keyRing });
  requireAllowedCanvasOrigin(loaded.baseUrl, input.allowedOrigins);
  if (Date.parse(loaded.credential.accessTokenExpiresAt) <= nowEpochMs + REFRESH_SKEW_MS) {
    const credential = await refreshCanvasAccessToken({
      baseUrl: loaded.baseUrl,
      clientId: input.clientId,
      clientSecret: input.clientSecret,
      refreshToken: loaded.credential.refreshToken,
      fetcher: input.fetcher,
      signal: input.signal,
      nowEpochMs,
    });
    try {
      const rotated = await rotateCanvasCredential(db, {
        connectionId: input.connectionId, expectedRevision: loaded.revision,
        credential, keyRing: input.keyRing, nowEpochMs,
        allowErrorStatus: connection.status === 'error',
      });
      loaded = Object.freeze({ ...loaded, revision: rotated.revision, credential });
    } catch (error) {
      if (!(error instanceof LearningCanvasAuthConflictError)) throw error;
      loaded = allowError
        ? await loadCanvasCredentialForAdmin(db, {
          connectionId: input.connectionId, keyRing: input.keyRing,
        })
        : await loadCanvasCredential(db, {
          connectionId: input.connectionId, keyRing: input.keyRing,
        });
      if (Date.parse(loaded.credential.accessTokenExpiresAt) <= epoch(input.now())) invalid();
    }
  }
  const policy = urlPolicy(input.connectionId, loaded.baseUrl);
  return Object.freeze({
    input, connection, loaded, policy, nowEpochMs,
    provider: createCanvasProvider({
      connectionId: input.connectionId,
      baseUrl: loaded.baseUrl,
      accessToken: loaded.credential.accessToken,
      urlPolicy: policy,
      fetcher: input.fetcher,
      now: input.now,
    }),
  });
}

/** The current access token for a live, staff-only roster read. Never return it to a browser. */
export async function getCanvasRosterAccess(
  db: AppDb,
  rawInput: CanvasAdminEnvironment,
): Promise<{ readonly baseUrl: string; readonly accessToken: string }> {
  const { loaded } = await providerContext(db, rawInput);
  return Object.freeze({ baseUrl: loaded.baseUrl, accessToken: loaded.credential.accessToken });
}

/** Only programs of the connection's own campus: a course cannot be mapped to any other. */
async function activePrograms(db: AppDb, connectionId: number): Promise<readonly LearningProgramRecord[]> {
  const result = await db.prepare(`SELECT program.id AS program_id,program.slug,program.display_name,program.status
    FROM learning_programs program
    JOIN learning_provider_connections connection ON connection.id=?1 AND connection.campus_id=program.campus_id
    WHERE program.status='active' AND program.deleted_at IS NULL
    ORDER BY program.display_name,program.id LIMIT 100`).bind(connectionId).all<Record<string, unknown>>();
  if (!result || !Array.isArray(result.results) || result.results.length > 100) invalid();
  return Object.freeze(result.results.map((row) => Object.freeze({
    programId: integer(row.program_id),
    slug: learningValidation.boundedString(row.slug, 1, 64),
    displayName: learningValidation.boundedString(row.display_name, 1, 200),
    status: row.status === 'active' ? 'active' as const : invalid(),
  })));
}

export type CanvasHealthResult =
  | { readonly ok: true; readonly errorCode: null; readonly connectionRevision: number }
  | { readonly ok: false; readonly errorCode: LearningErrorCode; readonly connectionRevision: number | null };

export async function checkCanvasConnectionHealth(
  db: AppDb,
  rawInput: CanvasAdminEnvironment,
): Promise<CanvasHealthResult> {
  let connectionRevision: number | null = null;
  try {
    const context = await providerContext(db, rawInput, true);
    connectionRevision = context.loaded.revision;
    await invokeLearningProvider(context.provider, {
      method: 'healthCheck',
      request: {
        subject: { connectionId: context.input.connectionId, provider: 'canvas' },
        operation: operation(context.input.connectionId, context.nowEpochMs, null, context.input.signal),
      },
      now: context.input.now,
    });
    return Object.freeze({ ok: true, errorCode: null, connectionRevision });
  } catch (error) {
    return Object.freeze({
      ok: false,
      errorCode: error instanceof LearningProviderError ? error.code : 'authentication_required',
      connectionRevision,
    });
  }
}

export interface CanvasCourseOption {
  readonly course: LearningCourse;
  readonly mappedProgramId: number | null;
}

export async function listCanvasCourseOptions(db: AppDb, rawInput: CanvasAdminEnvironment): Promise<{
  readonly programs: readonly LearningProgramRecord[];
  readonly courses: readonly CanvasCourseOption[];
  /** How many classes the provider listed in a way that cannot be read. */
  readonly unreadableCourses: number;
  readonly lostCourses: readonly LostLearningCourse[];
  readonly connectionRevision: number;
}> {
  try {
    const context = await providerContext(db, rawInput);
    const programs = await activePrograms(db, context.input.connectionId);
    const mappedRows = await db.prepare(`SELECT external_course_id,program_id FROM learning_courses
      WHERE connection_id=?1 AND provider='canvas' AND deleted_at IS NULL
      ORDER BY external_course_id LIMIT 1000`).bind(context.input.connectionId).all<Record<string, unknown>>();
    if (!mappedRows || !Array.isArray(mappedRows.results)) invalid();
    const mapped = new Map(mappedRows.results.map((row) => [externalId(row.external_course_id), integer(row.program_id)]));
    const courses: LearningCourse[] = [];
    let pageToken: string | null = null;
    for (let pageNumber = 1; pageNumber <= 20; pageNumber += 1) {
      const page: LearningProviderPage<LearningCourse> = await invokeLearningProvider(context.provider, {
        method: 'listCourses',
        request: {
          subject: { connectionId: context.input.connectionId, provider: 'canvas' },
          page: { pageSize: 100, pageNumber, pageToken },
          operation: operation(context.input.connectionId, context.nowEpochMs, null, context.input.signal),
        },
        urlPolicy: context.policy,
        now: context.input.now,
      });
      courses.push(...page.items);
      if (courses.length > MAX_ADMIN_COURSES) invalid();
      pageToken = page.nextPageToken;
      if (pageToken === null) break;
      if (pageNumber === 20) invalid();
    }
    // A mapped class that the provider no longer lists can still be unmapped here.
    const listed = new Set(courses.map((course) => course.externalCourseId));
    const lost = await lostLearningCourses(db, context.input.connectionId, listed);
    return Object.freeze({
      programs,
      unreadableCourses: context.provider.leftOut?.skippedCount ?? 0,
      lostCourses: lost,
      connectionRevision: context.loaded.revision,
      courses: Object.freeze(courses.map((course) => Object.freeze({
        course, mappedProgramId: mapped.get(course.externalCourseId) ?? null,
      }))),
    });
  } catch (error) {
    if (error instanceof LearningCanvasAdminError) throw error;
    return invalid();
  }
}

function resultRows(value: unknown): readonly Record<string, unknown>[] {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { results?: unknown }).results)) invalid();
  return (value as { results: Record<string, unknown>[] }).results;
}

export async function mapSelectedCanvasCourse(
  db: AppDb,
  rawInput: CanvasAdminEnvironment & {
    readonly externalCourseId: string;
    readonly programId: number;
    readonly actorPersonId: number;
    readonly expectedRevision: number;
  },
): Promise<LearningMappedCourseRecord & { readonly connectionRevision: number }> {
  const input = environment({
    connectionId: rawInput.connectionId, allowedOrigins: rawInput.allowedOrigins, clientId: rawInput.clientId,
    clientSecret: rawInput.clientSecret, keyRing: rawInput.keyRing,
    fetcher: rawInput.fetcher, signal: rawInput.signal, now: rawInput.now,
  });
  const externalCourseId = externalId(rawInput.externalCourseId);
  const programId = integer(rawInput.programId);
  const actorPersonId = integer(rawInput.actorPersonId);
  const expectedRevision = integer(rawInput.expectedRevision, 0);
  const context = await providerContext(db, input);
  if (context.loaded.revision !== expectedRevision) throw new LearningCanvasAdminConflictError();
  const authoritative = await fetchCanvasAuthoritativeCourse({
    connectionId: input.connectionId,
    baseUrl: context.loaded.baseUrl,
    accessToken: context.loaded.credential.accessToken,
    urlPolicy: context.policy,
    fetcher: input.fetcher,
    now: input.now,
  }, {
    externalCourseId,
    operation: operation(input.connectionId, context.nowEpochMs, externalCourseId, input.signal),
  });
  const { course, rootAccountId } = authoritative;
  const configuredRoots = resultRows(await db.prepare(`SELECT root_account_id
    FROM learning_canvas_webhook_configs WHERE connection_id=?1 LIMIT 2`)
    .bind(input.connectionId).all<Record<string, unknown>>());
  if (configuredRoots.length > 1) invalid();
  if (configuredRoots.length === 1 && externalId(configuredRoots[0].root_account_id) !== rootAccountId) {
    throw new LearningCanvasAdminConflictError();
  }
  const marker = crypto.randomUUID();
  const nextRevision = expectedRevision + 1;
  const statements: AppStatement[] = [
    db.prepare(`UPDATE learning_provider_connections SET operation_marker=?1,
      operation_expires_at=?2,revision=revision+1,updated_by_person_id=?3,updated_at=datetime('now')
      WHERE id=?4 AND provider='canvas' AND status='active' AND revision=?5
        AND deleted_at IS NULL AND operation_marker IS NULL
        AND EXISTS (SELECT 1 FROM learning_programs p WHERE p.id=?6 AND p.status='active'
          AND p.deleted_at IS NULL AND p.campus_id=learning_provider_connections.campus_id)
        AND NOT EXISTS (SELECT 1 FROM learning_canvas_webhook_configs w
          WHERE w.connection_id=?4 AND w.root_account_id<>?7)`)
      .bind(
        marker, new Date(context.nowEpochMs + 30_000).toISOString(), actorPersonId, input.connectionId,
        expectedRevision, programId, rootAccountId,
      ),
    endUnmappedLearningEnrollments(db, {
      connectionId: input.connectionId, externalCourseId, revision: nextRevision, marker,
    }),
    db.prepare(`INSERT INTO learning_courses
      (campus_id,program_id,connection_id,provider,external_course_id,display_name,launch_url,lifecycle_state,
       provider_updated_at,last_synced_at,created_at,updated_at)
      SELECT c.campus_id,?1,c.id,'canvas',?2,?3,?4,?5,?6,NULL,datetime('now'),datetime('now')
      FROM learning_provider_connections c JOIN learning_programs p ON p.id=?1
      WHERE c.id=?7 AND c.provider='canvas' AND c.revision=?8 AND c.operation_marker=?9
        AND p.status='active' AND p.deleted_at IS NULL AND p.campus_id=c.campus_id
      ON CONFLICT(connection_id,external_course_id) DO UPDATE SET
        program_id=excluded.program_id,display_name=excluded.display_name,launch_url=excluded.launch_url,
        lifecycle_state=excluded.lifecycle_state,provider_updated_at=excluded.provider_updated_at,
        deleted_at=NULL,updated_at=datetime('now')
      RETURNING id AS course_id,program_id,connection_id,provider,external_course_id,
        display_name,lifecycle_state,last_synced_at`)
      .bind(
        programId, externalCourseId, course.displayName, course.launchUrl, course.lifecycleState,
        course.providerUpdatedAt, input.connectionId, nextRevision, marker,
      ),
    db.prepare(`INSERT INTO learning_canvas_webhook_configs
      (campus_id,connection_id,root_account_id,verification_mode,jwk_set_url,status,updated_at)
      SELECT campus_id,id,?1,'instructure_jwt',
        '${CANVAS_LIVE_EVENTS_JWKS_URL}','active',datetime('now')
      FROM learning_provider_connections WHERE id=?2 AND revision=?3 AND operation_marker=?4
      ON CONFLICT(connection_id) DO UPDATE SET campus_id=excluded.campus_id,root_account_id=excluded.root_account_id,
        status='active',updated_at=datetime('now')
      WHERE learning_canvas_webhook_configs.root_account_id=excluded.root_account_id
      RETURNING connection_id`)
      .bind(rootAccountId, input.connectionId, nextRevision, marker),
    db.prepare(`UPDATE learning_provider_connections SET operation_marker=NULL,
      operation_expires_at=NULL,updated_at=datetime('now')
      WHERE id=?1 AND revision=?2 AND operation_marker=?3
        AND EXISTS (SELECT 1 FROM learning_canvas_webhook_configs w
          WHERE w.connection_id=?1 AND w.root_account_id=?4)
      RETURNING id AS connection_id,revision`)
      .bind(input.connectionId, nextRevision, marker, rootAccountId),
  ];
  try {
    const results = await db.batch(statements);
    const mappedRows = resultRows(results[2]);
    const connectionRows = resultRows(results[4]);
    if (
      mappedRows.length !== 1
      || resultRows(results[3]).length !== 1
      || connectionRows.length !== 1
    ) throw new LearningCanvasAdminConflictError();
    const row = mappedRows[0];
    return Object.freeze({
      courseId: integer(row.course_id), programId: integer(row.program_id),
      connectionId: integer(row.connection_id), provider: 'canvas',
      externalCourseId: externalId(row.external_course_id),
      displayName: learningValidation.boundedString(row.display_name, 1, LEARNING_LIMITS.courseDisplayNameBytes),
      lifecycleState: row.lifecycle_state === 'active' || row.lifecycle_state === 'archived' || row.lifecycle_state === 'deleted'
        ? row.lifecycle_state : invalid(),
      lastSyncedAt: row.last_synced_at === null ? null : learningValidation.timestamp(row.last_synced_at),
      connectionRevision: integer(connectionRows[0]?.revision),
    });
  } catch (error) {
    if (error instanceof LearningCanvasAdminConflictError) throw error;
    return invalid();
  }
}

export async function unmapSelectedCanvasCourse(
  db: AppDb,
  rawInput: CanvasAdminEnvironment & {
    readonly externalCourseId: string;
    readonly actorPersonId: number;
    readonly expectedRevision: number;
  },
): Promise<{ readonly connectionId: number; readonly connectionRevision: number }> {
  const input = environment({
    connectionId: rawInput.connectionId, allowedOrigins: rawInput.allowedOrigins, clientId: rawInput.clientId,
    clientSecret: rawInput.clientSecret, keyRing: rawInput.keyRing,
    fetcher: rawInput.fetcher, signal: rawInput.signal, now: rawInput.now,
  });
  const externalCourseId = externalId(rawInput.externalCourseId);
  const actorPersonId = integer(rawInput.actorPersonId);
  const expectedRevision = integer(rawInput.expectedRevision, 0);
  const nowEpochMs = epoch(input.now());
  const marker = crypto.randomUUID();
  const nextRevision = expectedRevision + 1;
  try {
    const results = await db.batch([
      db.prepare(`UPDATE learning_provider_connections SET operation_marker=?1,
        operation_expires_at=?2,revision=revision+1,updated_by_person_id=?3,updated_at=datetime('now')
        WHERE id=?4 AND provider='canvas' AND status='active' AND revision=?5
          AND deleted_at IS NULL AND operation_marker IS NULL`)
        .bind(marker, new Date(nowEpochMs + 30_000).toISOString(), actorPersonId, input.connectionId, expectedRevision),
      // The history of its synchronizations refers to the course, so it is marked instead of deleted.
      db.prepare(`UPDATE learning_courses SET lifecycle_state='deleted',deleted_at=datetime('now'),
        updated_at=datetime('now')
        WHERE connection_id=?1 AND provider='canvas' AND external_course_id=?2 AND deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM learning_provider_connections c
          WHERE c.id=?1 AND c.revision=?3 AND c.operation_marker=?4)
        RETURNING id AS course_id`)
        .bind(input.connectionId, externalCourseId, nextRevision, marker),
      endUnmappedLearningEnrollments(db, {
        connectionId: input.connectionId, externalCourseId, revision: nextRevision, marker,
      }),
      db.prepare(`UPDATE learning_provider_connections SET operation_marker=NULL,
        operation_expires_at=NULL,updated_at=datetime('now')
        WHERE id=?1 AND revision=?2 AND operation_marker=?3
        RETURNING id AS connection_id,revision`)
        .bind(input.connectionId, nextRevision, marker),
    ]);
    if (resultRows(results[1]).length !== 1 || resultRows(results[3]).length !== 1) {
      throw new LearningCanvasAdminConflictError();
    }
    return Object.freeze({ connectionId: input.connectionId, connectionRevision: nextRevision });
  } catch (error) {
    if (error instanceof LearningCanvasAdminConflictError) throw error;
    return invalid();
  }
}

export async function disconnectCanvasConnection(
  db: AppDb,
  rawInput: CanvasAdminEnvironment & {
    readonly expectedRevision: number;
    readonly actorPersonId: number;
  },
): Promise<LearningConnectionRecord> {
  const input = environment({
    connectionId: rawInput.connectionId, allowedOrigins: rawInput.allowedOrigins, clientId: rawInput.clientId,
    clientSecret: rawInput.clientSecret, keyRing: rawInput.keyRing,
    fetcher: rawInput.fetcher, signal: rawInput.signal, now: rawInput.now,
  });
  const expectedRevision = integer(rawInput.expectedRevision, 0);
  const actorPersonId = integer(rawInput.actorPersonId);
  const connection = (await getLearningConnection(db, input.connectionId, { includeDeleted: false })) ?? invalid();
  if (
    connection.provider !== 'canvas' || connection.revision !== expectedRevision
    || (connection.status !== 'active' && connection.status !== 'error')
  ) throw new LearningCanvasAdminConflictError();
  const baseUrl = requireAllowedCanvasOrigin(connection.baseUrl, input.allowedOrigins);
  void baseUrl;
  await commitCanvasDisconnect(db, {
    connectionId: input.connectionId, expectedRevision, actorPersonId, nowEpochMs: epoch(input.now()),
  });
  try {
    await recoverCanvasDisconnectCleanup(db, {
      connectionId: input.connectionId, clientId: input.clientId, clientSecret: input.clientSecret,
      allowedOrigins: input.allowedOrigins, keyRing: input.keyRing, fetcher: input.fetcher,
      signal: input.signal, now: input.now,
    });
  } catch { /* the durable outbox remains available to the scheduled recovery pass */ }
  const disconnected = (await getLearningConnection(db, input.connectionId, { includeDeleted: true })) ?? invalid();
  if (disconnected.status !== 'disabled' || disconnected.revision !== expectedRevision + 1) invalid();
  return disconnected;
}
