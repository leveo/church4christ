// A church with no demo data sets Learning up from the screens alone, against the BUILT worker:
// checklist → connection → authorization → program → course → participant → sync → the member's
// own page → unlink. Google Classroom is the made-up one in test/support.
import { env } from 'cloudflare:test';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { encryptLearningCredential, importLearningCredentialKeyRing } from '../../src/lib/learningCredentials';
import { encodeCanvasCredential } from '../../src/lib/learningCanvasAuth';
import { CANVAS_REQUIRED_SCOPES } from '../../src/lib/learningCanvasProvider';
import { GOOGLE_CLASSROOM_EMAIL_SCOPE, GOOGLE_CLASSROOM_SCOPES } from '../../src/lib/learningGoogleAuth';
import { FakeClassroom, runtimeLikeFetch } from '../support/fakeClassroom';
import { attendanceModulesBody, attendanceSessionCookie } from './attendanceHelpers';
import { get, post } from './helpers';

const KEY_SECRET = JSON.stringify({
  currentVersion: 1, keys: { 1: btoa(String.fromCharCode(...new Uint8Array(32).fill(41))) },
});
const CANVAS = 'https://canvas.learning-setup.example';
const people = {
  owner: { id: 1, name: 'First Admin', role: 'admin', superAdmin: 1, areas: '' },
  teacher: { id: 2, name: 'Learning Staff', role: 'admin', superAdmin: 0, areas: 'learning' },
  other: { id: 3, name: 'Groups Staff', role: 'admin', superAdmin: 0, areas: 'groups' },
  grace: { id: 4, name: 'Grace Learner', role: 'member', superAdmin: 0, areas: '' },
  peter: { id: 5, name: 'Peter Classmate', role: 'member', superAdmin: 0, areas: '' },
} as const;
type Name = keyof typeof people;
const email = (name: Name) => `${name}@setup.test`;
const classroom = new FakeClassroom();
const cookies = {} as Record<Name, string>;

const read = async (name: Name, path: string) => {
  const response = await get(path, { cookie: cookies[name] });
  return { status: response.status, headers: response.headers, html: await response.text() };
};
const submit = async (name: Name, path: string, fields: Record<string, string>) => {
  const response = await post(path, new URLSearchParams(fields).toString(), { cookie: cookies[name] });
  await response.arrayBuffer();
  return { status: response.status, location: response.headers.get('location') };
};
const step = async () => /data-learning-setup="(\w+)"/u.exec((await read('teacher', '/admin/learning')).html)?.[1];
const one = async (sql: string, ...values: unknown[]) => (
  (await env.DB.prepare(sql).bind(...values).first<Record<string, unknown>>())!
);

