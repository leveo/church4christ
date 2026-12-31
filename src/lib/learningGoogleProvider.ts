import {
  LEARNING_LIMITS,
  LearningProviderError,
  learningSyntheticEnrollmentId,
  learningValidation,
  normalizeGoogleClassroomRosterRecord,
  normalizeLearningActivity,
  normalizeLearningCourse,
  normalizeLearningLaunchUrl,
  normalizeLearningProviderSubmission,
  normalizeLearningResource,
  type LearningActivity,
  type LearningConnectionUrlPolicy,
  type LearningCourse,
  type LearningErrorCode,
  type LearningLaunchContract,
  type LearningProviderEnrollment,
  type LearningProviderSubmission,
  type LearningResource,
} from './learningModel';
import { LearningLeftOut, learningLabel, readable } from './learningLeftOut';
import {
  readAndNormalizeLearningPage,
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
import { GOOGLE_CLASSROOM_API_ORIGIN, GOOGLE_CLASSROOM_LAUNCH_ORIGIN } from './learningProviderUrls';

const GOOGLE_REQUEST_TIMEOUT_MS = 30_000;
const COURSE_FIELDS = 'courses(id,name,courseState,alternateLink,updateTime),nextPageToken';
const ROSTER_TEACHER_FIELDS = 'teachers(courseId,userId),nextPageToken';
const ROSTER_STUDENT_FIELDS = 'students(courseId,userId),nextPageToken';
const ATTACHMENT_FIELDS = 'materials(youtubeVideo(id,title,alternateLink),driveFile(driveFile(id,title,alternateLink),shareMode),link(url,title),form(formUrl,responseUrl,title))';
const MATERIAL_LIST_FIELDS = `courseWorkMaterial(id,title,state,assigneeMode,alternateLink,creationTime,updateTime,${ATTACHMENT_FIELDS}),nextPageToken`;
const COURSEWORK_LIST_FIELDS = `courseWork(id,title,state,assigneeMode,workType,alternateLink,dueDate,dueTime,creationTime,updateTime,${ATTACHMENT_FIELDS}),nextPageToken`;
const SUBMISSION_FIELDS = 'studentSubmissions(courseId,courseWorkId,userId,state,late,updateTime,submissionHistory(stateHistory(state,stateTimestamp))),nextPageToken';
const PHASE_PREFIXES = Object.freeze(['teachers', 'students', 'materials', 'coursework'] as const);

export interface GoogleClassroomProviderDependencies {
  readonly connectionId: number;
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

function googleFailure(
  code: LearningErrorCode,
  httpStatus: number | null = null,
  retryAfterSeconds: number | null = null,
): LearningProviderError {
  return new LearningProviderError({
    code, provider: 'google_classroom', httpStatus, retryAfterSeconds,
  });
}

function cancelBody(response: Response): void {
  try {
    void response.body?.cancel().catch(() => undefined);
  } catch {
    // Best effort only; the classified provider error remains authoritative.
  }
}

function retryAfter(response: Response): number | null {
  const raw = response.headers.get('Retry-After');
  if (raw === null || !/^(?:0|[1-9]\d{0,5})$/u.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value <= LEARNING_LIMITS.maxRetryAfterSeconds ? value : null;
}

function requireSuccessfulResponse(response: unknown): Response {
  if (!(response instanceof Response)) throw googleFailure('malformed_response');
  if (response.ok) return response;
  cancelBody(response);
  if (response.status === 401) throw googleFailure('authentication_required', 401);
  if (response.status === 403) throw googleFailure('permission_denied', 403);
  if (response.status === 404) throw googleFailure('not_found', 404);
  if (response.status === 429) throw googleFailure('rate_limited', 429, retryAfter(response));
  if (response.status >= 500) throw googleFailure('provider_unavailable', response.status);
  throw googleFailure('invalid_request', response.status);
}

async function guardedStreamRead(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  operation: LearningOperationContext,
  now: () => number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (operation.signal.aborted) throw googleFailure('cancelled');
  const remaining = Date.parse(operation.deadlineAt) - now();
  if (remaining <= 0) throw googleFailure('timeout');
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      operation.signal.removeEventListener('abort', abort);
      callback();
    };
    const abort = (): void => finish(() => reject(googleFailure('cancelled')));
    const timer = setTimeout(() => finish(() => reject(googleFailure('timeout'))), remaining);
    operation.signal.addEventListener('abort', abort, { once: true });
    reader.read().then(
      (value) => finish(() => resolve(value)),
      () => finish(() => reject(googleFailure('malformed_response'))),
    );
  });
}

