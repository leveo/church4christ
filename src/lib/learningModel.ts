/**
 * Provider-neutral Learning records.
 *
 * All normalizers in this module use an exact-field policy: inputs must be
 * data-only plain objects and every field must be explicitly named by the
 * contract. This deliberately rejects future/unknown fields at the provider
 * boundary, including content, grade, answer, comment, rubric, file-byte,
 * credential, token, raw-body, and provider-message carriers.
 */

import { GOOGLE_CLASSROOM_LAUNCH_ORIGIN, YOUTUBE_EMBED_ORIGIN } from './learningProviderUrls';

export const LEARNING_PROVIDERS = Object.freeze(['google_classroom', 'canvas'] as const);
export type LearningProviderKind = (typeof LEARNING_PROVIDERS)[number];

export const LEARNING_CONNECTION_STATUSES = Object.freeze(['pending', 'active', 'error', 'disabled'] as const);
export type LearningConnectionStatus = (typeof LEARNING_CONNECTION_STATUSES)[number];

export const LEARNING_IDENTITY_STATUSES = Object.freeze(['active', 'disabled', 'conflict'] as const);
export type LearningIdentityStatus = (typeof LEARNING_IDENTITY_STATUSES)[number];

export const LEARNING_COURSE_LIFECYCLE_STATES = Object.freeze(['active', 'archived', 'deleted'] as const);
export type LearningCourseLifecycleState = (typeof LEARNING_COURSE_LIFECYCLE_STATES)[number];

export const LEARNING_ENROLLMENT_ROLES = Object.freeze(['student', 'teacher', 'observer'] as const);
export type LearningEnrollmentRole = (typeof LEARNING_ENROLLMENT_ROLES)[number];

export const LEARNING_ENROLLMENT_STATES = Object.freeze(['active', 'invited', 'completed', 'inactive'] as const);
export type LearningEnrollmentState = (typeof LEARNING_ENROLLMENT_STATES)[number];

export const LEARNING_ACTIVITY_KINDS = Object.freeze(['material', 'assignment', 'quiz'] as const);
export type LearningActivityKind = (typeof LEARNING_ACTIVITY_KINDS)[number];

export const LEARNING_ACTIVITY_LIFECYCLE_STATES = Object.freeze(['draft', 'published', 'archived', 'deleted'] as const);
export type LearningActivityLifecycleState = (typeof LEARNING_ACTIVITY_LIFECYCLE_STATES)[number];

export const LEARNING_RESOURCE_KINDS = Object.freeze(['youtube', 'provider_file', 'link'] as const);
export type LearningResourceKind = (typeof LEARNING_RESOURCE_KINDS)[number];

export const LEARNING_SUBMISSION_STATES = Object.freeze(['not_submitted', 'submitted', 'returned', 'excused'] as const);
export type LearningSubmissionState = (typeof LEARNING_SUBMISSION_STATES)[number];

export const LEARNING_EVENT_TYPES = Object.freeze([
  'enrolled',
  'resource_opened',
  'assignment_submitted',
  'quiz_submitted',
  'submission_returned',
  'course_completed',
] as const);
export type LearningEventType = (typeof LEARNING_EVENT_TYPES)[number];

export const LEARNING_SYNC_TRIGGERS = Object.freeze(['manual', 'scheduled', 'notification'] as const);
export type LearningSyncTrigger = (typeof LEARNING_SYNC_TRIGGERS)[number];

export const LEARNING_SYNC_STATUSES = Object.freeze(['running', 'succeeded', 'failed', 'cancelled'] as const);
export type LearningSyncStatus = (typeof LEARNING_SYNC_STATUSES)[number];

export const LEARNING_ERROR_CODES = Object.freeze([
  'invalid_request',
  'authentication_required',
  'permission_denied',
  'not_found',
  'rate_limited',
  'provider_unavailable',
  'malformed_response',
  'response_too_large',
  'pagination_limit',
  'conflict',
  'timeout',
  'cancelled',
  'internal_error',
] as const);
export type LearningErrorCode = (typeof LEARNING_ERROR_CODES)[number];

export const LEARNING_LIMITS = Object.freeze({
  databaseInteger: 2_147_483_647,
  connectionDisplayNameBytes: 120,
  courseDisplayNameBytes: 200,
  titleBytes: 300,
  externalIdBytes: 255,
  urlBytes: 2_048,
  mimeTypeBytes: 127,
  errorCodeBytes: 64,
  paginationTokenBytes: 1_024,
  maxPageItems: 100,
  maxPages: 100,
  maxPageBytes: 1_048_576,
  maxItemBytes: 65_536,
  maxSyncItems: 100_000,
  maxSyncBytes: 10_485_760,
  maxRetryAfterSeconds: 86_400,
  maxSubmissionAttempts: 1_000,
  maxSyncAttempts: 10,
} as const);

export type LearningIntegerBoolean = 0 | 1;

export interface LearningConnectionUrlPolicy extends LearningProviderSubject {
  readonly baseUrl: string | null;
  readonly providerLaunchOrigins: readonly string[];
  readonly providerFileOrigins: readonly string[];
  readonly externalLinkOrigins: readonly string[];
}

export const LEARNING_URL_ROLES = Object.freeze([
  'provider_launch', 'provider_file', 'external_link',
] as const);
export type LearningUrlRole = (typeof LEARNING_URL_ROLES)[number];

export interface LearningLaunchSubject extends LearningCourseSubject {
  readonly externalActivityId: string | null;
}

export interface LearningLaunchContract extends LearningLaunchSubject {
  readonly url: string;
  readonly origin: string;
}

export interface LearningDevelopmentEndpoint {
  readonly nonPersistedDevelopmentEndpoint: true;
  readonly url: string;
}

export interface LearningProviderSubject {
  readonly connectionId: number;
  readonly provider: LearningProviderKind;
}

export interface LearningCourseSubject extends LearningProviderSubject {
  readonly externalCourseId: string;
}

export interface LearningIdentitySubject extends LearningProviderSubject {
  readonly externalUserId: string;
}

export interface LearningActivitySubject extends LearningCourseSubject {
  readonly externalActivityId: string;
}

export interface LearningConnection extends LearningProviderSubject {
  readonly displayName: string;
  readonly baseUrl: string | null;
  readonly status: LearningConnectionStatus;
  readonly revision: number;
  readonly lastSuccessfulSyncAt: string | null;
  readonly lastErrorCode: LearningErrorCode | null;
}

