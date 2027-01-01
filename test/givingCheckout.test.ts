// Pure checkout-form parsing (workers project — no Astro, no DB). parseAmountToCents
// turns a dollars string into integer cents and enforces the $1.00–$99,999.99
// band; parseFrequency whitelists the three cadences. These are the bits of the
// checkout endpoint that are worth unit-testing away from the request lifecycle.
import { campusIdForDatabase } from '../src/lib/campusScope';
import { describe, expect, it, vi } from 'vitest';
import giveFormSource from '../src/pages/[locale]/give.astro?raw';
import {
  parseAmountToCents,
  parseFrequency,
  signInitialGivingCheckoutProof,
  verifyGivingCheckoutProof,
} from '../src/lib/givingCheckout';
import * as givingCheckout from '../src/lib/givingCheckout';
import { createGivingCheckoutHandler } from '../src/pages/api/giving/checkout';
import { checkoutRequestIdForRender } from '../src/lib/stripeCheckoutRequests';
import { StripeError } from '../src/lib/stripe';

const REQUEST_ID = '00000000-0000-4000-8000-000000000902';
const SESSION_SECRET = 'test-session-secret-at-least-32-characters';

describe('signed giving Checkout browser proof', () => {
  it('signs initial UUID provenance and input-bound retry digests without embedding PII', async () => {
    const api = givingCheckout as unknown as {
      normalizeGivingCheckoutInput?: (input: Record<string, unknown>) => Record<string, unknown>;
      givingCheckoutRequestDigest?: (input: Record<string, unknown>) => Promise<string>;
      signInitialGivingCheckoutProof?: (secret: string, requestId: string) => Promise<string>;
      signRetryGivingCheckoutProof?: (secret: string, requestId: string, digest: string) => Promise<string>;
      verifyGivingCheckoutProof?: (
        secret: string,
        requestId: string,
        proof: string,
      ) => Promise<{ kind: 'initial' } | { kind: 'retry'; digest: string } | null>;
      selectGivingCheckoutIdentityForRender?: (
        secret: string,
        requestId: unknown,
        proof: unknown,
      ) => Promise<{ requestId: string; proof: string; reused: boolean }>;
    };
    expect(api.normalizeGivingCheckoutInput).toBeTypeOf('function');
    expect(api.givingCheckoutRequestDigest).toBeTypeOf('function');
    expect(api.signInitialGivingCheckoutProof).toBeTypeOf('function');
    expect(api.signRetryGivingCheckoutProof).toBeTypeOf('function');
    expect(api.verifyGivingCheckoutProof).toBeTypeOf('function');
    expect(api.selectGivingCheckoutIdentityForRender).toBeTypeOf('function');
    if (!api.normalizeGivingCheckoutInput || !api.givingCheckoutRequestDigest || !api.signInitialGivingCheckoutProof
      || !api.signRetryGivingCheckoutProof || !api.verifyGivingCheckoutProof
      || !api.selectGivingCheckoutIdentityForRender) return;

    const normalized = api.normalizeGivingCheckoutInput({
      fundId: 7,
      fundName: 'General',
      amountCents: 2500,
      currency: 'USD',
      frequency: 'once',
      locale: 'en',
      personId: null,
      donorName: ' Ada Lovelace ',
      donorEmail: 'ADA@example.com',
      customerId: null,
    });
    expect(normalized).toMatchObject({
      fundName: 'General', currency: 'usd', donorName: 'Ada Lovelace', donorEmail: 'ada@example.com',
    });
    const digest = await api.givingCheckoutRequestDigest(normalized);
    const initial = await api.signInitialGivingCheckoutProof(SESSION_SECRET, REQUEST_ID);
    const retry = await api.signRetryGivingCheckoutProof(SESSION_SECRET, REQUEST_ID, digest);
    expect(await api.verifyGivingCheckoutProof(SESSION_SECRET, REQUEST_ID, initial)).toEqual({ kind: 'initial' });
    expect(await api.verifyGivingCheckoutProof(SESSION_SECRET, REQUEST_ID, retry)).toEqual({ kind: 'retry', digest });
    expect(await api.verifyGivingCheckoutProof(SESSION_SECRET, REQUEST_ID, `${retry}x`)).toBeNull();
    expect(`${digest}.${initial}.${retry}`).not.toContain('Ada');
    expect(`${digest}.${initial}.${retry}`).not.toContain('example.com');

    expect(await api.selectGivingCheckoutIdentityForRender(SESSION_SECRET, REQUEST_ID, retry)).toEqual({
      requestId: REQUEST_ID,
      proof: retry,
      reused: true,
    });
    for (const [requestId, proof] of [
      [REQUEST_ID, initial],
      [REQUEST_ID, 'attacker-proof'],
      [REQUEST_ID, null],
      ['not-a-uuid', retry],
    ]) {
      const selected = await api.selectGivingCheckoutIdentityForRender(SESSION_SECRET, requestId, proof);
      expect(selected.requestId).not.toBe(REQUEST_ID);
      expect(selected.reused).toBe(false);
      expect(await api.verifyGivingCheckoutProof(SESSION_SECRET, selected.requestId, selected.proof)).toEqual({ kind: 'initial' });
    }
  });
});

