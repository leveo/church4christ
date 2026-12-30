// A made-up Canvas for tests: it answers the endpoints the application calls, from in-memory data,
// pages with Link headers that repeat the whole query, and fails loudly on anything else.
import { CANVAS_REQUIRED_SCOPES } from '../../src/lib/learningCanvasProvider';

export interface FakeCanvasCourse {
  readonly id: string;
  readonly name: string;
  students: string[];
  assignments: number;
  /** `${assignment}/${student}` that was handed in and returned. */
  returned: Set<string>;
  /** `${assignment}/${student}` that was graded although nothing was handed in online. */
  gradedOnPaper: Set<string>;
  /** Assignments the teacher gave to these students only. */
  individually: Map<number, readonly string[]>;
  /** Quizzes as Canvas lists them: a graded one has an assignment, a practice one or a survey has none. */
  quizzes: {
    readonly id: number; readonly assignmentId: number | null; readonly forEveryone: boolean; readonly gradedSurvey?: boolean;
  }[];
  /** Whether a teacher has opened Student View, which leaves a Test Student in the class. */
  studentView: boolean;
  /** Changes one row just before it is sent, for answers that are unusual or broken. */
  alter: (list: 'enrollments' | 'assignments' | 'quizzes' | 'submissions', row: Record<string, unknown>) => unknown;
}

const AT = '2026-08-17T11:00:00.000Z';

export class FakeCanvas {
  readonly calls: string[] = [];
  readonly submissionQueries: URLSearchParams[] = [];
  readonly courses = new Map<string, FakeCanvasCourse>();
  scopes: readonly string[] = CANVAS_REQUIRED_SCOPES;
  /** Whether Canvas refuses the access token itself, which it says with a WWW-Authenticate header. */
  tokenRefused = false;
  /** Classes the signed-in teacher may not read. */
  readonly refusedCourses = new Set<string>();
  /** The largest page this Canvas sends, whatever was asked for. */
  pageLimit = 100;

  constructor(readonly origin: string) {}

  addCourse(id: string, name: string): FakeCanvasCourse {
    const course: FakeCanvasCourse = {
      id, name, students: [], assignments: 0, returned: new Set(), gradedOnPaper: new Set(),
      individually: new Map(), quizzes: [], studentView: false, alter: (_list, row) => row,
    };
    this.courses.set(id, course);
    return course;
  }