export interface LearningCourse extends LearningCourseSubject {
  readonly displayName: string;
  readonly launchUrl: string;
  readonly lifecycleState: LearningCourseLifecycleState;
  readonly providerUpdatedAt: string | null;
  readonly lastSyncedAt: string | null;
}

export interface LearningIdentity extends LearningIdentitySubject {
  readonly personId: number;
  readonly status: LearningIdentityStatus;
}

export interface LearningEnrollment extends LearningCourseSubject, LearningIdentitySubject {
  readonly personId: number;
  readonly externalEnrollmentId: string;
  readonly role: LearningEnrollmentRole;
  readonly state: LearningEnrollmentState;
  readonly lastSyncedAt: string | null;
}

/** Provider roster data before a later persistence layer resolves a local Person. */
export interface LearningProviderEnrollment extends LearningCourseSubject, LearningIdentitySubject {
  readonly externalEnrollmentId: string;
  readonly role: LearningEnrollmentRole;
  readonly state: LearningEnrollmentState;
}

/**
 * Provider submission data before persistence resolves the external identity
 * and synthetic enrollment to local Person/enrollment rows and builds a
 * LearningSubmissionSnapshot.
 */
export interface LearningProviderSubmission extends LearningActivitySubject, LearningIdentitySubject {
  readonly externalEnrollmentId: string;
  readonly status: LearningSubmissionState;
  readonly late: LearningIntegerBoolean;
  readonly attemptNumber: number;
  readonly submittedAt: string | null;
  readonly returnedAt: string | null;
  readonly providerUpdatedAt: string | null;
}

export interface GoogleClassroomRosterRecord extends LearningCourseSubject, LearningIdentitySubject {
  readonly role: 'STUDENT' | 'TEACHER';
  readonly state: 'ACTIVE' | 'INVITED' | 'COMPLETED' | 'INACTIVE';
}

export interface CanvasEnrollmentRecord extends LearningCourseSubject, LearningIdentitySubject {
  readonly type:
    | 'StudentEnrollment'
    | 'TeacherEnrollment'
    | 'TaEnrollment'
    | 'DesignerEnrollment'
    | 'ObserverEnrollment';
  readonly state:
    | 'active'
    | 'invited'
    | 'creation_pending'
    | 'completed'
    | 'inactive'
    | 'deleted'
    | 'rejected';
}

export interface LearningActivity extends LearningActivitySubject {
  readonly title: string;
  readonly kind: LearningActivityKind;
  readonly lifecycleState: LearningActivityLifecycleState;
  readonly launchUrl: string;
  readonly dueAt: string | null;
  readonly publishedAt: string | null;
  readonly providerUpdatedAt: string | null;
  readonly lastSyncedAt: string | null;
}

export interface LearningResource extends LearningActivitySubject {
  readonly externalResourceId: string;
  readonly title: string;
  readonly kind: LearningResourceKind;
  readonly launchUrl: string;
  readonly youtubeVideoId: string | null;
  readonly mimeType: string | null;
  readonly sizeBytes: number | null;
  readonly providerUpdatedAt: string | null;
}

export interface LearningSubmissionSnapshot extends LearningActivitySubject, LearningIdentitySubject {
  readonly activityKind: 'assignment' | 'quiz';
  readonly personId: number;
  readonly externalEnrollmentId: string;
  readonly status: LearningSubmissionState;
  readonly late: LearningIntegerBoolean;
  readonly attemptNumber: number;
  readonly submittedAt: string | null;
  readonly returnedAt: string | null;
  readonly providerUpdatedAt: string | null;
  readonly syncedAt: string;
}

export interface LearningActivityEvent extends LearningProviderSubject {
  readonly id: string;
  readonly sourceEventId: string;
  readonly eventType: LearningEventType;
  readonly personId: number;
  readonly identityLinkId: number;
  readonly enrollmentId: number;
  readonly courseId: number;
  readonly activityId: number | null;
  readonly activityKind: LearningActivityKind | null;
  readonly occurredAt: string;
  readonly ingestedAt: string;
}

export interface NormalizedYouTube {
  readonly videoId: string;
  readonly embedUrl: string;
}

export interface LearningProviderErrorMetadata {
  readonly code: LearningErrorCode;
  readonly provider: LearningProviderKind;
  readonly httpStatus: number | null;
  readonly retryAfterSeconds: number | null;
}

export class LearningValidationError extends Error {
  readonly code = 'learning_invalid_input' as const;

  constructor() {
    super('Learning input is invalid');
    this.name = 'LearningValidationError';
  }
}

export class LearningProviderError extends Error implements LearningProviderErrorMetadata {
  readonly code: LearningErrorCode;
  readonly provider: LearningProviderKind;
  readonly httpStatus: number | null;
  readonly retryAfterSeconds: number | null;

  constructor(input: unknown) {
    const metadata = normalizeLearningProviderErrorMetadata(input);
    super(`Learning provider request failed: ${metadata.code}`);
    this.name = 'LearningProviderError';
    this.code = metadata.code;
    this.provider = metadata.provider;
    this.httpStatus = metadata.httpStatus;
    this.retryAfterSeconds = metadata.retryAfterSeconds;
    Object.freeze(this);
  }
}

const utf8 = new TextEncoder();
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/u;
const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/u;
const TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/u;
const INVALID_PERCENT_RE = /%(?![0-9a-f]{2})/iu;
const AMBIGUOUS_PERCENT_RE = /%(?:0[0-9a-f]|1[0-9a-f]|7f|25|2e|2f|5c|23|3f|40)/iu;

function invalid(): never {
  throw new LearningValidationError();
}

function dataRecord(value: unknown): Record<string, unknown> {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid();
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) invalid();
    const descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<PropertyKey, PropertyDescriptor>;
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of Reflect.ownKeys(descriptors)) {
      if (typeof key !== 'string') invalid();
      const descriptor = descriptors[key];
      if (!descriptor || !('value' in descriptor)) invalid();
      result[key] = descriptor.value;
    }
    return result;
  } catch {
    return invalid();
  }
}

function dataArray(value: unknown, maximumLength: number): readonly unknown[] {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) invalid();
    const descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<PropertyKey, PropertyDescriptor>;
    const keys = Reflect.ownKeys(descriptors);
    if (keys.some((key) => typeof key !== 'string')) invalid();
    const lengthDescriptor = descriptors.length;
    const length = lengthDescriptor?.value;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0 || length > maximumLength) {
      invalid();
    }
    if (keys.length !== length + 1) invalid();
    const result: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      const descriptor = descriptors[String(index)];
      if (!descriptor || !('value' in descriptor)) invalid();
      result[index] = descriptor.value;
    }
    return Object.freeze(result);
  } catch {
    return invalid();
  }
}

