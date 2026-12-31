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
import { NOTHING_LEFT_OUT, type LearningKeptRow } from './learningLeftOut';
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
  /** Told after each page that has a next one; it can stop the read by throwing. */
  readonly afterPage?: (pagesRead: number) => void;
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
    options.afterPage?.(pageNumber);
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
 * The order of `linked` is kept, so what does not fit is always at its end.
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
  return Array.from({ length: groups }, (_, group) => linked.slice(
    Math.floor((group * linked.length) / groups), Math.floor(((group + 1) * linked.length) / groups),
  ));
}

/** A read that turned out to need more pages or bytes than are left. Its rows are dropped. */
class PagesShortError extends Error {}

/**
 * Reads the submissions, a few reads at a time. What does not fit in this synchronization is left
 * for the next one, instead of failing the same way every time.
 *
 * - A read reserves the pages it is expected to need, so that reads which run at the same time do not
 *   all stop half-way. The first page of the first read shows how many rows a page really has; the
 *   other reads wait for it.
 * - Only a finished read counts. People whose read did not finish or start are returned as `postponed`.
 * - The read of the person who comes first goes before the others: they leave it the bytes it is
 *   expected to need, and when it does not fit it starts again with fewer people, down to one. When not
 *   even that fits, the synchronization fails, whatever else was read: the next one would start with
 *   the same person and get no further, so that person would wait for ever.
 */
