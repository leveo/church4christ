// The dashboard's recent-revisions table links to each entity's editor. A switched-off module's
// pages answer 404 (src/middleware.ts), so its rows must not be listed.
import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import { MODULE_KEYS } from '../../src/lib/modules';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

const SECRET = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;

async function cookieFor(id: number, email: string): Promise<string> {
  return `${SESSION_COOKIE}=${await mintSession(SECRET, { id, email, sessionEpoch: 0 })}`;
}

/** Save through the real Modules panel: only that clears the built worker's own 60-second memo. */
async function switchOff(disabled: string[]): Promise<void> {
  const body = new URLSearchParams({ action: 'modules' });
  for (const key of MODULE_KEYS) {
    if (!disabled.includes(key)) body.append(`module.${key}`, '1');
  }
  const res = await post('/admin/settings', body.toString(), { cookie: await cookieFor(1, 'admin@example.com') });
  expect(res.status).toBe(303);
}

/** The hrefs in the dashboard's revisions table (the only table there; the menu links elsewhere). */
async function tableLinks(cookie: string): Promise<string[]> {
  const res = await get('/admin', { cookie });
  expect(res.status).toBe(200);
  const body = (await res.text()).match(/<tbody[\s\S]*?<\/tbody>/u)?.[0] ?? '';
  return [...body.matchAll(/href="([^"]+)"/gu)].map((match) => match[1]).sort();
}

/** Leave exactly these revisions: the table shows only the five newest. */
async function onlyRevisions(rows: [entity: string, id: number | string][]): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM revisions'),
    ...rows.map(([entity, id]) =>
      env.DB.prepare("INSERT INTO revisions (entity, entity_id, snapshot_json, edited_by) VALUES (?1, ?2, '{}', 'e2e')")
        .bind(entity, id)),
  ]);
}

afterEach(async () => {
  await switchOff([]);
});

describe('dashboard recent revisions and switched-off modules', () => {
  it.each([
    { module: 'bulletins', entity: 'bulletin', href: '/admin/bulletins/999' },
    { module: 'sermons', entity: 'sermon', href: '/admin/sermons/999' },
    { module: 'prayer-sheets', entity: 'prayer_sheet', href: '/admin/prayer-sheets/999' },
    { module: 'events', entity: 'event', href: '/admin/events' },
    { module: 'events', entity: 'announcement', href: '/admin/announcements' },
  ])('drops the $entity row while $module is off', async ({ module, entity, href }) => {
    await onlyRevisions([[entity, 999], ['custom_page', 'e2e-page']]);
    const admin = await cookieFor(1, 'admin@example.com');
    const editor = await cookieFor(2, 'pastor.david@example.com');
    const both = [href, '/admin/pages'].sort();
    expect(await tableLinks(admin)).toEqual(both);
    expect(await tableLinks(editor)).toEqual(both);

    await switchOff([module]);
    expect((await get(href, { cookie: admin })).status).toBe(404);
    expect(await tableLinks(admin)).toEqual(['/admin/pages']);
    expect(await tableLinks(editor)).toEqual(['/admin/pages']);
  });

  it('keeps custom page rows without the page builder: /admin/pages is core', async () => {
    await onlyRevisions([['custom_page', 'e2e-page']]);
    await switchOff(['page-builder']);
    const admin = await cookieFor(1, 'admin@example.com');
    expect(await tableLinks(admin)).toEqual(['/admin/pages']);
    expect((await get('/admin/pages', { cookie: admin })).status).toBe(200);
  });
});
