import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import signupPage from '../src/pages/[locale]/signup.astro?raw';
import signinPage from '../src/pages/[locale]/signin.astro?raw';
import authPage from '../src/pages/auth/[token].astro?raw';
import linkSignin from '../src/lib/linkSignin.ts?raw';
import baseLayout from '../src/layouts/Base.astro?raw';
import securityPage from '../src/pages/[locale]/settings/security.astro?raw';
import reauthPage from '../src/pages/[locale]/reauth.astro?raw';
import legacyEmailChangePage from '../src/pages/email-change/[token].astro?raw';
import recoveryAdminPage from '../src/pages/admin/people/identity/recovery/[id].astro?raw';
import teamApplyPage from '../src/pages/[locale]/serve/apply.astro?raw';
import continuationStartRoute from '../src/pages/api/identity/continuation/start.ts?raw';
import continuationPage from '../src/pages/[locale]/identity/continue.astro?raw';
import { sendIdentityContactChangeOtp, sendIdentityOldContactNotice, sendIdentityRecoveryCompletedNotice, sendIdentitySigninLink, sendIdentityInvitation, sendIdentitySignupDecision, sendIdentitySignupOtp, sendIdentityStepUpOtp } from '../src/lib/identityNotify';

describe('identity route boundaries', () => {
  it('keeps signup profile creation behind verified OTP completion', () => {
    expect(signupPage).toContain('beginSignup');
    expect(signupPage).toContain('completeVerifiedSignup');
    expect(signupPage).toContain('claimSignupSessionDelivery');
    expect(signupPage).toContain('identityTrustedRequestContext');
    expect(signupPage).toContain('sendIdentitySignupOtp');
    expect(signupPage).toContain("authMethod: 'email_otp'");
    expect(signupPage).not.toContain('getPersonByEmail');
    expect(signupPage).not.toContain('sendMagicLink');
    expect(signupPage).not.toMatch(/INSERT\s+INTO\s+people/i);
  });

  it('uses the existence-neutral verified-owner signin gateway', () => {
    expect(signinPage).toContain('beginSignin');
    expect(signinPage).toContain('identityTrustedRequestContext');
    expect(signinPage).toContain('sendIdentitySigninLink');
    expect(signinPage).toContain('scheduleIdentityDelivery');
    expect(signinPage).not.toContain('await sendIdentitySigninLink');
    expect(signinPage).toContain('resolveIdentityDeviceCookie');
    expect(signupPage).toContain('resolveIdentityDeviceCookie');
    expect(signinPage).not.toContain('getPersonByEmail');
    expect(signinPage).not.toContain('sendMagicLink');
  });

  it('schedules Team OTP delivery and hardens every OTP/session response against storage and referrers', () => {
    expect(teamApplyPage).toContain('scheduleIdentityDelivery');
    expect(teamApplyPage).toContain('Astro.locals.cfContext');
    expect(teamApplyPage).not.toContain('await sendIdentitySignupOtp');
    expect(teamApplyPage).toContain("headers.set('Cache-Control', 'no-store')");
    expect(teamApplyPage).toContain("headers.set('Referrer-Policy', 'strict-origin')");
    expect(teamApplyPage).toContain("'cache-control': 'no-store'");
    expect(teamApplyPage).toContain("'referrer-policy': 'strict-origin'");
    expect(teamApplyPage).not.toContain('return Astro.redirect');
  });

  it('schedules business continuation OTP delivery and protects the continuation page', () => {
    expect(continuationStartRoute).toContain('scheduleIdentityDelivery');
    expect(continuationStartRoute).toContain('locals.cfContext');
    expect(continuationStartRoute).not.toContain('await sendIdentitySignupOtp');
    expect(continuationPage).toContain("Astro.response.headers.set('cache-control', 'no-store')");
    expect(continuationPage).toContain("Astro.response.headers.set('referrer-policy', 'no-referrer')");
  });

  it('gives every background delivery its own database client', () => {
    const sources = import.meta.glob<string>('../src/pages/**/*.{astro,ts}', { query: '?raw', import: 'default', eager: true });
    const calls = Object.values(sources).flatMap((source) => source.split('scheduleIdentityDelivery(').slice(1).map((rest) => {
      let depth = 1; let end = 0;
      while (depth > 0) { if (rest[end] === '(') depth += 1; else if (rest[end] === ')') depth -= 1; end += 1; }
      return rest.slice(0, end);
    }));
    expect(calls).toHaveLength(9);
    for (const call of calls) {
      expect(call).toMatch(/\(mailDb\) =>/u);
      expect(call).not.toMatch(/\b(?:db|rawDb|identityDb)\b/u);
    }
  });

  it('logs a failed account request without the text of the error', () => {
    const pages = import.meta.glob<string>('../src/pages/*/{recover,signin,signup}.astro', { query: '?raw', import: 'default', eager: true });
    const lines = Object.values(pages).flatMap((source) => source.match(/console\.error\(.*/gu) ?? []);
    expect(lines).toHaveLength(5);
    for (const line of lines) expect(line).toMatch(/', deliveryErrorLabel\(error\)\);$/u);
  });

  it('supports scanner-safe bound identity links and the legacy grace path', () => {
    expect(authPage).toContain('peekEmailLinkChallenge');
    expect(authPage).toContain('completeSigninLink');
    expect(authPage).toContain("searchParams.get('campus')");
    expect(authPage).toContain('consumeToken');
    expect(authPage).toContain('modern && vars.SESSION_SECRET');
    expect(authPage).toContain('linkSigninResponse');
    expect(linkSignin).toContain('loadSessionUser');
    expect(linkSignin).toContain("authMethod: 'magic_link'");
    expect(authPage).toContain('privateMetadata');
    expect(baseLayout).toContain('privateMetadata?: boolean');
    expect(baseLayout).toContain('!privateMetadata');
  });

  it('routes sensitive member account changes through the Security Center', () => {
    expect(securityPage).toContain('beginContactChange');
    expect(securityPage).toContain('completeContactChange');
    expect(securityPage).toContain('recentStepUpContext');
    expect(securityPage).toContain('revokeIdentitySessions');
    expect(securityPage).toContain('clearSessionCookie');
    expect(securityPage).toContain('shared / reachability');
    expect(securityPage).not.toContain('requestEmailChange');
    expect(securityPage).toContain('WHERE l.person_id=?1 AND l.ended_at IS NULL');
  });

  it('requires a target-bound OTP step-up and a safe relative return path', () => {
    expect(reauthPage).toContain('beginStepUp');
    expect(reauthPage).toContain('completeStepUp');
    expect(reauthPage).toContain("'email_otp'");
    expect(reauthPage).toContain('stepUpTime');
    expect(reauthPage).toContain('safeNext');
    expect(reauthPage).toContain('resolveIdentityDeviceCookie');
    expect(securityPage).toContain('resolveIdentityDeviceCookie');
    expect(reauthPage).not.toContain('Astro.redirect(next');
  });

  it('keeps the old email-change token endpoint permanently expired and mutation-free', () => {
    expect(legacyEmailChangePage).not.toContain('consumeEmailChange');
    expect(legacyEmailChangePage).not.toContain('peekEmailChange');
    expect(legacyEmailChangePage).not.toContain('requestEmailChange');
    expect(legacyEmailChangePage).toContain("tokenPagePresentation(Astro.request, 'emailChange', 'error', '', pageLocale)");
    expect(legacyEmailChangePage).not.toContain('Astro.request.method');
    expect(legacyEmailChangePage).not.toContain('<form');
    expect(legacyEmailChangePage).toContain('privateMetadata');
  });

  it('makes only the first attempt for a new notice from the recovery pages', () => {
    const pages = import.meta.glob<string>(['../src/pages/*/recover.astro', '../src/pages/admin/people/identity/recovery/*.astro'],
      { query: '?raw', import: 'default', eager: true });
    const calls = Object.values(pages).flatMap((source) => source.match(/deliver\w*Notifications\(/gu) ?? []);
    expect(calls).toEqual(['deliverNewIdentityRecoveryNotifications(', 'deliverNewIdentityRecoveryNotifications(']);
  });

  it('sends the completed recovery warning instead of the pending-request notice after execution', () => {
    expect(recoveryAdminPage).toContain('notificationLocale: lang');
    expect(recoveryAdminPage).toContain('deliverNewIdentityRecoveryNotifications');
    expect(recoveryAdminPage).not.toContain('enqueueIdentityRecoveryNotification');
    expect(recoveryAdminPage).not.toContain('sendIdentityRecoveryNotice');
  });

  it('requires explicit server-checked approval confirmation and renders a resolved target summary', () => {
    expect(recoveryAdminPage).toContain('confirm_review');
    expect(recoveryAdminPage).toContain("form.get('confirm_review')");
    expect(recoveryAdminPage).toContain('getIdentityRecoveryTargetSummary');
    expect(recoveryAdminPage).toContain('verifiedContactCategories');
    expect(recoveryAdminPage).toContain('riskCategories');
    expect(recoveryAdminPage).not.toContain('<dd>{recovery.personId');
  });
});

describe('identity verification notifications', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM email_log').run();
  });

  it.each([
    ['ready', [], 'Your account for', 'Please sign in with this email address.', 'https://church.example/en/signin?campus=a%26b'],
    ['again', ['groups', 'serve'], 'Please sign up again for', 'Please sign up again.', 'https://church.example/en/signup?campus=a%26b'],
    ['again', ['serve'], 'Please apply to serve again', 'Please send your application to serve again.', 'https://church.example/en/serve/apply?campus=a%26b'],
    ['again', ['people'], 'Your email address at', 'please contact the church office', null],
    ['declined', ['groups'], 'Your sign-up for', 'Please use your own address or contact the church office.', null],
  ] as const)('tells the person what staff decided about a sign-up: %s with %j', async (notice, modules, subject, body, link) => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const sent = await sendIdentitySignupDecision({ ...env, APP_ORIGIN: 'https://church.example/' }, env.DB,
      { to: 'decision-target@example.test', locale: 'en', notice, campusSlug: 'a&b', modules: new Set(modules) });
    const output = spy.mock.calls.flat().join('\n');
    spy.mockRestore();
    expect(sent).toBe(true);
    for (const text of ['to=decision-target@example.test', subject, body]) expect(output).toContain(text);
    if (link) expect(output).toContain(link); else expect(output).not.toContain('https://');
  });

  it('names the church in an invitation, as it is written', async () => {
    await env.DB.prepare("INSERT INTO settings(key,value) VALUES('site.name.en','St. Mary''s & Friends') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await sendIdentityInvitation({ ...env, APP_ORIGIN: 'https://church.example/' }, env.DB,
      { to: 'invited-target@example.test', publicId: '11111111-1111-4111-8111-111111111111', token: 'made-up-token-value-0001' }, 'en', 'a&b');
    const output = spy.mock.calls.flat().join('\n');
    spy.mockRestore();
    await env.DB.prepare("DELETE FROM settings WHERE key='site.name.en'").run();
    for (const text of ["Your invitation to sign in to St. Mary's & Friends", 'within 7 days', 'https://church.example/auth/invite/11111111-1111-4111-8111-111111111111.made-up-token-value-0001?campus=a%26b']) expect(output).toContain(text);
  });

  it('delivers signup OTP only to the gateway instruction and never logs the code', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const sent = await sendIdentitySignupOtp(env, env.DB, {
      to: 'verified-target@example.test',
      publicId: '11111111-1111-4111-8111-111111111111',
      code: '123456',
      expiresAt: '2030-01-01 00:10:00',
    }, 'zh');
    const output = spy.mock.calls.flat().join('\n');
    spy.mockRestore();

    expect(sent).toBe(true);
    expect(output).toContain('to=verified-target@example.test');
    expect(output).not.toContain('123456');
    expect(output).toContain('[sensitive email body omitted]');
    const log = await env.DB.prepare('SELECT kind,detail FROM email_log ORDER BY id DESC LIMIT 1')
      .first<{ kind: string; detail: string | null }>();
    expect(log).toEqual({ kind: 'identitySignupOtp', detail: null });
  });

  it('builds the target-bound campus link without putting its secret in email_log', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const sent = await sendIdentitySigninLink(env, env.DB, {
      to: 'owner@example.test',
      publicId: '22222222-2222-4222-8222-222222222222',
      token: 'secret-link-token',
      expiresAt: '2030-01-01 00:10:00',
    }, 'en', 'north-campus');
    const output = spy.mock.calls.flat().join('\n');
    spy.mockRestore();

    expect(sent).toBe(true);
    expect(output).toContain('/auth/22222222-2222-4222-8222-222222222222.secret-link-token?campus=north-campus');
    const log = await env.DB.prepare('SELECT kind,detail FROM email_log ORDER BY id DESC LIMIT 1')
      .first<{ kind: string; detail: string | null }>();
    expect(log).toEqual({ kind: 'identitySignin', detail: null });
  });

  it('delivers member-security OTPs and the old-contact alert without storing secrets in the log', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await sendIdentityStepUpOtp(env, env.DB, { to: 'member@example.test', publicId: crypto.randomUUID(), code: '654321', expiresAt: '2030-01-01 00:10:00' }, 'en');
    await sendIdentityContactChangeOtp(env, env.DB, { to: 'new@example.test', publicId: crypto.randomUUID(), code: '123456', expiresAt: '2030-01-01 00:10:00' }, 'zh');
    await sendIdentityOldContactNotice(env, env.DB, { to: 'old@example.test', locale: 'en' });
    spy.mockRestore();
    const { results } = await env.DB.prepare('SELECT kind,detail FROM email_log ORDER BY id').all<{ kind: string; detail: string | null }>();
    expect(results).toEqual([
      { kind: 'identityStepUpOtp', detail: null },
      { kind: 'identityContactChangeOtp', detail: null },
      { kind: 'identityOldContactNotice', detail: null },
    ]);
  });

  it('warns every old contact in the requested language after recovery ownership is replaced', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await sendIdentityRecoveryCompletedNotice(env, env.DB, { to: 'old-en@example.test', locale: 'en' });
    await sendIdentityRecoveryCompletedNotice(env, env.DB, { to: 'old-zh@example.test', locale: 'zh' });
    const output = spy.mock.calls.flat().join('\n');
    spy.mockRestore();

    expect(output).toContain('to=old-en@example.test');
    expect(output).toContain('verified sign-in ownership was replaced');
    expect(output).toContain('sessions were revoked');
    expect(output).toContain('report suspected fraud');
    expect(output).toContain('to=old-zh@example.test');
    expect(output).toContain('登录邮箱所有权已被替换');
    expect(output).toContain('会话已被撤销');
    expect(output).toContain('举报疑似欺诈');
    const { results } = await env.DB.prepare('SELECT kind,to_email,detail FROM email_log ORDER BY id')
      .all<{ kind: string; to_email: string; detail: string | null }>();
    expect(results).toEqual([
      { kind: 'identityRecoveryCompleted', to_email: 'old-en@example.test', detail: null },
      { kind: 'identityRecoveryCompleted', to_email: 'old-zh@example.test', detail: null },
    ]);
  });
});
