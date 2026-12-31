import { afterAll, describe } from 'vitest';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { learningLinkSuite } from '../support/learningLinkSuite';
import { hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('Learning programs and participant links (PostgreSQL)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  afterAll(async () => { await sql?.end(); });
  learningLinkSuite(() => new PgAdapter(sql));
});
