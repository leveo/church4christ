// Shared helpers for the Postgres test layer. All test/pg suites are skipped
// when DATABASE_URL is unset so `npm test` works with no Postgres around.
import postgres from 'postgres';

const BASE_DATABASE_URL = process.env.DATABASE_URL ?? '';
export const hasPg = BASE_DATABASE_URL.length > 0;

// Roles Supabase provides and the migrations revoke from when they exist. They
// are cluster-wide, so suites running in parallel must not create and drop them
// around each other; they are created once here and left in place.
const CLIENT_ROLES = ['anon', 'authenticated'];
// Serializes the one-time bootstrap below across Vitest workers.
const BOOTSTRAP_LOCK = 'church4christ:vitest-pg-bootstrap';

/** The database this Vitest worker owns. Suites reset their database with
 *  `DROP SCHEMA public CASCADE`, so files can only run in parallel when no two
 *  workers share one: each worker gets `<database>_vitest_<VITEST_POOL_ID>`,
 *  created on first use next to the database named in DATABASE_URL and reused by
 *  later runs. The database named in DATABASE_URL itself is never reset here.
 *  Suites and the scripts they spawn (migrate-supabase.mjs, seed-supabase.mjs)
 *  must take the URL from this export, never from process.env. */
export const DATABASE_URL = hasPg ? await workerDatabaseUrl(BASE_DATABASE_URL) : '';

async function workerDatabaseUrl(baseUrl: string): Promise<string> {
  const poolId = process.env.VITEST_POOL_ID ?? '';
  // Outside a Vitest worker there is nothing to isolate from.
  if (!/^\d+$/.test(poolId)) return baseUrl;

  const url = new URL(baseUrl);
  const baseName = decodeURIComponent(url.pathname.replace(/^\//, '')) || 'postgres';
  const name = `${baseName}_vitest_${poolId}`;
  const admin = postgres(baseUrl, { max: 1, fetch_types: false, onnotice: () => {} });
  try {
    // `max: 1` keeps the session-level advisory lock and the statements it
    // guards on one connection; closing the connection releases the lock.
    await admin`SELECT pg_advisory_lock(hashtext(${BOOTSTRAP_LOCK}))`;
    const [{ exists }] = await admin<{ exists: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = ${name}) AS exists`;
    if (!exists) await admin.unsafe(`CREATE DATABASE "${name.replaceAll('"', '""')}"`);
    const roles = await admin<{ rolname: string }[]>`
      SELECT rolname FROM pg_roles WHERE rolname = ANY(${CLIENT_ROLES})`;
    for (const role of CLIENT_ROLES) {
      if (roles.some((row) => row.rolname === role)) continue;
      try {
        await admin.unsafe(`CREATE ROLE ${role} NOLOGIN`);
      } catch (error) {
        // A login without CREATEROLE still runs every suite that does not need
        // the Supabase client roles; those that do report the missing role.
        if ((error as { code?: string }).code !== '42501') throw error;
      }
    }
  } finally {
    await admin.end();
  }
  url.pathname = `/${encodeURIComponent(name)}`;
  return url.toString();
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

export function pgClient() {
  return postgres(DATABASE_URL, {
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

/** Drop private state, then recreate public — every suite starts from nothing.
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
