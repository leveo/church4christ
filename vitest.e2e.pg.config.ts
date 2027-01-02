import { defineConfig } from 'vitest/config';
// Use the main package entrypoint, as in vitest.config.ts.
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { ignoreKnownUnhandledError } from './test/e2e/knownUnhandledConfig';

// Postgres-backed e2e smoke: drives the BUILT worker (SELF.fetch) with the Supabase
// backend selected (DB_BACKEND=supabase) and a HYPERDRIVE binding pointed at local
// Postgres. miniflare's hyperdrive plugin, given a plain postgres:// URL (sslmode
// defaults to `disable`), wires workerd straight to the host:port over TCP — no
// proxy, no TLS — so the worker's postgres.js client reaches localhost:5434.
// Requires DATABASE_URL; `npm test` never loads this config.
//   Scope: test/e2e-pg/smoke.test.ts — the public render path + the authenticated
//   admin/leader console, proving the whole middleware→route→postgres.js stack
//   serves real pages against Postgres. The full test/e2e/** suite is NOT reused
//   here: those tests seed and verify through the D1 `env.DB` binding (98 direct
//   uses), which the Supabase-backed worker never reads, so it stays a D1-only
//   suite; this smoke test is the Postgres-side coverage instead.
// Migrate + seed: test/e2e-pg/global-setup.ts (Node, once) + test/e2e-pg/setup.ts
// (in-pool, per file). Run via `npm run test:e2e:pg`, which builds the worker first.
const DATABASE_URL = process.env.DATABASE_URL ?? '';
if (!DATABASE_URL) {
  throw new Error('vitest.e2e.pg.config.ts requires DATABASE_URL (local Postgres)');
}

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './test/e2e/wrangler.e2e.jsonc' },
      miniflare: {
        hyperdrives: { HYPERDRIVE: DATABASE_URL },
        // Nothing leaves this computer: every request to another server, such as Stripe, is answered here.
        // Hyperdrive reaches the local PostgreSQL on its own way.
        outboundService: () => new Response('outside connections are blocked in tests', { status: 503 }),
        // Test-only credentials. The built worker must exercise signature
        // verification and the hard live-event rejection without contacting
        // Stripe or exposing any production key material.
        bindings: {
          DB_BACKEND: 'supabase',
          STRIPE_MODE: 'test',
          STRIPE_SECRET_KEY: 'sk_test_e2e_local_only',
          STRIPE_WEBHOOK_SECRET: 'whsec_e2e_local_only',
        },
      },
    }),
  ],
  test: {
    include: ['test/e2e-pg/**/*.test.ts'],
    setupFiles: ['./test/e2e/knownUnhandled.ts', './test/e2e-pg/setup.ts'],
    onUnhandledError: ignoreKnownUnhandledError,
    globalSetup: ['./test/e2e-pg/global-setup.ts'],
    // One shared Postgres database, reseeded per file — files must not run
    // concurrently or they clobber each other's TRUNCATE + reseed.
    fileParallelism: false,
  },
});
