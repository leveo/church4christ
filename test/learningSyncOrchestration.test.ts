import { env } from 'cloudflare:test';
import { FakeClassroom } from './support/fakeClassroom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppDb, AppStatement } from '../src/lib/appDb';
import { encodeCanvasCredential } from '../src/lib/learningCanvasAuth';
import { CANVAS_REQUIRED_SCOPES } from '../src/lib/learningCanvasProvider';
import { encodeGoogleCredential, GOOGLE_CLASSROOM_SCOPES } from '../src/lib/learningGoogleAuth';
import { CANVAS_RECONCILIATION_RESERVED_D1_QUERIES } from '../src/lib/learningCanvasReconcile';
import { encryptLearningCredential, importLearningCredentialKeyRing } from '../src/lib/learningCredentials';
import { GOOGLE_RECONCILIATION_RESERVED_D1_QUERIES } from '../src/lib/learningGoogleReconcile';
import {
  LEARNING_SYNC_RUN_LIMITS,
  listLearningSyncTargets,
  reconcileLearningProviderCourse,
  runLearningSyncWithRetry,
  runScheduledLearningSyncPass,
} from '../src/lib/learningSyncOrchestration';
import { LearningSynchronizationError } from '../src/lib/learningSync';

const NOW = Date.parse('2026-08-18T12:00:00.000Z');
const KEY_SECRET = JSON.stringify({
  currentVersion: 1, keys: { 1: btoa(String.fromCharCode(...new Uint8Array(32).fill(87))) },
});

