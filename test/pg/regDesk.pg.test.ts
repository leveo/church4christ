// The check-in desk's request logic on Postgres: the cases of test/regDesk.d1.test.ts. Self-skips without
// DATABASE_URL.
import { afterAll, beforeAll, describe } from 'vitest';
import { hasPg, pgClient } from './helpers';
import { PgAdapter } from '../../src/lib/pgAdapter';
import type { AppDb } from '../../src/lib/appDb';
import { defineRegDeskCases } from '../shared/regDeskCases';

describe.skipIf(!hasPg)('check-in desk (Postgres)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  let db: AppDb;

  beforeAll(async () => {
    db = new PgAdapter(sql);
  });
  afterAll(async () => {
    await sql?.end();
  });

  defineRegDeskCases('Postgres', () => db);
});
