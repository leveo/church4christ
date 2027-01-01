import type { AppDb, AppStatement } from './appDb';
import { findVerifiedContactOwner } from './identityDb';
import { getIdentitySourceRecord, registerIdentitySource, type IdentitySourceKeyEnv } from './identityGateway';
import { normalizeEmail, normalizeName, normalizePhone } from './identityNormalize';
import { fetchPlanningCenterOrganization, fetchPlanningCenterPage, nextPlanningCenterUrl, PlanningCenterNotFoundError, PlanningCenterOtherPersonError, PlanningCenterRateLimitError, PlanningCenterTimeoutError, sha256Utf8, type PlanningCenterPage } from './planningCenterClient';

export type PlanningCenterCredentialEnv = IdentitySourceKeyEnv & Readonly<{
  PLANNING_CENTER_CLIENT_ID?: string;
  PLANNING_CENTER_SECRET?: string;
  PLANNING_CENTER_WEBHOOK_SECRET?: string;
  PLANNING_CENTER_USER_AGENT?: string;
}>;

export type PlanningCenterCredentials = Readonly<{
  clientId: string; secret: string; webhookSecret: string; userAgent: string;
}>;

const USER_AGENT_PATTERN = /^.{2,120} (?:<(?:https?:\/\/[^ <>]{1,120}|mailto:[^ <>]{3,120})>|\((?:https?:\/\/[^ <>]{1,120}|[^ ()<>@]{1,64}@[^ ()<>]{1,120})\))$/u;

export function planningCenterCredentials(env: PlanningCenterCredentialEnv): PlanningCenterCredentials {
  const clientId = env?.PLANNING_CENTER_CLIENT_ID;
  const secret = env?.PLANNING_CENTER_SECRET;
  const webhookSecret = env?.PLANNING_CENTER_WEBHOOK_SECRET;
  const userAgent = env?.PLANNING_CENTER_USER_AGENT;
  if ([clientId, secret, webhookSecret, userAgent].some((value) => value === undefined)) {
    if ([clientId, secret, webhookSecret, userAgent].every((value) => value === undefined)) throw new Error('planning_center_not_configured');
    throw new Error('planning_center_credentials_incomplete');
  }
  if (typeof clientId !== 'string' || clientId.length < 1 || clientId.length > 512 || /[\s\0-\x1f\x7f]/u.test(clientId)
    || typeof secret !== 'string' || secret.length < 8 || secret.length > 4096 || /[\s\0-\x1f\x7f]/u.test(secret)
    || typeof webhookSecret !== 'string' || webhookSecret.length < 16 || webhookSecret.length > 4096 || /[\s\0-\x1f\x7f]/u.test(webhookSecret)
    || typeof userAgent !== 'string' || userAgent.length < 8 || userAgent.length > 256 || /[\0-\x1f\x7f]/u.test(userAgent) || !USER_AGENT_PATTERN.test(userAgent)) {
    throw new Error('planning_center_credentials_invalid');
  }
  return Object.freeze({ clientId, secret, webhookSecret, userAgent });
}

export function planningCenterDatabaseId(): number {
  return 1_100_000_000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000_000);
}

function leaseUntil(now: Date, seconds: number): string {
  return new Date(now.getTime() + seconds * 1000).toISOString();
}

export type PlanningCenterSyncLease = Readonly<{ jobId: number; connectionId: number; stream: 'people' | 'person_mergers'; token: string; leaseUntil: string }>;

const PLANNING_CENTER_CONNECTION_BATCH_SIZE = 32;
// Every connection uses the same host, so repeated timeouts mean it is hanging: leave
// the remaining jobs queued for the next pass instead of holding up the jobs after this
// one. More than one connection's two streams, so a single slow one cannot stop a pass.
const PLANNING_CENTER_MAX_TIMEOUTS = 3;

const PEOPLE_LIST = '/people/v2/people?include=emails,phone_numbers';
const PERSON_PREFIX = '/people/v2/people/';
const PERSON_SUFFIX = '?include=emails,phone_numbers';
const MAX_CURSOR_LENGTH = 2048;
// Each of them needs a request, two when the person is gone. With the list, the mergers and the organization checks
// a pass stays at about 24 for one connection; Workers Free allows 50, shared with the other hourly jobs.
const PLANNING_CENTER_PERSON_BATCH_SIZE = 10;
const PLANNING_CENTER_MISSING_BATCH_SIZE = 100;

/** The cursor that asks for these people one by one: `/people/v2/people/1,2,3?include=…`. */
export function planningCenterPeopleCursor(ids: readonly string[]): string {
  return `${PERSON_PREFIX}${ids.join(',')}${PERSON_SUFFIX}`;
}

/** As many of these people as the column holds, the first ones first. */
function fittingPeopleCursor(ids: readonly string[]): string | null {
  const fitting = [...new Set(ids)];
  while (fitting.length && planningCenterPeopleCursor(fitting).length > MAX_CURSOR_LENGTH) fitting.pop();
  return fitting.length ? planningCenterPeopleCursor(fitting) : null;
}

function queuedPeople(cursor: string | null | undefined): string[] {
  const ids = cursor ? /^\/people\/v2\/people\/([0-9]{1,32}(?:,[0-9]{1,32})*)(?:\?|$)/u.exec(cursor)?.[1] : undefined;
  return ids ? [...new Set(ids.split(','))] : [];
}

// The same cursor in SQL, so that an event is added to the people already waiting in one statement.
const isPeopleQueue = (cursor: string) => `${cursor} LIKE '${PERSON_PREFIX}%'`;
const queueIds = (cursor: string) => `REPLACE(REPLACE(${cursor},'${PERSON_PREFIX}',''),'${PERSON_SUFFIX}','')`;
const joinedQueue = (first: string, second: string) => `REPLACE(${first},'${PERSON_SUFFIX}',','||${queueIds(second)}||'${PERSON_SUFFIX}')`;
// Not LIKE: D1 refuses patterns over 50 bytes.
const hasQueued = (waiting: string, added: string) => `REPLACE(','||${queueIds(waiting)}||',',','||${queueIds(added)}||',','')<>','||${queueIds(waiting)}||','`;
/**
 * A list cursor never replaces waiting people, and people replace a list cursor, whose position is kept in
 * planning_center_sync_cursors. A person who no longer fits is found by the next complete list, which goes on in every pass.
 */
