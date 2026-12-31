// Shared request helpers for the built-worker e2e suites. ORIGIN matches the
// wrangler.e2e.jsonc APP_ORIGIN, so a POST carrying `origin: ORIGIN` is treated
// as same-origin by the middleware's CSRF guard (which compares the Origin
// header to the request URL's origin). `redirect: 'manual'` keeps 302/303
// visible instead of being followed.
import { env, SELF } from 'cloudflare:test';
import { CAMPUS_COOKIE, resolveCampusContext } from '../../src/lib/campusDb';
import { loadSessionPerson } from '../../src/lib/currentUser';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { pathWithoutLocale } from '../../src/lib/locales';
import { followsSoleCampus, isRead, isStaffRoute, pageCampusOf } from '../../src/lib/pageCampus';
import { PAGE_CAMPUS } from '../../src/lib/pageCampusClient';
import { SESSION_COOKIE, verifySession } from '../../src/lib/session';

export const ORIGIN = 'https://church.example';

export function get(path: string, headers: Record<string, string> = {}): Promise<Response> {
  return SELF.fetch(`${ORIGIN}${path}`, { headers, redirect: 'manual' });
}

/**
 * Send a request the way a page opened just before would. A staff page adds its campus to
 * every change, so add the one this session has selected, unless the URL already says.
 */
export async function send(target: string, init: RequestInit = {}): Promise<Response> {
  const url = new URL(target);
  if (isRead(init.method ?? 'GET') || url.searchParams.has(PAGE_CAMPUS) || !isStaffRoute(pathWithoutLocale(url.pathname).rest)) {
    return SELF.fetch(target, init);
  }
  const cookies = new Map((new Headers(init.headers).get('cookie') ?? '').split(/;\s*/).map((pair) => {
    const at = pair.indexOf('=');
    return [pair.slice(0, at), pair.slice(at + 1)] as const;
  }));
  const claims = await verifySession((env as unknown as { SESSION_SECRET: string }).SESSION_SECRET, cookies.get(SESSION_COOKIE) ?? '');
  if (!claims) return SELF.fetch(target, init);
  const { db, end } = openDb(env as unknown as DbEnv);
  try {
    const person = await loadSessionPerson(db, claims.personId, claims.epoch);
    const actor = person && { personId: person.id, isMasterAdmin: person.isSuperAdmin };
    const selected = url.searchParams.get('campus') ?? cookies.get(CAMPUS_COOKIE) ?? null;
    let context = actor && await resolveCampusContext(db, selected, actor);
    if (context?.mode === 'all' && followsSoleCampus(url)) {
      const { results } = await db.prepare('SELECT slug FROM campuses WHERE active = 1 LIMIT 2').all<{ slug: string }>();
      if (results.length === 1) context = await resolveCampusContext(db, results[0].slug, actor);
    }
    if (context) url.searchParams.set(PAGE_CAMPUS, pageCampusOf(context));
  } finally {
    await end();
  }
  return SELF.fetch(url.toString(), init);
}

/**
 * Submit a form the way a browser does from `page`. Browsers send `Origin: null` with a
 * page's own form when its Referrer-Policy is `no-referrer` (Fetch standard, "append a
 * request Origin header"), so a test that always sends the real origin misses that.
 */
export function submitFrom(page: Response, path: string, body = '', headers: Record<string, string> = {}): Promise<Response> {
  return post(path, body, {
    accept: 'text/html,application/xhtml+xml',
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'navigate',
    origin: page.headers.get('referrer-policy') === 'no-referrer' ? 'null' : ORIGIN,
    ...headers,
  });
}

export function post(
  path: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return send(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: ORIGIN,
      ...headers,
    },
    body,
    redirect: 'manual',
  });
}

/** First cookie name=value pair from a Set-Cookie header (drops the attributes). */
export function cookiePair(setCookie: string | null): string {
  return (setCookie ?? '').split(';')[0];
}

/**
 * The 'YYYY-MM-DD' the seed's date('now','weekday 0', ...) expressions resolve
 * to, computed in JS so date-anchored e2e assertions track the relative seed on
 * any day. `offsetWeeks` shifts by whole weeks (0 = the first upcoming Sunday,
 * +1 = next Sunday, -1 = last Sunday), mirroring the seed's '+7 days' steps.
 *
 * Sunday semantics match SQLite's 'weekday 0': advance to the next Sunday, or
 * stay put when today is already Sunday. Computed in UTC — the exact basis of
 * SQLite date('now') — so this helper and the seed always agree, with no
 * timezone-boundary drift (a Chicago-based today could disagree with the seed's
 * UTC date across the few late-evening hours the two calendars differ).
 */
export function sunday(offsetWeeks = 0): string {
  const now = new Date();
  const daysToSunday = (7 - now.getUTCDay()) % 7; // 0 when today is Sunday
  const d = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + daysToSunday + offsetWeeks * 7),
  );
  return d.toISOString().slice(0, 10);
}

/** `sunday(offsetWeeks)` as the compact iCal date 'YYYYMMDD' (for DTSTART). */
export function icalDate(offsetWeeks = 0): string {
  return sunday(offsetWeeks).replace(/-/g, '');
}
