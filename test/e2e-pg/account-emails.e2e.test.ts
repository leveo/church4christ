// Account emails through the built Worker on PostgreSQL: the page answers and the background
// delivery finishes on its own connection. The D1 counterpart is
// test/e2e/identity-auth-routes.e2e.test.ts.
import { env } from 'cloudflare:test';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { beginRecovery, completeRecoveryRequest } from '../../src/lib/identityAccount';
import { identityTrustedRequestContext } from '../../src/lib/identityAuth';
import { ensureActivePersonContactLink, upsertContactPoint } from '../../src/lib/identityDb';
import { approveIdentityRecovery } from '../../src/lib/identityRecovery';
import { deliverIdentityRecoveryNotifications } from '../../src/lib/identityRecoveryOutbox';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from '../e2e/helpers';

const vars = env as unknown as DbEnv & {
  SESSION_SECRET: string; IDENTITY_VERIFICATION_SECRET: string; IDENTITY_RECOVERY_KEY_SECRET: string; IDENTITY_RECOVERY_KEY_ID: string;
};
const email = 'account-emails-e2e@example.test';
const personId = 98_400;

describe('account emails from the built Worker on PostgreSQL', () => {
  const { db, end } = openDb(vars);
  const logged = async (kind: string) => (await db.prepare('SELECT status FROM email_log WHERE to_email=?1 AND kind=?2')
    .bind(email, kind).all<{ status: string }>()).results.map(({ status }) => status);

  beforeAll(async () => {
    await db.prepare("INSERT INTO people(id,display_name,email,role,active) VALUES(?1,'Account Emails',?2,'member',1)").bind(personId, email).run();
    const point = await upsertContactPoint(db, { kind: 'email', value: email });
    await ensureActivePersonContactLink(db, { personId, contactPointId: point.id, kind: 'email', source: 'test' });
    await db.prepare("INSERT INTO verified_contact_owners(contact_point_id,person_id,verification_method) VALUES(?1,?2,'admin_review')")
      .bind(point.id, personId).run();
  });
  afterAll(async () => { await end(); });

  it('logs the sign-in email', async () => {
    const response = await post('/en/signin', new URLSearchParams({ email }).toString(), { 'CF-Connecting-IP': '203.0.113.231' });
    expect(response.status).toBe(200);
    await response.text();
    await vi.waitFor(async () => expect(await logged('identitySignin')).toEqual(['devlog']), { timeout: 5_000 });
  });

  it('sends the notice of a confirmed recovery request and keeps the page neutral', async () => {
    const begun = await beginRecovery(db, vars, {
      campusId: 1, accountEmail: email, reachableEmail: 'account-emails-reachable@example.test',
      requestContext: identityTrustedRequestContext(new Headers({ 'CF-Connecting-IP': '203.0.113.232' }), 'account-emails-e2e'),
    });
    const response = await post('/en/recover', new URLSearchParams({ action: 'verify', operation_id: begun.public.operationId,
      public_id: begun.delivery.publicId, code: begun.delivery.code }).toString());
    expect(await response.text()).toContain('Request received');
    await vi.waitFor(async () => expect(await db.prepare(`SELECT o.state FROM identity_recovery_notification_outbox o
      JOIN identity_recovery_cases c ON c.id=o.case_id WHERE c.source_operation_id=?1`).bind(begun.public.operationId)
      .first<string>('state')).toBe('sent'), { timeout: 5_000 });
    expect(await logged('identityRecoveryRequested')).toEqual(['devlog']);
  });

  it('sends the notices of both approvals from the staff page', async () => {
    const admins = [personId + 1, personId + 2];
    for (const id of admins) {
      await db.prepare("INSERT INTO people(id,display_name,email,role,super_admin,active) VALUES(?1,'Account Admin',?2,'admin',1,1)")
        .bind(id, `account-admin-${id}@example.test`).run();
    }
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString().slice(0, 19).replace('T', ' ');
    const request = async (minutesAgo: number) => {
      const begun = await beginRecovery(db, vars, {
        campusId: 1, accountEmail: email, reachableEmail: `account-emails-${minutesAgo}@example.test`, now: at(minutesAgo),
        requestContext: identityTrustedRequestContext(new Headers({ 'CF-Connecting-IP': '203.0.113.233' }), `account-emails-${minutesAgo}`),
      });
      const completed = await completeRecoveryRequest(db, vars, { campusId: 1, operationId: begun.public.operationId,
        publicId: begun.delivery.publicId, code: begun.delivery.code, now: at(minutesAgo - 1) });
      if (completed.status !== 'review') throw new Error('test recovery case was not created');
      return completed.recoveryCaseId;
    };
    const cookie = async (adminId: number) => ({ cookie: `${SESSION_COOKIE}=${await mintSession(vars.SESSION_SECRET,
      { id: adminId, sessionEpoch: 0 }, { authMethod: 'email_otp' })}` });
    const page = (caseId: number) => `/admin/people/identity/recovery/${caseId}`;
    const approve = async (caseId: number, adminId: number) =>
      (await post(page(caseId), 'confirm_review=confirmed', await cookie(adminId))).text();
    const sent = (caseId: number, category: string) => vi.waitFor(async () => expect(await db.prepare(`SELECT state
      FROM identity_recovery_notification_outbox WHERE case_id=?1 AND category=?2`).bind(caseId, category).first<string>('state')).toBe('sent'), { timeout: 5_000 });

    const first = await request(5);
    await approve(first, admins[0]);
    await sent(first, 'hold_old_contact');
    const waiting = await (await get(page(first), await cookie(admins[1]))).text();
    expect(waiting).toContain('data-second-approval="from"');
    expect(waiting).not.toContain(email);

    const second = await request(24 * 60 + 5);
    const approvedAt = at(24 * 60 + 2);
    const epoch = Math.floor(Date.parse(`${approvedAt.replace(' ', 'T')}Z`) / 1000);
    expect((await approveIdentityRecovery(db, vars, { campusId: 1, caseId: second, actorPersonId: admins[0], now: approvedAt,
      assurance: { schemaVersion: 2, sessionId: crypto.randomUUID(), authMethod: 'email_otp', authTime: epoch, stepUpTime: epoch } })).status).toBe('holding');
    await deliverIdentityRecoveryNotifications(db, { ...vars, EMAIL_DEV_LOG: '1' }, { caseId: second, now: approvedAt });
    expect(await approve(second, admins[1])).toContain('Recovery completed');
    await sent(second, 'completed_old_contact');
  });
});
