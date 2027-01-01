import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe } from 'vitest';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { prayerCampusCases } from '../shared/prayerCampusCases';
import { DATABASE_URL, hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('prayers and campuses (Postgres)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  beforeAll(() => {
    execFileSync('node', ['scripts/db/seed-supabase.mjs'], { env: { ...process.env, SUPABASE_DB_URL: DATABASE_URL } });
  });
  afterAll(async () => { await sql?.end(); });
  prayerCampusCases(() => new PgAdapter(sql), readFileSync('docs/upgrade.md', 'utf8'));
});