const addToQueue = (waiting: string, added: string) => `CASE WHEN ${added} IS NULL THEN ${waiting}
        WHEN ${waiting} IS NULL OR NOT ${isPeopleQueue(waiting)} THEN ${added}
        WHEN NOT ${isPeopleQueue(added)} OR ${hasQueued(waiting, added)}
          OR LENGTH(${joinedQueue(waiting, added)})>${MAX_CURSOR_LENGTH} THEN ${waiting}
        ELSE ${joinedQueue(waiting, added)} END`;
/** What waited while the job was running can move to its cursor, unless both together are too long. */
const queuesFit = (first: string, second: string) => `(${second} IS NULL OR ${first} IS NULL OR NOT ${isPeopleQueue(first)} OR NOT ${isPeopleQueue(second)}
        OR LENGTH(${joinedQueue(first, second)})<=${MAX_CURSOR_LENGTH})`;

export async function ensurePlanningCenterSyncJob(db: AppDb, input: { connectionId: number; stream: 'people' | 'person_mergers' }): Promise<void> {
  if (!Number.isSafeInteger(input.connectionId) || input.connectionId < 1) throw new Error('planning_center_connection_invalid');
  await db.prepare(`INSERT INTO planning_center_sync_jobs(id,connection_id,stream) VALUES(?1,?2,?3) ON CONFLICT(connection_id,stream) DO NOTHING`)
    .bind(planningCenterDatabaseId(), input.connectionId, input.stream).run();
}

/** Explicitly requests a bounded full pass for one connection (or all active connections). */
export async function enqueuePlanningCenterSyncJobs(db: AppDb, input: { connectionId?: number } = {}): Promise<number> {
  if (input.connectionId !== undefined && (!Number.isSafeInteger(input.connectionId) || input.connectionId < 1)) throw new Error('planning_center_connection_invalid');
  const rows = input.connectionId === undefined
    ? (await db.prepare(`SELECT c.id FROM planning_center_connections c WHERE c.state='active'
        ORDER BY CASE WHEN EXISTS (SELECT 1 FROM planning_center_sync_jobs j
          WHERE j.connection_id=c.id AND j.state IN ('pending','running')) THEN 1 ELSE 0 END,
          CASE WHEN c.last_success_at IS NULL THEN 0 ELSE 1 END,c.last_success_at,c.id
        LIMIT ${PLANNING_CENTER_CONNECTION_BATCH_SIZE}`).all<{ id: number }>()).results
    : [{ id: input.connectionId }];
  for (const row of rows) {
    await enqueuePlanningCenterSyncJob(db, { connectionId: row.id, stream: 'people' });
    await enqueuePlanningCenterSyncJob(db, { connectionId: row.id, stream: 'person_mergers' });
  }
  return rows.length;
}

/** Hourly traffic-independent reconciliation trigger; succeeded jobs stay quiescent between due passes. */
export async function enqueueDuePlanningCenterSyncJobs(db: AppDb, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
  const canonicalTimestamp = `(LENGTH(c.last_success_at)=19
      AND SUBSTR(c.last_success_at,5,1)='-' AND SUBSTR(c.last_success_at,8,1)='-'
      AND SUBSTR(c.last_success_at,11,1) IN (' ','T')
      AND SUBSTR(c.last_success_at,14,1)=':' AND SUBSTR(c.last_success_at,17,1)=':')`;
  const rows = (await db.prepare(`SELECT c.id,c.last_success_at FROM planning_center_connections c
    WHERE c.state='active' AND (c.last_success_at IS NULL OR NOT ${canonicalTimestamp}
      OR REPLACE(SUBSTR(c.last_success_at,1,19),'T',' ')<=?1)
    ORDER BY CASE WHEN EXISTS (SELECT 1 FROM planning_center_sync_jobs j
      WHERE j.connection_id=c.id AND j.state IN ('pending','running')) THEN 1 ELSE 0 END,
      CASE WHEN c.last_success_at IS NULL OR NOT ${canonicalTimestamp} THEN 0 ELSE 1 END,
      REPLACE(SUBSTR(c.last_success_at,1,19),'T',' '),c.id
    LIMIT ${PLANNING_CENTER_CONNECTION_BATCH_SIZE}`).bind(cutoff).all<{ id: number; last_success_at: string | Date | null }>()).results;
  const due = rows.filter((row) => {
    if (!row.last_success_at) return true;
    const parsed = row.last_success_at instanceof Date
      ? row.last_success_at.getTime()
      : Date.parse(row.last_success_at.includes('T') ? row.last_success_at : `${row.last_success_at.replace(' ', 'T')}Z`);
    return !Number.isFinite(parsed) || parsed <= now.getTime() - 60 * 60 * 1000;
  });
  for (const row of due) {
    await enqueuePlanningCenterSyncJob(db, { connectionId: row.id, stream: 'people' });
    await enqueuePlanningCenterSyncJob(db, { connectionId: row.id, stream: 'person_mergers' });
  }
  return due.length;
}

/** Explicitly enqueue work; a completed cursor is never re-run by a sweep. */
export async function enqueuePlanningCenterSyncJob(db: AppDb, input: { connectionId: number; stream: 'people' | 'person_mergers'; cursor?: string | null }): Promise<void> {
  if (!Number.isSafeInteger(input.connectionId) || input.connectionId < 1) throw new Error('planning_center_connection_invalid');
  if (input.cursor !== undefined && (input.cursor === null || input.cursor.length < 1 || input.cursor.length > 2048)) throw new Error('planning_center_cursor_invalid');
  await planningCenterEnqueueStatement(db, input).run();
}

/** Adds to what already waits for this stream; nothing that was queued before is dropped. */
export function planningCenterEnqueueStatement(db: AppDb, input: { connectionId: number; stream: 'people' | 'person_mergers'; cursor?: string | null }): AppStatement {
  const added = 'CAST(?4 AS TEXT)';
  return db.prepare(`INSERT INTO planning_center_sync_jobs(id,connection_id,stream,state,cursor,pending_cursor,rerun_requested,not_before) VALUES(?1,?2,?3,'pending',${added},NULL,0,NULL)
    ON CONFLICT(connection_id,stream) DO UPDATE SET
      state=CASE WHEN planning_center_sync_jobs.state='running' THEN 'running' ELSE 'pending' END,
      cursor=CASE WHEN planning_center_sync_jobs.state='running' THEN planning_center_sync_jobs.cursor ELSE ${addToQueue('planning_center_sync_jobs.cursor', added)} END,
      pending_cursor=CASE WHEN planning_center_sync_jobs.state='running' THEN ${addToQueue('planning_center_sync_jobs.pending_cursor', added)} ELSE planning_center_sync_jobs.pending_cursor END,
      rerun_requested=CASE WHEN planning_center_sync_jobs.state='running' THEN 1 ELSE planning_center_sync_jobs.rerun_requested END,
      not_before=planning_center_sync_jobs.not_before,updated_at=CURRENT_TIMESTAMP`)
    .bind(planningCenterDatabaseId(), input.connectionId, input.stream, input.cursor ?? null);
}

