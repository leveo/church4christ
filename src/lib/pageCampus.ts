// Staff pages save under the campus they were opened for, or not at all. The browser
// remembers one campus for all its tabs, so a page can outlive the selection it shows.
//
// The middleware does both halves, so a page needs no code of its own:
//  - every POST form and the <head> of a staff page carry the page's campus
//    (scripts read it through pageCampusClient.ts);
//  - a change sent to a staff route must carry the campus that is selected now.
// The value only guards against mistakes. It grants nothing: who may do what is decided
// by the session, the campus and the route policy, as without it.
import type { CampusContext } from './campusDb';
import { SAFE_HEADERS, readFormData } from './http';
import { t } from './i18n';
import { localeMeta, pathWithoutLocale, type Locale } from './locales';
import { PAGE_CAMPUS } from './pageCampusClient';

/** Staff routes, without the locale prefix. test/node/pageCampusCoverage.test.ts keeps this complete. */
const STAFF_ROUTES = [
  /^\/admin(?:\/|$)/,
  /^\/api\/planning-center\/(?:connection|sync)\/?$/,
  /^\/serve\/(?:plans|matrix|teams)(?:\/|$)/,
  /^\/planning\//,
  /^\/manage(?:\/|$)/,
  /^\/groups\/[^/]+\/manage\/?$/,
  /^\/attendance\/o\//,
  /^\/profile\/./,
];

export const isStaffRoute = (rest: string): boolean => STAFF_ROUTES.some((route) => route.test(rest));

/** Learning belongs to one campus; the return from a provider's sign-in finds its own. */
export const isLearningSetup = (pathname: string): boolean =>
  /^\/admin\/learning(?:\/|$)/.test(pathname) && !/\/callback\/?$/.test(pathname);

/** Pages that belong to one campus: while only one is active, they use it even under All campuses. */
export const followsSoleCampus = ({ pathname, searchParams }: URL): boolean =>
  pathname.startsWith('/kiosk/') || isLearningSetup(pathname) || /^\/[^/]+\/new-here\/?$/.test(pathname)
  || (/^\/admin\/children\/?$/.test(pathname) && ['events', 'kiosk'].includes(searchParams.get('tab') ?? ''));

/** The emailed attendance link. It names no campus, so the page checks the campus of its group. */
export const isAttendanceLink = (rest: string): boolean => /^\/attendance\/(?!o\/)[^/]+\/?$/.test(rest);

export const isRead = (method: string): boolean => method === 'GET' || method === 'HEAD' || method === 'OPTIONS';

/** The value a page carries: the campus id, or `all`. */
export const pageCampusOf = (context: Pick<CampusContext, 'mode' | 'campus'>): string =>
  (context.mode === 'all' ? 'all' : String(context.campus!.id));

/** The campus the sending page was opened for, or null when the request does not say. */
export function sentPageCampus(url: URL): string | null {
  const values = url.searchParams.getAll(PAGE_CAMPUS);
  return values.length === 0 ? null : values.length === 1 ? values[0] : '';
}

export const escapeHtml = (value: string): string =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/**
 * The form action with the page's campus, or null for a form that is not about the campus
 * of the page (switching campus, signing out). `action` is HTML source, as is the result.
 */
