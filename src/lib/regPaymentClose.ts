// Closing the Stripe payment page of a registration that staff want to cancel while somebody may still be paying. The
// page is closed FIRST and the registration is cancelled afterwards, so that nobody can pay for a place that is gone. When
// Stripe says that the payment was made already, the registration is not cancelled: it is about to be confirmed, and
// staff can then cancel it and refund the payment. A payment that arrives all the same is handled by regLatePayment.ts.
import type { AppDb } from './appDb';
import { canTakePayments } from './backendCapabilities';
import { getBackend, type DbEnv } from './dbProvider';
import { classifyRegistrationCheckoutFailure } from './registrationCheckoutFailure';
import {
  createRegistrationCheckoutFromParams, expireCheckoutSession, retrieveCheckoutSession, retrievePaymentIntent, stripeConfiguredMode, StripeError,
  type StripeCheckoutSession, type StripeEnv,
} from './stripe';
import { loadOpenCheckout } from './stripeCheckoutRequests';

/** `closed`: nobody can pay any more. `payment_made`: paid, or a bank payment is on its way. `payment_unreachable`: not known. */
export type PaymentClose = 'closed' | 'payment_made' | 'payment_unreachable';

export interface PaymentCloseDeps {
  fetcher?: typeof fetch;
  createCheckout?: typeof createRegistrationCheckoutFromParams;
  retrieveCheckout?: typeof retrieveCheckoutSession;
  expireCheckout?: typeof expireCheckoutSession;
  now?: () => Date;
}

/** Stripe keeps a request id, and a payment page stays open, for a day. */
const DAY_MS = 24 * 60 * 60_000;
/** After this, staff can cancel also when Stripe does not answer: the page has long expired. */
const GIVE_UP_MS = 2 * DAY_MS;

async function stateOf(env: StripeEnv, session: StripeCheckoutSession, fetcher?: typeof fetch): Promise<PaymentClose> {
  if (session.status === 'expired') return 'closed';
  if (session.payment_status === 'paid') return 'payment_made';
  if (session.status !== 'complete') return 'payment_unreachable';
  if (session.payment_intent === null) return 'payment_made';
  // Sent, but not paid: a bank payment that is on its way, or one that failed. Only the payment itself says which.
  // Without that answer it may be on its way, however old it is.
  let payment: Awaited<ReturnType<typeof retrievePaymentIntent>>;
  try { payment = await retrievePaymentIntent(env, session.payment_intent, { fetcher }); } catch { return 'payment_unreachable'; }
  return payment.status === 'requires_payment_method' || payment.status === 'canceled' ? 'closed' : 'payment_made';
}

/** Stripe answered and does not know the page: there is nothing to pay. */
const unknownToStripe = (error: unknown): boolean => error instanceof StripeError && error.stage === 'response' && error.status === 404;

/** Close the payment page of a pending registration. Anything that is not waiting for Stripe answers `closed`. Never throws for Stripe. */
export async function closeRegistrationPayment(env: StripeEnv & DbEnv, db: AppDb, registrationId: number, deps: PaymentCloseDeps = {}): Promise<PaymentClose> {
  // Without Stripe nothing can be asked; staff must still be able to tidy up.
  const mode = stripeConfiguredMode(env);
  if (!canTakePayments(getBackend(env)) || mode === null) return 'closed';
  const open = await loadOpenCheckout(db, registrationId);
  if (!open) return 'closed';
  let sessionId = open.sessionId;
  const { fetcher } = deps;
  const age = (deps.now ?? (() => new Date()))().getTime() - open.createdAt.getTime();
  if (sessionId === null) {
    // No page is known. A request whose reply was lost can have made one: the same request gives its id again.
    if (open.requestId === null || open.params === null || age >= DAY_MS) return 'closed';
    try {
      sessionId = (await (deps.createCheckout ?? createRegistrationCheckoutFromParams)(env, open.params, { fetcher, requestId: open.requestId })).id;
    } catch (error) {
      // Refused for good: no page exists. Without an answer there can be one.
      return classifyRegistrationCheckoutFailure(error) === 'cancel' ? 'closed' : 'payment_unreachable';
    }
  }
  // A page of the other mode (test or live) cannot be asked about.
  if (!sessionId.startsWith(`cs_${mode}_`)) return 'closed';
  try {
    return await stateOf(env, await (deps.expireCheckout ?? expireCheckoutSession)(env, sessionId, { fetcher }), fetcher);
  } catch (error) {
    if (unknownToStripe(error)) return 'closed';
    // Stripe refuses to close a page that is closed or paid already, so ask what it is.
    try {
      return await stateOf(env, await (deps.retrieveCheckout ?? retrieveCheckoutSession)(env, sessionId, { fetcher }), fetcher);
    } catch (second) {
      return unknownToStripe(second) || age >= GIVE_UP_MS ? 'closed' : 'payment_unreachable';
    }
  }
}