export async function claimPlanningCenterSyncJob(db: AppDb, input: {
  connectionId: number; stream: 'people' | 'person_mergers'; now?: Date; leaseSeconds?: number;
}): Promise<PlanningCenterSyncLease | null> {
  await ensurePlanningCenterSyncJob(db, input);
  const now = input.now ?? new Date();
  const seconds = input.leaseSeconds ?? 300;
  if (!Number.isFinite(seconds) || seconds < 30 || seconds > 900) throw new Error('planning_center_lease_invalid');
  const token = crypto.randomUUID();
  const tokenHash = await sha256Utf8(`planning-center-lease:v1\0${token}`);
  const until = leaseUntil(now, seconds);
  const result = await db.prepare(`UPDATE planning_center_sync_jobs SET state='running',lease_token_hash=?1,lease_until=?2,
      not_before=NULL,attempts=attempts+1,updated_at=CURRENT_TIMESTAMP WHERE connection_id=?3 AND stream=?4
      AND (state IN ('pending','failed') OR (state='running' AND lease_until<=?5))
      AND (not_before IS NULL OR not_before<=?5)`)
    .bind(tokenHash, until, input.connectionId, input.stream, now.toISOString()).run();
  if ((result.meta?.changes ?? 0) !== 1) return null;
  const row = await db.prepare(`SELECT id,connection_id,stream FROM planning_center_sync_jobs WHERE connection_id=?1 AND stream=?2 AND lease_token_hash=?3 AND state='running'`)
    .bind(input.connectionId, input.stream, tokenHash).first<{ id: number; connection_id: number; stream: 'people' | 'person_mergers' }>();
  if (!row) throw new Error('planning_center_lease_unavailable');
  return Object.freeze({ jobId: row.id, connectionId: row.connection_id, stream: row.stream, token, leaseUntil: until });
}

export async function completePlanningCenterSyncJob(db: AppDb, input: { lease: PlanningCenterSyncLease; nextUrl: string | null; now?: Date }): Promise<boolean> {
  const hash = await sha256Utf8(`planning-center-lease:v1\0${input.lease.token}`);
  const next = 'CAST(?1 AS TEXT)';
  const fits = queuesFit(next, 'pending_cursor');
  const result = await db.prepare(`UPDATE planning_center_sync_jobs SET
    state=CASE WHEN rerun_requested=1 OR ${next} IS NOT NULL THEN 'pending' ELSE 'succeeded' END,
    cursor=CASE WHEN ${fits} THEN ${addToQueue(next, 'pending_cursor')} ELSE ${next} END,
    pending_cursor=CASE WHEN ${fits} THEN NULL ELSE pending_cursor END,rerun_requested=CASE WHEN ${fits} THEN 0 ELSE 1 END,lease_token_hash=NULL,lease_until=NULL,last_error_code=NULL,updated_at=CURRENT_TIMESTAMP
    WHERE id=?2 AND connection_id=?3 AND stream=?4 AND state='running' AND lease_token_hash=?5 AND lease_until>?6`)
    .bind(input.nextUrl, input.lease.jobId, input.lease.connectionId, input.lease.stream, hash, (input.now ?? new Date()).toISOString()).run();
  return (result.meta?.changes ?? 0) === 1;
}

async function saveCursor(db: AppDb, input: { connectionId: number; stream: 'people' | 'person_mergers'; nextUrl: string | null }): Promise<void> {
  await db.prepare(`INSERT INTO planning_center_sync_cursors(connection_id,stream,next_url) VALUES(?1,?2,?3)
    ON CONFLICT(connection_id,stream) DO UPDATE SET next_url=excluded.next_url,updated_at=CURRENT_TIMESTAMP`)
    .bind(input.connectionId, input.stream, input.nextUrl).run();
}

export async function failPlanningCenterSyncJob(db: AppDb, input: { lease: PlanningCenterSyncLease; code: string; retry?: boolean; retryAt?: number | null; cursor?: string | null }): Promise<boolean> {
  if (!/^[a-z0-9_:-]{1,128}$/u.test(input.code)) throw new Error('planning_center_error_code_invalid');
  const hash = await sha256Utf8(`planning-center-lease:v1\0${input.lease.token}`);
  const notBefore = input.retryAt && Number.isFinite(input.retryAt) ? new Date(Math.max(Date.now(), input.retryAt)).toISOString() : null;
  const next = 'COALESCE(CAST(?8 AS TEXT),cursor)';
  const fits = queuesFit(next, 'pending_cursor');
  const result = await db.prepare(`UPDATE planning_center_sync_jobs SET state=?1,last_error_code=?2,not_before=?3,
    cursor=CASE WHEN ${fits} THEN ${addToQueue(next, 'pending_cursor')} ELSE ${next} END,
    pending_cursor=CASE WHEN ${fits} THEN NULL ELSE pending_cursor END,rerun_requested=CASE WHEN ${fits} THEN 0 ELSE 1 END,lease_token_hash=NULL,lease_until=NULL,updated_at=CURRENT_TIMESTAMP
    WHERE id=?4 AND connection_id=?5 AND stream=?6 AND state='running' AND lease_token_hash=?7`)
    .bind(input.retry === false ? 'failed' : 'pending', input.code, notBefore, input.lease.jobId, input.lease.connectionId, input.lease.stream, hash, input.cursor ?? null).run();
  return (result.meta?.changes ?? 0) === 1;
}

function attributeString(attributes: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) if (typeof attributes[key] === 'string' && attributes[key].trim()) return attributes[key] as string;
  return null;
}

function attributeBoolean(attributes: Record<string, unknown>, ...keys: string[]): boolean {
  return keys.some((key) => attributes[key] === true || attributes[key] === 1 || attributes[key] === 'true');
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonicalize(item)]));
  return value;
}

