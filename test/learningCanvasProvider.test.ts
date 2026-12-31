import { describe, expect, it, vi } from 'vitest';
import {
  LearningProviderError,
  learningSyntheticEnrollmentId,
  type LearningActivity,
  type LearningConnectionUrlPolicy,
  type LearningProviderEnrollment,
} from '../src/lib/learningModel';
import {
  invokeLearningProvider,
  type LearningOperationContext,
  type LearningProviderPage,
} from '../src/lib/learningProvider';
import {
  CANVAS_REQUIRED_SCOPES,
  createCanvasProvider,
  type CanvasProviderDependencies,
} from '../src/lib/learningCanvasProvider';

const NOW = Date.parse('2026-08-17T12:00:00.000Z');
const CONNECTION_ID = 811;
const BASE_URL = 'https://canvas.church.example';
const POLICY: LearningConnectionUrlPolicy = Object.freeze({
  connectionId: CONNECTION_ID,
  provider: 'canvas',
  baseUrl: BASE_URL,
  providerLaunchOrigins: Object.freeze([BASE_URL]),
  providerFileOrigins: Object.freeze([BASE_URL]),
  externalLinkOrigins: Object.freeze([BASE_URL, 'https://resources.church.example']),
});

function operation(
  externalCourseId: string | null,
  externalActivityId: string | null = null,
  externalEnrollmentId: string | null = null,
): LearningOperationContext {
  return Object.freeze({
    scope: Object.freeze({
      connectionId: CONNECTION_ID,
      provider: 'canvas' as const,
      externalCourseId,
      externalActivityId,
      externalEnrollmentId,
    }),
    startedAt: '2026-08-17T12:00:00.000Z',
    deadlineAt: '2026-08-17T12:01:00.000Z',
    maxPages: 20,
    maxItems: 1_000,
    maxRawBytes: 10_485_760,
    maxNormalizedBytes: 10_485_760,
    maxUniqueKeyBytes: 1_048_576,
    signal: new AbortController().signal,
  });
}

