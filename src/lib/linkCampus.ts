// Links in emails are opened in any browser: signed out, signed in as somebody else, or with
// another campus selected. So such a link must lead to its own campus, whatever the browser remembers.
import type { AppDb } from './appDb';
import { isAttendanceLink } from './pageCampus';

/** The `campus` of a link to a record of this campus; null while there is only one campus. */
export async function linkCampus(db: AppDb, campusId: number): Promise<string | null> {
  return db
    .prepare('SELECT slug FROM campuses c WHERE c.id = ?1 AND EXISTS (SELECT 1 FROM campuses o WHERE o.id <> ?1)')
    .bind(campusId)
    .first<string>('slug');
}

/** The address with its campus, before any `#` part. */
export function withCampus(address: string, campus: string | null): string {
  if (!campus) return address;
  const [, target, hash] = /^([^#]*)(#.*)?$/s.exec(address)!;
  return `${target}${target.includes('?') ? '&' : '?'}campus=${encodeURIComponent(campus)}${hash ?? ''}`;
}

/** The code in the address decides everything, also the campus (paths without the language). */
const CODE_LINK = /^\/(?:respond|recovery-veto)\/[^/]+\/?$/;
/** Open to everybody, and the address names the campus. */
const NAMED_LINK = /^\/(?:auth\/(?:invite\/)?[^/]+|cal\/[^/]+|register\/qr\/[^/]+\/[^/]+|(?:api\/)?register\/manage|signin|signup|recover|serve\/apply|pledge\/[^/]+)\/?$/;

/** An invitation whose campus is closed or unknown gets the same page as every other one that does not work. */
export const isInvitationLink = (rest: string): boolean => /^\/auth\/invite\/[^/]+\/?$/.test(rest);

/** Signing out and choosing another campus: the way out when the remembered campus is refused. */
export const isCampusExit = (pathname: string, method: string): boolean =>
  method === 'POST' && /^\/(?:signout|campus\/switch)\/?$/.test(pathname);

/**
 * For a link that needs no session: the campus with which to open it signed out when the browser's
 * own choice, or the person signed in there, has no access. `{ slug: null }` is the default campus,
 * which then only frames the page. Null for every other page, which stays refused. The church can
 * choose to refuse a link that names its campus (lib/campusLinkRule); `always` links open anyway.
 */
export function signedOutCampus(rest: string, named: string | null): { slug: string | null; always: boolean } | null {
  if (CODE_LINK.test(rest) || isAttendanceLink(rest)) return { slug: null, always: true };
  return named !== null && NAMED_LINK.test(rest) ? { slug: named, always: false } : null;
}
