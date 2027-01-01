// Every D1 statement is a network round trip and D1 Free caps statements per invocation,
// so what a request pays before its page does any work is a budget. Each bound lists the
// statements it allows. A bound that has to grow needs a reason: the usual cause is a
// setting read again by a layout, a header or a footer.
import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { upsertCampusMembership } from '../../src/lib/campusDb';
import { get, send } from './helpers';
import { measure, type MeasuredRequest } from './queryCounter';

const SECRET = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
const MEDIA = (env as unknown as { MEDIA: R2Bucket }).MEDIA;

async function cookieFor(id: number, email: string): Promise<string> {
  return `${SESSION_COOKIE}=${await mintSession(SECRET, { id, email, sessionEpoch: 0 })}`;
}

let admin = ''; // person 1: super admin, all-campus mode
let member = ''; // person 3: ordinary member of the default campus

const siteReads = (r: MeasuredRequest) => r.queries.filter((q) => /"(?:site\.(?!demo_content)|nav\.items)/u.test(q));
const teamReads = (r: MeasuredRequest) => r.queries.filter((q) => q.startsWith('SELECT tm.team_id, tm.is_leader'));
const campusReads = (r: MeasuredRequest) => r.queries.filter((q) => /campuses|campus_modules|FROM campus_memberships/u.test(q));

function expectWithin(r: MeasuredRequest, budget: number): void {
  expect(r.queries.length, `\n${r.queries.join('\n')}\n`).toBeLessThanOrEqual(budget);
  expect(r.duplicates).toEqual([]);
}

beforeAll(async () => {
  admin = await cookieFor(1, 'pastor.david@example.com');
  member = await cookieFor(3, 'sarah.johnson@example.com');
  await env.DB.batch([
    env.DB.prepare("UPDATE people SET calendar_token = 'count-token' WHERE id = 3"),
    env.DB.prepare("INSERT INTO settings (key, value) VALUES ('module.registration', '1') ON CONFLICT(key) DO UPDATE SET value = '1'"),
    env.DB.prepare("INSERT INTO campuses (id, slug, name) VALUES (9001, 'north-count', 'North'), (9002, 'south-count', 'South')"),
    env.DB.prepare(`INSERT INTO campus_settings (campus_id, key, value) VALUES
      (9001, 'site.name.en', 'North Chapel'), (9001, 'site.logo_image_key', 'uploads/north.png'),
      (9001, 'nav.items', '[{"type":"link","url":"/north-only","label":{"en":"North link","zh":""}}]'),
      (9002, 'site.name.en', 'South Chapel'), (9002, 'site.logo_image_key', 'uploads/south.png'),
      (9002, 'nav.items', '[{"type":"link","url":"/south-only","label":{"en":"South link","zh":""}}]')`),
  ]);
  for (const campusId of [9001, 9002]) {
    await upsertCampusMembership(env.DB, { campusId, personId: 3, role: 'member', finance: false, adminAreas: [], active: true });
  }
  await MEDIA.put('uploads/count.png', 'bytes', { httpMetadata: { contentType: 'image/png' } });
});

describe('queries per page', () => {
  it('anonymous home page', async () => {
    const r = await measure('/en/');
    expect(r.status).toBe(200);
    // campus with its module switches; site settings; announcements, events, latest
    // sermon, ministries
    expectWithin(r, 6);
    expect(siteReads(r)).toHaveLength(1);
    expect(campusReads(r)).toHaveLength(1);
  });

  it('anonymous localized content pages', async () => {
    // campus with its module switches; demo-content switch; site settings
    for (const path of ['/zh/about', '/en/visit', '/en/give']) {
      const r = await measure(path);
      expect(r.status, path).toBe(200);
      expectWithin(r, 3);
      expect(siteReads(r), path).toHaveLength(1);
    }
  });

  it('admin page for a super admin', async () => {
    const r = await measure('/admin/people', { cookie: admin });
    expect(r.status).toBe(200);
    // person; teams; people list; households without an adult; logo; campuses for the switcher
    expectWithin(r, 6);
    expect(teamReads(r)).toHaveLength(1);
  });

  it('signed-in campus member pages', async () => {
    // Before any page work: person; campus with membership and module switches; teams.
    // /app adds: tab settings; site settings; announcements; latest sermon.
    const app = await measure('/en/app', { cookie: member });
    expect(app.status).toBe(200);
    expectWithin(app, 7);
    expect(campusReads(app)).toHaveLength(1);
    expect(teamReads(app)).toHaveLength(1);
    expect(siteReads(app)).toHaveLength(1);

    // /my adds: site settings and seven lists of its own.
    const my = await measure('/en/my', { cookie: member });
    expect(my.status).toBe(200);
    expectWithin(my, 11);
    expect(teamReads(my)).toHaveLength(1);
    expect(siteReads(my)).toHaveLength(1);
  });

  it('the choice for links in emails is read only when such a link would be refused', async () => {
    const rule = (r: MeasuredRequest) => r.queries.filter((q) => q.includes('campus.email_links'));
    await env.DB.prepare("INSERT INTO campuses (id, slug, name) VALUES (9003, 'west-count', 'West')").run();
    for (const [path, headers] of [['/en/', {}], ['/en/signin?campus=west-count', {}], ['/en/signin?campus=north-count', { cookie: member }], ['/en/my', { cookie: member }], ['/en/signin?campus=west-count', { cookie: admin }]] as const) {
      expect(rule(await measure(path, headers)), path).toEqual([]);
    }
    expect(rule(await measure('/en/signin?campus=west-count', { cookie: member }))).toHaveLength(1);
  });

  it('a setting saved by an admin shows on the very next request', async () => {
    const north = { cookie: 'c4c_campus=north-count' };
    expect((await measure('/en/about', north)).body).toContain('North Chapel');
    await env.DB.prepare("UPDATE campus_settings SET value = 'Renamed Chapel' WHERE campus_id = 9001 AND key = 'site.name.en'").run();
    const { body } = await measure('/en/about', north);
    expect(body).toContain('Renamed Chapel');
    expect(body).not.toContain('North Chapel');
    await env.DB.prepare("UPDATE campus_settings SET value = 'North Chapel' WHERE campus_id = 9001 AND key = 'site.name.en'").run();
  });
});

describe('queries for files and feeds', () => {
  it('uploaded media reads no database, signed in or not', async () => {
    for (const headers of [{}, { cookie: member }, { cookie: admin }] as Record<string, string>[]) {
      const r = await measure('/media/uploads/count.png', headers);
      expect(r.status).toBe(200);
      expect(r.body).toBe('bytes');
      expect(r.queries).toEqual([]);
      expect(r.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
      expect(r.headers.get('x-frame-options')).toBe('DENY');
      expect(r.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');

      const again = await measure('/media/uploads/count.png', { ...headers, 'if-none-match': r.headers.get('etag')! });
      expect([again.status, again.body, again.queries]).toEqual([304, '', []]);
      expect(again.headers.get('x-content-type-options')).toBe('nosniff');
    }
  });

  it('skipping the session and campus opens no other stored object', async () => {
    await MEDIA.put('backups/2026-01-01.sql', 'SECRET');
    await MEDIA.put('group-files/1/abc', 'SECRET');
    for (const path of [
      '/media/backups/2026-01-01.sql', '/media/group-files/1/abc',
      '/media/uploads/%2e%2e/backups/2026-01-01.sql', '/media/uploads/%2e%2e%2fbackups/2026-01-01.sql',
    ]) {
      for (const headers of [{}, { cookie: admin }, { 'if-none-match': '*' }] as Record<string, string>[]) {
        const r = await measure(path, headers);
        expect(r.status, path).toBe(404);
        expect(r.body).not.toContain('SECRET');
      }
    }
    // Only downloads take the short path; a write still meets the CSRF check.
    expect((await send('https://church.example/media/uploads/count.png', { method: 'POST' })).status).toBe(403);
  });

  it('calendar feed and registration QR resolve the campus once', async () => {
    const feed = await measure('/cal/count-token.ics');
    expect(feed.status).toBe(200);
    expectWithin(feed, 10); // campus with its module switches; person; eight schedule reads
    expect(campusReads(feed)[0]).toContain('campus_modules');

    const qr = await measure('/register/qr/1/ABC-123456.png');
    expect(qr.status).toBe(404);
    expectWithin(qr, 2); // campus with its module switches; the registration lookup
  });
});

describe('site settings never cross campuses in one isolate', () => {
  const NORTH = ['North Chapel', 'uploads/north.png', '/north-only'];
  const SOUTH = ['South Chapel', 'uploads/south.png', '/south-only'];

  function expectOnly(body: string, shown: string[], hidden: string[]): void {
    for (const text of shown) expect(body).toContain(text);
    for (const text of hidden) expect(body).not.toContain(text);
  }

  it('keeps alternating anonymous and member requests apart', async () => {
    for (const cookie of ['', member]) {
      for (let round = 0; round < 2; round++) {
        expectOnly((await measure('/en/about?campus=north-count', { cookie })).body, NORTH, SOUTH);
        expectOnly((await measure('/en/about?campus=south-count', { cookie })).body, SOUTH, NORTH);
        expectOnly((await measure('/en/about', { cookie })).body, [], [...NORTH, ...SOUTH]);
      }
    }
  });

  it('keeps concurrent requests, and the all-campus view, apart', async () => {
    const body = async (path: string, cookie = '') => (await get(path, { cookie })).text();
    const [north, south, all, north2] = await Promise.all([
      body('/en/about?campus=north-count'), body('/en/about?campus=south-count'),
      body('/en/about?campus=all', admin), body('/en/about?campus=north-count', member),
    ]);
    expectOnly(north, NORTH, SOUTH);
    expectOnly(south, SOUTH, NORTH);
    expectOnly(all, [], [...NORTH, ...SOUTH]);
    expectOnly(north2, NORTH, SOUTH);
  });
});
