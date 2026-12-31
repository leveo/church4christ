// Account emails on BOTH backends, through the real modules: background delivery with its own
// database client, the email log, and which recovery notices the outbox sends. Runs against D1
// (test/accountEmails.d1.test.ts) and PostgreSQL (test/pg/accountEmails.pg.test.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppDb, AppStatement } from '../../src/lib/appDb';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { beginRecovery, completeRecoveryRequest } from '../../src/lib/identityAccount';
import { identityTrustedRequestContext } from '../../src/lib/identityAuth';
import { refreshIdentityPersonCanonicalKeys } from '../../src/lib/identityCanonical';
import { ensureActivePersonContactLink, upsertContactPoint } from '../../src/lib/identityDb';
import { scheduleIdentityDelivery } from '../../src/lib/identityDelivery';
import { sendIdentitySigninLink } from '../../src/lib/identityNotify';
import { approveIdentityRecovery, getIdentityRecoveryCase, listOpenIdentityRecoveryCases, vetoIdentityRecovery } from '../../src/lib/identityRecovery';
import {
  deliverIdentityRecoveryNotifications,
  deliverNewIdentityRecoveryNotifications,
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

/** PostgreSQL only: runs statements in a transaction that stays open until `end` is called. */
export type OpenTransaction = (statements: AppStatement[]) => Promise<{ end: () => Promise<void> }>;

export function defineAccountEmailCases(label: string, getDb: () => AppDb, getDbEnv: () => DbEnv, openTransaction?: OpenTransaction): void {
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

  async function addEmail(personId: number) {
    const email = `earlier-${++sequence}@example.test`;
    const point = await upsertContactPoint(getDb(), { kind: 'email', value: email });
    await ensureActivePersonContactLink(getDb(), { personId, contactPointId: point.id, kind: 'email', source: 'test' });
    await run("INSERT INTO verified_contact_owners(contact_point_id,person_id,verification_method) VALUES(?1,?2,'admin_review')", point.id, personId);
    return email;
  }

  /** A recovery request confirmed on 1 January of `y`; it stays open until 8 January. */
  async function recovery(y: number, accountEmail?: string, { reachable = `reachable-${++sequence}@example.test`, day = 1 } = {}) {
    const target = accountEmail ? { id: 0, email: accountEmail } : await person();
    const begun = await beginRecovery(getDb(), vars, {
      campusId: 1, accountEmail: target.email, reachableEmail: reachable, now: `${y}-01-0${day} 00:00:00`,
      requestContext: identityTrustedRequestContext(
        new Headers({ 'CF-Connecting-IP': `203.0.113.${sequence % 240 + 1}` }), `account-email-${sequence}`),
    });
    const completed = await completeRecoveryRequest(getDb(), vars, {
      campusId: 1, operationId: begun.public.operationId, publicId: begun.delivery.publicId, code: begun.delivery.code, now: `${y}-01-0${day} 00:01:00`,
    });
    if (completed.status !== 'review') throw new Error('test recovery case was not created');
    return { caseId: completed.recoveryCaseId, email: target.email, personId: target.id, reachable };
  }

  async function approve(caseId: number, now: string, db = getDb(), targetPersonId?: number) {
    const admin = await person(true);
    const at = Math.floor(Date.parse(`${now.replace(' ', 'T')}Z`) / 1000);
    return approveIdentityRecovery(db, vars, { campusId: 1, caseId, actorPersonId: admin.id, now, targetPersonId,
      assurance: { schemaVersion: 2, sessionId: crypto.randomUUID(), authMethod: 'email_otp', authTime: at, stepUpTime: at } });
  }

  async function hold(caseId: number, y: number, day = 1) {
    const held = await approve(caseId, `${y}-01-0${day} 00:02:00`);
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
      await deliverIdentityRecoveryNotifications(getDb(), mail.env, { caseId: completed.caseId, now: `${y}-01-01 00:03:00` });
      mail.to.length = 0;
      expect(await approve(completed.caseId, `${y}-01-02 00:03:00`)).toMatchObject({ status: 'completed' });

      // Case ends on 8 January 00:01; the completion notice stays current until 9 January 00:03.
      expect(await sweep(`${y}-01-09 00:03:00`)).toEqual({ attempted: 0, sent: 0, failed: 0 });
      expect(await sweep(`${y}-01-09 00:02:59`)).toEqual({ attempted: 1, sent: 1, failed: 0 });
      expect(mail.to).toEqual([completed.email]);
      expect(await outbox(expired.caseId)).toEqual({ request_old_contact: 'pending', hold_old_contact: 'pending' });
      expect(await outbox(blocked.caseId)).toEqual({ request_old_contact: 'pending', hold_old_contact: 'pending' });
      expect(await outbox(completed.caseId)).toEqual({ request_old_contact: 'sent', hold_old_contact: 'sent', completed_old_contact: 'sent' });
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

  describe(`waiting period of a recovery (${label})`, () => {
    const blocked = { status: 'blocked', reason: 'cooling_period' };
    const second = async (caseId: number, now: string) => (await getIdentityRecoveryCase(getDb(), 1, caseId, now))?.secondApproval;
    const deliver = (caseId: number, now: string, mail = mailer()) => deliverIdentityRecoveryNotifications(getDb(), mail.env, { caseId, now });
    const logEmail = (to: string, minutesAgo = 0, status = 'sent') => run(`INSERT INTO email_log(to_email,to_name,kind,status,created_at)
      VALUES(?1,'','test',?3,datetime('now',?2))`, to, `-${minutesAgo} minutes`, status);
    const holdNotice = async (caseId: number, email: string) => (await getDb().prepare(`SELECT o.id FROM identity_recovery_notification_outbox o
      JOIN contact_points c ON c.id=o.contact_point_id WHERE o.case_id=?1 AND o.category='hold_old_contact' AND c.normalized_value=?2`)
      .bind(caseId, email).first<number>('id'))!;

    /** An hourly attempt from 00:03 on 1 January that the mail service refuses for `address` only. */
    async function refuse(caseId: number, y: number, address: string, attempts: number, from = 0) {
      const mail = mailer(async () => { if (mail.to.at(-1) === address) throw new Error('refused'); });
      for (let hour = from; hour < from + attempts; hour += 1) {
        await deliver(caseId, new Date(Date.UTC(y, 0, 1, hour, 3)).toISOString().slice(0, 19).replace('T', ' '), mail);
      }
    }

    beforeEach(async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await run('DELETE FROM email_log');
      // An approval refreshes a limited number of people; the cases above created more.
      await refreshIdentityPersonCanonicalKeys(getDb(), { limit: 256 });
    });
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    it('counts from the time the notice was sent', async () => {
      const y = ++year;
      const { caseId } = await recovery(y);
      await hold(caseId, y);
      expect(await second(caseId, `${y}-01-01 00:03:00`)).toEqual({ status: 'waiting' });
      expect(await approve(caseId, `${y}-01-02 09:59:00`)).toEqual(blocked);
      await deliver(caseId, `${y}-01-02 10:00:00`);
      expect(await second(caseId, `${y}-01-02 10:00:01`)).toEqual({ status: 'from', at: `${y}-01-03 10:00:00` });
      expect(await approve(caseId, `${y}-01-02 10:01:00`)).toEqual(blocked);
      expect(await approve(caseId, `${y}-01-03 09:59:59`)).toEqual(blocked);
      expect(await approve(caseId, `${y}-01-03 10:00:00`)).toMatchObject({ status: 'completed' });
    });

    it('gives the queue the same state as the case', async () => {
      const y = ++year;
      const { caseId } = await recovery(y);
      const listed = async () => (await listOpenIdentityRecoveryCases(getDb(), 1)).find(({ id }) => id === caseId);
      expect(await listed()).toMatchObject({ holding: false, secondApproval: null });
      await hold(caseId, y);
      expect(await listed()).toMatchObject({ holding: true, secondApproval: { status: 'waiting' } });
      await deliver(caseId, `${y}-01-01 05:00:00`);
      expect(await listed()).toMatchObject({ holding: true, secondApproval: { status: 'from', at: `${y}-01-02 05:00:00` } });
      expect(await listed()).toEqual(await getIdentityRecoveryCase(getDb(), 1, caseId));
    });

    it('records the time after sending', async () => {
      const y = ++year;
      const { caseId } = await recovery(y);
      vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(y, 0, 1, 1) });
      const mail = mailer(async () => { vi.setSystemTime(Date.UTC(y, 0, 1, 1, 4)); });
      await deliverIdentityRecoveryNotifications(getDb(), mail.env, { caseId });
      expect(await getDb().prepare('SELECT sent_at FROM identity_recovery_notification_outbox WHERE case_id=?1')
        .bind(caseId).first<string>('sent_at')).toBe(`${y}-01-01 01:04:00`);
    });

    it('waits for every address and stops counting one that keeps refusing email', async () => {
      const y = ++year;
      const { caseId, email, personId } = await recovery(y);
      const refusing = await addEmail(personId);
      await hold(caseId, y);
      await refuse(caseId, y, refusing, 23);
      expect(await second(caseId, `${y}-01-01 23:00:00`)).toEqual({ status: 'waiting' });
      expect(await approve(caseId, `${y}-01-04 00:02:00`)).toEqual(blocked);
      await refuse(caseId, y, refusing, 1, 23);
      expect(await second(caseId, `${y}-01-02 00:00:00`)).toEqual({ status: 'from', at: `${y}-01-04 00:02:00` });
      expect(await approve(caseId, `${y}-01-04 00:01:59`)).toEqual(blocked);
      expect(await approve(caseId, `${y}-01-04 00:02:00`)).toMatchObject({ status: 'completed' });
      expect(await logged(email)).toContain('identityRecoveryHold:sent');
    });

    it('counts from the later sending when a refusing address accepts the notice after all', async () => {
      const y = ++year;
      const { caseId, personId } = await recovery(y);
      const refusing = await addEmail(personId);
      await hold(caseId, y);
      await refuse(caseId, y, refusing, 24);
      await deliver(caseId, `${y}-01-03 12:00:00`);
      expect(await approve(caseId, `${y}-01-04 00:02:00`)).toEqual(blocked);
      expect(await approve(caseId, `${y}-01-04 12:00:00`)).toMatchObject({ status: 'completed' });
    });

    it('keeps waiting while no other email goes out near the refusals', async () => {
      const y = ++year;
      const { caseId, email } = await recovery(y);
      await hold(caseId, y);
      await refuse(caseId, y, email, 24);
      const at = `${y}-01-05 00:00:00`;
      await logEmail('somebody-else@example.test', 0, 'failed');
      await logEmail(email, 30);
      expect(await approve(caseId, at)).toEqual(blocked);
      // One email went out 90 minutes before. Refusals within an hour of it count from the third on.
      await logEmail('somebody-else@example.test', 90);
      const id = await holdNotice(caseId, email);
      const receipt = (event: string, error: string | null) => run(`INSERT INTO identity_recovery_notification_receipts(outbox_id,event,attempt,error_code,created_at)
        VALUES(?1,?2,1,?3,datetime('now','-100 minutes'))`, id, event, error);
      const refusal = () => receipt('failed', 'send_failed');
      for (let i = 0; i < 3; i += 1) {
        await receipt('claimed', null);
        await receipt('failed', 'payload_invalid');
      }
      await refusal();
      await refusal();
      expect(await approve(caseId, at)).toEqual(blocked);
      await refusal();
      expect(await approve(caseId, at)).toMatchObject({ status: 'completed' });
    });

    it('keeps waiting for an address that receives other email', async () => {
      const y = ++year;
      const { caseId, email } = await recovery(y);
      await hold(caseId, y);
      await refuse(caseId, y, email, 24);
      await logEmail('somebody-else@example.test');
      await logEmail(email.toUpperCase());
      expect(await approve(caseId, `${y}-01-05 00:00:00`)).toEqual(blocked);
    });

    it('keeps waiting for a notice whose content could not be read', async () => {
      const y = ++year;
      const { caseId, email } = await recovery(y);
      await hold(caseId, y);
      await refuse(caseId, y, email, 24);
      await logEmail('somebody-else@example.test');
      await run(`UPDATE identity_recovery_notification_outbox SET state='claimed',attempt_count=attempt_count+1,
        lease_token_hash=?1,lease_expires_at='2030-01-01 00:00:00' WHERE id=?2`, 'a'.repeat(64), await holdNotice(caseId, email));
      expect(await approve(caseId, `${y}-01-05 00:00:00`)).toEqual(blocked);
      await run(`UPDATE identity_recovery_notification_outbox SET state='failed',lease_token_hash=NULL,lease_expires_at=NULL,
        last_error_code='payload_invalid' WHERE id=?1`, await holdNotice(caseId, email));
      expect(await approve(caseId, `${y}-01-05 00:00:00`)).toEqual(blocked);
    });

    it('counts only attempts that the mail service refused', async () => {
      const y = ++year;
      const { caseId, email } = await recovery(y);
      await hold(caseId, y);
      const id = await holdNotice(caseId, email);
      for (let attempt = 0; attempt < 21; attempt += 1) {
        await run(`UPDATE identity_recovery_notification_outbox SET state='claimed',attempt_count=attempt_count+1,
          lease_token_hash=?1,lease_expires_at='2030-01-01 00:00:00' WHERE id=?2`, 'a'.repeat(64), id);
        await run(`UPDATE identity_recovery_notification_outbox SET state='failed',lease_token_hash=NULL,lease_expires_at=NULL,
          last_error_code='payload_invalid' WHERE id=?1`, id);
      }
      await refuse(caseId, y, email, 23);
      await logEmail('somebody-else@example.test');
      expect(await approve(caseId, `${y}-01-05 00:00:00`)).toEqual(blocked);
      await refuse(caseId, y, email, 1, 23);
      expect(await approve(caseId, `${y}-01-05 00:00:00`)).toMatchObject({ status: 'completed' });
    });

    it('waits for an earlier address without a notice', async () => {
      const y = ++year;
      const { caseId, personId } = await recovery(y);
      await hold(caseId, y);
      await deliver(caseId, `${y}-01-01 00:03:00`);
      await run(`INSERT INTO identity_recovery_owner_snapshots(case_id,contact_point_id,snapshot_role,expected_owner_person_id,expected_generation)
        SELECT ?1,id,'target_auth',?2,0 FROM contact_points WHERE normalized_value=?3`, caseId, personId, await addEmail(personId));
      expect(await second(caseId, `${y}-01-05 00:00:00`)).toEqual({ status: 'unsent' });
      expect(await approve(caseId, `${y}-01-05 00:00:00`)).toEqual(blocked);
    });

    it('says when a request has ended, whether its notice was sent or not', async () => {
      const y = ++year;
      const sent = await recovery(y);
      const waiting = await recovery(y);
      await hold(sent.caseId, y);
      await hold(waiting.caseId, y);
      await deliver(sent.caseId, `${y}-01-01 00:03:00`);
      for (const { caseId } of [sent, waiting]) {
        expect((await second(caseId, `${y}-01-08 00:00:59`))?.status).toBe(caseId === sent.caseId ? 'from' : 'waiting');
        expect(await second(caseId, `${y}-01-08 00:01:00`)).toEqual({ status: 'ended', at: `${y}-01-08 00:01:00` });
      }
    });

    it('says when no attempt is left for a notice', async () => {
      const y = ++year;
      const { caseId, email } = await recovery(y);
      await hold(caseId, y);
      const id = await holdNotice(caseId, email);
      const claim = () => run(`UPDATE identity_recovery_notification_outbox SET state='claimed',attempt_count=attempt_count+1,
        lease_token_hash=?1,lease_expires_at=?2 WHERE id=?3`, 'a'.repeat(64), `${y}-01-05 04:05:00`, id);
      const fail = () => run(`UPDATE identity_recovery_notification_outbox SET state='failed',lease_token_hash=NULL,lease_expires_at=NULL,
        last_error_code='send_failed' WHERE id=?1`, id);
      for (let attempt = 0; attempt < 99; attempt += 1) {
        await claim();
        await fail();
      }
      expect(await second(caseId, `${y}-01-05 04:00:00`)).toEqual({ status: 'waiting' });
      await claim();
      expect(await second(caseId, `${y}-01-05 04:04:59`)).toEqual({ status: 'waiting' });
      expect(await second(caseId, `${y}-01-05 04:05:00`)).toEqual({ status: 'unsent' });
      await fail();
      expect(await second(caseId, `${y}-01-05 04:04:59`)).toEqual({ status: 'unsent' });
      await deliver(caseId, `${y}-01-05 05:00:00`);
      expect(await outbox(caseId)).toEqual({ request_old_contact: 'sent', hold_old_contact: 'failed' });
      expect(await second(caseId, `${y}-01-08 00:01:00`)).toMatchObject({ status: 'ended' });
    });

    it('completes a new request for the same addresses after an earlier one ended', async () => {
      const y = ++year;
      const earlier = await recovery(y);
      await hold(earlier.caseId, y);
      const { caseId } = await recovery(y, earlier.email, { reachable: earlier.reachable, day: 7 });
      expect(await approve(caseId, `${y}-01-07 00:02:00`)).toMatchObject({ status: 'holding' });
      await deliver(caseId, `${y}-01-07 00:02:00`);
      expect(await approve(caseId, `${y}-01-08 00:02:00`)).toMatchObject({ status: 'completed' });
      expect(await getIdentityRecoveryCase(getDb(), 1, earlier.caseId)).toMatchObject({ state: 'expired' });
    });

    it('keeps the new address of an open request reserved for it', async () => {
      const y = ++year;
      const earlier = await recovery(y, undefined, { day: 2 });
      await hold(earlier.caseId, y, 2);
      const { caseId } = await recovery(y, earlier.email, { reachable: earlier.reachable, day: 3 });
      await hold(caseId, y, 3);
      await deliver(caseId, `${y}-01-03 00:02:00`);
      expect(await approve(caseId, `${y}-01-09 00:00:59`)).toEqual({ status: 'blocked', reason: 'stale_review' });
      expect(await getIdentityRecoveryCase(getDb(), 1, earlier.caseId)).toMatchObject({ state: 'open' });
      expect(await approve(caseId, `${y}-01-09 00:01:00`)).toMatchObject({ status: 'completed' });
    });

    it('counts from the first approval when no email address is known', async () => {
      const y = ++year;
      const { id } = await person();
      const { caseId } = await recovery(y, `unknown-${++sequence}@example.test`);
      const point = await upsertContactPoint(getDb(), { kind: 'phone', value: `+1312555${String(sequence % 10_000).padStart(4, '0')}` });
      await ensureActivePersonContactLink(getDb(), { personId: id, contactPointId: point.id, kind: 'phone', source: 'test' });
      await run('DELETE FROM verified_contact_owners WHERE person_id=?1', id);
      await run("INSERT INTO verified_contact_owners(contact_point_id,person_id,verification_method) VALUES(?1,?2,'admin_review')", point.id, id);
      expect(await approve(caseId, `${y}-01-01 00:02:00`, getDb(), id)).toMatchObject({ status: 'holding' });
      expect(await second(caseId, `${y}-01-01 00:03:00`)).toEqual({ status: 'from', at: `${y}-01-02 00:02:00` });
      expect(await approve(caseId, `${y}-01-02 00:01:59`)).toEqual(blocked);
      expect(await approve(caseId, `${y}-01-02 00:02:00`)).toMatchObject({ status: 'completed' });
    });

    it('says when a request ends before the waiting period', async () => {
      const y = ++year;
      const { caseId } = await recovery(y);
      await hold(caseId, y);
      const end = { status: 'too_late', at: `${y}-01-08 00:01:00` };
      expect(await second(caseId, `${y}-01-07 00:00:59`)).toEqual({ status: 'waiting' });
      await deliver(caseId, `${y}-01-07 00:01:00`);
      expect(await second(caseId, `${y}-01-07 00:02:00`)).toEqual(end);
      expect(await approve(caseId, `${y}-01-08 00:00:59`)).toEqual(blocked);
      expect(await approve(caseId, `${y}-01-08 00:01:00`)).toEqual({ status: 'blocked', reason: 'expired' });
      const waiting = await recovery(y);
      await hold(waiting.caseId, y);
      expect(await second(waiting.caseId, `${y}-01-07 00:01:00`)).toMatchObject({ status: 'waiting' });
      await refuse(waiting.caseId, y, waiting.email, 1);
      expect(await second(waiting.caseId, `${y}-01-07 00:01:00`)).toMatchObject({ status: 'waiting' });
    });

    it('makes one attempt from a page and leaves the others to the hourly job', async () => {
      const y = ++year;
      const { caseId } = await recovery(y);
      const refusing = mailer(async () => { throw new Error('refused'); });
      expect(await deliverNewIdentityRecoveryNotifications(getDb(), refusing.env, caseId)).toMatchObject({ failed: 1 });
      expect(await deliverNewIdentityRecoveryNotifications(getDb(), refusing.env, caseId)).toMatchObject({ attempted: 0 });
      expect(await deliver(caseId, `${y}-01-01 01:00:00`)).toMatchObject({ sent: 1 });
    });

    it('makes one attempt when several pages open together', async () => {
      const { caseId } = await recovery(++year);
      const refusing = mailer(async () => { throw new Error('refused'); });
      const db = getDb();
      // This page has read the waiting notices; another page then makes the attempt.
      const slow: AppDb = {
        supportsRowLocks: db.supportsRowLocks,
        batch: (statements) => db.batch(statements),
        prepare: (sql) => (sql.includes('ORDER BY o.attempt_count') ? {
          bind: (...values: unknown[]) => ({
            all: async () => {
              const read = await db.prepare(sql).bind(...values).all();
              expect(await deliverNewIdentityRecoveryNotifications(db, refusing.env, caseId)).toMatchObject({ failed: 1 });
              return read;
            },
          }),
        } as unknown as AppStatement : db.prepare(sql)),
      };
      expect(await deliverNewIdentityRecoveryNotifications(slow, refusing.env, caseId)).toEqual({ attempted: 0, sent: 0, failed: 0 });
      expect(refusing.to).toHaveLength(1);
    });

    it('needs the block link of its own approval in the notice', async () => {
      const y = ++year;
      const { caseId, email } = await recovery(y);
      await enqueueIdentityRecoveryNotification(getDb(), vars, { caseId, category: 'hold_old_contact', recipient: email, locale: 'en', vetoToken: 'v'.repeat(43) });
      await deliver(caseId, `${y}-01-01 00:01:30`);
      expect(await approve(caseId, `${y}-01-01 00:02:00`)).toEqual({ status: 'blocked', reason: 'stale_review' });
      expect(await second(caseId, `${y}-01-02 00:02:00`)).toBeNull();
    });

    it('completes once when two administrators approve together', async () => {
      const y = ++year;
      const { caseId } = await recovery(y);
      await hold(caseId, y);
      await deliver(caseId, `${y}-01-01 00:03:00`);
      const results = await Promise.all([1, 2].map(() => approve(caseId, `${y}-01-02 00:03:00`)));
      expect(results.map(({ status }) => status).sort()).toEqual(['blocked', 'completed']);
    });

    /** A case whose only address counts as undeliverable, approved at `at` while the notice still gets out. */
    async function undeliverable() {
      const y = ++year;
      const { caseId, email } = await recovery(y);
      await hold(caseId, y);
      await refuse(caseId, y, email, 24);
      await logEmail('somebody-else@example.test');
      const id = await holdNotice(caseId, email);
      const at = `${y}-01-05 00:00:00`;
      const sent = [
        getDb().prepare(`UPDATE identity_recovery_notification_outbox SET state='claimed',attempt_count=attempt_count+1,
          lease_token_hash=?1,lease_expires_at=?2 WHERE id=?3`).bind('b'.repeat(64), at, id),
        getDb().prepare(`UPDATE identity_recovery_notification_outbox SET state='sent',lease_token_hash=NULL,lease_expires_at=NULL,
          last_error_code=NULL,sent_at=?1 WHERE id=?2`).bind(at, id),
      ];
      return { caseId, at, sent };
    }
    const untouched = async (caseId: number) => {
      expect(await getDb().prepare('SELECT state FROM identity_recovery_cases WHERE id=?1').bind(caseId).first<string>('state')).toBe('open');
      expect(await count("SELECT COUNT(*) n FROM identity_recovery_decisions WHERE case_id=?1 AND decision<>'first_approval'", caseId)).toBe(0);
    };

    it('checks the waiting period again in the write', async () => {
      const { caseId, at, sent } = await undeliverable();
      const db = getDb();
      const between: AppDb = {
        supportsRowLocks: db.supportsRowLocks,
        prepare: (sql) => db.prepare(sql),
        batch: async (statements) => {
          if (statements.length > 5) await db.batch(sent);
          return db.batch(statements);
        },
      };
      expect(await approve(caseId, at, between)).toEqual({ status: 'blocked', reason: 'stale_review' });
      await untouched(caseId);
    });

    it.runIf(openTransaction)('waits for a notice that is being recorded as sent', async () => {
      const { caseId, at, sent } = await undeliverable();
      const recording = await openTransaction!(sent);
      const approval = approve(caseId, at);
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      await recording.end();
      expect(await approval).toEqual({ status: 'blocked', reason: 'stale_review' });
      await untouched(caseId);
    });
  });
}
