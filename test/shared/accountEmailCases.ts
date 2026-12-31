// Account emails on BOTH backends, through the real modules: background delivery with its own
// database client, the email log, and which recovery notices the outbox sends. Runs against D1
// (test/accountEmails.d1.test.ts) and PostgreSQL (test/pg/accountEmails.pg.test.ts).
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { beginRecovery, completeRecoveryRequest } from '../../src/lib/identityAccount';
import { identityTrustedRequestContext } from '../../src/lib/identityAuth';
import { ensureActivePersonContactLink, upsertContactPoint } from '../../src/lib/identityDb';
import { scheduleIdentityDelivery } from '../../src/lib/identityDelivery';
import { sendIdentitySigninLink } from '../../src/lib/identityNotify';
import { approveIdentityRecovery, vetoIdentityRecovery } from '../../src/lib/identityRecovery';
import {
  deliverIdentityRecoveryNotifications,
  enqueueIdentityRecoveryNotification,
  runIdentityRecoveryNotificationSweep,
} from '../../src/lib/identityRecoveryOutbox';

const vars = {
  IDENTITY_VERIFICATION_SECRET: 'account-email-test-secret-at-least-thirty-two-characters',
  IDENTITY_RECOVERY_KEY_SECRET: 'account-email-stable-key-secret-at-least-thirty-two-characters',
  IDENTITY_RECOVERY_KEY_ID: 'v1',
  EMAIL_FROM: 'church@example.test',
  APP_ORIGIN: 'https://church.example',
};
// Every case has its own year, so the notices of one never look current to another.
let year = 2040;
let sequence = 640_000;

