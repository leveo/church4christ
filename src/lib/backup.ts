// Nightly D1 -> R2 backup via the D1 REST export API (slice 7). Ported from the
// reference stack's src/lib/backup.ts. Verified flow: POST /export
// with {"output_format":"polling"} -> {result:{at_bookmark}}; re-POST
// {"current_bookmark": bookmark} until result.success && result.signed_url; GET
// signed_url -> SQL dump, streamed to backups/YYYY-MM-DD.sql. The backups/ prefix is
// unreachable through the /media route (uploads/-only guard), so the dump is never
// publicly downloadable (asserted in test/media.test.ts).

export interface BackupEnv {
  CF_ACCOUNT_ID: string;
  D1_DATABASE_ID: string;
  D1_EXPORT_TOKEN: string;
  MEDIA: R2Bucket;
}

// The three config values may be unset on a demo deploy (CF_ACCOUNT_ID +
// D1_DATABASE_ID are commented-out vars in wrangler.jsonc, D1_EXPORT_TOKEN a
// secret). runBackup log-and-skips when any is missing, so MEDIA is the only
// binding the wrapper always has.
export type MaybeBackupEnv = {
  CF_ACCOUNT_ID?: string;
  D1_DATABASE_ID?: string;
  D1_EXPORT_TOKEN?: string;
  MEDIA: R2Bucket;
};

interface ExportResult {
  success?: boolean;
  at_bookmark?: string;
  signed_url?: string;
  status?: string;
  error?: string;
  // Current API nests the payload one level deeper (result.result.signed_url);
  // the Workflows example reads it flat. Accept both shapes.
  result?: { filename?: string; signed_url?: string };
}

const signedUrlOf = (r?: ExportResult) => r?.signed_url ?? r?.result?.signed_url;

// An export that stops being polled is cancelled (Cloudflare documents no interval),
// so waits stay short: 1, 2, 4, 8, then 10 s, about 4.5 minutes in total. 30 polls
// also leave room under the Free plan's 50 subrequests per invocation.
const MAX_POLLS = 30;
const MAX_POLL_WAIT_MS = 10_000;
// A scheduled invocation is killed, unlogged, at 15 minutes; fail before that.
const BACKUP_DEADLINE_MS = 14 * 60_000;
// R2 needs equal-sized parts of at least 5 MiB; one part is held in memory at a time.
const PART_BYTES = 16 * 1024 * 1024;

export type Wait = (ms: number) => Promise<void>;
const sleep: Wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The body's exact byte count, or null when the response does not state one. */
function knownLength(response: Response): number | null {
  // With a content-encoding the header counts compressed bytes, not what we read.
  if (response.headers.has('content-encoding')) return null;
  const value = response.headers.get('content-length') ?? '';
  return /^[1-9]\d*$/.test(value) ? Number(value) : null;
}

/** Upload a stream of unknown length, which R2 `put` refuses, in fixed-size parts. */
async function putInParts(bucket: R2Bucket, key: string, body: ReadableStream<Uint8Array>, options: R2MultipartOptions): Promise<void> {
  const upload = await bucket.createMultipartUpload(key, options);
  try {
    const parts: R2UploadedPart[] = [];
    let part = new Uint8Array(PART_BYTES);
    let filled = 0;
    const flush = async () => {
      parts.push(await upload.uploadPart(parts.length + 1, part.subarray(0, filled)));
      filled = 0;
    };
    for await (let chunk of body) {
      while (chunk.byteLength > 0) {
        const taken = chunk.subarray(0, PART_BYTES - filled);
        part.set(taken, filled);
        filled += taken.byteLength;
        chunk = chunk.subarray(taken.byteLength);
        if (filled === PART_BYTES) await flush();
      }
    }
    if (filled > 0) await flush();
    if (parts.length === 0) throw new Error('D1 dump download was empty');
    await upload.complete(parts);
  } catch (err) {
    // Best effort: R2 drops unfinished uploads by itself after 7 days.
    await upload.abort().catch(() => {});
    throw err;
  }
}

export async function runD1Backup(env: BackupEnv, now: Date, fetcher: typeof fetch = fetch, wait: Wait = sleep): Promise<string> {
  const signal = AbortSignal.timeout(BACKUP_DEADLINE_MS);
  const url = `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/d1/database/${env.D1_DATABASE_ID}/export`;
  const headers = {
    authorization: `Bearer ${env.D1_EXPORT_TOKEN}`,
    'content-type': 'application/json',
  };

  const kickoff = await fetcher(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ output_format: 'polling' }),
    signal,
  });
  if (!kickoff.ok) throw new Error(`D1 export request failed: HTTP ${kickoff.status} — ${(await kickoff.text()).slice(0, 300)}`);
  let result = ((await kickoff.json()) as { result?: ExportResult }).result;

  let polls = 0;
  while (!signedUrlOf(result)) {
    if (result?.status === 'error' || result?.error)
      throw new Error(`D1 export reported error: ${result.error ?? 'unknown'}`);
    if (!result?.at_bookmark) throw new Error('D1 export response missing at_bookmark');
    if (++polls > MAX_POLLS) throw new Error(`D1 export still pending after ${MAX_POLLS} polls, giving up`);
    await wait(Math.min(1_000 * 2 ** (polls - 1), MAX_POLL_WAIT_MS));
    const res = await fetcher(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ output_format: 'polling', current_bookmark: result.at_bookmark }),
      signal,
    });
    if (!res.ok) throw new Error(`D1 export poll failed: HTTP ${res.status} — ${(await res.text()).slice(0, 300)}`);
    result = ((await res.json()) as { result?: ExportResult }).result;
  }

  const dump = await fetcher(signedUrlOf(result)!, { signal });
  if (!dump.ok) throw new Error(`D1 dump download failed: HTTP ${dump.status}`);
  if (!dump.body) throw new Error('D1 dump download was empty');
  const key = `backups/${now.toISOString().slice(0, 10)}.sql`;
  const options = { httpMetadata: { contentType: 'application/sql' } };
  // Never buffer the whole dump: it can outgrow the Worker's 128 MB of memory.
  const length = knownLength(dump);
  if (length === null) {
    await putInParts(env.MEDIA, key, dump.body, options);
  } else {
    // Errors, storing nothing, if the download is shorter or longer than announced.
    const { readable, writable } = new FixedLengthStream(length);
    await Promise.all([env.MEDIA.put(key, readable, options), dump.body.pipeTo(writable)]);
  }
  return key;
}

/**
 * Cron entry point. Skips gracefully (logs, no throw) when the backup is not
 * configured — the demo deploy ships without CF_ACCOUNT_ID / D1_DATABASE_ID /
 * D1_EXPORT_TOKEN and must keep running its other crons — and swallows any
 * export failure into a log line so a bad night never rejects the scheduled
 * invocation. `now`/`fetcher`/`wait` are injectable for tests.
 */
export async function runBackup(env: MaybeBackupEnv, now: Date = new Date(), fetcher: typeof fetch = fetch, wait: Wait = sleep): Promise<void> {
  if (!env.CF_ACCOUNT_ID || !env.D1_DATABASE_ID || !env.D1_EXPORT_TOKEN) {
    console.log('backup skipped: not configured');
    return;
  }
  try {
    const key = await runD1Backup(env as BackupEnv, now, fetcher, wait);
    console.log(`backup complete: ${key}`);
  } catch (err) {
    console.error(`backup failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
