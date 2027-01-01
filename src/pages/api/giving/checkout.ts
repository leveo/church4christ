// Giving checkout endpoint with a server-rendered browser request UUID. Giving
// has no local pre-Checkout row; Stripe's stable idempotency key converges retries.
import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import {
  createOneTimeCheckout,
  createRecurringCheckout,
  StripeError,
  stripeConfiguredMode,
  type StripeEnv,
} from '../../../lib/stripe';
import { newCheckoutRequestId, parseCheckoutRequestId } from '../../../lib/stripeCheckoutRequests';
import { getFund } from '../../../lib/fundDb';
import { getDonorCampus, getFundCampus, getStripeCustomer } from '../../../lib/givingDb';
import { scopeDatabase } from '../../../lib/campusScope';
import { getSetting } from '../../../lib/settings';
import { CHURCH_CURRENCY } from '../../../lib/money';
import {
  givingCheckoutRequestDigest,
  normalizeGivingCheckoutInput,
  parseAmountToCents,
  parseFrequency,
  signRetryGivingCheckoutProof,
  verifyGivingCheckoutProof,
} from '../../../lib/givingCheckout';
import { formLocale } from '../../../lib/localeSettings';
import type { Locale } from '../../../lib/locales';
import { continuationPayloadDigest, signedInIdentitySourceContext, type IdentityBusinessContinuationEnv } from '../../../lib/identityBusinessContinuation';
import { readFormData } from '../../../lib/http';

export const prerender = false;

interface GivingCheckoutDeps {
  sessionSecret: string;
  stripeEnv: StripeEnv;
  getFund: typeof getFund;
  getFundCampus: typeof getFundCampus;
  getStripeCustomer: typeof getStripeCustomer;
  getSetting: typeof getSetting;
  createOneTimeCheckout: typeof createOneTimeCheckout;
  createRecurringCheckout: typeof createRecurringCheckout;
  identityEnv?: IdentityBusinessContinuationEnv;
  attachIdentitySource: typeof signedInIdentitySourceContext;
  getSessionEpoch(db: App.Locals['db'], personId: number): Promise<number | null>;
  getDonorCampus: typeof getDonorCampus;
}

const defaultDeps: GivingCheckoutDeps = {
  sessionSecret: String((env as unknown as { SESSION_SECRET?: string }).SESSION_SECRET ?? ''),
  stripeEnv: env as unknown as StripeEnv,
  getFund,
  getFundCampus,
  getStripeCustomer,
  getSetting,
  createOneTimeCheckout,
  createRecurringCheckout,
  identityEnv: env as unknown as IdentityBusinessContinuationEnv,
  attachIdentitySource: signedInIdentitySourceContext,
  getSessionEpoch: (db, personId) => db.prepare('SELECT session_epoch FROM people WHERE id=?1 AND active=1 AND deleted_at IS NULL')
    .bind(personId).first<number>('session_epoch'),
  getDonorCampus,
};

