import type { AppDb } from './appDb';
import {
  LearningAtomicLimitError,
  LearningCourseInactiveError,
  LearningIdentityConflictError,
  LEARNING_MAX_ATOMIC_ENTITIES,
  LEARNING_MAX_RESERVED_D1_QUERIES,
  LearningPersistenceError,
  LearningSyncConflictError,
  completeLearningCourseSync,
  failLearningSync,
  recoverExpiredLearningSync,
  startLearningSync,
  type LearningSyncCompletion,
  type LearningSyncLease,
  type ResolvedLearningEnrollment,
  type ResolvedLearningSubmission,
} from './learningDb';
import { NOTHING_LEFT_OUT } from './learningLeftOut';
import {
  LEARNING_LIMITS,
  LearningProviderError,
  learningActivitySubjectKey,
  learningProviderEnrollmentSubjectKey,
  learningProviderSubmissionSubjectKey,
  learningResourceSubjectKey,
  learningValidation,
  normalizeLearningConnectionUrlPolicy,
  type LearningConnectionUrlPolicy,
  type LearningCourse,
  type LearningErrorCode,
  type LearningProviderEnrollment,
  type LearningProviderKind,
  type LearningProviderSubmission,
  type LearningResource,
  type LearningSyncTrigger,
} from './learningModel';
import {
  invokeLearningProvider,
  normalizeLearningOperationContext,
  type LearningOperationContext,
  type LearningPageRequest,
  type LearningProvider,
  type LearningProviderPage,
} from './learningProvider';

export class LearningSynchronizationError extends Error {
  readonly code: LearningErrorCode;
  readonly provider: LearningProviderKind;
  readonly httpStatus: number | null;
  readonly retryAfterSeconds: number | null;
  /**
   * True when the provider refused only the submissions, after accepting the other reads of the same
   * run. The connection works, so it stays active and members keep their courses.
   */
  readonly connectionAccepted: boolean;

  constructor(
    code: LearningErrorCode,
    provider: LearningProviderKind,
    metadata: {
      readonly httpStatus: number | null; readonly retryAfterSeconds: number | null; readonly connectionAccepted?: boolean;
    } = { httpStatus: null, retryAfterSeconds: null },
  ) {
    super(code);
    this.name = 'LearningSynchronizationError';
    this.code = code;
    this.provider = provider;
    this.httpStatus = metadata.httpStatus;
    this.retryAfterSeconds = metadata.retryAfterSeconds;
    this.connectionAccepted = metadata.connectionAccepted ?? false;
    Object.freeze(this);
  }
}

/**
 * The course was unmapped or its program archived, so there is nothing to synchronize. This is not
 * a failure: nothing was changed and the connection keeps its state.
 */
export class LearningSyncPausedError extends LearningSynchronizationError {
  constructor(provider: LearningProviderKind) { super('cancelled', provider); }
}

/**
 * Query-free People identity input prepared by the caller in a separate,
 * explicitly budgeted phase. The containing array and every entry must be
 * frozen before synchronization starts.
 */
export interface PreResolvedLearningPerson {
  readonly connectionId: number;
  readonly provider: LearningProviderKind;
  readonly externalCourseId: string;
  readonly externalUserId: string;
  readonly externalEnrollmentId: string;
  readonly personId: number;
}

export interface SynchronizeLearningCourseInput {
  readonly provider: LearningProvider;
  readonly urlPolicy: LearningConnectionUrlPolicy;
  readonly connectionId: number;
  readonly providerKind: LearningProviderKind;
  readonly courseId: number;
  readonly externalCourseId: string;
  readonly trigger: LearningSyncTrigger;
  readonly operation: LearningOperationContext;
  readonly now: () => number;
  /** Caller-preloaded, query-free People mappings; the array and entries must be frozen. */
  readonly preResolvedPeople: readonly PreResolvedLearningPerson[];
  /** Queries owned by the containing Worker invocation outside this synchronization call. */
  readonly reservedInvocationQueries?: number;
}

interface GlobalBudget {
  pageCount: number;
  itemCount: number;
  rawBytes: number;
  normalizedBytes: number;
  uniquenessBytes: number;
  readonly keys: Set<string>;
}

