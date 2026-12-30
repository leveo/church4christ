import postgres from 'postgres';
import { childrenCases, kioskLanguages } from '../e2e/childrenCases';
import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { todayInTz } from '../../src/lib/dates';
import { get, post } from '../e2e/helpers';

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

it('records one pickup when three tablets submit together', async () => {
  const { HYPERDRIVE } = env as unknown as { HYPERDRIVE: { connectionString: string } };
  const sql = postgres(HYPERDRIVE.connectionString, { max: 1, prepare: false, fetch_types: false });
  try {
    const [row] = await sql`INSERT INTO checkins
      (event_id, household_id, household_member_id, child_name, security_code, checkin_date)
      VALUES (1, 2, 8, 'Oak', 'ABCD', ${todayInTz()}) RETURNING id`;
    try {
      await sql`CREATE TABLE pickup_updates (visit_id integer)`;
      await sql`CREATE FUNCTION count_pickups() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN INSERT INTO pickup_updates VALUES (NEW.id); RETURN NEW; END $$`;
      await sql`CREATE TRIGGER count_pickups AFTER UPDATE ON checkins
        FOR EACH ROW EXECUTE FUNCTION count_pickups()`;
      const pending = await sql.begin(async tx => {
        // Allow reads, then release all three writes together.
        await tx`LOCK TABLE checkins IN SHARE MODE`;
        const requests = Promise.all(Array.from({ length: 3 }, async () => {
          const response = await post('/kiosk/devkiosk1234567890abcdef12345678/household/2',
            'action=checkout&checkinId=' + row.id + '&code=ABCD');
          expect(response.status).toBe(200);
          return response.text();
        }));
        requests.catch(() => undefined);
        await vi.waitFor(async () => {
          const waiting = await tx`SELECT pid FROM pg_locks WHERE relation = 'checkins'::regclass
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND NOT granted AND mode = 'RowExclusiveLock'`;
          expect(waiting).toHaveLength(3);
        }, { timeout: 3000 });
        return { requests };
      });
      const pages = await pending.requests;
      const repeated = pages.filter(page => page.includes('This pickup has already been recorded.'));
      expect(repeated).toHaveLength(2);
      expect(repeated[0]).toBe(repeated[1]);
      expect(pages.filter(page => page.includes('<h1>'))).toHaveLength(1);
      expect(pages.join('')).not.toContain('role="alert"');
      expect(await sql`SELECT visit_id FROM pickup_updates`).toEqual([{ visit_id: row.id }]);
    } finally {
      await sql`DROP TRIGGER IF EXISTS count_pickups ON checkins`;
      await sql`DROP FUNCTION IF EXISTS count_pickups()`;
      await sql`DROP TABLE IF EXISTS pickup_updates`;
      await sql`DELETE FROM checkins WHERE id = ${row.id}`;
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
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
