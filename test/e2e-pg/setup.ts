// e2e-pg setup: runs once per test file INSIDE the pool (like test/e2e/setup.ts),
// but against Postgres over the HYPERDRIVE binding instead of D1. e2e-pg does NOT
// get D1's per-test isolated-storage rollback, so this reseeds per FILE: TRUNCATE
// every table (RESTART IDENTITY CASCADE) then reload the same demo seed the D1
// path uses, so every file starts from the identical baseline. Files run serially
// (fileParallelism: false) because they share one database. The schema itself is
// created once in ./global-setup.ts (Node); here we only reset + reseed data.
import { env } from 'cloudflare:test';
import postgres from 'postgres';
import seedSql from '../../seed/dev-seed.sql?raw';

// Same comment-strip + ';'-split the D1 setup and seed-supabase.mjs use, so both
// backends load the identical statements.
function seedStatements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

const hyperdrive = (env as { HYPERDRIVE?: { connectionString: string } }).HYPERDRIVE;
if (!hyperdrive) throw new Error('e2e-pg setup: HYPERDRIVE binding missing');

// Request-scoped-style client, mirroring src/lib/dbProvider.ts (prepare:false +
// fetch_types:false for the Hyperdrive connection). int8 stays a string here — the
// setup only issues DDL/DML and reads table names, never COUNT results.
const sql = postgres(hyperdrive.connectionString, {
  max: 1,
  fetch_types: false,
  prepare: false,
  onnotice: () => {},
  // This module runs at top level, outside any Vitest hook timeout. Sessions left
  // open by the previous file once stalled this reset until the CI job limit
  // cancelled it; bounded waits make that fail loudly instead.
  connect_timeout: 30, // seconds
  connection: { lock_timeout: 20_000, statement_timeout: 120_000 }, // milliseconds
});
// A server-side statement_timeout cannot catch a stall on the client: a
// connection that never opens or a socket close that workerd never reports
// leaves the awaits below pending forever, and because this module runs at top
// level no Vitest timeout covers it. A main CI run once sat silent here for the
// whole 10-minute step after the first file passed, with nothing running in
// Postgres. So bound the whole reset, and name the step it was on when it fails.
const RESET_LIMIT_MS = 120_000;
let step = 'connect';

async function resetAndReseed(): Promise<void> {
  // Files run serially, so every other client session on this database belongs
  // to an earlier file: worker requests that never closed their connection, some
  // possibly still inside a transaction. End them all before TRUNCATE takes its
  // exclusive locks, so neither leaked connections nor held locks carry over.
  step = 'end leftover sessions';
  await sql.unsafe(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
     WHERE datname = current_database() AND pid <> pg_backend_pid()
       AND backend_type = 'client backend'`,
  );

  // Clear private rows before public rows because both private tables reference
  // public records. Keep the qualified order explicit so later private tables
  // cannot survive this per-file reset accidentally.
  step = 'truncate tables';
  await sql.unsafe(
    'TRUNCATE church_private.stripe_checkout_requests, church_private.stripe_webhook_events',
  );

  const tables = await sql.unsafe<{ tablename: string }[]>(
    `SELECT tablename FROM pg_tables
     WHERE schemaname = 'public' AND tablename <> '_migrations'
       AND tablename NOT IN (
         'campuses', 'supported_locales',
         'newcomer_statuses', 'newcomer_status_i18n', 'newcomer_fields',
         'newcomer_field_i18n', 'newcomer_field_options', 'newcomer_field_option_i18n'
       )`,
  );
  if (tables.length > 0) {
    const list = tables.map((t) => `"${t.tablename}"`).join(', ');
    await sql.unsafe(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
  }
  // A campus that a file added would otherwise show campus columns in the next one.
  await sql.unsafe('DELETE FROM campuses WHERE id <> 1');

  step = 'reseed';
  for (const statement of seedStatements(seedSql)) {
    await sql.unsafe(statement);
  }

  // The Activity Score model is migration-owned configuration rather than demo
  // content. The per-file TRUNCATE removes it, so restore the exact migration
  // defaults instead of letting one file's saved model leak into the next.
  step = 'restore Activity Score defaults';
  await sql.unsafe(`
    INSERT INTO activity_score_config (id) VALUES (1);
    INSERT INTO activity_score_dimensions (dimension_key, enabled, weight, target_count) VALUES
      ('group_attendance', 1, 50, NULL),
      ('serving', 1, 50, 3),
      ('registration', 0, 0, 2),
      ('learning_engagement', 0, 0, 3)
  `);

  // The seed inserts explicit ids, which never advances the identity sequences
  // (RESTART IDENTITY reset them to 1). Bump each `id` sequence past the seeded max
  // so a later autogenerated insert can't collide — the same fix seed-supabase.mjs
  // applies after seeding.
  step = 'advance id sequences';
  const idTables = await sql.unsafe<{ table_name: string }[]>(
    "SELECT table_name FROM information_schema.columns WHERE column_name = 'id' AND is_identity = 'YES' AND table_schema = 'public'",
  );
  for (const { table_name } of idTables) {
    await sql.unsafe(
      `SELECT setval(pg_get_serial_sequence('${table_name}', 'id'), (SELECT coalesce(max(id), 1) FROM "${table_name}"))`,
    );
  }
}

let watchdog: ReturnType<typeof setTimeout> | undefined;
try {
  await Promise.race([
    resetAndReseed(),
    new Promise<never>((_, reject) => {
      watchdog = setTimeout(
        () =>
          reject(
            new Error(
              `e2e-pg setup: per-file reset still waiting on "${step}" after ${RESET_LIMIT_MS / 1000} s`,
            ),
          ),
        RESET_LIMIT_MS,
      );
    }),
  ]);
} finally {
  clearTimeout(watchdog);
  // The worker's own request clients end with a timeout for the same reason
  // (src/lib/dbProvider.ts): without one, end() waits for a socket close event
  // that may never arrive, and the next file never starts.
  await sql.end({ timeout: 5 }).catch(() => {});
}
