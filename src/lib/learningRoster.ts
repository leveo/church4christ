// Live, staff-only roster reads used to confirm who a provider participant is.
// Nothing returned here is stored: synchronization keeps only opaque provider ids,
// and only for participants a staff member has linked.
import { normalizeEmail } from './identityNormalize';
import { canvasRefusal } from './learningCanvasProvider';
import {
  LEARNING_LIMITS,
  LearningProviderError,
  learningValidation,
  type LearningErrorCode,
  type LearningProviderKind,
} from './learningModel';
import { googleListMissing } from './learningGoogleProvider';
import { GOOGLE_CLASSROOM_API_ORIGIN } from './learningProviderUrls';

export type LearningRosterRole = 'student' | 'teacher' | 'observer';

export interface LearningRosterParticipant {
  readonly externalUserId: string;
  /** Null when the provider does not share a name; staff then see the provider id. */
  readonly displayName: string | null;
  /** Google only, and only when the optional email permission was granted. */
  readonly email: string | null;
  readonly role: LearningRosterRole;
}

export interface LearningRoster {
  readonly participants: readonly LearningRosterParticipant[];
  /** True when the class is larger than one staff page may read. */
  readonly truncated: boolean;
  /** Rows of the list that could not be read. They are left out, so somebody may be missing. */
  readonly skippedCount: number;
}

type RosterFetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface RosterRequest {
  readonly accessToken: string;
  readonly externalCourseId: string;
  readonly fetcher: RosterFetcher;
}

const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const REQUEST_TIMEOUT_MS = 10_000;
const NAME_BYTES = 200;
const CANVAS_ENROLLMENT_STATES = ['active', 'invited', 'creation_pending', 'completed', 'inactive'];

function failure(provider: LearningProviderKind, code: LearningErrorCode, httpStatus: number | null = null) {
  return new LearningProviderError({ code, provider, httpStatus, retryAfterSeconds: null });
}

function statusCode(status: number): LearningErrorCode {
  if (status === 401) return 'authentication_required';
  if (status === 403) return 'permission_denied';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  return status >= 300 && status < 400 || status >= 500 ? 'provider_unavailable' : 'invalid_request';
}

async function readJson(
  provider: LearningProviderKind,
  input: { readonly url: URL; readonly accessToken: string; readonly fetcher: RosterFetcher },
): Promise<{ readonly body: unknown; readonly headers: Headers }> {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  // Called on its own: the runtime's fetch refuses to run as a method of another object.
  const { fetcher } = input;
  let response: Response;
  try {
    response = await fetcher(input.url.toString(), {
      method: 'GET', redirect: 'manual', signal,
      headers: { Accept: 'application/json', Authorization: `Bearer ${input.accessToken}` },
    });
  } catch { throw failure(provider, signal.aborted ? 'timeout' : 'provider_unavailable'); }
  if (!response.ok) {
    try { await response.body?.cancel(); } catch { /* the status already decided the outcome */ }
    throw failure(provider, provider === 'canvas' && response.status === 401
      ? canvasRefusal(response) : statusCode(response.status), response.status);
  }
  if (response.body === null) throw failure(provider, 'malformed_response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    let part: ReadableStreamReadResult<Uint8Array>;
    try { part = await reader.read(); } catch { throw failure(provider, signal.aborted ? 'timeout' : 'malformed_response'); }
    if (part.done) break;
    total += part.value.byteLength;
    if (total > LEARNING_LIMITS.maxPageBytes) {
      try { await reader.cancel(); } catch { /* best effort */ }
      throw failure(provider, 'response_too_large');
    }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    return { body: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), headers: response.headers };
  } catch { throw failure(provider, 'malformed_response'); }
}

/** A provider name is only a label for staff, so an unusable one is dropped rather than failing the page. */
function label(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim();
  return cleaned !== '' && learningValidation.utf8Bytes(cleaned) <= NAME_BYTES ? cleaned : null;
}

