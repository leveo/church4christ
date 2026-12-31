import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { hasAreaAccess } from '../../../lib/adminAreas';
import type { AppDb } from '../../../lib/appDb';
import { hasSameOriginProvenance } from '../../../lib/csrf';
import { openDb } from '../../../lib/dbProvider';
import {
  LEARNING_SYNC_RUN_LIMITS,
  listLearningSyncTargets,
  reconcileLearningSyncTarget,
  type LearningSynchronizationEnv,
} from '../../../lib/learningSyncOrchestration';
import { learningCoursesPage } from '../../../lib/learningAdminForm';
import { LEARNING_LIMITS } from '../../../lib/learningModel';
import { SAFE_HEADERS } from '../../../lib/http';

export const prerender = false;

const MAX_BODY_BYTES = 16 * 1_024;

interface ManualSyncDeps {
  readonly startBackgroundSync: (input: {
    readonly courseId: number;
    readonly trigger: 'manual';
  }) => Promise<void>;
  /** Resolves the course through the request's own database before background work starts. */
  readonly courseAvailable?: (db: AppDb, courseId: number) => Promise<boolean>;
}

const runtimeEnv = env as unknown as LearningSynchronizationEnv;
const DEFAULT_DEPS: ManualSyncDeps = Object.freeze({
  courseAvailable: async (db: AppDb, courseId: number) => (
    (await listLearningSyncTargets(db, { courseId, limit: 1 })).length === 1
  ),
  startBackgroundSync: async ({ courseId, trigger }: { readonly courseId: number; readonly trigger: 'manual' }) => {
    const { db, end } = openDb(runtimeEnv);
    try {
      const targets = await listLearningSyncTargets(db, { courseId, limit: 1 });
      const target = targets[0];
      if (!target) return;
      await reconcileLearningSyncTarget(runtimeEnv, db, {
        ...target,
        trigger,
        maxProviderPages: target.provider === 'google_classroom'
          ? LEARNING_SYNC_RUN_LIMITS.googleMaxPagesPerAttempt
          : LEARNING_SYNC_RUN_LIMITS.canvasMaxPagesPerAttempt,
      });
    } finally {
      await end();
    }
  },
});

function redirect(kind: 'saved' | 'error', code: string, coursesPage = 1): Response {
  return new Response(null, {
    status: 303,
    headers: { ...SAFE_HEADERS, Location: `/admin/learning?${kind}=${encodeURIComponent(code)}${
      coursesPage > 1 ? `&courses_page=${coursesPage}` : ''}` },
  });
}

interface SyncForm { readonly courseId: number; readonly coursesPage: number }

async function readSyncForm(request: Request): Promise<SyncForm | 'too_large' | null> {
  const contentType = request.headers.get('content-type') ?? '';
  if (!/^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8\s*)?$/iu.test(contentType)) return null;
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    if (!/^\d+$/u.test(declared)) return null;
    const length = Number(declared);
    if (!Number.isSafeInteger(length)) return null;
    if (length > MAX_BODY_BYTES) return 'too_large';
  }
  const body = request.body;
  if (!body) return null;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_BODY_BYTES) {
        try { await reader.cancel(); } catch { /* best effort */ }
        return 'too_large';
      }
      chunks.push(part.value);
    }
  } catch { return null; }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let encoded: string;
  try { encoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
  if (/%(?![0-9a-f]{2})/iu.test(encoded)) return null;
  const entries = [...new URLSearchParams(encoded)];
  // The page of the class list is only sent from a later page, so that staff return to it.
  if (entries[0]?.[0] !== 'course_id' || entries.length > 2
    || (entries.length === 2 && entries[1][0] !== 'courses_page')) return null;
  const value = entries[0][1];
  if (!/^[1-9]\d*$/u.test(value)) return null;
  const courseId = Number(value);
  return Number.isInteger(courseId) && courseId <= LEARNING_LIMITS.databaseInteger
    ? { courseId, coursesPage: learningCoursesPage(entries[1]?.[1]) } : null;
}

export function createLearningManualSyncHandler(
  dependencies: ManualSyncDeps = DEFAULT_DEPS,
): APIRoute {
  return async ({ request, locals }) => {
    if (!locals.modules.has('learning')) return new Response(null, { status: 404, headers: SAFE_HEADERS });
    if (!hasAreaAccess(locals.user, 'learning')) return new Response(null, { status: 403, headers: SAFE_HEADERS });
    if (request.method !== 'POST') return new Response(null, {
      status: 405, headers: { ...SAFE_HEADERS, Allow: 'POST' },
    });
    if (!hasSameOriginProvenance(request)) return new Response(null, { status: 403, headers: SAFE_HEADERS });
    const form = await readSyncForm(request);
    if (form === 'too_large') return new Response(null, { status: 413, headers: SAFE_HEADERS });
    if (form === null) return redirect('error', 'sync_invalid');
    const { courseId, coursesPage } = form;
    if (dependencies.courseAvailable && !await dependencies.courseAvailable(locals.db, courseId)) {
      return redirect('error', 'sync_invalid', coursesPage);
    }
    const waitUntil = locals.cfContext?.waitUntil?.bind(locals.cfContext);
    if (!waitUntil) return redirect('error', 'sync_unavailable', coursesPage);
    const background = dependencies.startBackgroundSync({ courseId, trigger: 'manual' }).catch(() => {
      console.warn(JSON.stringify({ event: 'learning_sync_background_failed', trigger: 'manual' }));
    });
    try { waitUntil(background); } catch {
      void background;
      return redirect('error', 'sync_unavailable', coursesPage);
    }
    return redirect('saved', 'sync_started', coursesPage);
  };
}

export const POST: APIRoute = createLearningManualSyncHandler();
export const ALL: APIRoute = async () => new Response(null, {
  status: 405, headers: { ...SAFE_HEADERS, Allow: 'POST' },
});
