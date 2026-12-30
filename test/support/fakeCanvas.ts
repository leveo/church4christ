// A made-up Canvas for tests: it answers the endpoints the application calls, from in-memory data,
// pages with Link headers that repeat the whole query, and fails loudly on anything else.
import { CANVAS_REQUIRED_SCOPES } from '../../src/lib/learningCanvasProvider';

export interface FakeCanvasCourse {
  readonly id: string;
  readonly name: string;
  students: string[];
  assignments: number;
  /** Pages, files, links and videos in one module, in turn. */
  materials: number;
  /** `${assignment}/${student}` that was handed in and returned. */
  returned: Set<string>;
}

const AT = '2026-08-17T11:00:00.000Z';

export class FakeCanvas {
  readonly calls: string[] = [];
  readonly submissionQueries: URLSearchParams[] = [];
  readonly courses = new Map<string, FakeCanvasCourse>();
  scopes: readonly string[] = CANVAS_REQUIRED_SCOPES;

  constructor(readonly origin: string) {}

  addCourse(id: string, name: string): FakeCanvasCourse {
    const course: FakeCanvasCourse = { id, name, students: [], assignments: 0, materials: 0, returned: new Set() };
    this.courses.set(id, course);
    return course;
  }

  readonly fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    this.calls.push(url.pathname);
    if (url.origin !== this.origin) throw new Error(`unexpected request ${url.origin}`);
    const parts = url.pathname.split('/').map(decodeURIComponent);
    const course = this.courses.get(parts[4]);
    if (course === undefined) return new Response('{}', { status: 404 });
    const kind = parts.slice(5).join('/');
    const template = `/api/v1/courses/${kind === '' ? ':id' : `:course_id/${kind}`}`;
    if (!this.scopes.includes(`url:GET|${template}`)) return new Response('{}', { status: 401 });
    const page = (rows: readonly unknown[]) => {
      const size = Math.min(100, Number(url.searchParams.get('per_page') ?? 10));
      const number = Number(url.searchParams.get('page') ?? 1);
      const next = new URL(url);
      next.searchParams.set('page', String(number + 1));
      return new Response(JSON.stringify(rows.slice((number - 1) * size, number * size)), {
        headers: number * size < rows.length ? { link: `<${next}>; rel="next"` } : {},
      });
    };
    const web = `${this.origin}/courses/${course.id}`;
    const numbers = (length: number) => Array.from({ length }, (_, index) => index + 1);
    if (kind === '') return new Response(JSON.stringify({ id: course.id, name: course.name, workflow_state: 'available', updated_at: AT }));
    if (kind === 'enrollments') return page([
      { id: 1, course_id: course.id, user_id: 'teacher', type: 'TeacherEnrollment', enrollment_state: 'active' },
      ...course.students.map((student, index) => ({
        id: index + 2, course_id: course.id, user_id: student, type: 'StudentEnrollment', enrollment_state: 'active',
      })),
    ]);
    if (kind === 'modules') return page(course.materials === 0 ? [] : [{
      id: 7,
      items: numbers(course.materials).map((id) => ({
        id, title: `Material ${id}`, published: true, html_url: `${web}/modules/items/${id}`,
        ...[
          { type: 'Page', page_url: `page-${id}` },
          { type: 'File', content_id: 1_000 + id },
          { type: 'ExternalUrl', external_url: `https://reading.example/${id}` },
          { type: 'ExternalUrl', external_url: 'https://youtu.be/dQw4w9WgXcQ' },
        ][id % 4],
      })),
    }]);
    if (kind === 'assignments') return page(numbers(course.assignments).map((id) => ({
      id, name: `Assignment ${id}`, published: true, due_at: null, created_at: AT, updated_at: AT, html_url: `${web}/assignments/${id}`,
    })));
    if (kind === 'quizzes') return page([]);
    if (kind === 'students/submissions') {
      this.submissionQueries.push(url.searchParams);
      const asked = url.searchParams.getAll('student_ids[]');
      if (asked.length === 0 || asked.some((id) => !course.students.includes(id))) return new Response('{}', { status: 401 });
      return page(asked.flatMap((student) => numbers(course.assignments).map((id) => ({
        id: `${id}-${student}`, assignment_id: id, user_id: student, late: false, updated_at: AT,
        // Canvas cannot leave out fields, so an answer of ordinary length is part of the transfer.
        body: 'Made-up answer. '.repeat(60), preview_url: `${web}/assignments/${id}/submissions/${student}?preview=1`,
        ...(course.returned.has(`${id}/${student}`)
          ? { workflow_state: 'graded', attempt: 1, submitted_at: AT, graded_at: AT }
          : { workflow_state: 'unsubmitted', attempt: null, submitted_at: null }),
      }))));
    }
    throw new Error(`unexpected path ${url.pathname}`);
  };
}
