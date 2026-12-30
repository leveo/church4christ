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

export interface FakeSubmission { state: 'NEW' | 'TURNED_IN' | 'RETURNED'; at: string }

export interface FakeCourse {
  readonly id: string;
  name: string;
  teachers: FakeAccount[];
  students: FakeAccount[];
  /** Course work id to title. */
  work: Map<string, string>;
  /** `${workId}/${accountId}` to its submission. */
  submissions: Map<string, FakeSubmission>;
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'content-type': 'application/json' },
});

export class FakeClassroom {
  readonly courses = new Map<string, FakeCourse>();
  readonly calls: string[] = [];
  grantedScopes: readonly string[] = GOOGLE_CLASSROOM_SCOPES;
  /** Set to make every Classroom read fail with this HTTP status. */
  outage: number | null = null;

  addCourse(id: string, name: string): FakeCourse {
    const course: FakeCourse = {
      id, name, teachers: [], students: [], work: new Map(), submissions: new Map(),
    };
    this.courses.set(id, course);
    return course;
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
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
      id: course.id, name: course.name, courseState: 'ACTIVE',
      alternateLink: `https://classroom.google.com/c/${course.id}`,
    });
    if (courseId === undefined) return json({ courses: [...this.courses.values()].map(courseRow) });
    const course = this.courses.get(courseId);
    if (course === undefined) return json({}, 404);
    if (collection === undefined) return json(courseRow(course));
    if (collection === 'teachers' || collection === 'students') {
      const fields = url.searchParams.get('fields') ?? '';
      const emailGranted = this.grantedScopes.some((scope) => scope.endsWith('/classroom.profile.emails'));
      const row = (account: FakeAccount) => fields.includes('profile')
        ? {
          userId: account.id,
          profile: {
            ...(account.name === null ? {} : { name: { fullName: account.name } }),
            ...(fields.includes('emailAddress') && emailGranted ? { emailAddress: account.email } : {}),
          },
        }
        : { courseId, userId: account.id };
      if (itemId !== undefined) {
        const account = course[collection].find((candidate) => candidate.id === itemId);
        return account === undefined ? json({}, 404) : json(row(account));
      }
      const size = Number(url.searchParams.get('pageSize'));
      const offset = Number(url.searchParams.get('pageToken') ?? 0);
      const page = course[collection].slice(offset, offset + size);
      return json({
        ...(page.length === 0 ? {} : { [collection]: page.map(row) }),
        ...(offset + size < course[collection].length ? { nextPageToken: String(offset + size) } : {}),
      });
    }
    if (collection === 'courseWorkMaterials') return json({});
    if (collection !== 'courseWork') throw new Error(`unexpected path ${url.pathname}`);
    const workRow = (id: string) => ({ id, title: course.work.get(id), state: 'PUBLISHED' });
    if (itemId === undefined) {
      return json(course.work.size === 0 ? {} : {
        courseWork: [...course.work.keys()].map((id) => ({ ...workRow(id), workType: 'ASSIGNMENT' })),
      });
    }
    if (sub === undefined) return json(workRow(itemId));
    const size = Number(url.searchParams.get('pageSize'));
    const offset = Number(url.searchParams.get('pageToken') ?? 0);
    return json({
      ...(offset + size < course.students.length ? { nextPageToken: String(offset + size) } : {}),
      studentSubmissions: course.students.slice(offset, offset + size).map((account) => {
        const submission = course.submissions.get(`${itemId}/${account.id}`) ?? { state: 'NEW', at: '' };
        return {
          courseId, courseWorkId: itemId, userId: account.id, state: submission.state,
          ...(submission.state === 'NEW' ? {} : {
            updateTime: submission.at,
            submissionHistory: [
              { stateHistory: { state: 'TURNED_IN', stateTimestamp: submission.at } },
              ...(submission.state === 'RETURNED'
                ? [{ stateHistory: { state: 'RETURNED', stateTimestamp: submission.at } }] : []),
            ],
          }),
        };
      }),
    });
  };
}
