import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { hasAreaAccess } from '../../../lib/adminAreas';
import { hasSameOriginProvenance } from '../../../lib/csrf';
import { SAFE_HEADERS } from '../../../lib/http';
import {
  hasExactFields,
  learningFormExternalId,
  learningFormId,
  readLearningAdminForm,
} from '../../../lib/learningAdminForm';
import { LearningIdentityConflictError, linkLearningIdentity } from '../../../lib/learningDb';
import { openLearningRoster } from '../../../lib/learningParticipants';
import type { LearningRosterParticipant } from '../../../lib/learningRoster';
import { getLearningStaffCourse, unlinkLearningIdentity } from '../../../lib/learningStaffDb';
import type { LearningSynchronizationEnv } from '../../../lib/learningSyncOrchestration';

export const prerender = false;

function redirect(courseId: number | null, kind: 'saved' | 'error', code: string): Response {
  const Location = courseId === null
    ? '/admin/learning?error=participants_unavailable'
    : `/admin/learning/participants?course_id=${courseId}&${kind}=${code}`;
  return new Response(null, { status: 303, headers: { ...SAFE_HEADERS, Location } });
}

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.modules.has('learning')) return new Response(null, { status: 404, headers: SAFE_HEADERS });
  const user = locals.user;
  if (!hasAreaAccess(user, 'learning')) return new Response(null, { status: 403, headers: SAFE_HEADERS });
  if (!hasSameOriginProvenance(request)) return new Response(null, { status: 403, headers: SAFE_HEADERS });
  const form = await readLearningAdminForm(request);
  const courseId = learningFormId(form?.get('course_id'));
  if (form === null || courseId === null) return redirect(null, 'error', 'failed');
  // The scoped database makes another campus's course indistinguishable from a missing one.
  const course = await getLearningStaffCourse(locals.db, courseId);
  if (course === null) return redirect(null, 'error', 'failed');

  if (form.get('action') === 'unlink' && hasExactFields(form, [
    'action', 'course_id', 'identity_link_id', 'external_user_id', 'person_id', 'link_version',
  ])) {
    const identityLinkId = learningFormId(form.get('identity_link_id'));
    const account = learningFormExternalId(form.get('external_user_id'));
    const linkedPersonId = learningFormId(form.get('person_id'));
    const version = form.get('link_version') === '0' ? 0 : learningFormId(form.get('link_version'));
    if (identityLinkId === null || account === null || linkedPersonId === null || version === null) {
      return redirect(courseId, 'error', 'failed');
    }
    try {
      const removed = await unlinkLearningIdentity(locals.db, {
        connectionId: course.connectionId, identityLinkId, externalUserId: account, personId: linkedPersonId, version,
        actorPersonId: user!.id,
      });
      // The page was opened before somebody else unlinked or linked again.
      return removed === null ? redirect(courseId, 'error', 'changed') : redirect(courseId, 'saved', 'unlinked');
    } catch { return redirect(courseId, 'error', 'failed'); }
  }

  if (form.get('action') !== 'link'
    || !hasExactFields(form, ['action', 'course_id', 'external_user_id', 'person_id'])) {
    return redirect(courseId, 'error', 'failed');
  }
  const externalUserId = learningFormExternalId(form.get('external_user_id'));
  const personId = learningFormId(form.get('person_id'));
  if (externalUserId === null || personId === null) return redirect(courseId, 'error', 'failed');
  let participant: LearningRosterParticipant | null;
  try {
    const roster = await openLearningRoster(locals.db, env as unknown as LearningSynchronizationEnv, course);
    participant = await roster.find(externalUserId);
  } catch { return redirect(courseId, 'error', 'roster'); }
  if (participant === null) return redirect(courseId, 'error', 'participant');
  try {
    await linkLearningIdentity(locals.db, {
      connectionId: course.connectionId, provider: course.provider, externalUserId, personId, actorPersonId: user!.id,
    });
    return redirect(courseId, 'saved', 'linked');
  } catch (error) {
    return redirect(courseId, 'error', error instanceof LearningIdentityConflictError ? 'conflict' : 'person');
  }
};

export const ALL: APIRoute = async () => new Response(null, {
  status: 405, headers: { ...SAFE_HEADERS, Allow: 'POST' },
});