describe('parseAmountToCents', () => {
  const ok: [string, number][] = [
    ['50', 5000],
    ['50.00', 5000],
    ['1', 100], // exactly the floor
    ['1.00', 100],
    ['0.99', -1], // below floor → rejected (sentinel replaced below)
    ['99999.99', 9_999_999], // exactly the ceiling
    ['  25  ', 2500], // trimmed
    ['12.5', 1250],
    ['12.34', 1234],
  ];
  for (const [input, expected] of ok) {
    if (expected < 0) continue;
    it(`"${input}" → ${expected}`, () => {
      expect(parseAmountToCents(input)).toBe(expected);
    });
  }

  const rejected = ['', '0', '0.99', '0.50', 'abc', '-5', '5.005', '1e3', '100000', '1000000', '.5', '50.', '  '];
  for (const input of rejected) {
    it(`rejects "${input}"`, () => {
      expect(parseAmountToCents(input)).toBeNull();
    });
  }
});

describe('parseFrequency', () => {
  it('accepts the four cadences', () => {
    expect(parseFrequency('once')).toBe('once');
    expect(parseFrequency('week')).toBe('week');
    expect(parseFrequency('month')).toBe('month');
    expect(parseFrequency('year')).toBe('year');
  });
  it('rejects anything else (defaults handled by caller)', () => {
    expect(parseFrequency('daily')).toBeNull();
    expect(parseFrequency('')).toBeNull();
    expect(parseFrequency(null)).toBeNull();
    expect(parseFrequency('ONCE')).toBeNull();
  });
});