async function readBoundedJson(
  response: Response,
  operation: LearningOperationContext,
  now: () => number,
): Promise<unknown> {
  if (response.body === null) throw googleFailure('malformed_response');
  const reader = response.body.getReader();
  const limit = Math.min(operation.maxRawBytes, LEARNING_LIMITS.maxPageBytes);
  const rawLength = response.headers.get('Content-Length');
  let expectedLength: number | null = null;
  if (rawLength !== null) {
    if (!/^(?:0|[1-9]\d*)$/u.test(rawLength)) {
      cancelBody(response);
      throw googleFailure('malformed_response');
    }
    expectedLength = Number(rawLength);
    if (!Number.isSafeInteger(expectedLength)) {
      cancelBody(response);
      throw googleFailure('malformed_response');
    }
    if (expectedLength > limit) {
      cancelBody(response);
      throw googleFailure('response_too_large');
    }
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    let part: ReadableStreamReadResult<Uint8Array>;
    try {
      part = await guardedStreamRead(reader, operation, now);
    } catch (error) {
      try { void reader.cancel().catch(() => undefined); } catch { /* best effort */ }
      throw error;
    }
    if (part.done) break;
    if (!(part.value instanceof Uint8Array)) throw googleFailure('malformed_response');
    length += part.value.byteLength;
    if (length > limit) {
      try { void reader.cancel().catch(() => undefined); } catch { /* best effort */ }
      throw googleFailure('response_too_large');
    }
    chunks.push(part.value);
  }
  if (expectedLength !== null && expectedLength !== length) throw googleFailure('malformed_response');
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw googleFailure('malformed_response');
  }
}

function optionalArray(value: unknown, maximum: number = LEARNING_LIMITS.maxPageItems): readonly unknown[] {
  return value === undefined ? Object.freeze([]) : learningValidation.dataArray(value, maximum);
}

/**
 * Google leaves an empty list out of the answer, so `{}` and an answer with only a page token are
 * valid empty pages. Without the list but with another field, the answer has a shape this
 * application does not know. Reading that as "nothing is there" would hide the stored class.
 */
export function googleListMissing(row: Record<string, unknown>, key: string): boolean {
  return row[key] === undefined && Object.keys(row).some((name) => name !== 'nextPageToken');
}

function pageList(row: Record<string, unknown>, key: string): readonly unknown[] {
  if (googleListMissing(row, key)) learningValidation.invalid();
  return optionalArray(row[key]);
}

/** The fields this application reads. Google may add others, and they are ignored. */
function fieldsOf(value: unknown, required: readonly string[] = []): Record<string, unknown> {
  const row = learningValidation.dataRecord(value);
  if (required.some((key) => !Object.prototype.hasOwnProperty.call(row, key))) learningValidation.invalid();
  return row;
}

function optionalPageToken(value: unknown): string | null {
  // "If empty, no further results are available."
  return value === undefined || value === ''
    ? null
    : learningValidation.boundedString(value, 1, LEARNING_LIMITS.paginationTokenBytes);
}

function string(value: unknown, maximum: number = LEARNING_LIMITS.externalIdBytes): string {
  return learningValidation.boundedString(value, 1, maximum);
}

function nullableTimestamp(value: unknown): string | null {
  return value === undefined ? null : learningValidation.timestamp(value);
}

function addPageQuery(url: URL, pageSize: number, pageToken: string | null, fields: string): void {
  url.searchParams.set('pageSize', String(pageSize));
  if (pageToken !== null) url.searchParams.set('pageToken', pageToken);
  url.searchParams.set('fields', fields);
}

function phaseToken(prefix: (typeof PHASE_PREFIXES)[number], token: string): string {
  return `${prefix}:${token}`;
}

function parsePhaseToken(
  value: string | null,
  initial: (typeof PHASE_PREFIXES)[number],
  allowed: readonly (typeof PHASE_PREFIXES)[number][],
): { readonly phase: (typeof PHASE_PREFIXES)[number]; readonly token: string | null } {
  if (value === null) return Object.freeze({ phase: initial, token: null });
  const separator = value.indexOf(':');
  if (separator < 0) learningValidation.invalid();
  const phase = value.slice(0, separator);
  const rawToken = value.slice(separator + 1);
  if (!allowed.includes(phase as (typeof PHASE_PREFIXES)[number])) learningValidation.invalid();
  return Object.freeze({
    phase: phase as (typeof PHASE_PREFIXES)[number],
    token: rawToken === '' ? null : string(rawToken, LEARNING_LIMITS.paginationTokenBytes),
  });
}

