import { afterAll, describe } from 'vitest';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { planningCenterWeek } from '../planningCenterWeek';
import { hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('A week with Planning Center (PostgreSQL)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  afterAll(async () => { await sql?.end(); });
  planningCenterWeek(new PgAdapter(sql));
});
