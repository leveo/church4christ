// After a refused save, a browser puts what was typed back into a page that belongs to another
// campus by now. Only a real browser does that, so these run in Chrome (see src/lib/pageCampus.ts).
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { adminCookie, startChrome, startSite } from './site';

type Browser = Awaited<ReturnType<typeof startChrome>>;
type Window = Awaited<ReturnType<Browser['window']>>;
type Tab = Awaited<ReturnType<Window['tab']>>;

let site: Awaited<ReturnType<typeof startSite>>;
let chrome: Browser;
let window: Window;
let staff: Tab;
let other: Tab;

const PHONE = 'input[name="site.phone"]';
const CAMPUS = '#workspace-campus';
const SAVE = 'form:has(input[name="site.phone"]) button[type="submit"]';

/** Choose a campus in the other tab, the way a person does. */
const choose = async (slug: string) => {
  await other.open('/admin');
  await other.read(`document.querySelector('${CAMPUS}').value = '${slug}'`);
  await other.click('.workspace-campus button');
  expect(await other.value(CAMPUS)).toBe(slug);
};
const saved = async (slug: string) => {
  const cookie = [await adminCookie(), { name: 'c4c_campus', value: slug }].map(({ name, value }) => `${name}=${value}`).join('; ');
  const html = await (await fetch(`${site.origin}/admin/settings`, { headers: { cookie } })).text();
  return /<input\b[^>]*name="site\.phone"[^>]*>/.exec(html)![0].match(/value="([^"]*)"/)?.[1] ?? '';
};

beforeAll(async () => {
  // One after the other, so that a site that does not start leaves no Chrome behind.
  site = await startSite("INSERT INTO campuses (id, slug, name) VALUES (93, 'hill', 'Hill'); INSERT INTO campus_settings (campus_id, key, value) VALUES (93, 'site.phone', '555-HILL');");
  chrome = await startChrome();
});
afterAll(async () => { await Promise.all([chrome?.stop(), site?.stop()]); });
beforeEach(async () => {
  window = await chrome.window(site.origin, [await adminCookie()]);
  [staff, other] = [await window.tab(), await window.tab()];
  await choose('main');
});
afterEach(() => window.close());

it('stores nothing of the first campus in the second after a refused save, Back and Save', async () => {
  const main = await saved('main');
  await staff.open('/admin/settings');
  await staff.type(PHONE, '555-MAIN');
  await choose('hill');
  await staff.click(SAVE);
  expect(await staff.text()).toContain('Nothing was saved.');
  expect(await staff.value('textarea')).toBeTruthy();
  await staff.back();
  expect(await staff.value(CAMPUS)).toBe('hill');
  expect(await staff.value(PHONE)).toBe('555-HILL');
  await staff.click(SAVE);
  expect([await saved('main'), await saved('hill')]).toEqual([main, '555-HILL']);
});

it('brings back nothing of the first campus after a jump inside the page', async () => {
  await staff.open('/admin/settings');
  await staff.read("location.hash = 'main-content'");
  await staff.type(PHONE, '555-MAIN');
  await choose('hill');
  await staff.open('/admin/people');
  await staff.back();
  expect([await staff.value(CAMPUS), await staff.value(PHONE)]).toEqual(['hill', '555-HILL']);
});

it.each([
  ['with a long text', '/admin/prayer-sheets/new', 'main textarea'],
  ['outside a form', '/admin/people/import/map', '#mapping-profile-name'],
])('clears a field %s', async (_, path, field) => {
  const show = () => staff.read(`document.querySelector('${field}').closest('[hidden]')?.removeAttribute('hidden')`);
  await staff.open(path);
  await show();
  await staff.type(field, 'Typed for Main');
  // The browser does bring it back while the campus is the same, so an empty field means something.
  await staff.open('/admin/people');
  await staff.back();
  expect(await staff.value(field)).toBe('Typed for Main');
  await choose('hill');
  await staff.open('/admin/people');
  await staff.back();
  expect([await staff.value(CAMPUS), await staff.value(field)]).toEqual(['hill', '']);
});

it('keeps what was typed while the campus is the same, also after switching back', async () => {
  await staff.open('/admin/settings');
  await staff.type(PHONE, '555-MAIN');
  await staff.open('/admin/people');
  await staff.back();
  expect(await staff.value(PHONE)).toBe('555-MAIN');
  await choose('hill');
  await staff.click(SAVE);
  expect(await staff.text()).toContain('Nothing was saved.');
  await choose('main');
  await staff.back();
  expect([await staff.value(CAMPUS), await staff.value(PHONE)]).toEqual(['main', '555-MAIN']);
  await staff.click(SAVE);
  expect([await saved('main'), await saved('hill')]).toEqual(['555-MAIN', '555-HILL']);
});

it('keeps what was typed after a jump inside the page while the campus is the same', async () => {
  await staff.open('/admin/settings');
  await staff.read("location.hash = 'main-content'");
  await staff.type(PHONE, '555-MAIN');
  await staff.open('/admin/people');
  // Choosing makes Chrome load the page again, instead of showing the one it kept in memory.
  await choose('hill');
  await choose('main');
  await staff.back();
  expect(await staff.value(PHONE)).toBe('555-MAIN');
});

it('clears a page whose campus is unknown, and shows nothing of it until then', async () => {
  // The page is asked how it looks at the moment it is left.
  await staff.inEveryPage("addEventListener('pagehide', () => { sessionStorage.left = getComputedStyle(document.documentElement).display; })");
  await staff.open('/admin/settings');
  await staff.type(PHONE, '555-MAIN');
  await staff.read("history.replaceState(null, '')"); // as in a page from before the update
  await choose('hill');
  await staff.open('/admin/people');
  expect(await staff.read('sessionStorage.left')).toBe('block');
  await staff.back();
  expect([await staff.value(CAMPUS), await staff.value(PHONE)]).toEqual(['hill', '555-HILL']);
  expect(await staff.read('sessionStorage.left')).toBe('none');
});

it('opens a reloaded page afresh once when its campus is another one or unknown, and not otherwise', async () => {
  const type = () => staff.read("performance.getEntriesByType('navigation')[0].type");
  await staff.open('/admin/settings');
  await staff.reload();
  expect(await type()).toBe('reload');
  await staff.read("history.replaceState(null, '')");
  await staff.reload();
  expect(await type()).toBe('navigate');
  await choose('hill');
  await staff.reload();
  expect([await type(), await staff.value(CAMPUS)]).toEqual(['navigate', 'hill']);
});
