import { defineMiddleware } from 'astro:middleware';
import { env } from 'cloudflare:workers';
import {
  DEFAULT_LOCALE,
  LOCALE_COOKIE,
  SUPPORTED_LOCALES,
  localeCookieValue,
  localeMeta,
  localePath,
  negotiateLocale,
  parseLocale,
  pathWithoutLocale,
  servedLocale,
} from './lib/locales';
import { LEGACY_LOCALE_SETTINGS, getLocaleSettings, userLocale, type LocaleSettings } from './lib/localeSettings';
import { settlePortugueseSplit } from './lib/portugueseSplit';
import { kioskFailure } from './lib/kioskToken';
import { loadDict } from './lib/i18n';
import { sameOriginTarget } from './lib/safeRedirect';
import { getActiveTheme, THEME_DEFAULT } from './lib/theme';
import {
  MODULE_KEYS,
  filterByBackend,
  getEnabledModules,
  getModuleWindows,
  isPublicModulePath,
  moduleForPath,
  publicModuleSet,
} from './lib/modules';
import { todayInTz } from './lib/dates';
import { applySecurityHeaders } from './lib/securityHeaders';
import { SESSION_COOKIE, verifySession } from './lib/session';
import { loadSessionPerson, loadSessionUserByEmail, type SessionPerson } from './lib/currentUser';
import { canAccess, classifyRoute, regEventStaffGate } from './lib/routePolicy';
import { adminAreaForPath, hasAreaAccess } from './lib/adminAreas';
import { requireRegRole } from './lib/regAccess';
import { blockedSubmission } from './lib/blockedSubmission';
import { hasValidMutationProvenance } from './lib/csrf';
import { assertRowLockSupport } from './lib/appDb';
import { openDb, type DbEnv } from './lib/dbProvider';
import {
  CAMPUS_COOKIE,
  listCampusesForUser,
  narrowCampusModules,
  resolveCampusContext,
} from './lib/campusDb';
import { applyCampusContextToUser } from './lib/campusAuth';
import { scopeDatabase } from './lib/campusScope';
import { getCampusLinkRule, refusedCampus } from './lib/campusLinkRule';
import { isCampusExit, isInvitationLink, signedOutCampus, withCampus } from './lib/linkCampus';
import { createSiteShellReader } from './lib/siteShell';
import {
  carryPageCampus,
  followsSoleCampus,
  isLearningSetup,
  isRead,
  isAttendanceLink,
  isStaffRoute,
  pageCampusChanged,
  pageCampusOf,
  sentPageCampus,
} from './lib/pageCampus';

// Baseline security headers (spec §14) live in ./lib/securityHeaders; the route
// authorization policy lives in ./lib/routePolicy (both dependency-free +
// unit-tested). Static assets are served by the ASSETS binding before middleware
// runs; the isAsset guard below is a dev-time safety net.

// SESSION_SECRET and AUTH_DEV_BYPASS_EMAIL are runtime secrets/vars that
// `wrangler types` cannot see (they're not in wrangler.jsonc), so read them off
// the Worker env with a cast — same technique as the reference stack's middleware.
type AuthEnv = { SESSION_SECRET?: string; AUTH_DEV_BYPASS_EMAIL?: string };

/** Minimal 403 page. Deliberately unstyled this slice; visual polish lands later.
 *  Hardened like every other response: baseline security headers + no-store
 *  (this branch can be reached with a user attached — insufficient role). */
