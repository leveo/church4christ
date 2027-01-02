import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import type { EmailEnv } from '../../../../lib/email';
import {
  completeGivingContinuation,
  completeRegistrationContinuation,
  type IdentityBusinessContinuationEnv,
} from '../../../../lib/identityBusinessContinuation';
import { resolveSignupSessionDelivery } from '../../../../lib/identityAccount';
import { identityCodesPaused } from '../../../../lib/identityAuth';
import { IDENTITY_CONTINUATION_COOKIE, clearIdentityContinuationCookieHeader, openIdentityContinuationCookie } from '../../../../lib/identityContinuationCookie';
import { mintSession, sessionCookie } from '../../../../lib/session';
import { formLocale, recordLocale } from '../../../../lib/localeSettings';
import { sendConfirmation } from '../../../../lib/regNotify';
import { manageLanding } from '../../../../lib/regPublic';
import { readFormData } from '../../../../lib/http';

export const prerender = false;
type ContinuationEnv = IdentityBusinessContinuationEnv & EmailEnv & { SESSION_SECRET?: string; APP_ORIGIN?: string };
const vars = env as unknown as ContinuationEnv;

export const POST: APIRoute = async ({ request, locals }) => {
  const headers = new Headers({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  // Same module gate as `start`: the flow may have begun before the module was switched off.
  if (!locals.modules.has('giving') && !locals.modules.has('registration')) return new Response(null, { status: 404, headers });
  const form = await readFormData(request);
  if (!form) return redirect(`/${locals.locale}/identity/continue?error=invalid`, headers);
  const locale = formLocale(form.get('locale'), locals.locales) ?? locals.locale;
  const pending = await openIdentityContinuationCookie(String(vars.IDENTITY_VERIFICATION_SECRET ?? ''), continuationCookieValue(request.headers.get('cookie')));
  const campusId = locals.campusMode === 'campus' ? locals.campus?.id : 1;
  const code = String(form.get('code') ?? '').trim();
  if (!pending || !campusId || recordLocale(pending.locale, locals.locales) !== locale || !/^\d{6}$/u.test(code)) return redirect(`/${locale}/identity/continue?error=invalid`, headers);
  if (!locals.modules.has(pending.kind)) return redirect(`/${locale}/identity/continue?error=invalid`, headers);
  const refusedCode = async (otherwise: 'invalid' | 'waiting' = 'invalid') => redirect(`/${locale}/identity/continue?error=${
    await identityCodesPaused(locals.rawDb, { campusId, publicId: pending.publicId }) ? 'paused' : otherwise}`, headers);
  try {
    const result = pending.kind === 'giving'
      ? await completeGivingContinuation(locals.rawDb, vars, { campusId, intentId: pending.intentId, publicId: pending.publicId, code })
      : await completeRegistrationContinuation(locals.rawDb, vars, { campusId, intentId: pending.intentId, publicId: pending.publicId, code, appOrigin: vars.APP_ORIGIN ?? '' });
    // The code was right, but what the guest asked for is not possible any more, or Stripe refused it.
    if (result.status === 'office') {
      headers.append('set-cookie', clearIdentityContinuationCookieHeader(import.meta.env.PROD));
      return redirect(`/${locale}/identity/continue?error=office`, headers);
    }
    if (result.status === 'closed' || result.status === 'changed' || result.status === 'full' || result.status === 'not_enough' || result.status === 'sold_out') return redirect(`${pending.returnPath}?error=${result.status}`, headers);
    if (result.status === 'invalid') return await refusedCode();
    // A freshly created free registration: mail its confirmation now, with the manage
    // link that only exists in this result. Awaited (the db client is drained once the
    // response returns) and never throws; the daily sweep retries a failed send.
    if (pending.kind === 'registration' && result.status === 'done' && 'manageToken' in result
      && result.registrationId !== undefined && result.manageToken) {
      await sendConfirmation(vars, locals.rawDb, result.registrationId, { manageToken: result.manageToken });
    }
    // Stored without an account, so nobody is signed in.
    if ('guest' in result && result.guest && result.status !== 'waiting') {
      headers.append('set-cookie', clearIdentityContinuationCookieHeader(import.meta.env.PROD));
      return businessRedirect(pending, result, locale, headers, locals.campus?.slug);
    }
    // Stripe/DB recovery is still converging. Keep the signed HttpOnly
    // continuation credential and do not consume the one-time session-delivery
    // claim; the member can submit the same OTP again without exposing a
    // checkout id or confusing a registration id with an event route id.
    if (result.status === 'waiting' || result.status === 'retry') return redirect(`/${locale}/identity/continue?error=waiting`, headers);
    if (!('personId' in result) || !result.personId || !('sessionEpoch' in result) || result.sessionEpoch === undefined) {
      return redirect(`/${locale}/identity/continue?error=invalid`, headers);
    }
    if (!vars.SESSION_SECRET) return redirect(`/${locale}/identity/continue?error=invalid`, headers);
    const delivery = await resolveSignupSessionDelivery(locals.rawDb, vars, {
      campusId, operationId: pending.operationId, publicId: pending.publicId, code,
    });
    if (delivery.status === 'invalid' || delivery.sessionEpoch !== result.sessionEpoch) {
      return redirect(`/${locale}/identity/continue?error=invalid`, headers);
    }
    headers.append('set-cookie', clearIdentityContinuationCookieHeader(import.meta.env.PROD));
    if (delivery.status === 'already_claimed' && result.replay === true) return businessRedirect(pending, result, locale, headers, locals.campus?.slug);
    if (delivery.status !== 'claimed') return redirect(`/${locale}/identity/continue?error=invalid`, headers);
    const jwt = await mintSession(vars.SESSION_SECRET, { id: result.personId, sessionEpoch: delivery.sessionEpoch }, { authMethod: 'email_otp' });
    headers.append('set-cookie', sessionCookie(jwt, import.meta.env.PROD));
    return businessRedirect(pending, result, locale, headers, locals.campus?.slug);
  } catch {
    // For example the database did not answer: the code still works, unless codes are paused for the day.
    return await refusedCode('waiting');
  }
};

/** The cookie is client input: one that cannot be decoded counts as missing. */
function continuationCookieValue(header: string | null): string | null {
  const raw = header?.match(/(?:^|;\s*)c4_identity_continuation=([^;]+)/u)?.[1];
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function businessRedirect(
  pending: { kind: 'giving' | 'registration'; returnPath: string },
  result: Awaited<ReturnType<typeof completeGivingContinuation>> | Awaited<ReturnType<typeof completeRegistrationContinuation>>,
  locale: string,
  headers: Headers,
  campusSlug?: string,
): Response {
    if (pending.kind === 'giving' && result.status === 'redirect' && 'url' in result) return redirect(result.url, headers);
    if (pending.kind === 'registration' && result.status === 'redirect' && 'resolution' in result
      && result.resolution?.kind === 'redirect') return redirect(result.resolution.checkoutUrl, headers);
    // The same code again after the registration was cancelled or declined: there is no place, so no success page.
    if (pending.kind === 'registration' && 'registrationStatus' in result && (result.registrationStatus === 'cancelled' || result.registrationStatus === 'declined')) {
      return redirect(`${pending.returnPath}?error=${result.registrationStatus}`, headers);
    }
    // A freshly created free registration opens on its manage page; the token exists only in this
    // result and rides in the fragment. A replay has no token and keeps the plain confirmation page.
    if (pending.kind === 'registration' && result.status === 'done' && 'manageToken' in result && result.manageToken) {
      return redirect(manageLanding(locale, result.manageToken, campusSlug), headers);
    }
    if (pending.kind === 'registration' && 'registrationStatus' in result
      && (result.registrationStatus === 'waitlist' || result.registrationStatus === 'review')) {
      return redirect(`/${locale}/register/done?ok=1&status=${result.registrationStatus}`, headers);
    }
    return redirect(pending.returnPath.includes('/register/') ? `/${locale}/register/done?ok=1` : `/${locale}/give/thanks`, headers);
}

function redirect(location: string, headers: Headers): Response {
  headers.set('location', location);
  return new Response(null, { status: 303, headers });
}
