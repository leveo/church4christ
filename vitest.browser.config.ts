import { defineConfig } from 'vitest/config';
import { resolveChrome } from './scripts/lib/chrome.mjs';

// Tests in a real browser: the Chrome that is installed on this computer (or CHROME_PATH)
// opens the built e2e worker. For what only a browser does, such as putting back typed text.
// `npm run test:e2e` runs them last, `npm run test:browser` alone; both build first.
// In CI they always run, and a missing Chrome is a failure. Elsewhere they are skipped then.
let skipped = false;
try {
  resolveChrome();
} catch (error) {
  if (process.env.CI) throw error;
  skipped = true;
  console.warn('\nSKIPPED: the browser tests did not run, because no Chrome was found. Install Chrome or Chromium, or set CHROME_PATH.\n');
}

export default defineConfig({
  test: {
    include: skipped ? [] : ['test/browser/**/*.test.ts'],
    passWithNoTests: skipped,
    environment: 'node',
    testTimeout: 60_000,
    hookTimeout: 180_000,
    fileParallelism: false,
  },
});
