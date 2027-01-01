import { afterAll, describe } from 'vitest';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { servingCampusCases } from '../shared/servingCampusCases';
import { hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('serving in two campuses (PostgreSQL)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  const db = new PgAdapter(sql);
  afterAll(async () => { await sql?.end(); });
  servingCampusCases(() => db);
});
