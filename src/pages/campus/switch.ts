import type { APIRoute } from 'astro';
import { rememberCampus, resolveCampusContext } from '../../lib/campusDb';
import { readFormData } from '../../lib/http';

function safeNext(value: FormDataEntryValue | null, requestUrl: string): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return '/';
  try {
    const request = new URL(requestUrl);
    const target = new URL(value, request);
    if (target.origin !== request.origin) return '/';
    return target.pathname + target.search + target.hash;
  } catch {
    return '/';
  }
}

export const POST: APIRoute = async ({ request, locals, cookies, redirect }) => {
  const form = await readFormData(request);
  if (!form) return new Response('Bad Request', { status: 400 });
  const requested = form.get('campus');
  if (typeof requested !== 'string' || !requested.trim()) {
    return new Response('Bad Request', { status: 400 });
  }

  const actor = locals.user;
  const context = await resolveCampusContext(
    locals.rawDb,
    requested,
    actor ? { personId: actor.id, isMasterAdmin: actor.isSuperAdmin } : null,
  );
  if (!context) return new Response(actor ? 'Forbidden' : 'Not Found', { status: actor ? 403 : 404 });

  const value = context.mode === 'all' ? 'all' : context.campus!.slug;
  rememberCampus(cookies, value, request.url);
  return redirect(safeNext(form.get('next'), request.url), 303);
};