function safeNow(now: () => number, providerKind: LearningProviderKind): number {
  let value: unknown;
  try { value = now(); } catch { throw new LearningSynchronizationError('invalid_request', providerKind); }
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new LearningSynchronizationError('invalid_request', providerKind);
  }
  return value as number;
}

function checkActive(operation: LearningOperationContext, now: () => number): void {
  if (operation.signal.aborted) throw new LearningSynchronizationError('cancelled', operation.scope.provider);
  if (safeNow(now, operation.scope.provider) >= Date.parse(operation.deadlineAt)) {
    throw new LearningSynchronizationError('timeout', operation.scope.provider);
  }
}

function scopedOperation(
  base: LearningOperationContext,
  externalActivityId: string | null,
  externalEnrollmentId: string | null,
  now: () => number,
): LearningOperationContext {
  try {
    return normalizeLearningOperationContext({
      ...base,
      scope: {
        provider: base.scope.provider,
        connectionId: base.scope.connectionId,
        externalCourseId: base.scope.externalCourseId,
        externalActivityId,
        externalEnrollmentId,
      },
    }, safeNow(now, base.scope.provider));
  } catch (error) {
    if (error instanceof LearningSynchronizationError) throw error;
    throw new LearningSynchronizationError('invalid_request', base.scope.provider);
  }
}

function addPageToBudget<T extends object>(
  page: LearningProviderPage<T>,
  operation: LearningOperationContext,
  budget: GlobalBudget,
  uniquenessKey: (item: T) => string,
  entityKind: 'enrollment' | 'activity' | 'resource' | 'submission',
): void {
  budget.rawBytes += page.responseBytes;
  if (budget.rawBytes > operation.maxRawBytes) {
    throw new LearningSynchronizationError('pagination_limit', operation.scope.provider);
  }
  for (const item of page.items) {
    let json: string;
    let key: string;
    try {
      json = JSON.stringify(item);
      key = JSON.stringify([entityKind, uniquenessKey(item)]);
    } catch {
      throw new LearningSynchronizationError('malformed_response', operation.scope.provider);
    }
    const itemBytes = learningValidation.utf8Bytes(json);
    const keyBytes = learningValidation.utf8Bytes(key);
    budget.itemCount += 1;
    budget.normalizedBytes += itemBytes;
    if (!budget.keys.has(key)) {
      budget.keys.add(key);
      budget.uniquenessBytes += keyBytes;
    } else {
      throw new LearningSynchronizationError('malformed_response', operation.scope.provider);
    }
    if (
      budget.itemCount > operation.maxItems
      || budget.normalizedBytes > operation.maxNormalizedBytes
      || budget.uniquenessBytes > operation.maxUniqueKeyBytes
    ) throw new LearningSynchronizationError('pagination_limit', operation.scope.provider);
  }
}

async function collectPages<T extends object>(options: {
  readonly operation: LearningOperationContext;
  readonly now: () => number;
  readonly budget: GlobalBudget;
  readonly call: (page: LearningPageRequest, operation: LearningOperationContext) => Promise<LearningProviderPage<T>>;
  readonly uniquenessKey: (item: T) => string;
  readonly entityKind: 'enrollment' | 'activity' | 'resource' | 'submission';
}): Promise<readonly T[]> {
  let pageNumber = 1;
  let pageToken: string | null = null;
  const seenTokens = new Set<string>();
  const items: T[] = [];
  while (true) {
    checkActive(options.operation, options.now);
    // Counted before the request, because several lists may be read at the same time. Resources
    // arrived with their activity, so they send no request and use no page.
    if (options.entityKind !== 'resource') {
      if (options.budget.pageCount >= options.operation.maxPages) {
        throw new LearningSynchronizationError('pagination_limit', options.operation.scope.provider);
      }
      options.budget.pageCount += 1;
    }
    const request = Object.freeze({
      pageSize: Math.min(LEARNING_LIMITS.maxPageItems, options.operation.maxItems),
      pageNumber,
      pageToken,
    });
    const page = await options.call(request, options.operation);
    addPageToBudget(page, options.operation, options.budget, options.uniquenessKey, options.entityKind);
    items.push(...page.items);
    if (page.nextPageToken === null) return Object.freeze(items);
    if (seenTokens.has(page.nextPageToken)) {
      throw new LearningSynchronizationError('malformed_response', options.operation.scope.provider);
    }
    seenTokens.add(page.nextPageToken);
    pageToken = page.nextPageToken;
    pageNumber += 1;
    if (pageNumber > LEARNING_LIMITS.maxPages) {
      throw new LearningSynchronizationError('pagination_limit', options.operation.scope.provider);
    }
  }
}