beforeAll(async () => {
  vi.stubGlobal('fetch', runtimeLikeFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === CANVAS && url.pathname === '/api/v1/courses') {
      return new Response(JSON.stringify([{
        id: 901, name: 'Canvas Bible Class', workflow_state: 'available',
        created_at: '2026-08-01T00:00:00.000Z', updated_at: '2026-08-17T11:00:00.000Z',
      }]));
    }
    if (url.origin === CANVAS && url.pathname === '/api/v1/courses/901/enrollments') {
      return new Response(JSON.stringify([{
        user_id: 55, type: 'StudentEnrollment', user: { id: 55, name: 'Canvas Student', login_id: 'private-login@school.test' },
      }]));
    }
    return classroom.fetch(input, init);
  }));
  Object.assign(env, {
    LEARNING_CREDENTIAL_KEYS: KEY_SECRET, GOOGLE_CLASSROOM_CLIENT_ID: 'client.apps.googleusercontent.com',
    GOOGLE_CLASSROOM_CLIENT_SECRET: 'made-up-client-secret', CANVAS_OAUTH_CLIENT_ID: 'canvas-client',
    CANVAS_OAUTH_CLIENT_SECRET: 'made-up-canvas-secret', CANVAS_ALLOWED_ORIGINS: JSON.stringify([CANVAS]),
  });
  expect(await one('SELECT (SELECT COUNT(*) FROM people)+(SELECT COUNT(*) FROM learning_provider_connections)+(SELECT COUNT(*) FROM learning_programs) AS n'))
    .toEqual({ n: 0 });
  for (const [name, person] of Object.entries(people) as [Name, typeof people[Name]][]) {
    await env.DB.prepare(`INSERT INTO people (id,display_name,email,role,super_admin,admin_areas) VALUES (?1,?2,?3,?4,?5,?6)`)
      .bind(person.id, person.name, email(name), person.role, person.superAdmin, person.areas).run();
    cookies[name] = await attendanceSessionCookie(person.id, email(name));
  }
  // Grace proved this address herself; it is what the staff suggestion may rely on.
  await env.DB.prepare("INSERT INTO contact_points (id,kind,normalized_value,display_value) VALUES (1,'email',?1,?1) ON CONFLICT DO NOTHING")
    .bind(email('grace')).run();
  const point = (await one("SELECT id FROM contact_points WHERE kind='email' AND normalized_value=?1", email('grace'))).id;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO person_contact_links (person_id,contact_point_id,kind,source) VALUES (4,?1,'email','test')
      ON CONFLICT DO NOTHING`).bind(point),
    env.DB.prepare('DELETE FROM verified_contact_owners WHERE contact_point_id=?1').bind(point),
    env.DB.prepare("INSERT INTO verified_contact_owners (contact_point_id,person_id,verification_method) VALUES (?1,4,'email_link')").bind(point),
  ]);
  const course = classroom.addCourse('bible-101', 'Bible 101');
  course.teachers.push({ id: 'g-teacher', name: 'Class Teacher', email: 'teacher@school.test' });
  course.students.push(
    { id: 'g-grace', name: 'G. Learner', email: email('grace') },
    { id: 'g-peter', name: 'Grace Learner', email: 'someone-else@school.test' },
    { id: 'g-visitor', name: 'Not A Member', email: 'visitor@school.test' },
  );
  course.work.set('w1', 'Read Genesis 1');
  course.submissions.set('w1/g-grace', { state: 'TURNED_IN', at: '2026-08-17T12:00:00.000Z' });
  classroom.grantedScopes = [...GOOGLE_CLASSROOM_SCOPES, GOOGLE_CLASSROOM_EMAIL_SCOPE];
  expect((await submit('owner', '/admin/settings', Object.fromEntries(new URLSearchParams(attendanceModulesBody([]))))).status).toBe(303);
});

afterAll(() => { vi.unstubAllGlobals(); });

describe('Learning from an empty installation to the member’s page', () => {
  let connectionId = 0;
  let courseId = 0;
  const participants = () => `/admin/learning/participants?course_id=${courseId}`;
  const revision = async () => String((await one('SELECT revision FROM learning_provider_connections WHERE id=?1', connectionId)).revision);

  it('connects and authorizes Google Classroom, with the optional email permission ticked', async () => {
    const start = await read('teacher', '/admin/learning');
    expect(start.html).toContain('data-learning-setup="connect"');
    expect(start.html).toContain('data-step="server" data-done="true"');
    expect((await submit('teacher', '/admin/learning/connections', {
      action: 'create', provider: 'google_classroom', display_name: 'Our Classroom',
    })).location).toBe('/admin/learning?saved=connection_created');
    expect(await step()).toBe('authorize');
    connectionId = Number((await one('SELECT id FROM learning_provider_connections')).id);
    const begun = await submit('teacher', '/admin/learning/google/start', {
      connection_id: String(connectionId), revision: await revision(), email_suggestions: '1',
    });
    const consent = new URL(begun.location!);
    expect(consent.origin).toBe('https://accounts.google.com');
    expect(consent.searchParams.get('scope')).toContain('classroom.profile.emails');
    const back = await read('teacher', `/admin/learning/google/callback?code=made-up-code&state=${consent.searchParams.get('state')}`);
    expect(back.headers.get('location')).toBe('/admin/learning?saved=google_connected');
    expect(await step()).toBe('program');
  });

  it('is led from the course page to the program page, then maps the course', async () => {
    const page = `/admin/learning/google/courses?connection_id=${connectionId}`;
    expect((await read('teacher', page)).html).toContain('href="/admin/learning/programs"');
    expect((await submit('teacher', '/admin/learning/save-program', { action: 'create', display_name: 'Sunday School' })).location)
      .toBe('/admin/learning/programs?saved=program');
    const programs = await read('teacher', '/admin/learning/programs?saved=program');
    expect(programs.html).toContain('Sunday School');
    expect(programs.html).toContain(`href="${page}"`);
    expect(await step()).toBe('course');
    const programId = String((await one('SELECT id FROM learning_programs')).id);
    expect((await read('teacher', page)).html).toContain('Bible 101');
    expect((await submit('teacher', '/admin/learning/google/map-course', {
      action: 'map', connection_id: String(connectionId), revision: await revision(),
      external_course_id: 'bible-101', program_id: programId,
    })).location).toBe(`${page}&saved=course_mapped`);
    courseId = Number((await one('SELECT id FROM learning_courses')).id);
    expect(await step()).toBe('people');
  });

  it('shows unlinked participants to Learning staff only, and stores none of them', async () => {
    const list = await read('teacher', participants());
    expect(list.status).toBe(200);
    expect(list.headers.get('cache-control')).toBe('no-store');
    for (const name of ['Class Teacher', 'G. Learner', 'Not A Member']) expect(list.html).toContain(name);
    expect(list.html).not.toContain('@school.test');
    for (const name of ['other', 'grace'] as const) {
      expect((await read(name, participants())).status).not.toBe(200);
      expect((await read(name, participants())).html).not.toContain('Not A Member');
      expect((await submit(name, '/admin/learning/link-participant', {
        action: 'link', course_id: String(courseId), external_user_id: 'g-grace', person_id: '5',
      })).location ?? '').not.toContain('saved');
      expect((await submit(name, '/admin/learning/save-program', { action: 'create', display_name: 'No' })).location ?? '')
        .not.toContain('saved');
    }
    expect(await one('SELECT (SELECT COUNT(*) FROM learning_identity_links) AS links,(SELECT COUNT(*) FROM learning_programs) AS programs'))
      .toEqual({ links: 0, programs: 1 });
  });

  it('suggests the verified owner of the email, never the person with the same name', async () => {
    const pick = await read('teacher', `${participants()}&participant=g-grace`);
    expect(pick.html).toMatch(/value="4"[\s\S]*data-suggested/u);
    expect(pick.html).not.toContain('checked');
    // This account is called "Grace Learner" but uses another address: no suggestion.
    const sameName = await read('teacher', `${participants()}&participant=g-peter`);
    expect(sameName.html).not.toContain('data-suggested');
    const searched = await read('teacher', `${participants()}&participant=g-peter&q=classmate`);
    expect(searched.html).toContain('Peter Classmate');
  });

  it('links two people, synchronizes, and shows each member only their own course work', async () => {
    for (const [account, person] of [['g-grace', '4'], ['g-peter', '5']] as const) {
      expect((await submit('teacher', '/admin/learning/link-participant', {
        action: 'link', course_id: String(courseId), external_user_id: account, person_id: person,
      })).location).toBe(`${participants()}&saved=linked`);
    }
    expect((await submit('teacher', '/admin/learning/link-participant', {
      action: 'link', course_id: String(courseId), external_user_id: 'g-visitor', person_id: '4',
    })).location).toBe(`${participants()}&error=conflict`);
    expect(await step()).toBe('sync');
    expect((await read('grace', '/en/learn')).html).not.toContain('Bible 101');

    expect((await submit('teacher', '/admin/learning/sync', { course_id: String(courseId) })).location)
      .toBe('/admin/learning?saved=sync_started');
    await vi.waitFor(async () => {
      expect(await one('SELECT status FROM learning_sync_runs ORDER BY id DESC LIMIT 1')).toEqual({ status: 'succeeded' });
    }, { timeout: 10_000, interval: 100 });
    expect(await step()).toBe('done');

    const detail = `/en/learn/${courseId}`;
    for (const name of ['grace', 'peter'] as const) {
      expect((await read(name, '/en/learn')).html).toContain('Bible 101');
      expect((await read(name, detail)).html).toContain('Read Genesis 1');
    }
    expect((await read('grace', detail)).html).toContain('Submitted');
    expect((await read('peter', detail)).html).not.toContain('Submitted');
    // Someone without a link gets nothing, even with the address of the course.
    expect((await read('other', detail)).status).toBe(404);
    expect((await read('other', '/en/learn')).html).not.toContain('Bible 101');
  });

  it('searches people only for staff who can already open the People list with names and emails', async () => {
    // The Learning permission alone: no other area, not a super administrator.
    const directory = await read('teacher', '/admin/people?q=peter');
    expect(directory.status).toBe(200);
    expect(directory.html).toContain('Peter Classmate');
    expect(directory.html).toContain(email('peter'));
    // What the Learning search shows is within that, and needs the Learning permission as well.
    const search = `${participants()}&participant=g-visitor&q=owner`;
    expect((await read('teacher', search)).html).toContain(email('owner'));
    expect((await read('teacher', '/admin/people?q=owner')).html).toContain(email('owner'));
    for (const name of ['other', 'grace'] as const) {
      const refused = await read(name, search);
      expect(refused.status).not.toBe(200);
      expect(refused.html).not.toContain(email('owner'));
    }
  });

  it('asks once before unlinking, naming the person and what is removed', async () => {
    await env.DB.prepare("UPDATE people SET display_name='Grace O''Learner' WHERE id=4").run();
    const { html } = await read('teacher', participants());
    const messages = [...html.matchAll(/data-confirm="([^"]+)"/gu)].map((match) => match[1].replace(/&#39;/gu, "'"));
    expect(messages).toHaveLength(2);
    expect(messages).toContainEqual("Unlink Grace O'Learner? Their access ends at once, and the course progress stored here for this account is deleted. Linking the account again and syncing brings back whatever the provider still has.");
    await env.DB.prepare("UPDATE people SET display_name='Grace Learner' WHERE id=4").run();
  });

  it('stops access as soon as staff unlink, and a later sync does not bring it back', async () => {
    const { id } = await one('SELECT id FROM learning_identity_links WHERE person_id=4');
    expect((await submit('teacher', '/admin/learning/link-participant', {
      action: 'unlink', course_id: String(courseId), identity_link_id: String(id),
    })).location).toBe(`${participants()}&saved=unlinked`);
    for (const round of [1, 2]) {
      expect((await read('grace', `/en/learn/${courseId}`)).status).toBe(404);
      expect((await read('grace', '/en/learn')).html).not.toContain('Bible 101');
      expect((await read('peter', `/en/learn/${courseId}`)).status).toBe(200);
      if (round === 1) {
        await submit('teacher', '/admin/learning/sync', { course_id: String(courseId) });
        await vi.waitFor(async () => {
          expect(await one("SELECT COUNT(*) AS n FROM learning_sync_runs WHERE status='succeeded'")).toEqual({ n: 2 });
        }, { timeout: 10_000, interval: 100 });
      }
    }
  });

  it('opens the Canvas course page with settings that exist only on the running worker', async () => {
    const id = 700;
    await env.DB.prepare(`INSERT INTO learning_provider_connections (id,provider,display_name,base_url,status,revision)
      VALUES (?1,'canvas','Our Canvas',?2,'active',1)`).bind(id, CANVAS).run();
    const envelope = await encryptLearningCredential(await importLearningCredentialKeyRing(KEY_SECRET), {
      provider: 'canvas', connectionId: id, expiresAt: null,
      plaintext: encodeCanvasCredential({
        version: 1, accessToken: 'made-up-canvas-access', refreshToken: 'made-up-canvas-refresh',
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), grantedScopes: CANVAS_REQUIRED_SCOPES,
      }),
    });
    await env.DB.prepare(`INSERT INTO learning_provider_credentials
      (connection_id,ciphertext,nonce,algorithm,key_version,envelope_version,expires_at) VALUES (?1,?2,?3,?4,?5,?6,NULL)`)
      .bind(id, envelope.ciphertext, envelope.nonce, envelope.algorithm, envelope.keyVersion, envelope.envelopeVersion).run();
    const page = await read('teacher', `/admin/learning/canvas/courses?connection_id=${id}`);
    expect(page.status).toBe(200);
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(page.html).toContain('Canvas Bible Class');
    expect(page.html).toContain('Sunday School');
    expect(page.html).not.toContain('made-up-canvas');

    // The same participants screen serves Canvas.
    await env.DB.prepare(`INSERT INTO learning_courses (id,program_id,connection_id,provider,external_course_id,display_name,launch_url)
      VALUES (701,(SELECT MIN(id) FROM learning_programs),?1,'canvas','901','Canvas Bible Class',?2)`).bind(id, `${CANVAS}/courses/901`).run();
    const roster = await read('teacher', '/admin/learning/participants?course_id=701');
    expect(roster.html).toContain('Canvas Student');
    expect(roster.html).not.toContain('private-login');
    expect((await submit('teacher', '/admin/learning/link-participant', {
      action: 'link', course_id: '701', external_user_id: '55', person_id: '4',
    })).location).toBe('/admin/learning/participants?course_id=701&saved=linked');
  });
});
