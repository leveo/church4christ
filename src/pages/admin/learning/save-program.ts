import type { APIRoute } from 'astro';
import { hasAreaAccess } from '../../../lib/adminAreas';
import { hasSameOriginProvenance } from '../../../lib/csrf';
import { SAFE_HEADERS } from '../../../lib/http';
import { hasExactFields, learningFormId, readLearningAdminForm } from '../../../lib/learningAdminForm';
import {
  createLearningStaffProgram,
  learningProgramName,
  learningProgramNameTooLong,
  renameLearningProgram,
  setLearningProgramStatus,
} from '../../../lib/learningStaffDb';

export const prerender = false;

function redirect(kind: 'saved' | 'error', code: string): Response {
  return new Response(null, {
    status: 303, headers: { ...SAFE_HEADERS, Location: `/admin/learning/programs?${kind}=${code}` },
  });
}

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.modules.has('learning')) return new Response(null, { status: 404, headers: SAFE_HEADERS });
  const user = locals.user;
  if (!hasAreaAccess(user, 'learning')) return new Response(null, { status: 403, headers: SAFE_HEADERS });
  if (!hasSameOriginProvenance(request)) return new Response(null, { status: 403, headers: SAFE_HEADERS });
  const form = await readLearningAdminForm(request);
  if (form === null) return redirect('error', 'failed');
  const action = form.get('action');
  const displayName = learningProgramName(form.get('display_name') ?? null);
  const nameProblem = learningProgramNameTooLong(form.get('display_name') ?? '') ? 'name_long' : 'name';
  const programId = learningFormId(form.get('program_id'));
  const actorPersonId = user!.id;
  try {
    if (action === 'create' && hasExactFields(form, ['action', 'display_name'])) {
      if (displayName === null) return redirect('error', nameProblem);
      await createLearningStaffProgram(locals.db, { displayName, actorPersonId });
      return redirect('saved', 'program');
    }
    if (programId === null) return redirect('error', 'failed');
    if (action === 'rename' && hasExactFields(form, ['action', 'program_id', 'display_name'])) {
      if (displayName === null) return redirect('error', nameProblem);
      const renamed = await renameLearningProgram(locals.db, { programId, displayName, actorPersonId });
      return renamed ? redirect('saved', 'program') : redirect('error', 'failed');
    }
    if ((action === 'archive' || action === 'restore') && hasExactFields(form, ['action', 'program_id'])) {
      const changed = await setLearningProgramStatus(locals.db, {
        programId, status: action === 'archive' ? 'archived' : 'active', actorPersonId,
      });
      return changed ? redirect('saved', 'program') : redirect('error', 'failed');
    }
  } catch { /* one opaque outcome: the page asks staff to refresh and try again */ }
  return redirect('error', 'failed');
};

export const ALL: APIRoute = async () => new Response(null, {
  status: 405, headers: { ...SAFE_HEADERS, Allow: 'POST' },
});
