// Admin routes are mapped by hand in several places: the catalog (module), adminAreas
// (per-admin grant) and routePolicy (access class). This suite checks them against each
// other and against the real files under src/pages, so adding, moving or removing a page
// fails here until every map agrees.
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AREA_PREFIXES, adminAreaForPath } from '../../src/lib/adminAreas';
import { MODULES, MODULE_KEYS, moduleForPath } from '../../src/lib/modules';
import { ADMIN_ROUTE_PREFIXES, isRegEventStaffPath } from '../../src/lib/routePolicy';

const under = (path: string, prefix: string): boolean => path === prefix || path.startsWith(`${prefix}/`);

/** Locale-stripped route patterns of every page and endpoint, e.g. `/admin/people/[id]`. */
const ROUTES = readdirSync('src/pages', { recursive: true, encoding: 'utf8' })
  .filter((file) => /\.(astro|ts)$/.test(file))
  .map((file) => `/${file.replaceAll('\\', '/')}`
    .replace(/\.(astro|ts)$/, '')
    .replace(/\/index$/, '')
    .replace(/^\/\[locale\]/, '') || '/')
  .sort();

// The shared revision page serves one entity per URL segment, and each entity belongs to
// its content area. The page's own table says which entities exist.
const REVISION_ROUTE = '/admin/revisions/[entity]/[id]';
const revisionPage = readFileSync('src/pages/admin/revisions/[entity]/[id].astro', 'utf8');
const entityBlock = /const ENTITY_AREA[^=]*= \{([^}]*)\}/.exec(revisionPage)?.[1] ?? '';
const REVISION_ENTITIES = [...entityBlock.matchAll(/^\s*(\w+): '([^']+)',/gm)]
  .map(([, entity, area]) => ({ entity, area }));

const ADMIN_ROUTES = ROUTES
  .filter((route) => under(route, '/admin'))
  .flatMap((route) => (route === REVISION_ROUTE
    ? REVISION_ENTITIES.map(({ entity }) => route.replace('[entity]', entity))
    : [route]));

/** A concrete URL for a route pattern (dynamic segments are numeric ids). */
const sample = (route: string): string => route.replace(/\[[^\]]+\]/g, '7');

/** Core admin routes: always on, so no module owns them. Exact routes only, so a new page beside one still fails. */
const CORE_ADMIN_ROUTES: Record<string, string> = {
  '/admin': 'the dashboard',
  '/admin/campuses': 'super-admin campus setup, needed whatever modules are on',
  '/admin/navigation': 'site navigation setup',
  '/admin/onboarding': 'the setup checklist',
  '/admin/settings': 'where modules are switched on and off',
  '/admin/settings/sms': 'text message provider shared by several modules',
  '/admin/pages': 'the fixed site pages; only /admin/pages/builder is a module',
  '/admin/people': 'the directory and roles predate the People module and back sign-in',
  '/admin/people/[id]': 'same; the page gates its People panels itself',
  '/admin/people/identity/merge': 'account identity operations (super admin)',
  '/admin/people/identity/merge/[operationId]': 'account identity operations (super admin)',
  '/admin/people/identity/planning-center': 'account identity source (super admin)',
  '/admin/people/identity/recovery': 'account recovery (super admin)',
  '/admin/people/identity/recovery/[id]': 'account recovery (super admin)',
  '/admin/people/identity/signups': 'sign-ups to check (super admin)',
  '/admin/people/identity/signups/[id]': 'sign-ups to check (super admin)',
  '/admin/stripe-events': 'shared by Giving and Registration; the page 404s unless one is on',
  '/admin/revisions/custom_page/[id]': 'history of the core /admin/pages; every other entity follows its module',
};

describe('admin route maps', () => {
  it('finds the real admin pages and revision entities', () => {
    expect(ADMIN_ROUTES.length).toBeGreaterThan(80);
    expect(ADMIN_ROUTES).toContain('/admin/reports.csv');
    expect(REVISION_ENTITIES.map(({ entity }) => entity)).toContain('bulletin');
  });

  it('gives every catalog admin prefix an owning area and an explicit route class', () => {
    const prefixes = MODULE_KEYS.flatMap((key) => MODULES[key].adminPrefixes);
    expect(prefixes.filter((prefix) => adminAreaForPath(prefix) === null), 'no area').toEqual([]);
    expect(prefixes.filter((prefix) => !ADMIN_ROUTE_PREFIXES.some((base) => under(prefix, base))), 'no class').toEqual([]);
  });

  it('resolves every admin page to an area', () => {
    // The dashboard is open to every admin: the middleware skips the area gate for it.
    expect(ADMIN_ROUTES.filter((route) => route !== '/admin' && adminAreaForPath(sample(route)) === null)).toEqual([]);
  });

  it('gives every admin page an explicit route class instead of the fail-closed fallback', () => {
    expect(ADMIN_ROUTES.filter((route) => route !== '/admin'
      && !isRegEventStaffPath(sample(route))
      && !ADMIN_ROUTE_PREFIXES.some((base) => under(sample(route), base)))).toEqual([]);
  });

  it('resolves every admin page to a module unless it is a listed core route', () => {
    const unowned = ADMIN_ROUTES.filter((route) => moduleForPath(sample(route)) === null);
    expect(unowned.sort()).toEqual(Object.keys(CORE_ADMIN_ROUTES).sort());
  });

  it('lists no area, class or catalog prefix without a page behind it', () => {
    const listed = [
      ...AREA_PREFIXES.map(([prefix]) => prefix),
      ...ADMIN_ROUTE_PREFIXES,
      ...MODULE_KEYS.flatMap((key) => MODULES[key].adminPrefixes),
    ];
    expect(listed.filter((prefix) => !ADMIN_ROUTES.some((route) => under(route, prefix)))).toEqual([]);
  });

  it('agrees with the revision page about which area owns each entity', () => {
    for (const { entity, area } of REVISION_ENTITIES) {
      expect(adminAreaForPath(`/admin/revisions/${entity}/7`), entity).toBe(area);
    }
  });
});

describe('module ownership of file-like routes', () => {
  it('gives `page.csv` the same module as `page`, for admin and public routes', () => {
    // Prefix matching is segment-aware, so `/admin/reports` does not cover `/admin/reports.csv`.
    const gaps = ROUTES.map(sample)
      .filter((path) => /\.[a-z]+$/.test(path))
      .filter((path) => moduleForPath(path) !== moduleForPath(path.replace(/\.[a-z]+$/, '')));
    expect(gaps).toEqual([]);
  });
});
