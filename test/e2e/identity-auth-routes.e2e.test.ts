import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { beginRecovery, beginSignin, beginSignup, completeRecoveryRequest } from '../../src/lib/identityAccount';
import { identityTrustedRequestContext } from '../../src/lib/identityAuth';
import { beginTeamApplicationIntent } from '../../src/lib/identityBusinessIntent';
import { approveIdentityRecovery } from '../../src/lib/identityRecovery';
import { deliverIdentityRecoveryNotifications } from '../../src/lib/identityRecoveryOutbox';
import type { IdentityRecoveryKeyEnv } from '../../src/lib/identityRecoveryKey';
import { ensureActivePersonContactLink, upsertContactPoint } from '../../src/lib/identityDb';
import { mintSession, verifySession, SESSION_COOKIE } from '../../src/lib/session';
import { cookiePair, get, post, submitFrom } from './helpers';

const IDENTITY_ENV = env as unknown as { IDENTITY_VERIFICATION_SECRET?: string } & IdentityRecoveryKeyEnv;
const SESSION_SECRET = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;

async function seedVerifiedOwner(personId: number, email: string, id: number): Promise<void> {
  await env.DB.prepare(`INSERT INTO contact_points(id,kind,normalized_value,display_value) VALUES(?1,'email',?2,?2)
    ON CONFLICT(kind,normalized_value) DO NOTHING`).bind(id, email).run();
  const contactPointId = await env.DB.prepare("SELECT id FROM contact_points WHERE kind='email' AND normalized_value=?1")
    .bind(email).first<number>('id');
  if (!contactPointId) throw new Error('seed contact point unavailable');
  await env.DB.prepare(`INSERT INTO person_contact_links(person_id,contact_point_id,kind,source,is_primary)
    SELECT ?1,?2,'email','e2e',1 WHERE NOT EXISTS (
      SELECT 1 FROM person_contact_links WHERE person_id=?1 AND contact_point_id=?2 AND ended_at IS NULL
    )`).bind(personId, contactPointId).run();
  await env.DB.prepare(`INSERT INTO verified_contact_owners(contact_point_id,person_id,verification_method)
    SELECT ?1,?2,'admin_review' WHERE NOT EXISTS (
      SELECT 1 FROM verified_contact_owners WHERE contact_point_id=?1
    )`).bind(contactPointId, personId).run();
  const owner = await env.DB.prepare('SELECT person_id FROM verified_contact_owners WHERE contact_point_id=?1')
    .bind(contactPointId).first<number>('person_id');
  if (owner !== personId) throw new Error('seed contact point belongs to a different person');
}