function json(value: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

function provider(fetcher: CanvasProviderDependencies['fetcher']) {
  return createCanvasProvider({
    connectionId: CONNECTION_ID,
    baseUrl: BASE_URL,
    accessToken: 'private-canvas-token',
    urlPolicy: POLICY,
    fetcher,
    now: () => NOW + 1,
  });
}

describe('Canvas provider adapter', () => {
  it('uses one absolute provider deadline across delayed headers and a slow response body', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const cancelled = vi.fn();
    try {
      const adapter = createCanvasProvider({
        connectionId: CONNECTION_ID,
        baseUrl: BASE_URL,
        accessToken: 'private-canvas-token',
        urlPolicy: POLICY,
        now: Date.now,
        fetcher: async () => {
          await new Promise((resolve) => setTimeout(resolve, 8_000));
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              setTimeout(() => controller.enqueue(new TextEncoder().encode('[')), 1_000);
              setTimeout(() => controller.enqueue(new TextEncoder().encode(']')), 3_000);
              setTimeout(() => controller.close(), 3_001);
            },
            cancel: cancelled,
          }));
        },
      });
      const pending = invokeLearningProvider(adapter, {
        method: 'listCourses',
        request: {
          subject: { connectionId: CONNECTION_ID, provider: 'canvas' },
          page: { pageSize: 100, pageNumber: 1, pageToken: null },
          operation: operation(null),
        },
        urlPolicy: POLICY,
        now: Date.now,
      });
      const outcome = pending.then(() => 'resolved', (error: unknown) => (
        error instanceof LearningProviderError ? error.code : 'other'
      ));
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await Promise.race([outcome, Promise.resolve('pending')])).toBe('timeout');
      expect(cancelled).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a late provider response when the fetcher ignores abort', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const cancelled = vi.fn();
    try {
      const adapter = createCanvasProvider({
        connectionId: CONNECTION_ID,
        baseUrl: BASE_URL,
        accessToken: 'private-canvas-token',
        urlPolicy: POLICY,
        now: Date.now,
        fetcher: async () => {
          await new Promise((resolve) => setTimeout(resolve, 12_000));
          return new Response(new ReadableStream<Uint8Array>({ cancel: cancelled }));
        },
      });
      const pending = invokeLearningProvider(adapter, {
        method: 'listCourses',
        request: {
          subject: { connectionId: CONNECTION_ID, provider: 'canvas' },
          page: { pageSize: 100, pageNumber: 1, pageToken: null },
          operation: operation(null),
        },
        urlPolicy: POLICY,
        now: Date.now,
      });
      const outcome = pending.then(() => 'resolved', (error: unknown) => (
        error instanceof LearningProviderError ? error.code : 'other'
      ));
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await outcome).toBe('timeout');
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
    } finally {
      vi.useRealTimers();
    }
  });

  it('declares only the documented read scopes used by the adapter', () => {
    expect(CANVAS_REQUIRED_SCOPES).toEqual([
      'url:GET|/api/v1/courses',
      'url:GET|/api/v1/courses/:id',
      'url:GET|/api/v1/courses/:course_id/enrollments',
      'url:GET|/api/v1/courses/:course_id/assignments',
      'url:GET|/api/v1/courses/:course_id/quizzes',
      'url:GET|/api/v1/courses/:course_id/students/submissions',
    ]);
  });

  it('uses exact-origin bearer requests, manual redirects, and opaque Canvas Link pagination', async () => {
    const next = `${BASE_URL}/api/v1/courses?per_page=100&page=opaque%2B2`;
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.origin).toBe(BASE_URL);
      expect(url.pathname).toBe('/api/v1/courses');
      expect(url.searchParams.get('per_page')).toBe('100');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer private-canvas-token');
      expect(init?.redirect).toBe('manual');
      return json([{
        id: 42,
        name: 'Genesis 1',
        workflow_state: 'available',
        start_at: '2026-08-17T09:00:00.000Z',
      }], 200, { link: `<${next}>; rel="next", <${BASE_URL}/api/v1/courses?per_page=100&page=1>; rel="current"` });
    });
    const result = await invokeLearningProvider(provider(fetcher), {
      method: 'listCourses',
      request: {
        subject: { connectionId: CONNECTION_ID, provider: 'canvas' },
        page: { pageSize: 100, pageNumber: 1, pageToken: null },
        operation: operation(null),
      },
      urlPolicy: POLICY,
      now: () => NOW + 1,
    });
    expect(result.items).toEqual([{
      connectionId: CONNECTION_ID,
      provider: 'canvas',
      externalCourseId: '42',
      displayName: 'Genesis 1',
      launchUrl: `${BASE_URL}/courses/42`,
      lifecycleState: 'active',
      providerUpdatedAt: '2026-08-17T09:00:00.000Z',
      lastSyncedAt: null,
    }]);
    expect(result.nextPageToken).toBe(next);
    expect(JSON.stringify(result)).not.toMatch(/private-canvas-token|syllabus|email|grade/iu);
  });

  it('rejects cross-origin, credential-bearing, fragmented, and token-leaking Link next URLs', async () => {
    const badLinks = [
      'https://attacker.example/api/v1/courses?page=2',
      'https://user:password@canvas.church.example/api/v1/courses?page=2',
      `${BASE_URL}/api/v1/courses?page=2#fragment`,
      `${BASE_URL}/api/v1/courses?page=2&access_token=leak`,
    ];
    for (const next of badLinks) {
      await expect(invokeLearningProvider(provider(async () => json([], 200, {
        link: `<${next}>; rel="next"`,
      })), {
        method: 'listCourses',
        request: {
          subject: { connectionId: CONNECTION_ID, provider: 'canvas' },
          page: { pageSize: 100, pageNumber: 1, pageToken: null },
          operation: operation(null),
        },
        urlPolicy: POLICY,
        now: () => NOW + 1,
      })).rejects.toMatchObject({ code: 'malformed_response' });
    }
  });

  it('uses the official enrollments endpoint and aggregates records by user without include options', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe('/api/v1/courses/42/enrollments');
      expect(url.searchParams.has('include[]')).toBe(false);
      return json([
        { id: 501, user_id: 99, course_id: 42, type: 'StudentEnrollment', enrollment_state: 'completed' },
        { id: 502, user_id: 99, course_id: 42, type: 'TeacherEnrollment', enrollment_state: 'active' },
      ]);
    });
    const result = await invokeLearningProvider(provider(fetcher), {
      method: 'syncEnrollments',
      request: {
        subject: { connectionId: CONNECTION_ID, provider: 'canvas', externalCourseId: '42' },
        page: { pageSize: 100, pageNumber: 1, pageToken: null },
        operation: operation('42'),
      },
      now: () => NOW + 1,
    });
    expect(result.items).toEqual([{
      connectionId: CONNECTION_ID,
      provider: 'canvas',
      externalCourseId: '42',
      externalUserId: '99',
      externalEnrollmentId: learningSyntheticEnrollmentId({
        provider: 'canvas', externalCourseId: '42', externalUserId: '99',
      }),
      role: 'teacher',
      state: 'active',
    }]);
    expect(JSON.stringify(result)).not.toMatch(/name|email|grades|scores|avatar/iu);
  });

  it('leaves the Test Student of Student View out without counting it, and counts an unknown kind', async () => {
    const adapter = provider(async () => json([
      { id: 501, user_id: 1, course_id: 42, type: 'StudentEnrollment', enrollment_state: 'active' },
      { id: 502, user_id: 2, course_id: 42, type: 'StudentViewEnrollment', enrollment_state: 'active' },
      { id: 503, user_id: 3, course_id: 42, type: 'GuestEnrollment', enrollment_state: 'active' },
    ]));
    const result = await invokeLearningProvider(adapter, {
      method: 'syncEnrollments',
      request: {
        subject: { connectionId: CONNECTION_ID, provider: 'canvas', externalCourseId: '42' },
        page: { pageSize: 100, pageNumber: 1, pageToken: null },
        operation: operation('42'),
      },
      now: () => NOW + 1,
    });
    expect(result.items.map((row) => row.externalUserId)).toEqual(['1']);
    expect(adapter.leftOut?.skippedCount).toBe(1);
  });

  it('aggregates coherent Canvas enrollment tuples across distant provider pages before emitting a user', async () => {
    const next = `${BASE_URL}/api/v1/courses/42/enrollments?per_page=100&page=2`;
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.searchParams.get('page') === '2') return json([
        { id: 503, user_id: 99, course_id: 42, type: 'TeacherEnrollment', enrollment_state: 'active' },
        { id: 504, user_id: 100, course_id: 42, type: 'TeacherEnrollment', enrollment_state: 'completed' },
      ]);
      return json([
        { id: 501, user_id: 99, course_id: 42, type: 'StudentEnrollment', enrollment_state: 'completed' },
        { id: 502, user_id: 100, course_id: 42, type: 'StudentEnrollment', enrollment_state: 'active' },
      ], 200, { link: `<${next}>; rel="next"` });
    });
    const adapter = provider(fetcher);
    const first = await invokeLearningProvider(adapter, {
      method: 'syncEnrollments',
      request: {
        subject: { connectionId: CONNECTION_ID, provider: 'canvas', externalCourseId: '42' },
        page: { pageSize: 100, pageNumber: 1, pageToken: null },
        operation: operation('42'),
      },
      now: () => NOW + 1,
    });
    expect(first.items).toEqual([]);
    expect(first.nextPageToken).toBe(next);
    const second = await invokeLearningProvider(adapter, {
      method: 'syncEnrollments',
      request: {
        subject: { connectionId: CONNECTION_ID, provider: 'canvas', externalCourseId: '42' },
        page: { pageSize: 100, pageNumber: 2, pageToken: next },
        operation: operation('42'),
      },
      now: () => NOW + 1,
    });
    expect(second.nextPageToken).toBeNull();
    expect(second.items).toHaveLength(2);
    expect(second.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ externalUserId: '99', role: 'teacher', state: 'active' }),
      expect.objectContaining({ externalUserId: '100', role: 'student', state: 'active' }),
    ]));
    expect(new Set(second.items.map((item) => item.externalEnrollmentId))).toHaveLength(2);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('chunks a fully aggregated roster without repeating Canvas subrequests or users', async () => {
    const next = `${BASE_URL}/api/v1/courses/42/enrollments?per_page=100&page=2`;
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      id: 1_000 + index, user_id: 10_000 + index, course_id: 42,
      type: 'StudentEnrollment', enrollment_state: 'active',
    }));
    const fetcher = vi.fn(async (input: RequestInfo | URL) => (
      new URL(String(input)).searchParams.get('page') === '2'
        ? json([{ id: 2_000, user_id: 20_000, course_id: 42, type: 'TeacherEnrollment', enrollment_state: 'active' }])
        : json(firstPage, 200, { link: `<${next}>; rel="next"` })
    ));
    const adapter = provider(fetcher);
    const all = [];
    let pageToken: string | null = null;
    for (let pageNumber = 1; pageNumber <= 3; pageNumber += 1) {
      const page: LearningProviderPage<LearningProviderEnrollment> = await invokeLearningProvider(adapter, {
        method: 'syncEnrollments',
        request: {
          subject: { connectionId: CONNECTION_ID, provider: 'canvas', externalCourseId: '42' },
          page: { pageSize: 100, pageNumber, pageToken },
          operation: operation('42'),
        },
        now: () => NOW + 1,
      });
      all.push(...page.items);
      pageToken = page.nextPageToken;
    }
    expect(pageToken).toBeNull();
    expect(all).toHaveLength(101);
    expect(new Set(all.map((item) => item.externalEnrollmentId))).toHaveLength(101);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('rejects a cross-page Canvas roster whose raw record count exceeds the operation item limit', async () => {
    const next = `${BASE_URL}/api/v1/courses/42/enrollments?per_page=100&page=2`;
    const fetcher = vi.fn(async (input: RequestInfo | URL) => (
      new URL(String(input)).searchParams.get('page') === '2'
        ? json([{ id: 502, user_id: 100, course_id: 42, type: 'TeacherEnrollment', enrollment_state: 'active' }])
        : json([
          { id: 501, user_id: 99, course_id: 42, type: 'StudentEnrollment', enrollment_state: 'active' },
        ], 200, { link: `<${next}>; rel="next"` })
    ));
    const adapter = provider(fetcher);
    const limited = Object.freeze({ ...operation('42'), maxItems: 1 });
    await invokeLearningProvider(adapter, {
      method: 'syncEnrollments',
      request: {
        subject: { connectionId: CONNECTION_ID, provider: 'canvas', externalCourseId: '42' },
        page: { pageSize: 100, pageNumber: 1, pageToken: null },
        operation: limited,
      },
      now: () => NOW + 1,
    });
    await expect(invokeLearningProvider(adapter, {
      method: 'syncEnrollments',
      request: {
        subject: { connectionId: CONNECTION_ID, provider: 'canvas', externalCourseId: '42' },
        page: { pageSize: 100, pageNumber: 2, pageToken: next },
        operation: limited,
      },
      now: () => NOW + 1,
    })).rejects.toMatchObject({ code: 'pagination_limit' });
  });

  it('never reads modules, and paginates assignments then quizzes with metadata only', async () => {
    const paths: string[] = [];
    const adapter = provider(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      paths.push(url.pathname);
      if (url.pathname.endsWith('/assignments')) return json([{
        id: 10,
        visible_to_everyone: true,
        name: 'Reflection',
        html_url: `${BASE_URL}/courses/42/assignments/10`,
        due_at: '2026-08-19T12:00:00.000Z',
        published: true,
        updated_at: '2026-08-17T10:00:00.000Z',
      }]);
      return json([{
        id: 11,
        assignment_id: 12,
        visible_to_everyone: true,
        title: 'Genesis 1 Quiz',
        html_url: `${BASE_URL}/courses/42/quizzes/11`,
        due_at: '2026-08-20T12:00:00.000Z',
        published: true,
        updated_at: '2026-08-17T11:00:00.000Z',
      }]);
    });
    const all = [];
    let pageToken: string | null = null;
    for (let pageNumber = 1; pageNumber <= 2; pageNumber += 1) {
      const page: LearningProviderPage<LearningActivity> = await invokeLearningProvider(adapter, {
        method: 'syncActivities',
        request: {
          subject: { connectionId: CONNECTION_ID, provider: 'canvas', externalCourseId: '42' },
          page: { pageSize: 100, pageNumber, pageToken },
          operation: operation('42'),
        },
        urlPolicy: POLICY,
        now: () => NOW + 1,
      });
      all.push(...page.items);
      pageToken = page.nextPageToken;
    }
    expect(all.map((item) => [item.externalActivityId, item.kind])).toEqual([
      ['assignment:10', 'assignment'],
      ['quiz:11:assignment:12', 'quiz'],
    ]);
    expect(paths).toEqual([
      '/api/v1/courses/42/assignments',
      '/api/v1/courses/42/quizzes',
    ]);
    expect(JSON.stringify(all)).not.toMatch(/description|quiz_data|question|answer|grade|rubric/iu);
  });

  /** Reads every activity page, as a synchronization does before it asks for anything else. */
  async function readActivities(adapter: ReturnType<typeof provider>) {
    let pageToken: string | null = null;
    for (let pageNumber = 1; pageNumber === 1 || pageToken !== null; pageNumber += 1) {
      const page: LearningProviderPage<LearningActivity> = await invokeLearningProvider(adapter, {
        method: 'syncActivities',
        request: {
          subject: { connectionId: CONNECTION_ID, provider: 'canvas', externalCourseId: '42' },
          page: { pageSize: 100, pageNumber, pageToken }, operation: operation('42'),
        },
        urlPolicy: POLICY, now: () => NOW + 1,
      });
      pageToken = page.nextPageToken;
    }
  }

  it('reads the submissions of the named learners for the whole course, without grades or answers', async () => {
    const row = {
      user_id: 99, workflow_state: 'graded', late: true, attempt: 2, submitted_at: '2026-08-17T10:00:00.000Z',
      graded_at: '2026-08-17T11:00:00.000Z', updated_at: '2026-08-17T11:00:00.000Z', score: 9, body: 'answer',
    };
    let rows: unknown[] = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/quizzes')) return json([{
        id: 11, assignment_id: 12, title: 'Quiz', published: true, visible_to_everyone: true, html_url: `${BASE_URL}/courses/42/quizzes/11`,
      }]);
      if (!url.pathname.endsWith('/submissions')) return json([]);
      expect(url.pathname).toBe('/api/v1/courses/42/students/submissions');
      expect(url.searchParams.getAll('student_ids[]')).toEqual(['99', '100']);
      expect(url.searchParams.has('include[]')).toBe(false);
      return json(rows);
    });
    const adapter = provider(fetcher);
    await readActivities(adapter);
    const submissions = (externalUserIds: readonly string[] | null) => invokeLearningProvider(adapter, {
      method: 'syncSubmissions',
      request: {
        subject: {
          connectionId: CONNECTION_ID, provider: 'canvas', externalCourseId: '42',
          externalActivityId: null, externalEnrollmentId: null,
        },
        externalUserIds, page: { pageSize: 100, pageNumber: 1, pageToken: null }, operation: operation('42'),
      },
      now: () => NOW + 1,
    });
    // The second row belongs to an assignment that did not exist when the lists were read.
    rows = [{ ...row, assignment_id: 12 }, { ...row, assignment_id: 13 }];
    const result = await submissions(['99', '100']);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      externalActivityId: 'quiz:11:assignment:12', externalUserId: '99', status: 'returned', late: 1, attemptNumber: 2,
      submittedAt: '2026-08-17T10:00:00.000Z', returnedAt: '2026-08-17T11:00:00.000Z',
    });
    expect(JSON.stringify(result)).not.toMatch(/grade|score|comment|answer|attachment/iu);
    rows = [{ ...row, user_id: 7, assignment_id: 12 }];
    await expect(submissions(['99', '100'])).rejects.toMatchObject({ code: 'malformed_response' });
    await expect(submissions(null)).rejects.toMatchObject({ code: 'provider_unavailable' });
  });

  it('classifies auth, throttle, retry-after, transient, oversized, timeout, and redirect failures safely', async () => {
    const cases = [
      [401, { 'www-authenticate': 'Bearer realm="canvas-lms"' }, 'authentication_required', null],
      // Canvas documents this difference: without the header the sign-in is good.
      [401, {}, 'permission_denied', null],
      [403, {}, 'permission_denied', null],
      [429, { 'retry-after': '45' }, 'rate_limited', 45],
      [503, {}, 'provider_unavailable', null],
      [302, { location: 'https://attacker.example/steal' }, 'provider_unavailable', null],
    ] as const;
    for (const [status, headers, code, retryAfterSeconds] of cases) {
      const error = await invokeLearningProvider(provider(async () => json({
        errors: [{ message: 'private upstream body' }],
      }, status, headers)), {
        method: 'listCourses',
        request: {
          subject: { connectionId: CONNECTION_ID, provider: 'canvas' },
          page: { pageSize: 100, pageNumber: 1, pageToken: null },
          operation: operation(null),
        },
        urlPolicy: POLICY,
        now: () => NOW + 1,
      }).catch((value: unknown) => value);
      expect(error).toBeInstanceOf(LearningProviderError);
      expect(error).toMatchObject({
        code,
        provider: 'canvas',
        httpStatus: status >= 400 ? status : null,
        retryAfterSeconds,
      });
      expect(String(error)).not.toMatch(/private|upstream|token/iu);
    }
    await expect(invokeLearningProvider(provider(async () => new Response(new Uint8Array(1_048_577), {
      headers: { 'content-length': '1048577' },
    })), {
      method: 'listCourses',
      request: {
        subject: { connectionId: CONNECTION_ID, provider: 'canvas' },
        page: { pageSize: 100, pageNumber: 1, pageToken: null },
        operation: operation(null),
      },
      urlPolicy: POLICY,
      now: () => NOW + 1,
    })).rejects.toMatchObject({ code: 'response_too_large' });
  });

  it('builds only exact Canvas launch URLs and normalizes bounded reconciler notifications', async () => {
    const adapter = provider(async () => { throw new Error('must not fetch'); });
    const launch = await invokeLearningProvider(adapter, {
      method: 'buildLaunchUrl',
      request: {
        subject: {
          connectionId: CONNECTION_ID,
          provider: 'canvas',
          externalCourseId: '42',
          externalActivityId: 'assignment:10',
        },
        operation: operation('42', 'assignment:10'),
      },
      urlPolicy: POLICY,
      now: () => NOW + 1,
    });
    expect(launch.url).toBe(`${BASE_URL}/courses/42/assignments/10`);
    const notification = await invokeLearningProvider(adapter, {
      method: 'normalizeNotification',
      request: {
        subject: { connectionId: CONNECTION_ID, provider: 'canvas' },
        payload: {
          sourceEventId: 'request-1:assignment_updated',
          externalCourseId: '42',
          receivedAt: '2026-08-17T12:00:00.000Z',
        },
        operation: operation(null),
      },
      now: () => NOW + 1,
    });
    expect(notification).toEqual({
      connectionId: CONNECTION_ID,
      provider: 'canvas',
      sourceEventId: 'request-1:assignment_updated',
      externalCourseId: '42',
      receivedAt: '2026-08-17T12:00:00.000Z',
    });
  });
});
