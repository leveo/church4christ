// The two staff form routes for programs and participant links, against the real database.
import { env } from 'cloudflare:test';
import type { APIRoute } from 'astro';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppDb } from '../src/lib/appDb';
import { scopeDatabase } from '../src/lib/campusScope';
import { encryptLearningCredential, importLearningCredentialKeyRing } from '../src/lib/learningCredentials';
import {
  encodeGoogleCredential, GOOGLE_CLASSROOM_EMAIL_SCOPE, GOOGLE_CLASSROOM_SCOPES,
} from '../src/lib/learningGoogleAuth';
import { openLearningRoster } from '../src/lib/learningParticipants';
import { learningServerReady } from '../src/lib/learningServerReadiness';
import { getLearningStaffCourse } from '../src/lib/learningStaffDb';
import { ALL as linkOther, POST as linkPost } from '../src/pages/admin/learning/link-participant';
import { ALL as programOther, POST as programPost } from '../src/pages/admin/learning/save-program';
import { FakeClassroom, runtimeLikeFetch } from './support/fakeClassroom';

const KEY_SECRET = JSON.stringify({
  currentVersion: 1, keys: { 1: btoa(String.fromCharCode(...new Uint8Array(32).fill(33))) },
});
const bindings = env as unknown as Record<string, unknown>;
const db = env.DB as AppDb;
const STAFF = { id: 62_001, role: 'admin', isAdmin: true, isSuperAdmin: false, adminAreas: ['learning'], lang: 'en' };
const HOME_COURSE = 62_010;
const NORTH = 62_002;
const NORTH_COURSE = 62_020;
let classroom: FakeClassroom;

function send(route: APIRoute, path: string, body: string, options: {
  user?: object | null; modules?: string[]; origin?: string; campusId?: number;
} = {}): Promise<Response> {
  const request = new Request(`https://church.test/admin/learning/${path}`, {
    method: 'POST', body,
    headers: { origin: options.origin ?? 'https://church.test', 'content-type': 'application/x-www-form-urlencoded' },
  });
  return Promise.resolve(route({
    request, url: new URL(request.url),
    locals: {
      modules: new Set(options.modules ?? ['learning']), user: options.user === undefined ? STAFF : options.user,
      db: scopeDatabase(db, options.campusId ?? 1),
    },
  } as never));
}
const linkBody = (course: number, account: string, person: number) => (
  `action=link&course_id=${course}&external_user_id=${account}&person_id=${person}`
);
/** The link version that the Participants page would put into the form. */
const newestUnlink = async (connectionId: number, personId: number) => (await db.prepare(`SELECT COALESCE(MAX(id),0) AS id
  FROM identity_audit_events WHERE event_type='learning_identity_unlinked' AND subject_person_id=?1 AND metadata_json LIKE ?2`)
  .bind(personId, `{"connectionId":${connectionId},%`).first<{ id: number }>())!.id;
const links = async () => (await db.prepare(`SELECT connection_id,external_user_id,person_id
  FROM learning_identity_links WHERE connection_id IN (62010,62020) ORDER BY id`).all()).results;
const programs = async () => (await db.prepare(`SELECT display_name,status,campus_id FROM learning_programs
  WHERE created_by_person_id=62001 AND slug LIKE 'program-%' ORDER BY id`).all()).results;

