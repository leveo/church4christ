// Nightly D1→R2 backup tests (workers project, live R2 binding). Ports the
// reference stack's backup.test.ts scripted-fetch approach for runD1Backup and
// adds the runBackup cron-wrapper cases: not-configured skip, and export-error
// logged (not thrown). The dump lands under backups/ in the MEDIA bucket, which
// is unreachable through the /media route — that guard is asserted in
// test/media.test.ts ("never serves a key outside uploads/").
import { describe, it, expect, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { runD1Backup, runBackup, type BackupEnv } from '../src/lib/backup';

const backupEnv: BackupEnv = {
  CF_ACCOUNT_ID: 'acct123',
  D1_DATABASE_ID: 'db456',
  D1_EXPORT_TOKEN: 'token789',
  MEDIA: env.MEDIA,
};

type FetchStep = (url: string, init?: RequestInit) => Response;

// Scripted fetch double: call N gets script[N]; records every call for assertions.
function scriptedFetcher(script: FetchStep[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, init });
    const step = script[calls.length - 1];
    if (!step) throw new Error(`unexpected fetch call #${calls.length} to ${url}`);
    return step(url, init);
  }) as typeof fetch;
  return { fetcher, calls };
}

// Injected instead of real sleeping; `waits` records the delays asked for.
const recordWaits = () => {
  const waits: number[] = [];
  return { waits, wait: async (ms: number) => void waits.push(ms) };
};
const noWait = async () => {};

const ready: FetchStep = () =>
  json({ result: { success: true, at_bookmark: 'bm-1', signed_url: 'https://storage.example.com/dump.sql' } });

/** A dump of `chunks` × 1 MiB, produced on demand so a test can see how much was read ahead. */
function lazyDump(chunks: number, headers: Record<string, string>) {
  const state = { pulled: 0 };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (state.pulled === chunks) return controller.close();
        controller.enqueue(new Uint8Array(MIB).fill(65 + (state.pulled % 26)));
        state.pulled++;
      },
    },
    { highWaterMark: 0 },
  );
  return { state, response: new Response(body, { headers }) };
}
const MIB = 1024 * 1024;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('runD1Backup', () => {
  it('polls the export to completion and stores the dump in R2 under a UTC date key', async () => {
    const { fetcher, calls } = scriptedFetcher([
      () => json({ result: { success: false, at_bookmark: 'bm-1' } }),
      () => json({ result: { success: false, at_bookmark: 'bm-1', status: 'processing' } }),
      () => json({ result: { success: true, at_bookmark: 'bm-1', signed_url: 'https://storage.example.com/dump.sql' } }),
      () => new Response('PRAGMA foreign_keys=OFF;\nINSERT INTO users VALUES (1);'),
    ]);

    const key = await runD1Backup(backupEnv, new Date('2026-07-02T09:00:00Z'), fetcher, noWait);
    expect(key).toBe('backups/2026-07-02.sql');

    // Kickoff: correct endpoint, method, auth, and polling body.
    expect(calls[0].url).toBe('https://api.cloudflare.com/client/v4/accounts/acct123/d1/database/db456/export');
    expect(calls[0].init?.method).toBe('POST');
    expect(new Headers(calls[0].init?.headers).get('authorization')).toBe('Bearer token789');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ output_format: 'polling' });
    // One overall deadline covers every request, the dump download included.
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
    expect(calls.every((call) => call.init?.signal === calls[0].init?.signal)).toBe(true);
    // Polls carry the bookmark forward.
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({ output_format: 'polling', current_bookmark: 'bm-1' });
    expect(JSON.parse(String(calls[2].init?.body))).toEqual({ output_format: 'polling', current_bookmark: 'bm-1' });
    // The dump download hits the signed URL.
    expect(calls[3].url).toBe('https://storage.example.com/dump.sql');
    // And the object landed in the real (test) R2 binding.
    const obj = await env.MEDIA.get('backups/2026-07-02.sql');
    expect(await obj?.text()).toContain('PRAGMA foreign_keys=OFF;');
  });

  it('throws with the HTTP status when the export request is rejected', async () => {
    const { fetcher } = scriptedFetcher([() => json({ errors: [{ message: 'bad token' }] }, 401)]);
    await expect(runD1Backup(backupEnv, new Date('2026-07-02T09:00:00Z'), fetcher)).rejects.toThrow(/401/);
  });

  it('throws with the HTTP status when a poll request fails', async () => {
    const { fetcher } = scriptedFetcher([
      () => json({ result: { success: false, at_bookmark: 'bm-1' } }),
      () => json({ errors: [] }, 500),
    ]);
    await expect(runD1Backup(backupEnv, new Date('2026-07-02T09:00:00Z'), fetcher, noWait)).rejects.toThrow(/500/);
  });

  it('waits between polls, backing off to a short cap, so a slow export still completes', async () => {
    const pending: FetchStep = () => json({ result: { success: false, at_bookmark: 'bm-1', status: 'active' } }, 202);
    const { fetcher } = scriptedFetcher([
      ...Array.from({ length: 25 }, () => pending),
      ready,
      () => new Response('-- slow dump'),
    ]);
    const { waits, wait } = recordWaits();
    const key = await runD1Backup(backupEnv, new Date('2026-07-04T09:00:00Z'), fetcher, wait);
    expect(await (await env.MEDIA.get(key))?.text()).toBe('-- slow dump');
    expect(waits).toHaveLength(25);
    expect(waits.slice(0, 6)).toEqual([1_000, 2_000, 4_000, 8_000, 10_000, 10_000]);
    expect(Math.max(...waits)).toBe(10_000);
  });

  it('gives up within a bound that fits one scheduled invocation', async () => {
    const pending: FetchStep = () => json({ result: { success: false, at_bookmark: 'bm-1' } });
    const { fetcher, calls } = scriptedFetcher(Array.from({ length: 100 }, () => pending));
    const { waits, wait } = recordWaits();
    await expect(runD1Backup(backupEnv, new Date('2026-07-02T09:00:00Z'), fetcher, wait)).rejects.toThrow(/still pending.*polls/i);
    // Under the Free plan's 50 subrequests, and well under the 15-minute cron wall time.
    expect(calls.length).toBeLessThan(40);
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeLessThan(10 * 60_000);
  });
});