function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const row = dataRecord(value);
  const actual = Object.keys(row);
  if (actual.length !== keys.length || actual.some((key) => !keys.includes(key))) invalid();
  return row;
}

function oneOf<T extends string>(value: unknown, values: readonly T[]): T {
  if (typeof value !== 'string' || !values.includes(value as T)) invalid();
  return value as T;
}

function integer(value: unknown, minimum: number, maximum: number = LEARNING_LIMITS.databaseInteger): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) invalid();
  return value;
}

function nullableInteger(value: unknown, minimum: number, maximum: number = LEARNING_LIMITS.databaseInteger): number | null {
  return value === null ? null : integer(value, minimum, maximum);
}

function boundedString(value: unknown, minimumBytes: number, maximumBytes: number, trim = true): string {
  if (typeof value !== 'string') invalid();
  if (CONTROL_RE.test(value) || !hasWellFormedUnicode(value)) invalid();
  const normalized = trim ? value.trim() : value;
  const length = utf8.encode(normalized).byteLength;
  if (length < minimumBytes || length > maximumBytes) invalid();
  return normalized;
}

function hasWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 >= value.length) return false;
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function externalId(value: unknown): string {
  return boundedString(value, 1, LEARNING_LIMITS.externalIdBytes);
}

function nullableBoundedString(value: unknown, maximumBytes: number): string | null {
  return value === null ? null : boundedString(value, 1, maximumBytes);
}

function timestamp(value: unknown): string {
  const source = boundedString(value, 19, 40, false);
  const match = TIMESTAMP_RE.exec(source);
  if (!match) invalid();
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const calendarProbe = new Date(0);
  calendarProbe.setUTCFullYear(year, month - 1, day);
  calendarProbe.setUTCHours(hour, minute, second, 0);
  if (
    calendarProbe.getUTCFullYear() !== year
    || calendarProbe.getUTCMonth() !== month - 1
    || calendarProbe.getUTCDate() !== day
    || hour > 23
    || minute > 59
    || second > 59
  ) invalid();
  const zone = match[8];
  let offsetMilliseconds = 0;
  if (zone !== 'Z') {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) invalid();
    const direction = zone[0] === '+' ? 1 : -1;
    offsetMilliseconds = direction * ((offsetHour * 60 + offsetMinute) * 60_000);
  }
  const milliseconds = calendarProbe.getTime() - offsetMilliseconds;
  if (!Number.isFinite(milliseconds)) invalid();
  const wholeSeconds = new Date(milliseconds).toISOString().slice(0, 19);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/u.test(wholeSeconds)) invalid();
  const inputFraction = match[7] ?? '';
  const significantFraction = inputFraction.replace(/0+$/u, '');
  const fraction = significantFraction === '' ? '000' : significantFraction;
  return `${wholeSeconds}.${fraction}Z`;
}

function nullableTimestamp(value: unknown): string | null {
  return value === null ? null : timestamp(value);
}

function frozen<T extends object>(value: T): Readonly<T> {
  return Object.freeze(value);
}

function isLocalHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function parsedUrl(value: unknown): { raw: string; url: URL } {
  const raw = boundedString(value, 9, LEARNING_LIMITS.urlBytes, false);
  if (
    raw !== raw.trim()
    || raw.includes('\\')
    || raw.includes('#')
    || INVALID_PERCENT_RE.test(raw)
    || AMBIGUOUS_PERCENT_RE.test(raw)
  ) invalid();
  let url: URL;
  try {
    url = new URL(raw);
    let encoded = `${url.pathname}${url.search}`;
    for (let depth = 0; depth < 5; depth += 1) {
      if (INVALID_PERCENT_RE.test(encoded) || AMBIGUOUS_PERCENT_RE.test(encoded)) invalid();
      const decoded = decodeURIComponent(encoded);
      if (decoded === encoded) break;
      encoded = decoded;
    }
    if (encoded.includes('%')) invalid();
  } catch {
    invalid();
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:')
    || url.hostname.endsWith('.')
    || url.username !== ''
    || url.password !== ''
    || url.hash !== ''
  ) invalid();
  return { raw, url };
}

function originSuffix(raw: string): string {
  const authorityStart = raw.indexOf('://') + 3;
  if (authorityStart < 3) invalid();
  const slash = raw.indexOf('/', authorityStart);
  const query = raw.indexOf('?', authorityStart);
  const indexes = [slash, query].filter((index) => index >= 0);
  const suffixStart = indexes.length === 0 ? raw.length : Math.min(...indexes);
  return raw.slice(suffixStart);
}

function normalizedHttpsOrigin(value: unknown): string {
  const { raw, url } = parsedUrl(value);
  if (
    url.protocol !== 'https:'
    || url.port !== ''
    || url.pathname !== '/'
    || url.search !== ''
    || !['', '/'].includes(originSuffix(raw))
  ) {
    invalid();
  }
  return url.origin;
}

function youtubeOrigin(hostname: string): boolean {
  return hostname === 'youtube.com'
    || hostname === 'www.youtube.com'
    || hostname === 'm.youtube.com'
    || hostname === 'youtu.be'
    || hostname === 'youtube-nocookie.com'
    || hostname === 'www.youtube-nocookie.com';
}

function normalizedOriginList(value: unknown, allowYouTube = false): readonly string[] {
  const rawOrigins = dataArray(value, 100);
  const seen = new Set<string>();
  const origins: string[] = [];
  for (let index = 0; index < rawOrigins.length; index += 1) {
    const origin = normalizedHttpsOrigin(rawOrigins[index]);
    if (seen.has(origin) || (!allowYouTube && youtubeOrigin(new URL(origin).hostname.toLowerCase()))) invalid();
    seen.add(origin);
    origins[index] = origin;
  }
  return Object.freeze(origins);
}

