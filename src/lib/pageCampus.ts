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

export const isRead = (method: string): boolean => method === 'GET' || method === 'HEAD' || method === 'OPTIONS';

/** The value a page carries: the campus id, or `all`. */
export const pageCampusOf = (context: Pick<CampusContext, 'mode' | 'campus'>): string =>
  (context.mode === 'all' ? 'all' : String(context.campus!.id));

/** The campus the sending page was opened for, or null when the request does not say. */
export function sentPageCampus(url: URL): string | null {
  const values = url.searchParams.getAll(PAGE_CAMPUS);
  return values.length === 0 ? null : values.length === 1 ? values[0] : '';
}

const escapeHtml = (value: string): string =>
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

/** Add the page's campus while the page streams. The body is never held in memory. */
export function carryPageCampus(response: Response, page: URL, campus: string): Response {
  if (!response.body || !/^text\/html\b/i.test(response.headers.get('content-type') ?? '')) return response;
  return new HTMLRewriter()
    .on('head', {
      element(head) {
        head.append(`<meta name="${PAGE_CAMPUS}" content="${campus}">`, { html: true });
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
  'action', 'op', 'intent', 'next', 'version', 'expectedVersion', 'rev', 'revision', 'stamp', 'request_key', 'visitCode', 'visitTime',
  'back', 'tab', 'scope', 'limit', 'idx', 'dir', 'make', 'find', 'force', 'decision', 'leader', 'provider', 'campus',
  'rule_key', 'template_key', 'image_key', 'poster', 'table_ids', 'pos_open', 'reg_answers', 'logistics_section', 'locale.enabled_form',
]);
const CREDENTIAL = /pass|secret|token|credential|private|(?<!country_)code$|api_?key/i;
const ECHO_MAX_BYTES = 20 * 1024 * 1024;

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
  const entered: string[] = [];
  for (const [name, value] of fields ?? []) {
    if (typeof value !== 'string') again ||= value.size > 0;
    else if (!value.trim() || PAGE_FIELDS.has(name) || PAGE_VALUE.test(name)) continue;
    else if (CREDENTIAL.test(name)) again = true;
    else {
      const rows = Math.min(12, Math.max(1, value.split('\n').length, Math.ceil(value.length / 70)));
      entered.push(`<p><label>${escapeHtml(name)}<br><textarea readonly rows="${rows}" style="box-sizing:border-box;width:100%;font:inherit">\n${escapeHtml(value)}</textarea></label></p>`);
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
<meta name="robots" content="noindex"><title>${escapeHtml(t(lang, 'admin.pageCampus.title'))}</title></head>
<body style="font:1rem/1.6 system-ui,sans-serif;max-width:42rem;margin:3rem auto;padding:0 1rem"> <!-- /* tokens-ok */ this page renders without the token CSS bundle -->
<h1>${escapeHtml(t(lang, 'admin.pageCampus.title'))}</h1>
<p role="alert">${escapeHtml(t(lang, 'admin.pageCampus.body'))}</p>
${now ? `<p>${escapeHtml(t(lang, 'admin.campuses.campus'))}: <strong>${escapeHtml(now)}</strong></p>` : ''}
${again ? `<p>${escapeHtml(t(lang, 'admin.pageCampus.again'))}</p>` : ''}
<p><a href="${escapeHtml(back)}">${escapeHtml(t(lang, 'admin.pageCampus.open'))}</a></p>
${entered.length ? `<h2>${escapeHtml(t(lang, 'admin.pageCampus.entered'))}</h2>\n${entered.join('\n')}` : ''}
</body></html>`, { status: 409, headers: { ...SAFE_HEADERS, 'Content-Type': 'text/html; charset=utf-8' } });
}