describe('bounded Learning synchronization orchestration', () => {
  async function storeExpiredGoogleCredential(): Promise<void> {
    const ring = await importLearningCredentialKeyRing(KEY_SECRET);
    const envelope = await encryptLearningCredential(ring, {
      provider: 'google_classroom', connectionId: 31002,
      plaintext: encodeGoogleCredential({
        version: 1, accessToken: 'expired-access', refreshToken: 'private-refresh',
        accessTokenExpiresAt: '2020-08-18T11:00:00.000Z',
        refreshTokenExpiresAt: '2030-08-18T12:00:00.000Z',
        grantedScopes: GOOGLE_CLASSROOM_SCOPES,
      }), expiresAt: '2030-08-18T12:00:00.000Z',
    });
    await env.DB.prepare(`INSERT INTO learning_provider_credentials
      (connection_id,ciphertext,nonce,algorithm,key_version,envelope_version,expires_at)
      VALUES(31002,?1,?2,?3,?4,?5,?6)`).bind(
      envelope.ciphertext, envelope.nonce, envelope.algorithm,
      envelope.keyVersion, envelope.envelopeVersion, envelope.expiresAt,
    ).run();
  }

  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM learning_sync_runs WHERE course_id BETWEEN 31001 AND 31009').run();
    await env.DB.prepare('DELETE FROM learning_courses WHERE id BETWEEN 31001 AND 31009').run();
    await env.DB.prepare('DELETE FROM learning_programs WHERE id BETWEEN 31001 AND 31009').run();
    await env.DB.prepare('DELETE FROM learning_provider_connections WHERE id BETWEEN 31001 AND 31009').run();
    await env.DB.prepare("DELETE FROM people WHERE id=31001").run();
    await env.DB.prepare("INSERT INTO people(id,display_name,email) VALUES(31001,'Orchestration Admin','orchestration@example.test')").run();
    await env.DB.prepare(`INSERT INTO learning_provider_connections
      (id,provider,display_name,base_url,status,revision,created_by_person_id) VALUES
      (31002,'google_classroom','Classroom',NULL,'active',1,31001),
      (31003,'canvas','Canvas','https://canvas.learning.test','active',1,31001),
      (31004,'google_classroom','Disconnected',NULL,'disabled',2,31001)`).run();
    await env.DB.prepare(`INSERT INTO learning_programs(id,slug,display_name,status) VALUES
      (31002,'scheduled-active','Scheduled active','active'),
      (31003,'scheduled-archived','Scheduled archived','archived')`).run();
    await env.DB.prepare(`INSERT INTO learning_courses
      (id,program_id,connection_id,provider,external_course_id,display_name,launch_url,lifecycle_state,last_synced_at)
      VALUES
      (31002,31002,31002,'google_classroom','course-old','Old course','https://classroom.google.com/c/old','active','2026-08-17T10:00:00.000Z'),
      (31003,31002,31003,'canvas','course-new','New course','https://canvas.learning.test/courses/3','active','2026-08-18T10:00:00.000Z'),
      (31004,31002,31004,'google_classroom','course-disabled','Disabled course','https://classroom.google.com/c/off','active',NULL),
      (31005,31003,31002,'google_classroom','course-archived-program','Archived program','https://classroom.google.com/c/a','active',NULL),
      (31006,31002,31002,'google_classroom','course-deleted','Deleted course','https://classroom.google.com/c/d','deleted',NULL)`).run();
  });

  it('selects only active mapped graphs in deterministic oldest-first order and exact manual scope', async () => {
    expect(await listLearningSyncTargets(env.DB as AppDb, { limit: 2 })).toEqual([
      { courseId: 31002, connectionId: 31002, provider: 'google_classroom', externalCourseId: 'course-old' },
      { courseId: 31003, connectionId: 31003, provider: 'canvas', externalCourseId: 'course-new' },
    ]);
    expect(await listLearningSyncTargets(env.DB as AppDb, { courseId: 31003, limit: 1 }))
      .toEqual([{ courseId: 31003, connectionId: 31003, provider: 'canvas', externalCourseId: 'course-new' }]);
    expect(await listLearningSyncTargets(env.DB as AppDb, { courseId: 31004, limit: 1 })).toEqual([]);
    await env.DB.prepare("UPDATE learning_provider_connections SET deleted_at='2026-08-18T12:00:00.000Z' WHERE id=31004").run();
    expect(await listLearningSyncTargets(env.DB as AppDb, { courseId: 31004, limit: 1 })).toEqual([]);
  });

  it('retries only transient 429/5xx failures with bounded Retry-After and safe metadata logs', async () => {
    let current = NOW;
    const sleep = vi.fn(async (milliseconds: number) => { current += milliseconds; });
    const reconcile = vi.fn()
      .mockRejectedValueOnce(new LearningSynchronizationError('rate_limited', 'google_classroom', {
        httpStatus: 429, retryAfterSeconds: 999,
      }))
      .mockResolvedValueOnce({ status: 'succeeded' });
    const logs: unknown[] = [];
    await expect(runLearningSyncWithRetry({
      provider: 'google_classroom', trigger: 'scheduled', signal: new AbortController().signal,
    }, { now: () => current, reconcile, sleep, log: (entry) => logs.push(entry) }))
      .resolves.toMatchObject({ attempts: 2, status: 'succeeded' });
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(reconcile).toHaveBeenNthCalledWith(1, expect.any(AbortSignal), 1);
    expect(reconcile).toHaveBeenNthCalledWith(2, expect.any(AbortSignal), 2);
    expect(sleep).toHaveBeenCalledWith(LEARNING_SYNC_RUN_LIMITS.maxBackoffMs, expect.any(AbortSignal));
    expect(logs).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'learning_sync_retry', provider: 'google_classroom', trigger: 'scheduled', attempt: 1, errorCode: 'rate_limited', httpStatus: 429 }),
      expect.objectContaining({ event: 'learning_sync_complete', attempts: 2, status: 'succeeded' }),
    ]));
    expect(JSON.stringify(logs)).not.toMatch(/course-old|https:|token|Orchestration Admin|3100/);
  });

  it('reserves cold middleware and route queries before either provider finalizes a snapshot', () => {
    expect(GOOGLE_RECONCILIATION_RESERVED_D1_QUERIES).toBeGreaterThanOrEqual(12);
    expect(CANVAS_RECONCILIATION_RESERVED_D1_QUERIES).toBeGreaterThanOrEqual(14);
    expect(GOOGLE_RECONCILIATION_RESERVED_D1_QUERIES * LEARNING_SYNC_RUN_LIMITS.maxAttempts)
      .toBeLessThanOrEqual(43);
    expect(CANVAS_RECONCILIATION_RESERVED_D1_QUERIES * LEARNING_SYNC_RUN_LIMITS.maxAttempts)
      .toBeLessThanOrEqual(43);
  });

  it.each([
    new LearningSynchronizationError('authentication_required', 'canvas', { httpStatus: 401, retryAfterSeconds: null }),
    new LearningSynchronizationError('permission_denied', 'canvas', { httpStatus: 403, retryAfterSeconds: null }),
    new LearningSynchronizationError('rate_limited', 'canvas', { httpStatus: 400, retryAfterSeconds: 1 }),
  ])('never retries permanent failures and requests reconnect only for auth failures', async (failure) => {
    const reconnect = vi.fn(async () => undefined);
    const reconcile = vi.fn(async () => { throw failure; });
    await expect(runLearningSyncWithRetry({
      provider: 'canvas', trigger: 'notification', signal: new AbortController().signal,
    }, { now: () => NOW, reconcile, sleep: vi.fn(), markReconnectRequired: reconnect }))
      .rejects.toBe(failure);
    expect(reconcile).toHaveBeenCalledOnce();
    expect(reconnect).toHaveBeenCalledTimes(
      failure.code === 'authentication_required' || failure.code === 'permission_denied' ? 1 : 0,
    );
  });

  it('honors caller cancellation and one total deadline across retry/backoff', async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    const never = vi.fn(async () => ({ status: 'succeeded' }));
    await expect(runLearningSyncWithRetry({
      provider: 'canvas', trigger: 'manual', signal: cancelled.signal,
    }, { now: () => NOW, reconcile: never, sleep: vi.fn() }))
      .rejects.toMatchObject({ code: 'cancelled' });
    expect(never).not.toHaveBeenCalled();

    let current = NOW;
    const failure = new LearningSynchronizationError('provider_unavailable', 'canvas', {
      httpStatus: 503, retryAfterSeconds: 1,
    });
    const reconcile = vi.fn(async () => { current += LEARNING_SYNC_RUN_LIMITS.maxElapsedMs; throw failure; });
    await expect(runLearningSyncWithRetry({
      provider: 'canvas', trigger: 'scheduled', signal: new AbortController().signal,
    }, { now: () => current, reconcile, sleep: vi.fn() }))
      .rejects.toMatchObject({ code: 'timeout' });
    expect(reconcile).toHaveBeenCalledOnce();
  });

  it('gates scheduled scans on the Learning module and processes only one enabled target', async () => {
    const reconcileTarget = vi.fn(async () => ({ status: 'succeeded' as const, attempts: 1 }));
    const enabled = await runScheduledLearningSyncPass({} as never, env.DB as AppDb, {
      learningEnabled: vi.fn(async () => true), reconcileTarget,
    });
    expect(enabled).toEqual({ scanned: 1, attempted: 1, succeeded: 1, failed: 0 });
    expect(reconcileTarget).toHaveBeenCalledOnce();
    expect(reconcileTarget).toHaveBeenCalledWith(expect.objectContaining({
      courseId: 31002, trigger: 'scheduled', maxProviderPages: LEARNING_SYNC_RUN_LIMITS.googleMaxPagesPerAttempt,
    }));

    reconcileTarget.mockClear();
    expect(await runScheduledLearningSyncPass({} as never, env.DB as AppDb, {
      learningEnabled: vi.fn(async () => false), reconcileTarget,
    })).toEqual({ scanned: 0, attempted: 0, succeeded: 0, failed: 0 });
    expect(reconcileTarget).not.toHaveBeenCalled();
  });

  it('records every scheduled attempt so one failing oldest course cannot starve the next course', async () => {
    const attempted: number[] = [];
    let current = NOW;
    const reconcileTarget = vi.fn(async (input: { readonly courseId: number }) => {
      attempted.push(input.courseId);
      throw new LearningSynchronizationError('provider_unavailable', 'google_classroom', {
        httpStatus: 503, retryAfterSeconds: null,
      });
    });
    const dependencies = {
      learningEnabled: vi.fn(async () => true),
      reconcileTarget,
      now: () => current,
    };
    await expect(runScheduledLearningSyncPass({} as never, env.DB as AppDb, dependencies))
      .resolves.toEqual({ scanned: 1, attempted: 1, succeeded: 0, failed: 1 });
    current += 60_000;
    await expect(runScheduledLearningSyncPass({} as never, env.DB as AppDb, dependencies))
      .resolves.toEqual({ scanned: 1, attempted: 1, succeeded: 0, failed: 1 });
    expect(attempted).toEqual([31002, 31003]);
    expect(await env.DB.prepare(`SELECT id,last_sync_attempt_at FROM learning_courses
      WHERE id IN (31002,31003) ORDER BY id`).all()).toMatchObject({ results: [
      { id: 31002, last_sync_attempt_at: '2026-08-18T12:00:00.000Z' },
      { id: 31003, last_sync_attempt_at: '2026-08-18T12:01:00.000Z' },
    ] });
  });

  it('retries a real OAuth refresh path within one cumulative D1 invocation budget', async () => {
    await storeExpiredGoogleCredential();
    let queries = 0;
    interface TrackedStatement extends AppStatement { readonly inner: D1PreparedStatement }
    const wrap = (inner: D1PreparedStatement): TrackedStatement => ({
      inner,
      bind(...values: unknown[]) { return wrap(inner.bind(...values)); },
      async first<T = unknown>(column?: string) {
        queries += 1;
        return column === undefined ? inner.first<T>() : inner.first<T>(column);
      },
      async all<T = unknown>() { queries += 1; return inner.all<T>(); },
      async run<T = unknown>() { queries += 1; return inner.run<T>(); },
    });
    const trackedDb: AppDb = {
      prepare: (sql) => wrap(env.DB.prepare(sql)),
      async batch<T = unknown>(statements: AppStatement[]) {
        queries += statements.length;
        return env.DB.batch<T>(statements.map((statement) => (statement as TrackedStatement).inner));
      },
    };
    let tokenAttempts = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.toString() === 'https://oauth2.googleapis.com/token') {
        tokenAttempts += 1;
        if (tokenAttempts === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '0' } });
        return new Response(JSON.stringify({
          access_token: 'rotated-access', expires_in: 3_600,
          refresh_token: 'rotated-refresh', refresh_token_expires_in: 604_800,
          scope: GOOGLE_CLASSROOM_SCOPES.join(' '), token_type: 'Bearer',
        }));
      }
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer rotated-access');
      if (url.pathname === '/v1/courses/course-old') return new Response(JSON.stringify({
        id: 'course-old', name: 'Old course', courseState: 'ACTIVE',
        alternateLink: 'https://classroom.google.com/c/old',
        updateTime: '2026-08-18T11:55:00.000Z',
      }));
      if (
        url.pathname.endsWith('/teachers') || url.pathname.endsWith('/students')
        || url.pathname.endsWith('/courseWorkMaterials') || url.pathname.endsWith('/courseWork')
      ) return new Response('{}');
      throw new Error(`unexpected ${url.pathname}`);
    });
    vi.stubGlobal('fetch', fetcher);
    try {
      await expect(reconcileLearningProviderCourse({
        LEARNING_CREDENTIAL_KEYS: KEY_SECRET,
        GOOGLE_CLASSROOM_CLIENT_ID: 'client.apps.googleusercontent.com',
        GOOGLE_CLASSROOM_CLIENT_SECRET: 'private-client-secret',
      }, trackedDb, {
        connectionId: 31002, provider: 'google_classroom', externalCourseId: 'course-old',
        trigger: 'notification', maxProviderPages: LEARNING_SYNC_RUN_LIMITS.googleMaxPagesPerAttempt,
      })).resolves.toEqual({ status: 'succeeded', attempts: 2 });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(tokenAttempts).toBe(2);
    expect(queries).toBeLessThanOrEqual(50);
  });

  it('lets one attempt use the whole page budget and never retries past it', async () => {
    const ring = await importLearningCredentialKeyRing(KEY_SECRET);
    const envelope = await encryptLearningCredential(ring, {
      provider: 'google_classroom', connectionId: 31002, expiresAt: null,
      plaintext: encodeGoogleCredential({
        version: 1, accessToken: 'made-up-access', refreshToken: 'made-up-refresh',
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), refreshTokenExpiresAt: null,
        grantedScopes: GOOGLE_CLASSROOM_SCOPES,
      }),
    });
    await env.DB.prepare(`INSERT INTO learning_provider_credentials
      (connection_id,ciphertext,nonce,algorithm,key_version,envelope_version,expires_at) VALUES (31002,?1,?2,?3,?4,?5,NULL)`)
      .bind(envelope.ciphertext, envelope.nonce, envelope.algorithm, envelope.keyVersion, envelope.envelopeVersion).run();
    const run = async (assignments: number, failLast: boolean) => {
      const classroom = new FakeClassroom();
      const course = classroom.addCourse('course-old', 'Old course');
      for (let index = 1; index <= assignments; index += 1) course.work.set(`w${index}`, `Assignment ${index}`);
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => (
        failLast && classroom.calls.length >= 40
          ? (classroom.calls.push('outage'), new Response('{}', { status: 503 }))
          : classroom.fetch(input, init)
      ));
      const result = await reconcileLearningProviderCourse({
        LEARNING_CREDENTIAL_KEYS: KEY_SECRET, GOOGLE_CLASSROOM_CLIENT_ID: 'client.apps.googleusercontent.com',
        GOOGLE_CLASSROOM_CLIENT_SECRET: 'private-client-secret',
      }, env.DB as AppDb, {
        connectionId: 31002, provider: 'google_classroom', externalCourseId: 'course-old',
        trigger: 'manual', maxProviderPages: LEARNING_SYNC_RUN_LIMITS.googleMaxPagesPerAttempt,
      }).then((value) => value.status, (error: { code: string }) => error.code);
      return { result, calls: classroom.calls.length };
    };
    try {
      // Course, two rosters, two activity lists, then two reads per assignment.
      expect(await run(19, false)).toEqual({ result: 'succeeded', calls: 43 });
      expect(await run(20, false)).toEqual({ result: 'pagination_limit', calls: 43 });
      expect(await run(18, true)).toEqual({ result: 'provider_unavailable', calls: 41 });
    } finally { vi.unstubAllGlobals(); }
  });

  it('charges a Canvas assignment one page, so sixteen fit in one synchronization', async () => {
    const base = 'https://canvas-size.test';
    await env.DB.batch([
      env.DB.prepare("INSERT INTO learning_provider_connections (id,provider,display_name,base_url,status,revision) VALUES (31050,'canvas','Size',?1,'active',1)").bind(base),
      env.DB.prepare("INSERT INTO learning_programs (id,slug,display_name) VALUES (31051,'canvas-size','Size')"),
      env.DB.prepare(`INSERT INTO learning_courses (id,program_id,connection_id,provider,external_course_id,display_name,launch_url)
        VALUES (31052,31051,31050,'canvas','901','Size',?1)`).bind(`${base}/courses/901`),
    ]);
    const envelope = await encryptLearningCredential(await importLearningCredentialKeyRing(KEY_SECRET), {
      provider: 'canvas', connectionId: 31050, expiresAt: null,
      plaintext: encodeCanvasCredential({
        version: 1, accessToken: 'made-up-access', refreshToken: 'made-up-refresh',
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), grantedScopes: CANVAS_REQUIRED_SCOPES,
      }),
    });
    await env.DB.prepare(`INSERT INTO learning_provider_credentials
      (connection_id,ciphertext,nonce,algorithm,key_version,envelope_version,expires_at) VALUES (31050,?1,?2,?3,?4,?5,NULL)`)
      .bind(envelope.ciphertext, envelope.nonce, envelope.algorithm, envelope.keyVersion, envelope.envelopeVersion).run();
    const run = async (assignments: number) => {
      let calls = 0;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        calls += 1;
        const path = new URL(String(input)).pathname.replace('/api/v1/courses/901', '');
        const updated = '2026-08-17T11:00:00.000Z';
        const answers: Record<string, unknown> = {
          '': { id: 901, name: 'Size', workflow_state: 'available', updated_at: updated },
          '/enrollments': [{ id: 1, course_id: 901, user_id: 5, type: 'StudentEnrollment', enrollment_state: 'active' }],
          '/assignments': Array.from({ length: assignments }, (_, index) => ({
            id: index + 1, name: `Assignment ${index + 1}`, published: true, due_at: null, created_at: updated,
            updated_at: updated, html_url: `${base}/courses/901/assignments/${index + 1}`,
          })),
        };
        return new Response(JSON.stringify(answers[path] ?? []));
      });
      const result = await reconcileLearningProviderCourse({
        LEARNING_CREDENTIAL_KEYS: KEY_SECRET, CANVAS_OAUTH_CLIENT_ID: 'canvas-client',
        CANVAS_OAUTH_CLIENT_SECRET: 'made-up-canvas-secret', CANVAS_ALLOWED_ORIGINS: JSON.stringify([base]),
      }, env.DB as AppDb, {
        connectionId: 31050, provider: 'canvas', externalCourseId: '901', trigger: 'manual',
        maxProviderPages: LEARNING_SYNC_RUN_LIMITS.canvasMaxPagesPerAttempt,
      }).then((value) => value.status, (error: { code: string }) => error.code);
      return { result, calls };
    };
    try {
      // Course, enrollments, modules, assignments and quizzes, then one read per assignment.
      expect(await run(16)).toEqual({ result: 'succeeded', calls: 21 });
      expect(await run(17)).toEqual({ result: 'pagination_limit', calls: 21 });
    } finally { vi.unstubAllGlobals(); }
  });

  it('marks a real revoked refresh credential as reconnect-required without retrying', async () => {
    await storeExpiredGoogleCredential();
    const fetcher = vi.fn(async () => new Response(null, { status: 400 }));
    vi.stubGlobal('fetch', fetcher);
    try {
      await expect(reconcileLearningProviderCourse({
        LEARNING_CREDENTIAL_KEYS: KEY_SECRET,
        GOOGLE_CLASSROOM_CLIENT_ID: 'client.apps.googleusercontent.com',
        GOOGLE_CLASSROOM_CLIENT_SECRET: 'private-client-secret',
      }, env.DB as AppDb, {
        connectionId: 31002, provider: 'google_classroom', externalCourseId: 'course-old',
        trigger: 'scheduled', maxProviderPages: LEARNING_SYNC_RUN_LIMITS.googleMaxPagesPerAttempt,
      })).rejects.toMatchObject({ code: 'authentication_required', httpStatus: 400 });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetcher).toHaveBeenCalledOnce();
    expect(await env.DB.prepare(`SELECT status,last_error_code FROM learning_provider_connections
      WHERE id=31002`).first()).toEqual({ status: 'error', last_error_code: 'authentication_required' });
  });
});
