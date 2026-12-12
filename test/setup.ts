// Gives every test file (the pool's isolated-storage unit) its own database with
// the finished schema. Instead of replaying the migration history, it creates the
// end result directly, in one transaction: vitest.config.ts derives TEST_SCHEMA
// from migrations/ on each run (see test/schemaSnapshot.ts for why and how), and
// test/schemaSnapshot.test.ts proves both routes give the same database.
import { env } from 'cloudflare:test';

await env.DB.batch(env.TEST_SCHEMA.map((statement) => env.DB.prepare(statement)));
