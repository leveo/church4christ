import {
  LEARNING_LIMITS,
  LearningProviderError,
  aggregateCanvasEnrollmentRecords,
  learningSyntheticEnrollmentId,
  learningValidation,
  normalizeCanvasBaseUrl,
  normalizeLearningActivity,
  normalizeLearningCourse,
  normalizeLearningLaunchUrl,
  normalizeLearningProviderSubmission,
  type LearningActivity,
  type CanvasEnrollmentRecord,
  type LearningConnectionUrlPolicy,
  type LearningCourse,
  type LearningLaunchContract,
  type LearningErrorCode,
  type LearningProviderEnrollment,
  type LearningProviderSubmission,
} from './learningModel';
import { LearningLeftOut, learningLabel, readable } from './learningLeftOut';
import {
  readAndNormalizeLearningPage,
  normalizeLearningSyncCourseRequest,
  type LearningBuildLaunchRequest,
  type LearningHealthRequest,
  type LearningListCoursesRequest,
  type LearningNormalizeNotificationRequest,
  type LearningOperationContext,
  type LearningProvider,
  type LearningProviderHealth,
  type LearningProviderNotification,
  type LearningSyncActivitiesRequest,
  type LearningSyncCourseRequest,
  type LearningSyncEnrollmentsRequest,
  type LearningSyncResourcesRequest,
  type LearningSyncSubmissionsRequest,
} from './learningProvider';

export const CANVAS_REQUIRED_SCOPES = Object.freeze([
  'url:GET|/api/v1/courses',
  'url:GET|/api/v1/courses/:id',
  'url:GET|/api/v1/courses/:course_id/enrollments',
  'url:GET|/api/v1/courses/:course_id/assignments',
  'url:GET|/api/v1/courses/:course_id/quizzes',
  'url:GET|/api/v1/courses/:course_id/students/submissions',
] as const);

/**
 * The permissions asked for before submissions were read per course. A stored authorization with
 * this list stays readable, so it can be refreshed, disconnected and revoked. Canvas answers its
 * first course-wide read with 401 when the key enforces scopes, which asks staff to authorize again.
 */
export const CANVAS_EARLIER_SCOPES = Object.freeze([
  'url:GET|/api/v1/courses',
  'url:GET|/api/v1/courses/:id',
  'url:GET|/api/v1/courses/:course_id/enrollments',
  'url:GET|/api/v1/courses/:course_id/modules',
  'url:GET|/api/v1/courses/:course_id/modules/:module_id/items',
  'url:GET|/api/v1/courses/:course_id/modules/:module_id/items/:id',
  'url:GET|/api/v1/courses/:course_id/pages/:url_or_id',
  'url:GET|/api/v1/files/:id',
  'url:GET|/api/v1/courses/:course_id/assignments',
  'url:GET|/api/v1/courses/:course_id/quizzes',
  'url:GET|/api/v1/courses/:course_id/assignments/:assignment_id/submissions',
] as const);

export interface CanvasProviderDependencies {
  readonly connectionId: number;
  readonly baseUrl: string;
  readonly accessToken: string;
  readonly urlPolicy: LearningConnectionUrlPolicy;
  readonly fetcher: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  readonly now: () => number;
  /**
   * The accounts linked to a person here. Rows about anyone else are dropped before they are
   * checked, so a classmate nobody linked can neither stop a class nor be counted.
   */
  readonly linkedUserIds?: ReadonlySet<string>;
}

export interface CanvasAuthoritativeCourse {
  readonly course: LearningCourse;
  readonly rootAccountId: string;
}

const REQUEST_TIMEOUT_MS = 10_000;
const utf8 = new TextEncoder();

function failure(
  code: LearningErrorCode,
  httpStatus: number | null = null,
  retryAfterSeconds: number | null = null,
): LearningProviderError {
  return new LearningProviderError({ code, provider: 'canvas', httpStatus, retryAfterSeconds });
}

function data(value: unknown): Record<string, unknown> {
  return learningValidation.dataRecord(value);
}

function string(value: unknown, maximum: number = LEARNING_LIMITS.externalIdBytes): string {
  return learningValidation.boundedString(value, 1, maximum);
}

function externalId(value: unknown): string {
  if (typeof value === 'number') {
    return String(learningValidation.integer(value, 1, Number.MAX_SAFE_INTEGER));
  }
  return learningValidation.externalId(value);
}

function nullableTimestamp(value: unknown): string | null {
  return value === null || value === undefined ? null : learningValidation.timestamp(value);
}

function retryAfter(response: Response): number | null {
  const raw = response.headers.get('Retry-After');
  if (raw === null) return null;
  if (/^(?:0|[1-9]\d*)$/u.test(raw)) {
    const seconds = Number(raw);
    return Number.isSafeInteger(seconds) && seconds <= LEARNING_LIMITS.maxRetryAfterSeconds ? seconds : null;
  }
  return null;
}