describe('verified signup route', () => {
  it('idempotently reuses a migration-backfilled verified contact owner', async () => {
    await seedVerifiedOwner(6, 'faithful.wang@example.com', 98050);
    await seedVerifiedOwner(6, 'faithful.wang@example.com', 98050);
    expect(await env.DB.prepare(`SELECT count(*) n FROM contact_points
      WHERE kind='email' AND normalized_value='faithful.wang@example.com'`).first<number>('n')).toBe(1);
    expect(await env.DB.prepare(`SELECT count(*) n FROM verified_contact_owners o JOIN contact_points cp ON cp.id=o.contact_point_id
      WHERE cp.kind='email' AND cp.normalized_value='faithful.wang@example.com' AND o.person_id=6`).first<number>('n')).toBe(1);
  });

  it('does not create a person before the emailed OTP is verified', async () => {
    const email = 'route-preperson@example.test';
    const response = await post('/en/signup', `action=begin&first_name=Route&last_name=Signup&email=${encodeURIComponent(email)}`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('name="operation_id"');
    expect(html).toContain('name="public_id"');
    expect(await env.DB.prepare('SELECT count(*) n FROM people WHERE email=?1').bind(email).first<number>('n')).toBe(0);
  });

  it('completes a clean signup, creates one profile, and mints an email_otp session', async () => {
    const email = 'route-complete@example.test';
    const begun = await beginSignup(env.DB, IDENTITY_ENV, {
      campusId: 1,
      email,
      displayName: 'Route Complete',
      requestContext: identityTrustedRequestContext(new Headers({ 'CF-Connecting-IP': '203.0.113.211' }), 'e2e-signup-device'),
    });
    const response = await post('/en/signup', new URLSearchParams({
      action: 'verify',
      operation_id: begun.public.operationId,
      public_id: begun.delivery.publicId,
      code: begun.delivery.code,
    }).toString());
    expect(response.status).toBe(303);
    const cookie = response.headers.get('set-cookie') ?? '';
    expect(cookie).toContain(`${SESSION_COOKIE}=`);
    const token = cookie.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`))?.[1] ?? '';
    expect((await verifySession(SESSION_SECRET, token))?.assurance.authMethod).toBe('email_otp');
    expect(await env.DB.prepare('SELECT count(*) n FROM people WHERE email=?1').bind(email).first<number>('n')).toBe(1);

    const replay = await post('/en/signup', new URLSearchParams({
      action: 'verify', operation_id: begun.public.operationId, public_id: begun.delivery.publicId, code: begun.delivery.code,
    }).toString());
    expect(replay.status).toBe(200);
    expect(replay.headers.get('set-cookie') ?? '').not.toContain(`${SESSION_COOKIE}=`);
    expect(await replay.text()).toContain('invalid, expired, or already used');
  });

  it('allows only one concurrent signup completion to deliver a session', async () => {
    const begun = await beginSignup(env.DB, IDENTITY_ENV, {
      campusId: 1,
      email: 'route-concurrent-delivery@example.test',
      displayName: 'Concurrent Delivery',
      requestContext: identityTrustedRequestContext(new Headers({ 'CF-Connecting-IP': '203.0.113.217' }), 'e2e-concurrent-delivery'),
    });
    const body = new URLSearchParams({
      action: 'verify', operation_id: begun.public.operationId, public_id: begun.delivery.publicId, code: begun.delivery.code,
    }).toString();
    const responses = await Promise.all([post('/en/signup', body), post('/en/signup', body)]);
    expect(responses.filter((response) => response.status === 303)).toHaveLength(1);
    expect(responses.filter((response) => (response.headers.get('set-cookie') ?? '').includes(`${SESSION_COOKIE}=`))).toHaveLength(1);
  });

  it('authenticates an existing verified owner without creating or renaming a profile', async () => {
    const email = 'faithful.wang@example.com';
    const storedName = 'Faithful Wang 王信实';
    await env.DB.prepare('UPDATE people SET display_name=?1 WHERE id=6').bind(storedName).run();
    await seedVerifiedOwner(6, email, 98050);
    const begun = await beginSignup(env.DB, IDENTITY_ENV, {
      campusId: 1,
      email,
      displayName: 'Attacker Supplied Name',
      requestContext: identityTrustedRequestContext(new Headers({ 'CF-Connecting-IP': '203.0.113.215' }), 'e2e-owner-signup-device'),
    });
    const response = await post('/en/signup', new URLSearchParams({
      action: 'verify', operation_id: begun.public.operationId, public_id: begun.delivery.publicId, code: begun.delivery.code,
    }).toString());
    expect(response.status).toBe(303);
    expect(response.headers.get('set-cookie') ?? '').toContain(`${SESSION_COOKIE}=`);
    expect(await env.DB.prepare('SELECT count(*) n FROM people WHERE email=?1').bind(email).first<number>('n')).toBe(1);
    expect(await env.DB.prepare('SELECT display_name FROM people WHERE id=6').first<string>('display_name')).toBe(storedName);
  });

  it('preserves the bound operation after a wrong code so the correct code can be retried', async () => {
    const email = 'route-retry@example.test';
    const begun = await beginSignup(env.DB, IDENTITY_ENV, {
      campusId: 1,
      email,
      displayName: 'Route Retry',
      requestContext: identityTrustedRequestContext(new Headers({ 'CF-Connecting-IP': '203.0.113.216' }), 'e2e-retry-device'),
    });
    const wrongCode = begun.delivery.code === '000000' ? '111111' : '000000';
    const wrong = await post('/en/signup', new URLSearchParams({
      action: 'verify', operation_id: begun.public.operationId, public_id: begun.delivery.publicId, code: wrongCode,
    }).toString());
    const html = await wrong.text();
    expect(html).toContain(begun.public.operationId);
    expect(html).toContain(begun.delivery.publicId);
    expect(await env.DB.prepare('SELECT count(*) n FROM people WHERE email=?1').bind(email).first<number>('n')).toBe(0);

    const retried = await post('/en/signup', new URLSearchParams({
      action: 'verify', operation_id: begun.public.operationId, public_id: begun.delivery.publicId, code: begun.delivery.code,
    }).toString());
    expect(retried.status).toBe(303);
    expect(await env.DB.prepare('SELECT count(*) n FROM people WHERE email=?1').bind(email).first<number>('n')).toBe(1);
  });

  it.each(['signup', 'serve/apply'])('asks for the same code again on /%s while the name and email index is not up to date', async (path) => {
    const tag = path.replace('/', '-'); const email = `index-${tag}@example.test`; const intentId = crypto.randomUUID();
    await env.DB.prepare(`INSERT INTO people(display_name,email)
      WITH RECURSIVE rows_to_add(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM rows_to_add WHERE i<1100)
      SELECT 'Index ' || i, ?1 || i || '@example.test' FROM rows_to_add`).bind(`${tag}-row-`).run();
    const context = identityTrustedRequestContext(new Headers({ 'CF-Connecting-IP': '203.0.113.218' }), `e2e-index-${tag}`);
    let body: URLSearchParams; let code: string;
    if (path === 'signup') {
      const begun = await beginSignup(env.DB, IDENTITY_ENV, { campusId: 1, email, displayName: 'Index Wait', requestContext: context });
      code = begun.delivery.code;
      body = new URLSearchParams({ action: 'verify', operation_id: begun.public.operationId, public_id: begun.delivery.publicId, code });
    } else {
      const teamId = await env.DB.prepare('SELECT MIN(id) id FROM teams WHERE deleted_at IS NULL').first<number>('id');
      const begun = await beginTeamApplicationIntent(env.DB, env as never, { campusId: 1, intentId, teamId: teamId!, positionId: null,
        message: 'Made up', name: 'Index Wait', email, phone: null, requestContext: context });
      if (begun.status !== 'verification_required') throw new Error('expected a code');
      code = begun.delivery.code;
      body = new URLSearchParams({ action: 'verify', intent_id: intentId, public_id: begun.delivery.publicId, code });
    }
    const waiting = await post(`/en/${path}`, body.toString());
    expect(waiting.status).toBe(200); expect(waiting.headers.get('set-cookie') ?? '').not.toContain(SESSION_COOKIE);
    const html = await waiting.text();
    expect(html).toContain('Your code is still valid: please enter it again.'); expect(html).toContain('name="code"');
    expect(html).not.toContain(code);
    const done = await post(`/en/${path}`, body.toString());
    expect(done.status).toBe(303); expect(done.headers.get('set-cookie')).toContain(SESSION_COOKIE);
  });

  it('renders a neutral review state without leaking case or person identifiers', async () => {
    const email = 'route-review@example.test';
    await env.DB.prepare("INSERT INTO people(id,display_name,email,role,active) VALUES(98001,'Prior Record',?1,'member',1)").bind(email).run();
    const begun = await beginSignup(env.DB, IDENTITY_ENV, {
      campusId: 1,
      email,
      displayName: 'Different Person',
      requestContext: identityTrustedRequestContext(new Headers({ 'CF-Connecting-IP': '203.0.113.212' }), 'e2e-review-device'),
    });
    const response = await post('/en/signup', new URLSearchParams({
      action: 'verify', operation_id: begun.public.operationId, public_id: begun.delivery.publicId, code: begun.delivery.code,
    }).toString());
    const html = await response.text();
    const review = await env.DB.prepare('SELECT id FROM identity_account_review_cases WHERE operation_id=?1')
      .bind(begun.public.operationId).first<number>('id');
    expect(response.status).toBe(200);
    expect(html).toContain('review');
    expect(html).not.toContain(begun.public.operationId);
    expect(html).not.toContain(begun.delivery.publicId);
    expect(html).not.toContain(String(review));
  });
});

describe('verified-owner signin route', () => {
  it('keeps known and unknown public status, body, and headers identical', async () => {
    await seedVerifiedOwner(3, 'sarah.johnson@example.com', 98100);
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const primed = await post('/en/signin', 'email=prime-device%40example.test');
    const signedDevice = cookiePair(primed.headers.get('set-cookie'));
    expect(signedDevice).toMatch(/^c4c_identity_device=v1\.[0-9a-f-]{36}\.[0-9a-f]{64}$/u);
    const known = await post('/en/signin', 'email=sarah.johnson%40example.com', { cookie: signedDevice });
    const unknown = await post('/en/signin', 'email=unknown-route%40example.test', { cookie: signedDevice });
    spy.mockRestore();
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(Object.fromEntries(known.headers)).toEqual(Object.fromEntries(unknown.headers));
    expect(await known.text()).toBe(await unknown.text());
  });

  it('rotates a forged device cookie instead of using the attacker-selected bucket', async () => {
    const attackerId = '11111111-1111-4111-8111-111111111111';
    const forged = `c4c_identity_device=v1.${attackerId}.${'0'.repeat(64)}`;
    const response = await post('/en/signin', 'email=forged-device%40example.test', { cookie: forged });
    const replacement = response.headers.get('set-cookie') ?? '';
    expect(replacement).toMatch(/c4c_identity_device=v1\.[0-9a-f-]{36}\.[0-9a-f]{64}/u);
    expect(replacement).not.toContain(attackerId);
    expect(replacement).toContain('HttpOnly');
    expect(replacement).toContain('Secure');
    expect(replacement).toContain('SameSite=Lax');
  });

  it('peeks a campus-bound modern link on GET and consumes it once on POST', async () => {
    await seedVerifiedOwner(4, 'grace.lin@example.com', 98200);
    const begun = await beginSignin(env.DB, IDENTITY_ENV, {
      campusId: 1,
      email: 'grace.lin@example.com',
      requestContext: identityTrustedRequestContext(new Headers({ 'CF-Connecting-IP': '203.0.113.213' }), 'e2e-signin-device'),
    });
    expect(begun.delivery).not.toBeNull();
    const delivery = begun.delivery!;
    const path = `/auth/${delivery.publicId}.${delivery.token}?campus=main`;

    const peek = await get(path);
    expect(peek.status).toBe(200);
    expect(peek.headers.get('cache-control')).toBe('no-store');
    expect(peek.headers.get('referrer-policy')).toBe('strict-origin');
    expect(peek.headers.get('x-content-type-options')).toBe('nosniff');
    const html = await peek.text();
    expect(html).not.toContain(delivery.publicId);
    expect(html).not.toContain(delivery.token);
    expect(html).not.toContain(path);
    expect(await env.DB.prepare('SELECT consumed_at FROM identity_challenges WHERE public_id=?1')
      .bind(delivery.publicId).first<string>('consumed_at')).toBeNull();

    const consumed = await submitFrom(peek, path);
    expect(consumed.status).toBe(303);
    expect(consumed.headers.get('cache-control')).toBe('no-store');
    expect(consumed.headers.get('referrer-policy')).toBe('strict-origin');
    expect(consumed.headers.get('x-content-type-options')).toBe('nosniff');
    expect(consumed.headers.get('set-cookie') ?? '').toContain(`${SESSION_COOKIE}=`);
    const replay = await post(path, '');
    expect(replay.status).toBe(200);
    expect(replay.headers.get('set-cookie') ?? '').not.toContain(`${SESSION_COOKIE}=`);
  });

  it('sends the page that asks for a code with a policy that lets its form through', async () => {
    const page = await get('/en/identity/continue');
    expect(page.status).toBe(200);
    expect(page.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  });

  it('rejects a modern link when the required campus query is absent', async () => {
    await seedVerifiedOwner(5, 'mark.liu@example.com', 98300);
    const begun = await beginSignin(env.DB, IDENTITY_ENV, {
      campusId: 1,
      email: 'mark.liu@example.com',
      requestContext: identityTrustedRequestContext(new Headers(), 'e2e-campus-device'),
    });
    const delivery = begun.delivery!;
    const response = await post(`/auth/${delivery.publicId}.${delivery.token}`, '');
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie') ?? '').not.toContain(`${SESSION_COOKIE}=`);
  });
});

describe('high-risk recovery route', () => {
  it('keeps known and unknown claimed targets visibly neutral', async () => {
    const known = await post('/en/recover', 'action=begin&account_email=mark.liu%40example.com&reachable_email=known-reachable%40example.test',
      { 'CF-Connecting-IP': '203.0.113.221' });
    const unknown = await post('/en/recover', 'action=begin&account_email=no-such-person%40example.test&reachable_email=unknown-reachable%40example.test',
      { 'CF-Connecting-IP': '203.0.113.222' });
    const normalizeOpaque = (html: string) => html.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gu, 'OPAQUE-ID');
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(normalizeOpaque(await known.text())).toBe(normalizeOpaque(await unknown.text()));
  });

  it('verifies the reachable mailbox once and makes a retried completion idempotent', async () => {
    const begun = await beginRecovery(env.DB, IDENTITY_ENV, {
      campusId: 1,
      accountEmail: 'mark.liu@example.com',
      reachableEmail: 'reachable-e2e-recovery@example.test',
      requestContext: identityTrustedRequestContext(new Headers({ 'CF-Connecting-IP': '203.0.113.219' }), 'e2e-recovery-device'),
    });
    const wrongCode = begun.delivery.code === '000000' ? '111111' : '000000';
    const wrong = await post('/en/recover', new URLSearchParams({ action: 'verify', operation_id: begun.public.operationId,
      public_id: begun.delivery.publicId, code: wrongCode }).toString());
    expect(await wrong.text()).toContain('invalid, expired, or already used');
    const accepted = await post('/en/recover', new URLSearchParams({ action: 'verify', operation_id: begun.public.operationId,
      public_id: begun.delivery.publicId, code: begun.delivery.code }).toString());
    expect(await accepted.text()).toContain('Request received');
    expect(await env.DB.prepare('SELECT state FROM identity_account_operations WHERE operation_id=?1').bind(begun.public.operationId).first<string>('state')).toBe('review');
    const replay = await post('/en/recover', new URLSearchParams({ action: 'verify', operation_id: begun.public.operationId,
      public_id: begun.delivery.publicId, code: begun.delivery.code }).toString());
    expect(await replay.text()).toContain('Request received');
    expect(await env.DB.prepare('SELECT count(*) n FROM identity_recovery_cases WHERE source_operation_id=?1')
      .bind(begun.public.operationId).first<number>('n')).toBe(1);
    expect(await env.DB.prepare(`SELECT count(*) n FROM identity_recovery_notification_outbox
      WHERE case_id=(SELECT result_case_id FROM identity_account_operations WHERE operation_id=?1)
        AND category='request_old_contact' AND state='sent'`).bind(begun.public.operationId).first<number>('n')).toBe(1);
    expect(await env.DB.prepare("SELECT count(*) n FROM email_log WHERE kind='identityRecoveryRequested' AND to_email='mark.liu@example.com'")
      .first<number>('n')).toBe(1);
  });

  it('executes the second approval through the admin route with a different fresh super admin', async () => {
    const targetId = 98501; const firstAdminId = 98502; const secondAdminId = 98503;
    const targetEmail = 'admin-route-recovery-target@example.test';
    await env.DB.batch([
      env.DB.prepare("INSERT INTO people(id,display_name,email,role,active) VALUES(?1,'Admin Route Target',?2,'member',1)").bind(targetId, targetEmail),
      env.DB.prepare("INSERT INTO people(id,display_name,email,role,super_admin,active) VALUES(?1,'First Route Admin','first-route-admin@example.test','admin',1,1)").bind(firstAdminId),
      env.DB.prepare("INSERT INTO people(id,display_name,email,role,super_admin,active) VALUES(?1,'Second Route Admin','second-route-admin@example.test','admin',1,1)").bind(secondAdminId),
    ]);
    await seedVerifiedOwner(targetId, targetEmail, 98510);
    const now = Date.now();
    const format = (value: number) => new Date(value).toISOString().slice(0, 19).replace('T', ' ');
    const begunAt = format(now - 24 * 60 * 60_000 - 4 * 60_000);
    const completedAt = format(now - 24 * 60 * 60_000 - 3 * 60_000);
    const approvedAt = format(now - 24 * 60 * 60_000 - 2 * 60_000);
    const begun = await beginRecovery(env.DB, IDENTITY_ENV, { campusId: 1, accountEmail: targetEmail,
      reachableEmail: 'admin-route-reachable@example.test', requestContext: identityTrustedRequestContext(new Headers(), 'admin-route-recovery'), now: begunAt });
    const completed = await completeRecoveryRequest(env.DB, IDENTITY_ENV, { campusId: 1, operationId: begun.public.operationId,
      publicId: begun.delivery.publicId, code: begun.delivery.code, now: completedAt });
    if (completed.status !== 'review') throw new Error('recovery case not created');
    const firstEpoch = Math.floor(Date.parse(`${approvedAt.replace(' ', 'T')}Z`) / 1000);
    expect((await approveIdentityRecovery(env.DB, IDENTITY_ENV, { campusId: 1, caseId: completed.recoveryCaseId,
      actorPersonId: firstAdminId, assurance: { schemaVersion: 2, sessionId: crypto.randomUUID(), authMethod: 'email_otp', authTime: firstEpoch, stepUpTime: firstEpoch },
      now: approvedAt })).status).toBe('holding');
    await deliverIdentityRecoveryNotifications(env.DB, { ...IDENTITY_ENV, EMAIL_DEV_LOG: '1' }, { caseId: completed.recoveryCaseId, now: approvedAt });
    const session = await mintSession(SESSION_SECRET, { id: secondAdminId, sessionEpoch: 0 }, { authMethod: 'email_otp' });
    const missingConfirmation = await post(`/admin/people/identity/recovery/${completed.recoveryCaseId}`, '', { cookie: `${SESSION_COOKIE}=${session}` });
    expect(missingConfirmation.status).toBe(200);
    expect(await env.DB.prepare('SELECT state FROM identity_recovery_cases WHERE id=?1').bind(completed.recoveryCaseId).first<string>('state')).toBe('open');
    const response = await post(`/admin/people/identity/recovery/${completed.recoveryCaseId}`, 'confirm_review=confirmed', { cookie: `${SESSION_COOKIE}=${session}` });
    expect(response.status).toBe(200);
    const completedHtml = await response.text();
    expect(completedHtml).toContain('Recovery completed');
    expect(completedHtml).not.toContain('data-second-approval');
    expect(completedHtml).toContain('Admin Route Target');
    expect(completedHtml).toContain('Verified contact categories');
    expect(await env.DB.prepare('SELECT state FROM identity_recovery_cases WHERE id=?1').bind(completed.recoveryCaseId).first<string>('state')).toBe('approved');
    expect(await env.DB.prepare('SELECT session_epoch FROM people WHERE id=?1').bind(targetId).first<number>('session_epoch')).toBe(1);
    expect(await env.DB.prepare(`SELECT count(*) n FROM identity_recovery_notification_outbox
      WHERE case_id=?1 AND category='completed_old_contact' AND state='sent'`).bind(completed.recoveryCaseId).first<number>('n')).toBe(1);
    const sentBeforeReplay = await env.DB.prepare("SELECT count(*) n FROM email_log WHERE kind='identityRecoveryCompleted'").first<number>('n');
    await post(`/admin/people/identity/recovery/${completed.recoveryCaseId}`, 'confirm_review=confirmed', { cookie: `${SESSION_COOKIE}=${session}` });
    expect(await env.DB.prepare("SELECT count(*) n FROM email_log WHERE kind='identityRecoveryCompleted'").first<number>('n')).toBe(sentBeforeReplay);
  });

  it('counts the waiting period on the staff page from the sending of the notice', async () => {
    const targetId = 98701; const adminIds = [98702, 98703]; const targetEmail = 'waiting-route-target@example.test';
    await env.DB.batch([
      env.DB.prepare("INSERT INTO people(id,display_name,email,role,active) VALUES(?1,'Waiting Target',?2,'member',1)").bind(targetId, targetEmail),
      ...adminIds.map((id) => env.DB.prepare("INSERT INTO people(id,display_name,email,role,super_admin,active) VALUES(?1,'Waiting Admin',?2,'admin',1,1)")
        .bind(id, `waiting-admin-${id}@example.test`)),
    ]);
    await seedVerifiedOwner(targetId, targetEmail, 98750);
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString().slice(0, 19).replace('T', ' ');
    const day = 24 * 60;
    const begun = await beginRecovery(env.DB, IDENTITY_ENV, { campusId: 1, accountEmail: targetEmail, reachableEmail: 'waiting-reachable@example.test',
      requestContext: identityTrustedRequestContext(new Headers(), 'waiting-route'), now: at(day + 4) });
    const request = await completeRecoveryRequest(env.DB, IDENTITY_ENV, { campusId: 1, operationId: begun.public.operationId,
      publicId: begun.delivery.publicId, code: begun.delivery.code, now: at(day + 3) });
    if (request.status !== 'review') throw new Error('recovery case not created');
    const approvedAt = at(day + 2); const epoch = Math.floor(Date.parse(`${approvedAt.replace(' ', 'T')}Z`) / 1000);
    expect((await approveIdentityRecovery(env.DB, IDENTITY_ENV, { campusId: 1, caseId: request.recoveryCaseId, actorPersonId: adminIds[0], now: approvedAt,
      assurance: { schemaVersion: 2, sessionId: crypto.randomUUID(), authMethod: 'email_otp', authTime: epoch, stepUpTime: epoch } })).status).toBe('holding');
    const path = `/admin/people/identity/recovery/${request.recoveryCaseId}`;
    const headers = { cookie: `${SESSION_COOKIE}=${await mintSession(SESSION_SECRET, { id: adminIds[1], sessionEpoch: 0 }, { authMethod: 'email_otp' })}` };
    const first = await (await post(path, 'confirm_review=confirmed', headers)).text();
    expect(first).toContain('data-second-approval="waiting"');
    expect(first).not.toContain('The request was blocked');
    expect(first).not.toContain('role="alert"');
    expect(first).not.toContain(targetEmail);
    await vi.waitFor(async () => expect(await env.DB.prepare(`SELECT state FROM identity_recovery_notification_outbox
      WHERE case_id=?1 AND category='hold_old_contact'`).bind(request.recoveryCaseId).first<string>('state')).toBe('sent'), { timeout: 5_000 });
    expect(await (await post(path, 'confirm_review=confirmed', headers)).text()).toContain('data-second-approval="from"');
    expect(await env.DB.prepare('SELECT state FROM identity_recovery_cases WHERE id=?1').bind(request.recoveryCaseId).first<string>('state')).toBe('open');
    const queue = await (await get('/admin/people/identity/recovery', headers)).text();
    expect(queue).toMatch(/hold · \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC</u);
    expect(queue).not.toContain(targetEmail);
    await env.DB.prepare(`INSERT INTO identity_recovery_owner_snapshots(case_id,contact_point_id,snapshot_role,expected_owner_person_id,expected_generation)
      SELECT id,contact_point_id,'target_auth',person_id,0 FROM identity_recovery_cases WHERE id=?1`).bind(request.recoveryCaseId).run();
    const unsent = await (await get(path, headers)).text();
    expect(unsent).toContain('data-second-approval="unsent"');
    expect(unsent).toContain('there are no further attempts');

    const ended = await beginRecovery(env.DB, IDENTITY_ENV, { campusId: 1, accountEmail: targetEmail, reachableEmail: 'ended-reachable@example.test',
      requestContext: identityTrustedRequestContext(new Headers(), 'ended-route'), now: at(8 * day + 2) });
    const old = await completeRecoveryRequest(env.DB, IDENTITY_ENV, { campusId: 1, operationId: ended.public.operationId,
      publicId: ended.delivery.publicId, code: ended.delivery.code, now: at(8 * day + 1) });
    if (old.status !== 'review') throw new Error('recovery case not created');
    const heldAt = at(8 * day); const heldEpoch = Math.floor(Date.parse(`${heldAt.replace(' ', 'T')}Z`) / 1000);
    expect((await approveIdentityRecovery(env.DB, IDENTITY_ENV, { campusId: 1, caseId: old.recoveryCaseId, actorPersonId: adminIds[0], now: heldAt,
      assurance: { schemaVersion: 2, sessionId: crypto.randomUUID(), authMethod: 'email_otp', authTime: heldEpoch, stepUpTime: heldEpoch } })).status).toBe('holding');
    const page = await (await get(`/admin/people/identity/recovery/${old.recoveryCaseId}`, headers)).text();
    expect(page).toContain('data-second-approval="ended"');
    expect(page).toContain('This request ended on');
    expect(await (await post(`/admin/people/identity/recovery/${old.recoveryCaseId}`, 'confirm_review=confirmed', headers)).text()).toContain('The request was blocked');
  });

  it('tells the second administrator what to do about an address that the mail service refuses', async () => {
    const targetId = 98801; const adminIds = [98802, 98803]; const targetEmail = 'refused-route-target@example.test';
    for (const [id, email, admin] of [[targetId, targetEmail, 0], [adminIds[0], 'refused-route-first@example.test', 1], [adminIds[1], 'refused-route-second@example.test', 1]] as const) {
      await env.DB.prepare(`INSERT INTO people(id,display_name,email,role,super_admin,active,identity_state)
        VALUES(?1,?2,?3,?4,?5,1,'active')`).bind(id, `Refused Route ${id}`, email, admin ? 'admin' : 'member', admin).run();
    }
    const contact = await upsertContactPoint(env.DB, { kind: 'email', value: targetEmail });
    await ensureActivePersonContactLink(env.DB, { personId: targetId, contactPointId: contact.id, kind: 'email', source: 'test' });
    await env.DB.prepare("INSERT INTO verified_contact_owners(contact_point_id,person_id,verification_method) VALUES(?1,?2,'admin_review')").bind(contact.id, targetId).run();
    const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
    const begun = await beginRecovery(env.DB, IDENTITY_ENV, { campusId: 1, accountEmail: targetEmail, reachableEmail: 'refused-reachable@example.test',
      requestContext: identityTrustedRequestContext(new Headers(), 'refused-route'), now: at(73) });
    const request = await completeRecoveryRequest(env.DB, IDENTITY_ENV, { campusId: 1, operationId: begun.public.operationId,
      publicId: begun.delivery.publicId, code: begun.delivery.code, now: at(73) });
    if (request.status !== 'review') throw new Error('recovery case not created');
    const epoch = Math.floor(Date.parse(`${at(72).replace(' ', 'T')}Z`) / 1000);
    // The notice exists for three days by the database's clock too.
    const earlier = { batch: (statements: never[]) => env.DB.batch(statements), prepare: (sql: string) => env.DB.prepare(
      sql.includes('INTO identity_recovery_notification_outbox') ? sql.replace('payload_ciphertext)', 'payload_ciphertext,created_at)')
        .replace('?7)', "?7,datetime('now','-72 hours'))") : sql) };
    expect((await approveIdentityRecovery(earlier as never, IDENTITY_ENV, { campusId: 1, caseId: request.recoveryCaseId, actorPersonId: adminIds[0], now: at(72),
      assurance: { schemaVersion: 2, sessionId: crypto.randomUUID(), authMethod: 'email_otp', authTime: epoch, stepUpTime: epoch } })).status).toBe('holding');
    const refusing = { ...IDENTITY_ENV, EMAIL_E2E_SINK: '0', EMAIL_DEV_LOG: '0', EMAIL_FROM: 'church@example.test',
      EMAIL: { send: async () => { throw Object.assign(new Error('refused'), { code: 'E_RECIPIENT_SUPPRESSED' }); } } as never };
    for (let hour = 26; hour > 0; hour -= 1) {
      await env.DB.prepare("UPDATE email_log SET created_at=datetime(created_at,'-1 hour') WHERE to_email=?1").bind(targetEmail).run();
      await deliverIdentityRecoveryNotifications(env.DB, refusing, { caseId: request.recoveryCaseId, now: at(hour) });
    }
    const path = `/admin/people/identity/recovery/${request.recoveryCaseId}`;
    const headers = { cookie: `${SESSION_COOKIE}=${await mintSession(SESSION_SECRET, { id: adminIds[1], sessionEpoch: 0 }, { authMethod: 'email_otp' })}` };
    const page = await (await post(path, 'confirm_review=confirmed', headers)).text();
    expect(page).toContain('data-second-approval="refused"');
    expect(page).toContain('sends a verification code to their own address about ten minutes before a full hour');
    expect(page).toContain('href="/en/reauth"');
    expect(page).not.toContain(targetEmail);
    expect(page).not.toContain('role="alert"');
    for (const minutes of [90, 30]) {
      await env.DB.prepare(`INSERT INTO email_log(to_email,to_name,kind,detail,status,created_at)
        VALUES('refused-route-second@example.test','','identityStepUp','<church@example.test>','sent',datetime('now',?1))`).bind(`-${minutes} minutes`).run();
    }
    const ready = await (await get(path, headers)).text();
    expect(ready).toContain('data-second-approval="from"');
    expect(ready).not.toContain('/en/reauth');
    expect(await (await post(path, 'confirm_review=confirmed', headers)).text()).toContain('Recovery completed.');
  });

  it('keeps veto GET mutation-free and requires an explicit replay-safe POST', async () => {
    const targetId = 98601; const firstAdminId = 98602;
    const targetEmail = 'veto-route-recovery-target@example.test';
    await env.DB.batch([
      env.DB.prepare("INSERT INTO people(id,display_name,email,role,active) VALUES(?1,'Veto Route Target',?2,'member',1)").bind(targetId, targetEmail),
      env.DB.prepare("INSERT INTO people(id,display_name,email,role,super_admin,active) VALUES(?1,'Veto Route Admin','veto-route-admin@example.test','admin',1,1)").bind(firstAdminId),
    ]);
    await seedVerifiedOwner(targetId, targetEmail, 98710);
    const now = new Date();
    const format = (value: Date) => value.toISOString().slice(0, 19).replace('T', ' ');
    const begun = await beginRecovery(env.DB, IDENTITY_ENV, { campusId: 1, accountEmail: targetEmail,
      reachableEmail: 'veto-route-reachable@example.test', requestContext: identityTrustedRequestContext(
        new Headers({ 'CF-Connecting-IP': '203.0.113.229' }), 'veto-route-recovery'), now: format(now) });
    const completed = await completeRecoveryRequest(env.DB, IDENTITY_ENV, { campusId: 1, operationId: begun.public.operationId,
      publicId: begun.delivery.publicId, code: begun.delivery.code, now: format(new Date(now.getTime() + 60_000)) });
    if (completed.status !== 'review') throw new Error('recovery case not created');
    const approvedAt = new Date(now.getTime() + 2 * 60_000);
    const approvedEpoch = Math.floor(approvedAt.getTime() / 1000);
    const first = await approveIdentityRecovery(env.DB, IDENTITY_ENV, { campusId: 1, caseId: completed.recoveryCaseId,
      actorPersonId: firstAdminId, assurance: { schemaVersion: 2, sessionId: crypto.randomUUID(), authMethod: 'email_otp', authTime: approvedEpoch, stepUpTime: approvedEpoch },
      now: format(approvedAt) });
    if (first.status !== 'holding') throw new Error('hold not created');
    const path = `/en/recovery-veto/${first.vetoToken}`;

    const peek = await get(path);
    expect(peek.status).toBe(200);
    expect(peek.headers.get('cache-control')).toBe('no-store');
    expect(peek.headers.get('referrer-policy')).toBe('strict-origin');
    expect(await peek.text()).not.toContain(first.vetoToken);
    expect(await env.DB.prepare("SELECT count(*) n FROM identity_recovery_decisions WHERE case_id=?1 AND decision='veto'")
      .bind(completed.recoveryCaseId).first<number>('n')).toBe(0);
    expect(await env.DB.prepare('SELECT state FROM identity_recovery_cases WHERE id=?1')
      .bind(completed.recoveryCaseId).first<string>('state')).toBe('open');

    const vetoed = await submitFrom(peek, path);
    expect(vetoed.status).toBe(200);
    expect(await vetoed.text()).toContain('The recovery request is blocked.');
    const replay = await post(path, '');
    expect(replay.status).toBe(200);
    expect(await replay.text()).toContain('The recovery request is blocked.');
    expect(await env.DB.prepare("SELECT count(*) n FROM identity_recovery_decisions WHERE case_id=?1 AND decision='veto'")
      .bind(completed.recoveryCaseId).first<number>('n')).toBe(1);
    expect(await env.DB.prepare('SELECT state FROM identity_recovery_cases WHERE id=?1')
      .bind(completed.recoveryCaseId).first<string>('state')).toBe('rejected');
  });
});