describe('runD1Backup — dump transfer', () => {
  const now = new Date('2026-07-10T09:00:00Z');
  const key = 'backups/2026-07-10.sql';

  it('streams a dump of known length to R2 instead of reading it into memory first', async () => {
    const dump = lazyDump(24, { 'content-length': String(24 * MIB) });
    const { fetcher } = scriptedFetcher([ready, () => dump.response]);
    let pulledAtPut = -1;
    const MEDIA = {
      put: (...args: Parameters<R2Bucket['put']>) => {
        pulledAtPut = dump.state.pulled;
        return env.MEDIA.put(...args);
      },
    } as unknown as R2Bucket;
    await runD1Backup({ ...backupEnv, MEDIA }, now, fetcher, noWait);
    expect(pulledAtPut).toBeGreaterThanOrEqual(0);
    expect(pulledAtPut).toBeLessThan(4);
    const stored = await env.MEDIA.head(key);
    expect(stored?.size).toBe(24 * MIB);
    expect(stored?.httpMetadata?.contentType).toBe('application/sql');
  });

  it.each([
    ['no length', {}],
    ['a length that describes the compressed bytes', { 'content-encoding': 'gzip', 'content-length': '10' }],
  ])('uploads in parts, one part in memory at a time, when the response has %s', async (_name, headers) => {
    const dump = lazyDump(40, headers as Record<string, string>);
    const { fetcher } = scriptedFetcher([ready, () => dump.response]);
    const pulledAtPart: number[] = [];
    const MEDIA = {
      createMultipartUpload: async (...args: Parameters<R2Bucket['createMultipartUpload']>) => {
        const upload = await env.MEDIA.createMultipartUpload(...args);
        return {
          uploadPart: (n: number, value: Uint8Array) => {
            pulledAtPart.push(dump.state.pulled);
            return upload.uploadPart(n, value);
          },
          complete: (parts: R2UploadedPart[]) => upload.complete(parts),
          abort: () => upload.abort(),
        };
      },
    } as unknown as R2Bucket;
    await runD1Backup({ ...backupEnv, MEDIA }, now, fetcher, noWait);
    expect(pulledAtPart).toEqual([16, 32, 40]);
    const stored = await env.MEDIA.get(key);
    expect(stored?.httpMetadata?.contentType).toBe('application/sql');
    const bytes = new Uint8Array(await stored!.arrayBuffer());
    expect(bytes.byteLength).toBe(40 * MIB);
    expect([0, 15, 16, 31, 32, 39].map((i) => bytes[i * MIB] - 65)).toEqual([0, 15, 16, 5, 6, 13]);
  });

  it('keeps chunk boundaries that straddle a part intact', async () => {
    const size = 17 * MIB + 5;
    const source = new Uint8Array(size);
    for (let i = 0; i < size; i += 4099) source[i] = i % 251;
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= size) return controller.close();
        controller.enqueue(source.slice(offset, (offset += 700_001)));
      },
    });
    const { fetcher } = scriptedFetcher([ready, () => new Response(body)]);
    await runD1Backup(backupEnv, now, fetcher, noWait);
    const digest = async (value: BufferSource) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', value))];
    expect(await digest(await (await env.MEDIA.get(key))!.arrayBuffer())).toEqual(await digest(source));
  });

  it.each([
    ['shorter than its announced length', { 'content-length': String(3 * MIB) }, false],
    ['interrupted with no announced length', {}, true],
    ['empty', {}, false],
  ])('fails and stores nothing when the dump is %s', async (name, headers, interrupted) => {
    const failKey = 'backups/2026-07-11.sql';
    await env.MEDIA.delete(failKey);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (name !== 'empty' && sent++ === 0) controller.enqueue(new Uint8Array(MIB));
        else if (interrupted) controller.error(new Error('connection lost'));
        else controller.close();
      },
    });
    const { fetcher } = scriptedFetcher([ready, () => new Response(body, { headers: headers as Record<string, string> })]);
    await expect(runD1Backup(backupEnv, new Date('2026-07-11T09:00:00Z'), fetcher, noWait)).rejects.toThrow();
    expect(await env.MEDIA.head(failKey)).toBeNull();
  });
});