export function normalizeLearningConnectionUrlPolicy(value: unknown): LearningConnectionUrlPolicy {
  const row = exactRecord(value, [
    'provider', 'connectionId', 'baseUrl',
    'providerLaunchOrigins', 'providerFileOrigins', 'externalLinkOrigins',
  ]);
  const provider = oneOf(row.provider, LEARNING_PROVIDERS);
  const connectionId = integer(row.connectionId, 1);
  const baseUrl = provider === 'canvas'
    ? normalizeCanvasBaseUrl(row.baseUrl)
    : row.baseUrl === null ? null : invalid();
  const providerLaunchOrigins = normalizedOriginList(row.providerLaunchOrigins);
  const providerFileOrigins = normalizedOriginList(row.providerFileOrigins);
  const externalLinkOrigins = normalizedOriginList(row.externalLinkOrigins);
  if (providerLaunchOrigins.length < 1) invalid();
  if (
    (provider === 'canvas'
      && (providerLaunchOrigins.length !== 1 || providerLaunchOrigins[0] !== baseUrl))
    || (provider === 'google_classroom'
      && providerLaunchOrigins.some((origin) => new URL(origin).hostname.toLowerCase() !== new URL(GOOGLE_CLASSROOM_LAUNCH_ORIGIN).hostname))
  ) invalid();
  return frozen({
    provider,
    connectionId,
    baseUrl,
    providerLaunchOrigins,
    providerFileOrigins,
    externalLinkOrigins,
  });
}

function matchingPolicySubject(
  provider: LearningProviderKind,
  connectionId: number,
  policy: LearningConnectionUrlPolicy,
): void {
  if (provider !== policy.provider || connectionId !== policy.connectionId) invalid();
}

export function normalizeLearningLaunchUrl(
  value: unknown,
  rawPolicy: unknown,
  rawRole: unknown,
): string {
  const policy = normalizeLearningConnectionUrlPolicy(rawPolicy);
  const role = oneOf(rawRole, LEARNING_URL_ROLES);
  const { url } = parsedUrl(value);
  const allowedOrigins = role === 'provider_launch'
    ? policy.providerLaunchOrigins
    : role === 'provider_file' ? policy.providerFileOrigins : policy.externalLinkOrigins;
  if (url.protocol !== 'https:' || !allowedOrigins.includes(url.origin)) invalid();
  const normalized = url.toString();
  if (utf8.encode(normalized).byteLength > LEARNING_LIMITS.urlBytes) invalid();
  return normalized;
}

export function normalizeCanvasBaseUrl(value: unknown, rawPolicy?: unknown): string {
  const { raw, url } = parsedUrl(value);
  if (
    url.protocol !== 'https:'
    || url.port !== ''
    || url.pathname !== '/'
    || url.search !== ''
    || !['', '/'].includes(originSuffix(raw))
  ) invalid();
  if (rawPolicy !== undefined) {
    const policy = normalizeLearningConnectionUrlPolicy(rawPolicy);
    if (policy.provider !== 'canvas' || policy.baseUrl !== url.origin) invalid();
  }
  return url.origin;
}

export function normalizeLearningDevelopmentEndpoint(value: unknown): LearningDevelopmentEndpoint {
  const { url } = parsedUrl(value);
  if (url.protocol !== 'http:' || !isLocalHostname(url.hostname) || url.port === '') invalid();
  return frozen({ nonPersistedDevelopmentEndpoint: true, url: url.toString() });
}

export function normalizeLearningLaunchContract(
  value: unknown,
  rawPolicy: unknown,
  rawExpectedSubject: unknown,
): LearningLaunchContract {
  const row = exactRecord(value, [
    'provider', 'connectionId', 'externalCourseId', 'externalActivityId', 'url',
  ]);
  const policy = normalizeLearningConnectionUrlPolicy(rawPolicy);
  const subject = normalizeLearningLaunchSubject({
    provider: row.provider,
    connectionId: row.connectionId,
    externalCourseId: row.externalCourseId,
    externalActivityId: row.externalActivityId,
  });
  const expectedSubject = normalizeLearningLaunchSubject(rawExpectedSubject);
  matchingPolicySubject(subject.provider, subject.connectionId, policy);
  if (
    subject.provider !== expectedSubject.provider
    || subject.connectionId !== expectedSubject.connectionId
    || subject.externalCourseId !== expectedSubject.externalCourseId
    || subject.externalActivityId !== expectedSubject.externalActivityId
  ) invalid();
  const url = normalizeLearningLaunchUrl(row.url, policy, 'provider_launch');
  return frozen({ ...subject, url, origin: new URL(url).origin });
}

export function normalizeLearningLaunchSubject(value: unknown): LearningLaunchSubject {
  const row = exactRecord(value, [
    'provider', 'connectionId', 'externalCourseId', 'externalActivityId',
  ]);
  return frozen({
    provider: oneOf(row.provider, LEARNING_PROVIDERS),
    connectionId: integer(row.connectionId, 1),
    externalCourseId: externalId(row.externalCourseId),
    externalActivityId: row.externalActivityId === null ? null : externalId(row.externalActivityId),
  });
}

function youtubeId(value: unknown): string {
  const id = boundedString(value, 11, 11);
  if (!YOUTUBE_ID_RE.test(id)) invalid();
  return id;
}

export function normalizeYouTube(value: unknown): NormalizedYouTube {
  if (typeof value !== 'string') invalid();
  const source = value.trim();
  let videoId: string;
  if (YOUTUBE_ID_RE.test(source)) {
    videoId = source;
  } else {
    const { url } = parsedUrl(source);
    if (url.protocol !== 'https:' || url.port !== '') invalid();
    const host = url.hostname.toLowerCase();
    if (host === 'youtu.be') {
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.length !== 1 || url.pathname !== `/${parts[0]}` || url.searchParams.has('v')) invalid();
      videoId = youtubeId(parts[0]);
    } else if (host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com') {
      if (url.pathname === '/watch') {
        const candidates = url.searchParams.getAll('v');
        if (candidates.length !== 1) invalid();
        videoId = youtubeId(candidates[0]);
      } else {
        const match = /^\/(?:embed|shorts|live)\/([A-Za-z0-9_-]{11})$/u.exec(url.pathname);
        if (!match || url.searchParams.has('v')) invalid();
        videoId = match[1];
      }
    } else if (host === new URL(YOUTUBE_EMBED_ORIGIN).hostname) {
      const match = /^\/embed\/([A-Za-z0-9_-]{11})$/u.exec(url.pathname);
      if (!match) invalid();
      videoId = youtubeId(match[1]);
      if (value !== `${YOUTUBE_EMBED_ORIGIN}/embed/${videoId}`) invalid();
    } else {
      invalid();
    }
  }
  return frozen({
    videoId,
    embedUrl: `${YOUTUBE_EMBED_ORIGIN}/embed/${videoId}`,
  });
}

