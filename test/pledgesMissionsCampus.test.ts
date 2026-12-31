// Multi-campus isolation for Pledges and Missions: every read and write goes
// through the request-scoped database, so one campus never sees another's
// campaigns, pledges (personal details), or mission trips.
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { scopeDatabase } from '../src/lib/campusScope';
import {
  campaignSummary,
  createCampaign,
  createPaperPledge,
  getCampaign,
  getPublicCampaign,
  listCampaigns,
  listInstallments,
  listPledges,
  listPledgeEvents,
  pledgeFingerprint,
  recordEmailOutcome,
  setPledgeArchived,
  submitOnlinePledge,
  updateCampaign,
  updatePledge,
  type CampaignInput,
} from '../src/lib/pledgeDb';
import { sendPledgeConfirmation } from '../src/lib/pledgeNotify';
import { calculatePledgePlan } from '../src/lib/pledgePlan';
import { CampusRequiredError } from '../src/lib/staffCampus';
import upgradeGuide from '../docs/upgrade.md?raw';
import { addTripPhoto, createTrip, getTrip, listPublishedTrips, listTripPhotos, listTrips, updateTrip, type TripInput } from '../src/lib/missionDb';

const raw = env.DB;
const north = scopeDatabase(raw, 1);
const south = scopeDatabase(raw, 2);

const campaign: CampaignInput = {
  slug: 'hall', status: 'published', pledgeOpens: null, pledgeCloses: null, givingStart: '2027-01-01', givingEnd: '2029-12-31',
  maxMonths: 36, goalCents: null, householdGoal: null, giftGuide: [], text: { en: { title: 'North hall', intro: '' } },
};

beforeEach(async () => {
  await raw.batch([
    raw.prepare('DELETE FROM pledge_events'), raw.prepare('DELETE FROM pledge_installments'), raw.prepare('DELETE FROM pledges'),
    raw.prepare('DELETE FROM pledge_campaign_i18n'), raw.prepare('DELETE FROM pledge_campaigns'),
    raw.prepare('DELETE FROM mission_trip_photos'), raw.prepare('DELETE FROM mission_trip_i18n'), raw.prepare('DELETE FROM mission_trips'),
    raw.prepare(`INSERT INTO campuses (id, slug, name, active) VALUES (2, 'south', 'South', 1) ON CONFLICT(id) DO NOTHING`),
  ]);
});

