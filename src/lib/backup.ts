// Nightly D1 -> R2 backup via the D1 REST export API (slice 7). Ported from the
// reference stack's src/lib/backup.ts. Verified flow: POST /export
// with {"output_format":"polling"} -> {result:{at_bookmark}}; re-POST
// {"current_bookmark": bookmark} until result.success && result.signed_url; GET
// signed_url -> SQL dump, streamed to backups/YYYY-MM-DD.sql. The backups/ prefix is
// unreachable through the /media route (uploads/-only guard), so the dump is never
// publicly downloadable (asserted in test/media.test.ts).
import type { AppDb } from './appDb';
import { hasBuiltInBackup } from './backendCapabilities';
import type { DbBackend } from './dbProvider';
import { setSetting } from './settings';
import { nightlyManifest } from './backupManifest.mjs';
import { version } from '../../package.json';
import {
  BACKUP_FAILURE_KEY,
  BACKUP_SUCCESS_KEY,
  readBackupStatus,
  type BackupFailureReason,
  type BackupStatus,
} from './backupStatus.mjs';

export interface BackupEnv {
  CF_ACCOUNT_ID: string;
  D1_DATABASE_ID: string;
  D1_EXPORT_TOKEN: string;
  MEDIA: R2Bucket;
}

// The three config values may be unset on a demo deploy (CF_ACCOUNT_ID +
// D1_DATABASE_ID are commented-out vars in wrangler.jsonc, D1_EXPORT_TOKEN a
// secret). runBackup log-and-skips when any is missing. DB is the raw binding the
// outcome is recorded in; without it the backup still runs, unrecorded.
export interface BackupConfig {
  CF_ACCOUNT_ID?: string;
  D1_DATABASE_ID?: string;
  D1_EXPORT_TOKEN?: string;
}
export type MaybeBackupEnv = BackupConfig & { MEDIA: R2Bucket; DB?: AppDb };

const isConfigured = (env: BackupConfig) => Boolean(env.CF_ACCOUNT_ID && env.D1_DATABASE_ID && env.D1_EXPORT_TOKEN);

/**
 * A failure with a reason that is safe to store and show. The message may quote a
 * response body or a URL, so it only ever goes to the Worker log.
 */
class BackupError extends Error {
  constructor(message: string, readonly reason: BackupFailureReason, readonly status: number | null = null) {
    super(message);
  }
}

async function refusedError(what: string, response: Response): Promise<BackupError> {
  const { status } = response;
  const reason = status === 401 || status === 403 ? 'token' : status === 404 ? 'database' : 'request';
  return new BackupError(`${what}: HTTP ${status} — ${(await response.text()).slice(0, 300)}`, reason, status);
}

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
/** The overall deadline passed (AbortSignal.timeout). */
const isTimeout = (err: unknown) => err instanceof Error && err.name === 'TimeoutError';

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

export async function runD1Backup(env: BackupEnv, now: Date, fetcher: typeof fetch = fetch, wait: Wait = sleep, snapshot?: (bookmark?: string) => void): Promise<string> {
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
  if (!kickoff.ok) throw await refusedError('D1 export request failed', kickoff);
  let result = ((await kickoff.json()) as { result?: ExportResult }).result;
  const bookmark = result?.at_bookmark;

  let polls = 0;
  while (!signedUrlOf(result)) {
    if (result?.status === 'error' || result?.error)
      throw new Error(`D1 export reported error: ${result.error ?? 'unknown'}`);
    if (!result?.at_bookmark) throw new Error('D1 export response missing at_bookmark');
    if (++polls > MAX_POLLS) throw new BackupError(`D1 export still pending after ${MAX_POLLS} polls, giving up`, 'timeout');
    await wait(Math.min(1_000 * 2 ** (polls - 1), MAX_POLL_WAIT_MS));
    const res = await fetcher(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ output_format: 'polling', current_bookmark: result.at_bookmark }),
      signal,
    });
    if (!res.ok) throw await refusedError('D1 export poll failed', res);
    result = ((await res.json()) as { result?: ExportResult }).result;
  }

  snapshot?.(result?.at_bookmark ?? bookmark);
  try {
    return await copyDump(env.MEDIA, await fetcher(signedUrlOf(result)!, { signal }), now);
  } catch (err) {
    if (isTimeout(err)) throw err;
    throw new BackupError(err instanceof Error ? err.message : String(err), 'copy');
  }
}

