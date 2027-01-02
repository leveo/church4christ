// A staff page saves only under the campus it was opened for (src/lib/pageCampus.ts).
// The middleware adds and checks the value by route, so this suite fails when a new staff
// page is outside those routes, or sends a change in a way the middleware cannot see.
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isStaffRoute, pageCampusChanged } from '../../src/lib/pageCampus';
import { classifyRoute } from '../../src/lib/routePolicy';
import { pathWithoutLocale } from '../../src/lib/locales';

const files = readdirSync('src', { recursive: true, encoding: 'utf8' })
  .map((file) => `src/${file.replaceAll('\\', '/')}`)
  .filter((file) => /\.(astro|ts|tsx)$/.test(file) && !file.startsWith('src/i18n/'));
const source = new Map(files.map((file) => [file, readFileSync(file, 'utf8')]));
const pages = files.filter((file) => file.startsWith('src/pages/'));
const route = (file: string): string => file.slice('src/pages'.length)
  .replace(/\.(astro|ts)$/, '').replace(/\/index$/, '').replace(/^\/\[locale\]/, '').replace(/\[[^\]]+\]/g, '7') || '/';
const CHANGES = /\bmethod\s*[!=]==?\s*['"`](?:POST|PUT|PATCH|DELETE)|export (?:const|(?:async )?function) (?:POST|PUT|PATCH|DELETE|ALL)\b|<form\b[^>]*method=["'{]\s*['"`]?post/i;

// Every other page and endpoint that accepts a change, one by one: a new one fails here until
// somebody has decided that it is not a staff page.
// Signed-in pages about the person themselves. There is no campus switch on them.
const PERSONAL = [
  '/my', '/my/availability', '/my/blockouts', '/my/calendar', '/my/events/7', '/my/giving', '/my/household', '/my/prayer',
  '/my/serving', '/my/workflows', '/profile', '/reauth', '/settings/security',
];
// Public pages and endpoints: used without an account, or called by another service.
const PUBLIC = [
  '/api/giving/checkout', '/api/giving/portal', '/api/identity/continuation/complete', '/api/identity/continuation/start',
  '/api/learning/canvas/live-events', '/api/learning/google/pubsub', '/api/planning-center/webhook/7', '/api/prayer-request',
  '/api/register/manage', '/api/register/submit', '/api/stripe/webhook', '/app/groups/7', '/attendance/7', '/auth/7', '/auth/invite/7', '/campus/switch',
  '/give', '/groups/7', '/identity/continue', '/kiosk/7/household/7', '/new-here', '/pledge/7', '/recover', '/recovery-veto/7',
  '/register/7', '/respond/7', '/serve/apply', '/serve/gifts', '/serve/testimonies', '/signin', '/signout', '/signup',
];

describe('campus of staff pages', () => {
  it('covers every page and endpoint that accepts a change', () => {
    const changing = pages.filter((file) => CHANGES.test(source.get(file)!));
    expect(changing.length).toBeGreaterThan(80);
    expect(changing.map(route).filter((path) => !isStaffRoute(path)).sort()).toEqual([...PERSONAL, ...PUBLIC].sort());
    // The access class agrees: whatever needs more than a session is a staff route.
    expect(pages.map(route).filter((path) => !['public', 'authed'].includes(classifyRoute(path)) && !isStaffRoute(path))).toEqual([]);
  });

  it.each([
    "if (Astro.request.method === 'POST') {", 'if (request.method !== "POST") {', "if (method === 'DELETE') {",
    'export const PATCH: APIRoute = ', 'export async function POST(', 'export function DELETE(', '<form class="x" method="post">', "<form method={'post'}>",
  ])('recognizes a page that accepts a change: %s', (text) => {
    expect(CHANGES.test(text)).toBe(true);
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
      'src/lib/learningSyncOrchestration.ts': 1,
      'src/lib/smsProviders.ts': 1,
    };
    const plain = Object.fromEntries([...source].map(([file, text]) => [file,
      (text.replace(/^\s*(?:\/\/|\*).*$/gm, '').match(/(?<!\w|(?<!window|globalThis|self)\.)fetch\(/g) ?? []).length] as const).filter(([, count]) => count > 0));
    expect(plain).toEqual(known);
    for (const file of ['src/lib/reg-desk-client.ts', 'src/pages/admin/people/import/map/index.astro']) {
      for (const [, options] of source.get(file)!.matchAll(/(?<!\w)fetch\(([\s\S]*?)\);/g)) expect(options, file).not.toMatch(/method:/);
    }
  });

  it('uses no other way to send a form', () => {
    const other = /\bform[aA]ction\s*=|sendBeacon|XMLHttpRequest|\.submit\(\)|\bform\w*\.action\s*=[^=]|setAttribute\('action'/;
    // Each history entry keeps the campus of its page: a script that writes the state must keep it.
    const forgets = /history\.(?:pushState|replaceState)\((?!(?:window\.)?history\.state,|null, ''\);\n    document|\{ \.\.\.history\.state,)/;
    expect([...source].filter(([, text]) => forgets.test(text.replaceAll('\r\n', '\n'))).map(([file]) => file)).toEqual([]);
    expect([...source].filter(([file, text]) => file !== 'src/lib/pageCampus.ts' && other.test(text)).map(([file]) => file)).toEqual([]);
  });

  it('has no form for a staff page on another page, which would lack the campus', () => {
    const wrong: string[] = [];
    for (const [file, text] of source) {
      if (!file.startsWith('src/pages/') || isStaffRoute(route(file))) continue;
      for (const [form] of text.matchAll(/<form\b(?:[^>{]|\{[^}]*\})*>/g)) {
        const action = /method="post"/i.test(form) && /action=(?:"([^"]*)"|\{[^"'`]*["'`]([^"'`]*))/.exec(form);
        const target = action && (action[1] ?? action[2]).replace(/\$\{[^}]*\}/g, 'en');
        if (target && isStaffRoute(pathWithoutLocale(target).rest)) wrong.push(`${file} ${target}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('does not show a value that only pages add when a change is refused', async () => {
    const hidden = new Set<string>();
    const typed = new Set<string>();
    for (const [file, text] of source) {
      if (!file.startsWith('src/components/') && !(file.startsWith('src/pages/') && isStaffRoute(route(file)))) continue;
      for (const [tag] of text.matchAll(/<(?:input|select|textarea)\b(?:[^>{]|\{(?:[^{}]|\{[^{}]*\})*\})*>/g)) {
        const name = /\bname="([^"]*)"/.exec(tag)?.[1];
        if (name) (tag.includes('type="hidden"') ? hidden : typed).add(name);
      }
    }
    const added = [...hidden].filter((name) => !typed.has(name));
    expect(added).toContain('visitCode');
    const body = new URLSearchParams(added.map((name) => [name, 'x']));
    const page = await (await pageCampusChanged(new Request('https://church.example/admin', { method: 'POST', body }), 'en', null)).text();
    expect([...page.matchAll(/<label>([^<]*)<br>/g)].map(([, name]) => name)).toEqual([]);
  });

  it('shows every number or text that a person typed, except credentials', async () => {
    const typed = new Set<string>();
    for (const [file, text] of source) {
      if (!(file.startsWith('src/pages/') && isStaffRoute(route(file)))) continue;
      for (const [form] of text.matchAll(/<form\b[^>]*method="post"[\s\S]*?<\/form>/g)) {
        for (const [tag] of form.matchAll(/<(?:input|textarea)\b(?:[^>{]|\{(?:[^{}]|\{[^{}]*\})*\})*>/g)) {
          const name = /\bname="([^"]*)"/.exec(tag)?.[1];
          if (name && !/type="(?:hidden|checkbox|radio|file|password)"/.test(tag)) typed.add(name);
        }
      }
    }
    expect([...typed]).toEqual(expect.arrayContaining(['assignee_person_id', 'target_person_id']));
    const body = new URLSearchParams([...typed].map((name) => [name, 'x']));
    const page = await (await pageCampusChanged(new Request('https://church.example/admin', { method: 'POST', body }), 'en', null)).text();
    const shown = [...page.matchAll(/<label>([^<]*)<br>/g)].map(([, name]) => name);
    expect([...typed].filter((name) => !shown.includes(name)).sort()).toEqual(['code']);
  });

  it('knows every fixed form target that stays without the campus', () => {
    const targets = new Set<string>();
    for (const [file, text] of source) {
      const staff = file.startsWith('src/components/') || file.startsWith('src/layouts/') || (file.startsWith('src/pages/') && isStaffRoute(route(file)));
      if (!staff) continue;
      for (const [form] of text.matchAll(/<form\b[^>]*>/g)) {
        const action = /method="post"/i.test(form) && /action="([^"]*)"/.exec(form)?.[1];
        // A mark alone stays on the same page and gets its campus.
        if (action && !action.startsWith('#') && !isStaffRoute(pathWithoutLocale(action).rest)) targets.add(action);
      }
    }
    expect([...targets].sort()).toEqual(['/api/prayer-request', '/campus/switch', '/signout']);
  });
});
