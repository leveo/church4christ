import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, vi } from 'vitest';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { groupCampusCases } from '../shared/groupCampusCases';
import { DATABASE_URL, hasPg, pgClient } from './helpers';

vi.mock('../../src/lib/email', () => ({ sendEmail: vi.fn(), escapeHtml: (value: string) => value }));

describe.skipIf(!hasPg)('group records and campuses (Postgres)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  beforeAll(() => {
    execFileSync('node', ['scripts/db/seed-supabase.mjs'], { env: { ...process.env, SUPABASE_DB_URL: DATABASE_URL } });
  });
  afterAll(async () => { await sql?.end(); });
  groupCampusCases(() => new PgAdapter(sql), readFileSync('docs/upgrade.md', 'utf8'));
});
