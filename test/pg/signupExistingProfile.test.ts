import { afterAll, describe, vi } from 'vitest';

// The account module also owns recovery, whose delivery module imports the Workers `cloudflare:email` runtime.
vi.mock('../../src/lib/identityRecoveryOutbox', () => ({ prepareIdentityRecoveryNotification: async () => null }));

import { PgAdapter } from '../../src/lib/pgAdapter';
import { signupExistingProfileSuite } from '../support/signupExistingProfileSuite';
import { hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('sign-up and existing profiles (PostgreSQL)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  const db = hasPg ? new PgAdapter(sql) : (null as never);
  afterAll(async () => { await sql?.end(); });
  signupExistingProfileSuite(() => db, 'supabase');
});