function cancelBody(response: Response): void {
  if (response.body === null) return;
  try { void response.body.cancel().catch(() => undefined); } catch { /* best effort */ }
}

/**
 * Canvas answers 401 for two different things and marks only a refused access token with a
 * WWW-Authenticate header. Without it the sign-in is good and a permission is missing.
 */
export function canvasRefusal(response: Response): 'authentication_required' | 'permission_denied' {
  return response.headers.has('WWW-Authenticate') ? 'authentication_required' : 'permission_denied';
}

function successful(response: unknown): Response {
  if (!(response instanceof Response)) throw failure('provider_unavailable');
  if (response.status >= 200 && response.status < 300) return response;
  const status = response.status;
  cancelBody(response);
  if (status === 400) throw failure('invalid_request', status);
  if (status === 401) throw failure(canvasRefusal(response), status);
  if (status === 403) throw failure('permission_denied', status);
  if (status === 404) throw failure('not_found', status);
  if (status === 409) throw failure('conflict', status);
  if (status === 429) throw failure('rate_limited', status, retryAfter(response));
  if (status >= 500 || (status >= 300 && status < 400)) throw failure('provider_unavailable', status);
  throw failure('invalid_request', status);
}

interface BoundedCanvasResponse {
  readonly response: Response;
  readonly deadlineAt: number;
}

function requestDeadline(operation: LearningOperationContext, now: () => number): {
  readonly remaining: number;
  readonly deadlineAt: number;
} {
  const current = now();
  const deadlineAt = Math.min(Date.parse(operation.deadlineAt), current + REQUEST_TIMEOUT_MS);
  const remaining = deadlineAt - current;
  if (!Number.isSafeInteger(current) || current < 0 || !Number.isFinite(remaining) || remaining <= 0) {
    throw failure('timeout');
  }
  return Object.freeze({ remaining, deadlineAt });
}

function boundedRequest(
  dependencies: CanvasProviderDependencies,
  baseUrl: string,
  url: URL,
  operation: LearningOperationContext,
): Promise<BoundedCanvasResponse> {
  if (
    url.origin !== baseUrl
    || url.protocol !== 'https:'
    || url.username !== ''
    || url.password !== ''
    || url.hash !== ''
    || !url.pathname.startsWith('/api/v1/')
    || url.searchParams.has('access_token')
  ) throw failure('invalid_request');
  if (operation.signal.aborted) return Promise.reject(failure('cancelled'));
  const deadline = requestDeadline(operation, dependencies.now);
  // Called on its own: the runtime's fetch refuses to run as a method of another object.
  const { fetcher } = dependencies;
  const controller = new AbortController();
  return new Promise<BoundedCanvasResponse>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      operation.signal.removeEventListener('abort', abort);
    };
    const finishFailure = (code: 'cancelled' | 'timeout'): void => {
      controller.abort();
      if (settled) { cleanup(); return; }
      settled = true;
      cleanup();
      reject(failure(code));
    };
    const abort = (): void => finishFailure('cancelled');
    const timer = setTimeout(() => finishFailure('timeout'), deadline.remaining);
    operation.signal.addEventListener('abort', abort, { once: true });
    let pending: Promise<Response>;
    try {
      pending = Promise.resolve(fetcher(url, {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: `Bearer ${dependencies.accessToken}` },
        redirect: 'manual',
        signal: controller.signal,
      }));
    } catch {
      settled = true;
      cleanup();
      reject(failure('provider_unavailable'));
      return;
    }
    pending.then((response) => {
      if (settled) {
        if (response instanceof Response) cancelBody(response);
        return;
      }
      settled = true;
      try {
        resolve(Object.freeze({ response: successful(response), deadlineAt: deadline.deadlineAt }));
      } catch (error) { cleanup(); reject(error); }
    }, () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(failure(operation.signal.aborted ? 'cancelled' : 'provider_unavailable'));
    });
  });
}

async function guardedRead(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  operation: LearningOperationContext,
  now: () => number,
  absoluteDeadlineAt?: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (operation.signal.aborted) throw failure('cancelled');
  const deadlineAt = absoluteDeadlineAt === undefined
    ? Date.parse(operation.deadlineAt)
    : Math.min(Date.parse(operation.deadlineAt), absoluteDeadlineAt);
  const remaining = deadlineAt - now();
  if (!Number.isFinite(remaining) || remaining <= 0) throw failure('timeout');
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      operation.signal.removeEventListener('abort', abort);
    };
    const finish = (run: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      run();
    };
    const abort = (): void => finish(() => reject(failure('cancelled')));
    const timer = setTimeout(() => finish(() => reject(failure('timeout'))), remaining);
    operation.signal.addEventListener('abort', abort, { once: true });
    reader.read().then(
      (result) => finish(() => resolve(result)),
      () => finish(() => reject(failure('malformed_response'))),
    );
  });
}