export function createGivingCheckoutHandler(deps: GivingCheckoutDeps = defaultDeps): APIRoute {
  return async ({ request, locals }) => {
    if (!locals.modules.has('giving')) return new Response('Not found', { status: 404 });
    const stripeMode = stripeConfiguredMode(deps.stripeEnv);
    if (stripeMode === null) return back(locals.locale, 'unavailable');
    const form = await readFormData(request);
    if (!form) return back(locals.locale, 'form');
    const locale: Locale = formLocale(form.get('locale'), locals.locales) ?? locals.locale;
    const user = locals.user;
    if (!user) return redirect(`/${locale}/signin?next=${encodeURIComponent(`/${locale}/give`)}`);
    let candidateRequestId: string;
    try {
      candidateRequestId = parseCheckoutRequestId(form.get('checkoutRequestId'));
    } catch {
      return back(locale, 'form');
    }
    const candidateProof = typeof form.get('checkoutRequestProof') === 'string'
      ? String(form.get('checkoutRequestProof'))
      : '';
    const verifiedProof = await verifyGivingCheckoutProof(
      deps.sessionSecret,
      candidateRequestId,
      candidateProof,
    );

    const fundId = Number(form.get('fund_id'));
    const amountCents = parseAmountToCents(String(form.get('amount') ?? ''));
    const frequency = parseFrequency(String(form.get('frequency') ?? 'once'));
    if (!Number.isInteger(fundId) || fundId <= 0) return back(locale, 'fund');
    // From here on the fund id is a valid integer: errors send the donor back with that fund still chosen.
    if (amountCents === null) return back(locale, 'amount', fundId);
    if (frequency === null) return back(locale, 'frequency', fundId);

    // A gift belongs to the campus of its fund. Under All campuses the chosen fund names it,
    // and a closed campus takes no new gifts, also from a page opened before it was closed.
    const campusId = locals.campusMode === 'campus' ? locals.campus?.id : await deps.getFundCampus(locals.rawDb, fundId, { openOnly: true });
    if (!campusId) return back(locale, 'fund');
    const db = locals.campusMode === 'campus' ? locals.db : scopeDatabase(locals.rawDb, campusId);
    const fund = await deps.getFund(db, locale, fundId);
    if (!fund || fund.active !== 1) return back(locale, 'fund');
    const currency = await deps.getSetting(db, 'giving.currency', CHURCH_CURRENCY);

    let personId: number | null;
    let donorName: string;
    let donorEmail: string;
    let customerId: string | null = null;
    personId = user.id;
    donorName = user.displayName;
    donorEmail = user.email;
    customerId = await deps.getStripeCustomer(db, user.id, stripeMode === 'live');

    let normalized: ReturnType<typeof normalizeGivingCheckoutInput>;
    try {
      normalized = normalizeGivingCheckoutInput({
        fundId,
        fundName: fund.name,
        amountCents,
        currency,
        frequency,
        locale,
        personId,
        donorName,
        donorEmail,
        customerId,
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'giving_name_invalid') return back(locale, 'name', fundId);
      if (error instanceof Error && error.message === 'giving_email_invalid') return back(locale, 'email', fundId);
      return back(locale, 'form', fundId);
    }
    const digest = await givingCheckoutRequestDigest(normalized);
    const requestId = verifiedProof?.kind === 'initial'
      || (verifiedProof?.kind === 'retry' && verifiedProof.digest === digest)
      ? candidateRequestId
      : newCheckoutRequestId();

    // Every signed-in checkout passes through the identity-source adapter. The
    // session epoch is read from the current person row, never from POST data.
    const epoch = await deps.getSessionEpoch(locals.db, user.id);
    if (epoch === null || !Number.isSafeInteger(epoch) || epoch < 0) return back(locale, 'form', fundId);
    // The identity record needs a campus the donor belongs to. Under All campuses a super
    // administrator may give to a campus they are no member of; only this record then stays
    // in their own campus, the gift does not.
    const identityCampusId = locals.campusMode === 'campus' ? campusId
      : await deps.getDonorCampus(locals.rawDb, user.id, campusId) ?? campusId;
    await deps.attachIdentitySource(locals.rawDb, deps.identityEnv ?? (env as unknown as IdentityBusinessContinuationEnv), {
      campusId: identityCampusId, source: 'giving', intentId: requestId, personId: user.id, sessionEpoch: epoch,
      sourceDigest: await continuationPayloadDigest(normalized), name: normalized.donorName, email: normalized.donorEmail,
    });

    try {
      if (frequency === 'once') {
        const session = await deps.createOneTimeCheckout(deps.stripeEnv, {
          amountCents: normalized.amountCents,
          currency: normalized.currency,
          fundId: normalized.fundId,
          fundName: normalized.fundName,
          locale: normalized.locale,
          personId: normalized.personId,
          donorName: normalized.donorName,
          donorEmail: normalized.donorEmail,
          customerId: normalized.customerId,
          campusId,
        }, { requestId });
        return redirect(session.url);
      }

      const session = await deps.createRecurringCheckout(deps.stripeEnv, {
        amountCents: normalized.amountCents,
        currency: normalized.currency,
        interval: frequency,
        fundId: normalized.fundId,
        fundName: normalized.fundName,
        locale: normalized.locale,
        personId: normalized.personId!,
        email: normalized.donorEmail,
        customerId: normalized.customerId,
        campusId,
      }, { requestId });
      return redirect(session.url);
    } catch (error) {
      if (!isAmbiguousStripeFailure(error)) return back(locale, 'stripe', fundId);
      const proof = await signRetryGivingCheckoutProof(deps.sessionSecret, requestId, digest);
      return backWithRequest(locale, 'stripe', requestId, proof, fundId);
    }
  };
}

export const POST: APIRoute = createGivingCheckoutHandler();

function redirect(location: string): Response {
  return new Response(null, { status: 303, headers: { location } });
}
/** `&fund=<id>` for a fund id already validated as a positive integer, so the give page keeps it chosen. */
function fundQuery(fundId?: number): string {
  return fundId !== undefined && Number.isInteger(fundId) && fundId > 0 ? `&fund=${fundId}` : '';
}
function back(locale: string, error: string, fundId?: number): Response {
  return redirect(`/${locale}/give?error=${error}${fundQuery(fundId)}`);
}
function backWithRequest(locale: string, error: string, requestId: string, proof: string, fundId?: number): Response {
  const query = new URLSearchParams({
    error,
    checkoutRequestId: parseCheckoutRequestId(requestId),
    checkoutRequestProof: proof,
  });
  return redirect(`/${locale}/give?${query.toString()}${fundQuery(fundId)}`);
}

function isAmbiguousStripeFailure(error: unknown): boolean {
  if (!(error instanceof StripeError)) return false;
  if (error.stage === 'transport' || error.code === 'stripe_response_invalid') return true;
  return error.stage === 'response'
    && error.status !== undefined
    && ([408, 409, 424, 429].includes(error.status) || error.status >= 500);
}
