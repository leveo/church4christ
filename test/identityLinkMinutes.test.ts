import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import diagram from '../docs/images/diagrams/cms-admin.svg?raw';
import signinSource from '../src/pages/[locale]/signin.astro?raw';
import { IDENTITY_CHALLENGE_MINUTES, identityTrustedRequestContext, issueEmailLinkChallenge } from '../src/lib/identityAuth';
import { loadDict, t } from '../src/lib/i18n';
import { SUPPORTED_LOCALES } from '../src/lib/locales';
import { tokenPagePresentation } from '../src/lib/tokenPagePresentation';

describe('how long an emailed sign-in link is valid', () => {
  it('is the number that the texts state', async () => {
    const link = await issueEmailLinkChallenge(env.DB, { IDENTITY_VERIFICATION_SECRET: 'link-minutes-secret-of-at-least-32-characters' }, {
      campusId: 1, email: 'link-minutes@example.test', purpose: 'login', source: 'web', now: '2026-01-10 12:00:00',
      requestContext: identityTrustedRequestContext(new Headers(), 'link-minutes'),
    });
    expect(Date.parse(`${link.expiresAt.replace(' ', 'T')}Z`) - Date.parse('2026-01-10T12:00:00Z')).toBe(IDENTITY_CHALLENGE_MINUTES * 60_000);
    expect(signinSource).toContain("t(locale, 'signin.sentBody', { minutes: IDENTITY_CHALLENGE_MINUTES })");
    expect(diagram).toContain(`single use · ${IDENTITY_CHALLENGE_MINUTES} min`);
  });

  it.each(SUPPORTED_LOCALES)('is stated in %s on the sign-in pages, with no other number', async (locale) => {
    await loadDict(locale);
    const sent = t(locale, 'signin.sentBody', { minutes: IDENTITY_CHALLENGE_MINUTES });
    const expired = tokenPagePresentation(new Request('https://church.example/auth/x'), 'auth', 'error', '', locale).body;
    // Japanese also writes the 1 of "only once" as a digit.
    for (const text of [sent, expired]) {
      expect(text.match(/\p{Nd}+/gu)?.filter((number) => number !== '1')).toEqual([String(IDENTITY_CHALLENGE_MINUTES)]);
    }
    // A text of its own in every language, so that no other language stands in for it.
    if (locale !== 'en') expect(sent).not.toBe(t('en', 'signin.sentBody', { minutes: IDENTITY_CHALLENGE_MINUTES }));
  });
});