async function readBoundedJson(
  response: Response,
  operation: LearningOperationContext,
  now: () => number,
  absoluteDeadlineAt?: number,
): Promise<unknown> {
  if (response.body === null) throw failure('malformed_response');
  const limit = Math.min(operation.maxRawBytes, LEARNING_LIMITS.maxPageBytes);
  const declared = response.headers.get('Content-Length');
  if (declared !== null) {
    if (!/^(?:0|[1-9]\d*)$/u.test(declared)) throw failure('malformed_response');
    const length = Number(declared);
    if (!Number.isSafeInteger(length)) throw failure('malformed_response');
    if (length > limit) { cancelBody(response); throw failure('response_too_large'); }
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await guardedRead(reader, operation, now, absoluteDeadlineAt);
      if (part.done) break;
      if (!(part.value instanceof Uint8Array)) throw failure('malformed_response');
      total += part.value.byteLength;
      if (total > limit) throw failure('response_too_large');
      chunks.push(part.value);
    }
  } catch (error) {
    try { void reader.cancel().catch(() => undefined); } catch { /* best effort */ }
    throw error;
  }
  if (declared !== null && Number(declared) !== total) throw failure('malformed_response');
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown; }
  catch { throw failure('malformed_response'); }
}

function endpoint(baseUrl: string, path: string): URL {
  const url = new URL(path, baseUrl);
  if (url.origin !== baseUrl) learningValidation.invalid();
  return url;
}

function pageUrl(
  baseUrl: string,
  path: string,
  pageSize: number,
  pageToken: string | null,
): URL {
  if (pageToken !== null) return validateOpaquePageUrl(pageToken, baseUrl, path);
  const url = endpoint(baseUrl, path);
  url.searchParams.set('per_page', String(pageSize));
  return url;
}

function validateOpaquePageUrl(value: string, baseUrl: string, exactPath: string): URL {
  if (utf8.encode(value).byteLength > LEARNING_LIMITS.paginationTokenBytes) throw failure('pagination_limit');
  let url: URL;
  try { url = new URL(value); } catch { throw failure('malformed_response'); }
  if (
    url.origin !== baseUrl
    || url.pathname !== exactPath
    || url.protocol !== 'https:'
    || url.username !== ''
    || url.password !== ''
    || url.hash !== ''
    || url.searchParams.has('access_token')
  ) throw failure('malformed_response');
  return url;
}

function nextLink(response: Response, baseUrl: string, exactPath: string): string | null {
  const raw = response.headers.get('Link');
  if (raw === null || raw.trim() === '') return null;
  if (utf8.encode(raw).byteLength > 8_192) throw failure('malformed_response');
  const matches = [...raw.matchAll(/<([^<>]+)>\s*;\s*rel=(?:"next"|next)(?=\s*[,;]|\s*$)/giu)];
  if (matches.length === 0) return null;
  if (matches.length !== 1 || typeof matches[0]?.[1] !== 'string') throw failure('malformed_response');
  const normalized = validateOpaquePageUrl(matches[0][1], baseUrl, exactPath).toString();
  if (utf8.encode(normalized).byteLength > LEARNING_LIMITS.paginationTokenBytes) throw failure('pagination_limit');
  return normalized;
}

function lifecycle(value: unknown): LearningCourse['lifecycleState'] {
  const state = string(value, 64);
  if (state === 'available' || state === 'claimed') return 'active';
  if (state === 'completed' || state === 'unpublished' || state === 'created') return 'archived';
  if (state === 'deleted') return 'deleted';
  return learningValidation.invalid();
}

function mapCourse(value: unknown, connectionId: number, baseUrl: string): LearningCourse {
  const row = data(value);
  const id = externalId(row.id);
  return Object.freeze({
    connectionId,
    provider: 'canvas',
    externalCourseId: id,
    displayName: learningLabel(row.name, LEARNING_LIMITS.courseDisplayNameBytes),
    launchUrl: `${baseUrl}/courses/${encodeURIComponent(id)}`,
    lifecycleState: lifecycle(row.workflow_state),
    providerUpdatedAt: nullableTimestamp(row.updated_at ?? row.start_at),
    lastSyncedAt: null,
  });
}

function canvasEnrollmentRecord(
  enrollment: Record<string, unknown>,
  connectionId: number,
  courseId: string,
): CanvasEnrollmentRecord {
  if (externalId(enrollment.course_id) !== courseId) learningValidation.invalid();
  return Object.freeze({
    connectionId,
    provider: 'canvas' as const,
    externalCourseId: courseId,
    externalUserId: externalId(enrollment.user_id),
    type: learningValidation.oneOf(enrollment.type, [
      'StudentEnrollment', 'TeacherEnrollment', 'TaEnrollment',
      'DesignerEnrollment', 'ObserverEnrollment',
    ] as const),
    state: learningValidation.oneOf(enrollment.enrollment_state, [
      'active', 'invited', 'creation_pending', 'completed',
      'inactive', 'deleted', 'rejected',
    ] as const),
  });
}