function relatedIncluded(page: PlanningCenterPage, row: PlanningCenterPage['data'][number], relationship: string, expectedType: string): PlanningCenterPage['included'] {
  const relation = row.relationships?.[relationship];
  const data = relation && typeof relation === 'object' && !Array.isArray(relation) ? (relation as { data?: unknown }).data : null;
  const ids = new Set(Array.isArray(data) ? data.map((item) => item && typeof item === 'object' && !Array.isArray(item)
    && (item as { type?: unknown }).type === expectedType && typeof (item as { id?: unknown }).id === 'string'
    ? `${expectedType}\0${(item as { id: string }).id}` : null).filter((id): id is string => id !== null) : []);
  return page.included.filter((item) => item.type === expectedType && ids.has(`${item.type}\0${item.id}`)).sort((left, right) => {
    const leftPrimary = attributeBoolean(left.attributes, 'primary', 'is_primary') ? 1 : 0;
    const rightPrimary = attributeBoolean(right.attributes, 'primary', 'is_primary') ? 1 : 0;
    return rightPrimary - leftPrimary || left.id.localeCompare(right.id);
  });
}

function selectedIncludedContact(page: PlanningCenterPage, row: PlanningCenterPage['data'][number], relationship: string, expectedType: string, keys: string[], ignoreBlocked: boolean): string | null {
  const candidates = relatedIncluded(page, row, relationship, expectedType)
    .filter((item) => !ignoreBlocked || (!attributeBoolean(item.attributes, 'blocked', 'is_blocked') && attributeString(item.attributes, 'status')?.toLowerCase() !== 'blocked'))
    .map((item) => attributeString(item.attributes, ...keys))
    .filter((value): value is string => value !== null);
  return candidates[0] ?? null;
}

async function campusScopedOwner(db: AppDb, campusId: number, owner: Awaited<ReturnType<typeof findVerifiedContactOwner>>): Promise<Awaited<ReturnType<typeof findVerifiedContactOwner>>> {
  if (!owner) return null;
  const member = await db.prepare(`SELECT 1 AS ok FROM campus_memberships WHERE campus_id=?1 AND person_id=?2 AND active=1`)
    .bind(campusId, owner.personId).first<{ ok: number }>();
  return member ? owner : null;
}

async function countDeletions(db: AppDb, connectionId: number, providerPersonId: string): Promise<number> {
  return Number(await db.prepare(`SELECT COUNT(*) AS n FROM planning_center_sync_receipts WHERE connection_id=?1 AND provider_person_id=?2 AND action='deleted'`)
    .bind(connectionId, providerPersonId).first<number>('n') ?? 0);
}

/**
 * The church person this record was linked to last, for a record that has no link now. It also looks at earlier
 * connections of the same organization; what the newest connection knows counts. Within a connection an existing link
 * is newest, then the question with the highest case id, unless a deletion came after that question was closed.
 * `question` is the state of that question, and null when the link ended without one.
 */
async function earlierLink(db: AppDb, input: { connectionId: number; organizationId: string; providerPersonId: string }): Promise<{ connectionId: number; personId: number; question: string | null } | null> {
  const row = await db.prepare(`WITH facts AS (
      SELECT m.connection_id,m.person_id,'matched' AS kind,0 AS case_id FROM planning_center_person_mappings m
        WHERE m.provider_person_id=?3 AND m.match_state='matched' AND m.connection_id IN (SELECT id FROM planning_center_connections WHERE organization_id=?2)
      UNION ALL
      SELECT e.connection_id,CAST(SUBSTR(e.external_event_id,8) AS INTEGER),e.evidence_kind,COALESCE(e.review_case_id,0) FROM planning_center_external_evidence e
        WHERE e.provider_person_id=?3 AND e.evidence_kind IN ('person_changed','person_deleted') AND e.connection_id IN (SELECT id FROM planning_center_connections WHERE organization_id=?2)
    )
    SELECT f.connection_id,COALESCE(r.canonical_person_id,p.id) AS person_id,k.state FROM facts f
      JOIN planning_center_connections c ON c.id=f.connection_id
      JOIN people p ON p.id=f.person_id
      LEFT JOIN person_merge_redirects r ON r.loser_person_id=p.id
      LEFT JOIN identity_resolution_cases k ON k.id=f.case_id AND f.kind='person_changed'
    ORDER BY CASE WHEN c.id=?1 THEN 0 ELSE 1 END,c.created_at DESC,c.id DESC,CASE f.kind WHEN 'matched' THEN 0 ELSE 1 END,
      f.case_id DESC,CASE f.kind WHEN 'person_deleted' THEN 0 ELSE 1 END LIMIT 1`)
    .bind(input.connectionId, input.organizationId, input.providerPersonId).first<{ connection_id: number; person_id: number; state: string | null }>();
  return row && { connectionId: row.connection_id, personId: row.person_id, question: row.state };
}

/** A case for two church people; nothing is merged. `once` does not ask again about an event that was already decided. */
async function openReviewCase(db: AppDb, input: { connectionId: number; people: readonly [number, number]; externalEventId: string; once?: boolean }): Promise<number | null> {
  const personA = Math.min(...input.people); const personB = Math.max(...input.people);
  const find = async () => {
    const rows = (await db.prepare(`SELECT id,state,evidence_json FROM identity_resolution_cases WHERE campus_id=(SELECT campus_id FROM planning_center_connections WHERE id=?1)
      AND person_a_id=?2 AND person_b_id=?3 ORDER BY id DESC`).bind(input.connectionId, personA, personB).all<{ id: number; state: string; evidence_json: unknown }>()).results;
    const about = (value: unknown) => ((typeof value === 'string' ? JSON.parse(value) : value) as { externalEventId?: unknown } | null)?.externalEventId;
    return (rows.find((row) => row.state === 'open') ?? (input.once ? rows.find((row) => about(row.evidence_json) === input.externalEventId) : undefined))?.id ?? null;
  };
  const existing = await find();
  if (existing !== null) return existing;
  return (await db.prepare(`INSERT INTO identity_resolution_cases(campus_id,person_a_id,person_b_id,score,evidence_json,risk)
    SELECT c.campus_id,?1,?2,60,?3,'high' FROM planning_center_connections c WHERE c.id=?4 ON CONFLICT DO NOTHING RETURNING id`)
    .bind(personA, personB, JSON.stringify({ source: 'planning_center', externalEventId: input.externalEventId }), input.connectionId).first<{ id: number }>())?.id ?? find();
}