function classUrl(courseId: string, activityId: string | null = null): string {
  const safeCourse = encodeURIComponent(learningValidation.externalId(courseId));
  if (activityId === null) return `${GOOGLE_CLASSROOM_LAUNCH_ORIGIN}/c/${safeCourse}`;
  const separator = activityId.indexOf(':');
  if (separator < 1) learningValidation.invalid();
  const type = activityId.slice(0, separator);
  const rawId = learningValidation.externalId(activityId.slice(separator + 1));
  const collection = type === 'coursework' ? 'a' : type === 'material' ? 'm' : learningValidation.invalid();
  return `${GOOGLE_CLASSROOM_LAUNCH_ORIGIN}/c/${safeCourse}/${collection}/${encodeURIComponent(rawId)}/details`;
}

function mapCourse(value: unknown, connectionId: number): LearningCourse {
  const row = fieldsOf(value, ['id', 'name', 'courseState']);
  const externalCourseId = learningValidation.externalId(row.id);
  const state = learningValidation.oneOf(row.courseState, [
    'ACTIVE', 'ARCHIVED', 'PROVISIONED', 'DECLINED', 'SUSPENDED',
  ] as const);
  return Object.freeze({
    connectionId,
    provider: 'google_classroom',
    externalCourseId,
    displayName: learningLabel(row.name, LEARNING_LIMITS.courseDisplayNameBytes),
    launchUrl: row.alternateLink === undefined
      ? classUrl(externalCourseId)
      : string(row.alternateLink, LEARNING_LIMITS.urlBytes),
    lifecycleState: state === 'ACTIVE' ? 'active' : state === 'ARCHIVED' ? 'archived' : 'deleted',
    providerUpdatedAt: nullableTimestamp(row.updateTime),
    lastSyncedAt: null,
  });
}

function mapRoster(
  value: unknown,
  connectionId: number,
  courseId: string,
  role: 'TEACHER' | 'STUDENT',
): LearningProviderEnrollment {
  const row = fieldsOf(value, ['courseId', 'userId']);
  if (learningValidation.externalId(row.courseId) !== courseId) learningValidation.invalid();
  return normalizeGoogleClassroomRosterRecord({
    connectionId,
    provider: 'google_classroom',
    externalCourseId: courseId,
    externalUserId: learningValidation.externalId(row.userId),
    role,
    state: 'ACTIVE',
  });
}

function lifecycle(value: unknown): 'draft' | 'published' | 'deleted' {
  const state = learningValidation.oneOf(value, ['DRAFT', 'PUBLISHED', 'DELETED'] as const);
  return state === 'DRAFT' ? 'draft' : state === 'PUBLISHED' ? 'published' : 'deleted';
}

function dueAt(dateValue: unknown, timeValue: unknown): string | null {
  if (dateValue === undefined) {
    if (timeValue !== undefined) learningValidation.invalid();
    return null;
  }
  const date = fieldsOf(dateValue, ['year', 'month', 'day']);
  // Classroom sets 23:59 when a due date is given without a time. An empty time is midnight.
  const time: Record<string, unknown> = timeValue === undefined ? { hours: 23, minutes: 59 } : fieldsOf(timeValue);
  const year = learningValidation.integer(date.year, 1, 9999);
  const month = learningValidation.integer(date.month, 1, 12);
  const day = learningValidation.integer(date.day, 1, 31);
  const hours = time.hours === undefined ? 0 : learningValidation.integer(time.hours, 0, 24);
  const minutes = time.minutes === undefined ? 0 : learningValidation.integer(time.minutes, 0, 59);
  const seconds = time.seconds === undefined ? 0 : learningValidation.integer(time.seconds, 0, 60);
  const nanos = time.nanos === undefined ? 0 : learningValidation.integer(time.nanos, 0, 999_999_999);
  const midnight = new Date(Date.UTC(year, month - 1, day));
  if (
    midnight.getUTCFullYear() !== year || midnight.getUTCMonth() !== month - 1 || midnight.getUTCDate() !== day
    || (hours === 24 && (minutes !== 0 || seconds !== 0 || nanos !== 0))
  ) learningValidation.invalid();
  // Google documents 24:00 for the end of a day and second 60 for a leap second.
  return new Date(Date.UTC(
    year, month - 1, day, hours, minutes, seconds, Math.floor(nanos / 1_000_000),
  )).toISOString();
}

type ActivitySource = 'material' | 'coursework';