const PARALLEL_SUBMISSION_READS = 4;
/** Keeps a Canvas next-page address, which repeats every learner id, inside the page-token limit. */
const CANVAS_LEARNERS_PER_READ = 15;

/**
 * Splits the submissions of a course into independent paged reads; each entry names the learners
 * of one read, and null reads the whole class. Only linked learners are asked for. Classroom can
 * filter by one learner only, so when a read per learner does not fit in the pages that are left,
 * the class is read as one list and the records of everyone else are dropped, never stored.
 */
export function submissionReads(input: {
  readonly providerKind: LearningProviderKind;
  readonly pagesLeft: number;
  readonly assignments: number;
  readonly students: number;
  readonly linked: readonly string[];
}): readonly (readonly string[] | null)[] {
  const { linked, assignments } = input;
  if (linked.length === 0 || assignments === 0) return [];
  const pages = (learners: number) => Math.ceil((learners * assignments) / LEARNING_LIMITS.maxPageItems);
  if (input.providerKind === 'google_classroom') {
    const perLearner = linked.length * pages(1);
    return perLearner <= input.pagesLeft || perLearner <= pages(input.students)
      ? linked.map((learner) => [learner]) : [null];
  }
  const groups = Math.max(
    Math.ceil(linked.length / CANVAS_LEARNERS_PER_READ),
    Math.min(PARALLEL_SUBMISSION_READS, linked.length, pages(linked.length)),
  );
  return Array.from({ length: groups }, (_, group) => linked.filter((_id, index) => index % groups === group));
}

/** Runs a few reads at a time, starts no more after a failure, and settles before it reports one. */
async function inParallel<T>(tasks: readonly (() => Promise<T>)[]): Promise<readonly T[]> {
  const results: T[] = [];
  const failures: unknown[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL_SUBMISSION_READS, tasks.length) }, async () => {
    while (next < tasks.length && failures.length === 0) {
      const index = next;
      next += 1;
      try { results[index] = await tasks[index](); } catch (error) { failures.push(error); }
    }
  }));
  if (failures.length > 0) throw failures[0];
  return results;
}

function subjectFor(operation: LearningOperationContext) {
  if (operation.scope.externalCourseId === null) {
    throw new LearningSynchronizationError('invalid_request', operation.scope.provider);
  }
  return Object.freeze({
    connectionId: operation.scope.connectionId,
    provider: operation.scope.provider,
    externalCourseId: operation.scope.externalCourseId,
  });
}

function normalizePreResolvedPeople(
  value: unknown,
  operation: LearningOperationContext,
): readonly PreResolvedLearningPerson[] {
  try {
    if (!Object.isFrozen(value)) throw new Error('invalid');
    const candidates = learningValidation.dataArray(value, LEARNING_MAX_ATOMIC_ENTITIES);
    if (candidates.length > operation.maxItems) throw new Error('invalid');
    const externalUserIds = new Set<string>();
    const externalEnrollmentIds = new Set<string>();
    const personIds = new Set<number>();
    const normalized: PreResolvedLearningPerson[] = [];
    for (const candidate of candidates) {
      if (!Object.isFrozen(candidate)) throw new Error('invalid');
      const row = learningValidation.exactRecord(candidate, [
        'connectionId', 'provider', 'externalCourseId', 'externalUserId',
        'externalEnrollmentId', 'personId',
      ]);
      const connectionId = learningValidation.integer(row.connectionId, 1, LEARNING_LIMITS.databaseInteger);
      const provider = learningValidation.oneOf(row.provider, ['google_classroom', 'canvas'] as const);
      const externalCourseId = learningValidation.externalId(row.externalCourseId);
      const externalUserId = learningValidation.externalId(row.externalUserId);
      const externalEnrollmentId = learningValidation.externalId(row.externalEnrollmentId);
      const personId = learningValidation.integer(row.personId, 1, LEARNING_LIMITS.databaseInteger);
      if (
        connectionId !== operation.scope.connectionId
        || provider !== operation.scope.provider
        || externalCourseId !== operation.scope.externalCourseId
        || externalUserIds.has(externalUserId)
        || externalEnrollmentIds.has(externalEnrollmentId)
        || personIds.has(personId)
      ) throw new Error('invalid');
      externalUserIds.add(externalUserId);
      externalEnrollmentIds.add(externalEnrollmentId);
      personIds.add(personId);
      normalized.push(Object.freeze({
        connectionId, provider, externalCourseId, externalUserId, externalEnrollmentId, personId,
      }));
    }
    return Object.freeze(normalized);
  } catch {
    throw new LearningSynchronizationError('invalid_request', operation.scope.provider);
  }
}