function forbidden(locale: string): Response {
  const html = `<!doctype html>
<html lang="${localeMeta(locale).bcp47}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>403 Forbidden</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 0 1rem; text-align: center;"> <!-- /* tokens-ok */ intentional system-font fallback: this minimal 403 renders without the token CSS bundle -->
<h1>403</h1><p>You do not have access to this page.</p><p><a href="/${locale}/">Home</a></p>
</body></html>`;
  const res = new Response(html, {
    status: 403,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
  applySecurityHeaders(res.headers);
  return res;
}

/**
 * Reject a non-canonical locale on private Learning routes before opening the
 * database or reading a session. Use the request URL's raw pathname so
 * percent-encoded locale aliases cannot normalize into a supported locale.
 */
function hasInvalidLearningLocale(rawPathname: string): boolean {
  const match = rawPathname.match(/^\/([^/]+)\/learn(?:\/[^/]+)?\/?$/);
  return match !== null && parseLocale(match[1]) === null;
}

function badRequest(): Response {
  const res = new Response('Bad Request', {
    status: 400,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
  applySecurityHeaders(res.headers);
  return res;
}

function opaqueNotFound(): Response {
  const res = new Response('Not Found', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
  applySecurityHeaders(res.headers);
  return res;
}

/** A download from src/pages/media/[...key].ts, the one route that needs nothing per request. */
function isPublicMediaRead(pathname: string, method: string): boolean {
  return pathname.startsWith('/media/') && (method === 'GET' || method === 'HEAD');
}

const handleRequest = (async (context, next) => {
  const { pathname } = context.url;

  if (hasInvalidLearningLocale(new URL(context.request.url).pathname)) {
    return opaqueNotFound();
  }

  // Locale comes from the leading path segment when it is a known locale;
  // otherwise fall back to the default so unmatched paths still 404 in a real
  // locale. `rest` is the locale-stripped path the route policy classifies.
  const { locale, rest } = pathWithoutLocale(pathname);
  context.locals.locale = locale ?? DEFAULT_LOCALE;
  // Every dictionary ships with the worker, so a kiosk keeps the language in its
  // link while the saved settings are unavailable.
  const fallbackLocales: LocaleSettings = pathname.startsWith('/kiosk/')
    ? { enabled: SUPPORTED_LOCALES, default: DEFAULT_LOCALE }
    : LEGACY_LOCALE_SETTINGS;
  context.locals.locales = fallbackLocales;
  context.locals.user = null;
  context.locals.assurance = null;
  context.locals.theme = THEME_DEFAULT;

  // An uploaded file is the same bytes for everyone who asks: the route serves only
  // `uploads/` keys from object storage and reads neither the session, the campus nor
  // the database. So a download opens no database and runs none of the work below.
  if (isPublicMediaRead(pathname, context.request.method)) {
    const res = await next();
    applySecurityHeaders(res.headers);
    return res;
  }

  // Per-request database seam. openDb is a zero-copy passthrough on the D1
  // default (env.DB IS the AppDb) and cannot throw when DB is bound, so it runs
  // OUTSIDE the fail-safe try/catch blocks below (those guard the reads, not the
  // open). On supabase it opens a request-scoped postgres.js client; every exit
  // from here on — the finish() returns AND thrown exceptions (the catch at the
  // bottom) — drains that client exactly once via the idempotent release().
  const { db, backend, end } = openDb(env as unknown as DbEnv);
  context.locals.db = db;
  context.locals.rawDb = db;
  context.locals.siteShell = createSiteShellReader(db);
  context.locals.dbBackend = backend;
  // Defer draining the db client until after the response is handed off, without
  // blocking the streamed body. cfContext is the adapter's ExecutionContext
  // (Astro v6 replaced the removed locals.runtime.ctx with locals.cfContext);
  // optional-chained so a runtime-less unit caller never crashes, and end() is a
  // no-op on D1 so this is free on the default backend.
  let released = false;
  // Drain the per-request db client exactly once (ends the postgres.js client on
  // supabase; a no-op on D1).
  const drainClient = (): Promise<void> => {
    if (released) return Promise.resolve();
    released = true;
    return end();
  };
  // Non-streaming exits (redirects, 403, and the whole D1 backend) can drain in
  // the background — nothing streams a db query after they return.
  const release = () => {
    context.locals.cfContext?.waitUntil?.(drainClient());
  };
  const finish = (res: Response): Response => {
    // supabase: a rendered body streams LAZILY — component db queries run as the
    // client consumes the stream, so ending the postgres.js client at
    // middleware-return would race them (CONNECTION_ENDED mid-render). Pipe the
    // body through a pass-through TransformStream whose flush() — fired after the
    // last byte on NORMAL completion — drains the client, deferring end() until
    // every in-render query has run. But flush() only fires on a clean close: a
    // client disconnect or a mid-render throw ABORTS the writable side instead, so
    // flush() never runs and the client would leak. Drive a BACKSTOP off the pipe
    // promise, which settles on EVERY outcome (resolves on clean close, rejects on
    // abort/error), and drain there too. drainClient()'s `released` flag makes the
    // double-drain a no-op — the client is ended exactly once, whichever path
    // fires first. The backstop rides waitUntil so it never blocks the response;
    // where waitUntil is absent (unit callers), flush() still covers the success
    // path. Null-body exits (redirects) have nothing to stream.
    if (backend === 'supabase' && res.body) {
      const { readable, writable } = new TransformStream({
        async flush() {
          await drainClient();
        },
      });
      const pumped = res.body.pipeTo(writable);
      context.locals.cfContext?.waitUntil?.(pumped.catch(() => {}).finally(() => drainClient()));
      return new Response(readable, res);
    }
    release();
    return res;
  };

  try {
    // Runtime binding canary: public and bodyless. It bypasses session, module,
    // theme, and campus work, but deliberately receives the request-scoped DB so
    // the route can verify the pinned identity-source and recovery-key records.
    if (pathname === '/api/health/identity-verification') return finish(await next());

    // Installation-wide language settings (enabled set + default), memoized per
    // isolate for 60s. Read from the unscoped database: languages are not
    // campus-local. A missing table or read failure fails safe to the legacy
    // state (en + zh, default en) rather than 500ing every page.
    let localeSettings: LocaleSettings;
    try {
      localeSettings = await getLocaleSettings(db);
    } catch {
      localeSettings = fallbackLocales;
    }
    if (await settlePortugueseSplit(db, backend)) localeSettings = await getLocaleSettings(db).catch(() => localeSettings);
    context.locals.locales = localeSettings;
    const readsLocale = context.request.method === 'GET' || context.request.method === 'HEAD';

    // Bare root: negotiate a locale (cookie from the switcher, then
    // Accept-Language over the ENABLED set, then the default) and 302 to its
    // home. The redirect carries the security headers and Vary so a shared cache
    // never serves one visitor's language to another.
    if (pathname === '/') {
      const target = negotiateLocale(
        { cookie: context.cookies.get(LOCALE_COOKIE)?.value, acceptLanguage: context.request.headers.get('accept-language') },
        localeSettings.enabled,
        localeSettings.default,
      );
      const redirect = context.redirect(sameOriginTarget(context.url.origin, `/${target}/`) ?? `/${target}/`, 302);
      redirect.headers.set('vary', 'Accept-Language, Cookie');
      applySecurityHeaders(redirect.headers);
      return finish(redirect);
    }

    // The switcher links carry ?setlang=<code>: remember the explicit choice in
    // a cookie (the ONLY place it is set) and redirect to the clean URL.
    const requestedLang = context.url.searchParams.get('setlang');
    if (readsLocale && requestedLang !== null) {
      const clean = new URL(context.url);
      clean.searchParams.delete('setlang');
      const cleanTarget = sameOriginTarget(context.url.origin, `${clean.pathname}${clean.search}`);
      if (!cleanTarget) return finish(badRequest());
      const redirect = context.redirect(cleanTarget, 302);
      const chosenLang = servedLocale(requestedLang, localeSettings.enabled);
      if (chosenLang) {
        redirect.headers.append(
          'set-cookie',
          `${LOCALE_COOKIE}=${localeCookieValue(chosenLang)}; Path=/; Max-Age=31536000; SameSite=Lax${context.url.protocol === 'https:' ? '; Secure' : ''}`,
        );
      }
      applySecurityHeaders(redirect.headers);
      return finish(redirect);
    }

    // `/pt/` was the Brazilian site until `pt` became European Portuguese, and mails, printed
    // codes and open pages still carry it. Where the site offers only one of the two languages,
    // the other one's address leads there, with its path and query. A submitted form goes along:
    // 307 makes the browser send the same request again instead of dropping what was typed.
    // Nothing keeps the answer, because it changes the day the site offers both.
    // The one exception is the installed app's service worker, which browsers refuse to update
    // through a redirect; its route answers for the old address itself.
    const portuguese = locale ?? (/^\/pt-br(?=\/|$)/iu.test(pathname) ? 'pt-BR' : null);
    const served = portuguese && servedLocale(portuguese, localeSettings.enabled);
    if (served && served !== locale && rest !== '/app/sw.js') {
      const path = locale ? rest : pathname.slice('/pt-br'.length) || '/';
      const localeTarget = sameOriginTarget(context.url.origin, `${localePath(served, path)}${context.url.search}`);
      if (!localeTarget) return finish(badRequest());
      const redirect = context.redirect(localeTarget, readsLocale ? 302 : 307);
      redirect.headers.set('cache-control', 'no-store');
      applySecurityHeaders(redirect.headers);
      return finish(redirect);
    }

    // A supported-but-disabled locale prefix redirects to the same path in the
    // default locale; an unknown code never reaches here (it is not a locale
    // segment, so the router 404s it as before).
    if (locale && !served && readsLocale) {
      const localeTarget = sameOriginTarget(context.url.origin, `${localePath(localeSettings.default, rest)}${context.url.search}`);
      if (!localeTarget) return finish(badRequest());
      const redirect = context.redirect(localeTarget, 302);
      applySecurityHeaders(redirect.headers);
      return finish(redirect);
    }
    if (!locale) context.locals.locale = localeSettings.default;
    // t() is synchronous: make sure the request language's dictionary is resident.
    await loadDict(context.locals.locale);

    const vars = env as unknown as AuthEnv;

    // Module gating (spec addendum §A): the single choke point. A path owned by a
    // disabled module 404s — public and admin alike, anon or authed — before the
    // route policy runs (the module check is orthogonal). locals.modules is ALWAYS
    // set: an empty DB / missing settings table (fresh install) fails safe to
    // all-enabled rather than 500ing. The 404 renders the real /404 page via the
    // rewrite pattern, reconstructed with a 404 status and the baseline headers.
    let modules: Set<string>;
    try {
      modules = await getEnabledModules(db, context.locals.dbBackend);
    } catch {
      // Fail safe to all-enabled, but STILL honor backend gating: a supabase-only
      // module (giving/registration) must stay off on D1 even when the settings
      // read fails, or a core route like /give would call listFunds against a
      // nonexistent table and 500 instead of falling back gracefully.
      modules = filterByBackend(MODULE_KEYS, context.locals.dbBackend);
    }
    context.locals.modules = modules;
    context.locals.publicModules = modules;

    const mod = moduleForPath(rest);
    if (mod && !modules.has(mod)) {
      const rendered = await context.rewrite('/404');
      const res = new Response(rendered.body, { status: 404, headers: rendered.headers });
      applySecurityHeaders(res.headers);
      return finish(res);
    }

    // CSRF: browser mutations need exact same-origin provenance. The one exact
    // server-to-server Stripe POST is classified centrally and instead crosses
    // the endpoint's raw-body HMAC boundary; no other current or future webhook
    // inherits that exemption. SameSite=Lax remains a browser-session backstop.
    if (!hasValidMutationProvenance(context.request)) {
      return finish(await blockedSubmission(context.request, localeSettings));
    }

    // Session: reload the person row every request so deactivation / soft-delete /
    // epoch bumps take effect immediately. Fail closed — a missing SESSION_SECRET
    // (or any verify/load failure) simply leaves the user anonymous, never a 500.
    // Local screenshot capture may supply a separate five-minute signing secret.
    // Its module is dynamically imported only inside the statically false
    // production branch, and the build rejects any emitted dev-session marker.
    // `person` has no teams yet: locals.user is set once the campus is known, because
    // role, grants and teams all come from the campus.
    let person: SessionPerson | null = null;
    const cookie = context.cookies.get(SESSION_COOKIE)?.value;
    if (cookie && vars.SESSION_SECRET) {
      const claims = await verifySession(vars.SESSION_SECRET, cookie);
      if (claims) {
        person = await loadSessionPerson(db, claims.personId, claims.epoch);
        if (person) context.locals.assurance = claims.assurance;
      }
    }
    if (!person && cookie && import.meta.env.DEV) {
      const screenshotSecret = import.meta.env.SCREENSHOT_SESSION_SECRET;
      if (screenshotSecret && screenshotSecret !== vars.SESSION_SECRET) {
        const { loadScreenshotSessionUser } = await import('./lib/screenshotSessionDev');
        person = await loadScreenshotSessionUser({
          jwt: cookie,
          secret: screenshotSecret,
          loadUser: (personId, epoch) => loadSessionPerson(db, personId, epoch),
        });
        if (person) {
          const screenshotClaims = await verifySession(screenshotSecret, cookie);
          context.locals.assurance = screenshotClaims?.assurance ?? null;
        }
      }
    }
    // Dev bypass: in `astro dev`, AUTH_DEV_BYPASS_EMAIL attaches that person with no
    // cookie so authed pages can be built without the mail round-trip. `import.meta.
    // env.DEV` is statically false in the production build, so this is tree-shaken.
    if (!person && import.meta.env.DEV && vars.AUTH_DEV_BYPASS_EMAIL) {
      person = await loadSessionUserByEmail(db, vars.AUTH_DEV_BYPASS_EMAIL);
    }
    // Resolve the person's language once, so the admin layout and every page agree: no
    // choice, or a language that is switched off, means the site default.
    if (person) {
      const lang = userLocale(person.lang, localeSettings);
      person = { ...person, lang };
      // Admin and member pages render in this language whatever the URL's language is, and
      // t() is synchronous: without this a language loaded on demand falls back to English.
      await loadDict(lang);
    }

    // Resolve one request-wide campus before any role or route decision. The URL
    // selector intentionally wins over the cookie so switch links take effect on
    // their first request. Anonymous visitors may choose an active public campus;
    // authenticated non-masters must hold an active membership. Only a master
    // admin can resolve the explicit aggregate `all` context.
    const linkedCampus = context.url.searchParams.get('campus');
    const rememberedCampus = context.cookies.get(CAMPUS_COOKIE)?.value;
    const requestedCampus = linkedCampus ?? rememberedCampus ?? null;
    const campusActor = person ? { personId: person.id, isMasterAdmin: person.isSuperAdmin } : null;
    let campusContext = await resolveCampusContext(db, requestedCampus, campusActor);
    // A link in an email works in every browser. Where the remembered campus or the signed-in
    // person would be refused, it opens as for somebody signed out. The cookies stay as they are.
    // A church can choose to refuse the links that name their campus; that page says how to go on.
    const refused = async (who: SessionPerson, texts: 'campusLink' | 'campusRefused'): Promise<Response> => {
      const own = await listCampusesForUser(db, who.id, who.isSuperAdmin);
      const language = locale ? context.locals.locale : who.lang ?? context.locals.locale;
      return finish(refusedCampus(context.request, language, own.filter(({ active }) => active === 1), texts));
    };
    const signedOut = campusContext ? null : signedOutCampus(rest, linkedCampus);
    if (signedOut) {
      campusContext = await resolveCampusContext(db, signedOut.slug, null);
      if (campusContext) {
        if (person && !signedOut.always && await getCampusLinkRule(db) === 'refuse') {
          return await refused(person, 'campusLink');
        }
        person = null;
        context.locals.assurance = null;
      }
    }
    if (!campusContext && isInvitationLink(rest)) {
      campusContext = await resolveCampusContext(db, null, null);
      person = null;
      context.locals.assurance = null;
    }
    // Nobody may be held by a remembered campus that is refused: signing out and choosing another
    // campus work without it, and signing out also for a person who belongs to no open campus.
    if (!campusContext && isCampusExit(pathname, context.request.method)) {
      campusContext = await resolveCampusContext(db, null, campusActor);
      if (!campusContext && person && pathname.startsWith('/signout')) {
        campusContext = await resolveCampusContext(db, null, null);
        // The page opens as for somebody signed out, so their sessions on every device end here (pages/signout).
        try {
          await db.prepare('UPDATE people SET session_epoch = session_epoch + 1 WHERE id = ?').bind(person.id).run();
        } catch (error) {
          console.error('session epoch bump failed', error);
        }
        person = null;
        context.locals.assurance = null;
      }
    }
    // A remembered campus can be switched off later, and `all` outlives the session of the
    // master admin who chose it. Forget it when a page opens and choose again as if none
    // was remembered. A link that names a campus, a change
    // sent with the old choice, an active campus without access, and a value that is
    // not a campus stay refused.
    const remembered = rememberedCampus?.trim().toLowerCase();
    if (!campusContext && linkedCampus === null && remembered && readsLocale
      && ((remembered === 'all' && !person)
        || await db.prepare('SELECT 1 AS found FROM campuses WHERE slug = ? AND active = 0').bind(remembered).first())) {
      context.cookies.delete(CAMPUS_COOKIE, { path: '/' });
      campusContext = await resolveCampusContext(db, null, campusActor);
    }
    // The kiosk, its link and its events belong to one campus, so they follow a sole
    // active campus. The roster and totals keep every campus: a child can still be
    // present at one that was switched off.
    // Setting Learning up and the newcomer form also belong to one campus.
    if (followsSoleCampus(context.url) && campusContext?.mode === 'all') {
      const { results } = await db.prepare('SELECT slug FROM campuses WHERE active = 1 LIMIT 2')
        .all<{ slug: string }>();
      if (!results.length) return finish(forbidden(context.locals.locale));
      if (results.length === 1) {
        campusContext = await resolveCampusContext(db, results[0].slug, campusActor);
      }
    }
    // A staff page saves under the campus it was opened for, or not at all (lib/pageCampus).
    const staffRoute = isStaffRoute(rest);
    const staffChange = person !== null && staffRoute && !isRead(context.request.method);
    const sentCampus = staffChange ? sentPageCampus(context.url) : null;
    const campusChanged = async (): Promise<Response> => {
      const res = await pageCampusChanged(context.request, person?.lang ?? context.locals.locale, campusContext);
      applySecurityHeaders(res.headers);
      return finish(res);
    };
    if (sentCampus !== null) {
      // The page's own campus may have been switched off since, which leaves no context.
      const outdated = campusContext
        ? sentCampus !== pageCampusOf(campusContext)
        : await db.prepare('SELECT 1 AS found FROM campuses WHERE slug = ? AND active = 0')
          .bind(requestedCampus?.trim().toLowerCase() ?? '').first() !== null;
      if (outdated) return await campusChanged();
    }
    if (!campusContext) {
      // Without a campus in the address the next page would be refused too, so offer the ways out.
      if (person && linkedCampus === null) return await refused(person, 'campusRefused');
      return finish(person ? forbidden(context.locals.locale) : opaqueNotFound());
    }
    if (person) {
      const campusUser = await applyCampusContextToUser(db, person, campusContext);
      if (!campusUser) return finish(forbidden(context.locals.locale));
      context.locals.user = campusUser;
    }
    context.locals.campusMode = campusContext.mode;
    context.locals.campus = campusContext.campus;
    context.locals.db = scopeDatabase(
      db,
      campusContext.mode === 'campus' ? campusContext.campus!.id : null,
    );
    assertRowLockSupport(context.locals.db, backend);
    context.locals.siteShell = createSiteShellReader(context.locals.db);
    // Active theme from the campus's `theme.name` setting, cached per isolate (60s) in
    // ./lib/theme with one entry per campus, so one campus cannot visually rebrand
    // another. Guarded: a missing settings table (fresh install) keeps THEME_DEFAULT
    // rather than 500ing every page. Nothing renders before this point: the module 404
    // above rewrites, which runs this middleware again for /404.
    try {
      context.locals.theme = (await getActiveTheme(context.locals.db)).theme;
    } catch {
      /* keep THEME_DEFAULT */
    }

    // Global/backend gates are the ceiling; a campus may turn additional modules
    // off but can never enable a globally disabled or backend-incompatible one.
    const installed = modules;
    if (campusContext.mode === 'campus') {
      modules = narrowCampusModules(campusContext.moduleSwitches ?? [], modules);
      context.locals.modules = modules;
      if (mod && !modules.has(mod) && !isAttendanceLink(rest)) {
        const rendered = await context.rewrite('/404');
        const res = new Response(rendered.body, { status: 404, headers: rendered.headers });
        applySecurityHeaders(res.headers);
        return finish(res);
      }
    }

    // Public date windows (schedulable modules): outside its window an enabled
    // module's PUBLIC pages 404 and its nav links hide, while its admin pages stay
    // available. A failed read leaves every window open (the on/off switch above
    // is the safety gate; a window is a convenience).
    let publicModules: Set<string> = modules;
    let attendanceClosed = false;
    try {
      const windows = await getModuleWindows(db);
      publicModules = publicModuleSet(modules, windows, todayInTz());
      attendanceClosed = isAttendanceLink(rest) && !publicModuleSet(installed, windows, todayInTz()).has('groups');
    } catch {
      publicModules = modules;
    }
    context.locals.publicModules = publicModules;
    if (attendanceClosed || (mod && modules.has(mod) && !publicModules.has(mod) && isPublicModulePath(rest, mod))) {
      const rendered = await context.rewrite('/404');
      const res = new Response(rendered.body, { status: 404, headers: rendered.headers });
      applySecurityHeaders(res.headers);
      return finish(res);
    }

    // Route policy gate: the policy classifies BEFORE route existence, so a
    // not-yet-built protected page (e.g. /my) still redirects rather than 404s.
    // Both early returns are hardened — no response leaves without the baseline
    // security headers (the 303 branch is anonymous-only, so no no-store needed).
    const cls = classifyRoute(rest);
    if (!canAccess(cls, context.locals.user)) {
      if (!context.locals.user && context.request.method === 'GET') {
        const nextPath = encodeURIComponent(pathname + context.url.search);
        // A link that names a campus leads back to it after signing in.
        const redirect = context.redirect(withCampus(`/${context.locals.locale}/signin?next=${nextPath}`, linkedCampus), 303);
        applySecurityHeaders(redirect.headers);
        return finish(redirect);
      }
      return finish(forbidden(context.locals.locale));
    }

    // Per-admin area gate (spec 2026-07-10): narrows LIMITED admins only — a
    // non-admin passing canAccess (editor / leader / finance member) is exactly
    // as authorized as before, and super admins pass everything. Runs after the
    // role gate so the failure modes stay distinct: module off = 404 (above,
    // pre-session), role short = 403 (canAccess), grant missing = 403 (here).
    // Unknown /admin paths carry no area and fail closed to super-admin-only.
    const u = context.locals.user;
    // The per-event registration pages are the exception: a limited admin with only a per-event role (no
    // `registration` area) must reach them, and the page itself checks the role (regEventRole).
    if (u?.isAdmin && !u.isSuperAdmin && cls !== 'regEventStaff' && (rest === '/admin' || rest.startsWith('/admin/'))) {
      if (rest !== '/admin') {
        const area = adminAreaForPath(rest);
        if (!area || !hasAreaAccess(u, area)) return finish(forbidden(context.locals.locale));
      }
    }

    // regEventStaff only requires a session in canAccess, so fail closed HERE: the person must hold the
    // capability for the event in the URL (view for the event page, checkin for the desk) before the page runs.
    // Pages still check each action's own need; this gate means a page that forgets cannot leak to every member.
    if (cls === 'regEventStaff') {
      const gate = regEventStaffGate(rest);
      // A path the policy class admits but the gate table does not know can never pass: fail closed.
      if (!gate) return finish(forbidden(context.locals.locale));
      const check = await requireRegRole(context.locals.db, u, gate.eventId, gate.need);
      if (!check.ok) return finish(check.status === 404 ? opaqueNotFound() : forbidden(context.locals.locale));
    }

    // Without the value the page is older than this check, so its campus is unknown.
    if (staffChange && sentCampus === null) return await campusChanged();

    // With several campuses, whoever sets Learning up first says for which one: the overview page
    // asks, and nothing else opens or saves before that. This comes after the check above, so that
    // an old page answers with what was typed and not with the overview.
    const overview = /^\/admin\/learning\/?$/u.test(pathname)
      && (context.request.method === 'GET' || context.request.method === 'HEAD');
    if (isLearningSetup(pathname) && !overview && campusContext.mode === 'all') {
      const redirect = context.redirect('/admin/learning', 303);
      applySecurityHeaders(redirect.headers);
      return finish(redirect);
    }

    let res = await next();
    if (staffRoute && context.locals.user) res = carryPageCampus(res, context.url, pageCampusOf(campusContext));

    const isAsset =
      pathname.startsWith('/_astro/') ||
      pathname.startsWith('/images/') ||
      pathname === '/favicon.svg' ||
      pathname === '/robots.txt';
    if (!isAsset) {
      applySecurityHeaders(res.headers);
      // Bearer-token URLs and the Team OTP continuation must never be cached or
      // sent in a referrer. This runs after the baseline helper because its
      // general policy is intentionally less strict for ordinary public pages.
      if (/^\/auth\/(?:invite\/)?[^/]+\/?$/u.test(pathname) || /^\/recovery-veto\/[^/]+\/?$/u.test(rest) || rest === '/serve/apply') {
        res.headers.set('cache-control', 'no-store');
        // Only the site's own address is sent, never the token in the path. Not
        // no-referrer: browsers then post the page's own form with `Origin: null`,
        // which the same-origin check above must refuse.
        res.headers.set('referrer-policy', 'strict-origin');
        res.headers.set('x-content-type-options', 'nosniff');
      }
      // Any page rendered with a user is personal — never store it in a shared
      // cache. The /cal/ iCal feed sets its own caching even when a user is
      // attached, so exempt it from the personal no-store. The registration QR
      // image is the same kind of public asset (a function of the URL alone,
      // whoever asks). /media/ downloads returned above.
      const isCacheable = pathname.startsWith('/cal/') || pathname.startsWith('/register/qr/');
      if (context.locals.user && !isCacheable) res.headers.set('cache-control', 'no-store');
    }
    return finish(res);
  } catch (e) {
    // An exception after openDb (verifySession, loadSessionUser, next()'s render,
    // …) would skip every finish() — drain the client here too, then rethrow so
    // Astro's error handling sees the original failure unchanged.
    release();
    throw e;
  }
}) satisfies Parameters<typeof defineMiddleware>[0];

export const onRequest = defineMiddleware(async (context, next) => {
  try {
    return await handleRequest(context, next);
  } catch (error) {
    if (!context.url.pathname.startsWith('/kiosk/')) throw error;
    const lang = userLocale(context.url.searchParams.get('lang'), context.locals.locales);
    await loadDict(lang);
    const response = kioskFailure(error, lang, context.url);
    applySecurityHeaders(response.headers);
    return response;
  }
});
