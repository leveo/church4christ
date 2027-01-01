// Account emails on PostgreSQL: the same cases as test/accountEmails.d1.test.ts. Self-skips
// without DATABASE_URL. Plain Node has no `cloudflare:email`, so only that runtime class is
// supplied here; every module of the application is the real one.
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:email', () => ({
  EmailMessage: class { constructor(readonly from: string, readonly to: string, readonly raw: string) {} },
}));

import { scheduleIdentityDelivery } from '../../src/lib/identityDelivery';
import { PgAdapter, translatePlaceholders } from '../../src/lib/pgAdapter';
import { defineAccountEmailCases } from '../shared/accountEmailCases';
import { DATABASE_URL, hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('account emails', () => {
  const sql = hasPg ? pgClient() : (null as never);
  const db = hasPg ? new PgAdapter(sql) : (null as never);
  const strictUrl = () => {
    const url = new URL(DATABASE_URL);
    url.searchParams.set('default_transaction_isolation', 'repeatable read');
    return url.href;
  };
  const strictSql = hasPg ? pgClient(strictUrl()) : (null as never);
  const strictDb = hasPg ? new PgAdapter(strictSql) : (null as never);
  afterAll(async () => { await sql?.end(); await strictSql?.end(); });

  const dbEnv = { DB_BACKEND: 'supabase', HYPERDRIVE: { connectionString: DATABASE_URL } };
  defineAccountEmailCases('PostgreSQL', () => db, () => dbEnv, async (statements) => {
    let end!: () => void;
    const ended = new Promise<void>((resolve) => { end = resolve; });
    let ready!: () => void;
    const started = new Promise<void>((resolve) => { ready = resolve; });
    const transaction = sql.begin(async (tx) => {
      for (const { sqlText, params } of statements as unknown as { sqlText: string; params: unknown[] }[]) {
        await tx.unsafe(translatePlaceholders(sqlText), params as never[]);
      }
      ready();
      await ended;
    });
    await Promise.race([started, transaction]);
    return { end: async () => { end(); await transaction; } };
  }, () => strictDb);

  it.each(['finishes', 'fails'])('closes the connection of a delivery that %s', async (outcome) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const waits: Promise<unknown>[] = [];
    let pid = 0;
    await scheduleIdentityDelivery({ waitUntil: (work) => { waits.push(work); } }, dbEnv, async (mailDb) => {
      pid = (await mailDb.prepare('SELECT pg_backend_pid() AS pid').first<number>('pid'))!;
      if (outcome === 'fails') throw new Error('delivery failed');
      return true;
    });
    expect(await waits[0]).toBe(outcome === 'finishes');
    expect(pid).toBeGreaterThan(0);
    await vi.waitFor(async () => expect([...await sql.unsafe('SELECT pid FROM pg_stat_activity WHERE pid=$1', [pid])]).toEqual([]), { timeout: 5_000 });
    vi.restoreAllMocks();
  });
});