beforeEach(async () => {
  classroom = new FakeClassroom();
  for (const [courseId, name] of [['home', 'Home class'], ['north', 'North class']] as const) {
    classroom.addCourse(courseId, name).students.push(
      { id: `${courseId}-1`, name: 'One', email: 'one@example.test' }, { id: `${courseId}-2`, name: 'Two', email: 'two@example.test' },
    );
  }
  vi.stubGlobal('fetch', runtimeLikeFetch(classroom.fetch));
  Object.assign(bindings, {
    LEARNING_CREDENTIAL_KEYS: KEY_SECRET, GOOGLE_CLASSROOM_CLIENT_ID: 'client.apps.googleusercontent.com',
    GOOGLE_CLASSROOM_CLIENT_SECRET: 'made-up-client-secret',
  });
  await db.batch([
    db.prepare('DELETE FROM learning_identity_links WHERE connection_id IN (62010,62020)'),
    db.prepare("DELETE FROM learning_programs WHERE created_by_person_id=62001 AND slug LIKE 'program-%'"),
    db.prepare("INSERT INTO campuses (id,slug,name) VALUES (62002,'north-routes','North') ON CONFLICT DO NOTHING"),
    db.prepare(`INSERT INTO people (id,display_name,email,role,home_campus_id) VALUES
      (62001,'Staff','staff-routes@example.test','admin',1),(62003,'Member One','m1-routes@example.test','member',1),
      (62004,'Member Two','m2-routes@example.test','member',1),(62005,'North Member','m3-routes@example.test','member',62002)
      ON CONFLICT DO NOTHING`),
  ]);
  const ring = await importLearningCredentialKeyRing(KEY_SECRET);
  for (const [id, campusId, external] of [[HOME_COURSE, 1, 'home'], [NORTH_COURSE, NORTH, 'north']] as const) {
    const envelope = await encryptLearningCredential(ring, {
      provider: 'google_classroom', connectionId: id, expiresAt: null,
      plaintext: encodeGoogleCredential({
        version: 1, accessToken: 'made-up-access', refreshToken: 'made-up-refresh',
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), refreshTokenExpiresAt: null,
        grantedScopes: GOOGLE_CLASSROOM_SCOPES,
      }),
    });
    await db.batch([
      db.prepare(`INSERT INTO learning_provider_connections (id,campus_id,provider,display_name,base_url,status,revision)
        VALUES (?1,?2,'google_classroom','Classroom',NULL,'active',1) ON CONFLICT DO NOTHING`).bind(id, campusId),
      db.prepare('DELETE FROM learning_provider_credentials WHERE connection_id=?1').bind(id),
      db.prepare(`INSERT INTO learning_provider_credentials
        (campus_id,connection_id,ciphertext,nonce,algorithm,key_version,envelope_version,expires_at)
        VALUES (?1,?2,?3,?4,?5,?6,?7,NULL)`).bind(campusId, id, envelope.ciphertext, envelope.nonce,
        envelope.algorithm, envelope.keyVersion, envelope.envelopeVersion),
      db.prepare(`INSERT INTO learning_programs (id,campus_id,slug,display_name)
        VALUES (?1,?2,?3,'Existing') ON CONFLICT DO NOTHING`).bind(id, campusId, `routes-${id}`),
      db.prepare(`INSERT INTO learning_courses
        (id,campus_id,program_id,connection_id,provider,external_course_id,display_name,launch_url)
        VALUES (?1,?2,?1,?1,'google_classroom',?3,'Class','https://classroom.google.com/c/x') ON CONFLICT DO NOTHING`)
        .bind(id, campusId, external),
    ]);
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const name of ['LEARNING_CREDENTIAL_KEYS', 'GOOGLE_CLASSROOM_CLIENT_ID', 'GOOGLE_CLASSROOM_CLIENT_SECRET']) delete bindings[name];
});

