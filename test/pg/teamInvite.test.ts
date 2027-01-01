import { afterAll, describe, vi } from 'vitest';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { teamInviteCases } from '../shared/teamInviteCases';
import { hasPg, pgClient } from './helpers';

// Plain Node has no Workers email runtime; the invitations are only logged here.
vi.mock('cloudflare:email', () => ({ EmailMessage: class {} }));

describe.skipIf(!hasPg)('serving teams: members and invitations (Postgres)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  const db = new PgAdapter(sql);
  afterAll(async () => { await sql?.end(); });
  teamInviteCases(() => db, 'supabase');
});