describe('stable giving Checkout browser identity', () => {
  const form = (requestId = REQUEST_ID, proof = '') => {
    const data = new FormData();
    for (const [key, value] of Object.entries({
      locale: 'en', fund_id: '7', amount: '25.00', frequency: 'once',
      name: 'Ada Lovelace', email: 'ada@example.com', checkoutRequestId: requestId,
      checkoutRequestProof: proof,
    })) data.set(key, value);
    return data;
  };
  const signedForm = async (requestId = REQUEST_ID) => form(
    requestId,
    await signInitialGivingCheckoutProof(SESSION_SECRET, requestId),
  );
  const context = (data: FormData, user: null | { id: number; displayName: string; email: string } = {
    id: 9,
    displayName: String(data.get('name') ?? 'Ada Lovelace'),
    email: String(data.get('email') ?? 'ada@example.com'),
  }) => ({
    request: new Request('https://church.example/api/giving/checkout', { method: 'POST', body: data }),
    locals: { modules: new Set(['giving']), locale: 'en', locales: { enabled: ['en', 'zh'], default: 'en' }, user, rawDb: {}, campusMode: 'single', db: {} },
  } as never);
  const deps = (overrides: Record<string, unknown> = {}) => ({
    sessionSecret: SESSION_SECRET,
    stripeEnv: { STRIPE_MODE: 'test', STRIPE_SECRET_KEY: 'sk_test_route', STRIPE_WEBHOOK_SECRET: 'whsec_route', APP_ORIGIN: 'https://church.example' },
    getFund: vi.fn(async () => ({ id: 7, name: 'General', active: 1 })),
    getFundCampus: vi.fn(async () => 1),
    getSetting: vi.fn(async () => 'usd'),
    getStripeCustomer: vi.fn(async () => null),
    createOneTimeCheckout: vi.fn(async () => ({ id: 'cs_test_give', url: 'https://checkout.stripe.com/c/pay/cs_test_give' })),
    createRecurringCheckout: vi.fn(async () => ({ id: 'cs_test_give', url: 'https://checkout.stripe.com/c/pay/cs_test_give' })),
    attachIdentitySource: vi.fn(async () => ({})),
    getSessionEpoch: vi.fn(async () => 0),
    getDonorCampus: vi.fn(async (_db: unknown, _person: number, fundCampus: number) => fundCampus),
    ...overrides,
  });

  it('sends the donor back with a clear error when Stripe is not configured for the mode, before any Stripe work', async () => {
    const dependencies = deps({ stripeEnv: { STRIPE_MODE: 'live', STRIPE_SECRET_KEY: 'sk_live_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', APP_ORIGIN: 'https://church.example' } });
    const response = await createGivingCheckoutHandler(dependencies as never)(context(await signedForm()));
    expect(response.headers.get('location')).toBe('/en/give?error=unavailable'); // live without STRIPE_LIVE_CONFIRMED
    expect(dependencies.getFund).not.toHaveBeenCalled();
    expect(dependencies.createOneTimeCheckout).not.toHaveBeenCalled();
  });

  it('looks up the Stripe customer for the configured mode and passes the campus and yearly cadence', async () => {
    const dependencies = deps({
      stripeEnv: { STRIPE_MODE: 'live', STRIPE_SECRET_KEY: 'sk_live_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', STRIPE_LIVE_CONFIRMED: '1', APP_ORIGIN: 'https://church.example' },
    });
    const data = await signedForm();
    data.set('frequency', 'year');
    await createGivingCheckoutHandler(dependencies as never)(context(data));
    expect(dependencies.getStripeCustomer).toHaveBeenCalledWith(expect.anything(), 9, true);
    const call = dependencies.createRecurringCheckout.mock.calls[0] as unknown as unknown[];
    expect(call[1]).toMatchObject({ interval: 'year', campusId: 1 });
  });

  it('under All campuses gives to the campus of the chosen fund, never to a fixed one', async () => {
    const dependencies = deps({ getFundCampus: vi.fn(async () => 2) });
    const ctx = context(await signedForm()) as unknown as { locals: Record<string, unknown> };
    ctx.locals.campusMode = 'all';
    await createGivingCheckoutHandler(dependencies as never)(ctx as never);
    const call = dependencies.createOneTimeCheckout.mock.calls[0] as unknown as unknown[];
    expect(call[1]).toMatchObject({ fundId: 7, campusId: 2 });
    expect((dependencies.attachIdentitySource.mock.calls[0] as unknown as unknown[])[2]).toMatchObject({ campusId: 2 });
    // The fund and the currency are read in that campus.
    expect(campusIdForDatabase((dependencies.getFund.mock.calls[0] as unknown as [never])[0])).toBe(2);
    expect(campusIdForDatabase((dependencies.getSetting.mock.calls[0] as unknown as [never])[0])).toBe(2);
  });

  it('under All campuses takes no gift for a fund of a closed campus', async () => {
    const dependencies = deps({ getFundCampus: vi.fn(async (_db: unknown, _fund: number, opts?: { openOnly?: boolean }) => (opts?.openOnly ? null : 2)) });
    const ctx = context(await signedForm()) as unknown as { locals: Record<string, unknown> };
    ctx.locals.campusMode = 'all';
    const response = await createGivingCheckoutHandler(dependencies as never)(ctx as never);
    expect(response.headers.get('location')).toBe('/en/give?error=fund');
    expect(dependencies.createOneTimeCheckout).not.toHaveBeenCalled();
  });

  it('keeps the identity record in the donor\'s own campus when they give to another one under All campuses', async () => {
    const dependencies = deps({ getFundCampus: vi.fn(async () => 2), getDonorCampus: vi.fn(async () => 1) });
    const ctx = context(await signedForm()) as unknown as { locals: Record<string, unknown> };
    ctx.locals.campusMode = 'all';
    await createGivingCheckoutHandler(dependencies as never)(ctx as never);
    expect((dependencies.attachIdentitySource.mock.calls[0] as unknown as unknown[])[2]).toMatchObject({ campusId: 1 });
    expect((dependencies.createOneTimeCheckout.mock.calls[0] as unknown as unknown[])[1]).toMatchObject({ fundId: 7, campusId: 2 });
  });

  it('keeps the chosen fund when it sends a signed-in donor back to fix the form', async () => {
    const dependencies = deps();
    const data = await signedForm();
    data.set('amount', 'abc');
    const response = await createGivingCheckoutHandler(dependencies as never)(context(data));
    expect(response.headers.get('location')).toBe('/en/give?error=amount&fund=7');
    const badFund = await signedForm();
    badFund.set('fund_id', 'x');
    const r2 = await createGivingCheckoutHandler(deps() as never)(context(badFund));
    expect(r2.headers.get('location')).toBe('/en/give?error=fund');
  });

  it('rejects an anonymous direct POST before any business or Stripe work', async () => {
    const dependencies = deps();
    const response = await createGivingCheckoutHandler(dependencies as never)(context(await signedForm(), null));
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/en/signin?next=%2Fen%2Fgive');
    expect(dependencies.getFund).not.toHaveBeenCalled();
    expect(dependencies.getSetting).not.toHaveBeenCalled();
    expect(dependencies.createOneTimeCheckout).not.toHaveBeenCalled();
    expect(dependencies.createRecurringCheckout).not.toHaveBeenCalled();
  });

  it.each(['once', 'month'] as const)('always attaches signed-in %s giving even when the client marker is missing or forged', async (frequency) => {
    const dependencies = deps();
    const data = await signedForm();
    data.set('frequency', frequency);
    data.set('identitySource', '0');
    await createGivingCheckoutHandler(dependencies as never)(context(data));
    expect(dependencies.attachIdentitySource).toHaveBeenCalledOnce();
    expect(dependencies.attachIdentitySource.mock.invocationCallOrder[0]).toBeLessThan(
      (frequency === 'once' ? dependencies.createOneTimeCheckout : dependencies.createRecurringCheckout).mock.invocationCallOrder[0],
    );
  });

  it('renders a server-signed checkout identity and accepts query values only after verification', () => {
    expect(giveFormSource).toContain('selectGivingCheckoutIdentityForRender');
    expect(giveFormSource).toContain("errParam === 'stripe' ? Astro.url.searchParams.get('checkoutRequestProof') : null");
    expect(giveFormSource).toMatch(/name="checkoutRequestId"\s+value=\{checkoutIdentity\.requestId\}/);
    expect(giveFormSource).toMatch(/name="checkoutRequestProof"\s+value=\{checkoutIdentity\.proof\}/);
  });

  it.each(['', 'not-a-uuid', '00000000-0000-1000-8000-000000000902']) (
    'rejects malformed request id %j before fund or Stripe work',
    async (requestId) => {
      const dependencies = deps();
      const response = await createGivingCheckoutHandler(dependencies as never)(context(form(requestId)));
      expect(response.headers.get('location')).toBe('/en/give?error=form');
      expect(dependencies.getFund).not.toHaveBeenCalled();
      expect(dependencies.createOneTimeCheckout).not.toHaveBeenCalled();
    },
  );

  it('passes the same giving request id on repeated browser submissions', async () => {
    const dependencies = deps();
    const handler = createGivingCheckoutHandler(dependencies as never);
    await handler(context(await signedForm()));
    await handler(context(await signedForm()));
    expect(dependencies.createOneTimeCheckout).toHaveBeenCalledTimes(2);
    for (const call of dependencies.createOneTimeCheckout.mock.calls as unknown as unknown[][]) {
      expect(call[2]).toMatchObject({ requestId: REQUEST_ID });
    }
  });

  it('returns a signed, input-bound retry identity only after an ambiguous Stripe failure', async () => {
    const dependencies = deps({
      createOneTimeCheckout: vi.fn(async () => {
        throw new StripeError('sk_test_secret https://checkout.stripe.com/sensitive', { stage: 'transport' });
      }),
    });
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await createGivingCheckoutHandler(dependencies as never)(context(await signedForm()));
    const location = response.headers.get('location')!;
    const query = new URL(location, 'https://church.example').searchParams;
    const queryId = query.get('checkoutRequestId');
    const queryProof = query.get('checkoutRequestProof')!;
    expect(query.get('error')).toBe('stripe');
    expect(checkoutRequestIdForRender(queryId)).toBe(REQUEST_ID);
    expect(await verifyGivingCheckoutProof(SESSION_SECRET, REQUEST_ID, queryProof)).toMatchObject({ kind: 'retry' });
    expect(location).not.toContain('Ada');
    expect(location).not.toContain('example.com');
    expect(logger).not.toHaveBeenCalled();
    logger.mockRestore();
  });

  it('reuses an ambiguous retry identity only when the normalized Checkout input is unchanged', async () => {
    const ambiguous = deps({
      createOneTimeCheckout: vi.fn(async () => {
        throw new StripeError('timeout', { stage: 'transport' });
      }),
    });
    const firstData = await signedForm();
    firstData.set('name', ' Ame\u0301lie ');
    firstData.set('email', ' ADA@Example.COM ');
    const first = await createGivingCheckoutHandler(ambiguous as never)(context(firstData));
    const query = new URL(first.headers.get('location')!, 'https://church.example').searchParams;
    const retryProof = query.get('checkoutRequestProof')!;

    const equivalentData = form(REQUEST_ID, retryProof);
    equivalentData.set('name', 'Amélie');
    equivalentData.set('email', 'ada@example.com');
    const same = deps();
    await createGivingCheckoutHandler(same as never)(context(equivalentData));
    expect(same.createOneTimeCheckout).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { requestId: REQUEST_ID },
    );
    const firstCalls = ambiguous.createOneTimeCheckout.mock.calls as unknown as unknown[][];
    const sameCalls = same.createOneTimeCheckout.mock.calls as unknown as unknown[][];
    expect(firstCalls[0][1]).toEqual(sameCalls[0][1]);
    expect(firstCalls[0][1]).toMatchObject({
      fundName: 'General', currency: 'usd', donorName: 'Amélie', donorEmail: 'ada@example.com',
    });

    const changedData = form(REQUEST_ID, retryProof);
    changedData.set('amount', '30.00');
    const changed = deps();
    await createGivingCheckoutHandler(changed as never)(context(changedData));
    const changedCalls = changed.createOneTimeCheckout.mock.calls as unknown as unknown[][];
    expect((changedCalls[0][2] as { requestId: string }).requestId).not.toBe(REQUEST_ID);
  });

  it('uses one canonical payload for signed-in recurring ambiguous retries', async () => {
    const firstUser = { id: 9, displayName: ' Me\u0301i ', email: ' MEI@Example.COM ' };
    const initialData = await signedForm();
    initialData.set('frequency', 'month');
    const ambiguous = deps({
      getFund: vi.fn(async () => ({ id: 7, name: ' Missions\u0301 ', active: 1 })),
      getSetting: vi.fn(async () => ' USD '),
      getStripeCustomer: vi.fn(async () => ' cus_9 '),
      createRecurringCheckout: vi.fn(async () => {
        throw new StripeError('timeout', { stage: 'transport' });
      }),
    });
    const first = await createGivingCheckoutHandler(ambiguous as never)(context(initialData, firstUser));
    const query = new URL(first.headers.get('location')!, 'https://church.example').searchParams;
    const retryProof = query.get('checkoutRequestProof')!;

    const retryData = form(REQUEST_ID, retryProof);
    retryData.set('frequency', 'month');
    const same = deps({
      getFund: vi.fn(async () => ({ id: 7, name: 'Missionś', active: 1 })),
      getStripeCustomer: vi.fn(async () => 'cus_9'),
    });
    await createGivingCheckoutHandler(same as never)(context(
      retryData,
      { id: 9, displayName: 'Méi', email: 'mei@example.com' },
    ));

    const firstCalls = ambiguous.createRecurringCheckout.mock.calls as unknown as unknown[][];
    const sameCalls = same.createRecurringCheckout.mock.calls as unknown as unknown[][];
    expect(firstCalls[0][1]).toEqual(sameCalls[0][1]);
    expect(firstCalls[0][1]).toMatchObject({
      fundName: 'Missionś', currency: 'usd', email: 'mei@example.com', customerId: 'cus_9',
    });
    expect(firstCalls[0][2]).toEqual({ requestId: REQUEST_ID });
    expect(sameCalls[0][2]).toEqual({ requestId: REQUEST_ID });
  });

  it('rotates an attacker-provided UUID when its browser proof is invalid', async () => {
    const dependencies = deps();
    await createGivingCheckoutHandler(dependencies as never)(context(form(REQUEST_ID, 'attacker-proof')));
    const calls = dependencies.createOneTimeCheckout.mock.calls as unknown as unknown[][];
    expect((calls[0][2] as { requestId: string }).requestId).not.toBe(REQUEST_ID);
  });

  it.each([
    new StripeError('configuration', { stage: 'configuration' }),
    new StripeError('card declined', { stage: 'response', status: 400, code: 'card_declined' }),
    new Error('unexpected implementation failure'),
  ])('does not expose a reusable identity after a definitive failure', async (failure) => {
    const dependencies = deps({
      createOneTimeCheckout: vi.fn(async () => { throw failure; }),
    });
    const response = await createGivingCheckoutHandler(dependencies as never)(context(await signedForm()));
    expect(response.headers.get('location')).toBe('/en/give?error=stripe&fund=7');
  });

  it('never reflects an invalid query ID into the next rendered form identity', () => {
    const selected = checkoutRequestIdForRender('not-a-uuid<script>');
    expect(selected).not.toBe('not-a-uuid<script>');
    expect(selected).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
