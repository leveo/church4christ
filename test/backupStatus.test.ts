// The nightly backup's outcome, as the application can read it (workers project,
// live D1 + R2). The job swallows every failure, so without this record a church
// could lose its backups for months and see nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { loadBackupNotice, runBackup } from '../src/lib/backup';
import { BACKUP_STALE_AFTER_MS, readBackupStatus } from '../src/lib/backupStatus.mjs';
import { scopeDatabase } from '../src/lib/campusScope';
import { formatAgo } from '../src/lib/dates';
import { SUPPORTED_LOCALES } from '../src/lib/locales';

const configured = {
  CF_ACCOUNT_ID: 'acct123',
  D1_DATABASE_ID: 'db456',
  D1_EXPORT_TOKEN: 'token789',
  MEDIA: env.MEDIA,
  DB: env.DB,
};
const NIGHT_1 = new Date('2026-07-01T09:00:00Z');
const NIGHT_2 = new Date('2026-07-02T09:00:00Z');
const NIGHT_3 = new Date('2026-07-03T09:00:00Z');

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const scripted = (...script: (() => Response)[]) => (async () => script.shift()!()) as unknown as typeof fetch;
const succeeds = () => scripted(
  () => json({ result: { success: true, at_bookmark: 'bm', signed_url: 'https://storage.example.com/dump.sql' } }),
  () => new Response('-- dump', { headers: { 'content-length': '7' } }),
);
const refused = (status = 401) => scripted(() => json({ errors: [{ message: 'bad token' }] }, status));

const storedRows = async () =>
  (await env.DB.prepare("SELECT key, value FROM settings WHERE key LIKE 'backup.%' ORDER BY key")
    .all<{ key: string; value: string }>()).results;

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM settings WHERE key LIKE 'backup.%'").run();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('runBackup records its outcome', () => {
  it('leaves a failed run where the application can read it, and a later success clears it', async () => {
    await runBackup(configured, NIGHT_1, refused());
    expect((await storedRows()).map((row) => row.key)).toEqual(['backup.last_failure']);

    await runBackup(configured, NIGHT_2, succeeds());
    expect((await storedRows()).map((row) => row.key)).toEqual(['backup.last_success']);
  });

  it('keeps the last success, with its key and size, beside a newer failure', async () => {
    await runBackup(configured, NIGHT_1, succeeds());
    await runBackup(configured, NIGHT_2, refused());
    expect(await readBackupStatus(env.DB, NIGHT_2)).toEqual({
      state: 'failed',
      success: { at: NIGHT_1, key: 'backups/2026-07-01.sql', size: 7 },
      failure: { at: NIGHT_2, reason: 'token', status: 401 },
    });
  });

  it.each<[string, typeof fetch, string, number | null]>([
    ['a refused token', refused(403), 'token', 403],
    ['a missing database', refused(404), 'database', 404],
    ['another HTTP error', refused(500), 'request', 500],
    ['an error Cloudflare reports', scripted(() => json({ result: { status: 'error', error: 'boom' } })), 'export', null],
    ['an export that never finishes', (async () => json({ result: { at_bookmark: 'bm' } })) as typeof fetch, 'timeout', null],
    ['the overall deadline', scripted(() => { throw new DOMException('timed out', 'TimeoutError'); }), 'timeout', null],
    ['a deadline hit during the download', scripted(
      () => json({ result: { signed_url: 'https://storage.example.com/dump.sql' } }),
      () => { throw new DOMException('timed out', 'TimeoutError'); },
    ), 'timeout', null],
    ['a failed download', scripted(
      () => json({ result: { signed_url: 'https://storage.example.com/dump.sql' } }),
      () => new Response('gone', { status: 410 }),
    ), 'copy', null],
  ])('names the reason for %s', async (_name, fetcher, reason, status) => {
    await runBackup(configured, NIGHT_1, fetcher, async () => {});
    expect((await readBackupStatus(env.DB, NIGHT_1)).failure).toEqual({ at: NIGHT_1, reason, status });
  });

  it('never stores error text, so no token or signed URL can reach the dashboard', async () => {
    const logged = vi.spyOn(console,'error').mockImplementation(() => {});
    const secret = 'Bearer token789 https://storage.example.com/dump.sql?X-Amz-Signature=abc123';
    const leaks: (typeof fetch)[] = [
      scripted(() => { throw new Error(secret); }),
      scripted(() => new Response(secret, { status: 401 })),
      scripted(() => json({ result: { status: 'error', error: secret } })),
      scripted(() => json({ result: { signed_url: 'https://storage.example.com/dump.sql' } }), () => { throw new Error(secret); }),
    ];
    for (const fetcher of leaks) {
      await runBackup(configured, NIGHT_1, fetcher);
      const [row] = await storedRows();
      expect(Object.keys(JSON.parse(row.value))).toEqual(['at', 'reason', 'status']);
      expect(JSON.stringify(logged.mock.calls)).not.toContain(secret);
      expect(row.value).not.toMatch(/token789|Bearer|https?:|Signature|abc123/);
    }
  });

  it('never throws when the outcome cannot be recorded, and still keeps the backup', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = { prepare() { throw new Error('D1 is down'); }, batch() { throw new Error('D1 is down'); } };
    const DB = broken as unknown as D1Database;
    await env.MEDIA.delete('backups/2026-07-03.sql');
    await expect(runBackup({ ...configured, DB }, NIGHT_3, succeeds())).resolves.toBeUndefined();
    expect(await env.MEDIA.head('backups/2026-07-03.sql')).not.toBeNull();
    await expect(runBackup({ ...configured, DB }, NIGHT_3, refused())).resolves.toBeUndefined();
    expect(logged).toHaveBeenCalledWith('backup outcome not recorded');
  });

  it('records nothing when backups are not configured', async () => {
    await runBackup({ MEDIA: env.MEDIA, DB: env.DB }, NIGHT_1, refused());
    expect(await storedRows()).toEqual([]);
  });
});

