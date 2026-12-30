// The dashboard's backup line against the BUILT worker. The shared e2e config has
// no backup values, so this file turns them on in the isolate's own env.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { get } from './helpers';
import { runBackup } from '../../src/lib/backup';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';

const vars = env as unknown as Record<string, string | undefined>;
const CONFIG = { CF_ACCOUNT_ID: 'acct123', D1_DATABASE_ID: 'db456', D1_EXPORT_TOKEN: 'token789' };
const HOUR = 3_600_000;

async function dashboard(id: number, email: string, campus?: string): Promise<{ status: number; state?: string; text: string }> {
  const jwt = await mintSession(vars.SESSION_SECRET!, { id, email, sessionEpoch: 0 });
  const res = await get('/admin', { cookie: `${SESSION_COOKIE}=${jwt}${campus ? `; c4c_campus=${campus}` : ''}` });
  const html = await res.text();
  const [, state, body = ''] = /<div data-backup-state="([a-z]+)"[^>]*>([\s\S]*?)<\/div>/.exec(html) ?? [];
  return { status: res.status, state, text: body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() };
}
const superAdmin = (campus?: string) => dashboard(1, 'admin@example.com', campus);

const job = (hoursAgo: number, ...script: (() => Response)[]) => runBackup(
  { ...CONFIG, MEDIA: env.MEDIA, DB: env.DB },
  new Date(Date.now() - hoursAgo * HOUR),
  (async () => script.shift()!()) as unknown as typeof fetch,
);
const succeed = (hoursAgo: number) => job(
  hoursAgo,
  () => Response.json({ result: { signed_url: 'https://storage.example.com/dump.sql?sig=abc123' } }),
  () => new Response('-- dump'),
);
const fail = (hoursAgo: number) => job(
  hoursAgo,
  () => new Response('Bearer token789 https://storage.example.com/dump.sql?sig=abc123', { status: 401 }),
);

beforeEach(async () => {
  Object.assign(vars, CONFIG);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM settings WHERE key LIKE 'backup.%'"),
    env.DB.prepare("INSERT INTO campuses (id, slug, name) VALUES (2, 'north', 'North') ON CONFLICT DO NOTHING"),
    env.DB.prepare(`INSERT INTO people (id, first_name, last_name, display_name, email, role, super_admin) VALUES
      (60, 'Nora', 'North', 'Nora North', 'nora.north@example.com', 'admin', 0),
      (61, 'Eddie', 'Editor', 'Eddie Editor', 'eddie.editor@example.com', 'editor', 0) ON CONFLICT DO NOTHING`),
    env.DB.prepare(`INSERT INTO campus_memberships (campus_id, person_id, role, active) VALUES (2, 60, 'admin', 1), (2, 61, 'editor', 1)
      ON CONFLICT DO NOTHING`),
  ]);
});
afterEach(() => { for (const key of Object.keys(CONFIG)) delete vars[key]; });

describe('/admin backup status', () => {
  it('reports a short download without recording a successful backup', async () => {
    await job(1,
      () => Response.json({ result: { signed_url: 'https://storage.invalid/dump' } }),
      () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('CREATE TAB'));
          controller.close();
        },
      }), { headers: { 'content-length': '100' } }),
    );
    expect(await superAdmin()).toMatchObject({ state: 'failed', text: expect.stringContaining('No backup has succeeded yet') });
    expect(await env.DB.prepare("SELECT key FROM settings WHERE key LIKE 'backup.%'").raw()).toEqual([['backup.last_failure']]);
    expect((await env.MEDIA.list({ prefix: 'backups/' })).objects).toHaveLength(0);
  });

  it('shows each state to a super admin', async () => {
    expect(await superAdmin()).toMatchObject({ status: 200, state: 'never', text: expect.stringContaining('none has run yet') });
    const page = async () => (await get('/admin', { cookie: `${SESSION_COOKIE}=${await mintSession(vars.SESSION_SECRET!, { id: 1, email: 'admin@example.com', sessionEpoch: 0 })}` })).text();
    expect(await page()).not.toContain('docs/restore.md');
    await succeed(72);
    expect(await superAdmin()).toMatchObject({ state: 'stale', text: expect.stringMatching(/more than two days.*\(3 days ago\)/) });
    await succeed(7);
    expect(await superAdmin()).toMatchObject({ state: 'ok', text: expect.stringMatching(/^Last export stored: .*\(7 hours ago\)\.$/) });
    const stored = await page();
    expect(stored).toContain('No matching row counts were confirmed for this backup');
    expect(stored).toContain('Practice restoring a backup into an empty database with npm run restore. The steps are in docs/restore.md.');
    await fail(1);
    const failed = await superAdmin();
    expect(failed).toMatchObject({ state: 'failed', text: expect.stringMatching(/failed\. Cloudflare refused the export token.*Last export stored/) });
    expect(failed.text).not.toMatch(/token789|Bearer|https?:|abc123/);
  });

  it('shows export risks alongside stored backups', async () => {
    await env.DB.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('backup.last_success',?)")
      .bind(JSON.stringify({ at: new Date().toISOString(), key: 'backups/2030-01-01.sql', manifest: 'matched',
        review: { affected: 1, examples: ['people:7:display_name'] } })).run();
    const jwt = await mintSession(vars.SESSION_SECRET!, { id: 1, email: 'admin@example.com', sessionEpoch: 0 });
    const page = await get('/admin', { cookie: SESSION_COOKIE + '=' + jwt });
    expect(await page.text()).toMatch(/Check line breaks, NUL characters and large numbers in these rows.*people:7:display_name/);

    await env.DB.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('backup.last_success',?)")
      .bind(JSON.stringify({ at: new Date().toISOString(), key: 'backups/2030-01-01.sql', manifest: 'matched',
        review: { affected: 32, examples: [] } })).run();
    const many = await (await get('/admin', { cookie: SESSION_COOKIE + '=' + jwt })).text();
    expect(many).toContain('Check line breaks, NUL characters and large numbers before use. 32 rows are affected, too many to list here.');
    expect(many).not.toContain('in these rows');
  });

  it('shows the site-wide record in every campus, never that campus’s own settings', async () => {
    await env.DB.prepare("INSERT OR REPLACE INTO campus_settings (campus_id, key, value) VALUES (2, 'backup.last_success', ?)")
      .bind(JSON.stringify({ at: new Date().toISOString(), key: 'backups/2020-01-01.sql', size: 1 })).run();
    await fail(1);
    for (const campus of ['all', 'main', 'north']) {
      const view = await superAdmin(campus);
      expect(view, campus).toMatchObject({ status: 200, state: 'failed', text: expect.stringContaining('No backup has succeeded yet') });
    }
  });

  it('shows nothing to a campus admin, a limited admin or an editor', async () => {
    await fail(1);
    expect(await dashboard(60, 'nora.north@example.com', 'north')).toMatchObject({ status: 200, state: undefined });
    expect(await dashboard(61, 'eddie.editor@example.com', 'north')).toMatchObject({ status: 200, state: undefined });
    expect(await dashboard(11, 'lydia.kwan@example.com')).toMatchObject({ status: 200, state: undefined });
  });

  it('shows nothing when backups are not configured', async () => {
    await fail(1);
    delete vars.D1_EXPORT_TOKEN;
    expect(await superAdmin()).toMatchObject({ status: 200, state: undefined });
  });
});