async function readSubmissions(input: {
  readonly groups: readonly (readonly string[] | null)[];
  readonly linked: readonly string[];
  readonly students: number;
  /** Work that is stored for each person, and the rows the provider sends for each person. */
  readonly assignments: number;
  readonly rowsPerLearner: number;
  readonly rowsPerPage: () => number | null;
  readonly operation: LearningOperationContext;
  readonly now: () => number;
  readonly budget: GlobalBudget;
  readonly call: (
    learners: readonly string[] | null, page: LearningPageRequest, operation: LearningOperationContext,
  ) => Promise<LearningProviderPage<LearningProviderSubmission>>;
}): Promise<{ readonly submissions: readonly LearningProviderSubmission[]; readonly postponed: readonly string[] }> {
  const { budget, operation, linked } = input;
  const queue = [...input.groups];
  const submissions: LearningProviderSubmission[] = [];
  const finished = new Set<string>();
  const failures: unknown[] = [];
  let limitError: LearningSynchronizationError | null = null;
  let reservedPages = 0;
  let reservedItems = 0;
  /** What the read of the first person is expected to take in total, while it runs. */
  let firstReadBytes = 0;
  /** Known after that read was too long once. */
  let bytesPerPage = 0;
  let stopped = false;
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => { release = resolve; });

  const freePages = (): number => operation.maxPages - budget.pageCount - reservedPages;
  const pagesFor = (group: readonly string[] | null): number => Math.max(1, Math.ceil(
    ((group === null ? input.students : group.length) * input.rowsPerLearner)
      / (input.rowsPerPage() ?? LEARNING_LIMITS.maxPageItems),
  ));
  const itemsFor = (group: readonly string[] | null): number => (group ?? linked).length * input.assignments;
  const fits = (group: readonly string[] | null): boolean => pagesFor(group) <= freePages()
    && itemsFor(group) <= operation.maxItems - budget.itemCount - reservedItems
    && pagesFor(group) * bytesPerPage <= operation.maxRawBytes - budget.rawBytes;
  const isFirst = (group: readonly string[] | null): boolean => !finished.has(linked[0])
    && (group === null || group[0] === linked[0]);

  const read = async (wanted: readonly string[] | null): Promise<void> => {
    const first = isFirst(wanted);
    let group = wanted;
    if (!fits(group)) {
      if (group === null) {
        queue.push(...linked.map((learner) => [learner]));
        return;
      }
      stopped = true;
      let room = group.length;
      while (room > 0 && !fits(group.slice(0, room))) room -= 1;
      if (room === 0 && !first) return;
      group = group.slice(0, Math.max(1, room));
    }
    // How many pages somebody needs is only an estimate, and a first page can be short or empty. Nobody can
    // read fewer than one person, so then only the real limits of the run count.
    const forced = first && (!fits(group) || group?.length === 1);
    const items = itemsFor(group);
    let pages = pagesFor(group);
    let pagesRead = 0;
    reservedPages += pages;
    reservedItems += items;
    // Counted apart from the rest until the read is complete; only the pages are really spent.
    const own: GlobalBudget = {
      itemCount: 0, rawBytes: 0, normalizedBytes: 0, uniquenessBytes: 0, keys: new Set<string>(),
      get pageCount() { return budget.pageCount; },
      set pageCount(value) {
        budget.pageCount = value;
        if (pages > 0) { pages -= 1; reservedPages -= 1; }
      },
    };
    try {
      const rows = await collectPages({
        operation, now: input.now, budget: own,
        call: (page, childOperation) => input.call(group, page, childOperation),
        uniquenessKey: learningProviderSubmissionSubjectKey,
        entityKind: 'submission',
        afterPage: (count) => {
          pagesRead = count;
          if (budget.rawBytes + own.rawBytes > operation.maxRawBytes) {
            throw new LearningSynchronizationError('pagination_limit', operation.scope.provider);
          }
          const more = Math.max(1, pagesFor(group) - count);
          if (!forced && more - pages > freePages()) throw new PagesShortError();
          if (first) {
            firstReadBytes = (own.rawBytes / count) * (count + more);
            if (!forced && budget.rawBytes + firstReadBytes > operation.maxRawBytes) throw new PagesShortError();
          }
          reservedPages += more - pages;
          pages = more;
          release();
        },
      });
      if (
        budget.itemCount + own.itemCount > operation.maxItems
        || budget.rawBytes + own.rawBytes + (first ? 0 : firstReadBytes) > operation.maxRawBytes
        || budget.normalizedBytes + own.normalizedBytes > operation.maxNormalizedBytes
        || budget.uniquenessBytes + own.uniquenessBytes > operation.maxUniqueKeyBytes
      ) throw new LearningSynchronizationError('pagination_limit', operation.scope.provider);
      budget.itemCount += own.itemCount;
      budget.rawBytes += own.rawBytes;
      budget.normalizedBytes += own.normalizedBytes;
      budget.uniquenessBytes += own.uniquenessBytes;
      submissions.push(...rows);
      for (const learner of group ?? linked) finished.add(learner);
    } catch (error) {
      const limit = error instanceof LearningSynchronizationError && error.code === 'pagination_limit';
      if (!limit && !(error instanceof PagesShortError)) throw error;
      if (limit) limitError = error;
      if (first && (group === null || group.length > 1)) {
        if (pagesRead > 0) bytesPerPage = own.rawBytes / pagesRead;
        // Now the size of a page is known, and that and the pages that are left say how many people fit.
        // When the list of the whole class was longer than expected, people are asked for one by one.
        if (group === null && pagesRead > 1) queue.unshift(...linked.map((learner) => [learner]));
        else queue.unshift(group);
      } else stopped = true;
    } finally {
      if (first) firstReadBytes = 0;
      reservedPages -= pages;
      reservedItems -= items;
    }
  };

  // Starts no more after a failure, and settles before it reports one.
  await Promise.all(Array.from({ length: PARALLEL_SUBMISSION_READS }, async (_, worker) => {
    if (worker > 0) await released;
    while (queue.length > 0 && (!stopped || isFirst(queue[0])) && failures.length === 0) {
      try { await read(queue.shift()!); } catch (error) { failures.push(error); }
      release();
    }
    release();
  }));
  if (failures.length > 0) throw failures[0];
  if (input.groups.length > 0 && !finished.has(linked[0])) {
    throw limitError ?? new LearningSynchronizationError('pagination_limit', operation.scope.provider);
  }
  return Object.freeze({
    submissions: Object.freeze(submissions),
    postponed: Object.freeze(input.groups.length === 0 ? [] : linked.filter((learner) => !finished.has(learner))),
  });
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
    // Someone who has not accepted the invitation has no work, and Canvas may refuse to be asked.
    const asked = new Set(resolvedEnrollments.map((item) => item.providerEnrollment)
      .filter((item) => item.role === 'student' && (item.state === 'active' || item.state === 'completed'))
      .map((item) => item.externalUserId));
    // In the order of the preloaded people, which starts where the last synchronization stopped.
    const linked = preResolvedPeople.filter((person) => asked.has(person.externalUserId));
    const assignments = activities.filter((item) => item.kind !== 'material').length;
    const students = enrollments.filter((item) => item.role === 'student').length;
    const linkedIds = linked.map((person) => person.externalUserId);
    const { submissions, postponed } = await readSubmissions({
      groups: submissionReads({
        providerKind, pagesLeft: operation.maxPages - budget.pageCount, assignments, students, linked: linkedIds,
      }),
      linked: linkedIds, students, assignments,
      rowsPerLearner: assignments + (providerAdapter.leftOut?.leftOutWork ?? 0),
      rowsPerPage: () => providerAdapter.submissionRowsPerPage?.() ?? null,
      operation, now, budget,
      call: (externalUserIds, page, childOperation) => invokeLearningProvider(providerAdapter, {
        method: 'syncSubmissions', request: {
          subject: { ...courseSubject, externalActivityId: null, externalEnrollmentId: null },
          externalUserIds, page, operation: childOperation,
        }, now,
      }),
    }).catch((error: unknown) => {
      const safe = classify(error, providerKind);
      // The sign-in was good a moment ago, so what is missing is a permission.
      throw new LearningSynchronizationError(safe.code === 'authentication_required' ? 'permission_denied' : safe.code, providerKind, {
        httpStatus: safe.httpStatus, retryAfterSeconds: safe.retryAfterSeconds, connectionAccepted: true,
      });
    });
    const postponedIds = new Set(postponed);
    const postponedPeople = linked.filter((person) => postponedIds.has(person.externalUserId));
    const leftOut = providerAdapter.leftOut?.summary(externalCourseId) ?? NOTHING_LEFT_OUT;
    checkActive(operation, now);
    const resolvedSubmissionValues = resolvedSubmissions(submissions, resolvedEnrollments, providerKind);
    checkActive(operation, now);
    const syncedAt = new Date(safeNow(now, providerKind)).toISOString();
    return await completeLearningCourseSync(db, ownLease, {
      course: courseValue as LearningCourse, urlPolicy, syncedAt,
      enrollments: resolvedEnrollments, activities, resources,
      submissions: resolvedSubmissionValues,
      leftOut: postponedPeople.length === 0 ? leftOut : {
        ...leftOut,
        postponedCount: postponedPeople.length, continueFrom: postponedPeople[0].personId,
        kept: [...leftOut.kept, ...postponedPeople.map((person): LearningKeptRow => (
          ['submission', null, person.externalEnrollmentId]
        ))],
      },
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
