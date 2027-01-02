import { afterAll, describe, expect, it, vi } from 'vitest';

// Plain Node has no `cloudflare:email`. Every module of the application is the real one.
vi.mock('cloudflare:email', () => ({ EmailMessage: class {} }));

import type postgres from 'postgres';
import type { AppDb, AppStatement } from '../../src/lib/appDb';
import { PgAdapter, translatePlaceholders } from '../../src/lib/pgAdapter';
import { signinInvitationSuite, type InvitationTools } from '../support/signinInvitationSuite';
import { hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('invitations to sign in (PostgreSQL)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  const writer = hasPg ? pgClient() : (null as never);
  const db = hasPg ? new PgAdapter(sql) : (null as never);
  afterAll(async () => { await Promise.all([sql?.end(), writer?.end()]); });
  signinInvitationSuite(() => db, (tools) => describe('with two connections', () => twoConnections(sql, writer, tools)));
});

function twoConnections(sql: postgres.Sql, writer: postgres.Sql, { person, contactOf, next, send, invited, confirm, stateOf, owners }: InvitationTools): void {
  /** Starts `work` and returns when it waits for the transaction `tx`, or is done without waiting. */
  async function startBehind<T>(tx: postgres.TransactionSql, work: () => Promise<T>): Promise<{ result: Promise<T>; waited: boolean }> {
    let finished = false; const result = work(); result.then(() => { finished = true; }, () => { finished = true; });
    for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
      if (finished) return { result, waited: false };
      if ((await tx`SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid)) LIMIT 1`).length) return { result, waited: true };
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('The other connection neither finished nor waited');
  }
  const recovery = (on: postgres.Sql | postgres.TransactionSql, contact: number) => on`INSERT INTO identity_recovery_cases(id,campus_id,contact_point_id,requester_bucket_hash,expires_at)
    VALUES(${next()},1,${contact},${'c'.repeat(64)},'2036-01-01 00:00:00')`;

  it('a recovery for the address that is being stored is seen when an invitation is sent', async () => {
    const who = await person(); const contact = await contactOf(who.email); let sent!: ReturnType<typeof send>;
    await writer.begin(async (tx) => { await recovery(tx, contact); sent = (await startBehind(tx, () => send(who))).result; });
    expect(await sent).toEqual({ status: 'refused', reason: 'address_recovery' });
    expect(await sql`SELECT id FROM identity_invitations WHERE contact_point_id=${contact} AND state='open'`).toHaveLength(0);
  });

  it('a recovery for the address closes an invitation that is being stored', async () => {
    const who = await person(); const contact = await contactOf(who.email); let asked: Promise<unknown> = Promise.resolve();
    const db = new PgAdapter(sql);
    // The batch that stores the invitation, on its own connection: the request for a recovery comes before it ends.
    const through: AppDb = { supportsRowLocks: true, prepare: (text) => db.prepare(text), batch: (async (statements: AppStatement[]) => {
      const list = statements as unknown as { sqlText: string; params: never[] }[];
      if (!list.some((statement) => statement.sqlText.includes('signin_invitation_created'))) return db.batch(statements);
      return writer.begin(async (tx) => {
        const results = [];
        for (const statement of list) { const rows = await tx.unsafe(translatePlaceholders(statement.sqlText), statement.params); results.push({ results: rows, meta: { changes: rows.count }, success: true }); }
        asked = (await startBehind(tx, async () => recovery(sql, contact))).result;
        return results;
      });
    }) as AppDb['batch'] };
    expect(await send(who, through)).toEqual({ status: 'sent' }); await asked;
    expect(await sql`SELECT state,close_reason FROM identity_invitations WHERE contact_point_id=${contact}`).toMatchObject([{ state: 'closed', close_reason: 'recovery' }]);
  });

  it('does not confirm an invitation that is being closed, and leaves no account with a closed one', async () => {
    const { id, link } = await invited(); let confirmed!: ReturnType<typeof confirm>;
    await writer.begin(async (tx) => {
      await tx`UPDATE identity_invitations SET state='closed',close_reason='signup_review',closed_at=datetime('now') WHERE public_id=${link.publicId}`;
      confirmed = (await startBehind(tx, () => confirm(link))).result;
    });
    expect(await confirmed).toBeNull(); expect(await owners(id)).toBe(0);
    expect(await stateOf(link.publicId)).toEqual({ state: 'closed', reason: 'signup_review' });
  });

  it('confirms with a second try when PostgreSQL ends the first one because of a deadlock', async () => {
    const { id, link } = await invited(); let confirmed!: ReturnType<typeof confirm>; let waited = false;
    await writer.begin(async (tx) => {
      // The confirmation waits longer, so it is the one that is ended.
      await tx`SET LOCAL deadlock_timeout='30s'`;
      await tx`SELECT id FROM identity_invitations WHERE public_id=${link.publicId} FOR UPDATE`;
      const started = await startBehind(tx, () => confirm(link)); confirmed = started.result; waited = started.waited;
      await tx`SELECT id FROM people WHERE id=${id} FOR UPDATE`;
    });
    expect(waited).toBe(true); expect(await confirmed).toMatchObject({ personId: id });
    expect(await owners(id)).toBe(1); expect(await stateOf(link.publicId)).toEqual({ state: 'confirmed', reason: null });
  });

  it('does not confirm when the seven days end while it waits for a lock', async () => {
    const { id, link } = await invited(); let confirmed!: ReturnType<typeof confirm>;
    await sql`UPDATE identity_invitations SET expires_at=to_char((now() AT TIME ZONE 'UTC')+interval '2 seconds','YYYY-MM-DD HH24:MI:SS') WHERE public_id=${link.publicId}`;
    await writer.begin(async (tx) => {
      await tx`SELECT id FROM people WHERE id=${id} FOR UPDATE`;
      confirmed = (await startBehind(tx, () => confirm(link))).result;
      await new Promise((resolve) => setTimeout(resolve, 2_500));
    });
    expect(await confirmed).toBeNull(); expect(await owners(id)).toBe(0);
  });
}