function mapActivity(
  value: unknown,
  connectionId: number,
  courseId: string,
  source: ActivitySource,
  policy: LearningConnectionUrlPolicy,
): LearningActivity {
  const row = fieldsOf(value, source === 'material' ? ['id', 'title', 'state'] : ['id', 'title', 'state', 'workType']);
  const externalActivityId = `${source}:${learningValidation.externalId(row.id)}`;
  const kind = source === 'material'
    ? 'material'
    : learningValidation.oneOf(row.workType, [
      'ASSIGNMENT', 'SHORT_ANSWER_QUESTION', 'MULTIPLE_CHOICE_QUESTION',
    ] as const) === 'ASSIGNMENT' ? 'assignment' : 'quiz';
  const itemUrl = classUrl(courseId, externalActivityId);
  return normalizeLearningActivity({
    connectionId,
    provider: 'google_classroom',
    externalCourseId: courseId,
    externalActivityId,
    title: learningLabel(row.title, LEARNING_LIMITS.titleBytes),
    kind,
    lifecycleState: lifecycle(row.state),
    launchUrl: readable(() => normalizeLearningLaunchUrl(
      string(row.alternateLink, LEARNING_LIMITS.urlBytes), policy, 'provider_launch',
    )) ?? itemUrl,
    dueAt: source === 'material' ? null : dueAt(row.dueDate, row.dueTime),
    publishedAt: nullableTimestamp(row.creationTime),
    providerUpdatedAt: nullableTimestamp(row.updateTime),
    lastSyncedAt: null,
  }, policy);
}