async function syncPerson(db: AppDb, env: PlanningCenterCredentialEnv, input: { connectionId: number; campusId: number; organizationId: string; page: PlanningCenterPage; row: PlanningCenterPage['data'][number] }): Promise<'created' | 'updated' | 'review' | 'unchanged'> {
  if (input.row.type !== 'Person') throw new Error('planning_center_person_shape_invalid');
  if (!/^[0-9]{1,32}$/u.test(input.row.id)) throw new Error('planning_center_provider_id_invalid');
  const attributes = input.row.attributes;
  const emailRelated = relatedIncluded(input.page, input.row, 'emails', 'Email');
  const phoneRelated = relatedIncluded(input.page, input.row, 'phone_numbers', 'PhoneNumber');
  const email = selectedIncludedContact(input.page, input.row, 'emails', 'Email', ['address', 'email'], true) ?? (emailRelated.length === 0 ? attributeString(attributes, 'email', 'primary_email') : null);
  const phone = selectedIncludedContact(input.page, input.row, 'phone_numbers', 'PhoneNumber', ['number', 'phone_number', 'phone'], false) ?? (phoneRelated.length === 0 ? attributeString(attributes, 'phone_number', 'phone') : null);
  const first = attributeString(attributes, 'first_name');
  const last = attributeString(attributes, 'last_name');
  const name = attributeString(attributes, 'name') ?? ([first, last].filter(Boolean).join(' ') || `Planning Center ${input.row.id}`);
  const normalizedEmail = email ? normalizeEmail(email) : null;
  const normalizedPhone = phone ? normalizePhone(phone) : null;
  const normalizedName = normalizeName(name) ?? normalizeName(`Planning Center ${input.row.id}`);
  const payloadDigest = await sha256Utf8(JSON.stringify(canonicalize({ type: input.row.type, id: input.row.id, attributes, selected: { email: normalizedEmail, phone: normalizedPhone, name: normalizedName } })));
  const providerUpdatedAt = typeof attributes.updated_at === 'string' ? attributes.updated_at : null;
  const prior = await db.prepare(`SELECT person_id,match_state,provider_updated_at FROM planning_center_person_mappings WHERE connection_id=?1 AND provider_person_id=?2`)
    .bind(input.connectionId, input.row.id).first<{ person_id: number | null; match_state: string; provider_updated_at: string | null }>();
  // An answer older than the one already taken over must not bring old details back.
  if (prior && prior.match_state !== 'deleted' && Date.parse(providerUpdatedAt ?? '') < Date.parse(prior.provider_updated_at ?? '')) {
    await db.prepare(`UPDATE planning_center_person_mappings SET last_seen_at=datetime('now') WHERE connection_id=?1 AND provider_person_id=?2`).bind(input.connectionId, input.row.id).run();
    return 'unchanged';
  }
  const sourceKey = { campusId: input.campusId, source: 'planning_center', sourceRecordKey: `${input.organizationId}:${input.row.id}` } as const;
  // Planning Center is the authority for its own record: a change is a new version of it. The expected version
  // keeps a concurrent change, and content that changed without anyone asking for it, refused by the gateway.
  const known = await getIdentitySourceRecord(db, env, sourceKey);
  const source = await registerIdentitySource(db, env, {
    ...sourceKey, replaceVersion: known ? { expectedVersion: known.version } : undefined,
    email: normalizedEmail, phone: normalizedPhone, name: normalizedName,
    attachmentPolicy: 'external_review', sourceDigest: payloadDigest,
  });
  const emailOwner = await campusScopedOwner(db, input.campusId, normalizedEmail ? await findVerifiedContactOwner(db, { kind: 'email', value: normalizedEmail }) : null);
  const phoneOwner = await campusScopedOwner(db, input.campusId, normalizedPhone ? await findVerifiedContactOwner(db, { kind: 'phone', value: normalizedPhone }) : null);
  const ownerConflict = emailOwner && phoneOwner && emailOwner.personId !== phoneOwner.personId;
  const linkedPersonId = prior?.match_state === 'matched' ? prior.person_id : null;
  // Also after a deletion and in a new connection, until people decided that the two are different.
  const before = linkedPersonId ? null : await earlierLink(db, { connectionId: input.connectionId, organizationId: input.organizationId, providerPersonId: input.row.id });
  const earlier = before?.question === 'different_people' ? null : before;
  // This connection already asked, and the record was not away since.
  const asked = Boolean(earlier?.question) && earlier?.connectionId === input.connectionId && prior?.match_state !== 'deleted';
  const expectedPersonId = linkedPersonId ?? (asked ? null : earlier?.personId ?? null);
  // The details now belong to somebody else here. The link is not moved: people compare the two first.
  const otherOwner = expectedPersonId ? [emailOwner, phoneOwner].find((owner) => owner && owner.personId !== expectedPersonId) : null;
  if (expectedPersonId && otherOwner) {
    const reviewCaseId = await openReviewCase(db, { connectionId: input.connectionId, people: [expectedPersonId, otherOwner.personId], externalEventId: `person:${input.row.id}` });
    await db.prepare(`INSERT INTO planning_center_external_evidence(evidence_id,connection_id,provider_person_id,external_event_id,evidence_kind,event_digest,review_case_id)
      VALUES(?1,?2,?3,?4,'person_changed',?5,?6) ON CONFLICT(evidence_id) DO NOTHING`).bind(await sha256Utf8(`planning-center-changed:v1\0${input.connectionId}\0${input.row.id}\0${reviewCaseId}`),
      input.connectionId, input.row.id, `linked:${expectedPersonId}`, payloadDigest, reviewCaseId).run();
  }
  // Until people decide, only the person who was linked before can be linked again.
  const held = Boolean(otherOwner) || (!!earlier?.question && earlier.personId !== (emailOwner?.personId ?? phoneOwner?.personId));
  const personId = ownerConflict || held ? null : (emailOwner?.personId ?? phoneOwner?.personId ?? linkedPersonId);
  const matchState = ownerConflict || held ? 'review' : personId ? 'matched' : normalizedEmail || normalizedPhone ? 'review' : (prior?.match_state === 'review' ? 'review' : 'unmatched');
  const mapping = db.prepare(`INSERT INTO planning_center_person_mappings(connection_id,provider_person_id,source_record_id,person_id,match_state,provider_updated_at)
    VALUES(?1,?2,?3,?4,?5,?6)
    ON CONFLICT(connection_id,provider_person_id) DO UPDATE SET source_record_id=excluded.source_record_id,
      person_id=CASE WHEN excluded.match_state='review' THEN NULL WHEN planning_center_person_mappings.person_id IS NULL THEN excluded.person_id
        WHEN excluded.person_id IS NULL OR planning_center_person_mappings.person_id=excluded.person_id THEN planning_center_person_mappings.person_id ELSE NULL END,
      match_state=CASE WHEN planning_center_person_mappings.person_id IS NOT NULL AND excluded.person_id IS NOT NULL
          AND planning_center_person_mappings.person_id<>excluded.person_id THEN 'review' ELSE excluded.match_state END,
      provider_updated_at=excluded.provider_updated_at,last_seen_at=datetime('now'),updated_at=CURRENT_TIMESTAMP`)
    .bind(input.connectionId, input.row.id, source.sourceRecordId, personId, matchState, providerUpdatedAt);
  const action = prior ? (prior.match_state === matchState && prior.person_id === personId ? 'unchanged' : 'updated') : 'created';
  // Going back to earlier content, and coming back after a deletion, are changes with their own receipt.
  const restored = prior?.match_state === 'deleted' ? await countDeletions(db, input.connectionId, input.row.id) : 0;
  const receiptId = await sha256Utf8(`planning-center-sync:v1\0${input.connectionId}\0${input.row.id}\0${payloadDigest}${source.version > 1 ? `\0version:${source.version}` : ''}${restored ? `\0restored:${restored}` : ''}`);
  // Together, so that an interrupted run cannot leave a link without its receipt.
  await db.batch([mapping, db.prepare(`INSERT INTO planning_center_sync_receipts(receipt_id,connection_id,provider_person_id,source_record_id,source_version,source_digest,payload_digest,action)
    VALUES(?1,?2,?3,?4,?5,?6,?7,?8) ON CONFLICT(receipt_id) DO NOTHING`).bind(receiptId, input.connectionId, input.row.id, source.sourceRecordId, source.version, source.sourceDigest, payloadDigest, action)]);
  return matchState === 'review' ? 'review' : action;
}

