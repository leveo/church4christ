import { describe, expect, it } from 'vitest';
import {
  readCanvasParticipant, readCanvasRoster, readGoogleClassroomParticipant, readGoogleClassroomRoster,
} from '../src/lib/learningRoster';
import { GOOGLE_CLASSROOM_EMAIL_SCOPE, GOOGLE_CLASSROOM_SCOPES } from '../src/lib/learningGoogleAuth';
import { FakeClassroom } from './support/fakeClassroom';

const json = (value: unknown, init?: ResponseInit) => new Response(JSON.stringify(value), init);

describe('Google Classroom participants read for staff', () => {
  const request = (classroom: FakeClassroom, emailAccess = false) => ({
    accessToken: 'made-up-access', externalCourseId: 'c1', fetcher: classroom.fetch, emailAccess,
  });

  it('reads every page, keeps a teacher who is also a student once, and copes with a hidden name', async () => {
    const classroom = new FakeClassroom();
    const course = classroom.addCourse('c1', 'Genesis');
    course.teachers.push({ id: 'both', name: 'Both Roles', email: 'both@example.test' });
    course.students.push({ id: 'both', name: 'Both Roles', email: 'both@example.test' });
    course.students.push({ id: 'hidden', name: null, email: 'hidden@example.test' });
    for (let index = 0; index < 120; index += 1) {
      course.students.push({ id: `s${index}`, name: `S ${index}`, email: `s${index}@example.test` });
    }
    const roster = await readGoogleClassroomRoster(request(classroom));
    expect(roster.truncated).toBe(false);
    expect(roster.participants).toHaveLength(122);
    expect(roster.participants[0]).toEqual({ externalUserId: 'both', displayName: 'Both Roles', email: null, role: 'teacher' });
    expect(roster.participants.find((row) => row.externalUserId === 'hidden')?.displayName).toBeNull();
  });

  it('refuses a page that lacks its list but has other fields, and takes an empty answer as an empty list', async () => {
    const classroom = new FakeClassroom();
    const answer = (body: unknown) => readGoogleClassroomRoster({ ...request(classroom), fetcher: async () => json(body) });
    await expect(answer({ members: [{ userId: 's1' }] })).rejects.toMatchObject({ code: 'malformed_response' });
    await expect(answer({})).resolves.toEqual({ participants: [], truncated: false, skippedCount: 0 });
  });

  it('asks for an email address only with the optional permission, and never without it', async () => {
    const classroom = new FakeClassroom();
    classroom.addCourse('c1', 'Genesis').students.push({ id: 's1', name: 'Sam', email: 'Sam@Example.test' });
    const requested: string[] = [];
    const spy = async (input: RequestInfo | URL, init?: RequestInit) => {
      requested.push(new URL(String(input)).searchParams.get('fields') ?? '');
      return classroom.fetch(input, init);
    };
    const without = await readGoogleClassroomRoster({ ...request(classroom), fetcher: spy });
    expect(without.participants[0].email).toBeNull();
    expect(requested.join()).not.toMatch(/email|photo/iu);
    classroom.grantedScopes = [...GOOGLE_CLASSROOM_SCOPES, GOOGLE_CLASSROOM_EMAIL_SCOPE];
    const withEmail = await readGoogleClassroomParticipant({ ...request(classroom, true), externalUserId: 's1' });
    expect(withEmail).toEqual({ externalUserId: 's1', displayName: 'Sam', email: 'sam@example.test', role: 'student' });
  });

  it('stops at the page limit and says so, and reports an account outside the class as missing', async () => {
    const classroom = new FakeClassroom();
    const course = classroom.addCourse('c1', 'Genesis');
    for (let index = 0; index < 1_050; index += 1) {
      course.students.push({ id: `s${index}`, name: 'S', email: 's@example.test' });
    }
    const roster = await readGoogleClassroomRoster(request(classroom));
    expect(roster.truncated).toBe(true);
    expect(roster.participants).toHaveLength(1_000);
    await expect(readGoogleClassroomParticipant({ ...request(classroom), externalUserId: 'elsewhere' })).resolves.toBeNull();
  });

  it('refuses an answer about somebody else when one participant is read again', async () => {
    const other = { userId: 'somebody-else', profile: { name: { fullName: 'Somebody Else' } } };
    await expect(readGoogleClassroomParticipant({
      ...request(new FakeClassroom()), externalUserId: 's1', fetcher: async () => json(other),
    })).resolves.toBeNull();
  });

  it('fails with a bounded code for provider errors and malformed answers', async () => {
    const classroom = new FakeClassroom();
    classroom.addCourse('c1', 'Genesis');
    for (const [status, code] of [[401, 'authentication_required'], [403, 'permission_denied'], [503, 'provider_unavailable']] as const) {
      classroom.outage = status;
      await expect(readGoogleClassroomRoster(request(classroom))).rejects.toMatchObject({ code });
      await expect(readGoogleClassroomParticipant({ ...request(classroom), externalUserId: 's1' })).rejects.toMatchObject({ code });
    }
    for (const body of ['not json', '[]', '{"teachers":{}}', '{"teachers":[],"nextPageToken":7}']) {
      await expect(readGoogleClassroomRoster({ ...request(classroom), fetcher: async () => new Response(body) }))
        .rejects.toMatchObject({ code: 'malformed_response' });
    }
  });

  it('skips and counts a row it cannot read, and still lists everybody else', async () => {
    const classroom = new FakeClassroom();
    const course = classroom.addCourse('c1', 'Genesis');
    course.teachers.push({ id: 't1', name: 'Tess', email: 't@example.test' });
    for (const id of ['s1', 's2', 's3', 's4']) course.students.push({ id, name: id, email: `${id}@example.test` });
    course.alter = (_list, row) => (row.userId === 's2' ? { ...row, userId: '' } : row.userId === 's3' ? null : row);
    const roster = await readGoogleClassroomRoster(request(classroom));
    expect(roster.participants.map((row) => row.externalUserId)).toEqual(['t1', 's1', 's4']);
    expect(roster).toMatchObject({ skippedCount: 2, truncated: false });
    // Before a link is stored, the one account has to be readable.
    await expect(readGoogleClassroomParticipant({
      ...request(classroom), externalUserId: 's1', fetcher: async () => json({ userId: '' }),
    })).rejects.toMatchObject({ code: 'malformed_response' });
  });
});

