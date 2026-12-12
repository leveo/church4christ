// Shared helpers for the Postgres test layer. All test/pg suites are skipped
// when DATABASE_URL is unset so `npm test` works with no Postgres around.
import { randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { inject } from 'vitest';

declare module 'vitest' {
  interface ProvidedContext { pgRunId: string }
}

const BASE_DATABASE_URL = process.env.DATABASE_URL ?? '';
export const hasPg = BASE_DATABASE_URL.length > 0;

const BASE_NAME = hasPg
  ? decodeURIComponent(new URL(BASE_DATABASE_URL).pathname.replace(/^\//, '')) || 'postgres'
  : '';

/** Every database a run creates is named `<database>_vitest_…`, next to the one in
 *  DATABASE_URL. test/pg/globalSetup.ts allows one run at a time per base database
 *  and drops all of them when the run ends. */
export const runId = hasPg && process.env.VITEST_POOL_ID ? inject('pgRunId') : randomBytes(6).toString('hex');
export const SCRATCH_PREFIX = `${BASE_NAME}_vitest_${runId}_`;
/** Holds the fully migrated schema. Built once per run by test/pg/globalSetup.ts. */
export const TEMPLATE_DATABASE = `${SCRATCH_PREFIX}template`;

export const quoteName = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** The DATABASE_URL server and login, on another database. */
export function databaseUrl(name: string): string {
  const url = new URL(BASE_DATABASE_URL);
  url.pathname = `/${encodeURIComponent(name)}`;
  return url.toString();
}

/** One connection to the database named in DATABASE_URL, for creating and dropping
 *  the others. That database's own contents are never touched. */
export function adminClient() {
  return postgres(BASE_DATABASE_URL, { max: 1, fetch_types: false, onnotice: () => {} });
}

/** This test file's own database, already migrated: a new copy of the template, with
 *  the schema and rows that every file in migrations-supabase/ leaves behind. Vitest
 *  loads this module again for each test file, so no file sees another one's rows,
 *  whether they run side by side or one after another. Suites about the migration
 *  history empty it with resetSchema and apply the files they need. Suites and the
 *  scripts they spawn (migrate-supabase.mjs, seed-supabase.mjs) must take the URL from
 *  this export, never from process.env. It is empty outside a Vitest worker. */
export const DATABASE_URL = hasPg && process.env.VITEST_POOL_ID ? await createFileDatabase() : '';

async function createFileDatabase(): Promise<string> {
  const name = `${SCRATCH_PREFIX}${randomBytes(4).toString('hex')}`;
  const admin = adminClient();
  try {
    // Copying takes a fraction of a second where replaying the migrations takes
    // seconds. Do not drop the database when the file ends: DROP DATABASE forces a
    // checkpoint, which under the load of a parallel run takes longer than a replay.
    await admin.unsafe(`CREATE DATABASE ${quoteName(name)} TEMPLATE ${quoteName(TEMPLATE_DATABASE)}`);
  } finally {
    await admin.end();
  }
  return databaseUrl(name);
}

/** A fresh postgres.js client for one suite. Callers must `await sql.end()`.
 *  int8 is parsed as a JS number (not the default string) so a PgAdapter built
 *  over this client matches production (src/lib/dbProvider.ts) — the schema has
 *  no true bigint columns, and the *Db modules read COUNT results as numbers. */
/**
 * Start `work` now and mark its outcome as observed, then hand it back unchanged.
 *
 * Concurrency tests start a statement that is meant to fail, keep awaiting another
 * connection, and only later assert on it with `expect(...).rejects`. Both replies
 * can reach the process in one event-loop turn in either order, and when the failing
 * one is read first Node reports an unhandled rejection before the assertion attaches
 * its handler — Vitest then fails the run although every test passed. Wrapping the
 * statement here keeps the assertion (the returned promise still rejects) and removes
 * that ordering dependence. postgres.js queries are lazy, so this also starts them.
 */
export function inFlight<T>(work: PromiseLike<T>): Promise<T> {
  const running = Promise.resolve(work);
  running.catch(() => undefined);
  return running;
}

export function pgClient(url = DATABASE_URL) {
  return postgres(url, {
    max: 2,
    fetch_types: false,
    onnotice: () => {},
    // Pin the session to UTC like CI and Supabase: SQL guards compare UTC
    // datetime('now') text with clock_timestamp(), which a local non-UTC
    // server time zone would shift by hours.
    connection: { TimeZone: 'UTC' },
    types: { int8AsNumber: { to: 20, from: [20], serialize: String, parse: Number } },
  });
}

// Tables dropped per transaction by resetSchema.
const RESET_BATCH = 20;

/** Drop private state, then recreate public, for a suite that starts from nothing
 *  and applies migrations itself.
 *  A single `DROP SCHEMA … CASCADE` locks every table, index, sequence, trigger
 *  and constraint of the full schema in one transaction (a few thousand locks).
 *  With several workers resetting at once that overflows the server's shared
 *  lock table ("out of shared memory", max_locks_per_transaction). Dropping the
 *  tables in small batches first keeps each transaction to a few hundred locks,
 *  so the suites run in parallel on a stock Postgres. */
export async function resetSchema(sql: ReturnType<typeof pgClient>) {
  for (;;) {
    const tables = await sql.unsafe<{ name: string }[]>(`
      SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
      WHERE schemaname IN ('public', 'church_private') ORDER BY 1 LIMIT ${RESET_BATCH}`);
    if (tables.length === 0) break;
    await sql.unsafe(`DROP TABLE IF EXISTS ${tables.map((table) => table.name).join(', ')} CASCADE`);
  }
  await sql.unsafe('DROP SCHEMA IF EXISTS church_private CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
}
