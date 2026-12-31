import { afterEach, expect, it, vi } from 'vitest';
import type { AppDb, AppStatement } from '../src/lib/appDb';
import {
  claimPlanningCenterSyncJob, enqueuePlanningCenterSyncJob, planningCenterDatabaseId, runPlanningCenterSyncPass,
} from '../src/lib/planningCenterSync';

const credentials = {
  IDENTITY_SOURCE_KEY_SECRET: 'local-test-stable-source-key-at-least-thirty-two-characters',
  IDENTITY_SOURCE_KEY_ID: 'v1',
  PLANNING_CENTER_CLIENT_ID: 'client_test',
  PLANNING_CENTER_SECRET: 'secret_test',
  PLANNING_CENTER_USER_AGENT: 'Test <https://church.example/contact>',
  PLANNING_CENTER_WEBHOOK_SECRET: 'planning-center-webhook-secret-test',
};
const BASE = 'https://api.planningcenteronline.com';
/** The cursor the webhook endpoint queues for an event about one person. */
const exactCursor = (id: string) => `/people/v2/people/${id}?include=emails,phone_numbers`;

/** The organization of the connection under test. */
let connected = '';

/** A made-up Planning Center: people it still has by id, everyone else is a 404. */
function stubProvider(present: Record<string, string> = {}) {
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push(url.pathname);
    const organization = /^\/people\/v2$/u.test(url.pathname) ? connected : null;
    if (organization) return Response.json({ data: { type: 'Organization', id: organization, attributes: {} } });
    const person = (id: string) => ({ type: 'Person', id, attributes: { name: `Test ${id}`, email: present[id] } });
    const exact = /^\/people\/v2\/people\/([0-9]+)$/u.exec(url.pathname)?.[1];
    if (exact) return present[exact] ? Response.json({ data: person(exact), included: [], links: {} }) : new Response(null, { status: 404 });
    const data = url.pathname === '/people/v2/people' ? Object.keys(present).map(person) : [];
    return Response.json({ data, included: [], links: { next: null } });
  });
  return requests;
}