describe('campus scoping', () => {
  it('keeps campaigns, pledges and their schedules inside one campus', async () => {
    const id = await createCampaign(north, campaign);
    const plan = calculatePledgePlan({ mode: 'total', amount: '1200', frequency: 'monthly', durationMonths: 12, startDate: '2027-01-01' },
      { givingStart: '2027-01-01', givingEnd: '2029-12-31', maxMonths: 36 });
    if (!plan.ok) throw new Error('plan');
    const r = await submitOnlinePledge(north, id, {
      person: { name: 'Ann', email: 'ann@example.org', phone: '', household: '', address: '' }, plan: plan.plan,
      givingMethod: 'online', givingNote: '', signerName: 'Ann', consent: true, locale: 'en',
      idempotencyKey: '00000000-0000-4000-8000-0000000000c1', fingerprint: await pledgeFingerprint({ a: 1 }), originalCode: null, dayAgoUtc: '2000-01-01 00:00:00',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const rows = await raw.prepare('SELECT DISTINCT campus_id FROM pledge_installments').all<{ campus_id: number }>();
    expect(rows.results).toEqual([{ campus_id: 1 }]);
    expect(await listInstallments(north, r.id)).toHaveLength(12);

    expect(await listCampaigns(south, 'en')).toEqual([]);
    expect(await getCampaign(south, id, 'en')).toBeNull();
    expect(await getPublicCampaign(south, 'hall', 'en')).toBeNull();
    expect(await listPledges(south, id, false)).toEqual([]);
    expect(await listInstallments(south, r.id)).toEqual([]);
    // The same slug is free in another campus.
    const southId = await createCampaign(south, { ...campaign, text: { en: { title: 'South hall', intro: '' } } });
    expect((await getPublicCampaign(south, 'hall', 'en'))?.title).toBe('South hall');
    const s = await campaignSummary(south, (await getCampaign(south, southId, 'en'))!, '2000-01-01 00:00:00');
    expect([s.pledgeCount, s.totalCents]).toEqual([0, 0]);
  });

  it('keeps mission trips inside one campus', async () => {
    await createTrip(north, {
      slug: 'trip', status: 'published', year: 2026, startDate: null, endDate: null, countryCode: 'GH', latitude: 5, longitude: -1,
      teamSize: null, videoUrl: null, text: { en: { title: 'North trip', location: '', summary: '', story_md: '', team_note: '' } },
    });
    expect((await listPublishedTrips(north, 'en')).map((t) => t.title)).toEqual(['North trip']);
    expect(await listTrips(south, 'en')).toEqual([]);
    expect(await listPublishedTrips(south, 'en')).toEqual([]);
  });

  const paper = (amount: string) => {
    const plan = calculatePledgePlan({ mode: 'total', amount, frequency: 'monthly', durationMonths: 12, startDate: '2027-01-01' },
      { givingStart: '2027-01-01', givingEnd: '2029-12-31', maxMonths: 36 });
    if (!plan.ok) throw new Error('plan');
    return {
      person: { name: 'Ben', email: null, phone: '', household: '', address: '' }, plan: plan.plan,
      givingMethod: 'check' as const, givingNote: '', signerName: 'Ben', consent: true, locale: 'en' as const,
    };
  };
  const campusesOf = async (table: string) =>
    (await raw.prepare(`SELECT DISTINCT campus_id FROM ${table}`).all<{ campus_id: number }>()).results.map((r) => r.campus_id);
  const TABLES = ['pledges', 'pledge_installments', 'pledge_events', 'pledge_campaign_i18n'];

  it('asks for a campus before a new campaign under All campuses', async () => {
    await expect(createCampaign(raw, campaign)).rejects.toBeInstanceOf(CampusRequiredError);
    expect(await campusesOf('pledge_campaigns')).toEqual([]);
  });

  it('keeps pledges in the campus of their campaign when they are changed under All campuses', async () => {
    const id = await createCampaign(south, campaign);
    const zh = { title: 'South zh', intro: '' };
    await updateCampaign(raw, id, { ...campaign, text: { ...campaign.text, zh } });
    const created = await createPaperPledge(raw, id, paper('1200'), 'staff@example.org', null);
    if (!created.ok) throw new Error('pledge');
    expect(await updatePledge(raw, created.id, paper('2400'), 'staff@example.org')).toBe('ok');
    expect(await setPledgeArchived(raw, created.id, true, 'staff@example.org')).toBe(true);
    for (const table of TABLES) expect([table, await campusesOf(table)]).toEqual([table, [2]]);
    expect((await listInstallments(south, created.id)).map((i) => i.amount_cents)).toEqual(Array(12).fill(20_000));
    expect(await listPledgeEvents(south, created.id)).toHaveLength(3);
    expect((await getCampaign(south, id, 'zh'))?.title).toBe('South zh');
  });

  it('replaces the whole plan of a pledge, also when an earlier edit stored it under another campus', async () => {
    const id = await createCampaign(south, campaign);
    const created = await createPaperPledge(south, id, paper('1200'), 'staff@example.org', null);
    if (!created.ok) throw new Error('pledge');
    await raw.prepare('UPDATE pledge_installments SET campus_id = 1').run();
    expect(await updatePledge(raw, created.id, paper('2400'), 'staff@example.org')).toBe('ok');
    expect(await campusesOf('pledge_installments')).toEqual([2]);
    expect((await listInstallments(raw, created.id)).map((i) => i.amount_cents)).toEqual(Array(12).fill(20_000));
  });

  it('brings a campaign or trip text stored under another campus back when it is saved', async () => {
    const id = await createCampaign(south, campaign);
    const tripId = await createTrip(south, trip);
    await raw.prepare('UPDATE pledge_campaign_i18n SET campus_id = 1').run();
    await raw.prepare('UPDATE mission_trip_i18n SET campus_id = 1').run();
    await updateCampaign(raw, id, campaign);
    await updateTrip(raw, tripId, trip);
    expect((await getCampaign(south, id, 'en'))?.title).toBe(campaign.text.en!.title);
    expect((await getTrip(south, tripId, 'en'))?.title).toBe('South trip');
  });

  it('keeps an online pledge and its email in the campus of the campaign under All campuses', async () => {
    await raw.prepare('DELETE FROM email_log').run();
    const id = await createCampaign(south, campaign);
    const entry = paper('1200');
    const r = await submitOnlinePledge(raw, id, {
      ...entry, person: { ...entry.person, email: 'ben@example.org' }, idempotencyKey: '00000000-0000-4000-8000-0000000000c2',
      fingerprint: 'f', originalCode: null, dayAgoUtc: '2000-01-01 00:00:00',
    });
    if (!r.ok) throw new Error('pledge');
    for (const table of TABLES) expect([table, await campusesOf(table)]).toEqual([table, [2]]);
    await sendPledgeConfirmation({} as never, raw, r.id, 'staff@example.org');
    expect(await campusesOf('email_log')).toEqual([2]);
    await recordEmailOutcome(raw, r.id, true, 'staff@example.org');
    expect(await listPledgeEvents(south, r.id)).toHaveLength(3);
  });

  it('finds an earlier pledge stored under another campus for a retry, an additional pledge and the email', async () => {
    await raw.prepare('DELETE FROM email_log').run();
    const id = await createCampaign(south, campaign);
    const entry = paper('1200');
    const online = {
      ...entry, person: { ...entry.person, email: 'ben@example.org' }, idempotencyKey: '00000000-0000-4000-8000-0000000000c3',
      fingerprint: 'f', originalCode: null, dayAgoUtc: '2000-01-01 00:00:00',
    };
    const first = await submitOnlinePledge(south, id, online);
    if (!first.ok) throw new Error('pledge');
    for (const table of TABLES) await raw.prepare(`UPDATE ${table} SET campus_id = 1`).run();

    expect(await submitOnlinePledge(raw, id, online)).toEqual({ ok: true, id: first.id, code: first.code, replay: true });
    expect(await submitOnlinePledge(raw, id, { ...online, fingerprint: 'g' })).toEqual({ ok: false, error: 'conflict' });
    expect(await sendPledgeConfirmation({} as never, raw, first.id, 'staff@example.org')).toBe('failed'); // no mail service here
    expect(await campusesOf('email_log')).toEqual([2]);
    expect((await listPledgeEvents(raw, first.id)).map((e) => e.action)).toEqual(['email_failed', 'created']);

    const added = [
      await submitOnlinePledge(raw, id, { ...online, idempotencyKey: '00000000-0000-4000-8000-0000000000c4', originalCode: first.code }),
      await createPaperPledge(raw, id, paper('600'), 'staff@example.org', first.code),
    ];
    for (const r of added) {
      if (!r.ok) throw new Error(r.error);
      const row = await raw.prepare('SELECT campus_id, parent_id, pledge_type FROM pledges WHERE id = ?1').bind(r.id).first();
      expect(row).toEqual({ campus_id: 2, parent_id: first.id, pledge_type: 'additional' });
    }
    // The code alone is not enough: the campaign and the email address must match too.
    const other = await createCampaign(south, { ...campaign, slug: 'other' });
    for (const [campaignId, email] of [[other, 'ben@example.org'], [id, 'eve@example.org']] as const) {
      expect(await submitOnlinePledge(raw, campaignId, {
        ...online, person: { ...online.person, email }, idempotencyKey: '00000000-0000-4000-8000-0000000000c5', originalCode: first.code,
      })).toEqual({ ok: false, error: 'original_not_found' });
    }
  });

  it('repairs pledges from before with the correction in the upgrade guide', async () => {
    const id = await createCampaign(south, campaign);
    const created = await createPaperPledge(south, id, paper('1200'), 'staff@example.org', null);
    if (!created.ok) throw new Error('pledge');
    for (const table of TABLES) await raw.prepare(`UPDATE ${table} SET campus_id = 1`).run();
    const find = /-- find-pledge-campus\s+([\s\S]*?);\s*```/.exec(upgradeGuide)![1];
    expect((await raw.prepare(find).all()).results).toHaveLength(1);
    const correction = /-- correct-pledge-campus\s+([\s\S]*?)```/.exec(upgradeGuide)![1];
    for (const statement of correction.split(';').map((part) => part.trim()).filter(Boolean)) await raw.prepare(statement).run();
    for (const table of TABLES) expect([table, await campusesOf(table)]).toEqual([table, [2]]);
    expect(await listPledges(south, id, false)).toHaveLength(1);
    expect((await raw.prepare(find).all()).results).toEqual([]);
    // The query also finds a pledge of which only a part is misplaced.
    for (const table of ['pledge_installments', 'pledge_events']) {
      await raw.prepare(`UPDATE ${table} SET campus_id = 1`).run();
      expect([table, (await raw.prepare(find).all()).results.length]).toEqual([table, 1]);
      await raw.prepare(`UPDATE ${table} SET campus_id = 2`).run();
    }
    // Moving a campaign that was meant for another campus takes its pledges along.
    const move = /-- move-campaign\s+([^;]+);/.exec(upgradeGuide)![1];
    const moveTo = async (campus: number) =>
      (await raw.prepare(move.replace('c.id = 0', `c.id = ${campus}`).replace('pledge_campaigns.id = 0', `pledge_campaigns.id = ${id}`)).run()).meta.changes;
    expect((await raw.prepare(move).run()).meta.changes).toBe(0);
    expect(await moveTo(999)).toBe(0); // no such campus
    expect(await campusesOf('pledge_campaigns')).toEqual([2]);
    expect(await moveTo(1)).toBe(1);
    // Run again, it keeps a fund chosen since.
    await raw.prepare('UPDATE pledge_campaigns SET fund_id = 7').run();
    expect(await moveTo(1)).toBe(0);
    expect(await raw.prepare('SELECT fund_id FROM pledge_campaigns').first('fund_id')).toBe(7);
    for (const statement of correction.split(';').map((part) => part.trim()).filter(Boolean)) await raw.prepare(statement).run();
    for (const table of ['pledge_campaigns', ...TABLES]) expect([table, await campusesOf(table)]).toEqual([table, [1]]);
  });

  const tripText = (title: string) => ({ title, location: '', summary: '', story_md: '', team_note: '' });
  const trip: TripInput = {
    slug: 'trip', status: 'published', year: 2026, startDate: null, endDate: null, countryCode: null, latitude: null, longitude: null,
    teamSize: null, videoUrl: null, text: { en: tripText('South trip') },
  };
  const TRIP_TABLES = ['mission_trips', 'mission_trip_i18n', 'mission_trip_photos'];

  it('asks for a campus before a new mission trip under All campuses, unless only one is active', async () => {
    await expect(createTrip(raw, trip)).rejects.toBeInstanceOf(CampusRequiredError);
    for (const table of TRIP_TABLES) expect([table, await campusesOf(table)]).toEqual([table, []]);
    await raw.prepare('UPDATE campuses SET active = 0 WHERE id != 2').run();
    try {
      await createTrip(raw, trip);
      expect(await campusesOf('mission_trips')).toEqual([2]);
    } finally {
      await raw.prepare('UPDATE campuses SET active = 1').run();
    }
  });

  it('keeps new texts and photos in the campus of the trip when it is changed under All campuses', async () => {
    const id = await createTrip(south, trip);
    await updateTrip(raw, id, { ...trip, text: { ...trip.text, zh: tripText('South zh') } });
    expect(await addTripPhoto(raw, id, 'a.jpg')).toBe(true);
    for (const table of TRIP_TABLES) expect([table, await campusesOf(table)]).toEqual([table, [2]]);
    expect((await getTrip(south, id, 'zh'))?.title).toBe('South zh');
    expect(await listTripPhotos(south, id)).toHaveLength(1);
  });

  it('repairs trip texts and photos from before with the correction in the upgrade guide', async () => {
    const id = await createTrip(south, trip);
    await addTripPhoto(south, id, 'a.jpg');
    for (const table of TRIP_TABLES.slice(1)) await raw.prepare(`UPDATE ${table} SET campus_id = 1`).run();
    expect((await getTrip(south, id, 'en'))?.title).toBeNull();
    const correction = /-- correct-trip-campus\s+([\s\S]*?)```/.exec(upgradeGuide)![1];
    for (const statement of correction.split(';').map((part) => part.trim()).filter(Boolean)) await raw.prepare(statement).run();
    for (const table of TRIP_TABLES) expect([table, await campusesOf(table)]).toEqual([table, [2]]);
    expect((await getTrip(south, id, 'en'))?.title).toBe('South trip');
  });
});