function aggregateEnrollments(records: readonly CanvasEnrollmentRecord[]): readonly LearningProviderEnrollment[] {
  const byUser = new Map<string, CanvasEnrollmentRecord[]>();
  for (const record of records) {
    const grouped = byUser.get(record.externalUserId) ?? [];
    if (grouped.length >= LEARNING_LIMITS.maxPageItems) throw failure('pagination_limit');
    grouped.push(record);
    byUser.set(record.externalUserId, grouped);
  }
  return Object.freeze([...byUser.values()].map((records) => aggregateCanvasEnrollmentRecords(records)));
}

function enrollmentOutputToken(offset: number): string {
  return `canvas-enrollment-aggregate:v1:${learningValidation.integer(
    offset, 1, LEARNING_LIMITS.maxSyncItems,
  )}`;
}

/**
 * One person can have several enrollments. When one of a linked person cannot be read, the others
 * would give an incomplete role or state, so the whole person is left as stored.
 */
function readableEnrollmentRecords(
  value: unknown,
  connectionId: number,
  courseId: string,
  leftOut: LearningLeftOut,
  unreadablePeople: Set<string>,
): readonly CanvasEnrollmentRecord[] {
  return learningValidation.dataArray(value, LEARNING_LIMITS.maxPageItems).flatMap((item) => {
    const row = readable(() => data(item));
    // The Test Student that Canvas adds when a teacher opens Student View is not a person.
    if (row?.type === 'StudentViewEnrollment') return [];
    const record = row === null ? null : readable(() => canvasEnrollmentRecord(row, connectionId, courseId));
    if (record !== null) return [record];
    const userId = readable(() => externalId(row?.user_id));
    leftOut.skippedPerson(userId);
    if (userId !== null) unreadablePeople.add(userId);
    return [];
  });
}

interface CanvasEnrollmentAggregationState {
  readonly courseId: string;
  readonly expectedPageNumber: number;
  readonly expectedPageToken: string;
  readonly records: readonly CanvasEnrollmentRecord[];
  readonly output: readonly LearningProviderEnrollment[] | null;
  readonly outputOffset: number;
  readonly rawBytes: number;
}

type CanvasActivitySource = 'assignment' | 'quiz';

function mapActivity(
  row: Record<string, unknown>,
  source: CanvasActivitySource,
  externalActivityId: string,
  connectionId: number,
  courseId: string,
  baseUrl: string,
  policy: LearningConnectionUrlPolicy,
): LearningActivity {
  return normalizeLearningActivity({
    connectionId,
    provider: 'canvas',
    externalCourseId: courseId,
    externalActivityId,
    title: learningLabel(source === 'quiz' ? row.title : row.name, LEARNING_LIMITS.titleBytes),
    kind: source,
    lifecycleState: row.published === true ? 'published' : 'draft',
    // An account can answer under a second address of its own; the item is the same on the known one.
    launchUrl: readable(() => normalizeLearningLaunchUrl(
      string(row.html_url, LEARNING_LIMITS.urlBytes), policy, 'provider_launch',
    )) ?? activityLaunch(baseUrl, courseId, externalActivityId),
    dueAt: nullableTimestamp(row.due_at),
    publishedAt: nullableTimestamp(row.unlock_at ?? row.created_at),
    providerUpdatedAt: nullableTimestamp(row.updated_at),
    lastSyncedAt: null,
  }, policy);
}

type ActivityPhase = 'assignments' | 'quizzes';

function phaseToken(phase: ActivityPhase, token: string): string {
  const result = `${phase}|${encodeURIComponent(token)}`;
  if (utf8.encode(result).byteLength > LEARNING_LIMITS.paginationTokenBytes) throw failure('pagination_limit');
  return result;
}

function parsePhaseToken(value: string | null): { readonly phase: ActivityPhase; readonly token: string | null } {
  if (value === null) return Object.freeze({ phase: 'assignments', token: null });
  const separator = value.indexOf('|');
  if (separator < 1) throw failure('malformed_response');
  const phase = value.slice(0, separator);
  if (phase !== 'assignments' && phase !== 'quizzes') throw failure('malformed_response');
  let token: string;
  try { token = decodeURIComponent(value.slice(separator + 1)); } catch { throw failure('malformed_response'); }
  return Object.freeze({ phase, token: token === '' ? null : token });
}

function nextActivityToken(phase: ActivityPhase, next: string | null): string | null {
  if (next !== null) return phaseToken(phase, next);
  return phase === 'assignments' ? phaseToken('quizzes', '') : null;
}

function assignmentIdFromActivity(value: string): string {
  if (value.startsWith('assignment:')) return externalId(value.slice('assignment:'.length));
  const match = /^quiz:[^:]+:assignment:([^:]+)$/u.exec(value);
  if (!match) throw failure('invalid_request');
  return externalId(match[1]);
}

