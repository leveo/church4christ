import { afterAll, describe, vi } from 'vitest';

// Plain Node has no `cloudflare:email`. Every module of the application is the real one.
vi.mock('cloudflare:email', () => ({ EmailMessage: class {} }));

import { PgAdapter } from '../../src/lib/pgAdapter';
import { signinInvitationSuite } from '../support/signinInvitationSuite';
import { hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('invitations to sign in (PostgreSQL)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  const db = hasPg ? new PgAdapter(sql) : (null as never);
  afterAll(async () => { await sql?.end(); });
  signinInvitationSuite(() => db);
});
