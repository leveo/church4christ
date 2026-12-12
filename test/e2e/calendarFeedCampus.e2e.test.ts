// The calendar feed is fetched by a calendar app, which sends no cookie. The feed can
// only find its person in the right campus when the link itself names that campus.
import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get } from './helpers';

const SECRET = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
const TOKEN = 'feednorth0000000000000000000000ab';
const EMAIL = 'nia.feed-north@example.com';

async function session(id: number, email: string): Promise<string> {
  return `${SESSION_COOKIE}=${await mintSession(SECRET, { id, email, sessionEpoch: 0 })}`;
}

const feedLink = (html: string): string => /id="cal-feed-url"[^>]*\bvalue="([^"]+)"/.exec(html)?.[1] ?? '';

beforeAll(async () => {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO campuses (id, slug, name) VALUES (9201, 'feed-north', 'Feed North')"),
    // The insert trigger gives this person a membership in the home campus only.
    env.DB.prepare(`
      INSERT INTO people (id, first_name, last_name, display_name, email, role, active, home_campus_id, calendar_token)
      VALUES (9250, 'Nia', 'North', 'Nia North', ?1, 'member', 1, 9201, ?2)
    `).bind(EMAIL, TOKEN),
  ]);
});

describe('calendar subscription link', () => {
  it('names the campus for a member of another campus, and then works without a cookie', async () => {
    const page = await get('/en/my/calendar', { cookie: `${await session(9250, EMAIL)}; c4c_campus=feed-north` });
    expect(page.status).toBe(200);
    const html = await page.text();
    const link = new URL(feedLink(html));
    expect(link.pathname).toBe(`/cal/${TOKEN}.ics`);
    expect(link.searchParams.get('campus')).toBe('feed-north');
    expect(html).toContain(`webcal://${link.host}/cal/${TOKEN}.ics?campus=feed-north`);
    expect(html).toContain(encodeURIComponent(`/cal/${TOKEN}.ics?campus=feed-north`));

    const feed = await get(`${link.pathname}${link.search}`);
    expect(feed.status).toBe(200);
    expect(feed.headers.get('content-type')).toContain('text/calendar');
    // Without the campus the person is looked up in the default campus and is not there.
    expect((await get(link.pathname)).status).toBe(404);
  });

  it('stays as it was in the default campus', async () => {
    await env.DB.prepare("UPDATE people SET calendar_token = 'feedmain00000000000000000000000ab' WHERE id = 3").run();
    const page = await get('/en/my/calendar', { cookie: await session(3, 'sarah.johnson@example.com') });
    expect(page.status).toBe(200);
    const link = new URL(feedLink(await page.text()));
    expect(`${link.pathname}${link.search}`).toBe('/cal/feedmain00000000000000000000000ab.ics');
    expect((await get(link.pathname)).status).toBe(200);
  });
});
