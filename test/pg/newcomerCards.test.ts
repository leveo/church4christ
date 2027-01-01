import { readFileSync } from 'node:fs';
import { afterAll, describe, vi } from 'vitest';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { newcomerCardCases } from '../shared/newcomerCardCases';
import { hasPg, pgClient } from './helpers';

vi.mock('../../src/lib/identityRecoveryOutbox', () => ({ prepareIdentityRecoveryNotification: async () => null }));

describe.skipIf(!hasPg)('newcomer cards (PostgreSQL)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  afterAll(async () => { await sql?.end(); });
  newcomerCardCases(() => new PgAdapter(sql), 'supabase', readFileSync('docs/upgrade.md', 'utf8'));
});
