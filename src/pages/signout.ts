import type { APIRoute } from 'astro';
import { CAMPUS_COOKIE, rememberCampus } from '../lib/campusDb';
import { clearSessionCookie } from '../lib/session';
import { pathWithoutLocale, type Locale } from '../lib/locales';
import { userLocale } from '../lib/localeSettings';

// Locale-free POST endpoint. Bumping session_epoch invalidates EVERY outstanding
// JWT for this person (all devices), then we clear the cookie on this one and
// send the user back to a localized home.

/** Best-effort locale from the referring page so signout lands in the same UI language. */
function localeFromReferer(referer: string | null): Locale | null {
  if (!referer) return null;
  try {
    return pathWithoutLocale(new URL(referer).pathname).locale;
  } catch {
    return null;
  }
}

export const POST: APIRoute = async ({ request, locals, cookies }) => {
  const userId = locals.user?.id;
  if (userId) {
    try {
      // Unscoped: a super administrator may sign out in a campus without being a member there.
      await locals.rawDb
        .prepare(`UPDATE people SET session_epoch = session_epoch + 1 WHERE id = ?`)
        .bind(userId)
        .run();
    } catch (e) {
      console.error('session epoch bump failed', e);
    }
  }
  // A referrer without a language (an admin page, or none sent): the person's, else the site default.
  const locale = localeFromReferer(request.headers.get('referer')) ?? userLocale(locals.user?.lang, locals.locales);
  // The selected campus stays, so that signing in again leads back to it. One that was refused
  // to this person gives way to their own, and All campuses needs a sign-in.
  const remembered = cookies.get(CAMPUS_COOKIE)?.value;
  if (remembered && remembered !== locals.campus?.slug) {
    if (locals.user && locals.campus) rememberCampus(cookies, locals.campus.slug, request.url);
    else cookies.delete(CAMPUS_COOKIE, { path: '/' });
  }
  return new Response(null, {
    status: 303,
    headers: {
      location: `/${locale}/`,
      'set-cookie': clearSessionCookie(import.meta.env.PROD),
    },
  });
};

export const GET: APIRoute = () =>
  new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST' } });