export function campusAction(action: string | null, page: URL, campus: string): string | null {
  const source = action?.trim() || escapeHtml(page.pathname + page.search);
  const [, target, hash] = /^([^#]*)(#.*)?$/s.exec(source)!;
  const [path, query = ''] = target.split(/\?(.*)/s);
  if (path && (!path.startsWith('/') || path.startsWith('//'))) return null;
  if (!isStaffRoute(pathWithoutLocale(path || page.pathname).rest)) return null;
  const kept = query.split(/&(?:amp;)?/).filter((part) => part && !part.startsWith(`${PAGE_CAMPUS}=`));
  return `${path || escapeHtml(page.pathname)}?${[...kept, `${PAGE_CAMPUS}=${campus}`].join('&amp;')}${hash ?? ''}`;
}

// After Back, or in a restored tab, the page is loaded again for the campus that is selected now,
// but the browser puts back what was typed for the earlier one, and even the earlier choice in
// the campus list. Saving would then store it in the wrong campus. So each history entry
// remembers its campus. When that differs, or is unknown, the page is opened afresh in its place,
// which brings back nothing; it stays hidden until then, so that nothing can be saved. With the
// same campus the browser may keep what was typed: that is why the forms do not say
// autocomplete="off", which would also miss fields outside a form.
// A page from the back/forward cache is still the old page, and is refused like any open one.
// test/browser/pageCampus.test.ts runs this in Chrome.
const freshPage = (campus: string): string => `<script>(() => {
  const key = '${PAGE_CAMPUS}', campus = '${campus}', kept = history.state?.[key];
  const type = performance.getEntriesByType('navigation')[0]?.type;
  if (kept === undefined ? type === 'back_forward' || type === 'reload' : kept !== campus) {
    history.replaceState(null, '');
    document.documentElement.style.display = 'none';
    location.replace(location.pathname + location.search);
    return;
  }
  const keep = () => { if (history.state?.[key] !== campus) history.replaceState({ ...history.state, [key]: campus }, ''); };
  keep();
  addEventListener('hashchange', keep);
})();</script>`;

/** Add the page's campus while the page streams. The body is never held in memory. */
export function carryPageCampus(response: Response, page: URL, campus: string): Response {
  if (!response.body || !/^text\/html\b/i.test(response.headers.get('content-type') ?? '')) return response;
  return new HTMLRewriter()
    .on('head', {
      element(head) {
        head.append(`<meta name="${PAGE_CAMPUS}" content="${campus}">${freshPage(campus)}`, { html: true });
      },
    })
    .on('form', {
      element(form) {
        if (form.getAttribute('method')?.toLowerCase() !== 'post') return;
        const action = campusAction(form.getAttribute('action'), page, campus);
        if (action !== null) form.setAttribute('action', action);
      },
    })
    .transform(response);
}

// Shown again so it can be copied: whatever a person may have entered. Not shown: values a
// page adds itself, and anything that looks like a credential, such as a pickup or pledge
// code. Settings have a dot in their name and are typed, such as the tax number `giving.tax_id`.
// test/node/pageCampusCoverage.test.ts names every hidden field that is missing here.
const PAGE_VALUE = /^_|^(?:[^.]*_)?id$|Id$|_created$/;
const PAGE_FIELDS = new Set([
  'action', 'op', 'intent', 'next', 'version', 'expectedVersion', 'rev', 'revision', 'stamp', 'request_key', 'card', 'visitCode', 'visitTime', 'profile', 'profile_state', 'invitation', 'household_shown',
  'back', 'tab', 'scope', 'limit', 'idx', 'dir', 'make', 'find', 'force', 'decision', 'leader', 'provider', 'campus',
  'rule_key', 'template_key', 'image_key', 'poster', 'table_ids', 'pos_open', 'participant', 'reg_answers', 'logistics_section', 'locale.enabled_form', 'link_version', 'courses_page',
]);
const CREDENTIAL = /pass|secret|token|credential|private|(?<!country_)code$|api_?key/i;
// Numbers of other records that a person types, not the page.
const TYPED_IDS = new Set(['assignee_person_id', 'target_person_id', 'sessionId']);
const ECHO_MAX_BYTES = 20 * 1024 * 1024;
/** What is shown stays below twice what was sent plus this, and below the maximum. */
const SHOWN_EXTRA = 64 * 1024;
const SHOWN_MAX = 2 * 1024 * 1024;

/** Nothing was saved. Say so, and give back what was entered. */
export async function pageCampusChanged(
  request: Request,
  lang: Locale,
  selected: Pick<CampusContext, 'mode' | 'campus'> | null,
): Promise<Response> {
  const message = `${t(lang, 'admin.pageCampus.title')} ${t(lang, 'admin.pageCampus.body')}`;
  const accept = request.headers.get('accept') ?? '';
  const type = request.headers.get('content-type') ?? '';
  if (request.headers.get('sec-fetch-dest') === 'empty' || /application\/json/i.test(`${accept} ${type}`)) {
    return Response.json({ ok: false, error: message, code: 'campus_changed' }, { status: 409, headers: SAFE_HEADERS });
  }

  const fields = Number(request.headers.get('content-length') ?? 0) > ECHO_MAX_BYTES ? null : await readFormData(request);
  let again = fields === null;
  let cut = fields === null;
  const entered: string[] = [];
  const sent = [...fields ?? []];
  let room = Math.min(SHOWN_MAX, SHOWN_EXTRA
    + 2 * sent.reduce((sum, [name, value]) => sum + name.length + (typeof value === 'string' ? value.length : 0), 0));
  for (const [name, value] of sent) {
    if (typeof value !== 'string') again ||= value.size > 0;
    else if (!value.trim() || PAGE_FIELDS.has(name) || (PAGE_VALUE.test(name) && !TYPED_IDS.has(name))) continue;
    else if (CREDENTIAL.test(name)) again = true;
    else {
      const rows = Math.min(12, Math.max(1, value.split('\n').length, Math.ceil(value.length / 70)));
      const shown = `<p><label>${escapeHtml(name)}<br><textarea readonly rows="${rows}">\n${escapeHtml(value)}</textarea></label></p>`;
      if (shown.length > room) cut = true;
      else {
        room -= shown.length;
        entered.push(shown);
      }
    }
  }

  // Back to the page the form was on, under the campus that is selected now.
  let back = '/admin';
  try {
    const from = new URL(request.headers.get('referer') ?? '');
    if (from.origin === new URL(request.url).origin && isStaffRoute(pathWithoutLocale(from.pathname).rest)) {
      from.searchParams.delete(PAGE_CAMPUS);
      from.searchParams.delete('campus');
      back = from.pathname + from.search;
    }
  } catch { /* no usable referrer */ }

  const now = selected && (selected.mode === 'all' ? t(lang, 'admin.campuses.all') : selected.campus?.name);
  return new Response(`<!doctype html>
<html lang="${localeMeta(lang).bcp47}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(t(lang, 'admin.pageCampus.title'))}</title>
<style>textarea{box-sizing:border-box;width:100%;font:inherit}</style></head>
<body style="font:1rem/1.6 system-ui,sans-serif;max-width:42rem;margin:3rem auto;padding:0 1rem"> <!-- /* tokens-ok */ this page renders without the token CSS bundle -->
<h1>${escapeHtml(t(lang, 'admin.pageCampus.title'))}</h1>
<p role="alert">${escapeHtml(t(lang, 'admin.pageCampus.body'))}</p>
${now ? `<p>${escapeHtml(t(lang, 'admin.campuses.campus'))}: <strong>${escapeHtml(now)}</strong></p>` : ''}
${cut ? `<p>${escapeHtml(t(lang, 'admin.pageCampus.cut'))}</p>` : ''}
${again ? `<p>${escapeHtml(t(lang, 'admin.pageCampus.again'))}</p>` : ''}
<p><a href="${escapeHtml(back)}">${escapeHtml(t(lang, 'admin.pageCampus.open'))}</a></p>
<p><a href="/admin">${escapeHtml(t(lang, 'admin.pageCampus.switch'))}</a></p>
<p>${escapeHtml(t(lang, 'admin.pageCampus.shared'))}</p>
${entered.length ? `<h2>${escapeHtml(t(lang, 'admin.pageCampus.entered'))}</h2>\n${entered.join('\n')}` : ''}
</body></html>`, { status: 409, headers: { ...SAFE_HEADERS, 'Content-Type': 'text/html; charset=utf-8' } });
}