  readonly fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    this.calls.push(url.pathname);
    if (url.origin !== this.origin) throw new Error(`unexpected request ${url.origin}`);
    if (this.tokenRefused) {
      return new Response('{}', { status: 401, headers: { 'www-authenticate': 'Bearer realm="canvas-lms"' } });
    }
    const page = (rows: readonly unknown[]) => {
      const size = Math.min(this.pageLimit, Number(url.searchParams.get('per_page') ?? 10));
      const number = Number(url.searchParams.get('page') ?? 1);
      const next = new URL(url);
      next.searchParams.set('page', String(number + 1));
      return new Response(JSON.stringify(rows.slice((number - 1) * size, number * size)), {
        headers: number * size < rows.length ? { link: `<${next}>; rel="next"` } : {},
      });
    };
    const asCourse = (row: FakeCanvasCourse) => ({
      id: row.id, name: row.name, course_code: 'GEN', workflow_state: 'available', start_at: null, root_account_id: 1,
    });
    // A course outside its dates is listed as little more than an id.
    if (url.pathname === '/api/v1/courses') return page([...this.courses.values()].map((row) => (
      this.refusedCourses.has(row.id) ? { id: row.id, access_restricted_by_date: true } : asCourse(row))));
    const parts = url.pathname.split('/').map(decodeURIComponent);
    const course = this.courses.get(parts[4]);
    if (course === undefined) return new Response('{}', { status: 404 });
    if (this.refusedCourses.has(course.id)) return new Response('{"status":"unauthorized"}', { status: 401 });
    const kind = parts.slice(5).join('/');
    const template = `/api/v1/courses/${kind === '' ? ':id' : `:course_id/${kind}`}`;
    if (!this.scopes.includes(`url:GET|${template}`)) return new Response('{}', { status: 401 });
    const web = `${this.origin}/courses/${course.id}`;
    const numbers = (length: number) => Array.from({ length }, (_, index) => index + 1);
    if (kind === '') return new Response(JSON.stringify(asCourse(course)));
    if (kind === 'enrollments') return page([
      { id: 1, course_id: course.id, user_id: 'teacher', type: 'TeacherEnrollment', enrollment_state: 'active' },
      ...(course.studentView ? [{ id: 9_999, course_id: course.id, user_id: 'test-student', type: 'StudentViewEnrollment', enrollment_state: 'active' }] : []),
      ...course.students.map((student, index) => course.alter('enrollments', {
        id: index + 2, course_id: course.id, user_id: student, type: 'StudentEnrollment', enrollment_state: 'active',
        user: { id: student, name: 'Made-up name' }, grades: { current_score: 90 },
      })),
    ]);
    if (kind === 'assignments') return page([
      ...numbers(course.assignments).map((id) => course.alter('assignments', {
      id, name: `Assignment ${id}`, published: true, due_at: null, created_at: AT, updated_at: AT, html_url: `${web}/assignments/${id}`,
      description: 'Made-up text', points_possible: 100, visible_to_everyone: !course.individually.has(id), only_visible_to_overrides: course.individually.has(id),
      })),
      // Canvas lists the assignment of every graded quiz here too.
      // Its `is_quiz_assignment` is true for a quiz of type "assignment" only, not for a graded survey.
      ...course.quizzes.flatMap(({ id, assignmentId, forEveryone, gradedSurvey = false }) => assignmentId === null ? [] : [{
        id: assignmentId, name: `Quiz ${id}`, published: true, due_at: null, created_at: AT, updated_at: AT,
        html_url: `${web}/assignments/${assignmentId}`, is_quiz_assignment: !gradedSurvey, quiz_id: id, visible_to_everyone: forEveryone,
      }]),
    ]);
    if (kind === 'quizzes') return page(course.quizzes.map(({ id, assignmentId, forEveryone, gradedSurvey = false }) => course.alter('quizzes', {
      id, title: `Quiz ${id}`, assignment_id: assignmentId, published: true, due_at: null, html_url: `${web}/quizzes/${id}`,
      quiz_type: assignmentId === null ? 'practice_quiz' : gradedSurvey ? 'graded_survey' : 'assignment', visible_to_everyone: forEveryone,
    })));
    if (kind === 'students/submissions') {
      this.submissionQueries.push(url.searchParams);
      const asked = url.searchParams.getAll('student_ids[]');
      if (asked.length === 0 || asked.some((id) => !course.students.includes(id))) return new Response('{}', { status: 401 });
      return page(asked.flatMap((student) => [
        ...numbers(course.assignments).filter((id) => course.individually.get(id)?.includes(student) ?? true),
        ...course.quizzes.flatMap((quiz) => quiz.assignmentId === null ? [] : [quiz.assignmentId]),
      ].map((id) => course.alter('submissions', {
        id: `${id}-${student}`, assignment_id: id, user_id: student, late: false, excused: null, posted_at: null,
        // Canvas cannot leave out fields, so an answer of ordinary length is part of the transfer.
        body: 'Made-up answer. '.repeat(60), preview_url: `${web}/assignments/${id}/submissions/${student}?preview=1`,
        ...(course.returned.has(`${id}/${student}`)
          ? { workflow_state: 'graded', attempt: 1, submitted_at: AT, graded_at: AT }
          : course.gradedOnPaper.has(`${id}/${student}`) ? { workflow_state: 'graded', attempt: null, submitted_at: null, graded_at: AT }
          : { workflow_state: 'unsubmitted', attempt: null, submitted_at: null }),
      }))));
    }
    throw new Error(`unexpected path ${url.pathname}`);
  };
}
