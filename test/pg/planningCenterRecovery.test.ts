import { afterAll, describe } from 'vitest';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { planningCenterRecovery } from '../planningCenterRecovery';
import { hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('Planning Center recovery (PostgreSQL)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  afterAll(async () => { await sql?.end(); });
  planningCenterRecovery(new PgAdapter(sql));
});
