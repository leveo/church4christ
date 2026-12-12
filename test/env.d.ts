// The root tsconfig.json sets `compilerOptions.types` explicitly, which
// suppresses automatic discovery of ambient .d.ts files under node_modules.
// The plugin's `cloudflare:test` module declaration is exposed via the package's
// "./types" export subpath — pull it in explicitly.
/// <reference types="@cloudflare/vitest-plugin/types" />

// `Cloudflare.Env` is an open interface designed for declaration merging; the
// test-only bindings injected by vitest.config.ts are added here. TEST_SCHEMA and
// REPLAYED_DB exist only in the workers project, not in the e2e one. A top-level
// import makes this file a module, so the ambient declaration must sit in
// `declare global`.
import type { D1Migration } from 'cloudflare:test';

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      TEST_SCHEMA: string[];
      REPLAYED_DB: D1Database;
    }
  }
}

// Vite's `?raw` import suffix yields the file's text; test/seed.test.ts loads
// seed/dev-seed.sql this way (works in both the node and workers vitest pools).
declare module '*.sql?raw' {
  const content: string;
  export default content;
}