describe('Canvas participants read for staff', () => {
  const base = { accessToken: 'made-up-access', externalCourseId: '901', baseUrl: 'https://canvas.learning.test' };

  it('follows pages on the same course only and keeps nothing but id, display name, and role', async () => {
    const seen: string[] = [];
    const fetcher = async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      seen.push(url.searchParams.get('page') ?? '1');
      if (url.searchParams.get('page') === '2') {
        return json([{ user_id: 8, type: 'TeacherEnrollment', user: { id: 8, name: 'Teacher' } }]);
      }
      return json([
        { user_id: 7, type: 'StudentEnrollment', user: { id: 7, name: 'Sam', login_id: 'sam@example.test', sis_user_id: 'private' }, grades: { current_score: 90 } },
        { user_id: 7, type: 'StudentEnrollment', user: { id: 7, name: 'Sam' } },
      ], { headers: { Link: '<https://canvas.learning.test/api/v1/courses/901/enrollments?page=2&per_page=100>; rel="next"' } });
    };
    const roster = await readCanvasRoster({ ...base, fetcher });
    expect(seen).toEqual(['1', '2']);
    expect(roster).toEqual({ truncated: false, skippedCount: 0, participants: [
      { externalUserId: '7', displayName: 'Sam', email: null, role: 'student' },
      { externalUserId: '8', displayName: 'Teacher', email: null, role: 'teacher' },
    ] });
  });

  it('never sends the token to another site or another course', async () => {
    for (const next of ['https://evil.test/api/v1/courses/901/enrollments?page=2', 'https://canvas.learning.test/api/v1/courses/902/enrollments?page=2']) {
      let calls = 0;
      const fetcher = async () => { calls += 1; return json([], { headers: { Link: `<${next}>; rel="next"` } }); };
      await expect(readCanvasRoster({ ...base, fetcher })).rejects.toMatchObject({ code: 'malformed_response' });
      expect(calls).toBe(1);
    }
  });

  it('leaves out the Test Student that Student View adds, and names the reason of a refusal', async () => {
    const roster = await readCanvasRoster({ ...base, fetcher: async () => json([
      { user_id: 7, type: 'StudentEnrollment', user: { name: 'Sam' } },
      { user_id: 99, type: 'StudentViewEnrollment', user: { name: 'Test Student' } },
    ]) });
    expect(roster.participants.map((row) => row.externalUserId)).toEqual(['7']);
    await expect(readCanvasRoster({ ...base, fetcher: async () => json({}, { status: 401 }) }))
      .rejects.toMatchObject({ code: 'permission_denied' });
    await expect(readCanvasRoster({ ...base, fetcher: async () => json({}, {
      status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="canvas-lms"' },
    }) })).rejects.toMatchObject({ code: 'authentication_required' });
  });

  it('re-reads one participant by id and refuses an answer about somebody else', async () => {
    const fetcher = async (input: RequestInfo | URL) => {
      expect(new URL(String(input)).searchParams.get('user_id')).toBe('7');
      return json([{ user_id: 8, type: 'StudentEnrollment', user: { name: 'Other' } }]);
    };
    await expect(readCanvasParticipant({ ...base, fetcher, externalUserId: '7' })).resolves.toBeNull();
  });

  it('skips and counts a row it cannot read in the list, but not when one participant is read again', async () => {
    const sam = { user_id: 7, type: 'StudentEnrollment', user: { name: 'Sam' } };
    const fetcher = async () => json([null, sam, { type: 'StudentEnrollment', user: { name: 'No id' } }, { ...sam, user_id: 1.5 }]);
    const roster = await readCanvasRoster({ ...base, fetcher });
    expect(roster.participants.map((row) => row.externalUserId)).toEqual(['7']);
    expect(roster.skippedCount).toBe(3);
    await expect(readCanvasParticipant({ ...base, fetcher, externalUserId: '7' }))
      .rejects.toMatchObject({ code: 'malformed_response' });
    await expect(readCanvasRoster({ ...base, fetcher: async () => json({ enrollments: [] }) }))
      .rejects.toMatchObject({ code: 'malformed_response' });
  });
});
