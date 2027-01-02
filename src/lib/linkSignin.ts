// The answer after the button behind an emailed link has signed somebody in: a sign-in link or an invitation.
import type { APIContext } from 'astro';
import type { CampusRow } from './campusDb';
import { CAMPUS_COOKIE, rememberCampus, resolveCampusContext } from './campusDb';
import { loadSessionUser } from './currentUser';
import { getPersonById } from './db';
import { linkCampus, withCampus } from './linkCampus';
import { userLocale } from './localeSettings';
import { getEnabledModules } from './modules';
import { mintSession, sessionCookie } from './session';

/** `campus` is the one that the link names, or null for an old link without one. Null when the person cannot be signed in. */
export async function linkSigninResponse(
  { locals, cookies, request }: Pick<APIContext, 'locals' | 'cookies' | 'request'>,
  secret: string | undefined,
  signin: Readonly<{ personId: number; sessionEpoch: number; campus: Pick<CampusRow, 'id' | 'slug'> | null }>,
): Promise<Response | null> {
  if (!secret) return null;
  const db = locals.rawDb; const { campus, sessionEpoch } = signin;
  const person = await getPersonById(db, signin.personId);
  if (!person || person.active !== 1) return null;
  const user = await loadSessionUser(db, person.id, sessionEpoch);
  if (!user) return null;
  const named = campus ? await linkCampus(db, campus.id) : null;
  // The pages after the first one go by the remembered campus. Keep one that this person may open, and
  // otherwise remember that of the link. Without any, super administrators start under All campuses.
  const remembered = cookies.get(CAMPUS_COOKIE)?.value;
  if (campus && (remembered
    ? !await resolveCampusContext(db, remembered, { personId: person.id, isMasterAdmin: user.isSuperAdmin })
    : named !== null && !user.isSuperAdmin)) {
    rememberCampus(cookies, campus.slug, request.url);
  }
  const jwt = await mintSession(secret, {
    id: person.id,
    sessionEpoch,
  }, { authMethod: 'magic_link' });
  const target = userLocale(user.lang, locals.locales);
  const modules = locals.modules ?? (await getEnabledModules(locals.db, locals.dbBackend));
  const landing = modules.has('portal') ? 'my/opportunities' : modules.has('serve') ? 'my' : 'profile';
  return new Response(null, {
    status: 303,
    headers: {
      // The browser may have another campus selected, or none.
      location: withCampus(`/${target}/${landing}`, named),
      'set-cookie': sessionCookie(jwt, import.meta.env.PROD),
    },
  });
}