export async function syncPlanningCenterPeoplePage(db: AppDb, env: PlanningCenterCredentialEnv, input: { connectionId: number; campusId: number; page: PlanningCenterPage }): Promise<{ processed: number; reviews: number }> {
  const connection = await db.prepare(`SELECT organization_id,campus_id FROM planning_center_connections WHERE id=?1`)
    .bind(input.connectionId).first<{ organization_id: string; campus_id: number }>();
  if (!connection || connection.campus_id !== input.campusId || !/^[0-9]{1,32}$/u.test(connection.organization_id)) throw new Error('planning_center_connection_scope_invalid');
  let reviews = 0;
  for (const row of input.page.data) {
    const action = await syncPerson(db, env, { ...input, organizationId: connection.organization_id, page: input.page, row });
    if (action === 'review') reviews += 1;
  }
  return { processed: input.page.data.length, reviews };
}

export async function markPlanningCenterPersonDeleted(db: AppDb, input: { connectionId: number; providerPersonId: string }): Promise<boolean> {
  if (!/^[0-9]{1,32}$/u.test(input.providerPersonId)) throw new Error('planning_center_provider_id_invalid');
  const mapping = await db.prepare(`SELECT m.source_record_id,s.version AS source_version,s.source_digest,m.match_state,m.person_id FROM planning_center_person_mappings m
    JOIN identity_source_records s ON s.id=m.source_record_id WHERE m.connection_id=?1 AND m.provider_person_id=?2`)
    .bind(input.connectionId, input.providerPersonId).first<{ source_record_id: number; source_version: number; source_digest: string; match_state: string; person_id: number | null }>();
  if (!mapping || mapping.match_state === 'deleted') return false;
  const deletions = await countDeletions(db, input.connectionId, input.providerPersonId);
  const again = deletions ? `\0${deletions}` : '';
  const digest = await sha256Utf8(`planning-center-deleted:v1\0${input.connectionId}\0${input.providerPersonId}`);
  await db.batch([
    // Who it was, for the day the person comes back. The closed question is older than this, see earlierLink.
    ...(mapping.person_id ? [db.prepare(`INSERT INTO planning_center_external_evidence(evidence_id,connection_id,provider_person_id,external_event_id,evidence_kind,event_digest,review_case_id)
      VALUES(?1,?2,?3,?4,'person_deleted',?5,(SELECT MAX(c.id) FROM planning_center_external_evidence e JOIN identity_resolution_cases c ON c.id=e.review_case_id
        WHERE e.connection_id=?2 AND e.provider_person_id=?3 AND e.evidence_kind='person_changed' AND c.state<>'open')) ON CONFLICT(evidence_id) DO NOTHING`)
      .bind(await sha256Utf8(`planning-center-delete-evidence:v1\0${input.connectionId}\0${input.providerPersonId}${again}`), input.connectionId, input.providerPersonId, `linked:${mapping.person_id}`, digest)] : []),
    db.prepare(`UPDATE planning_center_person_mappings SET person_id=NULL,match_state='deleted',updated_at=CURRENT_TIMESTAMP WHERE connection_id=?1 AND provider_person_id=?2`)
      .bind(input.connectionId, input.providerPersonId),
    db.prepare(`INSERT INTO planning_center_sync_receipts(receipt_id,connection_id,provider_person_id,source_record_id,source_version,source_digest,payload_digest,action)
      VALUES(?1,?2,?3,?4,?5,?6,?7,'deleted') ON CONFLICT(receipt_id) DO NOTHING`)
      .bind(await sha256Utf8(`planning-center-delete-receipt:v1\0${input.connectionId}\0${input.providerPersonId}${again}`), input.connectionId, input.providerPersonId, mapping.source_record_id,
        mapping.source_version, mapping.source_digest, digest),
  ]);
  return true;
}

/** Planning Center sends these ids as numbers, and also as relationships. */
function mergerPersonId(row: PlanningCenterPage['data'][number], name: 'person_to_keep' | 'person_to_remove'): string | null {
  const id = row.attributes[`${name}_id`] ?? (row.relationships?.[name] as { data?: { id?: unknown } } | undefined)?.data?.id;
  return (typeof id === 'string' || typeof id === 'number') && /^[0-9]{1,32}$/u.test(String(id)) ? String(id) : null;
}

