import postgres from 'postgres';
import { childrenCases, kioskLanguages } from '../e2e/childrenCases';
import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get } from '../e2e/helpers';

kioskLanguages();

describe('Postgres-backed children dashboard', () => {
  it('renders seeded weekly dates and event totals through the built Worker', async () => {
    const secret = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
    const jwt = await mintSession(secret, { id: 1, email: 'admin@example.com', sessionEpoch: 0 });
    const response = await get('/admin/children', { cookie: `${SESSION_COOKIE}=${jwt}` });
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('Weekly check-ins');
    expect(html).toContain('Sunday Kids');
  });
});

// Let both workers reach the write before either can finish.
childrenCases(async start => {
  const { HYPERDRIVE } = env as unknown as { HYPERDRIVE: { connectionString: string } };
  const sql = postgres(HYPERDRIVE.connectionString, { max: 1, prepare: false, fetch_types: false });
  try {
    const pending = await sql.begin(async tx => {
      await tx.unsafe('LOCK TABLE household_members IN EXCLUSIVE MODE');
      const requests = start();
      requests.catch(() => undefined);
      await vi.waitFor(async () => {
        const waiting = await tx.unsafe(`
          SELECT pid FROM pg_locks WHERE relation = 'household_members'::regclass
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND NOT granted AND mode = 'RowShareLock'
        `);
        expect(waiting).toHaveLength(2);
      }, { timeout: 3000 });
      return { requests };
    });
    return await pending.requests;
  } finally {
    await sql.end({ timeout: 5 });
  }
});