export function defineAccountEmailCases(label: string, getDb: () => AppDb, getDbEnv: () => DbEnv): void {
  const run = (sql: string, ...values: unknown[]) => getDb().prepare(sql).bind(...values).run();
  const count = (sql: string, ...values: unknown[]) => getDb().prepare(sql).bind(...values).first<number>('n');
  const logged = async (to: string) => (await getDb().prepare('SELECT kind,status FROM email_log WHERE to_email=?1 ORDER BY id')
    .bind(to).all<{ kind: string; status: string }>()).results.map(({ kind, status }) => `${kind}:${status}`);
  const outbox = async (caseId: number) => Object.fromEntries((await getDb()
    .prepare('SELECT category,state FROM identity_recovery_notification_outbox WHERE case_id=?1')
    .bind(caseId).all<{ category: string; state: string }>()).results.map((row) => [row.category, row.state]));

  function mailer(deliver: () => Promise<void> = async () => {}) {
    const to: string[] = [];
    const send = async (message: { to: string }) => { to.push(message.to); await deliver(); };
    return { to, env: { ...getDbEnv(), ...vars, EMAIL: { send } as never } };
  }

  async function person(superAdmin = false) {
    const id = ++sequence;
    const email = `person-${id}@example.test`;
    await run(`INSERT INTO people(id,display_name,email,role,super_admin,active,identity_state)
      VALUES(?1,?2,?3,?4,?5,1,'active')`, id, `Person ${id}`, email, superAdmin ? 'admin' : 'member', superAdmin ? 1 : 0);
    if (!superAdmin) {
      const point = await upsertContactPoint(getDb(), { kind: 'email', value: email });
      await ensureActivePersonContactLink(getDb(), { personId: id, contactPointId: point.id, kind: 'email', source: 'test' });
      await run("INSERT INTO verified_contact_owners(contact_point_id,person_id,verification_method) VALUES(?1,?2,'admin_review')", point.id, id);
    }
    return { id, email };
  }

  /** A recovery request confirmed on 1 January of `y`; it stays open until 8 January. */
  async function recovery(y: number) {
    const target = await person();
    const begun = await beginRecovery(getDb(), vars, {
      campusId: 1, accountEmail: target.email, reachableEmail: `reachable-${++sequence}@example.test`, now: `${y}-01-01 00:00:00`,
      requestContext: identityTrustedRequestContext(
        new Headers({ 'CF-Connecting-IP': `203.0.113.${sequence % 240 + 1}` }), `account-email-${sequence}`),
    });
    const completed = await completeRecoveryRequest(getDb(), vars, {
      campusId: 1, operationId: begun.public.operationId, publicId: begun.delivery.publicId, code: begun.delivery.code, now: `${y}-01-01 00:01:00`,
    });
    if (completed.status !== 'review') throw new Error('test recovery case was not created');
    return { caseId: completed.recoveryCaseId, email: target.email };
  }

  async function approve(caseId: number, now: string) {
    const admin = await person(true);
    const at = Math.floor(Date.parse(`${now.replace(' ', 'T')}Z`) / 1000);
    return approveIdentityRecovery(getDb(), vars, { campusId: 1, caseId, actorPersonId: admin.id, now,
      assurance: { schemaVersion: 2, sessionId: crypto.randomUUID(), authMethod: 'email_otp', authTime: at, stepUpTime: at } });
  }

  async function hold(caseId: number, y: number) {
    const held = await approve(caseId, `${y}-01-01 00:02:00`);
    if (held.status !== 'holding') throw new Error('test recovery hold was not created');
    return held.vetoToken;
  }

  /** Schedules a delivery the way a page does, then ends the request before the provider answers. */
  async function afterResponse(deliver: (env: ReturnType<typeof mailer>['env'], db: AppDb) => Promise<boolean>) {
    let answer!: () => void;
    const provider = new Promise<void>((resolve) => { answer = resolve; });
    const mail = mailer(() => provider);
    const waits: Promise<unknown>[] = [];
    const request = openDb(getDbEnv());
    await request.db.prepare('SELECT 1 n').first();
    await expect(scheduleIdentityDelivery({ waitUntil: (work) => { waits.push(work); } }, mail.env,
      (db) => deliver(mail.env, db))).resolves.toBe(true);
    await request.end();
    await vi.waitFor(() => expect(mail.to).toHaveLength(1), { timeout: 5_000 });
    answer();
    return { result: await waits[0], to: mail.to };
  }

  describe(`account emails (${label})`, () => {
    afterEach(() => { vi.restoreAllMocks(); });

    it('logs a sign-in email that finishes after the response', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { email } = await person();
      const sent = await afterResponse((env, db) => sendIdentitySigninLink(env, db,
        { to: email, publicId: 'public', token: 'token', expiresAt: '' }, 'en', 'main'));
      expect(sent).toEqual({ result: true, to: [email] });
      expect(await logged(email)).toEqual(['identitySignin:sent']);
      // Neither the branding nor the log reported a problem.
      expect(errors).not.toHaveBeenCalled();
    });

    it('sends, logs and acknowledges a recovery notice that finishes after the response', async () => {
      const y = ++year;
      const { caseId, email } = await recovery(y);
      const sent = await afterResponse(async (env, db) => {
        await deliverIdentityRecoveryNotifications(db, env, { caseId, now: `${y}-01-01 00:02:00` });
        return true;
      });
      expect(sent).toEqual({ result: true, to: [email] });
      expect(await outbox(caseId)).toEqual({ request_old_contact: 'sent' });
      expect(await logged(email)).toEqual(['identityRecoveryRequested:sent']);
    });

    it('names a failed delivery in the log without personal data and answers the page as usual', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const waits: Promise<unknown>[] = [];
      await expect(scheduleIdentityDelivery({ waitUntil: (work) => { waits.push(work); } }, getDbEnv(), async () => {
        throw new TypeError('refused for someone@example.test');
      })).resolves.toBe(true);
      await expect(waits[0]).resolves.toBe(false);
      expect(errors.mock.calls).toEqual([['{"event":"identity_delivery_failed","error":"TypeError"}']]);
    });

    it('sends every kind of recovery notice from the hourly job', async () => {
      const y = ++year;
      const { caseId, email } = await recovery(y);
      const mail = mailer();
      const sweep = (now: string) => deliverIdentityRecoveryNotifications(getDb(), mail.env, { now });
      expect(await sweep(`${y}-01-01 00:01:30`)).toEqual({ attempted: 1, sent: 1, failed: 0 });

      const vetoToken = await hold(caseId, y);
      const output = vi.spyOn(console, 'log').mockImplementation(() => {});
      expect(await deliverIdentityRecoveryNotifications(getDb(), { ...vars, EMAIL_DEV_LOG: '1' }, { now: `${y}-01-01 00:03:00` }))
        .toEqual({ attempted: 1, sent: 1, failed: 0 });
      expect(output.mock.calls.flat().join('\n')).toContain(`/en/recovery-veto/${vetoToken}`);

      expect(await approve(caseId, `${y}-01-02 00:03:00`)).toMatchObject({ status: 'completed' });
      expect(await sweep(`${y}-01-02 01:00:00`)).toEqual({ attempted: 1, sent: 1, failed: 0 });
      expect(await sweep(`${y}-01-02 02:00:00`)).toEqual({ attempted: 0, sent: 0, failed: 0 });
      expect(await outbox(caseId)).toEqual({ request_old_contact: 'sent', hold_old_contact: 'sent', completed_old_contact: 'sent' });
      expect(await logged(email)).toEqual([
        'identityRecoveryRequested:sent', 'identityRecoveryHold:devlog', 'identityRecoveryCompleted:sent',
      ]);
    });

    it('shows a refused notice in the email log and the log, then retries it once for two runs', async () => {
      const y = ++year;
      const { caseId, email } = await recovery(y);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const refusing = mailer(async () => { throw new Error('provider unavailable'); });
      expect(await deliverIdentityRecoveryNotifications(getDb(), refusing.env, { caseId, now: `${y}-01-01 00:02:00` }))
        .toEqual({ attempted: 1, sent: 0, failed: 1 });
      expect(await outbox(caseId)).toEqual({ request_old_contact: 'failed' });
      expect(await logged(email)).toEqual(['identityRecoveryRequested:failed']);
      const line = errors.mock.calls.map(([text]) => String(text)).find((text) => text.includes('identity_recovery_notice_failed'));
      expect(JSON.parse(line!)).toEqual({ event: 'identity_recovery_notice_failed', outboxId: expect.any(Number),
        category: 'request_old_contact', error: 'send_failed' });

      const mail = mailer();
      const runs = await Promise.all([1, 2].map(() => deliverIdentityRecoveryNotifications(getDb(), mail.env,
        { caseId, now: `${y}-01-01 01:00:00` })));
      expect(runs.reduce((sum, { sent }) => sum + sent, 0)).toBe(1);
      expect(mail.to).toEqual([email]);
    });

    it('takes over a notice whose lease ran out', async () => {
      const y = ++year;
      const { caseId, email } = await recovery(y);
      await run(`UPDATE identity_recovery_notification_outbox SET state='claimed',attempt_count=1,
        lease_token_hash=?1,lease_expires_at='2020-01-01 00:00:00' WHERE case_id=?2`, 'a'.repeat(64), caseId);
      const mail = mailer();
      expect(await deliverIdentityRecoveryNotifications(getDb(), mail.env, { now: `${y}-01-01 00:02:00` })).toMatchObject({ sent: 1 });
      expect(mail.to).toEqual([email]);
    });

    it('keeps notices of expired, blocked and completed cases unsent', async () => {
      const y = ++year;
      const mail = mailer();
      const sweep = (now: string) => deliverIdentityRecoveryNotifications(getDb(), mail.env, { now });
      const expired = await recovery(y);
      await hold(expired.caseId, y);
      const blocked = await recovery(y);
      await vetoIdentityRecovery(getDb(), vars, await hold(blocked.caseId, y), `${y}-01-01 00:03:00`);
      expect(await deliverIdentityRecoveryNotifications(getDb(), mail.env, { caseId: blocked.caseId, now: `${y}-01-01 00:04:00` }))
        .toEqual({ attempted: 0, sent: 0, failed: 0 });
      const completed = await recovery(y);
      await hold(completed.caseId, y);
      expect(await approve(completed.caseId, `${y}-01-02 00:03:00`)).toMatchObject({ status: 'completed' });

      // Case ends on 8 January 00:01; the completion notice stays current until 9 January 00:03.
      expect(await sweep(`${y}-01-09 00:03:00`)).toEqual({ attempted: 0, sent: 0, failed: 0 });
      expect(await sweep(`${y}-01-09 00:02:59`)).toEqual({ attempted: 1, sent: 1, failed: 0 });
      expect(mail.to).toEqual([completed.email]);
      expect(await outbox(expired.caseId)).toEqual({ request_old_contact: 'pending', hold_old_contact: 'pending' });
      expect(await outbox(blocked.caseId)).toEqual({ request_old_contact: 'pending', hold_old_contact: 'pending' });
      expect(await outbox(completed.caseId)).toEqual({ request_old_contact: 'pending', hold_old_contact: 'pending', completed_old_contact: 'sent' });
    });

    it('reaches a current notice behind a full page of old ones and one without attempts left', async () => {
      const old = ++year;
      const y = ++year;
      const past = await recovery(old);
      const insert = async (caseId: number, attempts: number) => {
        const point = await upsertContactPoint(getDb(), { kind: 'email', value: `extra-${++sequence}@example.test` });
        await run(`INSERT INTO identity_recovery_notification_outbox(case_id,category,contact_point_id,recipient_hash,locale,state,attempt_count)
          VALUES(?1,'request_old_contact',?2,?3,'en','failed',?4)`, caseId, point.id,
          sequence.toString(16).padStart(64, '0'), attempts);
      };
      for (let i = 0; i < 26; i += 1) await insert(past.caseId, 1);
      const current = await recovery(y);
      await insert(current.caseId, 100);
      const mail = mailer();
      expect(await deliverIdentityRecoveryNotifications(getDb(), mail.env, { now: `${y}-01-01 00:02:00` })).toEqual({ attempted: 1, sent: 1, failed: 0 });
      expect(mail.to).toEqual([current.email]);
    });

    it('gives every waiting notice its turn before it repeats one', async () => {
      const y = ++year;
      const refused = await recovery(y);
      for (let i = 0; i < 25; i += 1) {
        await enqueueIdentityRecoveryNotification(getDb(), vars, { caseId: refused.caseId, category: 'request_old_contact',
          recipient: (await person()).email, locale: 'en' });
      }
      const current = await recovery(y);
      const mail = mailer(async () => { if (mail.to.at(-1) !== current.email) throw new Error('refused'); });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const sweep = (now: string) => deliverIdentityRecoveryNotifications(getDb(), mail.env, { now });
      expect(await sweep(`${y}-01-01 01:00:00`)).toEqual({ attempted: 25, sent: 0, failed: 25 });
      expect(await sweep(`${y}-01-01 02:00:00`)).toEqual({ attempted: 25, sent: 1, failed: 24 });
      expect(await outbox(current.caseId)).toEqual({ request_old_contact: 'sent' });
    });

    it('sends the other notices of a run beside one whose content cannot be read', async () => {
      const y = ++year;
      const unreadable = await recovery(y);
      const point = await upsertContactPoint(getDb(), { kind: 'email', value: `unreadable-${++sequence}@example.test` });
      await run(`INSERT INTO identity_recovery_notification_outbox(case_id,category,contact_point_id,recipient_hash,locale,payload_key_id,payload_ciphertext)
        VALUES(?1,'hold_old_contact',?2,?3,'en','other-key',?4)`, unreadable.caseId, point.id,
        sequence.toString(16).padStart(64, '0'), 'x'.repeat(40));
      const current = await recovery(y);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const mail = mailer();
      expect(await deliverIdentityRecoveryNotifications(getDb(), mail.env, { now: `${y}-01-01 00:02:00` }))
        .toEqual({ attempted: 3, sent: 2, failed: 1 });
      expect(mail.to).toEqual([unreadable.email, current.email]);
      expect(errors.mock.calls.map(([text]) => JSON.parse(String(text)))).toEqual([{ event: 'identity_recovery_notice_failed',
        outboxId: expect.any(Number), category: 'hold_old_contact', error: 'payload_invalid' }]);
    });

    it('names an hourly job that could not run and still fails it', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const other = { ...mailer().env, IDENTITY_RECOVERY_KEY_ID: 'v2' };
      await expect(runIdentityRecoveryNotificationSweep(other, getDb())).rejects.toThrow('identity_recovery_key_configuration_mismatch');
      expect(errors.mock.calls).toEqual([
        ['{"event":"identity_recovery_notices_failed","error":"identity_recovery_key_configuration_mismatch"}'],
      ]);
    });

    it('keeps a second notice for the same case and address out of the outbox', async () => {
      const { caseId, email } = await recovery(++year);
      expect(await enqueueIdentityRecoveryNotification(getDb(), vars,
        { caseId, category: 'request_old_contact', recipient: email, locale: 'en' })).toBe(false);
      expect(await count('SELECT COUNT(*) n FROM identity_recovery_notification_outbox WHERE case_id=?1', caseId)).toBe(1);
    });
  });
}
