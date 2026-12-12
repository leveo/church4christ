// Runs once, in Vitest's main process, before the first test/pg file. Applies
// migrations-supabase/ to a template database with the real migration script; the
// test files then each start from a copy of it (DATABASE_URL in ./helpers.ts). It is
// rebuilt every run, so it cannot go stale, and a migration that fails stops the run.
import { execFileSync } from 'node:child_process';
import type { TestProject } from 'vitest/node';
import {
  adminClient, databaseUrl, hasPg, pgClient, quoteName, resetSchema, runId, SCRATCH_PREFIX, TEMPLATE_DATABASE,
} from './helpers';

// Roles Supabase provides and the migrations revoke from when they exist. They are
// cluster-wide, so they are created once here and left in place.
const CLIENT_ROLES = ['anon', 'authenticated'];
// Postgres cuts longer names short, which could make two databases collide. The
// template has the longest name.
const MAX_NAME_BYTES = 63;

type Admin = ReturnType<typeof adminClient>;

/** Only remove databases in this run's random namespace. */
async function dropScratchDatabases(admin: Admin) {
  const rows = await admin<{ datname: string }[]>`
    SELECT datname FROM pg_database WHERE starts_with(datname, ${SCRATCH_PREFIX})`;
  for (const { datname } of rows) {
    if (!/^(template|[0-9a-f]{8})$/.test(datname.slice(SCRATCH_PREFIX.length))) continue;
    await admin.unsafe(`DROP DATABASE IF EXISTS ${quoteName(datname)} WITH (FORCE)`);
  }
}

async function createClientRoles(admin: Admin) {
  for (const role of CLIENT_ROLES) {
    try {
      await admin.unsafe(`CREATE ROLE ${role} NOLOGIN`);
    } catch (error) {
      // 42710 and 23505: it exists, or another run is creating it right now. 42501: a
      // login without CREATEROLE still runs every suite that does not need these roles;
      // those that do report the missing role.
      if (!['42710', '23505', '42501'].includes((error as { code?: string }).code ?? '')) throw error;
    }
  }
}

async function buildTemplate(admin: Admin) {
  await admin.unsafe(`CREATE DATABASE ${quoteName(TEMPLATE_DATABASE)}`);
  const url = databaseUrl(TEMPLATE_DATABASE);
  // Gives `public` the same owner and privileges as in the suites that reset it.
  const sql = pgClient(url);
  try {
    await resetSchema(sql);
  } finally {
    await sql.end();
  }
  execFileSync(process.execPath, ['scripts/db/migrate-supabase.mjs'], {
    env: { ...process.env, SUPABASE_DB_URL: url },
    encoding: 'utf8',
  });
  // Postgres refuses to copy a database that has sessions, so let nobody connect.
  await admin.unsafe(`ALTER DATABASE ${quoteName(TEMPLATE_DATABASE)} WITH ALLOW_CONNECTIONS false`);
}

export default async function (project: TestProject) {
  if (!hasPg) return;
  project.provide('pgRunId', runId);
  if (Buffer.byteLength(TEMPLATE_DATABASE) > MAX_NAME_BYTES) {
    throw new Error(`DATABASE_URL names a database that is too long: "${TEMPLATE_DATABASE}" must fit in ${MAX_NAME_BYTES} bytes`);
  }

  // This connection stays open for the whole run: it holds the session lock that
  // keeps a second run on the same base database from dropping this run's databases.
  const admin = adminClient();
  const finish = async () => {
    try {
      await dropScratchDatabases(admin);
    } finally {
      await admin.end();
    }
  };

  try {
    const [{ locked }] = await admin<{ locked: boolean }[]>`
      SELECT pg_try_advisory_lock(hashtext('church4christ:vitest-pg-run')) AS locked`;
    if (!locked) {
      throw new Error('Another Postgres test run is using the database in DATABASE_URL. Give each run its own database.');
    }
  } catch (error) {
    await admin.end();
    throw error;
  }
  try {
    await createClientRoles(admin);
    await buildTemplate(admin);
  } catch (error) {
    await finish();
    throw error;
  }
  return finish;
}