function stableResourceId(prefix: string, source: string): string {
  let hash = 0xcbf29ce484222325n;
  const bytes = new TextEncoder().encode(source);
  for (let index = 0; index < bytes.length; index += 1) {
    hash ^= BigInt(bytes[index]);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `${prefix}_${hash.toString(16).padStart(16, '0')}`;
}

/** An address outside the approved list is reached through its Classroom item, not from here. */
function linkTarget(url: string, activity: LearningActivity, policy: LearningConnectionUrlPolicy): string {
  try { return normalizeLearningLaunchUrl(url, policy, 'external_link'); } catch { return activity.launchUrl; }
}

function mapResource(
  value: unknown,
  connectionId: number,
  courseId: string,
  activity: LearningActivity,
  policy: LearningConnectionUrlPolicy,
): LearningResource | null {
  const carrier = fieldsOf(value);
  // A kind of attachment this application does not ask for arrives without any known field.
  const kinds = ['youtubeVideo', 'driveFile', 'link', 'form'].filter((kind) => carrier[kind] !== undefined);
  if (kinds.length === 0) return null;
  if (kinds.length !== 1) learningValidation.invalid();
  const common = { connectionId, provider: 'google_classroom' as const, externalCourseId: courseId,
    externalActivityId: activity.externalActivityId, providerUpdatedAt: activity.providerUpdatedAt };
  // Classroom does not promise a title for every attachment.
  const title = (raw: unknown) => readable(() => learningLabel(raw, LEARNING_LIMITS.titleBytes)) ?? activity.title;
  if (carrier.youtubeVideo !== undefined) {
    const row = fieldsOf(carrier.youtubeVideo, ['id']);
    const youtubeVideoId = string(row.id, 11);
    return Object.freeze({
      ...common,
      externalResourceId: `youtube:${youtubeVideoId}`,
      title: title(row.title),
      kind: 'youtube',
      launchUrl: row.alternateLink === undefined
        ? `https://www.youtube.com/watch?v=${encodeURIComponent(youtubeVideoId)}`
        : string(row.alternateLink, LEARNING_LIMITS.urlBytes),
      youtubeVideoId, mimeType: null, sizeBytes: null,
    });
  }
  if (carrier.driveFile !== undefined) {
    const row = fieldsOf(fieldsOf(carrier.driveFile, ['driveFile']).driveFile, ['id']);
    const id = learningValidation.externalId(row.id);
    // Drive also lists things that live elsewhere, such as Google Sites, and may send no address at
    // all. Those are opened from their Classroom item.
    const url = readable(() => normalizeLearningLaunchUrl(
      string(row.alternateLink, LEARNING_LIMITS.urlBytes), policy, 'provider_file',
    ));
    return Object.freeze({
      ...common,
      externalResourceId: `drive:${id}`,
      title: title(row.title),
      kind: url === null ? 'link' : 'provider_file', launchUrl: url ?? activity.launchUrl,
      youtubeVideoId: null, mimeType: null, sizeBytes: null,
    });
  }
  if (carrier.link !== undefined) {
    const row = fieldsOf(carrier.link, ['url']);
    const url = string(row.url, LEARNING_LIMITS.urlBytes);
    return Object.freeze({
      ...common,
      externalResourceId: stableResourceId('link', url),
      title: title(row.title),
      kind: 'link', launchUrl: linkTarget(url, activity, policy), youtubeVideoId: null, mimeType: null, sizeBytes: null,
    });
  }
  const row = fieldsOf(carrier.form, ['formUrl']);
  const url = string(row.formUrl, LEARNING_LIMITS.urlBytes);
  return Object.freeze({
    ...common,
    externalResourceId: stableResourceId('form', url),
    title: title(row.title),
    kind: 'link', launchUrl: linkTarget(url, activity, policy), youtubeVideoId: null, mimeType: null, sizeBytes: null,
  });
}

/** The attachments of one item. Something attached twice is one attachment. */
function mapResources(
  value: unknown,
  connectionId: number,
  courseId: string,
  activity: LearningActivity,
  policy: LearningConnectionUrlPolicy,
  leftOut: LearningLeftOut,
): readonly LearningResource[] {
  const resources = new Map<string, LearningResource>();
  const list = value === undefined ? [] : readable(() => optionalArray(value));
  if (list === null) leftOut.skippedResource(activity.externalActivityId, null);
  for (const item of list ?? []) {
    const resource = readable(() => {
      const mapped = mapResource(item, connectionId, courseId, activity, policy);
      return { mapped: mapped === null ? null : normalizeLearningResource(mapped, policy) };
    });
    if (resource === null) leftOut.skippedResource(activity.externalActivityId, null);
    else if (resource.mapped === null) leftOut.skipped();
    else if (!resources.has(resource.mapped.externalResourceId)) {
      resources.set(resource.mapped.externalResourceId, resource.mapped);
    }
  }
  return Object.freeze([...resources.values()]);
}

function mapSubmission(
  value: unknown,
  connectionId: number,
  courseId: string,
): LearningProviderSubmission {
  const row = fieldsOf(value, ['courseId', 'courseWorkId', 'userId', 'state']);
  if (learningValidation.externalId(row.courseId) !== courseId) learningValidation.invalid();
  const activityId = `coursework:${learningValidation.externalId(row.courseWorkId)}`;
  const externalUserId = learningValidation.externalId(row.userId);
  const state = learningValidation.oneOf(row.state, [
    'NEW', 'CREATED', 'TURNED_IN', 'RETURNED', 'RECLAIMED_BY_STUDENT',
  ] as const);
  let attemptNumber = 0;
  let submittedAt: string | null = null;
  let returnedAt: string | null = null;
  const history = optionalArray(row.submissionHistory, LEARNING_LIMITS.maxSubmissionAttempts * 2);
  for (let index = 0; index < history.length; index += 1) {
    const wrapper = fieldsOf(history[index]);
    // An entry of another kind (a grade change, for example) says nothing about handing in.
    if (wrapper.stateHistory === undefined) continue;
    const entry = fieldsOf(wrapper.stateHistory, ['state', 'stateTimestamp']);
    if (entry.actorUserId !== undefined) learningValidation.externalId(entry.actorUserId);
    const event = learningValidation.oneOf(entry.state, [
      'CREATED', 'TURNED_IN', 'RETURNED', 'RECLAIMED_BY_STUDENT', 'STUDENT_EDITED_AFTER_TURN_IN',
    ] as const);
    const timestamp = learningValidation.timestamp(entry.stateTimestamp);
    if (event === 'TURNED_IN') {
      attemptNumber += 1;
      submittedAt = timestamp;
    } else if (event === 'RETURNED') returnedAt = timestamp;
  }
  const status = state === 'TURNED_IN' ? 'submitted' : state === 'RETURNED' ? 'returned' : 'not_submitted';
  if (status === 'submitted' && submittedAt === null) submittedAt = nullableTimestamp(row.updateTime);
  if (status === 'returned' && returnedAt === null) returnedAt = nullableTimestamp(row.updateTime);
  // A teacher can return work that was never handed in online: then there is no hand-in time.
  return normalizeLearningProviderSubmission({
    connectionId,
    provider: 'google_classroom',
    externalCourseId: courseId,
    externalActivityId: activityId,
    externalUserId,
    externalEnrollmentId: learningSyntheticEnrollmentId({
      provider: 'google_classroom', externalCourseId: courseId, externalUserId,
    }),
    status,
    late: row.late === undefined ? 0 : row.late === true ? 1 : row.late === false ? 0 : learningValidation.invalid(),
    attemptNumber,
    submittedAt: status === 'not_submitted' ? null : submittedAt,
    returnedAt: status === 'returned' ? returnedAt : null,
    providerUpdatedAt: nullableTimestamp(row.updateTime),
  });
}

function notificationResourceId(collection: string, value: unknown): string {
  if (collection === 'courses.students' || collection === 'courses.teachers') {
    const row = learningValidation.exactRecord(value, ['courseId', 'userId']);
    learningValidation.externalId(row.userId);
    return learningValidation.externalId(row.courseId);
  }
  if (collection === 'courses.courseWork') {
    const row = learningValidation.exactRecord(value, ['courseId', 'id']);
    learningValidation.externalId(row.id);
    return learningValidation.externalId(row.courseId);
  }
  if (collection === 'courses.courseWork.studentSubmissions') {
    const row = learningValidation.exactRecord(value, ['courseId', 'courseWorkId', 'id']);
    learningValidation.externalId(row.courseWorkId);
    learningValidation.externalId(row.id);
    return learningValidation.externalId(row.courseId);
  }
  return learningValidation.invalid();
}

export function createGoogleClassroomProvider(
  dependencies: GoogleClassroomProviderDependencies,
): LearningProvider {
  const connectionId = learningValidation.integer(dependencies.connectionId, 1);
  const accessToken = learningValidation.boundedString(dependencies.accessToken, 1, 8_192);
  // Called on its own: the runtime's fetch refuses to run as a method of another object.
  const { fetcher } = dependencies;
  const policy = dependencies.urlPolicy;
  if (
    policy.connectionId !== connectionId
    || policy.provider !== 'google_classroom'
    || policy.baseUrl !== null
    || typeof dependencies.fetcher !== 'function'
    || typeof dependencies.now !== 'function'
  ) learningValidation.invalid();

  const request = (url: URL, operation: LearningOperationContext): Promise<Response> => {
    if (url.origin !== GOOGLE_CLASSROOM_API_ORIGIN || url.protocol !== 'https:') {
      throw googleFailure('invalid_request');
    }
    if (operation.signal.aborted) return Promise.reject(googleFailure('cancelled'));
    const operationRemaining = Date.parse(operation.deadlineAt) - dependencies.now();
    if (!Number.isFinite(operationRemaining) || operationRemaining <= 0) {
      return Promise.reject(googleFailure('timeout'));
    }
    const controller = new AbortController();
    const requestRemaining = Math.min(operationRemaining, GOOGLE_REQUEST_TIMEOUT_MS);
    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        operation.signal.removeEventListener('abort', abort);
      };
      const fail = (code: 'cancelled' | 'timeout'): void => {
        if (settled) return;
        settled = true;
        cleanup();
        controller.abort();
        reject(googleFailure(code));
      };
      const abort = (): void => fail('cancelled');
      const timer = setTimeout(() => fail('timeout'), requestRemaining);
      operation.signal.addEventListener('abort', abort, { once: true });
      let pending: Promise<Response>;
      try {
        pending = Promise.resolve(fetcher(url, {
          method: 'GET',
          headers: { Accept: 'application/json', Authorization: `Bearer ${accessToken}` },
          redirect: 'manual',
          signal: controller.signal,
        }));
      } catch {
        settled = true;
        cleanup();
        reject(googleFailure('provider_unavailable'));
        return;
      }
      pending.then((rawResponse) => {
        if (settled) {
          if (rawResponse instanceof Response) cancelBody(rawResponse);
          return;
        }
        settled = true;
        cleanup();
        try { resolve(requireSuccessfulResponse(rawResponse)); } catch (error) { reject(error); }
      }, () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(googleFailure(operation.signal.aborted ? 'cancelled' : 'provider_unavailable'));
      });
    });
  };

  // The activity lists already carry the attachments, so one request answers for a whole page of
  // activities. Resources are then served from here without asking the provider again.
  const attachments = new Map<string, readonly LearningResource[]>();
  const leftOut = new LearningLeftOut('google_classroom', dependencies.linkedUserIds ?? null);
  let submissionRows: number | null = null;

  /** Stores an item only when Google says that it is for the whole class. */
  const readActivity = (value: unknown, courseId: string, source: ActivitySource): readonly LearningActivity[] => {
    const kind = `${source}:`;
    const row = readable(() => learningValidation.dataRecord(value));
    const rawId = readable(() => learningValidation.externalId(row?.id));
    const externalActivityId = rawId === null ? null : `${kind}${rawId}`;
    if (row?.assigneeMode !== 'ALL_STUDENTS') {
      leftOut.withheldActivity(kind, externalActivityId, row?.assigneeMode === 'INDIVIDUAL_STUDENTS');
      return [];
    }
    const activity = readable(() => mapActivity(value, connectionId, courseId, source, policy));
    if (activity === null) {
      leftOut.skippedActivity(kind, externalActivityId);
      return [];
    }
    attachments.set(activity.externalActivityId, mapResources(
      row.materials, connectionId, courseId, activity, policy, leftOut,
    ));
    return [activity];
  };

  const adapter: LearningProvider = {
    provider: 'google_classroom',
    leftOut,
    submissionRowsPerPage: () => submissionRows,

    async healthCheck(input: LearningHealthRequest): Promise<LearningProviderHealth> {
      const url = new URL('/v1/courses', GOOGLE_CLASSROOM_API_ORIGIN);
      addPageQuery(url, 1, null, 'nextPageToken');
      const response = await request(url, input.operation);
      cancelBody(response);
      return Object.freeze({
        connectionId, provider: 'google_classroom', healthy: 1,
        checkedAt: new Date(dependencies.now()).toISOString(), errorCode: null,
      });
    },

    async listCourses(input: LearningListCoursesRequest) {
      const url = new URL('/v1/courses', GOOGLE_CLASSROOM_API_ORIGIN);
      url.searchParams.append('courseStates', 'ACTIVE');
      url.searchParams.append('courseStates', 'ARCHIVED');
      addPageQuery(url, input.page.pageSize, input.page.pageToken, COURSE_FIELDS);
      const response = await request(url, input.operation);
      return readAndNormalizeLearningPage(response, input.operation, (value) => {
        const row = fieldsOf(value);
        return {
          items: pageList(row, 'courses').flatMap((item) => {
            const course = readable(() => normalizeLearningCourse(mapCourse(item, connectionId), policy));
            if (course === null) leftOut.skipped();
            return course === null ? [] : [course];
          }),
          requestPageToken: input.page.pageToken,
          nextPageToken: optionalPageToken(row.nextPageToken),
          pageNumber: input.page.pageNumber,
        };
      }, { kind: 'courses', urlPolicy: policy }, dependencies.now);
    },

    async syncCourse(input: LearningSyncCourseRequest): Promise<LearningCourse> {
      const url = new URL(`/v1/courses/${encodeURIComponent(input.subject.externalCourseId)}`, GOOGLE_CLASSROOM_API_ORIGIN);
      url.searchParams.set('fields', 'id,name,courseState,alternateLink,updateTime');
      const response = await request(url, input.operation);
      return mapCourse(await readBoundedJson(response, input.operation, dependencies.now), connectionId);
    },

    async syncEnrollments(input: LearningSyncEnrollmentsRequest) {
      const courseId = input.subject.externalCourseId;
      const phase = parsePhaseToken(input.page.pageToken, 'teachers', ['teachers', 'students']);
      const teachers = phase.phase === 'teachers';
      const collection = teachers ? 'teachers' : 'students';
      const url = new URL(
        `/v1/courses/${encodeURIComponent(courseId)}/${collection}`,
        GOOGLE_CLASSROOM_API_ORIGIN,
      );
      addPageQuery(url, input.page.pageSize, phase.token, teachers ? ROSTER_TEACHER_FIELDS : ROSTER_STUDENT_FIELDS);
      const response = await request(url, input.operation);
      return readAndNormalizeLearningPage(response, input.operation, (value) => {
        const row = fieldsOf(value);
        const next = optionalPageToken(row.nextPageToken);
        return {
          items: pageList(row, collection).flatMap((item) => {
            const enrollment = readable(() => mapRoster(item, connectionId, courseId, teachers ? 'TEACHER' : 'STUDENT'));
            if (enrollment !== null) return [enrollment];
            leftOut.skippedPerson(readable(() => learningValidation.externalId(fieldsOf(item).userId)));
            return [];
          }),
          requestPageToken: input.page.pageToken,
          nextPageToken: teachers
            ? phaseToken(next === null ? 'students' : 'teachers', next ?? '')
            : next === null ? null : phaseToken('students', next),
          pageNumber: input.page.pageNumber,
        };
      }, { kind: 'provider_enrollments' }, dependencies.now);
    },

    async syncActivities(input: LearningSyncActivitiesRequest) {
      const courseId = input.subject.externalCourseId;
      const phase = parsePhaseToken(input.page.pageToken, 'materials', ['materials', 'coursework']);
      const materials = phase.phase === 'materials';
      const collection = materials ? 'courseWorkMaterials' : 'courseWork';
      const url = new URL(
        `/v1/courses/${encodeURIComponent(courseId)}/${collection}`,
        GOOGLE_CLASSROOM_API_ORIGIN,
      );
      addPageQuery(url, input.page.pageSize, phase.token, materials ? MATERIAL_LIST_FIELDS : COURSEWORK_LIST_FIELDS);
      const response = await request(url, input.operation);
      return readAndNormalizeLearningPage(response, input.operation, (value) => {
        const responseKey = materials ? 'courseWorkMaterial' : 'courseWork';
        const row = fieldsOf(value);
        const next = optionalPageToken(row.nextPageToken);
        return {
          items: pageList(row, responseKey)
            .flatMap((item) => readActivity(item, courseId, materials ? 'material' : 'coursework')),
          requestPageToken: input.page.pageToken,
          nextPageToken: materials
            ? phaseToken(next === null ? 'coursework' : 'materials', next ?? '')
            : next === null ? null : phaseToken('coursework', next),
          pageNumber: input.page.pageNumber,
        };
      }, { kind: 'activities', urlPolicy: policy }, dependencies.now);
    },

    async syncResources(input: LearningSyncResourcesRequest) {
      if (input.page.pageToken !== null || input.page.pageNumber !== 1) learningValidation.invalid();
      const known = attachments.get(input.subject.externalActivityId) ?? learningValidation.invalid();
      return readAndNormalizeLearningPage(new Response(JSON.stringify(known)), input.operation, (value) => ({
        items: value, requestPageToken: null, nextPageToken: null, pageNumber: 1,
      }), { kind: 'resources', urlPolicy: policy }, dependencies.now);
    },

    async syncSubmissions(input: LearningSyncSubmissionsRequest) {
      const courseId = input.subject.externalCourseId;
      const learners = input.externalUserIds;
      // Classroom filters by one learner or not at all.
      if (
        input.subject.externalActivityId !== null || input.subject.externalEnrollmentId !== null
        || (learners !== null && learners.length !== 1)
      ) learningValidation.invalid();
      const url = new URL(
        `/v1/courses/${encodeURIComponent(courseId)}/courseWork/-/studentSubmissions`,
        GOOGLE_CLASSROOM_API_ORIGIN,
      );
      addPageQuery(url, input.page.pageSize, input.page.pageToken, SUBMISSION_FIELDS);
      if (learners !== null) url.searchParams.set('userId', learners[0]);
      const response = await request(url, input.operation);
      return readAndNormalizeLearningPage(response, input.operation, (value) => {
        const row = fieldsOf(value);
        const next = optionalPageToken(row.nextPageToken);
        const list = pageList(row, 'studentSubmissions');
        if (next !== null) submissionRows = Math.max(submissionRows ?? 1, list.length);
        return {
          items: list.flatMap((item) => {
            const raw = readable(() => learningValidation.dataRecord(item));
            const owner = readable(() => learningValidation.externalId(raw?.userId));
            // An answer about someone who was not asked for is refused as a whole.
            if (learners !== null && owner !== null && owner !== learners[0]) learningValidation.invalid();
            const rawWork = readable(() => learningValidation.externalId(raw?.courseWorkId));
            const activityId = rawWork === null ? null : `coursework:${rawWork}`;
            // Work that is a draft, deleted, left out, or newer than the activity list just read.
            if (activityId !== null && !attachments.has(activityId)) return [];
            const userId = owner ?? (learners === null ? null : learners[0]);
            if (!leftOut.needs(userId)) return [];
            const submission = readable(() => mapSubmission(item, connectionId, courseId));
            if (submission !== null) return [submission];
            leftOut.skippedSubmission(activityId, userId);
            return [];
          }),
          requestPageToken: input.page.pageToken,
          nextPageToken: next,
          pageNumber: input.page.pageNumber,
        };
      }, { kind: 'provider_submissions' }, dependencies.now);
    },

    async buildLaunchUrl(input: LearningBuildLaunchRequest) {
      const activityId = 'externalActivityId' in input.subject ? input.subject.externalActivityId : null;
      const url = classUrl(input.subject.externalCourseId, activityId);
      return Object.freeze({
        connectionId, provider: 'google_classroom',
        externalCourseId: input.subject.externalCourseId,
        externalActivityId: activityId,
        url,
      }) as unknown as LearningLaunchContract;
    },

    async normalizeNotification(input: LearningNormalizeNotificationRequest): Promise<LearningProviderNotification> {
      const row = learningValidation.exactRecord(input.payload, [
        'messageId', 'registrationId', 'collection', 'resourceId', 'receivedAt',
      ]);
      const messageId = learningValidation.externalId(row.messageId);
      learningValidation.externalId(row.registrationId);
      const collection = string(row.collection, 255);
      const externalCourseId = notificationResourceId(collection, row.resourceId);
      return Object.freeze({
        connectionId,
        provider: 'google_classroom',
        sourceEventId: messageId,
        externalCourseId,
        receivedAt: learningValidation.timestamp(row.receivedAt),
      });
    },
  };
  return Object.freeze(adapter);
}
