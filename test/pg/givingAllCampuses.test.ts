// Giving with several campuses: nothing is written while no campus is chosen, a gift and
// its fund never have different campuses, and records from before can be found and corrected
// the way docs/upgrade.md says. Made-up data; email is mocked.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sendEmailMock = vi.fn(async (..._args: unknown[]) => true);
vi.mock('../../src/lib/email', () => ({
  sendEmail: (...args: unknown[]) => sendEmailMock(...args),
  escapeHtml: (value: string) => value,
}));

import { DATABASE_URL, hasPg, pgClient } from './helpers';
import type { AppDb } from '../../src/lib/appDb';
import { campusIdForDatabase, scopeDatabase } from '../../src/lib/campusScope';
import { listFunds, listFundsAdmin, saveFund, toggleFundActive } from '../../src/lib/fundDb';
import { getDonorCampus, getFundCampus, insertCardGift, listGiftCampusMismatches, listRecordCampusMismatches, recordManualGift, statementTotals, syncRecurringGift, upsertRecurringGift } from '../../src/lib/givingDb';
import { drainStatementOutbox, enqueueStatementBatch } from '../../src/lib/givingStatements';
import { createTrip } from '../../src/lib/missionDb';
import { setSetting } from '../../src/lib/settings';
import { createCampaign, createPaperPledge, submitOnlinePledge } from '../../src/lib/pledgeDb';
import { sendPledgeConfirmation } from '../../src/lib/pledgeNotify';
import { calculatePledgePlan } from '../../src/lib/pledgePlan';
import { pruneStripeWebhookPayloads, receiveStripeEvent } from '../../src/lib/stripeWebhookInbox';
import { processStripeWebhookEvent, replayStripeWebhookEvent } from '../../src/lib/stripeWebhookProcessor';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { CampusRequiredError, staffCampus } from '../../src/lib/staffCampus';
import { signedInIdentitySourceContext } from '../../src/lib/identityBusinessContinuation';
import { stripeEvent } from '../stripeFixtures';

const DONOR = 6;
const YEAR = 2034;