function record(provider: LearningProviderKind, value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw failure(provider, 'malformed_response');
  return value as Record<string, unknown>;
}

function optionalRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function externalId(provider: LearningProviderKind, value: unknown): string {
  try {
    return learningValidation.externalId(typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value);
  } catch { throw failure(provider, 'malformed_response'); }
}

function rows(provider: LearningProviderKind, value: unknown): readonly unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > PAGE_SIZE) throw failure(provider, 'malformed_response');
  return value;
}

/** One row of a list, or null when it cannot be read. One such row must not hide everybody else. */
function readableRow(read: () => LearningRosterParticipant): LearningRosterParticipant | null {
  try { return read(); } catch (error) {
    if (error instanceof LearningProviderError && error.code === 'malformed_response') return null;
    throw error;
  }
}

/** One person can appear more than once (sections, or teacher and student): keep one row. */
function merge(into: Map<string, LearningRosterParticipant>, participant: LearningRosterParticipant): void {
  const existing = into.get(participant.externalUserId);
  if (existing === undefined || (existing.role !== 'teacher' && participant.role === 'teacher')) {
    into.set(participant.externalUserId, participant);
  }
}

function googleParticipant(value: unknown, role: LearningRosterRole, emailAccess: boolean): LearningRosterParticipant {
  const row = record('google_classroom', value);
  const profile = optionalRecord(row.profile);
  return Object.freeze({
    externalUserId: externalId('google_classroom', row.userId),
    displayName: label(optionalRecord(profile.name).fullName),
    email: emailAccess && typeof profile.emailAddress === 'string' ? normalizeEmail(profile.emailAddress) : null,
    role,
  });
}

function googleFields(emailAccess: boolean): string {
  return `userId,profile(name(fullName)${emailAccess ? ',emailAddress' : ''})`;
}

export async function readGoogleClassroomRoster(
  input: RosterRequest & { readonly emailAccess: boolean },
): Promise<LearningRoster> {
  const participants = new Map<string, LearningRosterParticipant>();
  let truncated = false;
  let skippedCount = 0;
  for (const [collection, role] of [['teachers', 'teacher'], ['students', 'student']] as const) {
    let pageToken: string | null = null;
    for (let page = 1; ; page += 1) {
      const url = new URL(
        `/v1/courses/${encodeURIComponent(input.externalCourseId)}/${collection}`, GOOGLE_CLASSROOM_API_ORIGIN,
      );
      url.searchParams.set('pageSize', String(PAGE_SIZE));
      if (pageToken !== null) url.searchParams.set('pageToken', pageToken);
      url.searchParams.set('fields', `${collection}(${googleFields(input.emailAccess)}),nextPageToken`);
      const body = record('google_classroom', (await readJson('google_classroom', { ...input, url })).body);
      if (googleListMissing(body, collection)) throw failure('google_classroom', 'malformed_response');
      for (const value of rows('google_classroom', body[collection])) {
        const participant = readableRow(() => googleParticipant(value, role, input.emailAccess));
        if (participant === null) skippedCount += 1;
        else merge(participants, participant);
      }
      const next = body.nextPageToken;
      if (next === undefined || next === '') break;
      if (typeof next !== 'string' || next.length > LEARNING_LIMITS.paginationTokenBytes) {
        throw failure('google_classroom', 'malformed_response');
      }
      if (page >= MAX_PAGES) { truncated = true; break; }
      pageToken = next;
    }
  }
  return Object.freeze({ participants: Object.freeze([...participants.values()]), truncated, skippedCount });
}

