import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';
// Configure the Workers runtime through Cloudflare's Vitest plugin.
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { buildSchemaSnapshot } from './test/schemaSnapshot.ts';

// Pure-node tests — no `cloudflare:test` imports; they exercise build scripts
// that do real filesystem reads/writes (readFileSync/writeFileSync) and call
// process.exit/process.argv, which workerd (the workers pool) cannot run.
// Classified by directory: everything under test/node/ plus the three root files
// below. Everything else under test/ defaults into the `workers` project, so new
// workers/D1 tests need no registration and can never be silently skipped. If a
// pure test ever fails under the workers pool for an environmental reason, move
// it into test/node/.
const NODE_ONLY = [
  'test/node/**/*.test.ts',
  'test/tokens.test.ts',
  'test/themeMeta.test.ts',
  'test/portalMediaSeed.test.ts',
];

// Installer proofs: each runs the real setup CLI against a clean copy of the
// repository and takes minutes, so they are their own project. `npm test` still
// runs them; `npm run test:unit` leaves them out for a fast local loop and CI
// spreads them over parallel jobs (see .github/workflows/ci.yml).
const INSTALLER = ['test/setup/**/*.test.ts'];

// Four projects in one config, classified by convention (see NODE_ONLY above):
//  - `node`:      pure logic tests that need a real node filesystem/process.
//  - `installer`: the clean-room setup proofs under test/setup/ (plain node).
//  - `workers`:   everything else under test/ — runs in workerd via the pool with a
//                 live D1 binding (asserted queryable in test/security-headers.test.ts).
//                 test/setup.ts gives each file the schema that migrations/ ends up
//                 with (see test/schemaSnapshot.ts). Glob-included so any new
//                 test/*.test.ts is picked up automatically (test/pg/** is
//                 excluded — it runs in the pg project).
//  - `pg`:        the Postgres-backend test layer (test/pg/**). Runs in plain node
//                 against a real Postgres via postgres.js. Every suite self-skips when
//                 DATABASE_URL is unset, so `npm test` stays green with no Postgres.
export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  // Built once, when the first workers file starts, so the other projects neither
  // pay for it nor depend on it.
  let schemaSnapshot: string[] | undefined;
  return {
    test: {
      projects: [
        {
          test: {
            name: 'node',
            include: NODE_ONLY,
            environment: 'node',
            // These tests write, lock and flush real files and start real processes.
            // Vitest's 5 s default is enough on a quiet machine and not on a busy one
            // (several took 5 to 16 s while other suites ran beside them).
            testTimeout: 30_000,
          },
        },
        {
          test: {
            name: 'installer',
            include: INSTALLER,
            environment: 'node',
          },
        },
        {
          plugins: [
            cloudflareTest(() => ({
              wrangler: { configPath: './test/wrangler.test.jsonc' },
              miniflare: {
                bindings: {
                  TEST_MIGRATIONS: migrations,
                  TEST_SCHEMA: (schemaSnapshot ??= buildSchemaSnapshot(migrations)),
                },
                // Starts empty in every file; only test/schemaSnapshot.test.ts uses it.
                d1Databases: { REPLAYED_DB: 'replayed' },
              },
            })),
          ],
          test: {
            name: 'workers',
            include: ['test/**/*.test.ts'],
            exclude: ['test/e2e/**', 'test/e2e-pg/**', 'test/browser/**', 'test/pg/**', ...NODE_ONLY, ...INSTALLER],
            setupFiles: ['./test/setup.ts'],
            // A handful of cases crossed the 5 s default when other suites shared the
            // machine; none of them hangs, so they get room to finish.
            testTimeout: 15_000,
          },
        },
        {
          test: {
            name: 'pg',
            // Its own worker limit needs its own group when every project runs in one command.
            sequence: { groupOrder: 1 },
            include: ['test/pg/**/*.test.ts'],
            environment: 'node',
            // Applies migrations-supabase/ once per run to a template database, and
            // drops every database the run created when it ends.
            globalSetup: ['./test/pg/globalSetup.ts'],
            testTimeout: 20_000,
            // Every file starts from a copy of the template, but the suites about the
            // migration history replay it in a child process in beforeAll. That takes a few
            // seconds alone and has crossed Vitest's 10 s default on a busy runner,
            // failing whole files that never ran a test. The bound stays finite so a
            // hung migration still fails the job.
            hookTimeout: 60_000,
            // Every file has its own database: test/pg/helpers.ts creates it when the
            // file imports the module, so files must not share module state.
            isolate: true,
            // Never more workers than cores: oversubscribing a small runner only
            // trades parallelism for CPU contention. The upper bound of six keeps the
            // connection count well under Postgres's default max_connections on
            // many-core machines.
            maxWorkers: Math.min(6, availableParallelism()),
          },
        },
      ],
    },
  };
});
