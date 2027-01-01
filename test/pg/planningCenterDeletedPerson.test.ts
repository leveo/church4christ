import { afterAll, describe } from 'vitest';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { planningCenterDeletedPerson } from '../planningCenterDeletedPerson';
import { hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('A person deleted in Planning Center (PostgreSQL)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  afterAll(async () => { await sql?.end(); });
  planningCenterDeletedPerson(new PgAdapter(sql));
});