export async function recordPlanningCenterMergerEvidence(db: AppDb, input: { connectionId: number; page: PlanningCenterPage }): Promise<number> {
  let recorded = 0;
  for (const row of input.page.data) {
    if (row.type !== 'PersonMerger' || !/^[\x21-\x7e]{1,256}$/u.test(row.id)) throw new Error('planning_center_merger_shape_invalid');
    const eventDigest = await sha256Utf8(JSON.stringify(canonicalize({ type: row.type, id: row.id, attributes: row.attributes })));
    const providerPersonId = mergerPersonId(row, 'person_to_keep');
    const providerPersonRemoveId = mergerPersonId(row, 'person_to_remove');
    let reviewCaseId: number | null = null;
    if (providerPersonId && providerPersonRemoveId && providerPersonId !== providerPersonRemoveId) {
      const keep = await db.prepare(`SELECT person_id FROM planning_center_person_mappings WHERE connection_id=?1 AND provider_person_id=?2 AND match_state='matched'`).bind(input.connectionId, providerPersonId).first<{ person_id: number | null }>();
      const remove = await db.prepare(`SELECT person_id FROM planning_center_person_mappings WHERE connection_id=?1 AND provider_person_id=?2 AND match_state='matched'`).bind(input.connectionId, providerPersonRemoveId).first<{ person_id: number | null }>();
      if (keep?.person_id && remove?.person_id && keep.person_id !== remove.person_id) {
        reviewCaseId = await openReviewCase(db, { connectionId: input.connectionId, people: [keep.person_id, remove.person_id], externalEventId: row.id, once: true });
      }
    }
    const result = await db.prepare(`INSERT INTO planning_center_external_evidence(evidence_id,connection_id,provider_person_id,provider_person_remove_id,external_event_id,evidence_kind,event_digest,review_case_id)
      VALUES(?1,?2,?3,?4,?5,'person_merger',?6,?7) ON CONFLICT(evidence_id) DO NOTHING`).bind(await sha256Utf8(`planning-center-merger:v1\0${input.connectionId}\0${row.id}`), input.connectionId, providerPersonId, providerPersonRemoveId, row.id, eventDigest, reviewCaseId).run();
    recorded += (result.meta?.changes ?? 0);
  }
  return recorded;
}

async function recordPlanningCenterSyncFailure(db: AppDb, lease: PlanningCenterSyncLease, error: unknown, cursor: string | null): Promise<void> {
  if (error instanceof PlanningCenterRateLimitError) await failPlanningCenterSyncJob(db, { lease, cursor, code: 'rate_limited', retryAt: error.retryAt });
  else if (error instanceof PlanningCenterTimeoutError) await failPlanningCenterSyncJob(db, { lease, cursor, code: 'timeout' });
  else if (error instanceof PlanningCenterNotFoundError) await failPlanningCenterSyncJob(db, { lease, cursor, code: 'not_found', retry: false });
  else {
    // Only the kind of error and its database code: a message can contain personal data.
    const cause = error instanceof Error ? (error as { code?: unknown }).code ?? /SQLITE_[A-Z_]+/u.exec(error.message)?.[0] : undefined;
    console.error('planning center sync failed', lease.connectionId, lease.stream, error instanceof Error ? error.name : 'unknown', cause ?? '');
    await failPlanningCenterSyncJob(db, { lease, cursor, code: error instanceof Error && error.message === 'planning_center_next_invalid' ? 'cursor_invalid' : 'sync_failed', retry: false });
  }
}

type SyncTarget = Readonly<{ env: PlanningCenterCredentialEnv; credentials: PlanningCenterCredentials; id: number; campus_id: number; base_url: string; organization_id: string }>;

function fetchPage(target: SyncTarget, path: string): Promise<PlanningCenterPage> {
  const { clientId, secret, userAgent } = target.credentials;
  return fetchPlanningCenterPage({ baseUrl: target.base_url, path, clientId, secret, userAgent });
}

/** With a token of another organization everybody would look deleted, and strangers and their merged profiles would be read in. */
async function requireOrganization(target: SyncTarget): Promise<void> {
  const { clientId, secret, userAgent } = target.credentials;
  const { id } = await fetchPlanningCenterOrganization({ baseUrl: target.base_url, clientId, secret, userAgent });
  if (id !== target.organization_id) throw new Error('planning_center_organization_mismatch');
}

/** One person by id. Someone who is gone is an answer, not a failure. */
async function syncOnePerson(db: AppDb, target: SyncTarget, providerPersonId: string): Promise<void> {
  let page: PlanningCenterPage;
  try { page = await fetchPage(target, planningCenterPeopleCursor([providerPersonId])); }
  catch (error) {
    if (!(error instanceof PlanningCenterNotFoundError) && !(error instanceof PlanningCenterOtherPersonError)) throw error;
    const linked = await db.prepare(`SELECT match_state FROM planning_center_person_mappings WHERE connection_id=?1 AND provider_person_id=?2`)
      .bind(target.id, providerPersonId).first<{ match_state: string }>();
    if (!linked || linked.match_state === 'deleted') return;
    // Merged away or deleted? Read the merge while the link still says which church person it was.
    const mergers = await fetchPage(target, `/people/v2/person_mergers?where[person_to_remove_id]=${providerPersonId}`);
    await recordPlanningCenterMergerEvidence(db, { connectionId: target.id, page: mergers });
    if (error instanceof PlanningCenterOtherPersonError && !mergers.data.some((row) => mergerPersonId(row, 'person_to_remove') === providerPersonId)) throw error;
    await markPlanningCenterPersonDeleted(db, { connectionId: target.id, providerPersonId });
    return;
  }
  await syncPlanningCenterPeoplePage(db, { ...target.env, ...target.credentials }, { connectionId: target.id, campusId: target.campus_id, page });
}

/** The next request would fail in the same way. */
function stopsRequests(error: unknown): boolean {
  return error instanceof PlanningCenterRateLimitError
    || (error instanceof Error && error.message === 'planning_center_http_401');
}

/** Perhaps only this person, perhaps Planning Center itself: after the second one in a pass only the list is tried. */
function mayBeOutage(error: unknown): boolean {
  return error instanceof PlanningCenterTimeoutError || error instanceof TypeError || (error instanceof Error && /^planning_center_http_5\d\d$/u.test(error.message));
}

/**
 * People a complete list did not show since it began. A list can leave somebody out, so this is only a reason to
 * ask for each of them; nobody is marked as deleted for being absent.
 */
async function peopleMissingFromList(db: AppDb, connectionId: number): Promise<string[]> {
  return (await db.prepare(`SELECT m.provider_person_id FROM planning_center_person_mappings m
    JOIN planning_center_sync_cursors c ON c.connection_id=m.connection_id AND c.stream='people'
    WHERE m.connection_id=?1 AND m.match_state<>'deleted' AND m.last_seen_at<c.high_watermark
    ORDER BY m.last_seen_at,m.provider_person_id LIMIT ${PLANNING_CENTER_MISSING_BATCH_SIZE}`).bind(connectionId).all<{ provider_person_id: string }>()).results.map((row) => row.provider_person_id);
}

