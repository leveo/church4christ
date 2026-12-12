import { defineConfig } from 'vitest/config';
// Both helpers use the main package entrypoint, as in vitest.config.ts.
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { ignoreKnownUnhandledError } from './test/e2e/knownUnhandledConfig';

// End-to-end suite: exercises the BUILT Astro worker via SELF.fetch (real
// middleware + routes), separate from the unit config so `npm test` stays fast.
// Run with `npm run test:e2e`, which builds first. See test/e2e/wrangler.e2e.jsonc
// for the worker + bindings and test/e2e/setup.ts for migrations + seed loading.
export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './test/e2e/wrangler.e2e.jsonc' },
        miniflare: { bindings: { TEST_MIGRATIONS: migrations } },
      }),
    ],
    test: {
      // Each file starts a built Worker and seeds D1. Limit concurrent startups on
      // many-core hosts so the first requests do not starve each other.
      maxWorkers: 6,
      include: ['test/e2e/**/*.test.ts'],
      setupFiles: ['./test/e2e/knownUnhandled.ts', './test/e2e/setup.ts'],
      // The worker pool reports this dependency rejection to Vitest's host
      // rather than dispatching it in the worker isolate. Ignore only that
      // exact CompileError; every other unhandled error remains fatal.
      onUnhandledError: ignoreKnownUnhandledError,
    },
  };
});