describe('staff Learning form routes', () => {
  it('refuses everyone without the Learning permission before touching data or the provider', async () => {
    for (const [route, path, body] of [
      [programPost, 'save-program', 'action=create&display_name=Bible'],
      [linkPost, 'link-participant', linkBody(HOME_COURSE, 'home-1', 62_003)],
    ] as const) {
      expect((await send(route, path, body, { modules: [] })).status).toBe(404);
      for (const user of [null, { ...STAFF, adminAreas: ['groups'] }, { ...STAFF, role: 'member', isAdmin: false, adminAreas: [] }]) {
        expect((await send(route, path, body, { user })).status).toBe(403);
      }
      expect((await send(route, path, body, { origin: 'https://evil.test' })).status).toBe(403);
    }
    for (const other of [programOther, linkOther]) {
      const response = await other({} as never) as Response;
      expect([response.status, response.headers.get('allow')]).toEqual([405, 'POST']);
    }
    expect(classroom.calls).toEqual([]);
    expect(await links()).toEqual([]);
    expect(await programs()).toEqual([]);
  });

  it('creates a program under the staff member’s campus and rejects inexact forms', async () => {
    const ok = await send(programPost, 'save-program', 'action=create&display_name=Bible+Class', { campusId: NORTH });
    expect(ok.headers.get('location')).toBe('/admin/learning/programs?saved=program');
    expect(await programs()).toEqual([{ display_name: 'Bible Class', status: 'active', campus_id: NORTH }]);
    for (const [body, code] of [
      ['action=create&display_name=++', 'name'], [`action=create&display_name=${'x'.repeat(300)}`, 'name_long'],
      ['action=create&display_name=A&extra=1', 'failed'], ['action=create&display_name=A&display_name=B', 'failed'],
      ['action=erase&program_id=62010', 'failed'], ['action=archive&program_id=62020', 'failed'],
      ['action=rename&program_id=62020&display_name=Mine', 'failed'], [`action=create&display_name=${'x'.repeat(9_000)}`, 'failed'],
    ]) {
      const response = await send(programPost, 'save-program', body);
      expect([response.status, response.headers.get('location')]).toEqual([303, `/admin/learning/programs?error=${code}`]);
    }
    expect(await programs()).toHaveLength(1);
    expect(await db.prepare('SELECT display_name,status FROM learning_programs WHERE id=62020').first())
      .toEqual({ display_name: 'Existing', status: 'active' });
  });

  it('links an account only after the provider confirms it is in that course', async () => {
    const at = async (body: string, campusId = 1) => (await send(linkPost, 'link-participant', body, { campusId })).headers.get('location');
    const page = `/admin/learning/participants?course_id=${HOME_COURSE}`;
    // An account from the other campus's class, or one that was never in a class, cannot be typed into the form.
    expect(await at(linkBody(HOME_COURSE, 'north-1', 62_003))).toBe(`${page}&error=participant`);
    expect(await at(linkBody(HOME_COURSE, 'home-1', 62_005))).toBe(`${page}&error=person`);
    expect(await links()).toEqual([]);
    expect(await at(linkBody(HOME_COURSE, 'home-1', 62_003))).toBe(`${page}&saved=linked`);
    expect(await at(linkBody(HOME_COURSE, 'home-1', 62_004))).toBe(`${page}&error=conflict`);
    expect(await at(linkBody(HOME_COURSE, 'home-2', 62_003))).toBe(`${page}&error=conflict`);
    expect(await links()).toEqual([{ connection_id: HOME_COURSE, external_user_id: 'home-1', person_id: 62_003 }]);
    classroom.outage = 503;
    expect(await at(linkBody(HOME_COURSE, 'home-2', 62_004))).toBe(`${page}&error=roster`);
    expect(await links()).toHaveLength(1);
  });

  it('hides another campus: its course cannot be linked, and its links cannot be removed', async () => {
    const send1 = (body: string, campusId: number) => send(linkPost, 'link-participant', body, { campusId });
    const missing = '/admin/learning?error=participants_unavailable';
    expect((await send1(linkBody(NORTH_COURSE, 'north-1', 62_003), 1)).headers.get('location')).toBe(missing);
    expect(classroom.calls).toEqual([]);
    await send1(linkBody(NORTH_COURSE, 'north-1', 62_005), NORTH);
    const [{ id }] = (await db.prepare('SELECT id FROM learning_identity_links WHERE connection_id=62020').all<{ id: number }>()).results;
    const version = await newestUnlink(62_020, 62_005);
    // A form without the version, as a page of the earlier release sends it, removes nothing.
    expect((await send1(`action=unlink&course_id=${NORTH_COURSE}&identity_link_id=${id}&external_user_id=north-1&person_id=62005`, NORTH)).headers.get('location'))
      .toBe(`/admin/learning/participants?course_id=${NORTH_COURSE}&error=failed`);
    expect((await send1(`action=unlink&course_id=${NORTH_COURSE}&identity_link_id=${id}&external_user_id=north-1&person_id=62005&link_version=${version}`, 1)).headers.get('location')).toBe(missing);
    // The link id of another connection does nothing through a course the staff member may use.
    expect((await send1(`action=unlink&course_id=${HOME_COURSE}&identity_link_id=${id}&external_user_id=north-1&person_id=62005&link_version=${version}`, 1)).headers.get('location'))
      .toBe(`/admin/learning/participants?course_id=${HOME_COURSE}&error=changed`);
    expect(await links()).toHaveLength(1);
    // Unlinking must keep working while the provider is down.
    classroom.outage = 503;
    expect((await send1(`action=unlink&course_id=${NORTH_COURSE}&identity_link_id=${id}&external_user_id=north-1&person_id=62005&link_version=${version}`, NORTH)).headers.get('location'))
      .toBe(`/admin/learning/participants?course_id=${NORTH_COURSE}&saved=unlinked`);
    expect(await links()).toEqual([]);
  });

  it('still removes a link, but adds none, while the connection waits to be authorized again', async () => {
    const page = `/admin/learning/participants?course_id=${HOME_COURSE}`;
    await send(linkPost, 'link-participant', linkBody(HOME_COURSE, 'home-1', 62_003));
    const [{ id }] = (await db.prepare('SELECT id FROM learning_identity_links WHERE connection_id=62010').all<{ id: number }>()).results;
    const version = await newestUnlink(62_010, 62_003);
    await db.prepare("UPDATE learning_provider_connections SET status='error' WHERE id=62010").run();
    try {
      expect((await send(linkPost, 'link-participant', linkBody(HOME_COURSE, 'home-2', 62_004))).headers.get('location'))
        .toBe(`${page}&error=roster`);
      expect((await send(linkPost, 'link-participant', `action=unlink&course_id=${HOME_COURSE}&identity_link_id=${id}&external_user_id=home-1&person_id=62003&link_version=${version}`))
        .headers.get('location')).toBe(`${page}&saved=unlinked`);
      expect(await links()).toEqual([]);
    } finally { await db.prepare("UPDATE learning_provider_connections SET status='active' WHERE id=62010").run(); }
  });

  it('asks for an email only for the one account being linked, even with the optional permission', async () => {
    const envelope = await encryptLearningCredential(await importLearningCredentialKeyRing(KEY_SECRET), {
      provider: 'google_classroom', connectionId: HOME_COURSE, expiresAt: null,
      plaintext: encodeGoogleCredential({
        version: 1, accessToken: 'made-up-access', refreshToken: 'made-up-refresh',
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), refreshTokenExpiresAt: null,
        grantedScopes: [...GOOGLE_CLASSROOM_SCOPES, GOOGLE_CLASSROOM_EMAIL_SCOPE].sort(),
      }),
    });
    await db.prepare('UPDATE learning_provider_credentials SET ciphertext=?1,nonce=?2 WHERE connection_id=?3')
      .bind(envelope.ciphertext, envelope.nonce, HOME_COURSE).run();
    classroom.grantedScopes = [...GOOGLE_CLASSROOM_SCOPES, GOOGLE_CLASSROOM_EMAIL_SCOPE];
    const asked: string[] = [];
    vi.stubGlobal('fetch', runtimeLikeFetch(async (input, init) => {
      if (String(input).includes('emailAddress')) asked.push(new URL(String(input)).pathname);
      return classroom.fetch(input, init);
    }));
    const course = (await getLearningStaffCourse(db, HOME_COURSE))!;
    const roster = await openLearningRoster(db, env as never, course);
    expect(roster.emailAccess).toBe(true);
    expect((await roster.list()).participants.map((row) => row.email)).toEqual([null, null]);
    expect(asked).toEqual([]);
    expect((await roster.find('home-1'))?.email).toBe('one@example.test');
    expect(asked).toEqual(['/v1/courses/home/teachers/home-1', '/v1/courses/home/students/home-1']);
  });
});

describe('server readiness shown to staff', () => {
  const google = { GOOGLE_CLASSROOM_CLIENT_ID: 'a', GOOGLE_CLASSROOM_CLIENT_SECRET: 'b' };
  const shared = { APP_ORIGIN: 'https://church.test', LEARNING_CREDENTIAL_KEYS: '{}' };
  it('needs the shared settings and every provider in use', () => {
    expect(learningServerReady({}, [])).toBe(false);
    expect(learningServerReady(google, [])).toBe(false);
    expect(learningServerReady({ ...shared, ...google }, [])).toBe(true);
    expect(learningServerReady({ ...shared, ...google }, ['google_classroom'])).toBe(true);
    expect(learningServerReady({ ...shared, ...google }, ['google_classroom', 'canvas'])).toBe(false);
    expect(learningServerReady({ ...shared, ...google, GOOGLE_CLASSROOM_CLIENT_ID: '' }, [])).toBe(false);
  });
});