/** Up to a page of people by id, then one page of the list. Returns the next cursor; `keep` is what a failure leaves waiting. */
async function syncPeopleStream(db: AppDb, target: SyncTarget, jobCursor: string | null, listPosition: string | null, keep: (cursor: string) => void): Promise<{ next: string | null; list: string | null }> {
  const queue = queuedPeople(jobCursor);
  const failed: string[] = [];
  let failure: unknown; let outages = 0; let asked = 0;
  while (asked < Math.min(queue.length, PLANNING_CENTER_PERSON_BATCH_SIZE) && outages < 2) {
    const id = queue[asked]; asked += 1;
    // Somebody who fails goes to the end, so that the others get their turn.
    keep(planningCenterPeopleCursor([...queue.slice(asked), ...failed, id]));
    try { await syncOnePerson(db, target, id); }
    catch (error) {
      if (stopsRequests(error)) throw error;
      if (mayBeOutage(error)) outages += 1;
      failure ??= error; failed.push(id);
    }
  }
  const waiting = [...queue.slice(asked), ...failed];
  const path = (queue.length ? listPosition : jobCursor ?? listPosition) ?? PEOPLE_LIST;
  keep(waiting.length ? planningCenterPeopleCursor(waiting) : path);
  if (path === PEOPLE_LIST) await db.prepare(`INSERT INTO planning_center_sync_cursors(connection_id,stream,next_url,high_watermark) VALUES(?1,'people',NULL,datetime('now'))
    ON CONFLICT(connection_id,stream) DO UPDATE SET high_watermark=excluded.high_watermark`).bind(target.id).run();
  const page = await fetchPage(target, path);
  await syncPlanningCenterPeoplePage(db, { ...target.env, ...target.credentials }, { connectionId: target.id, campusId: target.campus_id, page });
  const list = nextPlanningCenterUrl(target.base_url, page.links);
  const next = fittingPeopleCursor([...waiting, ...(list === null ? await peopleMissingFromList(db, target.id) : [])]) ?? list;
  if (failed.length) {
    await saveCursor(db, { connectionId: target.id, stream: 'people', nextUrl: list });
    if (next) keep(next);
    throw failure;
  }
  return { next, list };
}

/**
 * Traffic-independent bounded sweeper. Webhooks/manual actions only enqueue durable jobs.
 * A failure is recorded on its own job and connection, and the other connections still run.
 * A failure that cannot be recorded is thrown at the end, so the pass does not look successful.
 */
export async function runPlanningCenterSyncPass(env: PlanningCenterCredentialEnv, db: AppDb, now = new Date()): Promise<{ claimed: number; completed: number; retried: number }> {
  let credentials: PlanningCenterCredentials;
  try { credentials = planningCenterCredentials(env); } catch (error) { if (error instanceof Error && error.message === 'planning_center_not_configured') return { claimed: 0, completed: 0, retried: 0 }; throw error; }
  const connections = await db.prepare(`SELECT c.id,c.campus_id,c.base_url,c.organization_id,MIN(j.updated_at) AS oldest_due_job_at
      FROM planning_center_connections c
      JOIN planning_center_sync_jobs j ON j.connection_id=c.id
      WHERE c.state='active' AND (
        (j.state IN ('pending','failed') AND (j.not_before IS NULL OR j.not_before<=?1))
        OR (j.state='running' AND j.lease_until<=?1)
      )
      GROUP BY c.id,c.campus_id,c.base_url,c.organization_id,c.last_success_at
      ORDER BY MIN(j.attempts),MIN(j.updated_at),CASE WHEN c.last_success_at IS NULL THEN 0 ELSE 1 END,c.last_success_at,c.id
      LIMIT ${PLANNING_CENTER_CONNECTION_BATCH_SIZE}`).bind(now.toISOString())
    .all<{ id: number; campus_id: number; base_url: string; organization_id: string; oldest_due_job_at: string | Date }>();
  let claimed = 0; let completed = 0; let retried = 0; let timeouts = 0;
  const unrecorded: unknown[] = [];
  for (const connection of connections.results) {
    if (timeouts >= PLANNING_CENTER_MAX_TIMEOUTS) break;
    let connectionClaimed = 0;
    let connectionFailed = false;
    for (const stream of ['people', 'person_mergers'] as const) {
      let lease: PlanningCenterSyncLease | null = null;
      let keep: string | null = null;
      try {
        await ensurePlanningCenterSyncJob(db, { connectionId: connection.id, stream });
        lease = await claimPlanningCenterSyncJob(db, { connectionId: connection.id, stream, now });
        if (!lease) continue;
        claimed += 1;
        connectionClaimed += 1;
        const cursor = await db.prepare(`SELECT next_url FROM planning_center_sync_cursors WHERE connection_id=?1 AND stream=?2`)
          .bind(connection.id, stream).first<{ next_url: string | null }>();
        const jobCursor = await db.prepare(`SELECT cursor FROM planning_center_sync_jobs WHERE id=?1 AND state='running'`).bind(lease.jobId).first<{ cursor: string | null }>();
        const target = { env, credentials, ...connection };
        await requireOrganization(target); // every stream, before its first request
        let result: { next: string | null; list: string | null };
        if (stream === 'people') result = await syncPeopleStream(db, target, jobCursor?.cursor ?? null, cursor?.next_url ?? null, (waiting) => { keep = waiting; });
        else {
          const page = await fetchPage(target, jobCursor?.cursor ?? cursor?.next_url ?? '/people/v2/person_mergers');
          await recordPlanningCenterMergerEvidence(db, { connectionId: connection.id, page });
          const next = nextPlanningCenterUrl(connection.base_url, page.links);
          result = { next, list: next };
        }
        if (await completePlanningCenterSyncJob(db, { lease, nextUrl: result.next, now })) {
          await saveCursor(db, { connectionId: connection.id, stream, nextUrl: result.list });
          completed += 1;
        } else { retried += 1; connectionFailed = true; }
      } catch (error) {
        connectionFailed = true;
        if (!lease) { unrecorded.push(error); continue; }
        retried += 1;
        if (error instanceof PlanningCenterTimeoutError) timeouts += 1;
        try { await recordPlanningCenterSyncFailure(db, lease, error, keep); } catch (failure) { unrecorded.push(failure); }
      }
    }
    try {
      if (connectionClaimed === 2 && !connectionFailed) {
        await db.prepare(`UPDATE planning_center_connections SET last_success_at=CURRENT_TIMESTAMP,last_error_code=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?1`).bind(connection.id).run();
      } else if (connectionFailed) {
        await db.prepare(`UPDATE planning_center_connections SET last_error_code='sync_failed',updated_at=CURRENT_TIMESTAMP WHERE id=?1`).bind(connection.id).run();
      }
    } catch (error) { unrecorded.push(error); }
  }
  if (unrecorded.length) throw unrecorded[0];
  return { claimed, completed, retried };
}