export function normalizeLearningConnection(value: unknown, rawPolicy: unknown): LearningConnection {
  const row = exactRecord(value, [
    'connectionId', 'provider', 'displayName', 'baseUrl', 'status', 'revision',
    'lastSuccessfulSyncAt', 'lastErrorCode',
  ]);
  const provider = oneOf(row.provider, LEARNING_PROVIDERS);
  const connectionId = integer(row.connectionId, 1);
  const policy = normalizeLearningConnectionUrlPolicy(rawPolicy);
  matchingPolicySubject(provider, connectionId, policy);
  const baseUrl = provider === 'canvas'
    ? normalizeCanvasBaseUrl(row.baseUrl)
    : row.baseUrl === null ? null : invalid();
  if (baseUrl !== policy.baseUrl) invalid();
  return frozen({
    connectionId,
    provider,
    displayName: boundedString(row.displayName, 1, LEARNING_LIMITS.connectionDisplayNameBytes),
    baseUrl,
    status: oneOf(row.status, LEARNING_CONNECTION_STATUSES),
    revision: integer(row.revision, 0),
    lastSuccessfulSyncAt: nullableTimestamp(row.lastSuccessfulSyncAt),
    lastErrorCode: row.lastErrorCode === null ? null : oneOf(row.lastErrorCode, LEARNING_ERROR_CODES),
  });
}

export function normalizeLearningCourse(value: unknown, rawPolicy: unknown): LearningCourse {
  const row = exactRecord(value, [
    'connectionId', 'provider', 'externalCourseId', 'displayName', 'launchUrl',
    'lifecycleState', 'providerUpdatedAt', 'lastSyncedAt',
  ]);
  const connectionId = integer(row.connectionId, 1);
  const provider = oneOf(row.provider, LEARNING_PROVIDERS);
  const policy = normalizeLearningConnectionUrlPolicy(rawPolicy);
  matchingPolicySubject(provider, connectionId, policy);
  return frozen({
    connectionId,
    provider,
    externalCourseId: externalId(row.externalCourseId),
    displayName: boundedString(row.displayName, 1, LEARNING_LIMITS.courseDisplayNameBytes),
    launchUrl: normalizeLearningLaunchUrl(row.launchUrl, policy, 'provider_launch'),
    lifecycleState: oneOf(row.lifecycleState, LEARNING_COURSE_LIFECYCLE_STATES),
    providerUpdatedAt: nullableTimestamp(row.providerUpdatedAt),
    lastSyncedAt: nullableTimestamp(row.lastSyncedAt),
  });
}

export function normalizeLearningIdentity(value: unknown): LearningIdentity {
  const row = exactRecord(value, ['connectionId', 'provider', 'personId', 'externalUserId', 'status']);
  return frozen({
    connectionId: integer(row.connectionId, 1),
    provider: oneOf(row.provider, LEARNING_PROVIDERS),
    personId: integer(row.personId, 1),
    externalUserId: externalId(row.externalUserId),
    status: oneOf(row.status, LEARNING_IDENTITY_STATUSES),
  });
}

export function normalizeLearningEnrollment(value: unknown): LearningEnrollment {
  const row = exactRecord(value, [
    'connectionId', 'provider', 'externalCourseId', 'personId', 'externalUserId',
    'externalEnrollmentId', 'role', 'state', 'lastSyncedAt',
  ]);
  return frozen({
    connectionId: integer(row.connectionId, 1),
    provider: oneOf(row.provider, LEARNING_PROVIDERS),
    externalCourseId: externalId(row.externalCourseId),
    personId: integer(row.personId, 1),
    externalUserId: externalId(row.externalUserId),
    externalEnrollmentId: externalId(row.externalEnrollmentId),
    role: oneOf(row.role, LEARNING_ENROLLMENT_ROLES),
    state: oneOf(row.state, LEARNING_ENROLLMENT_STATES),
    lastSyncedAt: nullableTimestamp(row.lastSyncedAt),
  });
}