describe('runD1Backup — nested result shape (current API)', () => {
  it('reads signed_url from result.result and stores the dump', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetcher = ((input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      if (calls.length === 1) return Promise.resolve(json({ result: { at_bookmark: 'bm-9', status: 'active' } }));
      if (calls.length === 2)
        return Promise.resolve(json({ result: { success: true, at_bookmark: 'bm-9', status: 'complete', result: { filename: 'x.sql', signed_url: 'https://storage.example.com/nested.sql' } } }));
      return Promise.resolve(new Response('-- nested dump', { status: 200 }));
    }) as typeof fetch;
    const key = await runD1Backup(
      { CF_ACCOUNT_ID: 'acct', D1_DATABASE_ID: 'db', D1_EXPORT_TOKEN: 'tok', MEDIA: env.MEDIA },
      new Date('2026-07-02T09:00:00Z'),
      fetcher,
      noWait,
    );
    expect(key).toBe('backups/2026-07-02.sql');
    expect(calls[2].url).toBe('https://storage.example.com/nested.sql');
    expect(await (await env.MEDIA.get(key))?.text()).toBe('-- nested dump');
  });
});

describe('runBackup — cron wrapper', () => {
  it('skips and logs when the backup is not configured, never touching fetch', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const fetcher = vi.fn(() => {
      throw new Error('fetch must not be called when unconfigured');
    }) as unknown as typeof fetch;
    // No CF_ACCOUNT_ID / D1_DATABASE_ID / D1_EXPORT_TOKEN — the demo-deploy shape.
    await expect(runBackup({ MEDIA: env.MEDIA }, new Date('2026-07-02T09:00:00Z'), fetcher)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith('backup skipped: not configured');
    expect(fetcher).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('logs the failure and does not throw when the export API errors', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { fetcher } = scriptedFetcher([() => json({ errors: [{ message: 'bad token' }] }, 401)]);
    // Configured, but the export request 401s: runBackup swallows it into a log.
    await expect(runBackup(backupEnv, new Date('2026-07-02T09:00:00Z'), fetcher)).resolves.toBeUndefined();
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/^backup failed:.*401/));
    err.mockRestore();
  });

  it('runs the full export and reports the stored key on the happy path', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { fetcher } = scriptedFetcher([
      () => json({ result: { success: true, at_bookmark: 'bm-1', signed_url: 'https://storage.example.com/ok.sql' } }),
      () => new Response('-- wrapper dump'),
    ]);
    await runBackup(backupEnv, new Date('2026-07-03T09:00:00Z'), fetcher);
    expect(log).toHaveBeenCalledWith('backup SQL stored: backups/2026-07-03.sql');
    expect(await (await env.MEDIA.get('backups/2026-07-03.sql'))?.text()).toBe('-- wrapper dump');
    log.mockRestore();
  });
});