function resolvePreloadedEnrollments(
  enrollments: readonly LearningProviderEnrollment[],
  preResolvedPeople: readonly PreResolvedLearningPerson[],
  operation: LearningOperationContext,
  now: () => number,
): readonly ResolvedLearningEnrollment[] {
  const byExternalUserId = new Map<string, PreResolvedLearningPerson>();
  const byExternalEnrollmentId = new Map<string, PreResolvedLearningPerson>();
  for (const person of preResolvedPeople) {
    checkActive(operation, now);
    byExternalUserId.set(person.externalUserId, person);
    byExternalEnrollmentId.set(person.externalEnrollmentId, person);
  }
  const resolved: ResolvedLearningEnrollment[] = [];
  for (const providerEnrollment of enrollments) {
    checkActive(operation, now);
    const byUser = byExternalUserId.get(providerEnrollment.externalUserId);
    const byEnrollment = byExternalEnrollmentId.get(providerEnrollment.externalEnrollmentId);
    if (byUser === undefined && byEnrollment === undefined) continue;
    if (
      byUser === undefined
      || byEnrollment === undefined
      || byUser !== byEnrollment
      || byUser.externalUserId !== providerEnrollment.externalUserId
      || byUser.externalEnrollmentId !== providerEnrollment.externalEnrollmentId
    ) {
      throw new LearningSynchronizationError('malformed_response', operation.scope.provider);
    }
    resolved.push(Object.freeze({ providerEnrollment, personId: byUser.personId }));
  }
  return Object.freeze(resolved);
}

function resolvedSubmissions(
  submissions: readonly LearningProviderSubmission[],
  enrollments: readonly ResolvedLearningEnrollment[],
  providerKind: LearningProviderKind,
): readonly ResolvedLearningSubmission[] {
  const enrollmentById = new Map(enrollments.map((item) => [
    item.providerEnrollment.externalEnrollmentId, item,
  ]));
  const resolved: ResolvedLearningSubmission[] = [];
  for (const providerSubmission of submissions) {
    const enrollment = enrollmentById.get(providerSubmission.externalEnrollmentId);
    if (!enrollment) continue;
    if (enrollment.providerEnrollment.externalUserId !== providerSubmission.externalUserId) {
      throw new LearningSynchronizationError('malformed_response', providerKind);
    }
    resolved.push(Object.freeze({ providerSubmission, personId: enrollment.personId }));
  }
  return Object.freeze(resolved);
}

function classify(error: unknown, providerKind: LearningProviderKind): LearningSynchronizationError {
  if (error instanceof LearningSynchronizationError) return error;
  if (error instanceof LearningProviderError) return new LearningSynchronizationError(error.code, providerKind, {
    httpStatus: error.httpStatus, retryAfterSeconds: error.retryAfterSeconds,
  });
  if (error instanceof LearningAtomicLimitError) {
    return new LearningSynchronizationError('pagination_limit', providerKind);
  }
  if (error instanceof LearningCourseInactiveError) return new LearningSyncPausedError(providerKind);
  if (error instanceof LearningIdentityConflictError) return new LearningSynchronizationError('malformed_response', providerKind);
  if (error instanceof LearningPersistenceError) return new LearningSynchronizationError('provider_unavailable', providerKind);
  if (error instanceof LearningSyncConflictError) return new LearningSynchronizationError('invalid_request', providerKind);
  return new LearningSynchronizationError('provider_unavailable', providerKind);
}

