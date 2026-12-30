// A made-up Google Classroom for tests: it answers the same endpoints the application calls,
// from in-memory data, and fails loudly on anything else.
import { GOOGLE_CLASSROOM_SCOPES } from '../../src/lib/learningGoogleAuth';

/** Behaves like the runtime's own fetch, which refuses to be called as a method of another object. */
export function runtimeLikeFetch(answer: typeof fetch): typeof fetch {
  return function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
    return answer(input, init);
  } as typeof fetch;
}

export interface FakeAccount {
  readonly id: string;
  name: string | null;
  email: string;
}

/** `onPaper`: returned by the teacher although nothing was ever handed in online. */
export interface FakeSubmission { state: 'NEW' | 'TURNED_IN' | 'RETURNED'; at: string; onPaper?: boolean }

type FakeList = 'teachers' | 'students' | 'courseWork' | 'courseWorkMaterials' | 'studentSubmissions';

export interface FakeCourse {
  readonly id: string;
  name: string;
  teachers: FakeAccount[];
  students: FakeAccount[];
  /** Course work id to title. */
  work: Map<string, string>;
  /** Material id to title; each has one link and one Drive file attached. */
  materials: Map<string, string>;
  /** `${workId}/${accountId}` to its submission. */
  submissions: Map<string, FakeSubmission>;
  /** Work or material ids the teacher gave to these accounts only. */
  individually: Map<string, readonly string[]>;
  /** Changes one row just before it is sent, for answers that are unusual or broken. */
  alter: (list: FakeList, row: Record<string, unknown>) => unknown;
}

/** Only the fields that were asked for, as Google's `fields` parameter works. */
function masked(value: unknown, fields: string | null): unknown {
  if (fields === null) return value;
  let index = 0;
  type Mask = Map<string, Mask | null>;
  const parse = (): Mask => {
    const mask: Mask = new Map();
    while (index < fields.length) {
      const name = /^[A-Za-z]+/u.exec(fields.slice(index))?.[0];
      if (name === undefined) throw new Error(`unreadable fields ${fields}`);
      index += name.length;
      let inner: Mask | null = null;
      if (fields[index] === '(') { index += 1; inner = parse(); }
      mask.set(name, inner);
      if (fields[index] === ',') { index += 1; continue; }
      if (fields[index] === ')') index += 1;
      return mask;
    }
    return mask;
  };
  const apply = (item: unknown, mask: Mask | null): unknown => {
    if (mask === null || item === null || typeof item !== 'object') return item;
    if (Array.isArray(item)) return item.map((entry) => apply(entry, mask));
    return Object.fromEntries(Object.entries(item).filter(([key]) => mask.has(key))
      .map(([key, entry]) => [key, apply(entry, mask.get(key)!)]));
  };
  return apply(value, parse());
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'content-type': 'application/json' },
});

export class FakeClassroom {
  readonly courses = new Map<string, FakeCourse>();
  readonly calls: string[] = [];
  /** The learner named by each submissions request, or null when the whole class was read. */
  readonly submissionReads: (string | null)[] = [];
  grantedScopes: readonly string[] = GOOGLE_CLASSROOM_SCOPES;
  /** Set to make every Classroom read fail with this HTTP status. */
  outage: number | null = null;
  /** Classes the signed-in teacher was removed from: Google refuses only these. */
  readonly refusedCourses = new Set<string>();
  /** Google may send fewer rows than were asked for. */
  pageLimit = 100;

  addCourse(id: string, name: string): FakeCourse {
    const course: FakeCourse = {
      id, name, teachers: [], students: [], work: new Map(), materials: new Map(), submissions: new Map(),
      individually: new Map(), alter: (_list, row) => row,
    };
    this.courses.set(id, course);
    return course;
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const response = await this.answer(input, init);
    const url = new URL(input instanceof Request ? input.url : String(input));
    return response.ok && url.origin === 'https://classroom.googleapis.com'
      ? json(masked(await response.json(), url.searchParams.get('fields'))) : response;
  };

