import { afterAll, describe, it } from 'vitest';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { expectRoundTrip } from '../fixtures/peopleExportRoundTrip';
import { hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('People export imported back (Postgres)', () => {
  const sql = hasPg ? pgClient() : (null as never);

  afterAll(async () => {
    await sql?.end();
  });

  it('stores the same values, including the ones the export protects from spreadsheets', async () => {
    await expectRoundTrip(new PgAdapter(sql), 'supabase', async () => {
      await sql.unsafe('TRUNCATE TABLE household_members, households, people RESTART IDENTITY CASCADE');
    });
  });
});
