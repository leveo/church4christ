// The event page's logistics actions on Postgres (the cases of test/regLogisticsUi.d1.test.ts). Self-skips without
// DATABASE_URL. `cloudflare:email` cannot load in plain Node, so src/lib/email is replaced by the capturing stand-in.
import { afterAll, beforeAll, describe, vi } from 'vitest';

vi.mock('../../src/lib/email', async () => (await import('../shared/regMail')).mockEmailModule());

import { hasPg, pgClient } from './helpers';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { scopeDatabase } from '../../src/lib/campusScope';
import type { AppDb } from '../../src/lib/appDb';
import { defineRegLogisticsUiCases } from '../shared/regLogisticsUiCases';

describe.skipIf(!hasPg)('event page logistics actions (Postgres)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  let db: AppDb;

  beforeAll(async () => {
    db = new PgAdapter(sql);
  });
  afterAll(async () => {
    await sql?.end();
  });

  defineRegLogisticsUiCases('Postgres', () => db, 'supabase');
  defineRegLogisticsUiCases('Postgres, campus-scoped', () => scopeDatabase(db, 1), 'supabase');
});