  private readonly answer = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    this.calls.push(url.pathname);
    if (url.href === 'https://oauth2.googleapis.com/token') {
      return json({
        access_token: 'made-up-access', expires_in: 3_600, refresh_token: 'made-up-refresh',
        scope: this.grantedScopes.join(' '), token_type: 'Bearer',
      });
    }
    if (url.origin !== 'https://classroom.googleapis.com') throw new Error(`unexpected request ${url.origin}`);
    if (new Headers(init?.headers).get('authorization') !== 'Bearer made-up-access') return json({}, 401);
    if (this.outage !== null) return json({}, this.outage);
    const [, version, root, courseId, collection, itemId, sub] = url.pathname.split('/').map(decodeURIComponent);
    if (version !== 'v1' || root !== 'courses') throw new Error(`unexpected path ${url.pathname}`);
    const courseRow = (course: FakeCourse) => ({
      id: course.id, name: course.name, courseState: 'ACTIVE', section: 'Period 2', ownerId: 'owner',
      alternateLink: `https://classroom.google.com/c/${course.id}`,
    });
    if (courseId === undefined) return json({ courses: [...this.courses.values()].map(courseRow) });
    const course = this.courses.get(courseId);
    if (course === undefined) return json({}, 404);
    if (this.refusedCourses.has(course.id)) return json({ error: { code: 403, status: 'PERMISSION_DENIED' } }, 403);
    if (collection === undefined) return json(courseRow(course));
    if (collection === 'teachers' || collection === 'students') {
      const fields = url.searchParams.get('fields') ?? '';
      const emailGranted = this.grantedScopes.some((scope) => scope.endsWith('/classroom.profile.emails'));
      const row = (account: FakeAccount) => course.alter(collection, fields.includes('profile')
        ? {
          courseId, userId: account.id,
          profile: {
            ...(account.name === null ? {} : { name: { fullName: account.name } }),
            ...(fields.includes('emailAddress') && emailGranted ? { emailAddress: account.email } : {}),
          },
        }
        : { courseId, userId: account.id, profile: { id: account.id } });
      if (itemId !== undefined) {
        const account = course[collection].find((candidate) => candidate.id === itemId);
        return account === undefined ? json({}, 404) : json(row(account));
      }
      const size = Math.min(this.pageLimit, Number(url.searchParams.get('pageSize')));
      const offset = Number(url.searchParams.get('pageToken') ?? 0);
      const page = course[collection].slice(offset, offset + size);
      return json({
        ...(page.length === 0 ? {} : { [collection]: page.map(row) }),
        ...(offset + size < course[collection].length ? { nextPageToken: String(offset + size) } : {}),
      });
    }
    const size = Math.min(this.pageLimit, Number(url.searchParams.get('pageSize')));
    const offset = Number(url.searchParams.get('pageToken') ?? 0);
    const page = <T>(key: string, rows: readonly T[], shape: (row: T) => unknown) => json({
      ...(rows.length === 0 ? {} : { [key]: rows.slice(offset, offset + size).map(shape) }),
      ...(offset + size < rows.length ? { nextPageToken: String(offset + size) } : {}),
    });
    const audience = (id: string) => course.individually.has(id)
      ? { assigneeMode: 'INDIVIDUAL_STUDENTS', individualStudentsOptions: { studentIds: course.individually.get(id) } }
      : { assigneeMode: 'ALL_STUDENTS' };
    const at = { creationTime: '2026-08-10T08:00:00Z', updateTime: '2026-08-10T08:00:00.123Z' };
    if (collection === 'courseWorkMaterials' && itemId === undefined) {
      return page('courseWorkMaterial', [...course.materials], ([id, title]) => course.alter(collection, {
        courseId, id, title, state: 'PUBLISHED', description: 'Made-up text', creatorUserId: 'teacher', ...at, ...audience(id),
        materials: [
          { link: { url: `https://reading.example/${id}`, title: `Reading ${id}` } },
          { driveFile: { driveFile: { id: `drive-${id}`, title: `Sheet ${id}`, alternateLink: `https://drive.google.com/file/d/${id}/view`, thumbnailUrl: 'https://drive.google.com/t' }, shareMode: 'VIEW' } },
        ],
      }));
    }
    if (collection === 'courseWork' && itemId === undefined) {
      return page('courseWork', [...course.work], ([id, title]) => course.alter(collection, {
        courseId, id, title, state: 'PUBLISHED', workType: 'ASSIGNMENT', maxPoints: 100, submissionModificationMode: 'MODIFIABLE_UNTIL_TURNED_IN',
        ...at, ...audience(id),
      }));
    }
    if (collection !== 'courseWork' || itemId !== '-' || sub !== 'studentSubmissions') {
      throw new Error(`unexpected path ${url.pathname}`);
    }
    const only = url.searchParams.get('userId');
    this.submissionReads.push(only);
    if (only !== null && !course.students.some((account) => account.id === only)) return json({}, 404);
    const rows = course.students.filter((account) => only === null || account.id === only)
      .flatMap((account) => [...course.work.keys()]
        .filter((work) => course.individually.get(work)?.includes(account.id) ?? true).map((work) => ({ account, work })));
    return page('studentSubmissions', rows, ({ account, work }) => {
      const submission = course.submissions.get(`${work}/${account.id}`) ?? { state: 'NEW', at: '' };
      return course.alter('studentSubmissions', {
        id: `${work}-${account.id}`, courseId, courseWorkId: work, userId: account.id, state: submission.state,
        courseWorkType: 'ASSIGNMENT', assignmentSubmission: {}, ...at,
        ...(submission.state === 'NEW' ? {} : {
          updateTime: submission.at, assignedGrade: 90,
          submissionHistory: [
            { stateHistory: { state: 'CREATED', stateTimestamp: at.creationTime, actorUserId: account.id } },
            ...(submission.onPaper ? [] : [{ stateHistory: { state: 'TURNED_IN', stateTimestamp: submission.at, actorUserId: account.id } }]),
            { gradeHistory: { pointsEarned: 90, maxPoints: 100, gradeTimestamp: submission.at } },
            ...(submission.state === 'RETURNED'
              ? [{ stateHistory: { state: 'RETURNED', stateTimestamp: submission.at } }] : []),
          ],
        }),
      });
    });
  };
}