describe('backup state', () => {
  it('tolerates one missed night and then calls the backup stale', async () => {
    expect((await readBackupStatus(env.DB, NIGHT_1)).state).toBe('never');
    await runBackup(configured, NIGHT_1, succeeds());
    expect((await readBackupStatus(env.DB, NIGHT_3)).state).toBe('ok');
    const limit = NIGHT_1.getTime() + BACKUP_STALE_AFTER_MS;
    expect((await readBackupStatus(env.DB, new Date(limit))).state).toBe('ok');
    expect((await readBackupStatus(env.DB, new Date(limit + 1))).state).toBe('stale');
  });

  it('treats unreadable rows as no record', async () => {
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('backup.last_success', 'nope'), ('backup.last_failure', ?)")
      .bind(JSON.stringify({ at: NIGHT_1.toISOString(), reason: 'Bearer token789', status: 401 })).run();
    expect(await readBackupStatus(env.DB, NIGHT_1)).toEqual({ state: 'never', success: null, failure: null });
  });
});

describe('loadBackupNotice', () => {
  const superAdmin = { backend: 'd1', isSuperAdmin: true } as const;
  beforeEach(() => runBackup(configured, NIGHT_1, refused()));

  it('is for super admins on a configured D1 deployment only', async () => {
    expect((await loadBackupNotice(env.DB, configured, superAdmin, NIGHT_1))?.state).toBe('failed');
    expect(await loadBackupNotice(env.DB, configured, { ...superAdmin, isSuperAdmin: false }, NIGHT_1)).toBeNull();
    expect(await loadBackupNotice(env.DB, configured, { ...superAdmin, backend: 'supabase' }, NIGHT_1)).toBeNull();
    for (const key of ['CF_ACCOUNT_ID', 'D1_DATABASE_ID', 'D1_EXPORT_TOKEN']) {
      expect(await loadBackupNotice(env.DB, { ...configured, [key]: undefined }, superAdmin, NIGHT_1)).toBeNull();
    }
  });

  it('hides the notice instead of breaking the dashboard when the read fails', async () => {
    const DB = { prepare() { throw new Error('D1 is down'); } } as unknown as D1Database;
    expect(await loadBackupNotice(DB, configured, superAdmin, NIGHT_1)).toBeNull();
  });

  it('is site-wide: a second campus keeps its own settings out of the record', async () => {
    await env.DB.prepare("INSERT INTO campuses (id, slug, name) VALUES (2, 'north', 'North') ON CONFLICT DO NOTHING").run();
    expect((await readBackupStatus(scopeDatabase(env.DB, 2), NIGHT_1)).state).toBe('never');
    expect((await readBackupStatus(env.DB, NIGHT_1)).state).toBe('failed');
  });
});