/** Runs the real statements, except that those `matches` selects fail like a database error. */
function failingDb(db: AppDb, matches: (sql: string, values: unknown[]) => boolean): AppDb {
  const wrap = (sql: string, statement: AppStatement, values: unknown[]): AppStatement => new Proxy(statement, {
    get(target, key) {
      if (key === 'bind') return (...next: unknown[]) => wrap(sql, target.bind(...next), next);
      const member = Reflect.get(target, key) as unknown;
      if (typeof member !== 'function') return member;
      return (...args: unknown[]) => (matches(sql, values)
        ? Promise.reject(new Error('made-up database failure')) : (member as (...a: unknown[]) => unknown).apply(target, args));
    },
  });
  return new Proxy(db, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => wrap(sql, target.prepare(sql), []);
      const member = Reflect.get(target, key) as unknown;
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
}

export function planningCenterDeletedPerson(db: AppDb) {
  afterEach(async () => {
    connected = '';
    vi.unstubAllGlobals();
    await db.prepare("UPDATE planning_center_connections SET state='disabled'").run();
  });

  const connect = async (id: number, campusId = 1) => {
    connected ||= String(id);
    if (campusId !== 1) await db.prepare('INSERT INTO campuses(id,slug,name) VALUES(?1,?2,?3)').bind(campusId, `pco-deleted-${campusId}`, `Test ${campusId}`).run();
    await db.prepare("INSERT INTO planning_center_connections(id,campus_id,base_url,organization_id,state) VALUES(?1,?2,?3,?4,'active')")
      .bind(id, campusId, BASE, String(id)).run();
  };
  /** Someone with an account in the church whose verified address is the one in Planning Center. */
  const churchPerson = async (id: number, email: string) => {
    await db.prepare("INSERT INTO people(id,display_name,email,role,home_campus_id) VALUES(?1,?2,?3,'member',1)").bind(id, `Test ${id}`, email).run();
    await db.prepare(`INSERT INTO campus_memberships(person_id,campus_id,active) VALUES(?1,1,1)
      ON CONFLICT(person_id,campus_id) DO UPDATE SET active=1`).bind(id).run();
    const contactId = planningCenterDatabaseId();
    await db.prepare("INSERT INTO contact_points(id,kind,normalized_value,display_value) VALUES(?1,'email',?2,?2)").bind(contactId, email).run();
    await db.prepare("INSERT INTO person_contact_links(id,person_id,contact_point_id,kind,source) VALUES(?1,?2,?3,'email','test')").bind(planningCenterDatabaseId(), id, contactId).run();
    await db.prepare("INSERT INTO verified_contact_owners(contact_point_id,person_id,verification_method) VALUES(?1,?2,'email_link')").bind(contactId, id).run();
  };
  const churchRecords = async (id: number) => Promise.all([
    'SELECT * FROM people WHERE id=?1', 'SELECT * FROM campus_memberships WHERE person_id=?1', 'SELECT * FROM person_contact_links WHERE person_id=?1',
    'SELECT * FROM verified_contact_owners WHERE person_id=?1',
  ].map(async (sql) => (await db.prepare(sql).bind(id).all()).results));
  const mapping = (connectionId: number, id: string) => db.prepare('SELECT * FROM planning_center_person_mappings WHERE connection_id=?1 AND provider_person_id=?2')
    .bind(connectionId, id).first<{ source_record_id: number; person_id: number | null; match_state: string }>();
  const source = (id: number) => db.prepare('SELECT * FROM identity_source_records WHERE id=?1').bind(id).first<{ version: number; source_digest: string }>();
  const deletions = async (connectionId: number) => (await db.prepare(`SELECT * FROM planning_center_sync_receipts
    WHERE connection_id=?1 AND action='deleted' ORDER BY receipt_id`).bind(connectionId).all()).results;
  const job = (connectionId: number, stream = 'people') => db.prepare(`SELECT state,cursor,last_error_code,lease_token_hash
    FROM planning_center_sync_jobs WHERE connection_id=?1 AND stream=?2`).bind(connectionId, stream).first();
  const connectionError = (connectionId: number) => db.prepare('SELECT last_error_code FROM planning_center_connections WHERE id=?1').bind(connectionId).first<string>('last_error_code');
  const pass = (now?: Date, target = db) => runPlanningCenterSyncPass(credentials, target, now);

  it('marks the mapping deleted, writes one receipt, keeps the church person and goes on', async () => {
    await connect(7411);
    await churchPerson(74110, 'kept@example.test');
    stubProvider({ 7001: 'kept@example.test', 7002: 'other@example.test' });
    await enqueuePlanningCenterSyncJob(db, { connectionId: 7411, stream: 'people' });
    await pass();
    const matched = await mapping(7411, '7001');
    expect(matched).toMatchObject({ person_id: 74110, match_state: 'matched' });
    const before = await churchRecords(74110);
    expect(before.map((rows) => rows.length)).toEqual([1, 1, 1, 1]);
    const sourceBefore = await source(matched!.source_record_id);

    stubProvider({ 7002: 'other@example.test' });
    await enqueuePlanningCenterSyncJob(db, { connectionId: 7411, stream: 'people', cursor: exactCursor('7001') });
    expect(await pass()).toMatchObject({ retried: 0 });
    expect(await mapping(7411, '7001')).toMatchObject({ person_id: null, match_state: 'deleted', source_record_id: matched!.source_record_id });
    expect(await deletions(7411)).toMatchObject([{
      provider_person_id: '7001', source_record_id: matched!.source_record_id, source_version: sourceBefore!.version, source_digest: sourceBefore!.source_digest,
    }]);
    expect(await job(7411)).toEqual({ state: 'succeeded', cursor: null, last_error_code: null, lease_token_hash: null });
    expect(await connectionError(7411)).toBeNull();
    // Only the link to Planning Center goes: the account, membership, contacts and source record stay.
    expect(await churchRecords(74110)).toEqual(before);
    expect(await source(matched!.source_record_id)).toEqual(sourceBefore);
    // The same pass goes on with the list.
    expect((await mapping(7411, '7002'))?.match_state).toBe('review');

    // Planning Center repeats its events: the same deletion again changes nothing.
    const deleted = await mapping(7411, '7001');
    const receipts = await deletions(7411);
    await db.prepare("UPDATE planning_center_person_mappings SET updated_at='2031-01-01 00:00:00' WHERE connection_id=7411 AND provider_person_id='7001'").run();
    await enqueuePlanningCenterSyncJob(db, { connectionId: 7411, stream: 'people', cursor: exactCursor('7001') });
    await pass();
    expect(await mapping(7411, '7001')).toEqual({ ...deleted, updated_at: '2031-01-01 00:00:00' });
    expect(await deletions(7411)).toEqual(receipts);
    expect(await churchRecords(74110)).toEqual(before);
  });

  it('goes on when the deleted person was never seen here', async () => {
    await connect(7412);
    stubProvider();
    await enqueuePlanningCenterSyncJob(db, { connectionId: 7412, stream: 'people', cursor: exactCursor('7010') });
    expect(await pass()).toMatchObject({ retried: 0 });
    expect(await mapping(7412, '7010')).toBeNull();
    expect(await deletions(7412)).toEqual([]);
    expect(await job(7412)).toMatchObject({ state: 'succeeded', cursor: null });
  });

  it('recovers a job that was left running by the old error', async () => {
    await connect(7413);
    stubProvider({ 7020: 'stuck@example.test' });
    await enqueuePlanningCenterSyncJob(db, { connectionId: 7413, stream: 'people' });
    await pass();
    await enqueuePlanningCenterSyncJob(db, { connectionId: 7413, stream: 'people', cursor: exactCursor('7020') });
    expect(await claimPlanningCenterSyncJob(db, { connectionId: 7413, stream: 'people', now: new Date(Date.now() - 3_600_000) })).not.toBeNull();
    // The hourly run queues the stream again while it looks as if it were still running.
    await enqueuePlanningCenterSyncJob(db, { connectionId: 7413, stream: 'people' });
    expect(await job(7413)).toMatchObject({ state: 'running', cursor: exactCursor('7020') });

    const requests = stubProvider();
    await pass();
    expect((await mapping(7413, '7020'))?.match_state).toBe('deleted');
    expect(await deletions(7413)).toHaveLength(1);
    await pass();
    expect(await job(7413)).toEqual({ state: 'succeeded', cursor: null, last_error_code: null, lease_token_hash: null });
    expect(requests.filter((path) => path.endsWith('/7020'))).toHaveLength(1);
  });

  it('synchronizes the other connections when one fails outside the provider request', async () => {
    await connect(7414);
    await connect(7415, 7415);
    stubProvider({ 7030: 'first@example.test' });
    await enqueuePlanningCenterSyncJob(db, { connectionId: 7414, stream: 'people' });
    await pass();
    const queue = async () => {
      await enqueuePlanningCenterSyncJob(db, { connectionId: 7414, stream: 'people', cursor: exactCursor('7030') });
      await enqueuePlanningCenterSyncJob(db, { connectionId: 7415, stream: 'people' });
      // The failing connection comes first.
      await db.prepare('UPDATE planning_center_sync_jobs SET attempts=0 WHERE connection_id=7414').run();
      await db.prepare('UPDATE planning_center_sync_jobs SET attempts=5 WHERE connection_id=7415').run();
    };
    stubProvider({ 7031: 'second@example.test' });

    // Marking the deletion fails: the job is recorded as failed and keeps its place.
    await queue();
    await pass(undefined, failingDb(db, (sql) => sql.startsWith('SELECT m.source_record_id')));
    expect(await job(7414)).toEqual({ state: 'failed', cursor: exactCursor('7030'), last_error_code: 'sync_failed', lease_token_hash: null });
    expect(await connectionError(7414)).toBe('sync_failed');
    expect(await job(7414, 'person_mergers')).toMatchObject({ state: 'succeeded' });
    expect(await job(7415)).toMatchObject({ state: 'succeeded' });
    expect((await mapping(7415, '7031'))?.match_state).toBe('review');

    // Even the job cannot be claimed: the others still run, and the pass reports the error.
    await queue();
    await expect(pass(undefined, failingDb(db, (sql, values) => /^UPDATE planning_center_sync_jobs SET state='running'/u.test(sql) && values.includes(7414))))
      .rejects.toThrow('made-up database failure');
    expect(await job(7415)).toMatchObject({ state: 'succeeded' });

    await queue();
    await pass();
    expect((await mapping(7414, '7030'))?.match_state).toBe('deleted');
  });
}
