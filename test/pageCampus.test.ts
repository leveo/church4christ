import { expect, it } from 'vitest';
import { loadDict } from '../src/lib/i18n';
import { SUPPORTED_LOCALES } from '../src/lib/locales';
import { campusAction, carryPageCampus, isStaffRoute, pageCampusChanged, sentPageCampus } from '../src/lib/pageCampus';

const page = new URL('https://church.example/admin/events?tab=a&page_campus=1&q=%22x%22');

it.each([
  [null, '/admin/events?tab=a&amp;q=%22x%22&amp;page_campus=2'],
  ['', '/admin/events?tab=a&amp;q=%22x%22&amp;page_campus=2'],
  ['?tab=b', '/admin/events?tab=b&amp;page_campus=2'],
  ['/admin/attendance/count', '/admin/attendance/count?page_campus=2'],
  ['/admin/x?a=1&amp;page_campus=1&amp;b=2#list', '/admin/x?a=1&amp;b=2&amp;page_campus=2#list'],
  ['/zh/serve/plans', '/zh/serve/plans?page_campus=2'],
  ['/campus/switch', null],
  ['/signout', null],
  ['https://pay.example/admin/x', null],
  ['//pay.example/admin/x', null],
])('puts the campus of the page into the form action %s', (action, expected) => {
  expect(campusAction(action, page, '2')).toBe(expected);
});

it('adds the campus to POST forms, templates and the head, and to nothing else', async () => {
  const html = '<head><title>x</title></head><body><form method="POST" action="/admin/a?x=1&amp;y=2"></form><form method="get" action="/admin/b"></form>'
    + '<template><form method="post"></form></template><form method="post" action="/signout"></form></body>';
  const out = await carryPageCampus(new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    new URL('https://church.example/admin/a'), 'all').text();
  expect(out).toMatch(/<title>x<\/title><meta name="page_campus" content="all"><script>[^<]*<\/script><\/head>/);
  expect(out).toContain('action="/admin/a?x=1&amp;y=2&amp;page_campus=all"');
  expect(out).toContain('<template><form method="post" action="/admin/a?page_campus=all">');
  expect(out.match(/page_campus=/g)).toHaveLength(2);
  const csv = new Response('<form method="post">', { headers: { 'content-type': 'text/csv' } });
  expect(carryPageCampus(csv, page, '1')).toBe(csv);
});

it('reads one value from the request', () => {
  const sent = (query: string) => sentPageCampus(new URL('https://church.example/admin' + query));
  expect([sent(''), sent('?page_campus=7'), sent('?page_campus=7&page_campus=8')]).toEqual([null, '7', '']);
});

it('leaves public and member pages alone', () => {
  for (const path of ['/', '/my/prayer', '/profile', '/register/3', '/groups/3', '/signout', '/campus/switch', '/kiosk/a/household/1', '/administrator']) {
    expect(isStaffRoute(path), path).toBe(false);
  }
});

const campus = { mode: 'campus' as const, campus: { id: 2, slug: 'hill', name: 'Hill <b>', active: 1, isDefault: 0 } };

it('gives back what was entered, escaped, without credentials', async () => {
  const body = new FormData();
  for (const [name, value] of Object.entries({
    action: 'save', id: '9', person_id: '77', 'giving.tax_id': '12-3456789', title: '</textarea><b>Picnic</b>', notes: 'one\ntwo', empty: ' ', client_secret: 'hidden-value', code: '123456',
  })) body.append(name, value);
  body.append('image', new File(['abc'], 'a.png'));
  const res = await pageCampusChanged(new Request('https://church.example/admin/events?page_campus=1', {
    method: 'POST', body, headers: { referer: 'https://church.example/admin/events?tab=a&campus=main&page_campus=1' },
  }), 'en', campus);
  expect(res.status).toBe(409);
  expect(res.headers.get('cache-control')).toBe('no-store');
  const html = await res.text();
  expect(html).toContain('Nothing was saved.');
  expect(html).toContain('&lt;/textarea&gt;&lt;b&gt;Picnic&lt;/b&gt;');
  expect(html).toContain('one\ntwo');
  expect(html).toContain('Hill &lt;b&gt;');
  expect(html).toContain('Files, passwords and codes');
  expect(html).toContain('href="/admin/events?tab=a"');
  expect(html).not.toMatch(/hidden-value|123456<|77|<b>/);
  expect(html).toContain('12-3456789');
  expect(html.match(/<textarea/g)).toHaveLength(3);
});

it('escapes the names of fields and the way back', async () => {
  const res = await pageCampusChanged(new Request('https://church.example/admin/events', {
    method: 'POST', body: new URLSearchParams({ '"><img src=x onerror=alert(1)>': 'Picnic' }),
    headers: { referer: 'https://church.example/admin/events?tab=a&copy=1' },
  }), 'en', campus);
  const html = await res.text();
  expect(html).toContain('<label>&quot;&gt;&lt;img src=x onerror=alert(1)&gt;<br>');
  expect(html).not.toContain('<img');
  expect(html).toContain('href="/admin/events?tab=a&amp;copy=1"');
});