/** Stream the finished export into R2 under the run's UTC date. */
async function copyDump(bucket: R2Bucket, dump: Response, now: Date): Promise<string> {
  if (!dump.ok) throw new Error(`D1 dump download failed: HTTP ${dump.status}`);
  if (!dump.body) throw new Error('D1 dump download was empty');
  const key = `backups/${now.toISOString().slice(0, 10)}.sql`;
  const options = { httpMetadata: { contentType: 'application/sql' } };
  // Never buffer the whole dump: it can outgrow the Worker's 128 MB of memory.
  const length = knownLength(dump);
  if (length === null) {
    await putInParts(bucket, key, dump.body, options);
  } else {
    // Errors, storing nothing, if the download is shorter or longer than announced.
    const { readable, writable } = new FixedLengthStream(length);
    await Promise.all([bucket.put(key, readable, options), dump.body.pipeTo(writable)]);
  }
  return key;
}

/** Remember a finished backup and forget any earlier failure, atomically. */
async function recordSuccess(env: MaybeBackupEnv, now: Date, key: string, manifest?: string): Promise<void> {
  const size = await env.MEDIA.head(key).then((object) => object?.size ?? null, () => null);
  const value = JSON.stringify({ at: now.toISOString(), key, size, manifest });
  await env.DB!.batch([
    env.DB!
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind(BACKUP_SUCCESS_KEY, value),
    env.DB!.prepare('DELETE FROM settings WHERE key = ?').bind(BACKUP_FAILURE_KEY),
  ]);
}

/** Remember a failed run beside the last success, by reason code only. */
async function recordFailure(env: MaybeBackupEnv, now: Date, err: unknown): Promise<void> {
  const { reason, status }: { reason: BackupFailureReason; status: number | null } =
    err instanceof BackupError ? err : { reason: isTimeout(err) ? 'timeout' : 'export', status: null };
  await setSetting(env.DB!, BACKUP_FAILURE_KEY, JSON.stringify({ at: now.toISOString(), reason, status }));
}

/**
 * Cron entry point. Skips gracefully (logs, no throw) when the backup is not
 * configured — the demo deploy ships without CF_ACCOUNT_ID / D1_DATABASE_ID /
 * D1_EXPORT_TOKEN and must keep running its other crons — and swallows any
 * export failure so a bad night never rejects the scheduled invocation. The
 * outcome is recorded for the dashboard and the doctor; failing to record it is
 * only logged, and the missing record then shows as a stale backup. `now`/`fetcher`/`wait` are injectable for tests.
 */
export async function runBackup(env: MaybeBackupEnv, now: Date = new Date(), fetcher: typeof fetch = fetch, wait: Wait = sleep): Promise<void> {
  if (!isConfigured(env)) {
    console.log('backup skipped: not configured');
    return;
  }
  let record: () => Promise<void>;
  try {
    let bookmark: string | undefined;
    const key = await runD1Backup(env as BackupEnv, now, fetcher, wait, value => { bookmark = value; });
    console.log(`backup complete: ${key}`);
    let manifest: string | undefined;
    if (env.DB) {
      try {
        const object = await env.MEDIA.head(key);
        const info = await nightlyManifest({
          base: `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/d1/database/${env.D1_DATABASE_ID}`,
          headers: { authorization: `Bearer ${env.D1_EXPORT_TOKEN}`, 'content-type': 'application/json' },
          fetcher, bookmark, object, version, partBytes: PART_BYTES,
        });
        await env.MEDIA.put(key + '.manifest.json', JSON.stringify(info), { httpMetadata: { contentType: 'application/json' } });
        manifest = info.snapshot;
      } catch {
        // A repeat run can replace the SQL for the same UTC day. Do not
        // knowingly leave the previous counts next to a different file.
        await env.MEDIA.delete(key + '.manifest.json').catch(() => {});
        console.warn('Backup stored without a manifest. Completeness cannot be confirmed.');
      }
    }
    record = () => recordSuccess(env, now, key, manifest);
  } catch (err) {
    console.error(`backup failed: ${err instanceof Error ? err.message : String(err)}`);
    record = () => recordFailure(env, now, err);
  }
  try {
    await record();
  } catch (err) {
    console.error(`backup outcome not recorded: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * What the admin dashboard shows about backups, or null when there is nothing this
 * person should see. Backups cover the whole installation, so only super admins
 * (the site-level role) see them, whichever campus they are working in. `rawDb` is
 * the unscoped database. The job exports D1 only, so Postgres shows nothing.
 */
export async function loadBackupNotice(
  rawDb: AppDb,
  env: BackupConfig,
  viewer: { backend: DbBackend; isSuperAdmin: boolean },
  now: Date = new Date(),
): Promise<BackupStatus | null> {
  if (!viewer.isSuperAdmin || !hasBuiltInBackup(viewer.backend) || !isConfigured(env)) return null;
  try {
    return await readBackupStatus(rawDb, now);
  } catch (err) {
    console.error('backup status read failed', err);
    return null;
  }
}