function mapSubmission(
  value: unknown,
  connectionId: number,
  courseId: string,
  activityId: string,
): LearningProviderSubmission {
  const row = data(value);
  const externalUserId = externalId(row.user_id);
  const workflow = string(row.workflow_state, 64);
  let status: LearningProviderSubmission['status'];
  if (row.excused === true) status = 'excused';
  else if (workflow === 'unsubmitted') status = 'not_submitted';
  else if (workflow === 'submitted' || workflow === 'pending_review') status = 'submitted';
  else if (workflow === 'graded' || workflow === 'completed') status = 'returned';
  else return learningValidation.invalid();
  const submittedAt = status === 'not_submitted' || status === 'excused'
    ? null : nullableTimestamp(row.submitted_at);
  // Canvas grades work that was never handed in online too; then there is no hand-in time.
  const returnedAt = status === 'returned'
    ? nullableTimestamp(row.graded_at ?? row.posted_at ?? row.updated_at ?? row.submitted_at) : null;
  return normalizeLearningProviderSubmission({
    connectionId,
    provider: 'canvas',
    externalCourseId: courseId,
    externalActivityId: activityId,
    externalUserId,
    externalEnrollmentId: learningSyntheticEnrollmentId({
      provider: 'canvas', externalCourseId: courseId, externalUserId,
    }),
    status,
    late: row.late === true ? 1 : row.late === false || row.late === undefined || row.late === null
      ? 0 : learningValidation.invalid(),
    attemptNumber: row.attempt === null || row.attempt === undefined
      ? 0 : learningValidation.integer(row.attempt, 0, LEARNING_LIMITS.maxSubmissionAttempts),
    submittedAt,
    returnedAt,
    providerUpdatedAt: nullableTimestamp(row.updated_at),
  });
}

function activityLaunch(baseUrl: string, courseId: string, activityId: string | null): string {
  const course = `${baseUrl}/courses/${encodeURIComponent(courseId)}`;
  if (activityId === null) return course;
  if (activityId.startsWith('assignment:')) {
    return `${course}/assignments/${encodeURIComponent(assignmentIdFromActivity(activityId))}`;
  }
  const quiz = /^quiz:([^:]+):assignment:[^:]+$/u.exec(activityId);
  if (!quiz) throw failure('invalid_request');
  return `${course}/quizzes/${encodeURIComponent(externalId(quiz[1]))}`;
}

function providerDependencies(dependencies: CanvasProviderDependencies): Readonly<CanvasProviderDependencies> {
  const connectionId = learningValidation.integer(dependencies.connectionId, 1, LEARNING_LIMITS.databaseInteger);
  const baseUrl = normalizeCanvasBaseUrl(dependencies.baseUrl, dependencies.urlPolicy);
  const accessToken = string(dependencies.accessToken, 8_192);
  if (
    dependencies.urlPolicy.provider !== 'canvas'
    || dependencies.urlPolicy.connectionId !== connectionId
    || dependencies.urlPolicy.baseUrl !== baseUrl
    || dependencies.urlPolicy.providerLaunchOrigins.length !== 1
    || dependencies.urlPolicy.providerLaunchOrigins[0] !== baseUrl
    || typeof dependencies.fetcher !== 'function'
    || typeof dependencies.now !== 'function'
  ) learningValidation.invalid();
  return Object.freeze({ ...dependencies, connectionId, baseUrl, accessToken });
}

export async function fetchCanvasAuthoritativeCourse(
  rawDependencies: CanvasProviderDependencies,
  rawInput: { readonly externalCourseId: string; readonly operation: LearningOperationContext },
): Promise<CanvasAuthoritativeCourse> {
  const dependencies = providerDependencies(rawDependencies);
  const request = normalizeLearningSyncCourseRequest({
    subject: {
      connectionId: dependencies.connectionId,
      provider: 'canvas',
      externalCourseId: rawInput.externalCourseId,
    },
    operation: rawInput.operation,
  }, dependencies.now());
  const courseId = request.subject.externalCourseId;
  const received = await boundedRequest(
    dependencies,
    dependencies.baseUrl,
    endpoint(dependencies.baseUrl, `/api/v1/courses/${encodeURIComponent(courseId)}`),
    request.operation,
  );
  const row = data(await readBoundedJson(
    received.response, request.operation, dependencies.now, received.deadlineAt,
  ));
  if (externalId(row.id) !== courseId) learningValidation.invalid();
  return Object.freeze({
    course: normalizeLearningCourse(
      mapCourse(row, dependencies.connectionId, dependencies.baseUrl), dependencies.urlPolicy,
    ),
    rootAccountId: externalId(row.root_account_id),
  });
}