it('shows a person number that was typed', async () => {
  const body = new URLSearchParams({ action: 'assign', version: '3', operation_id: 'op-9', assignee_person_id: '77' });
  const html = await (await pageCampusChanged(new Request('https://church.example/admin/newcomers/1', { method: 'POST', body }), 'en', campus)).text();
  expect([...html.matchAll(/<label>([^<]*)<br><textarea[^>]*>\n([^<]*)</g)].map(([, name, value]) => [name, value])).toEqual([['assignee_person_id', '77']]);
});

it('stays about as small as the request, and says when something is missing', async () => {
  const answer = async (body: string) => (await pageCampusChanged(new Request('https://church.example/admin/events', {
    method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' },
  }), 'en', campus)).text();
  const missing = 'Not everything you entered fits on this page.';
  // Very many small fields, and characters that need five times the room.
  for (const body of ['a=1&'.repeat(200_000), `notes=${'&'.repeat(300_000).replaceAll('&', '%26')}`]) {
    const html = await answer(body);
    expect(html.length).toBeLessThan(2 * body.length + 70 * 1024);
    expect(html).toContain(missing);
  }
  expect((await answer(`a=${'x'.repeat(5_000_000)}`)).length).toBeLessThan(2.1 * 1024 * 1024);
  // What does not fit does not hide the rest, and a long text is shown whole.
  const text = 'Good news. '.repeat(20_000);
  const html = await answer(new URLSearchParams({ body: text, quotes: '&'.repeat(200_000), title: 'Picnic' }).toString());
  expect(html).toContain(text);
  expect(html).toContain('\nPicnic</textarea>');
  expect(html).toContain(missing);
  expect(await answer('title=Picnic')).not.toContain(missing);
});

it('says how to get back, and to close the page on a shared computer, in every language', async () => {
  const seen = new Set<string>();
  for (const lang of SUPPORTED_LOCALES) {
    await loadDict(lang);
    const html = await (await pageCampusChanged(new Request('https://church.example/admin/sermons/3', {
      method: 'POST', body: 'title=x', headers: { referer: 'https://church.example/admin/sermons/3' },
    }), lang, campus)).text();
    const back = /<p><a href="\/admin">([^<]+)<\/a><\/p>\n<p>([^<]+)<\/p>/.exec(html);
    expect(back, lang).not.toBeNull();
    seen.add(back![1]).add(back![2]);
  }
  expect(seen.size).toBe(2 * SUPPORTED_LOCALES.length);
});

it('never gives back a code or a value the page added itself', async () => {
  const sent = {
    visitCode: 'K7Q2', visitTime: '2026-01-04 10:00:00', original_code: 'PLG-1', recoveryCode: 'R-55', rev: 'rev-9', stamp: 'stamp-9', back: 'q=back-9', country_code: '+65', notes: 'Bring water',
  };
  const res = await pageCampusChanged(new Request('https://church.example/admin/children', { method: 'POST', body: new URLSearchParams(sent) }), 'en', campus);
  const html = await res.text();
  expect([...html.matchAll(/<label>([^<]*)<br>/g)].map(([, name]) => name)).toEqual(['country_code', 'notes']);
  for (const hidden of ['K7Q2', 'PLG-1', 'R-55', 'rev-9', 'stamp-9', 'back-9']) expect(html).not.toContain(hidden);
});

it('says that a file has to be chosen again', async () => {
  const body = new FormData();
  body.append('title', 'Picnic');
  body.append('image', new File(['abc'], 'a.png'));
  const html = await (await pageCampusChanged(new Request('https://church.example/admin/events', { method: 'POST', body }), 'en', campus)).text();
  expect(html).toContain('Files, passwords and codes');
});

it('does not read a very large request, and says so', async () => {
  const html = await (await pageCampusChanged(new Request('https://church.example/admin/events', {
    method: 'POST', body: 'title=Picnic', headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(21 * 1024 * 1024) },
  }), 'en', campus)).text();
  expect(html).not.toContain('Picnic');
  expect(html).toContain('Not everything you entered fits on this page.');
});

it('answers scripts with the reason and foreign or missing referrers with the dashboard', async () => {
  const request = (headers: Record<string, string>) => new Request('https://church.example/admin/events', { method: 'POST', body: 'title=x', headers });
  for (const headers of [{ accept: 'application/json' }, { 'content-type': 'application/json' }, { 'sec-fetch-dest': 'empty' }] as Record<string, string>[]) {
    const res = await pageCampusChanged(request(headers), 'en', campus);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, code: 'campus_changed', error: expect.stringContaining('Nothing was saved.') });
  }
  // Both links: the way back, and the one to choose the earlier campus.
  for (const referer of ['https://other.example/admin/events', 'https://church.example/en/my', 'javascript:alert(1)', '']) {
    const html = await (await pageCampusChanged(request({ referer }), 'en', null)).text();
    expect([...html.matchAll(/href="([^"]*)"/g)].map(([, link]) => link), referer).toEqual(['/admin', '/admin']);
  }
  await loadDict('de');
  expect(await (await pageCampusChanged(request({}), 'de', campus)).text()).toContain('Es wurde nichts gespeichert.');
});
