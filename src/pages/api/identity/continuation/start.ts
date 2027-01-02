import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import type { DbEnv } from '../../../../lib/dbProvider';
import type { EmailEnv } from '../../../../lib/email';
import { getFund } from '../../../../lib/fundDb';
import { getFundCampus } from '../../../../lib/givingDb';
import { getOpenEvent, listQuestions, listTicketTypes } from '../../../../lib/regDb';
import { validateSubmission } from '../../../../lib/regManage';
import { bagFromFormData, submissionFromBag } from '../../../../lib/regPublic';
import {
  beginGivingContinuation,
  beginRegistrationContinuation,
  signupOperationPublicId,
  type IdentityBusinessContinuationEnv,
} from '../../../../lib/identityBusinessContinuation';
import { identityTrustedRequestContext } from '../../../../lib/identityAuth';
import { IDENTITY_DEVICE_COOKIE, identityDeviceCookieHeader, resolveIdentityDeviceCookie } from '../../../../lib/identityDeviceCookie';
import { sendIdentitySignupOtp } from '../../../../lib/identityNotify';
import { scheduleIdentityDelivery } from '../../../../lib/identityDelivery';
import {
  identityContinuationCookieHeader,
  sealIdentityContinuationCookie,
} from '../../../../lib/identityContinuationCookie';
import { formLocale } from '../../../../lib/localeSettings';
import type { Locale } from '../../../../lib/locales';
import { getSetting } from '../../../../lib/settings';
import { canTakePayments } from '../../../../lib/backendCapabilities';
import { CHURCH_CURRENCY } from '../../../../lib/money';
import { stripeConfiguredMode, type StripeEnv } from '../../../../lib/stripe';
import { readFormData } from '../../../../lib/http';

export const prerender = false;

type ContinuationEnv = DbEnv & IdentityBusinessContinuationEnv & EmailEnv;
const vars = env as unknown as ContinuationEnv;