describe('formatAgo', () => {
  const at = new Date('2026-07-01T09:00:00Z');
  const after = (hours: number) => new Date(at.getTime() + hours * 3_600_000);

  it('counts whole hours, then whole days', () => {
    expect(formatAgo(at, 'en', after(7.9))).toBe('7 hours ago');
    expect(formatAgo(at, 'en', after(47))).toBe('47 hours ago');
    expect(formatAgo(at, 'en', after(71))).toBe('2 days ago');
    expect(formatAgo(at, 'zh', after(72))).toBe('3天前');
  });

  it('has words for every interface language', () => {
    const words = SUPPORTED_LOCALES.map((locale) => formatAgo(at, locale, after(72)));
    // Malay and Indonesian may agree; nothing but English may read as English.
    expect(words.filter((word) => word === '3 days ago')).toHaveLength(1);
    expect(words.every((word) => word.includes('3'))).toBe(true);
  });
});

describe('nightly backup inventory', () => {
  it.each(['same', 'moved', 'storage failure'])('records SQL storage separately from the manifest (%s)', async scenario => {
    const day = new Date('2032-03-04T00:00:00Z');
    const key = 'backups/2032-03-04.sql';
    await env.MEDIA.delete(key + '.manifest.json');
    const fetcher = (async (url: string, init: RequestInit) => {
      if (url.endsWith('/export')) return json({ result: { at_bookmark: 'same', signed_url: 'https://storage.invalid/data' } });
      if (url.endsWith('/data')) return new Response('test dump');
      if (url.endsWith('/bookmark')) return json({ result: { bookmark: scenario === 'moved' ? 'later' : 'same' } });
      const { sql } = JSON.parse(String(init.body));
      return json({ result: [await env.DB.prepare(sql).all()] });
    }) as unknown as typeof fetch;
    const media = new Proxy(env.MEDIA, { get(bucket, property) {
      if (property === 'put' && scenario === 'storage failure') return () => { throw new Error('unavailable'); };
      const value = Reflect.get(bucket, property);
      return typeof value === 'function' ? value.bind(bucket) : value;
    } });
    await env.DB.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('danger',?)").bind('private\\nline\n').run();
    await runBackup({ ...configured, MEDIA: media }, day, fetcher);
    expect(await (await env.MEDIA.get(key))?.text()).toBe('test dump');
    const status = await readBackupStatus(env.DB, day);
    expect(status.state).toBe('ok');
    const stored = await env.MEDIA.get(key + '.manifest.json');
    if (scenario === 'storage failure') {
      expect(stored).toBeNull();
      expect(status.success?.manifest).toBeUndefined();
    } else {
      const snapshot = scenario === 'same' ? 'matched' : 'unconfirmed';
      expect(status.success?.manifest).toBe(snapshot);
      expect(status.success?.review).toMatchObject({ affected: 1, examples: [expect.stringMatching(/^settings:\d+:value$/)] });
      expect(JSON.stringify(status)).not.toContain('private');
      const history = await env.DB.prepare('SELECT name FROM d1_migrations ORDER BY id').all<{ name: string }>();
      expect(await stored?.json()).toMatchObject({
        snapshot, counts: { d1_migrations: history.results.length }, latestMigration: history.results.at(-1)!.name,
      });
    }
  });
});
