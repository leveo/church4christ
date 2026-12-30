// A staff page saves only under the campus it was opened for (src/lib/pageCampus.ts).
// The middleware adds and checks the value by route, so this suite fails when a new staff
// page is outside those routes, or sends a change in a way the middleware cannot see.
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isStaffRoute } from '../../src/lib/pageCampus';
import { classifyRoute } from '../../src/lib/routePolicy';
import { pathWithoutLocale } from '../../src/lib/locales';

const files = readdirSync('src', { recursive: true, encoding: 'utf8' })
  .map((file) => `src/${file.replaceAll('\\', '/')}`)
  .filter((file) => /\.(astro|ts|tsx)$/.test(file) && !file.startsWith('src/i18n/'));
const source = new Map(files.map((file) => [file, readFileSync(file, 'utf8')]));
const pages = files.filter((file) => file.startsWith('src/pages/'));
const route = (file: string): string => file.slice('src/pages'.length)
  .replace(/\.(astro|ts)$/, '').replace(/\/index$/, '').replace(/^\/\[locale\]/, '').replace(/\[[^\]]+\]/g, '7') || '/';
const changes = (file: string): boolean =>
  /request\.method\s*[!=]==\s*'POST'|export const (?:POST|PUT|PATCH|DELETE|ALL)\b|<form\b[^>]*method=["{]\s*'?post/i.test(source.get(file)!);

// Signed-in pages about the person themselves. There is no campus switch on them.
const PERSONAL = [/^\/my(\/|$)/, /^\/profile$/, /^\/settings\//, /^\/reauth$/, /^\/learn(\/|$)/];
// Public pages and endpoints: used without an account, or called by another service.
const PUBLIC = [
  /^\/api\/(?!planning-center\/(?:connection|sync)$)/, /^\/attendance\/7$/, /^\/auth\//, /^\/campus\/switch$/, /^\/email-change\//, /^\/give$/,
  /^\/groups\/7$/, /^\/app\//, /^\/identity\//, /^\/kiosk\//, /^\/new-here$/, /^\/pledge\//, /^\/prayer/, /^\/recover/, /^\/register\//, /^\/respond\//,
  /^\/serve\/(apply|gifts|testimonies)$/, /^\/signin$/, /^\/signout$/, /^\/signup$/,
];

describe('campus of staff pages', () => {
  it('covers every page and endpoint that accepts a change', () => {
    const changing = pages.filter(changes);
    expect(changing.length).toBeGreaterThan(80);
    const open = changing.map(route).filter((path) => !isStaffRoute(path));
    expect(open.filter((path) => ![...PERSONAL, ...PUBLIC].some((known) => known.test(path)))).toEqual([]);
    // The access class agrees: whatever needs more than a session is a staff route.
    expect(pages.map(route).filter((path) => !['public', 'authed'].includes(classifyRoute(path)) && !isStaffRoute(path))).toEqual([]);
  });

  it('sends changes from scripts with staffFetch', () => {
    // Files where a plain fetch only reads, or serves public pages or other services.
    const known: Record<string, number> = {
      'src/lib/pageCampusClient.ts': 1,
      'src/lib/reg-desk-client.ts': 2, // page refresh and change marker
      'src/pages/admin/people/import/map/index.astro': 2, // saved mappings
      'src/lib/manage-client.ts': 1, // public registration
      'src/lib/memberApp.ts': 2, // service worker
      'src/lib/learningCanvasLiveEvents.ts': 1,
      'src/lib/learningGooglePubSub.ts': 1,
      'src/lib/smsProviders.ts': 1,
    };
    const plain = Object.fromEntries([...source].map(([file, text]) => [file,
      (text.replace(/^\s*(?:\/\/|\*).*$/gm, '').match(/(?<![\w.])fetch\(/g) ?? []).length] as const).filter(([, count]) => count > 0));
    expect(plain).toEqual(known);
    for (const file of ['src/lib/reg-desk-client.ts', 'src/pages/admin/people/import/map/index.astro']) {
      for (const [, options] of source.get(file)!.matchAll(/(?<!\w)fetch\(([\s\S]*?)\);/g)) expect(options, file).not.toMatch(/method:/);
    }
  });

  it('uses no other way to send a form', () => {
    const other = /\bform[aA]ction\s*=|sendBeacon|XMLHttpRequest|\.submit\(\)|\bform\w*\.action\s*=[^=]|setAttribute\('action'/;
    expect([...source].filter(([file, text]) => file !== 'src/lib/pageCampus.ts' && other.test(text)).map(([file]) => file)).toEqual([]);
  });

  it('knows every fixed form target that stays without the campus', () => {
    const targets = new Set<string>();
    for (const [file, text] of source) {
      const staff = file.startsWith('src/components/') || file.startsWith('src/layouts/') || (file.startsWith('src/pages/') && isStaffRoute(route(file)));
      if (!staff) continue;
      for (const [form] of text.matchAll(/<form\b[^>]*>/g)) {
        const action = /method="post"/i.test(form) && /action="([^"]*)"/.exec(form)?.[1];
        if (action && !isStaffRoute(pathWithoutLocale(action).rest)) targets.add(action);
      }
    }
    expect([...targets].sort()).toEqual(['/api/prayer-request', '/campus/switch', '/signout']);
  });
});