export function createCanvasProvider(dependencies: CanvasProviderDependencies): LearningProvider {
  const safeDependencies = providerDependencies(dependencies);
  const { connectionId, baseUrl } = safeDependencies;
  const request = (url: URL, operation: LearningOperationContext) => boundedRequest(
    safeDependencies, baseUrl, url, operation,
  );
  let enrollmentAggregation: CanvasEnrollmentAggregationState | null = null;
  const unreadablePeople = new Set<string>();
  // Filled while the activity lists are read: which activity an assignment id stands for (a quiz
  // has an assignment too).
  const activityByAssignment = new Map<string, string>();
  const leftOut = new LearningLeftOut('canvas', dependencies.linkedUserIds ?? null);
  let submissionRows: number | null = null;

  /**
   * Stores an item only when Canvas says that everyone in the class can see it. That answer already
   * takes the modules of the item into account. Module items are not read at all: the module list
   * does not say whether a module is open to some students only.
   */
  const readActivity = (value: unknown, courseId: string, source: CanvasActivitySource): readonly LearningActivity[] => {
    const kind = `${source}:`;
    const row = readable(() => data(value));
    // Canvas lists the assignment behind a quiz as well; the quiz itself is read from its own list.
    // Only `quiz_id` also marks the assignment of a graded survey.
    if (source === 'assignment' && (row?.is_quiz_assignment === true || (row?.quiz_id ?? null) !== null)) return [];
    const id = readable(() => externalId(row?.id));
    const assignmentId = source === 'assignment' ? id : readable(() => externalId(row?.assignment_id));
    const externalActivityId = id === null || assignmentId === null
      ? null : source === 'assignment' ? `assignment:${id}` : `quiz:${id}:assignment:${assignmentId}`;
    // A practice quiz or an ungraded survey has no assignment, so there is no progress to show.
    const practice = source === 'quiz' && row !== null && (row.assignment_id === null || row.assignment_id === undefined);
    if (practice) {
      leftOut.withheld();
      return [];
    }
    if (row?.visible_to_everyone !== true) {
      leftOut.withheldActivity(kind, externalActivityId, row?.visible_to_everyone === false);
      return [];
    }
    const activity = externalActivityId === null ? null : readable(() => mapActivity(
      row, source, externalActivityId, connectionId, courseId, baseUrl, dependencies.urlPolicy,
    ));
    if (activity === null) {
      if (externalActivityId === null && id !== null) leftOut.skippedActivitiesOf(`${kind}${id}:`);
      else leftOut.skippedActivity(kind, externalActivityId);
      return [];
    }
    activityByAssignment.set(assignmentIdFromActivity(activity.externalActivityId), activity.externalActivityId);
    return [activity];
  };

  const adapter: LearningProvider = {
    provider: 'canvas',
    leftOut,
    submissionRowsPerPage: () => submissionRows,

    async healthCheck(input: LearningHealthRequest): Promise<LearningProviderHealth> {
      const url = endpoint(baseUrl, '/api/v1/courses');
      url.searchParams.set('per_page', '1');
      const received = await request(url, input.operation);
      cancelBody(received.response);
      return Object.freeze({
        connectionId, provider: 'canvas', healthy: 1,
        checkedAt: new Date(dependencies.now()).toISOString(), errorCode: null,
      });
    },

    async listCourses(input: LearningListCoursesRequest) {
      const path = '/api/v1/courses';
      const url = pageUrl(baseUrl, path, input.page.pageSize, input.page.pageToken);
      const received = await request(url, input.operation);
      const next = nextLink(received.response, baseUrl, path);
      return readAndNormalizeLearningPage(received.response, input.operation, (value) => ({
        items: learningValidation.dataArray(value, LEARNING_LIMITS.maxPageItems)
          .flatMap((item) => {
            // A course outside its dates arrives as little more than an id.
            const course = readable(() => normalizeLearningCourse(
              mapCourse(item, connectionId, baseUrl), dependencies.urlPolicy,
            ));
            if (course === null) leftOut.skipped();
            return course === null ? [] : [course];
          }),
        requestPageToken: input.page.pageToken,
        nextPageToken: next,
        pageNumber: input.page.pageNumber,
      }), { kind: 'courses', urlPolicy: dependencies.urlPolicy }, dependencies.now, received.deadlineAt);
    },

    async syncCourse(input: LearningSyncCourseRequest): Promise<LearningCourse> {
      const id = encodeURIComponent(input.subject.externalCourseId);
      const received = await request(endpoint(baseUrl, `/api/v1/courses/${id}`), input.operation);
      const value = await readBoundedJson(
        received.response, input.operation, dependencies.now, received.deadlineAt,
      );
      return mapCourse(value, connectionId, baseUrl);
    },

    async syncEnrollments(input: LearningSyncEnrollmentsRequest) {
      const courseId = input.subject.externalCourseId;
      const path = `/api/v1/courses/${encodeURIComponent(courseId)}/enrollments`;
      if (input.page.pageToken === null) {
        if (input.page.pageNumber !== 1 || enrollmentAggregation !== null) learningValidation.invalid();
        enrollmentAggregation = Object.freeze({
          courseId, expectedPageNumber: 1, expectedPageToken: '', records: Object.freeze([]),
          output: null, outputOffset: 0, rawBytes: 0,
        });
      }
      const currentAggregation = enrollmentAggregation;
      if (currentAggregation === null) return learningValidation.invalid();
      const state: CanvasEnrollmentAggregationState = currentAggregation;
      if (
        state.courseId !== courseId
        || state.expectedPageNumber !== input.page.pageNumber
        || (input.page.pageToken ?? '') !== state.expectedPageToken
      ) learningValidation.invalid();
      try {
        if (state.output !== null) {
          const end = Math.min(state.outputOffset + input.page.pageSize, state.output.length);
          const items = Object.freeze(state.output.slice(state.outputOffset, end));
          const next = end < state.output.length ? enrollmentOutputToken(end) : null;
          if (next !== null && input.page.pageNumber >= input.operation.maxPages) {
            throw failure('pagination_limit');
          }
          const response = new Response(JSON.stringify(items), {
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
          });
          const page = await readAndNormalizeLearningPage(response, input.operation, (value) => ({
            items: learningValidation.dataArray(value, LEARNING_LIMITS.maxPageItems),
            requestPageToken: input.page.pageToken,
            nextPageToken: next,
            pageNumber: input.page.pageNumber,
          }), { kind: 'provider_enrollments' }, dependencies.now);
          const rawBytes = state.rawBytes + page.responseBytes;
          if (rawBytes > input.operation.maxRawBytes) throw failure('pagination_limit');
          enrollmentAggregation = next === null ? null : Object.freeze({
            ...state,
            expectedPageNumber: input.page.pageNumber + 1,
            expectedPageToken: next,
            outputOffset: end,
            rawBytes,
          });
          return page;
        }

        const url = pageUrl(baseUrl, path, input.page.pageSize, input.page.pageToken);
        if (input.page.pageToken === null) {
          for (const enrollmentState of ['active', 'invited', 'creation_pending', 'completed', 'inactive']) {
            url.searchParams.append('state[]', enrollmentState);
          }
        }
        const received = await request(url, input.operation);
        const remoteNext = nextLink(received.response, baseUrl, path);
        let parsed: readonly CanvasEnrollmentRecord[] = Object.freeze([]);
        let aggregated: readonly LearningProviderEnrollment[] | null = null;
        let combined: readonly CanvasEnrollmentRecord[] = state.records;
        let limitExceeded = false;
        const page = await readAndNormalizeLearningPage(received.response, input.operation, (value) => {
          parsed = readableEnrollmentRecords(value, connectionId, courseId, leftOut, unreadablePeople);
          combined = Object.freeze([...state.records, ...parsed]);
          if (combined.length > input.operation.maxItems) limitExceeded = true;
          if (remoteNext !== null) {
            if (input.page.pageNumber >= input.operation.maxPages) limitExceeded = true;
            return {
              items: [], requestPageToken: input.page.pageToken,
              nextPageToken: remoteNext, pageNumber: input.page.pageNumber,
            };
          }
          if (!limitExceeded) {
            try {
              aggregated = aggregateEnrollments(
                combined.filter((record) => !unreadablePeople.has(record.externalUserId)),
              );
            }
            catch { limitExceeded = true; }
          }
          if (limitExceeded || aggregated === null) {
            return {
              items: [], requestPageToken: input.page.pageToken,
              nextPageToken: null, pageNumber: input.page.pageNumber,
            };
          }
          const outputPages = Math.max(1, Math.ceil(aggregated.length / input.page.pageSize));
          if (input.page.pageNumber + outputPages - 1 > input.operation.maxPages) {
            limitExceeded = true;
            return {
              items: [], requestPageToken: input.page.pageToken,
              nextPageToken: null, pageNumber: input.page.pageNumber,
            };
          }
          const end = Math.min(input.page.pageSize, aggregated.length);
          return {
            items: aggregated.slice(0, end),
            requestPageToken: input.page.pageToken,
            nextPageToken: end < aggregated.length ? enrollmentOutputToken(end) : null,
            pageNumber: input.page.pageNumber,
          };
        }, { kind: 'provider_enrollments' }, dependencies.now, received.deadlineAt);
        if (limitExceeded) throw failure('pagination_limit');
        const rawBytes = state.rawBytes + page.responseBytes;
        if (rawBytes > input.operation.maxRawBytes) throw failure('pagination_limit');
        if (remoteNext !== null) {
          enrollmentAggregation = Object.freeze({
            ...state,
            expectedPageNumber: input.page.pageNumber + 1,
            expectedPageToken: remoteNext,
            records: combined,
            rawBytes,
          });
        } else if (page.nextPageToken !== null && aggregated !== null) {
          const output = aggregated as readonly LearningProviderEnrollment[];
          enrollmentAggregation = Object.freeze({
            courseId,
            expectedPageNumber: input.page.pageNumber + 1,
            expectedPageToken: page.nextPageToken,
            records: Object.freeze([]),
            output,
            outputOffset: Math.min(input.page.pageSize, output.length),
            rawBytes,
          });
        } else {
          enrollmentAggregation = null;
        }
        return page;
      } catch (error) {
        enrollmentAggregation = null;
        throw error;
      }
    },

    async syncActivities(input: LearningSyncActivitiesRequest) {
      const courseId = input.subject.externalCourseId;
      const phase = parsePhaseToken(input.page.pageToken);
      const path = `/api/v1/courses/${encodeURIComponent(courseId)}/${phase.phase}`;
      const url = pageUrl(baseUrl, path, input.page.pageSize, phase.token);
      const received = await request(url, input.operation);
      const next = nextLink(received.response, baseUrl, path);
      return readAndNormalizeLearningPage(received.response, input.operation, (value) => ({
        items: learningValidation.dataArray(value, LEARNING_LIMITS.maxPageItems)
          .flatMap((item) => readActivity(item, courseId, phase.phase === 'quizzes' ? 'quiz' : 'assignment')),
        requestPageToken: input.page.pageToken,
        nextPageToken: nextActivityToken(phase.phase, next),
        pageNumber: input.page.pageNumber,
      }), { kind: 'activities', urlPolicy: dependencies.urlPolicy }, dependencies.now, received.deadlineAt);
    },

    async syncResources(input: LearningSyncResourcesRequest) {
      if (input.page.pageNumber !== 1 || input.page.pageToken !== null) learningValidation.invalid();
      // Canvas has no attachments to read for an assignment or quiz.
      return readAndNormalizeLearningPage(new Response('[]'), input.operation, (value) => ({
        items: value, requestPageToken: null, nextPageToken: null, pageNumber: 1,
      }), { kind: 'resources', urlPolicy: dependencies.urlPolicy }, dependencies.now);
    },

    async syncSubmissions(input: LearningSyncSubmissionsRequest) {
      if (
        input.subject.externalActivityId !== null || input.subject.externalEnrollmentId !== null
        || input.externalUserIds === null
      ) return learningValidation.invalid();
      const courseId = input.subject.externalCourseId;
      const path = `/api/v1/courses/${encodeURIComponent(courseId)}/students/submissions`;
      const url = pageUrl(baseUrl, path, input.page.pageSize, input.page.pageToken);
      if (input.page.pageToken === null) {
        for (const learner of input.externalUserIds) url.searchParams.append('student_ids[]', learner);
      }
      const received = await request(url, input.operation);
      const next = nextLink(received.response, baseUrl, path);
      const asked = new Set(input.externalUserIds);
      return readAndNormalizeLearningPage(received.response, input.operation, (value) => {
        const list = learningValidation.dataArray(value, LEARNING_LIMITS.maxPageItems);
        if (next !== null) submissionRows = Math.max(submissionRows ?? 1, list.length);
        const items = list.flatMap((item) => {
          const row = readable(() => data(item));
          const userId = readable(() => externalId(row?.user_id));
          // An answer about someone who was not asked for is refused as a whole.
          if (userId !== null && !asked.has(userId)) learningValidation.invalid();
          const assignmentId = readable(() => externalId(row?.assignment_id));
          const activityId = assignmentId === null ? null : activityByAssignment.get(assignmentId);
          // Unknown here means the item was left out, or appeared after the activity lists were read.
          if (activityId === undefined) return [];
          const submission = activityId === null
            ? null : readable(() => mapSubmission(item, connectionId, courseId, activityId));
          if (submission !== null) return [submission];
          leftOut.skippedSubmission(activityId, userId);
          return [];
        });
        return {
          items, requestPageToken: input.page.pageToken, nextPageToken: next, pageNumber: input.page.pageNumber,
        };
      }, { kind: 'provider_submissions' }, dependencies.now, received.deadlineAt);
    },

    async buildLaunchUrl(input: LearningBuildLaunchRequest) {
      const activityId = 'externalActivityId' in input.subject ? input.subject.externalActivityId : null;
      return Object.freeze({
        connectionId,
        provider: 'canvas',
        externalCourseId: input.subject.externalCourseId,
        externalActivityId: activityId,
        url: activityLaunch(baseUrl, input.subject.externalCourseId, activityId),
      }) as unknown as LearningLaunchContract;
    },

    async normalizeNotification(
      input: LearningNormalizeNotificationRequest,
    ): Promise<LearningProviderNotification> {
      const row = learningValidation.exactRecord(input.payload, [
        'sourceEventId', 'externalCourseId', 'receivedAt',
      ]);
      return Object.freeze({
        connectionId,
        provider: 'canvas',
        sourceEventId: externalId(row.sourceEventId),
        externalCourseId: externalId(row.externalCourseId),
        receivedAt: learningValidation.timestamp(row.receivedAt),
      });
    },
  };
  return Object.freeze(adapter);
}