function stableHash64(value: string, offset: bigint): string {
  let hash = offset;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  const bytes = utf8.encode(value);
  for (let index = 0; index < bytes.length; index += 1) {
    hash ^= BigInt(bytes[index]);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

export function learningSyntheticEnrollmentId(value: unknown): string {
  const row = exactRecord(value, ['provider', 'externalCourseId', 'externalUserId']);
  const provider = oneOf(row.provider, LEARNING_PROVIDERS);
  const externalCourseId = externalId(row.externalCourseId);
  const externalUserId = externalId(row.externalUserId);
  const source = JSON.stringify([provider, externalCourseId, externalUserId]);
  return `enr_${stableHash64(source, 0xcbf29ce484222325n)}${stableHash64(source, 0x84222325cbf29ce4n)}`;
}

export function normalizeLearningProviderEnrollment(value: unknown): LearningProviderEnrollment {
  const row = exactRecord(value, [
    'connectionId', 'provider', 'externalCourseId', 'externalUserId',
    'externalEnrollmentId', 'role', 'state',
  ]);
  const provider = oneOf(row.provider, LEARNING_PROVIDERS);
  const externalCourseId = externalId(row.externalCourseId);
  const externalUserId = externalId(row.externalUserId);
  const externalEnrollmentId = externalId(row.externalEnrollmentId);
  if (externalEnrollmentId !== learningSyntheticEnrollmentId({
    provider, externalCourseId, externalUserId,
  })) invalid();
  return frozen({
    connectionId: integer(row.connectionId, 1),
    provider,
    externalCourseId,
    externalUserId,
    externalEnrollmentId,
    role: oneOf(row.role, LEARNING_ENROLLMENT_ROLES),
    state: oneOf(row.state, LEARNING_ENROLLMENT_STATES),
  });
}

export function normalizeGoogleClassroomRosterRecord(value: unknown): LearningProviderEnrollment {
  const row = exactRecord(value, [
    'connectionId', 'provider', 'externalCourseId', 'externalUserId', 'role', 'state',
  ]);
  if (row.provider !== 'google_classroom') invalid();
  const externalCourseId = externalId(row.externalCourseId);
  const externalUserId = externalId(row.externalUserId);
  const role = oneOf(row.role, ['STUDENT', 'TEACHER'] as const) === 'STUDENT' ? 'student' : 'teacher';
  const stateValue = oneOf(row.state, ['ACTIVE', 'INVITED', 'COMPLETED', 'INACTIVE'] as const);
  const state = stateValue.toLowerCase() as LearningEnrollmentState;
  return normalizeLearningProviderEnrollment({
    connectionId: integer(row.connectionId, 1),
    provider: 'google_classroom',
    externalCourseId,
    externalUserId,
    externalEnrollmentId: learningSyntheticEnrollmentId({
      provider: 'google_classroom', externalCourseId, externalUserId,
    }),
    role,
    state,
  });
}

const CANVAS_ROLE_PRECEDENCE = Object.freeze({ observer: 0, student: 1, teacher: 2 } as const);
const CANVAS_STATE_PRECEDENCE = Object.freeze({ inactive: 0, completed: 1, invited: 2, active: 3 } as const);

function canvasRole(value: unknown): LearningEnrollmentRole {
  const type = oneOf(value, [
    'StudentEnrollment', 'TeacherEnrollment', 'TaEnrollment',
    'DesignerEnrollment', 'ObserverEnrollment',
  ] as const);
  if (type === 'StudentEnrollment') return 'student';
  if (type === 'ObserverEnrollment') return 'observer';
  return 'teacher';
}

function canvasState(value: unknown): LearningEnrollmentState {
  const state = oneOf(value, [
    'active', 'invited', 'creation_pending', 'completed', 'inactive', 'deleted', 'rejected',
  ] as const);
  if (state === 'creation_pending') return 'invited';
  if (state === 'deleted' || state === 'rejected') return 'inactive';
  return state;
}

/**
 * Canvas may return several enrollment types for one user/course. Aggregation
 * selects one source tuple using active > invited > completed > inactive,
 * then teacher > student > observer within that state, then raw type and raw
 * state code-unit order as stable tie-breakers. Role and state always come
 * from the same selected source record.
 * The synthetic id depends only on provider/course/user, never input order/role.
 */
export function aggregateCanvasEnrollmentRecords(value: unknown): LearningProviderEnrollment {
  const records = dataArray(value, LEARNING_LIMITS.maxPageItems);
  if (records.length < 1) invalid();
  let connectionId = 0;
  let externalCourseId = '';
  let externalUserId = '';
  let selected: {
    readonly role: LearningEnrollmentRole;
    readonly state: LearningEnrollmentState;
    readonly type: CanvasEnrollmentRecord['type'];
    readonly rawState: CanvasEnrollmentRecord['state'];
  } | null = null;
  for (let index = 0; index < records.length; index += 1) {
    const row = exactRecord(records[index], [
      'connectionId', 'provider', 'externalCourseId', 'externalUserId', 'type', 'state',
    ]);
    if (row.provider !== 'canvas') invalid();
    const currentConnectionId = integer(row.connectionId, 1);
    const currentCourseId = externalId(row.externalCourseId);
    const currentUserId = externalId(row.externalUserId);
    if (index === 0) {
      connectionId = currentConnectionId;
      externalCourseId = currentCourseId;
      externalUserId = currentUserId;
    } else if (
      currentConnectionId !== connectionId
      || currentCourseId !== externalCourseId
      || currentUserId !== externalUserId
    ) invalid();
    const type = oneOf(row.type, [
      'StudentEnrollment', 'TeacherEnrollment', 'TaEnrollment',
      'DesignerEnrollment', 'ObserverEnrollment',
    ] as const);
    const role = canvasRole(type);
    const rawState = oneOf(row.state, [
      'active', 'invited', 'creation_pending', 'completed', 'inactive', 'deleted', 'rejected',
    ] as const);
    const state = canvasState(rawState);
    if (
      selected === null
      || CANVAS_STATE_PRECEDENCE[state] > CANVAS_STATE_PRECEDENCE[selected.state]
      || (CANVAS_STATE_PRECEDENCE[state] === CANVAS_STATE_PRECEDENCE[selected.state]
        && CANVAS_ROLE_PRECEDENCE[role] > CANVAS_ROLE_PRECEDENCE[selected.role])
      || (state === selected.state && role === selected.role && (
        type < selected.type
        || (type === selected.type && rawState < selected.rawState)
      ))
    ) selected = { role, state, type, rawState };
  }
  if (selected === null) invalid();
  return normalizeLearningProviderEnrollment({
    connectionId,
    provider: 'canvas',
    externalCourseId,
    externalUserId,
    externalEnrollmentId: learningSyntheticEnrollmentId({
      provider: 'canvas', externalCourseId, externalUserId,
    }),
    role: selected.role,
    state: selected.state,
  });
}

export function normalizeLearningActivity(value: unknown, rawPolicy: unknown): LearningActivity {
  const row = exactRecord(value, [
    'connectionId', 'provider', 'externalCourseId', 'externalActivityId', 'title',
    'kind', 'lifecycleState', 'launchUrl', 'dueAt', 'publishedAt',
    'providerUpdatedAt', 'lastSyncedAt',
  ]);
  const connectionId = integer(row.connectionId, 1);
  const provider = oneOf(row.provider, LEARNING_PROVIDERS);
  const policy = normalizeLearningConnectionUrlPolicy(rawPolicy);
  matchingPolicySubject(provider, connectionId, policy);
  return frozen({
    connectionId,
    provider,
    externalCourseId: externalId(row.externalCourseId),
    externalActivityId: externalId(row.externalActivityId),
    title: boundedString(row.title, 1, LEARNING_LIMITS.titleBytes),
    kind: oneOf(row.kind, LEARNING_ACTIVITY_KINDS),
    lifecycleState: oneOf(row.lifecycleState, LEARNING_ACTIVITY_LIFECYCLE_STATES),
    launchUrl: normalizeLearningLaunchUrl(row.launchUrl, policy, 'provider_launch'),
    dueAt: nullableTimestamp(row.dueAt),
    publishedAt: nullableTimestamp(row.publishedAt),
    providerUpdatedAt: nullableTimestamp(row.providerUpdatedAt),
    lastSyncedAt: nullableTimestamp(row.lastSyncedAt),
  });
}

export function normalizeLearningResource(value: unknown, rawPolicy: unknown): LearningResource {
  const row = exactRecord(value, [
    'connectionId', 'provider', 'externalCourseId', 'externalActivityId', 'externalResourceId',
    'title', 'kind', 'launchUrl', 'youtubeVideoId', 'mimeType', 'sizeBytes', 'providerUpdatedAt',
  ]);
  const connectionId = integer(row.connectionId, 1);
  const provider = oneOf(row.provider, LEARNING_PROVIDERS);
  const policy = normalizeLearningConnectionUrlPolicy(rawPolicy);
  matchingPolicySubject(provider, connectionId, policy);
  const kind = oneOf(row.kind, LEARNING_RESOURCE_KINDS);
  let launchUrl: string;
  let youtubeVideoId: string | null;
  let mimeType: string | null;
  let sizeBytes: number | null;
  if (kind === 'youtube') {
    youtubeVideoId = youtubeId(row.youtubeVideoId);
    const youtube = normalizeYouTube(row.launchUrl);
    if (youtube.videoId !== youtubeVideoId || row.mimeType !== null || row.sizeBytes !== null) invalid();
    launchUrl = youtube.embedUrl;
    mimeType = null;
    sizeBytes = null;
  } else if (kind === 'provider_file') {
    if (row.youtubeVideoId !== null) invalid();
    launchUrl = normalizeLearningLaunchUrl(row.launchUrl, policy, 'provider_file');
    youtubeVideoId = null;
    mimeType = nullableBoundedString(row.mimeType, LEARNING_LIMITS.mimeTypeBytes);
    sizeBytes = nullableInteger(row.sizeBytes, 0);
  } else {
    if (row.youtubeVideoId !== null || row.mimeType !== null || row.sizeBytes !== null) invalid();
    launchUrl = normalizeLearningLaunchUrl(row.launchUrl, policy, 'external_link');
    youtubeVideoId = null;
    mimeType = null;
    sizeBytes = null;
  }
  return frozen({
    connectionId,
    provider,
    externalCourseId: externalId(row.externalCourseId),
    externalActivityId: externalId(row.externalActivityId),
    externalResourceId: externalId(row.externalResourceId),
    title: boundedString(row.title, 1, LEARNING_LIMITS.titleBytes),
    kind,
    launchUrl,
    youtubeVideoId,
    mimeType,
    sizeBytes,
    providerUpdatedAt: nullableTimestamp(row.providerUpdatedAt),
  });
}

export function normalizeLearningProviderSubmission(value: unknown): LearningProviderSubmission {
  const row = exactRecord(value, [
    'connectionId', 'provider', 'externalCourseId', 'externalActivityId',
    'externalUserId', 'externalEnrollmentId', 'status', 'late', 'attemptNumber',
    'submittedAt', 'returnedAt', 'providerUpdatedAt',
  ]);
  const provider = oneOf(row.provider, LEARNING_PROVIDERS);
  const externalCourseId = externalId(row.externalCourseId);
  const externalUserId = externalId(row.externalUserId);
  const externalEnrollmentId = externalId(row.externalEnrollmentId);
  if (externalEnrollmentId !== learningSyntheticEnrollmentId({
    provider, externalCourseId, externalUserId,
  })) invalid();
  const status = oneOf(row.status, LEARNING_SUBMISSION_STATES);
  const submittedAt = nullableTimestamp(row.submittedAt);
  const returnedAt = nullableTimestamp(row.returnedAt);
  if (status === 'not_submitted' && (submittedAt !== null || returnedAt !== null)) invalid();
  // Work can be returned or graded without ever being handed in online.
  if (status === 'submitted' && submittedAt === null) invalid();
  if (status === 'returned' && returnedAt === null) invalid();
  if (returnedAt !== null && status !== 'returned' && submittedAt === null) invalid();
  return frozen({
    connectionId: integer(row.connectionId, 1),
    provider,
    externalCourseId,
    externalActivityId: externalId(row.externalActivityId),
    externalUserId,
    externalEnrollmentId,
    status,
    late: integer(row.late, 0, 1) as LearningIntegerBoolean,
    attemptNumber: integer(row.attemptNumber, 0, LEARNING_LIMITS.maxSubmissionAttempts),
    submittedAt,
    returnedAt,
    providerUpdatedAt: nullableTimestamp(row.providerUpdatedAt),
  });
}

export function normalizeLearningSubmissionSnapshot(value: unknown): LearningSubmissionSnapshot {
  const row = exactRecord(value, [
    'connectionId', 'provider', 'externalCourseId', 'externalActivityId', 'activityKind',
    'personId', 'externalUserId', 'externalEnrollmentId', 'status', 'late',
    'attemptNumber', 'submittedAt', 'returnedAt', 'providerUpdatedAt', 'syncedAt',
  ]);
  const activityKind = oneOf(row.activityKind, ['assignment', 'quiz'] as const);
  const status = oneOf(row.status, LEARNING_SUBMISSION_STATES);
  const submittedAt = nullableTimestamp(row.submittedAt);
  const returnedAt = nullableTimestamp(row.returnedAt);
  if (status === 'not_submitted' && (submittedAt !== null || returnedAt !== null)) invalid();
  // Work can be returned or graded without ever being handed in online.
  if (status === 'submitted' && submittedAt === null) invalid();
  if (status === 'returned' && returnedAt === null) invalid();
  if (returnedAt !== null && status !== 'returned' && submittedAt === null) invalid();
  const late = integer(row.late, 0, 1) as LearningIntegerBoolean;
  return frozen({
    connectionId: integer(row.connectionId, 1),
    provider: oneOf(row.provider, LEARNING_PROVIDERS),
    externalCourseId: externalId(row.externalCourseId),
    externalActivityId: externalId(row.externalActivityId),
    activityKind,
    personId: integer(row.personId, 1),
    externalUserId: externalId(row.externalUserId),
    externalEnrollmentId: externalId(row.externalEnrollmentId),
    status,
    late,
    attemptNumber: integer(row.attemptNumber, 0, LEARNING_LIMITS.maxSubmissionAttempts),
    submittedAt,
    returnedAt,
    providerUpdatedAt: nullableTimestamp(row.providerUpdatedAt),
    syncedAt: timestamp(row.syncedAt),
  });
}

export function normalizeLearningActivityEvent(value: unknown): LearningActivityEvent {
  const row = exactRecord(value, [
    'id', 'connectionId', 'provider', 'sourceEventId', 'eventType', 'personId',
    'identityLinkId', 'enrollmentId', 'courseId', 'activityId', 'activityKind',
    'occurredAt', 'ingestedAt',
  ]);
  const eventType = oneOf(row.eventType, LEARNING_EVENT_TYPES);
  const activityId = nullableInteger(row.activityId, 1);
  const activityKind = row.activityKind === null ? null : oneOf(row.activityKind, LEARNING_ACTIVITY_KINDS);
  const isCourseEvent = eventType === 'enrolled' || eventType === 'course_completed';
  const referencesAnyActivity = activityId !== null && activityKind !== null;
  if (
    (isCourseEvent && (activityId !== null || activityKind !== null))
    || (!isCourseEvent && !referencesAnyActivity)
    || (eventType === 'assignment_submitted' && activityKind !== 'assignment')
    || (eventType === 'quiz_submitted' && activityKind !== 'quiz')
    || (eventType === 'submission_returned' && activityKind !== 'assignment' && activityKind !== 'quiz')
  ) invalid();
  return frozen({
    id: externalId(row.id),
    connectionId: integer(row.connectionId, 1),
    provider: oneOf(row.provider, LEARNING_PROVIDERS),
    sourceEventId: externalId(row.sourceEventId),
    eventType,
    personId: integer(row.personId, 1),
    identityLinkId: integer(row.identityLinkId, 1),
    enrollmentId: integer(row.enrollmentId, 1),
    courseId: integer(row.courseId, 1),
    activityId,
    activityKind,
    occurredAt: timestamp(row.occurredAt),
    ingestedAt: timestamp(row.ingestedAt),
  });
}

export function learningProviderSubjectKey(subject: LearningProviderSubject): string {
  return JSON.stringify([subject.provider, subject.connectionId]);
}

export function learningCourseSubjectKey(subject: LearningCourseSubject): string {
  return JSON.stringify([subject.provider, subject.connectionId, subject.externalCourseId]);
}

export function learningIdentitySubjectKey(subject: LearningIdentitySubject): string {
  return JSON.stringify([subject.provider, subject.connectionId, subject.externalUserId]);
}

export function learningEnrollmentSubjectKey(enrollment: LearningEnrollment): string {
  return JSON.stringify([
    enrollment.provider,
    enrollment.connectionId,
    enrollment.externalCourseId,
    enrollment.externalEnrollmentId,
  ]);
}

export function learningProviderEnrollmentSubjectKey(enrollment: LearningProviderEnrollment): string {
  return JSON.stringify([
    enrollment.provider,
    enrollment.connectionId,
    enrollment.externalCourseId,
    enrollment.externalEnrollmentId,
  ]);
}

export function learningActivitySubjectKey(subject: LearningActivitySubject): string {
  return JSON.stringify([
    subject.provider,
    subject.connectionId,
    subject.externalCourseId,
    subject.externalActivityId,
  ]);
}

export function learningResourceSubjectKey(resource: LearningResource): string {
  return JSON.stringify([
    resource.provider,
    resource.connectionId,
    resource.externalCourseId,
    resource.externalActivityId,
    resource.externalResourceId,
  ]);
}

export function learningSubmissionSubjectKey(submission: LearningSubmissionSnapshot): string {
  return JSON.stringify([
    submission.provider,
    submission.connectionId,
    submission.externalCourseId,
    submission.externalActivityId,
    submission.externalEnrollmentId,
  ]);
}

export function learningProviderSubmissionSubjectKey(submission: LearningProviderSubmission): string {
  return JSON.stringify([
    submission.provider,
    submission.connectionId,
    submission.externalCourseId,
    submission.externalActivityId,
    submission.externalEnrollmentId,
  ]);
}

function frozenKeys(...keys: string[]): readonly string[] {
  return Object.freeze(keys);
}

export function learningCourseUniquenessKeys(course: LearningCourse): readonly string[] {
  return frozenKeys(learningCourseSubjectKey(course));
}

export function learningIdentityUniquenessKeys(identity: LearningIdentity): readonly string[] {
  return frozenKeys(
    JSON.stringify([identity.provider, identity.connectionId, 'external_user', identity.externalUserId]),
    JSON.stringify([identity.provider, identity.connectionId, 'person', identity.personId]),
  );
}

export function learningEnrollmentUniquenessKeys(enrollment: LearningEnrollment): readonly string[] {
  return frozenKeys(
    JSON.stringify([
      enrollment.provider,
      enrollment.connectionId,
      enrollment.externalCourseId,
      'external_enrollment',
      enrollment.externalEnrollmentId,
    ]),
    JSON.stringify([
      enrollment.provider,
      enrollment.connectionId,
      enrollment.externalCourseId,
      'identity_link_external_user',
      enrollment.externalUserId,
    ]),
    JSON.stringify([
      enrollment.provider,
      enrollment.connectionId,
      enrollment.externalCourseId,
      'identity_link_person',
      enrollment.personId,
    ]),
  );
}

export function learningProviderEnrollmentUniquenessKeys(
  enrollment: LearningProviderEnrollment,
): readonly string[] {
  return frozenKeys(
    learningProviderEnrollmentSubjectKey(enrollment),
    JSON.stringify([
      enrollment.provider,
      enrollment.connectionId,
      enrollment.externalCourseId,
      'external_user',
      enrollment.externalUserId,
    ]),
  );
}

export function learningActivityUniquenessKeys(activity: LearningActivity): readonly string[] {
  return frozenKeys(learningActivitySubjectKey(activity));
}

export function learningResourceUniquenessKeys(resource: LearningResource): readonly string[] {
  return frozenKeys(learningResourceSubjectKey(resource));
}

export function learningSubmissionUniquenessKeys(submission: LearningSubmissionSnapshot): readonly string[] {
  return frozenKeys(learningSubmissionSubjectKey(submission));
}

export function learningProviderSubmissionUniquenessKeys(
  submission: LearningProviderSubmission,
): readonly string[] {
  return frozenKeys(
    JSON.stringify([
      submission.provider,
      submission.connectionId,
      submission.externalCourseId,
      submission.externalActivityId,
      'external_enrollment',
      submission.externalEnrollmentId,
    ]),
    JSON.stringify([
      submission.provider,
      submission.connectionId,
      submission.externalCourseId,
      submission.externalActivityId,
      'external_user',
      submission.externalUserId,
    ]),
  );
}

export function learningActivityEventDeduplicationKey(event: LearningActivityEvent): string {
  return JSON.stringify([event.provider, event.connectionId, event.sourceEventId]);
}

export function normalizeLearningProviderErrorMetadata(value: unknown): LearningProviderErrorMetadata {
  const row = exactRecord(value, ['code', 'provider', 'httpStatus', 'retryAfterSeconds']);
  return frozen({
    code: oneOf(row.code, LEARNING_ERROR_CODES),
    provider: oneOf(row.provider, LEARNING_PROVIDERS),
    httpStatus: nullableInteger(row.httpStatus, 400, 599),
    retryAfterSeconds: nullableInteger(row.retryAfterSeconds, 0, LEARNING_LIMITS.maxRetryAfterSeconds),
  });
}

/** Internal helpers shared by the dependency-light provider contract module. */
export const learningValidation = Object.freeze({
  dataRecord,
  dataArray,
  exactRecord,
  oneOf,
  integer,
  externalId,
  timestamp,
  nullableTimestamp,
  boundedString,
  invalid,
  utf8Bytes(value: string): number {
    return utf8.encode(value).byteLength;
  },
});