export const POST: APIRoute = async ({ request, locals }) => {
  const headers = new Headers({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  if (!locals.modules.has('giving') && !locals.modules.has('registration')) return new Response(null, { status: 404, headers });
  const form = await readFormData(request);
  if (!form) return redirect(`/${locals.locale}/identity/continue`, headers);
  const locale: Locale = formLocale(form.get('locale'), locals.locales) ?? locals.locale;
  const flow = String(form.get('flow') ?? '');
  if (String(form.get('website') ?? '') !== '') return redirect(`/${locale}/identity/continue`, headers);
  const campusId = locals.campusMode === 'campus' ? locals.campus?.id : 1;
  if (!campusId || (flow !== 'giving' && flow !== 'registration')) return redirect(`/${locale}/identity/continue`, headers);
  const suppliedIntentId = String(form.get('identityIntentId') ?? form.get('checkoutRequestId') ?? '').trim().toLowerCase();
  const intentId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(suppliedIntentId)
    ? suppliedIntentId : crypto.randomUUID();
  try {
    const rawDeviceCookie = request.headers.get('cookie')?.match(/(?:^|;\s*)c4c_identity_device=([^;]+)/u)?.[1];
    const resolvedDevice = await resolveIdentityDeviceCookie(vars, rawDeviceCookie ? decodeURIComponent(rawDeviceCookie) : null);
    if (resolvedDevice.replaced) headers.append('set-cookie', identityDeviceCookieHeader(resolvedDevice.cookieValue, import.meta.env.PROD));
    const requestContext = identityTrustedRequestContext(request.headers, resolvedDevice.deviceId);
    if (flow === 'giving') {
      if (!locals.modules.has('giving') || String(form.get('frequency') ?? 'once') !== 'once') throw new Error('identity_continuation_invalid');
      // No Stripe for the current mode means no checkout to continue into.
      if (stripeConfiguredMode(env as unknown as StripeEnv) === null) throw new Error('identity_continuation_invalid');
      const fundId = Number(form.get('fund_id'));
      // This form is for visitors. A page left open from before signing in can send it under All
      // campuses; a fund of another campus is then refused here, before any payment.
      if (locals.campusMode !== 'campus' && await getFundCampus(locals.rawDb, fundId) !== campusId) throw new Error('identity_continuation_invalid');
      const amount = Number(form.get('amount'));
      const amountCents = Number.isFinite(amount) ? Math.round(amount * 100) : NaN;
      const fund = await getFund(locals.db, locale, fundId);
      const currency = await getSetting(locals.db, 'giving.currency', CHURCH_CURRENCY);
      if (!fund || fund.active !== 1) throw new Error('identity_continuation_invalid');
      const begun = await beginGivingContinuation(locals.rawDb, vars, {
        campusId, intentId, requestContext, fundId, fundName: fund.name, amountCents, currency,
        frequency: 'once', locale, name: String(form.get('name') ?? ''), email: String(form.get('email') ?? ''),
      });
      const publicId = begun.status === 'verification_required' ? begun.delivery.publicId : await signupOperationPublicId(locals.rawDb, campusId, begun.operationId);
      if (!publicId) throw new Error('identity_continuation_pending');
      const cookie = await sealIdentityContinuationCookie(String(vars.IDENTITY_VERIFICATION_SECRET ?? ''), {
        intentId, operationId: begun.operationId, publicId,
        kind: 'giving', locale, returnPath: `/${locale}/give`,
      });
      headers.append('set-cookie', identityContinuationCookieHeader(cookie, import.meta.env.PROD));
      if (begun.status === 'verification_required') {
        await scheduleIdentityDelivery(locals.cfContext, vars, (mailDb) => sendIdentitySignupOtp(vars, mailDb, begun.delivery, locale));
      }
    } else {
      if (!locals.modules.has('registration')) throw new Error('identity_continuation_invalid');
      const eventId = Number(form.get('event_id'));
      const event = await getOpenEvent(locals.db, locale, eventId);
      if (!event) throw new Error('identity_continuation_invalid');
      // As for a gift: a form from before signing in, sent under All campuses, is refused for an event of another campus.
      if (locals.campusMode !== 'campus' && await locals.rawDb.prepare('SELECT campus_id FROM reg_events WHERE id=?1').bind(eventId).first<number>('campus_id') !== campusId) throw new Error('identity_continuation_invalid');
      // Paid registration needs Stripe + Postgres; on D1 a priced event is refused.
      if (!canTakePayments(locals.dbBackend) && event.price_cents !== null && event.price_cents > 0) {
        return redirect(`/${locale}/register/${event.id}?error=paid_unavailable`, headers);
      }
      const questions = await listQuestions(locals.db, locale, eventId);
      // Contact, people and answers are validated by the function the review step ran. A problem
      // sends the same body back to the form (307): it re-validates and shows each one inline, so
      // nothing typed is lost and no value rides in a URL. Everything after this point still
      // collapses into the neutral continuation screen.
      const checked = validateSubmission(
        event,
        questions,
        submissionFromBag(bagFromFormData(form), questions, event.max_party_size ?? 1),
        { ticketTypes: await listTicketTypes(locals.db, locale, eventId, { activeOnly: true }) },
      );
      if (!checked.ok) return redirect307(`/${locale}/register/${event.id}`, headers);
      const { contact, attendees, answers } = checked.value;
      // A guest has no household: people are names only. A single person with no phone stays a plain registration.
      const party = attendees.length > 1 || contact.phone !== null || attendees.some((a) => a.ticketTypeId !== null || a.answers.length > 0)
        ? { phone: contact.phone, attendees: attendees.map((a) => ({
            name: a.name,
            ...(a.ticketTypeId !== null ? { ticketTypeId: a.ticketTypeId } : {}),
            ...(a.answers.length > 0 ? { answers: a.answers } : {}),
          })) }
        : undefined;
      const begun = await beginRegistrationContinuation(locals.rawDb, vars, {
        campusId, intentId, requestContext, event, name: contact.name, email: contact.email, locale, answers,
        ...(party ? { party } : {}),
      });
      const publicId = begun.status === 'verification_required' ? begun.delivery.publicId : await signupOperationPublicId(locals.rawDb, campusId, begun.operationId);
      if (!publicId) throw new Error('identity_continuation_pending');
      const cookie = await sealIdentityContinuationCookie(String(vars.IDENTITY_VERIFICATION_SECRET ?? ''), {
        intentId, operationId: begun.operationId, publicId,
        kind: 'registration', locale, returnPath: `/${locale}/register/${event.id}`,
      });
      headers.append('set-cookie', identityContinuationCookieHeader(cookie, import.meta.env.PROD));
      if (begun.status === 'verification_required') {
        await scheduleIdentityDelivery(locals.cfContext, vars, (mailDb) => sendIdentitySignupOtp(vars, mailDb, begun.delivery, locale));
      }
    }
  } catch {
    // The flow intentionally collapses validation, unavailable identity, and
    // delivery failures into the same neutral continuation screen.
    return redirect(`/${locale}/identity/continue`, headers);
  }
  return redirect(`/${locale}/identity/continue`, headers);
};

function redirect307(location: string, headers: Headers): Response {
  headers.set('location', location);
  return new Response(null, { status: 307, headers });
}

function redirect(location: string, headers: Headers): Response {
  headers.set('location', location);
  return new Response(null, { status: 303, headers });
}
