import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { expectRoundTrip } from '../fixtures/peopleExportRoundTrip';
import { DATABASE_URL, hasPg, pgClient, resetSchema } from './helpers';

describe.skipIf(!hasPg)('People export imported back (Postgres)', () => {
  const sql = hasPg ? pgClient() : (null as never);

  beforeAll(async () => {
    await resetSchema(sql);
    execFileSync(process.execPath, ['scripts/db/migrate-supabase.mjs'], {
      env: { ...process.env, SUPABASE_DB_URL: DATABASE_URL },
      encoding: 'utf8',
    });
  });

  afterAll(async () => {
    await sql?.end();
  });

  it('stores the same values, including the ones the export protects from spreadsheets', async () => {
    await expectRoundTrip(new PgAdapter(sql), 'supabase', async () => {
      await sql.unsafe('TRUNCATE TABLE household_members, households, people RESTART IDENTITY CASCADE');
    });
  });
});
