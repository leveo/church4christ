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
/** The return address as Google documents it: with the granted scopes and names of its own. */
const googleAnswer = (consent: URL) => new URLSearchParams({
  state: consent.searchParams.get('state')!, code: 'made-up-code',
  scope: classroom.grantedScopes.join(' '), authuser: '0', prompt: 'consent',
}).toString();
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
        course_code: 'CBC', enrollments: [{ type: 'teacher', role: 'TeacherEnrollment', enrollment_state: 'active' }],
      }, { id: 902, access_restricted_by_date: true }]));
    }
    if (url.origin === CANVAS && url.pathname === '/api/v1/courses/901/enrollments') {
      return new Response(JSON.stringify([{
        user_id: 56, type: 'StudentViewEnrollment', user: { id: 56, name: 'Test Student' },
      }, {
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
    const back = await read('teacher', `/admin/learning/google/callback?${googleAnswer(consent)}`);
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

  it('lists everybody else when one row cannot be read, and says how many are missing', async () => {
    const course = classroom.courses.get('bible-101')!;
    const clean = (await read('teacher', participants())).html;
    expect(clean).not.toContain('data-skipped');
    try {
      course.alter = (_list, row) => (row.userId === 'g-visitor' ? { ...row, userId: '' } : row);
      const { html } = await read('teacher', participants());
      expect(html).toContain('data-skipped="1"');
      expect(html).toContain('not shown here: 1.');
      for (const name of ['Class Teacher', 'G. Learner']) expect(html).toContain(name);
      expect(html).not.toContain('Not A Member');
      // With nobody readable, the page must not say that everyone is linked.
      course.alter = (list, row) => (list === 'students' || list === 'teachers' ? { ...row, userId: '' } : row);
      const none = (await read('teacher', participants())).html;
      expect(none).toContain('data-skipped="4"');
      expect(none).not.toContain('Everyone in this class is linked.');
    } finally { course.alter = (_list, row) => row; }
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

  it('tells staff how much of a class was left out, without its content', async () => {
    const course = classroom.courses.get('bible-101')!;
    const overview = async () => (await read('teacher', '/admin/learning')).html;
    expect(await overview()).not.toMatch(/data-skipped|data-withheld/u);
    course.work.set('w2', 'Only For Peter');
    course.individually.set('w2', ['g-peter']);
    course.work.set('w3', 'Not Readable');
    course.alter = (list, row) => (list === 'courseWork' && row.id === 'w3' ? { ...row, workType: 'PUZZLE' } : row);
    const { id } = await one('SELECT MAX(id) AS id FROM learning_sync_runs');
    await submit('teacher', '/admin/learning/sync', { course_id: String(courseId) });
    await vi.waitFor(async () => {
      expect(await one('SELECT status,id>?1 AS newer FROM learning_sync_runs ORDER BY id DESC LIMIT 1', id)).toEqual({ status: 'succeeded', newer: 1 });
    }, { timeout: 10_000, interval: 100 });
    const html = await overview();
    expect(html).toContain('Items that could not be read at the last sync: 1.');
    expect(html).toContain('Items left out on purpose: 1.');
    expect(html).not.toMatch(/Only For Peter|Not Readable/u);
    for (const name of ['grace', 'peter'] as const) {
      const detail = (await read(name, `/en/learn/${courseId}`)).html;
      expect(detail).toContain('Read Genesis 1');
      expect(detail).not.toMatch(/Only For Peter|Not Readable/u);
    }
    course.work.delete('w2');
    course.work.delete('w3');
    await env.DB.prepare('DELETE FROM learning_sync_runs WHERE id>?1').bind(id).run();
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
    expect(messages).toContainEqual("Unlink Grace O'Learner? Their access ends at once in every class of this connection, not only in this one, and the course progress stored here for this account is deleted. Linking the account again and syncing brings back whatever the provider still has.");
    await env.DB.prepare("UPDATE people SET display_name='Grace Learner' WHERE id=4").run();
  });

  it('stops access as soon as staff unlink, and a later sync does not bring it back', async () => {
    // The form as the page sends it, and an old copy of it that names somebody else.
    const { html } = await read('teacher', participants());
    const form = /<form[^>]*>(?:(?!<\/form>)[\s\S])*name="external_user_id" value="g-grace"(?:(?!<\/form>)[\s\S])*<\/form>/u.exec(html)![0];
    const fields = Object.fromEntries([...form.matchAll(/name="(\w+)" value="([^"]*)"/gu)].map((match) => [match[1], match[2]]));
    expect(fields).toMatchObject({ action: 'unlink', external_user_id: 'g-grace', person_id: '4' });
    expect((await submit('teacher', '/admin/learning/link-participant', { ...fields, external_user_id: 'g-visitor' })).location)
      .toBe(`${participants()}&error=changed`);
    expect((await read('teacher', `${participants()}&error=changed`)).html).toContain('Nothing was unlinked');
    expect((await read('grace', `/en/learn/${courseId}`)).status).toBe(200);
    expect((await submit('teacher', '/admin/learning/link-participant', { ...fields, link_version: String(Number(fields.link_version) + 1) })).location)
      .toBe(`${participants()}&error=changed`);
    expect((await submit('teacher', '/admin/learning/link-participant', fields)).location).toBe(`${participants()}&saved=unlinked`);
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

  it('shows local times and what the last synchronization left out or postponed', async () => {
    const run = Number((await one("SELECT MAX(id) AS id FROM learning_sync_runs WHERE status='succeeded'")).id);
    await env.DB.prepare('UPDATE learning_sync_runs SET unknown_audience_count=2,postponed_count=3 WHERE id=?1').bind(run).run();
    const { last_synced_at: raw } = await one('SELECT last_synced_at FROM learning_courses WHERE id=?1', courseId);
    const { html } = await read('teacher', '/admin/learning');
    expect(html).toContain('Items left out because Google Classroom did not say who may see them: 2.');
    expect(html).not.toContain('the Canvas server is probably too old');
    expect(html).toContain('did not fit in the last sync: 3.');
    const shown = new RegExp(`<time datetime="${String(raw)}"[^>]*>([^<]+)</time>`, 'u').exec(html)?.[1];
    expect(shown).toMatch(/\d{4}/u);
    expect(shown).not.toContain(String(raw));
    await env.DB.prepare('UPDATE learning_sync_runs SET unknown_audience_count=0,postponed_count=0 WHERE id=?1').bind(run).run();
  });

  it('reaches the classes after the first page, also with a message on the page', async () => {
    await env.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<52)
      INSERT INTO learning_courses (id,program_id,connection_id,provider,external_course_id,display_name,launch_url)
      SELECT 5000+i,(SELECT MIN(id) FROM learning_programs),?1,'google_classroom','many-'||i,'Many '||(100+i),'https://classroom.google.com/c/many' FROM n`)
      .bind(connectionId).run();
    try {
      const first = (await read('teacher', '/admin/learning')).html;
      expect(first).toContain('href="/admin/learning?courses_page=2#learning-sync"');
      expect(first).not.toContain('Many 152');
      const second = (await read('teacher', '/admin/learning?saved=sync_started&courses_page=2')).html;
      expect(second).toContain('Many 152');
      expect(second).not.toContain('Many 101');
      expect(second).toContain('href="/admin/learning#learning-sync"');
      expect(second).not.toContain('courses_page=3');
      expect(second).toContain('name="courses_page" value="2"');
      expect(second).toMatch(/bg-success\/10/u);
      // A page that does not exist (any more) shows the first one.
      expect((await read('teacher', '/admin/learning?courses_page=9')).html).toContain('Many 101');
    } finally { await env.DB.prepare('DELETE FROM learning_courses WHERE id>5000').run(); }
  });

  it('offers to unmap a Google class while no program is active', async () => {
    const page = `/admin/learning/google/courses?connection_id=${connectionId}`;
    await env.DB.prepare("UPDATE learning_programs SET status='archived'").run();
    try {
      const { html } = await read('teacher', page);
      expect(html).toContain('Create a Learning program before mapping');
      expect(html).toMatch(/Bible 101[\s\S]*name="action" value="unmap"/u);
      expect(html).not.toContain('name="action" value="map"');
    } finally { await env.DB.prepare("UPDATE learning_programs SET status='active'").run(); }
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
    expect(page.html).toContain('data-unreadable="1"');
    expect(page.html).not.toContain('data-lost-course');
    // A mapped class that Canvas no longer lists can still be taken out.
    await env.DB.prepare(`INSERT INTO learning_courses (id,program_id,connection_id,provider,external_course_id,display_name,launch_url)
      VALUES (702,(SELECT MIN(id) FROM learning_programs),?1,'canvas','999','Closed Class',?2)`).bind(id, `${CANVAS}/courses/999`).run();
    expect((await read('teacher', `/admin/learning/canvas/courses?connection_id=${id}`)).html)
      .toMatch(/data-lost-course="999"[\s\S]*Closed Class[\s\S]*value="unmap"/u);
    await env.DB.prepare('DELETE FROM learning_courses WHERE id=702').run();

    // The same participants screen serves Canvas.
    await env.DB.prepare(`INSERT INTO learning_courses (id,program_id,connection_id,provider,external_course_id,display_name,launch_url)
      VALUES (701,(SELECT MIN(id) FROM learning_programs),?1,'canvas','901','Canvas Bible Class',?2)`).bind(id, `${CANVAS}/courses/901`).run();
    const roster = await read('teacher', '/admin/learning/participants?course_id=701');
    expect(roster.html).toContain('Canvas Student');
    expect(roster.html).not.toContain('private-login');
    expect(roster.html).not.toContain('Test Student');
    expect((await submit('teacher', '/admin/learning/link-participant', {
      action: 'link', course_id: '701', external_user_id: '55', person_id: '4',
    })).location).toBe('/admin/learning/participants?course_id=701&saved=linked');
  });
});

// Continues with the campus set up above, first alone and then beside a second one. The super
// administrator is in all-campuses mode, which is what the console opens in when none is chosen.
describe('Learning with one campus, several campuses, and all campuses at once', () => {
  const north = { connection: 0, course: 0 };
  const main = { course: 0 };
  const participants = (course: number) => `/admin/learning/participants?course_id=${course}`;
  const revision = async (id: number) => String((await one('SELECT revision FROM learning_provider_connections WHERE id=?1', id)).revision);
  const campusOf = async (table: string, where: string, value: unknown) => (
    (await one(`SELECT campus_id FROM ${table} WHERE ${where}=?1`, value)).campus_id
  );
  const all = {} as { cookie: string };
  const asOwner = async (path: string, cookie = all.cookie) => {
    const response = await get(path, { cookie });
    return { status: response.status, location: response.headers.get('location'), html: await response.text() };
  };
  const ownerSubmits = async (path: string, fields: Record<string, string>, cookie = all.cookie) => {
    const response = await post(path, new URLSearchParams(fields).toString(), { cookie });
    await response.arrayBuffer();
    return response.headers.get('location');
  };
  /** The super administrator after choosing the second campus. */
  const chosen = {} as { cookie: string };
  const staff = {} as { cookie: string };
  const learner = {} as { cookie: string };
  const page = async (cookie: string, path: string) => {
    const response = await get(path, { cookie });
    return { status: response.status, html: await response.text() };
  };

  beforeAll(async () => {
    all.cookie = `${cookies.owner}; c4c_campus=all`;
    main.course = Number((await one("SELECT id FROM learning_courses WHERE external_course_id='bible-101'")).id);
  });

  it('works from all-campuses mode while there is only one campus', async () => {
    expect(await one('SELECT COUNT(*) AS n FROM campuses WHERE active=1')).toEqual({ n: 1 });
    const overview = await asOwner('/admin/learning');
    expect(overview.status).toBe(200);
    expect(overview.html).toContain('Bible 101');
    expect(overview.html).not.toContain('data-choose-campus');
    expect((await asOwner(participants(main.course))).html).toContain('Class Teacher');
    expect(await ownerSubmits('/admin/learning/save-program', { action: 'create', display_name: 'Made By Owner' }))
      .toBe('/admin/learning/programs?saved=program');
    // The campus staff can use what was made there.
    expect((await read('teacher', '/admin/learning/programs')).html).toContain('Made By Owner');
  });

  it('lets a super administrator authorize another campus’s connection for that campus', async () => {
    await env.DB.prepare("INSERT INTO campuses (id,slug,name) VALUES (2,'north','North')").run();
    for (const [id, name, role, areas] of [
      [21, 'North Staff', 'admin', 'learning'], [22, 'Nora North', 'member', ''],
    ] as const) {
      await env.DB.prepare(`INSERT INTO people (id,display_name,email,role,super_admin,admin_areas,home_campus_id)
        VALUES (?1,?2,?3,?4,0,?5,2)`).bind(id, name, `person-${id}@setup.test`, role, areas).run();
    }
    staff.cookie = await attendanceSessionCookie(21, 'person-21@setup.test');
    learner.cookie = await attendanceSessionCookie(22, 'person-22@setup.test');
    const course = classroom.addCourse('north-201', 'North Bible 201');
    course.teachers.push({ id: 'g-north-teacher', name: 'North Class Teacher', email: 'north-teacher@school.test' });
    course.students.push({ id: 'g-nora', name: 'Nora N.', email: 'nora@school.test' });
    course.work.set('n1', 'Read Exodus 1');

    for (const [path, fields] of [
      ['/admin/learning/connections', { action: 'create', provider: 'google_classroom', display_name: 'North Classroom' }],
      ['/admin/learning/save-program', { action: 'create', display_name: 'North School' }],
    ] as const) {
      const response = await post(path, new URLSearchParams(fields).toString(), { cookie: staff.cookie });
      expect(response.headers.get('location')).toContain('saved=');
      await response.arrayBuffer();
    }
    north.connection = Number((await one("SELECT id FROM learning_provider_connections WHERE display_name='North Classroom'")).id);
    expect(await campusOf('learning_provider_connections', 'id', north.connection)).toBe(2);

    // From all campuses, nothing can be set up before a campus is chosen.
    const counts = `SELECT (SELECT COUNT(*) FROM learning_programs) AS programs,(SELECT COUNT(*) FROM learning_provider_connections) AS connections,
      (SELECT COUNT(*) FROM learning_google_oauth_states) AS states,(SELECT COUNT(*) FROM learning_sync_runs) AS runs`;
    const untouched = await one(counts);
    const begin = { connection_id: String(north.connection), revision: await revision(north.connection) };
    for (const [path, fields] of [
      ['/admin/learning/connections', { action: 'create', provider: 'google_classroom', display_name: 'Which Campus' }],
      ['/admin/learning/save-program', { action: 'create', display_name: 'Which Campus' }],
      ['/admin/learning/google/start', begin], ['/admin/learning/sync', { course_id: String(main.course) }],
      ['/admin/learning', {}],
    ] as const) expect(await ownerSubmits(path, fields), path).toBe('/admin/learning');
    expect(await one(counts)).toEqual(untouched);
    for (const path of ['/admin/learning/programs', participants(main.course), `/admin/learning/google/courses?connection_id=${north.connection}`]) {
      expect(await asOwner(path), path).toMatchObject({ status: 303, location: '/admin/learning' });
    }
    const choice = await asOwner('/admin/learning');
    expect(choice.status).toBe(200);
    expect(choice.html).toContain('Choose a campus first');
    expect(choice.html).toMatch(/action="\/campus\/switch"[\s\S]*name="campus" value="north"/u);
    for (const hidden of ['Bible 101', 'data-learning-setup', 'action="/admin/learning/connections"']) expect(choice.html).not.toContain(hidden);
    const picked = await post('/campus/switch', new URLSearchParams({ campus: 'north', next: '/admin/learning' }).toString(), { cookie: all.cookie });
    await picked.arrayBuffer();
    expect(picked.headers.get('location')).toBe('/admin/learning');
    expect(picked.headers.get('set-cookie')).toContain('c4c_campus=north');
    chosen.cookie = `${cookies.owner}; c4c_campus=north`;

    const consent = new URL((await ownerSubmits('/admin/learning/google/start', begin, chosen.cookie))!);
    // The way back from the provider finds the connection's campus by itself.
    expect((await asOwner(`/admin/learning/google/callback?${googleAnswer(consent)}`)).location)
      .toBe('/admin/learning?saved=google_connected');
    // Stored under the campus that owns the connection, so that campus's staff can use it.
    expect(await campusOf('learning_provider_credentials', 'connection_id', north.connection)).toBe(2);
    expect((await page(staff.cookie, `/admin/learning/google/courses?connection_id=${north.connection}`)).html)
      .toContain('North Bible 201');
  });

  it('maps a course only to a program of the same campus', async () => {
    const map = async (program: string) => ownerSubmits('/admin/learning/google/map-course', {
      action: 'map', connection_id: String(north.connection), revision: await revision(north.connection),
      external_course_id: 'north-201', program_id: String((await one('SELECT id FROM learning_programs WHERE display_name=?1', program)).id),
    }, chosen.cookie);
    const offered = (await asOwner(`/admin/learning/google/courses?connection_id=${north.connection}`, chosen.cookie)).html;
    expect(offered).toContain('North School');
    expect(offered).not.toContain('Sunday School');
    expect(await map('Sunday School')).toContain('error=');
    expect(await one("SELECT COUNT(*) AS n FROM learning_courses WHERE external_course_id='north-201'")).toEqual({ n: 0 });
    expect(await map('North School')).toContain('saved=course_mapped');
    north.course = Number((await one("SELECT id FROM learning_courses WHERE external_course_id='north-201'")).id);
    expect(await campusOf('learning_courses', 'id', north.course)).toBe(2);
  });

  it('keeps each campus to its own classes and people, also for a super administrator', async () => {
    expect((await page(staff.cookie, participants(north.course))).html).toContain('Nora N.');
    const northOverview = (await page(staff.cookie, '/admin/learning')).html;
    expect(northOverview).toContain('North Bible 201');
    expect(northOverview).not.toContain('Bible 101');
    const mainOverview = (await read('teacher', '/admin/learning')).html;
    expect(mainOverview).toContain('Bible 101');
    expect(mainOverview).not.toContain('North Bible 201');
    for (const [cookie, course, secret] of [
      [staff.cookie, main.course, 'Class Teacher'], [cookies.teacher, north.course, 'North Class Teacher'],
    ] as const) {
      const refused = await page(cookie, participants(course));
      expect(refused.status).not.toBe(200);
      expect(refused.html).not.toContain(secret);
    }
    // Choosing a campus without a membership is refused before any Learning code runs.
    expect((await page(`${cookies.teacher}; c4c_campus=north`, participants(north.course))).status).toBe(403);
    for (const [slug, course, shown, name, hidden] of [
      ['main', main.course, 'Bible 101', 'Class Teacher', 'North Bible 201'], ['north', north.course, 'North Bible 201', 'North Class Teacher', 'Made By Owner'],
    ] as const) {
      const cookie = `${cookies.owner}; c4c_campus=${slug}`;
      const overview = (await asOwner('/admin/learning', cookie)).html;
      expect(overview).toContain(shown);
      expect(overview).not.toContain(hidden);
      expect((await asOwner(participants(course), cookie)).html).toContain(name);
    }
    // A super administrator who picks one campus is held to it.
    expect((await page(`${cookies.owner}; c4c_campus=main`, participants(north.course))).status).not.toBe(200);
  });

  it('links and synchronizes after a campus was chosen, for people of that campus only', async () => {
    const link = (person: number) => ownerSubmits('/admin/learning/link-participant', {
      action: 'link', course_id: String(north.course), external_user_id: 'g-nora', person_id: String(person),
    }, chosen.cookie);
    expect((await asOwner(`${participants(north.course)}&participant=g-nora&q=classmate`, chosen.cookie)).html).not.toContain('Peter Classmate');
    expect(await link(people.peter.id)).toBe(`${participants(north.course)}&error=person`);
    expect(await link(22)).toBe(`${participants(north.course)}&saved=linked`);
    expect(await campusOf('learning_identity_links', 'external_user_id', 'g-nora')).toBe(2);
    expect(await ownerSubmits('/admin/learning/sync', { course_id: String(north.course) }, chosen.cookie)).toBe('/admin/learning?saved=sync_started');
    await vi.waitFor(async () => {
      expect(await one('SELECT status,campus_id FROM learning_sync_runs WHERE course_id=?1', north.course))
        .toEqual({ status: 'succeeded', campus_id: 2 });
    }, { timeout: 10_000, interval: 100 });

    const detail = `/en/learn/${north.course}`;
    expect((await page(learner.cookie, '/en/learn')).html).toContain('North Bible 201');
    expect((await page(learner.cookie, detail)).html).toContain('Read Exodus 1');
    expect((await read('peter', detail)).status).toBe(404);
    expect((await page(learner.cookie, `/en/learn/${main.course}`)).status).toBe(404);
    expect((await page(staff.cookie, participants(north.course))).html).toContain('Nora North');

    // A linked account whose row cannot be read is not reported as having left the class.
    const course = classroom.courses.get('north-201')!;
    try {
      course.alter = (_list, row) => ({ ...row, userId: '' });
      const { html } = await page(staff.cookie, participants(north.course));
      expect(html).toContain('Nora North');
      expect(html).toContain('data-skipped=');
      expect(html).not.toContain('Not in this class');
    } finally { course.alter = (_list, row) => row; }
  });

  it('saves no form of a page that was opened for another campus', async () => {
    const google = Number((await one("SELECT id FROM learning_provider_connections WHERE display_name='Our Classroom'")).id);
    const tables = ['learning_programs', 'learning_provider_connections', 'learning_courses', 'learning_identity_links',
      'learning_sync_runs', 'learning_google_oauth_states', 'learning_canvas_oauth_states'];
    const stored = async () => Promise.all(tables.map(async (table) => (await env.DB.prepare(`SELECT * FROM ${table}`).all()).results));
    const sent = new Set<string>();
    const pick = `${participants(north.course)}&participant=g-north-teacher&q=staff`;
    for (const [campus, id, others, pages] of [
      ['main', 1, ['north', 'all'], ['/admin/learning', '/admin/learning/programs', `/admin/learning/google/courses?connection_id=${google}`,
        '/admin/learning/canvas/courses?connection_id=700', participants(main.course)]],
      ['north', 2, ['main', 'all'], ['/admin/learning', '/admin/learning/programs', participants(north.course), pick]],
    ] as const) {
      for (const path of pages) {
        const opened = await page(`${cookies.owner}; c4c_campus=${campus}`, path);
        expect(opened.status, path).toBe(200);
        const forms = [...opened.html.matchAll(/<form\b[^>]*method="post"[\s\S]*?<\/form>/gu)].map(([form]) => form)
          .filter((form) => !/action="\/(?:signout|campus\/switch)"/u.test(form));
        expect(forms.length, path).toBeGreaterThan(0);
        const before = await stored();
        for (const form of forms) {
          const action = /action="([^"]*)"/u.exec(form)![1].replaceAll('&amp;', '&');
          expect(action, path).toMatch(new RegExp(`^/admin/learning/[a-z/-]+\\?page_campus=${id}$`, 'u'));
          // As filled in: the values of the page, and a text where one is typed.
          const fields = new URLSearchParams([...form.matchAll(/<input\b[^>]*>/gu)].flatMap(([tag]) => {
            const name = /\bname="([^"]*)"/u.exec(tag)?.[1];
            return name ? [[name, /\bvalue="([^"]*)"/u.exec(tag)?.[1] ?? 'Typed']] : [];
          })).toString();
          for (const other of others) {
            const refused = await post(action, fields, { cookie: `${cookies.owner}; c4c_campus=${other}` });
            expect(refused.status, `${action} ${other}`).toBe(409);
            const html = await refused.text();
            expect(html).toContain('Nothing was saved.');
            if (fields.includes('=Typed')) expect(html).toContain('Typed</textarea>');
          }
          sent.add(action.split('?')[0]);
        }
        expect(await stored(), path).toEqual(before);
      }
    }
    expect([...sent].sort()).toEqual(['/admin/learning/canvas/map-course', '/admin/learning/canvas/start', '/admin/learning/connections',
      '/admin/learning/google/map-course', '/admin/learning/google/start', '/admin/learning/link-participant',
      '/admin/learning/save-program', '/admin/learning/sync']);
    // The same form saves under its own campus.
    const own = await page(chosen.cookie, '/admin/learning/programs');
    const create = /action="(\/admin\/learning\/save-program\?page_campus=2)"/u.exec(own.html)![1];
    expect(await ownerSubmits(create, { action: 'create', display_name: 'North Again' }, chosen.cookie)).toBe('/admin/learning/programs?saved=program');
    expect(await campusOf('learning_programs', 'display_name', 'North Again')).toBe(2);
  });

  it('forgets a switched-off campus when a page opens, then asks for a campus or uses the only one', async () => {
    await env.DB.prepare("INSERT INTO campuses (id,slug,name,active) VALUES (3,'closed','Closed',0)").run();
    const open = (path: string, slug: string) => get(path, { cookie: `${cookies.owner}; c4c_campus=${slug}` });
    try {
      const asked = await open('/admin/learning', 'closed');
      expect(asked.status).toBe(200);
      expect(asked.headers.get('set-cookie')).toMatch(/c4c_campus=(?:deleted)?;/u);
      const html = await asked.text();
      expect(html).toContain('data-choose-campus');
      expect(html).not.toContain('value="closed"');
      const inner = await open('/admin/learning/programs', 'closed');
      await inner.arrayBuffer();
      expect({ status: inner.status, location: inner.headers.get('location') }).toEqual({ status: 303, location: '/admin/learning' });
      expect(inner.headers.get('set-cookie')).toMatch(/c4c_campus=(?:deleted)?;/u);
      // A change sent with the old choice is refused, not moved to another campus.
      const programs = await one('SELECT COUNT(*) AS n FROM learning_programs');
      const change = await post('/admin/learning/save-program', 'action=create&display_name=Old', { cookie: `${cookies.owner}; c4c_campus=closed` });
      await change.arrayBuffer();
      expect(change.status).toBe(403);
      expect(await one('SELECT COUNT(*) AS n FROM learning_programs')).toEqual(programs);

      await env.DB.prepare('UPDATE campuses SET active=0 WHERE id=2').run();
      const only = await (await open('/admin/learning', 'north')).text();
      expect(only).not.toContain('data-choose-campus');
      expect(only).toContain('Bible 101');
      expect(only).not.toContain('North Bible 201');
    } finally { await env.DB.prepare('UPDATE campuses SET active=1 WHERE id=2').run(); }
  });
});
