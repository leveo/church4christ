import { loadDict, t } from './i18n';
import { localeMeta, localePath, pathWithoutLocale, pickLocaleFromHeader, type Locale } from './locales';
import type { LocaleSettings } from './localeSettings';
import { applySecurityHeaders } from './securityHeaders';

/** A refusal: a small page for a browser, one word for a script, a calendar program or a server. */
export function refusalPage(request: Request, locale: Locale, title: string, html: string): Response {
  const page = request.headers.get('accept')?.includes('text/html');
  const res = new Response(page ? `<!doctype html>
<html lang="${localeMeta(locale).bcp47}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${title}</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 0 1rem; text-align: center;"> <!-- /* tokens-ok */ same minimal page as forbidden() in the middleware -->
<h1>${title}</h1>${html}
</body></html>` : 'Forbidden', {
    status: 403,
    headers: { 'content-type': `${page ? 'text/html' : 'text/plain'}; charset=utf-8`, 'cache-control': 'no-store' },
  });
  applySecurityHeaders(res.headers);
  // The address may hold a link that still works; the page's own links and forms must not pass it on.
  res.headers.set('referrer-policy', 'strict-origin');
  return res;
}

/**
 * The answer to a change that a same-origin check refused: nothing was saved. A browser that
 * opens a page gets one that says so and what to do; a script or a server gets one word.
 */
export async function blockedSubmission(request: Request, { enabled, default: siteDefault }: LocaleSettings): Promise<Response> {
  const { pathname } = new URL(request.url);
  const { locale: asked } = pathWithoutLocale(pathname);
  const locale = asked && enabled.includes(asked) ? asked
    : pickLocaleFromHeader(request.headers.get('accept-language'), enabled, siteDefault);
  await loadDict(locale);
  const [href, label] = pathname.startsWith('/auth/')
    ? [localePath(locale, '/signin'), t(locale, 'auth.error.retry')]
    : [`/${locale}/`, t(locale, 'site.name')];
  return refusalPage(request, locale, t(locale, 'requestBlocked.title'), `<p>${t(locale, 'requestBlocked.body')}</p><p><a href="${href}">${label}</a></p>`);
}

/**
 * Astro refuses a form of another site before our middleware runs, with a bare line of text.
 * Every answer of our own carries the security headers, so one without them is Astro's.
 */
export function isFrameworkRefusal(request: Request, response: Response): boolean {
  return response.status === 403 && !['GET', 'HEAD', 'OPTIONS'].includes(request.method) && !response.headers.has('x-frame-options');
}
