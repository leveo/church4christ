import { afterAll, describe } from 'vitest';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { leaderContactCases } from '../shared/leaderContactCases';
import { hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('contact details for team leaders (Postgres)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  const db = new PgAdapter(sql);
  afterAll(async () => { await sql?.end(); });
  leaderContactCases(() => db);
});