/** Re-read one participant before a link is stored, so a form can never name an account outside the course. */
export async function readGoogleClassroomParticipant(
  input: RosterRequest & { readonly emailAccess: boolean; readonly externalUserId: string },
): Promise<LearningRosterParticipant | null> {
  for (const [collection, role] of [['teachers', 'teacher'], ['students', 'student']] as const) {
    const url = new URL(
      `/v1/courses/${encodeURIComponent(input.externalCourseId)}/${collection}/${encodeURIComponent(input.externalUserId)}`,
      GOOGLE_CLASSROOM_API_ORIGIN,
    );
    url.searchParams.set('fields', googleFields(input.emailAccess));
    try {
      const { body } = await readJson('google_classroom', { ...input, url });
      const participant = googleParticipant(body, role, input.emailAccess);
      return participant.externalUserId === input.externalUserId ? participant : null;
    } catch (error) {
      if (error instanceof LearningProviderError && error.code === 'not_found') continue;
      throw error;
    }
  }
  return null;
}

function canvasRole(value: unknown): LearningRosterRole {
  if (value === 'TeacherEnrollment' || value === 'TaEnrollment' || value === 'DesignerEnrollment') return 'teacher';
  return value === 'ObserverEnrollment' ? 'observer' : 'student';
}

function canvasNextPage(headers: Headers, current: URL): URL | null {
  const next = /<([^<>]+)>\s*;\s*rel="?next"?(?=\s*[,;]|\s*$)/iu.exec(headers.get('Link') ?? '')?.[1];
  if (next === undefined) return null;
  let url: URL;
  try { url = new URL(next); } catch { throw failure('canvas', 'malformed_response'); }
  if (url.origin !== current.origin || url.pathname !== current.pathname || url.username !== '' || url.password !== ''
    || url.searchParams.has('access_token')) throw failure('canvas', 'malformed_response');
  return url;
}

async function readCanvasEnrollments(
  input: RosterRequest & { readonly baseUrl: string },
  externalUserId: string | null,
): Promise<LearningRoster> {
  const participants = new Map<string, LearningRosterParticipant>();
  let skippedCount = 0;
  let url: URL | null = new URL(
    `/api/v1/courses/${encodeURIComponent(input.externalCourseId)}/enrollments`, input.baseUrl,
  );
  url.searchParams.set('per_page', String(PAGE_SIZE));
  for (const state of CANVAS_ENROLLMENT_STATES) url.searchParams.append('state[]', state);
  if (externalUserId !== null) url.searchParams.set('user_id', externalUserId);
  for (let page = 1; url !== null; page += 1) {
    if (page > MAX_PAGES) {
      return Object.freeze({ participants: Object.freeze([...participants.values()]), truncated: true, skippedCount });
    }
    const { body, headers } = await readJson('canvas', { ...input, url });
    if (!Array.isArray(body)) throw failure('canvas', 'malformed_response');
    for (const value of rows('canvas', body)) {
      // The Test Student that Canvas adds when a teacher opens Student View is not a person.
      if (optionalRecord(value).type === 'StudentViewEnrollment') continue;
      // Canvas returns more about each user; only the id and the display name are read.
      const participant = readableRow(() => {
        const row = record('canvas', value);
        return Object.freeze({
          externalUserId: externalId('canvas', row.user_id),
          displayName: label(optionalRecord(row.user).name),
          email: null,
          role: canvasRole(row.type),
        });
      });
      if (participant === null) skippedCount += 1;
      else merge(participants, participant);
    }
    url = canvasNextPage(headers, url);
  }
  return Object.freeze({ participants: Object.freeze([...participants.values()]), truncated: false, skippedCount });
}

export function readCanvasRoster(input: RosterRequest & { readonly baseUrl: string }): Promise<LearningRoster> {
  return readCanvasEnrollments(input, null);
}

export async function readCanvasParticipant(
  input: RosterRequest & { readonly baseUrl: string; readonly externalUserId: string },
): Promise<LearningRosterParticipant | null> {
  const { participants, skippedCount } = await readCanvasEnrollments(input, input.externalUserId);
  // Only the list may leave a row out. An answer about one person has to be readable.
  if (skippedCount > 0) throw failure('canvas', 'malformed_response');
  return participants.find((participant) => participant.externalUserId === input.externalUserId) ?? null;
}
