import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppDb } from '../src/lib/appDb';
import { parsePlanningCenterWebhookEnvelope } from '../src/lib/planningCenterClient';
import {
  claimPlanningCenterSyncJob, completePlanningCenterSyncJob, enqueueDuePlanningCenterSyncJobs, enqueuePlanningCenterSyncJob,
  failPlanningCenterSyncJob, planningCenterDatabaseId, planningCenterPeopleCursor, runPlanningCenterSyncPass,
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

type Person = { name: string; email: string; status?: string; campus?: string; updated_at: string };

/** A made-up Planning Center in the documented shape: lists of 25, merger ids as numbers, 404 for ids that are gone. */
class Provider {
  people = new Map<string, Person>();
  mergers: { id: string; keep: number; remove: number }[] = [];
  requests: string[] = [];
  /** Answers instead of the normal one while it returns something. */
  fault: (url: URL) => Response | Error | undefined = () => undefined;
  hidden = new Set<string>();
  private clock = Date.parse('2031-01-01T00:00:00Z');

  constructor(public organization: string) { vi.stubGlobal('fetch', async (input: RequestInfo | URL) => this.answer(new URL(input instanceof Request ? input.url : String(input)))); }

  set(id: string, change: Partial<Person>) {
    this.clock += 60_000;
    this.people.set(id, { name: `Person ${id}`, email: `person${id}@example.test`, status: 'active', campus: '1', ...this.people.get(id), ...change, updated_at: new Date(this.clock).toISOString() });
  }
  merge(remove: string, keep: string) { this.people.delete(remove); this.mergers.push({ id: String(900 + this.mergers.length), keep: Number(keep), remove: Number(remove) }); }

  private row(id: string) {
    const { email, campus, ...attributes } = this.people.get(id)!;
    return {
      row: { type: 'Person', id, attributes, relationships: { emails: { data: [{ type: 'Email', id: `e${id}` }] }, primary_campus: { data: { type: 'PrimaryCampus', id: campus } } } },
      email: { type: 'Email', id: `e${id}`, attributes: { address: email, primary: true } },
    };
  }
  private answer(url: URL): Response {
    this.requests.push(url.pathname + url.search);
    const fault = this.fault(url);
    if (fault instanceof Error) throw fault;
    if (fault) return fault;
    if (url.pathname === '/people/v2') return Response.json({ data: { type: 'Organization', id: this.organization, attributes: {} } });
    if (url.pathname.endsWith('/person_mergers')) {
      const removed = url.searchParams.get('where[person_to_remove_id]');
      return Response.json({ data: this.mergers.filter((item) => !removed || String(item.remove) === removed)
        .map((item) => ({ type: 'PersonMerger', id: item.id, attributes: { person_to_keep_id: item.keep, person_to_remove_id: item.remove } })), links: {} });
    }
    const one = /\/people\/([0-9]+)$/u.exec(url.pathname)?.[1];
    if (one) {
      if (!this.people.has(one)) return new Response(null, { status: 404 });
      const { row, email } = this.row(one);
      return Response.json({ data: row, included: [email], links: {} });
    }
    const offset = Number(url.searchParams.get('offset') ?? 0);
    const all = [...this.people.keys()].filter((id) => !this.hidden.has(id));
    const rows = all.slice(offset, offset + 25).map((id) => this.row(id));
    return Response.json({ data: rows.map(({ row }) => row), included: rows.map(({ email }) => email),
      links: offset + 25 < all.length ? { next: `${BASE}/people/v2/people?include=emails%2Cphone_numbers&offset=${offset + 25}` } : {} });
  }
}

export function planningCenterWeek(db: AppDb) {
  let next = 7500;
  const connect = async () => {
    const id = next += 1;
    await db.prepare('INSERT INTO campuses(id,slug,name) VALUES(?1,?2,?2)').bind(id, `pco-week-${id}`).run();
    await db.prepare("INSERT INTO planning_center_connections(id,campus_id,base_url,organization_id,state) VALUES(?1,?1,?2,?3,'active')").bind(id, BASE, String(id)).run();
    return id;
  };
  afterEach(async () => {
    vi.unstubAllGlobals(); vi.restoreAllMocks();
    await db.prepare("UPDATE planning_center_connections SET state='disabled'").run();
  });
  const churchPerson = async (campusId: number, email: string) => {
    const id = planningCenterDatabaseId(); const contactId = planningCenterDatabaseId();
    await db.prepare("INSERT INTO people(id,display_name,email,role,home_campus_id) VALUES(?1,'Local name',?2,'member',?3)").bind(id, email, campusId).run();
    await db.prepare('INSERT INTO campus_memberships(person_id,campus_id,active) VALUES(?1,?2,1) ON CONFLICT(campus_id,person_id) DO UPDATE SET active=1').bind(id, campusId).run();
    await db.prepare("INSERT INTO contact_points(id,kind,normalized_value,display_value) VALUES(?1,'email',?2,?2)").bind(contactId, email).run();
    await db.prepare("INSERT INTO person_contact_links(id,person_id,contact_point_id,kind,source) VALUES(?1,?2,?3,'email','test')").bind(planningCenterDatabaseId(), id, contactId).run();
    await db.prepare("INSERT INTO verified_contact_owners(contact_point_id,person_id,verification_method) VALUES(?1,?2,'email_link')").bind(contactId, id).run();
    return id;
  };
  const churchRecords = async () => Promise.all(['people', 'campus_memberships', 'person_contact_links', 'verified_contact_owners', 'contact_points']
    .map(async (table) => (await db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all()).results));
  const link = (connection: number, id: string) => db.prepare('SELECT person_id,match_state FROM planning_center_person_mappings WHERE connection_id=?1 AND provider_person_id=?2').bind(connection, id).first();
  const known = (connection: number, id: string) => db.prepare(`SELECT o.normalized_name AS name,o.normalized_email AS email,s.version FROM planning_center_person_mappings m
    JOIN identity_source_records s ON s.id=m.source_record_id JOIN identity_observations o ON o.id=s.observation_id
    WHERE m.connection_id=?1 AND m.provider_person_id=?2`).bind(connection, id).first();
  const states = async (connection: number) => Object.fromEntries((await db.prepare('SELECT match_state,COUNT(*) AS n FROM planning_center_person_mappings WHERE connection_id=?1 GROUP BY match_state ORDER BY match_state')
    .bind(connection).all<{ match_state: string; n: number }>()).results.map((row) => [row.match_state, Number(row.n)]));
  const receipts = async (connection: number, id: string) => (await db.prepare(`SELECT action FROM planning_center_sync_receipts WHERE connection_id=?1 AND provider_person_id=?2 ORDER BY action`)
    .bind(connection, id).all<{ action: string }>()).results.map((row) => row.action);
  const cases = async (connection: number) => (await db.prepare('SELECT person_a_id,person_b_id,state FROM identity_resolution_cases WHERE campus_id=?1 ORDER BY id').bind(connection).all()).results;
  const job = (connection: number) => db.prepare("SELECT state,cursor,pending_cursor,last_error_code FROM planning_center_sync_jobs WHERE connection_id=?1 AND stream='people'").bind(connection)
    .first<{ state: string; cursor: string | null; pending_cursor: string | null; last_error_code: string | null }>();
  const status = (connection: number) => db.prepare('SELECT last_error_code FROM planning_center_connections WHERE id=?1').bind(connection).first<string>('last_error_code');
  const event = (connection: number, id: string) => enqueuePlanningCenterSyncJob(db, { connectionId: connection, stream: 'people', cursor: planningCenterPeopleCursor([id]) });
  /** What the hourly schedule does; the connection counts as due. */
  const hour = async (connection: number) => {
    await db.prepare('UPDATE planning_center_connections SET last_success_at=NULL WHERE id=?1').bind(connection).run();
    await enqueueDuePlanningCenterSyncJobs(db);
    return runPlanningCenterSyncPass(credentials, db);
  };
  /** Mappings were last seen long ago, so that a list that starts now is later, also within one second. */
  const later = (connection: number) => db.prepare("UPDATE planning_center_person_mappings SET last_seen_at='2020-01-01 00:00:00' WHERE connection_id=?1").bind(connection).run();
  const pair = (left: number, right: number) => ({ person_a_id: Math.min(left, right), person_b_id: Math.max(left, right), state: 'open' });

  it('goes through a realistic week without changing a church record', { timeout: 60_000 }, async () => {
    const church = await connect(); const pco = new Provider(String(church));
    const [ana, ben, cai] = [await churchPerson(church, 'person1@example.test'), await churchPerson(church, 'person2@example.test'), await churchPerson(church, 'person3@example.test')];
    const before = await churchRecords();

    // Monday: the first import, a list page each hour.
    for (let id = 1; id <= 30; id += 1) pco.set(String(id), {});
    await hour(church);
    expect(await states(church)).toEqual({ matched: 3, review: 22 });
    await hour(church);
    expect(await states(church)).toEqual({ matched: 3, review: 27 });
    expect(await job(church)).toMatchObject({ state: 'succeeded', cursor: null });

    // Tuesday: a new person, and another one with a new name and email.
    pco.set('31', {}); await event(church, '31');
    pco.set('1', { name: 'Ana New', email: 'ana.new@example.test' }); await event(church, '1');
    expect(await hour(church)).toMatchObject({ retried: 0 });
    expect(await link(church, '31')).toEqual({ person_id: null, match_state: 'review' });
    expect(await link(church, '1')).toEqual({ person_id: ana, match_state: 'matched' });
    expect(await known(church, '1')).toEqual({ name: 'ana new', email: 'ana.new@example.test', version: 2 });
    expect(await status(church)).toBeNull();

    // Wednesday: another campus and an inactive profile. Both are kept as a new version and change nothing here.
    pco.set('2', { campus: '2' }); pco.set('2', { status: 'inactive' }); await event(church, '2');
    await hour(church);
    expect(await link(church, '2')).toEqual({ person_id: ben, match_state: 'matched' });
    expect(await known(church, '2')).toMatchObject({ version: 2 });

    // Thursday: deleted, restored, deleted again and restored.
    const saved = pco.people.get('2')!;
    for (let round = 1; round <= 2; round += 1) {
      pco.people.delete('2'); await event(church, '2'); await hour(church);
      expect(await link(church, '2')).toEqual({ person_id: null, match_state: 'deleted' });
      expect((await receipts(church, '2')).filter((action) => action === 'deleted')).toHaveLength(round);
      pco.people.set('2', saved); await event(church, '2'); await hour(church);
      expect(await link(church, '2')).toEqual({ person_id: ben, match_state: 'matched' });
    }
    expect(await receipts(church, '2')).toEqual(['created', 'deleted', 'deleted', 'unchanged', 'updated', 'updated']);

    // Friday: 3 was a second profile of 1. The case for people to decide opens before the link is cleared.
    pco.merge('3', '1'); await event(church, '3'); await hour(church);
    expect(await link(church, '3')).toEqual({ person_id: null, match_state: 'deleted' });
    expect(await cases(church)).toEqual([pair(ana, cai)]);
    await hour(church);
    expect(await cases(church)).toHaveLength(1);

    // Saturday: the webhook for a deletion is lost. The next complete list misses the person and asks.
    while ((await job(church))?.state !== 'succeeded') await hour(church);
    pco.people.delete('9'); await later(church);
    await hour(church); await hour(church);
    expect(await link(church, '9')).toMatchObject({ match_state: 'review' });
    await hour(church);
    expect(await link(church, '9')).toEqual({ person_id: null, match_state: 'deleted' });
    expect(await states(church)).toEqual({ deleted: 2, matched: 2, review: 27 });

    // Sunday: a timeout in the middle of several people, then an expired token, then a renewed one.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await hour(church); await hour(church);
    for (const id of ['11', '12', '13']) { pco.set(id, { name: `Sunday ${id}` }); await event(church, id); }
    let request = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => (request = new AbortController()).signal);
    pco.fault = (url) => {
      if (!url.pathname.endsWith('/12')) return undefined;
      request.abort();
      return new Error('made-up connection loss');
    };
    await hour(church);
    vi.mocked(AbortSignal.timeout).mockRestore();
    expect(await known(church, '11')).toMatchObject({ name: 'sunday 11' });
    expect(queued(await job(church))).toEqual(['12']);
    expect(await known(church, '13')).toMatchObject({ name: 'sunday 13' });
    pco.set('13', { name: 'Sunday again 13' }); await event(church, '13');
    pco.fault = () => new Response(null, { status: 401 });
    pco.requests.length = 0;
    await hour(church);
    expect(pco.requests.filter((path) => path.includes('/people/v2/people'))).toEqual([]);
    expect(new Set(queued(await job(church)))).toEqual(new Set(['12', '13']));
    expect(await status(church)).toBe('sync_failed');
    pco.fault = () => undefined;
    await hour(church);
    expect(await known(church, '12')).toMatchObject({ name: 'sunday 12' });
    expect(await known(church, '13')).toMatchObject({ name: 'sunday again 13' });
    expect(await status(church)).toBeNull();

    expect(await churchRecords()).toEqual(before);
  });

  const queued = (row: { cursor: string | null } | null) => /\/people\/([0-9,]+)\?/u.exec(row?.cursor ?? '')?.[1].split(',') ?? [];

  describe('changes', () => {
    it('recovers a connection that already failed on a changed person', async () => {
      const church = await connect(); const pco = new Provider(String(church)); const person = await churchPerson(church, 'person41@example.test');
      pco.set('41', {}); await hour(church);
      pco.set('41', { name: 'Changed' });
      // The state the old version left behind.
      await db.prepare("UPDATE planning_center_sync_jobs SET state='failed',cursor=?1,last_error_code='sync_failed' WHERE connection_id=?2 AND stream='people'")
        .bind('/people/v2/people?include=emails,phone_numbers', church).run();
      await db.prepare("UPDATE planning_center_connections SET last_error_code='sync_failed' WHERE id=?1").bind(church).run();
      await runPlanningCenterSyncPass(credentials, db);
      expect(await job(church)).toMatchObject({ state: 'succeeded', last_error_code: null });
      expect(await known(church, '41')).toMatchObject({ name: 'changed', version: 2 });
      expect(await link(church, '41')).toEqual({ person_id: person, match_state: 'matched' });
      await enqueuePlanningCenterSyncJob(db, { connectionId: church, stream: 'person_mergers' });
      await hour(church);
      expect(await status(church)).toBeNull();
    });

    it('does not take older details back', async () => {
      const church = await connect(); const pco = new Provider(String(church));
      pco.set('42', {}); const old = pco.people.get('42')!; pco.set('42', { name: 'Newest' });
      await hour(church);
      pco.people.set('42', old); await event(church, '42'); await hour(church);
      expect(await known(church, '42')).toMatchObject({ name: 'newest', version: 1 });
      expect(await job(church)).toMatchObject({ state: 'succeeded' });
    });

    it('never moves a link to somebody else while people have not decided', async () => {
      const church = await connect(); const pco = new Provider(String(church));
      const [first, second] = [await churchPerson(church, 'person43@example.test'), await churchPerson(church, 'other43@example.test')];
      const before = await churchRecords();
      pco.set('43', {}); await hour(church);
      pco.set('43', { email: 'other43@example.test' }); await hour(church);
      expect(await link(church, '43')).toEqual({ person_id: null, match_state: 'review' });
      expect(await cases(church)).toEqual([pair(first, second)]);
      pco.set('43', { name: 'Changed again' }); await hour(church); await hour(church);
      expect(await link(church, '43')).toEqual({ person_id: null, match_state: 'review' });
      expect(await cases(church)).toHaveLength(1);
      await db.prepare("UPDATE identity_resolution_cases SET state='different_people',version=version+1 WHERE campus_id=?1").bind(church).run();
      await hour(church);
      expect(await link(church, '43')).toEqual({ person_id: second, match_state: 'matched' });
      expect(await churchRecords()).toEqual(before);
    });
  });

  describe('undecided links', () => {
    const undecided = async () => {
      const church = await connect(); const pco = new Provider(String(church));
      const [first, second] = [await churchPerson(church, `a${church}@example.test`), await churchPerson(church, `b${church}@example.test`)];
      pco.set('81', { email: `a${church}@example.test` }); await hour(church);
      pco.set('81', { email: `b${church}@example.test` }); await hour(church);
      expect(await link(church, '81')).toEqual({ person_id: null, match_state: 'review' });
      return { church, pco, first, second };
    };

    it('links the same person again when Planning Center is corrected', async () => {
      const { church, pco, first } = await undecided();
      pco.set('81', { email: `a${church}@example.test` }); await hour(church);
      expect(await link(church, '81')).toEqual({ person_id: first, match_state: 'matched' });
    });

    it('stays undecided through a deletion, a restore and a dismissed case', async () => {
      const { church, pco } = await undecided();
      const saved = pco.people.get('81')!;
      pco.people.delete('81'); await event(church, '81'); await hour(church);
      expect(await link(church, '81')).toMatchObject({ match_state: 'deleted' });
      pco.people.set('81', saved); await hour(church);
      expect(await link(church, '81')).toEqual({ person_id: null, match_state: 'review' });
      await db.prepare("UPDATE identity_resolution_cases SET state='dismissed',version=version+1 WHERE campus_id=?1").bind(church).run();
      await hour(church);
      expect(await link(church, '81')).toEqual({ person_id: null, match_state: 'review' });
    });

    it('follows the newest decision when an older question is still open', async () => {
      const { church, pco } = await undecided(); const third = await churchPerson(church, `c${church}@example.test`);
      pco.set('81', { email: `a${church}@example.test` }); await hour(church);
      pco.set('81', { email: `c${church}@example.test` }); await hour(church);
      await db.prepare(`UPDATE identity_resolution_cases SET state='different_people',version=version+1
        WHERE id=(SELECT MAX(id) FROM identity_resolution_cases WHERE campus_id=?1)`).bind(church).run();
      await hour(church);
      expect(await link(church, '81')).toEqual({ person_id: third, match_state: 'matched' });
    });

    it('opens a case for a merge although an older question about the two was decided', async () => {
      const { church, pco, first, second } = await undecided();
      await db.prepare("UPDATE identity_resolution_cases SET state='different_people',version=version+1 WHERE campus_id=?1").bind(church).run();
      pco.set('81', { email: `a${church}@example.test` }); pco.set('82', { email: `b${church}@example.test` }); await hour(church);
      expect(await states(church)).toEqual({ matched: 2 });
      pco.merge('82', '81'); await event(church, '82'); await hour(church);
      expect((await cases(church)).at(-1)).toEqual(pair(first, second));
      await db.prepare("UPDATE identity_resolution_cases SET state='different_people',version=version+1 WHERE campus_id=?1 AND state='open'").bind(church).run();
      await hour(church);
      expect((await cases(church)).filter((row) => (row as { state: string }).state === 'open')).toEqual([]);
    });
  });

  describe('coming back', () => {
    const start = async () => {
      const church = await connect(); const pco = new Provider(String(church));
      const [first, second] = [await churchPerson(church, `a${church}@example.test`), await churchPerson(church, `b${church}@example.test`)];
      const as = (letter: string) => pco.set('83', { email: `${letter}${church}@example.test` });
      const away = async (connection = church) => { pco.people.delete('83'); await event(connection, '83'); await hour(connection); expect(await link(connection, '83')).toEqual({ person_id: null, match_state: 'deleted' }); };
      const decide = () => db.prepare("UPDATE identity_resolution_cases SET state='different_people',version=version+1 WHERE campus_id=?1 AND state='open'").bind(church).run();
      as('a'); await hour(church);
      expect(await link(church, '83')).toEqual({ person_id: first, match_state: 'matched' });
      return { church, pco, first, second, as, away, decide };
    };
    /** The connection is disabled and made again for the same organization. */
    const again = async (church: number) => {
      const id = next += 1;
      await db.prepare("UPDATE planning_center_connections SET state='disabled',created_at='2020-01-01 00:00:00' WHERE id=?1").bind(church).run();
      await db.prepare("INSERT INTO planning_center_connections(id,campus_id,base_url,organization_id,state) VALUES(?1,?2,?3,?4,'active')").bind(id, church, BASE, String(church)).run();
      return id;
    };

    it('links the same person again, and asks before it links somebody else', async () => {
      const { church, first, second, as, away, decide } = await start();
      const before = await churchRecords();
      await away(); as('a'); await hour(church);
      expect(await link(church, '83')).toEqual({ person_id: first, match_state: 'matched' });
      expect(await cases(church)).toEqual([]);
      await away(); as('b'); await hour(church); await hour(church);
      expect(await link(church, '83')).toEqual({ person_id: null, match_state: 'review' });
      expect(await cases(church)).toEqual([pair(first, second)]);
      await decide(); await hour(church);
      expect(await link(church, '83')).toEqual({ person_id: second, match_state: 'matched' });
      // The decision was about that change. After the next deletion the question is a new one.
      await away(); as('a'); await hour(church);
      expect(await link(church, '83')).toEqual({ person_id: null, match_state: 'review' });
      expect(await cases(church)).toEqual([{ ...pair(first, second), state: 'different_people' }, pair(first, second)]);
      expect(await churchRecords()).toEqual(before);
    });

    it('asks also when the details of somebody else come only later', async () => {
      const { church, first, second, as, away } = await start();
      await away(); as('nobody'); await hour(church);
      expect(await link(church, '83')).toEqual({ person_id: null, match_state: 'review' });
      expect(await cases(church)).toEqual([]);
      as('b'); await hour(church);
      expect(await link(church, '83')).toEqual({ person_id: null, match_state: 'review' });
      expect(await cases(church)).toEqual([pair(first, second)]);
    });

    it('does not use an old decision again', async () => {
      const { church, first, second, as, away, decide } = await start();
      as('b'); await hour(church); await decide();
      as('a'); await hour(church);
      expect(await link(church, '83')).toEqual({ person_id: first, match_state: 'matched' });
      await away(); as('b'); await hour(church);
      expect(await link(church, '83')).toEqual({ person_id: null, match_state: 'review' });
      expect((await cases(church)).at(-1)).toEqual(pair(first, second));
    });

    it('follows a person who was merged here meanwhile', async () => {
      const { church, first, second, as, away } = await start();
      await away();
      await db.prepare('INSERT INTO person_merge_redirects(loser_person_id,canonical_person_id) VALUES(?1,?2)').bind(first, second).run();
      as('b'); await hour(church);
      expect(await link(church, '83')).toEqual({ person_id: second, match_state: 'matched' });
      expect(await cases(church)).toEqual([]);
    });

    it.each(['linked', 'deleted', 'undecided'] as const)('remembers a %s record in a connection that was made again', async (state) => {
      const { church, first, second, as, away } = await start();
      if (state === 'deleted') await away();
      as('b'); if (state === 'undecided') await hour(church);
      const connection = await again(church);
      await hour(connection);
      expect(await link(connection, '83')).toEqual({ person_id: null, match_state: 'review' });
      expect(await cases(church)).toEqual([pair(first, second)]);
      as('a'); await hour(connection);
      expect(await link(connection, '83')).toEqual({ person_id: first, match_state: 'matched' });
    });

    it('writes the link and its receipt together', async () => {
      const { church, first, as, away } = await start(); vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await away(); as('a');
      const cut = new Proxy(db, { get(target, key) {
        if (key === 'prepare') return (sql: string) => { if (/INSERT INTO planning_center_sync_receipts[^]*\?8/u.test(sql)) throw new Error('made-up interruption'); return target.prepare(sql); };
        const member = Reflect.get(target, key) as unknown;
        return typeof member === 'function' ? member.bind(target) : member;
      } });
      await enqueuePlanningCenterSyncJob(db, { connectionId: church, stream: 'people' });
      await runPlanningCenterSyncPass(credentials, cut);
      expect(await link(church, '83')).toEqual({ person_id: null, match_state: 'deleted' });
      await hour(church);
      expect(await link(church, '83')).toEqual({ person_id: first, match_state: 'matched' });
      expect(await receipts(church, '83')).toEqual(['created', 'deleted', 'updated']);
    });
  });

  describe('trouble', () => {
    it('deletes nobody and reads nobody in with a token of another organization', async () => {
      const church = await connect(); const pco = new Provider(String(church)); vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const person = await churchPerson(church, 'person91@example.test');
      pco.set('91', {}); pco.set('92', {}); await hour(church); await later(church);
      const saved = new Map(pco.people); pco.people.clear(); pco.organization = '999999';
      pco.set('96', {}); await event(church, '97');
      for (let count = 0; count < 4; count += 1) await hour(church);
      expect(await link(church, '91')).toEqual({ person_id: person, match_state: 'matched' });
      expect(await states(church)).toEqual({ matched: 1, review: 1 });
      expect(await status(church)).toBe('sync_failed');
      pco.organization = String(church); pco.people = saved;
      pco.set('97', {});
      await hour(church); await hour(church);
      expect(await states(church)).toEqual({ matched: 1, review: 2 });
      expect(await known(church, '97')).toMatchObject({ name: 'person 97' });
      expect(await status(church)).toBeNull();
    });

    it('reads no merged profiles with a token of another organization, also when its person ids match', async () => {
      const church = await connect(); const pco = new Provider(String(church)); vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const [first, second] = [await churchPerson(church, 'person81@example.test'), await churchPerson(church, 'person82@example.test')];
      pco.set('81', {}); pco.set('82', {}); await hour(church);
      const evidence = async () => (await db.prepare('SELECT external_event_id FROM planning_center_external_evidence WHERE connection_id=?1').bind(church).all()).results;
      const mergerJob = () => db.prepare("SELECT state,last_error_code FROM planning_center_sync_jobs WHERE connection_id=?1 AND stream='person_mergers'").bind(church).first();
      expect(await states(church)).toEqual({ matched: 2 });
      // The other organization has people with the same ids, and merged them.
      pco.organization = '999999'; pco.mergers.push({ id: `${church}1`, keep: 81, remove: 82 }); pco.requests = [];
      expect(await hour(church)).toMatchObject({ claimed: 2, completed: 0 });
      expect(new Set(pco.requests)).toEqual(new Set(['/people/v2']));
      expect(await evidence()).toEqual([]);
      expect(await cases(church)).toEqual([]);
      expect(await mergerJob()).toEqual({ state: 'failed', last_error_code: 'sync_failed' });
      expect(await status(church)).toBe('sync_failed');
      // With the right token again the stream goes on by itself.
      pco.organization = String(church); pco.mergers = [{ id: `${church}2`, keep: 81, remove: 82 }];
      await hour(church);
      expect(await evidence()).toEqual([{ external_event_id: `${church}2` }]);
      expect(await cases(church)).toEqual([pair(first, second)]);
      expect(await mergerJob()).toEqual({ state: 'succeeded', last_error_code: null });
      expect(await status(church)).toBeNull();
    });

    it('goes on with the others, the list and the missing people while some always fail', async () => {
      const church = await connect(); const pco = new Provider(String(church)); vi.spyOn(console, 'error').mockImplementation(() => undefined);
      for (const id of ['92', '93', '94', '95']) pco.set(id, {});
      await hour(church); await later(church);
      pco.fault = (url) => (/\/9[23]$/u.test(url.pathname) ? new Response(null, { status: 500 }) : undefined);
      pco.set('94', { name: 'Behind' }); pco.people.delete('95');
      for (const id of ['92', '93', '94']) await event(church, id);
      await hour(church); await later(church); await hour(church);
      expect(await known(church, '94')).toMatchObject({ name: 'behind' });
      for (let count = 0; count < 3; count += 1) await hour(church);
      expect(await link(church, '95')).toMatchObject({ match_state: 'deleted' });
      expect(new Set(queued(await job(church)))).toEqual(new Set(['92', '93']));
    });

    it('reads on in the list while many people wait, and takes somebody without a usable name', async () => {
      const church = await connect(); const pco = new Provider(String(church));
      for (let id = 1000; id < 1060; id += 1) pco.set(String(id), {});
      pco.set('1000', { name: '.', email: '' });
      for (let id = 1000; id < 1060; id += 1) await event(church, String(id));
      const listed = () => pco.requests.filter((path) => /\/people\?/u.test(path)).length;
      await hour(church);
      expect(listed()).toBe(1);
      expect(pco.requests.filter((path) => /\/people\/[0-9]+\?/u.test(path))).toHaveLength(10);
      await hour(church); await hour(church);
      expect(listed()).toBe(3);
      expect(await states(church)).toEqual({ review: 59, unmatched: 1 });
      expect(await status(church)).toBeNull();
    });
  });

  describe('waiting people', () => {
    it('keeps every event of an hour, also while a job runs or failed', async () => {
      const church = await connect(); new Provider(String(church));
      const add = async (...ids: string[]) => { for (const id of ids) await event(church, id); };
      await add('51', '52', '51');
      expect(queued(await job(church))).toEqual(['51', '52']);
      await enqueuePlanningCenterSyncJob(db, { connectionId: church, stream: 'people' });
      expect(queued(await job(church))).toEqual(['51', '52']);
      let lease = (await claimPlanningCenterSyncJob(db, { connectionId: church, stream: 'people' }))!;
      await add('52', '53', '1', '53');
      expect(queued({ cursor: (await job(church))!.pending_cursor })).toEqual(['52', '53', '1']);
      expect(await failPlanningCenterSyncJob(db, { lease, code: 'timeout', cursor: planningCenterPeopleCursor(['51', '52']) })).toBe(true);
      await add('54');
      expect(new Set(queued(await job(church)))).toEqual(new Set(['51', '52', '53', '1', '54']));
      lease = (await claimPlanningCenterSyncJob(db, { connectionId: church, stream: 'people' }))!;
      await add('55');
      expect(await completePlanningCenterSyncJob(db, { lease, nextUrl: planningCenterPeopleCursor(['54']) })).toBe(true);
      expect(await job(church)).toMatchObject({ state: 'pending', pending_cursor: null });
      expect(queued(await job(church))).toEqual(['54', '55']);
    });

    it('stays within the column when very many people wait, and works through them', { timeout: 60_000 }, async () => {
      const church = await connect(); const pco = new Provider(String(church));
      const ids = Array.from({ length: 100 }, (_, index) => `1${String(index).padStart(30, '0')}`);
      const [first, whileRunning] = [ids.slice(0, 80), ids.slice(80)];
      for (const id of first) await event(church, id);
      const waiting = queued(await job(church));
      expect((await job(church))!.cursor!.length).toBeLessThanOrEqual(2048);
      // The rest is left to the next complete list.
      expect(waiting.length).toBeGreaterThan(50);
      expect(waiting).toEqual(first.slice(0, waiting.length));
      const lease = (await claimPlanningCenterSyncJob(db, { connectionId: church, stream: 'people' }))!;
      for (const id of whileRunning) await event(church, id);
      expect(await failPlanningCenterSyncJob(db, { lease, code: 'timeout' })).toBe(true);
      expect(queued(await job(church))).toEqual(waiting);
      expect(queued({ cursor: (await job(church))!.pending_cursor })).toEqual(whileRunning);
      for (let count = 0; count < 10; count += 1) await hour(church);
      const asked = pco.requests.flatMap((path) => /\/people\/([0-9]+)\?/u.exec(path)?.[1] ?? []);
      expect(new Set(asked)).toEqual(new Set([...waiting, ...whileRunning]));
      expect(asked).toHaveLength(waiting.length + whileRunning.length);
      expect(await job(church)).toMatchObject({ state: 'succeeded', pending_cursor: null });
    });

    it('reads the person from the events that name one', () => {
      const read = (data: unknown) => parsePlanningCenterWebhookEnvelope(JSON.stringify({ data: [{ type: 'EventDelivery', id: 'd1', attributes: { name: 'people.v2.events.test', attempt: 1, payload: JSON.stringify({ data }) },
        relationships: { organization: { data: { type: 'Organization', id: '1' } } } }] })).providerPersonId;
      expect(read({ type: 'Person', id: '61' })).toBe('61');
      expect(read({ type: 'Email', id: '9', relationships: { person: { data: { type: 'Person', id: '62' } } } })).toBe('62');
      expect(read({ type: 'PersonMerger', id: '9', attributes: { person_to_keep_id: 1, person_to_remove_id: 63 } })).toBe('63');
      expect(read({ type: 'Email', id: '9' })).toBeNull();
    });
  });

  describe('people who are gone', () => {
    it('does not delete somebody a list left out', async () => {
      const church = await connect(); const pco = new Provider(String(church));
      pco.set('71', {}); pco.set('72', {}); await hour(church);
      await later(church); pco.hidden.add('72');
      await hour(church);
      expect(queued(await job(church))).toEqual(['72']);
      await hour(church);
      expect(pco.requests.some((path) => path.includes('/people/72?'))).toBe(true);
      expect(await link(church, '72')).toMatchObject({ match_state: 'review' });
      expect(await states(church)).toEqual({ review: 2 });
    });

    it('waits with the deletion while the merger cannot be read', async () => {
      const church = await connect(); const pco = new Provider(String(church)); vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const [keep, removed] = [await churchPerson(church, 'person73@example.test'), await churchPerson(church, 'person74@example.test')];
      pco.set('73', {}); pco.set('74', {}); await hour(church);
      pco.merge('74', '73'); await event(church, '74');
      pco.fault = (url) => (url.search.includes('person_to_remove_id') ? new Response(null, { status: 503 }) : undefined);
      await hour(church);
      expect(await link(church, '74')).toEqual({ person_id: removed, match_state: 'matched' });
      expect(queued(await job(church))).toEqual(['74']);
      pco.fault = () => undefined; await hour(church);
      expect(await link(church, '74')).toMatchObject({ match_state: 'deleted' });
      expect(await cases(church)).toEqual([pair(keep, removed)]);
    });

    it('also understands an answer with the profile that was kept', async () => {
      const church = await connect(); const pco = new Provider(String(church)); vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const [keep, removed] = [await churchPerson(church, 'person75@example.test'), await churchPerson(church, 'person76@example.test')];
      pco.set('75', {}); pco.set('76', {}); await hour(church);
      const answerWithKept = (url: URL) => (url.pathname.endsWith('/76') ? Response.json({ data: { type: 'Person', id: '75', attributes: {} }, links: {} }) : undefined);
      pco.people.delete('76'); pco.fault = answerWithKept; await event(church, '76');
      await hour(church);
      expect(await link(church, '76')).toEqual({ person_id: removed, match_state: 'matched' });
      pco.merge('76', '75'); await hour(church);
      expect(await link(church, '76')).toMatchObject({ match_state: 'deleted' });
      expect(await cases(church)).toEqual([pair(keep, removed)]);
    });
  });
}