describe.skipIf(!hasPg)('Giving with several campuses (Postgres)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  let all: AppDb;
  let main: AppDb;
  let hill: AppDb;
  let mainFund: number;
  let hillFund: number;

  const fund = (number: string, over: object = {}) => ({ fund_number: number, name_en: number, name_zh: '', active: 1, sort: 1, ...over });
  const gift = (fundId: number) => ({
    personId: DONOR, fundId, amountCents: 2500, method: 'cash' as const, receivedOn: `${YEAR}-03-01`, recordedBy: 1, currency: 'usd',
  });
  const rows = (query: string) => sql.unsafe(query).then((r) => r.map((row) => ({ ...row })));
  const written = async () => ({
    gifts: await rows('SELECT * FROM gifts ORDER BY id'),
    funds: await rows('SELECT * FROM funds ORDER BY id'),
    names: await rows('SELECT * FROM fund_i18n ORDER BY fund_id, locale'),
    queue: await rows('SELECT * FROM giving_statement_outbox ORDER BY id'),
    audit: await rows('SELECT * FROM giving_audit_events ORDER BY id'),
  });
  const campuses = (table: string, where: string) =>
    rows(`SELECT r.campus_id AS record, f.campus_id AS fund FROM ${table} r JOIN funds f ON f.id = r.fund_id WHERE ${where}`);

  const HILL_ROW = "INSERT INTO campuses(id,slug,name) VALUES(2,'hill','Hill')";

  beforeAll(async () => {
    execFileSync('node', ['scripts/db/seed-supabase.mjs'], { env: { ...process.env, SUPABASE_DB_URL: DATABASE_URL } });
    await sql.unsafe(HILL_ROW);
    await sql.unsafe(`INSERT INTO campus_memberships(campus_id,person_id,role,active) VALUES(2,${DONOR},'member',1)`);
    all = new PgAdapter(sql);
    main = scopeDatabase(all, 1);
    hill = scopeDatabase(all, 2);
  });
  beforeEach(async () => {
    sendEmailMock.mockClear();
    await sql.unsafe('DELETE FROM giving_statement_outbox; DELETE FROM pledge_events; DELETE FROM pledge_installments; DELETE FROM pledges; DELETE FROM pledge_campaigns; DELETE FROM mission_trips; DELETE FROM recurring_gifts; DELETE FROM gifts; DELETE FROM funds; UPDATE campuses SET active = 1');
    mainFund = await saveFund(main, fund('M', { is_default: true }));
    hillFund = await saveFund(hill, fund('H'));
  });
  afterAll(async () => { await sql?.end(); });

  it.each<[string, () => Promise<unknown>]>([
    ['recording a gift', () => recordManualGift(all, gift(hillFund))],
    ['queueing statements', () => enqueueStatementBatch(all, YEAR, 1)],
    ['making a fund the default', () => saveFund(all, { id: hillFund, ...fund('H', { is_default: true }), actorPersonId: 1 })],
    ['adding a fund', () => saveFund(all, { ...fund('N'), actorPersonId: 1 })],
    ['switching a fund off', () => toggleFundActive(all, hillFund, 1)],
  ])('%s under All campuses is refused and writes nothing', async (_name, run) => {
    await recordManualGift(hill, gift(hillFund));
    const before = await written();
    await expect(run()).rejects.toBeInstanceOf(CampusRequiredError);
    expect(await written()).toEqual(before);
  });

  it('uses the only active campus without asking', async () => {
    expect((await staffCampus(all)).choices?.map((c) => c.slug)).toEqual(['main', 'hill']);
    await sql.unsafe('UPDATE campuses SET active = 0 WHERE id = 1');
    await recordManualGift(all, gift(hillFund));
    expect(await campuses('gifts', 'true')).toEqual([{ record: 2, fund: 2 }]);
    expect((await enqueueStatementBatch(all, YEAR, 1)).queued).toBe(1);
    expect(await rows('SELECT campus_id FROM giving_statement_outbox')).toEqual([{ campus_id: 2 }]);
  });

  it('changes the fund of a closed campus in its own campus when only one is active', async () => {
    await sql.unsafe('UPDATE campuses SET active = 0 WHERE id = 2');
    await toggleFundActive(all, hillFund, 1);
    expect(await rows('SELECT active FROM funds WHERE campus_id = 2')).toEqual([{ active: 0 }]);
    await saveFund(all, { id: hillFund, ...fund('H', { name_zh: '山', is_default: true }) });
    expect(await rows('SELECT id, campus_id, is_default FROM funds ORDER BY id')).toEqual([
      { id: mainFund, campus_id: 1, is_default: true }, { id: hillFund, campus_id: 2, is_default: true },
    ]);
    expect(await rows(`SELECT DISTINCT campus_id FROM fund_i18n WHERE fund_id = ${hillFund}`)).toEqual([{ campus_id: 2 }]);
    await expect(toggleFundActive(all, 999_999, 1)).rejects.toThrow('fund_not_found');
  });

  it('keeps the identity record of an online gift in a campus the donor belongs to', async () => {
    const env = {
      IDENTITY_VERIFICATION_SECRET: 'giving-campus-verification-secret-of-more-than-thirty-two-characters',
      IDENTITY_SOURCE_KEY_SECRET: 'giving-campus-source-key-secret-of-more-than-thirty-two-characters', IDENTITY_SOURCE_KEY_ID: 'v1',
    };
    const attach = async (campusId: number) => signedInIdentitySourceContext(all, env as never, {
      campusId, source: 'giving', intentId: crypto.randomUUID(), personId: 1, sessionEpoch: 0,
      sourceDigest: 'a'.repeat(64), name: 'Admin', email: 'admin@example.com',
    });
    // The administrator belongs to Main only; the donor of Hill to both.
    expect([await getDonorCampus(all, 1, 2), await getDonorCampus(all, DONOR, 2), await getDonorCampus(all, 999_999, 2)]).toEqual([1, 2, null]);
    await sql.unsafe("INSERT INTO campus_memberships(campus_id,person_id,role,active) VALUES(2,1,'member',0)");
    expect(await getDonorCampus(all, 1, 2)).toBe(1);
    await expect(attach(2)).rejects.toThrow('identity_source_session_invalid');
    await expect(attach((await getDonorCampus(all, 1, 2))!)).resolves.toBeTruthy();
  });

  it('refuses the fund of another campus while one campus is selected', async () => {
    const before = await written();
    await expect(recordManualGift(main, gift(hillFund))).rejects.toThrow('fund_not_found');
    await expect(saveFund(main, { id: hillFund, ...fund('X', { name_zh: '改' }), actorPersonId: 1 })).rejects.toThrow('fund_not_found');
    await expect(toggleFundActive(main, hillFund, 1)).rejects.toThrow('fund_not_found');
    expect(await written()).toEqual(before);
  });

  it('brings a fund name stored under another campus back when the fund is saved', async () => {
    await saveFund(hill, { id: hillFund, ...fund('H', { name_zh: '旧' }) });
    await sql.unsafe(`UPDATE fund_i18n SET campus_id = 1 WHERE fund_id = ${hillFund}`);
    expect((await listFundsAdmin(hill)).map((f) => f.name_en)).toEqual(['']);
    await saveFund(hill, { id: hillFund, ...fund('H', { name_zh: '山' }) });
    expect((await listFundsAdmin(hill)).map((f) => [f.name_en, f.name_zh])).toEqual([['H', '山']]);
  });

  it('repairs fund names from before with the correction in the upgrade guide, and keeps the descriptions', async () => {
    const text = { name_zh: '山', description_en: 'For Hill', description_zh: '山的说明' };
    await saveFund(hill, { id: hillFund, ...fund('H', text) });
    const whole = await saveFund(hill, fund('H2', { ...text, name_zh: '山二' }));
    await saveFund(main, { id: mainFund, ...fund('M', { name_zh: '主', description_en: 'For Main', is_default: true }) });
    const right = await written();
    // One fund has the right row in English and a wrong one in Chinese, the other two wrong rows.
    await sql.unsafe(`UPDATE fund_i18n SET campus_id = 1 WHERE fund_id = ${whole} OR (fund_id = ${hillFund} AND locale = 'zh')`);
    expect((await listFundsAdmin(hill)).map((f) => [f.name_en, f.name_zh, f.description_zh])).toEqual([['H', '', ''], ['', '', '']]);

    const correction = /-- correct-fund-names\s+([^;]+;)/.exec(readFileSync('docs/upgrade.md', 'utf8'))![1];
    expect((await sql.unsafe(correction)).count).toBe(3);
    expect(await written()).toEqual(right);
    expect((await sql.unsafe(correction)).count).toBe(0);
    expect(await written()).toEqual(right);
    // A fund has one row per language, so a right and a wrong one never stand side by side.
    await expect(sql.unsafe(`INSERT INTO fund_i18n (fund_id, locale, name, campus_id) VALUES (${hillFund}, 'zh', 'x', 1)`)).rejects.toThrow('fund_i18n_pkey');
  });

  it('offers no fund of a closed campus where people give', async () => {
    const offered = async () => (await listFunds(all, 'en', { activeOnly: true, openCampusesOnly: true })).map((f) => f.id);
    expect(await offered()).toEqual([mainFund, hillFund]);
    await sql.unsafe('UPDATE campuses SET active = 0 WHERE id = 2');
    expect(await offered()).toEqual([mainFund]);
    expect(await getFundCampus(all, hillFund, { openOnly: true })).toBeNull();
    expect(await getFundCampus(all, mainFund, { openOnly: true })).toBe(1);
    // A payment that was already under way is still recorded there.
    expect(await getFundCampus(all, hillFund)).toBe(2);
  });

  // The steps of docs/upgrade.md for online gifts that were paid but not recorded.
  describe('an online gift that an earlier version ignored because it named another campus', () => {
    const deps = {
      env: { STRIPE_MODE: 'test', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', DB_BACKEND: 'supabase' },
      openDb: () => ({ db: all, backend: 'supabase' as const, end: async () => {} }),
      fetcher: (async (url: string | URL | Request) => Response.json(String(url).includes('/subscriptions/') ? {
        id: 'sub_meta', status: 'active', metadata: { kind: 'gift', fund_id: String(hillFund), person_id: String(DONOR), campus_id: '1' },
        items: { data: [{ price: { unit_amount: 1500, currency: 'usd', recurring: { interval: 'month' } } }] },
      } : { object: 'list', data: [] })) as unknown as typeof fetch,
    };
    /** An event as the earlier version left it: ignored, with nothing recorded. */
    const receive = async (type: string, object: object, outcome = 'campus_mismatch') => {
      const event = stripeEvent(type, object, { id: `evt_all_${type}`, created: 1_700_000_000 });
      await receiveStripeEvent(all, {
        eventId: event.id, payloadJson: JSON.stringify(event), payloadSha256: 'a'.repeat(64), eventType: type, apiVersion: null, eventCreated: event.created, livemode: false,
      }, new Date(Date.now() - 1000));
      const dispatch = async () => ({ state: 'ignored' as const, outcome });
      expect(await processStripeWebhookEvent(event.id, { ...deps, dispatch })).toEqual({ state: 'ignored', outcome });
      expect(await rows('SELECT id FROM gifts')).toEqual([]);
      return event.id;
    };
    beforeEach(async () => {
      await sql.unsafe("DELETE FROM church_private.stripe_webhook_events WHERE event_id LIKE 'evt_all_%'");
    });

    it('is recorded once, on its own day, by a replay, also when it is a recurring one', async () => {
      const id = await receive('invoice.paid', { id: 'in_1', subscription: 'sub_meta', payment_intent: 'pi_1', amount_paid: 1500, currency: 'usd' });
      await sql.unsafe('DELETE FROM stripe_customers');
      const started = await receive('checkout.session.completed', { id: 'cs_sub', mode: 'subscription', subscription: 'sub_meta', customer: 'cus_all', metadata: { kind: 'gift' } });
      const refund = await receive('charge.refunded', { id: 'ch_1', payment_intent: 'pi_1', amount: 1500, amount_refunded: 500, metadata: {} }, 'not_our_charge');
      expect(await replayStripeWebhookEvent(started, 1, deps)).toEqual({ state: 'processed', outcome: 'recurring_started' });
      expect(await rows('SELECT person_id, customer_id, campus_id FROM stripe_customers')).toEqual([{ person_id: DONOR, customer_id: 'cus_all', campus_id: 2 }]);
      expect(await replayStripeWebhookEvent(id, 1, deps)).toEqual({ state: 'processed', outcome: 'gift_recorded' });
      expect((await replayStripeWebhookEvent(id, 1, deps)).state).toBe('not_claimed');
      expect(await replayStripeWebhookEvent(refund, 1, deps)).toEqual({ state: 'processed', outcome: 'partial_refund' });
      expect(await rows('SELECT campus_id, amount_cents, refunded_cents, paid_at FROM gifts')).toEqual([{ campus_id: 2, amount_cents: 1500, refunded_cents: 500, paid_at: '2023-11-14 22:13:20' }]);
    });

    it('is recorded once by a replay when it is a single gift, and emails nobody', async () => {
      const id = await receive('checkout.session.completed', {
        id: 'cs_all', mode: 'payment', payment_status: 'paid', payment_intent: 'pi_2', amount_total: 2500, currency: 'usd',
        metadata: { kind: 'gift', fund_id: String(hillFund), person_id: String(DONOR), campus_id: '1' },
      });
      expect(await replayStripeWebhookEvent(id, 1, deps)).toEqual({ state: 'processed', outcome: 'gift_recorded' });
      expect((await replayStripeWebhookEvent(id, 1, deps)).state).toBe('not_claimed');
      expect(await rows('SELECT person_id, fund_id, campus_id, amount_cents, currency, status, paid_at FROM gifts')).toEqual([
        { person_id: DONOR, fund_id: hillFund, campus_id: 2, amount_cents: 2500, currency: 'usd', status: 'succeeded', paid_at: '2023-11-14 22:13:20' },
      ]);
      expect(sendEmailMock).not.toHaveBeenCalled();
    });

    it('gets its refund and its lost dispute from replays after it, in the order they happened', async () => {
      const single = await receive('checkout.session.completed', {
        id: 'cs_back', mode: 'payment', payment_status: 'paid', payment_intent: 'pi_back', amount_total: 2500, currency: 'usd',
        metadata: { kind: 'gift', fund_id: String(hillFund), person_id: String(DONOR), campus_id: '1' },
      });
      const created = await receive('charge.dispute.created', { id: 'dp_1', charge: 'ch_back', payment_intent: 'pi_back', status: 'needs_response' }, 'not_our_charge');
      const closed = await receive('charge.dispute.closed', { id: 'dp_1', charge: 'ch_back', payment_intent: 'pi_back', status: 'lost' }, 'not_our_charge');
      // The charge of a single gift carries our metadata, so its refund waits for the gift and fails in the end.
      const refund = stripeEvent('charge.refunded', { id: 'ch_back', payment_intent: 'pi_back', amount: 2500, amount_refunded: 1000, metadata: { kind: 'gift' } }, { id: 'evt_all_refund', created: 1_700_000_000 });
      await receiveStripeEvent(all, {
        eventId: refund.id, payloadJson: JSON.stringify(refund), payloadSha256: 'a'.repeat(64), eventType: 'charge.refunded', apiVersion: null, eventCreated: refund.created, livemode: false,
      }, new Date(Date.now() - 10 * 86_400_000));
      for (let day = 9; day > 3; day -= 1) {
        await processStripeWebhookEvent(refund.id, { ...deps, now: () => new Date(Date.now() - day * 86_400_000) });
      }
      expect(await rows("SELECT status, outcome FROM church_private.stripe_webhook_events WHERE event_id = 'evt_all_refund'")).toEqual([{ status: 'failed', outcome: 'gift_not_visible' }]);

      expect((await replayStripeWebhookEvent(single, 1, deps)).state).toBe('processed');
      expect(await replayStripeWebhookEvent(refund.id, 1, deps)).toEqual({ state: 'processed', outcome: 'partial_refund' });
      expect(await rows('SELECT status, refunded_cents FROM gifts')).toEqual([{ status: 'succeeded', refunded_cents: 1000 }]);
      expect(await replayStripeWebhookEvent(created, 1, deps)).toEqual({ state: 'processed', outcome: 'disputed' });
      expect(await replayStripeWebhookEvent(closed, 1, deps)).toEqual({ state: 'processed', outcome: 'dispute_lost' });
      expect(await rows('SELECT status FROM gifts')).toEqual([{ status: 'disputed' }]);
    });

    it('can be replayed for 90 days, as the upgrade guide says, and not later', async () => {
      const id = await receive('checkout.session.completed', {
        id: 'cs_old', mode: 'payment', payment_status: 'paid', payment_intent: 'pi_old', amount_total: 2500, currency: 'usd',
        metadata: { kind: 'gift', fund_id: String(hillFund), person_id: String(DONOR), campus_id: '1' },
      });
      const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);
      await pruneStripeWebhookPayloads(all, inDays(89));
      expect(await rows(`SELECT payload_json IS NULL AS gone FROM church_private.stripe_webhook_events WHERE event_id = '${id}'`)).toEqual([{ gone: false }]);
      await pruneStripeWebhookPayloads(all, inDays(91));
      expect((await replayStripeWebhookEvent(id, 1, deps)).state).toBe('not_claimed');
    });
  });

  it('lists recurring gifts, pledges and trips under another campus, and the documented corrections repair them', async () => {
    const sub = { personId: DONOR, amountCents: 900, currency: 'usd', interval: 'month' as const, subscriptionId: 'sub_old', status: 'active' };
    await upsertRecurringGift(all, { ...sub, fundId: hillFund });
    const campaign = await createCampaign(hill, {
      slug: 'hall', status: 'published', pledgeOpens: null, pledgeCloses: null, givingStart: '2034-01-01', givingEnd: '2034-12-31',
      maxMonths: 12, goalCents: null, householdGoal: null, giftGuide: [], fundId: hillFund, text: { en: { title: 'Hall', intro: '' } },
    });
    const plan = calculatePledgePlan({ mode: 'total', amount: '120', frequency: 'monthly', durationMonths: 12, startDate: '2034-01-01' },
      { givingStart: '2034-01-01', givingEnd: '2034-12-31', maxMonths: 12 });
    if (!plan.ok) throw new Error('plan');
    const pledge = await createPaperPledge(hill, campaign, {
      person: { name: 'Ben', email: null, phone: '', household: '', address: '' }, plan: plan.plan,
      givingMethod: 'check', givingNote: '', signerName: 'Ben', consent: true, locale: 'en',
    }, 'staff@example.org', null);
    if (!pledge.ok) throw new Error('pledge');
    const trip = (slug: string, fundId: number | null) => ({
      slug, status: 'draft' as const, year: 2034, startDate: null, endDate: null, countryCode: null, latitude: null, longitude: null, teamSize: null,
      videoUrl: null, fundId, text: { en: { title: slug, location: '', summary: '', story_md: '', team_note: '' } },
    });
    await createTrip(hill, trip('trip-text', null));
    const list = async (campusId: number | null) => (await listRecordCampusMismatches(all, campusId)).map((r) => [r.kind, r.reference, r.stored_campus, r.right_campus]);
    expect(await list(null)).toEqual([]);

    const [{ code }] = await rows('SELECT code FROM pledges') as unknown as { code: string }[];
    const mainName = (await rows('SELECT name FROM campuses WHERE id = 1') as unknown as { name: string }[])[0].name;
    const expected = [['campaign', 'hall'], ['pledge', code], ['recurring', 'sub_old'], ['trip', 'trip-text']].map((r) => [...r, mainName, 'Hill']);
    // One row per record, also when several of its parts are affected; each part alone is found.
    const parts = {
      campaign: ['pledge_campaign_i18n'], pledge: ['pledges', 'pledge_installments', 'pledge_events'],
      recurring: ['recurring_gifts'], trip: ['mission_trip_i18n'],
    };
    for (const [kind, tables] of Object.entries(parts)) for (const table of tables) {
      await sql.unsafe(`UPDATE ${table} SET campus_id = 1`);
      expect([table, await list(null)]).toEqual([table, expected.filter((r) => r[0] === kind)]);
      await sql.unsafe(`UPDATE ${table} SET campus_id = 2`);
    }
    for (const table of Object.values(parts).flat()) await sql.unsafe(`UPDATE ${table} SET campus_id = 1`);
    expect(await list(null)).toEqual(expected);
    // Such a pledge is found before the correction too, and its email names the campaign's campus.
    await sql.unsafe("UPDATE pledges SET email = 'ben@example.org', idempotency_key = 'retry-key', fingerprint = 'f'");
    expect(await sendPledgeConfirmation({} as never, all, pledge.id, 'staff@example.org')).toBe('sent');
    expect(campusIdForDatabase(sendEmailMock.mock.calls[0][1] as AppDb)).toBe(2);
    const online = {
      person: { name: 'Ben', email: 'ben@example.org', phone: '', household: '', address: '' }, plan: plan.plan, givingMethod: 'check' as const, givingNote: '',
      signerName: 'Ben', consent: true, locale: 'en' as const, idempotencyKey: 'retry-key', fingerprint: 'f', originalCode: null, dayAgoUtc: '2000-01-01 00:00:00',
    };
    expect(await submitOnlinePledge(all, campaign, online)).toEqual({ ok: true, id: pledge.id, code, replay: true });
    const added = [
      await submitOnlinePledge(all, campaign, { ...online, idempotencyKey: 'other-key', originalCode: code }),
      await createPaperPledge(all, campaign, online, 'staff@example.org', code),
    ];
    expect(added.map((r) => r.ok)).toEqual([true, true]);
    expect(await rows('SELECT campus_id, parent_id FROM pledges WHERE parent_id IS NOT NULL')).toEqual(Array(2).fill({ campus_id: 2, parent_id: pledge.id }));
    await sql.unsafe('DELETE FROM pledges WHERE parent_id IS NOT NULL');
    expect(await list(2)).toEqual(expected);
    expect(await list(1)).toEqual([]);

    const guide = readFileSync('docs/upgrade.md', 'utf8');
    const find = /-- find-pledge-campus\s+([\s\S]*?);\s*```/.exec(guide)![1];
    expect((await rows(find) as unknown as { code: string }[]).map((r) => r.code)).toEqual([code]);
    for (const name of ['recurring', 'pledge', 'trip']) await sql.unsafe(new RegExp(`-- correct-${name}-campus\\s+([\\s\\S]*?)\`\`\``).exec(guide)![1]);
    expect(await list(null)).toEqual([]);
    expect(await rows(find)).toEqual([]);
    const move = /-- move-campaign\s+([^;]+);/.exec(guide)![1];
    const before = await rows('SELECT * FROM pledge_campaigns');
    await sql.unsafe(move);
    expect(await rows('SELECT * FROM pledge_campaigns')).toEqual(before);
    const moveTo = (campus: number) =>
      sql.unsafe(move.replace('c.id = 0', `c.id = ${campus}`).replace('pledge_campaigns.id = 0', `pledge_campaigns.id = ${campaign}`));
    await moveTo(999); // no such campus
    expect(await rows('SELECT * FROM pledge_campaigns')).toEqual(before);
    await moveTo(1);
    expect(await rows('SELECT campus_id, fund_id FROM pledge_campaigns')).toEqual([{ campus_id: 1, fund_id: null }]);
    // Run again, it keeps a fund chosen since.
    await sql.unsafe(`UPDATE pledge_campaigns SET fund_id = ${mainFund}`);
    await moveTo(1);
    expect(await rows('SELECT campus_id, fund_id FROM pledge_campaigns')).toEqual([{ campus_id: 1, fund_id: mainFund }]);
    await sql.unsafe(`UPDATE pledge_campaigns SET fund_id = ${hillFund}`);

    // A trip or campaign linked to another campus's fund shows where it may belong.
    await createTrip(main, trip('trip-fund', hillFund));
    await sql.unsafe('UPDATE pledge_campaigns SET campus_id = 1; UPDATE pledge_campaign_i18n SET campus_id = 1; UPDATE pledges SET campus_id = 1; UPDATE pledge_installments SET campus_id = 1; UPDATE pledge_events SET campus_id = 1');
    expect((await list(2)).map((r) => r.slice(0, 2))).toEqual([['campaign', 'hall'], ['trip', 'trip-fund']]);
  });

  it('gives online and recurring gifts the campus of their fund, also when the fund changes', async () => {
    const card = { personId: DONOR, donorName: null, donorEmail: null, amountCents: 900, currency: 'usd', sessionId: null };
    await insertCardGift(all, { ...card, fundId: hillFund, paymentIntentId: 'pi_hill' });
    expect(await campuses('gifts', "r.stripe_payment_intent_id = 'pi_hill'")).toEqual([{ record: 2, fund: 2 }]);
    // An unknown fund fails loudly; paid money is never dropped without a trace.
    await expect(insertCardGift(all, { ...card, fundId: 999_999, paymentIntentId: 'pi_none' })).rejects.toThrow();

    const sub = { personId: DONOR, amountCents: 900, currency: 'usd', interval: 'month' as const, subscriptionId: 'sub_move', status: 'active' };
    await upsertRecurringGift(all, { ...sub, fundId: mainFund });
    await syncRecurringGift(all, 'sub_move', { ...sub, fundId: hillFund, status: null });
    expect(await campuses('recurring_gifts', 'true')).toEqual([{ record: 2, fund: 2 }]);
    await upsertRecurringGift(all, { ...sub, fundId: mainFund });
    expect(await campuses('recurring_gifts', 'true')).toEqual([{ record: 1, fund: 1 }]);
  });

  it('sends each campus its own statement, with a link that opens that campus', async () => {
    await recordManualGift(main, gift(mainFund));
    await recordManualGift(hill, { ...gift(hillFund), amountCents: 7000 });
    await enqueueStatementBatch(main, YEAR, 1);
    await enqueueStatementBatch(hill, YEAR, 1);
    expect(await drainStatementOutbox({ APP_ORIGIN: 'https://church.example' }, all)).toMatchObject({ sent: 2, failed: 0 });
    const links = sendEmailMock.mock.calls.map((call) => /https:\S+\/statement\/[^\s"<)]*/.exec((call[2] as { text: string }).text)?.[0]);
    expect(links.map((l) => l?.split('/').at(-1))).toEqual([`${YEAR}?campus=main`, `${YEAR}?campus=hill`]);
  });

  it('sends each statement with the name, the gifts and the email log of its own campus', async () => {
    const names = [[1, 'Main Church'], [2, 'Hill Church']] as const;
    for (const [campus, name] of names) for (const lang of ['en', 'zh']) await setSetting(scopeDatabase(all, campus), `site.name.${lang}`, name);
    await recordManualGift(main, gift(mainFund));
    await recordManualGift(hill, gift(hillFund));
    await enqueueStatementBatch(main, YEAR, 1);
    await enqueueStatementBatch(hill, YEAR, 1);
    expect(await drainStatementOutbox({ APP_ORIGIN: 'https://church.example' }, all)).toMatchObject({ sent: 2, failed: 0 });
    expect(sendEmailMock.mock.calls.map((call) => {
      const { subject } = call[2] as { subject: string };
      return [campusIdForDatabase(call[1] as AppDb), names.filter(([, name]) => subject.includes(name)).map(([campus]) => campus)];
    })).toEqual([[1, [1]], [2, [2]]]);
    // The donor's gifts to Main are no reason to send a statement for Hill.
    await enqueueStatementBatch(hill, YEAR, 1);
    await sql.unsafe('DELETE FROM gifts WHERE campus_id = 2');
    expect(await drainStatementOutbox({ APP_ORIGIN: 'https://church.example' }, all)).toMatchObject({ sent: 0, failed: 1 });
  });

  it('names the campus in the statement link while another campus exists, also a closed one', async () => {
    const link = async () => {
      sendEmailMock.mockClear();
      await sql.unsafe('DELETE FROM giving_statement_outbox');
      await enqueueStatementBatch(main, YEAR, 1);
      expect(await drainStatementOutbox({ APP_ORIGIN: 'https://church.example' }, all)).toMatchObject({ sent: 1, failed: 0 });
      return (sendEmailMock.mock.calls[0][2] as { text: string }).text;
    };
    await recordManualGift(main, gift(mainFund));
    await sql.unsafe('UPDATE campuses SET active = 0 WHERE id = 2');
    expect(await link()).toContain(`/${YEAR}?campus=main`);
    // A church with one campus keeps the plain link.
    await sql.unsafe('SET session_replication_role = replica; DELETE FROM campuses WHERE id = 2; SET session_replication_role = DEFAULT');
    try {
      const text = await link();
      expect(text).toContain(`/statement/${YEAR}`);
      expect(text).not.toContain('campus=');
    } finally {
      await sql.unsafe(HILL_ROW);
    }
  });

  it('lists gifts from before under the wrong campus, and the documented correction repairs them', async () => {
    const good = await recordManualGift(hill, gift(hillFund));
    const bad = await recordManualGift(hill, { ...gift(hillFund), amountCents: 7000 });
    await sql.unsafe(`UPDATE gifts SET campus_id = 1 WHERE id = ${bad}`);
    const hillTotal = async () => (await statementTotals(hill, 'en', { personId: DONOR, household: false }, YEAR)).map((l) => l.total_cents);
    expect(await hillTotal()).toEqual([2500]);
    expect(await statementTotals(main, 'en', { personId: DONOR, household: false }, YEAR)).toEqual([]);

    for (const campus of [null, 2]) {
      expect(await listGiftCampusMismatches(all, campus)).toMatchObject([
        { id: bad, amount_cents: 7000, gift_date: `${YEAR}-03-01`, fund_number: 'H', fund_campus: 'Hill' },
      ]);
    }
    // The gift was meant for a fund of Hill, so it is listed there.
    expect(await listGiftCampusMismatches(all, 1)).toEqual([]);

    const guide = readFileSync('docs/upgrade.md', 'utf8');
    const correction = /-- correct-gift-campus\s+([^;]+;)/.exec(guide)![1];
    expect(correction).toContain('IN (0)');
    await sql.unsafe(correction.replace('IN (0)', `IN (${bad})`));
    expect(await listGiftCampusMismatches(all, null)).toEqual([]);
    expect(await hillTotal()).toEqual([9500]);
    expect(await rows('SELECT id, campus_id FROM gifts ORDER BY id')).toEqual([{ id: good, campus_id: 2 }, { id: bad, campus_id: 2 }]);
  });
});
