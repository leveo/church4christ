import { afterAll, describe, vi } from 'vitest';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { groupPrivacyCases } from '../shared/groupPrivacyCases';
import { hasPg, pgClient } from './helpers';

vi.mock('../../src/lib/email', () => ({ sendEmail: vi.fn(), escapeHtml: (value: string) => value }));

describe.skipIf(!hasPg)('people search and attendance links of a group (Postgres)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  const db = new PgAdapter(sql);
  afterAll(async () => { await sql?.end(); });
  groupPrivacyCases(() => db);
});
