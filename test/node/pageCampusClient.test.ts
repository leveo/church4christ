// Script changes of a staff page: they name the page's campus and say that a script is waiting,
// so that a refusal comes back as a message even where the browser sends no Sec-Fetch headers.
import { afterEach, expect, it, vi } from 'vitest';
import { staffFetch } from '../../src/lib/pageCampusClient';

afterEach(() => vi.unstubAllGlobals());

it('sends the campus of the page and asks for an answer a script can read', async () => {
  const fetch = vi.fn(async (_url: URL, _init: RequestInit) => new Response('ok'));
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('window', { location: { href: 'https://church.example/admin/prayer-wall?page_campus=9' } });
  vi.stubGlobal('document', { querySelector: (selector: string) => (selector.startsWith('meta') ? { content: '7' } : null) });
  await staffFetch('/admin/prayer-wall?page_campus=9', { method: 'POST', body: new URLSearchParams({ id: '1' }) });
  await staffFetch('/admin/x', { method: 'POST', headers: { accept: 'text/csv', 'content-type': 'application/json' }, body: '{}' });
  const [first, second] = fetch.mock.calls;
  expect(String(first[0])).toBe('https://church.example/admin/prayer-wall?page_campus=7');
  expect(new Headers(first[1].headers).get('accept')).toBe('application/json');
  expect(first[1].method).toBe('POST');
  expect(Object.fromEntries(new Headers(second[1].headers))).toEqual({ accept: 'text/csv', 'content-type': 'application/json' });
});

it('shows a refusal, and takes it away when the page sends again', async () => {
  let shown: { textContent?: string; remove: () => void } | null = null;
  const main = { appendChild: (notice: typeof shown) => { shown = notice; } };
  vi.stubGlobal('window', { location: { href: 'https://church.example/admin/x' } });
  vi.stubGlobal('document', {
    querySelector: (selector: string) => (selector.startsWith('meta') ? { content: '7' } : selector === 'main' ? main : shown),
    createElement: () => ({ dataset: {}, setAttribute() {}, remove() { shown = null; } }),
  });
  const answers = [Response.json({ code: 'campus_changed', error: 'Nothing was saved.' }, { status: 409 }), Response.json({ ok: true })];
  vi.stubGlobal('fetch', async () => answers.shift());
  const notice = () => shown?.textContent;
  await staffFetch('/admin/x', { method: 'POST' });
  expect(notice()).toBe('Nothing was saved.');
  await staffFetch('/admin/x', { method: 'POST' });
  expect(notice()).toBeUndefined();
});