export async function synchronizeLearningCourse(
  db: AppDb,
  rawInput: SynchronizeLearningCourseInput,
): Promise<LearningSyncCompletion> {
  let ownLease: LearningSyncLease | null = null;
  let providerKind: LearningProviderKind = 'canvas';
  let now: (() => number) = () => Date.now();
  try {
    try {
      if (rawInput && typeof rawInput === 'object') {
        const descriptor = Object.getOwnPropertyDescriptor(rawInput, 'providerKind');
        if (descriptor && 'value' in descriptor
          && (descriptor.value === 'google_classroom' || descriptor.value === 'canvas')) {
          providerKind = descriptor.value;
        }
      }
    } catch { /* the exact validator below owns malformed objects */ }
    let input: Record<string, unknown>;
    try {
      const hasReservation = Object.prototype.hasOwnProperty.call(rawInput, 'reservedInvocationQueries');
      input = learningValidation.exactRecord(rawInput, [
        'provider', 'urlPolicy', 'connectionId', 'providerKind', 'courseId', 'externalCourseId',
        'trigger', 'operation', 'now', 'preResolvedPeople',
        ...(hasReservation ? ['reservedInvocationQueries'] : []),
      ]);
    } catch {
      throw new LearningSynchronizationError('invalid_request', providerKind);
    }
    providerKind = learningValidation.oneOf(input.providerKind, ['google_classroom', 'canvas'] as const);
    const connectionId = learningValidation.integer(input.connectionId, 1, LEARNING_LIMITS.databaseInteger);
    const courseId = learningValidation.integer(input.courseId, 1, LEARNING_LIMITS.databaseInteger);
    const externalCourseId = learningValidation.externalId(input.externalCourseId);
    const trigger = learningValidation.oneOf(input.trigger, ['manual', 'scheduled', 'notification'] as const);
    const reservedInvocationQueries = input.reservedInvocationQueries === undefined
      ? 0
      : learningValidation.integer(
        input.reservedInvocationQueries, 0, LEARNING_MAX_RESERVED_D1_QUERIES,
      );
    if (typeof input.now !== 'function') {
      throw new LearningSynchronizationError('invalid_request', providerKind);
    }
    now = input.now as () => number;
    const current = safeNow(now, providerKind);
    let operation: LearningOperationContext;
    let urlPolicy: LearningConnectionUrlPolicy;
    try {
      operation = normalizeLearningOperationContext(input.operation, current);
      urlPolicy = normalizeLearningConnectionUrlPolicy(input.urlPolicy);
    } catch {
      throw new LearningSynchronizationError('invalid_request', providerKind);
    }
    if (
      operation.scope.provider !== providerKind
      || operation.scope.connectionId !== connectionId
      || operation.scope.externalCourseId !== externalCourseId
      || operation.scope.externalActivityId !== null
      || operation.scope.externalEnrollmentId !== null
      || urlPolicy.provider !== providerKind
      || urlPolicy.connectionId !== connectionId
      || operation.maxItems > LEARNING_MAX_ATOMIC_ENTITIES
    ) throw new LearningSynchronizationError('invalid_request', providerKind);
    const preResolvedPeople = normalizePreResolvedPeople(input.preResolvedPeople, operation);

    ownLease = await startLearningSync(db, {
      connectionId, provider: providerKind, courseId, externalCourseId,
      trigger, startedAt: operation.startedAt, urlPolicy, leaseExpiresAt: operation.deadlineAt,
    });
    checkActive(operation, now);
    const providerAdapter = input.provider as LearningProvider;
    const courseSubject = subjectFor(operation);
    const courseValue = await invokeLearningProvider(providerAdapter, {
      method: 'syncCourse', request: { subject: courseSubject, operation }, now, urlPolicy,
    });
    const budget: GlobalBudget = {
      pageCount: 0, itemCount: 0, rawBytes: 0, normalizedBytes: 0, uniquenessBytes: 0,
      keys: new Set<string>(),
    };
    const enrollments = await collectPages({
      operation, now, budget,
      call: (page, childOperation) => invokeLearningProvider(providerAdapter, {
        method: 'syncEnrollments', request: { subject: courseSubject, page, operation: childOperation }, now,
      }),
      uniquenessKey: learningProviderEnrollmentSubjectKey,
      entityKind: 'enrollment',
    });
    const activities = await collectPages({
      operation, now, budget,
      call: (page, childOperation) => invokeLearningProvider(providerAdapter, {
        method: 'syncActivities', request: { subject: courseSubject, page, operation: childOperation }, now, urlPolicy,
      }),
      uniquenessKey: learningActivitySubjectKey,
      entityKind: 'activity',
    });

    const resources: LearningResource[] = [];
    for (const activity of activities) {
      resources.push(...await collectPages({
        operation: scopedOperation(operation, activity.externalActivityId, null, now), now, budget,
        call: (page, childOperation) => invokeLearningProvider(providerAdapter, {
          method: 'syncResources', request: {
            subject: { ...courseSubject, externalActivityId: activity.externalActivityId }, page, operation: childOperation,
          }, now, urlPolicy,
        }),
        uniquenessKey: learningResourceSubjectKey,
        entityKind: 'resource',
      }));
    }
    const resolvedEnrollments = resolvePreloadedEnrollments(
      enrollments, preResolvedPeople, operation, now,
    );
    const groups = submissionReads({
      providerKind, pagesLeft: operation.maxPages - budget.pageCount,
      assignments: activities.filter((item) => item.kind !== 'material').length,
      students: enrollments.filter((item) => item.role === 'student').length,
      linked: resolvedEnrollments.map((item) => item.providerEnrollment)
        // Someone who has not accepted the invitation has no work, and Canvas may refuse to be asked.
        .filter((item) => item.role === 'student' && (item.state === 'active' || item.state === 'completed'))
        .map((item) => item.externalUserId),
    });
    const submissions = (await inParallel(groups.map((externalUserIds) => () => collectPages({
      operation, now, budget,
      call: (page, childOperation) => invokeLearningProvider(providerAdapter, {
        method: 'syncSubmissions', request: {
          subject: { ...courseSubject, externalActivityId: null, externalEnrollmentId: null },
          externalUserIds, page, operation: childOperation,
        }, now,
      }),
      uniquenessKey: learningProviderSubmissionSubjectKey,
      entityKind: 'submission',
    }))).catch((error: unknown) => {
      const safe = classify(error, providerKind);
      // The sign-in was good a moment ago, so what is missing is a permission.
      throw new LearningSynchronizationError(safe.code === 'authentication_required' ? 'permission_denied' : safe.code, providerKind, {
        httpStatus: safe.httpStatus, retryAfterSeconds: safe.retryAfterSeconds, connectionAccepted: true,
      });
    })).flat();
    checkActive(operation, now);
    const resolvedSubmissionValues = resolvedSubmissions(submissions, resolvedEnrollments, providerKind);
    checkActive(operation, now);
    const syncedAt = new Date(safeNow(now, providerKind)).toISOString();
    return await completeLearningCourseSync(db, ownLease, {
      course: courseValue as LearningCourse, urlPolicy, syncedAt,
      enrollments: resolvedEnrollments, activities, resources,
      submissions: resolvedSubmissionValues,
      leftOut: providerAdapter.leftOut?.summary(externalCourseId) ?? NOTHING_LEFT_OUT,
    }, () => checkActive(operation, now), reservedInvocationQueries);
  } catch (error) {
    const safe = classify(error, providerKind);
    if (ownLease !== null) {
      let finishedAt = ownLease.leaseExpiresAt;
      try {
        finishedAt = new Date(safeNow(now, providerKind)).toISOString();
      } catch { /* preserve the original classified failure and use the bounded lease deadline */ }
      try {
        if (Date.parse(finishedAt) >= Date.parse(ownLease.leaseExpiresAt)) {
          await recoverExpiredLearningSync(db, ownLease, { finishedAt, errorCode: safe.code });
        } else {
          await failLearningSync(db, ownLease, { finishedAt, errorCode: safe.code });
        }
      } catch {
        throw new LearningSynchronizationError('provider_unavailable', providerKind);
      }
    }
    throw safe;
  }
}
