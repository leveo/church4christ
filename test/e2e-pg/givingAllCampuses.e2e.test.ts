// The Giving pages of the built worker under All campuses: reading works, every change asks
// for one campus first and is refused by the server whatever the page showed.
import { env } from 'cloudflare:test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { saveFund } from '../../src/lib/fundDb';
import { insertCardGift } from '../../src/lib/givingDb';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from '../e2e/helpers';

const HILL = 93;
let mainFund = 0;
let hillFund = 0;

async function withDb<T>(run: (db: AppDb) => Promise<T>): Promise<T> {
  const opened = openDb(env as unknown as DbEnv);
  try { return await run(opened.db); } finally { await opened.end(); }
}
const as = async (campus: string) => ({
  cookie: `${SESSION_COOKIE}=${await mintSession((env as unknown as { SESSION_SECRET: string }).SESSION_SECRET, { id: 1, email: 'admin@example.com', sessionEpoch: 0 })}; c4c_campus=${campus}`,
});
const fund = (number: string) => ({ fund_number: number, name_en: `Fund ${number}`, name_zh: '', active: 1, sort: 1, is_default: true });
const gift = (fundId: number) => `action=record&donor_name=Test+Giver&fund_id=${fundId}&amount=25&method=cash&received_on=2026-03-01`;
const state = () => withDb(async (db) => JSON.stringify([
  (await db.prepare('SELECT * FROM gifts ORDER BY id').all()).results,
  (await db.prepare('SELECT * FROM funds ORDER BY id').all()).results,
  (await db.prepare('SELECT * FROM fund_i18n ORDER BY fund_id, locale').all()).results,
  (await db.prepare('SELECT * FROM giving_statement_outbox ORDER BY id').all()).results,
  (await db.prepare("SELECT * FROM settings WHERE key LIKE 'giving.%' ORDER BY key").all()).results,
  (await db.prepare('SELECT id FROM pledge_campaigns ORDER BY id').all()).results,
  (await db.prepare('SELECT * FROM mission_trips ORDER BY id').all()).results,
]));

describe('Giving pages with several campuses', () => {
  beforeAll(() => withDb(async (db) => {
    await db.prepare(`INSERT INTO campuses (id, slug, name) VALUES (${HILL}, 'hill', 'Hill')`).run();
    mainFund = await saveFund(scopeDatabase(db, 1), fund('E-MAIN'));
    hillFund = await saveFund(scopeDatabase(db, HILL), fund('E-HILL'));
  }));
  // campuses is not reset between files.
  afterAll(() => withDb(async (db) => {
    await db.prepare('DELETE FROM gifts').run();
    await db.prepare(`DELETE FROM mission_trips WHERE campus_id = ${HILL}`).run();
    await db.prepare(`DELETE FROM funds WHERE campus_id = ${HILL}`).run();
    await db.prepare(`DELETE FROM campuses WHERE id = ${HILL}`).run();
  }));

  it('shows the records and asks for a campus instead of the forms', async () => {
    const headers = await as('all');
    for (const [path, form] of [
      ['/admin/giving', 'value="record"'], ['/admin/giving/funds', 'value="save"'],
      ['/admin/giving/statements', 'value="queue"'], ['/admin/pledges/new/edit', 'name="giving_start"'],
      ['/admin/missions/new', 'name="year"'],
    ]) {
      const page = await get(path, headers);
      const html = await page.text();
      expect([path, page.status, html.includes('data-choose-campus'), html.includes(form)]).toEqual([path, 200, true, false]);
      const one = await (await get(path, await as('hill'))).text();
      expect([path, one.includes('data-choose-campus'), one.includes(form)]).toEqual([path, false, true]);
    }
    expect(await (await get('/admin/giving/funds', headers)).text()).toContain('Fund E-HILL');
  });

  it('refuses every change under All campuses and writes nothing', async () => {
    const headers = await as('all');
    const before = await state();
    for (const [path, body] of [
      ['/admin/giving', gift(hillFund)],
      ['/admin/giving/statements', 'action=queue&year=2026'],
      ['/admin/giving/statements', 'action=settings&giving.legal_name=Hill+Church'],
      ['/admin/giving/funds', `action=save&id=${hillFund}&fund_number=E-HILL&name_en=Changed&sort=1&active=on&is_default=on`],
      ['/admin/giving/funds', `action=toggle&id=${hillFund}`],
      ['/admin/pledges/new/edit', 'title_en=New&slug=new-all&status=draft&giving_start=2027-01-01&giving_end=2027-12-31&max_months=12'],
      ['/admin/missions/new', 'title_en=New&slug=new-all&status=draft&year=2026'],
    ]) {
      const refused = await post(path, body, headers);
      expect([path, body.slice(0, 15), refused.status]).toEqual([path, body.slice(0, 15), 409]);
      expect(await refused.text()).toContain('Nothing was saved. Choose one campus first.');
    }
    expect(await state()).toBe(before);
  });

  it('records a gift in the selected campus and refuses the fund of another', async () => {
    const headers = await as('hill');
    const saved = await post('/admin/giving', gift(hillFund), headers);
    expect(saved.headers.get('location')).toBe('/admin/giving?recorded=1');
    const before = await state();
    for (const [path, body] of [
      ['/admin/giving', gift(mainFund)],
      ['/admin/giving/funds', `action=save&id=${mainFund}&fund_number=E-MAIN&name_en=Changed&sort=1`],
      ['/admin/giving/funds', `action=toggle&id=${mainFund}`],
    ]) expect(await (await post(path, body, headers)).text()).toContain('The selected campus does not have this fund.');
    expect(await state()).toBe(before);
    expect(await withDb((db) => db.prepare('SELECT campus_id FROM gifts WHERE fund_id = ?1').bind(hillFund).first('campus_id'))).toBe(HILL);
  });

  it('edits a mission trip under All campuses with the funds of its own campus only', async () => {
    const trip = (fundId: number) => `title_en=Hill+trip&slug=hill-trip&status=draft&year=2026&fund_id=${fundId}`;
    const made = await post('/admin/missions/new', trip(hillFund), await as('hill'));
    const path = /^\/admin\/missions\/\d+/.exec(made.headers.get('location') ?? '')![0];
    const html = await (await get(path, await as('all'))).text();
    expect([html.includes('Fund E-HILL'), html.includes('Fund E-MAIN')]).toEqual([true, false]);
    const before = await state();
    expect(await (await post(path, trip(mainFund), await as('all'))).text()).toContain('Please fix the errors below.');
    expect(await state()).toBe(before);
    expect((await post(path, trip(hillFund), await as('all'))).headers.get('location')).toBe(`${path}?saved=1`);
  });

  it('edits a pledge campaign under All campuses with the funds of its own campus only', async () => {
    const campaign = (fundId: number) => `title_en=Hill+hall&slug=hill-hall&status=draft&giving_start=2027-01-01&giving_end=2027-12-31&max_months=12&fund_id=${fundId}`;
    const made = await post('/admin/pledges/new/edit', campaign(hillFund), await as('hill'));
    const path = `${/^\/admin\/pledges\/\d+/.exec(made.headers.get('location') ?? '')![0]}/edit`;
    const html = await (await get(path, await as('all'))).text();
    expect([html.includes('Fund E-HILL'), html.includes('Fund E-MAIN')]).toEqual([true, false]);
    expect(await (await post(path, campaign(mainFund), await as('all'))).text()).toContain('Please fix the errors below.');
    expect(await withDb((db) => db.prepare("SELECT fund_id FROM pledge_campaigns WHERE slug = 'hill-hall'").first('fund_id'))).toBe(hillFund);
    await withDb((db) => db.prepare("DELETE FROM pledge_campaigns WHERE slug = 'hill-hall'").run());
  });

  it('the give pages preselect one default fund and leave out a closed campus', async () => {
    const chosen = (html: string) => [...html.matchAll(/<option value="(\d+)"[^>]*\sselected/g)].map((m) => Number(m[1]));
    const give = async () => (await get('/en/give', await as('all'))).text();
    const open = await give();
    expect([open.includes('Fund E-MAIN'), open.includes('Fund E-HILL'), chosen(open)]).toEqual([true, true, [mainFund]]);
    expect(chosen(await (await get(`/en/give?fund=${hillFund}`, await as('all'))).text())).toEqual([hillFund]);
    await withDb((db) => db.prepare(`UPDATE campuses SET active = 0 WHERE id = ${HILL}`).run());
    try {
      for (const html of [await give(), await (await get('/en/app/give', await as('all'))).text()]) {
        expect([html.includes('Fund E-MAIN'), html.includes('Fund E-HILL')]).toEqual([true, false]);
      }
    } finally {
      await withDb((db) => db.prepare(`UPDATE campuses SET active = 1 WHERE id = ${HILL}`).run());
    }
  });

  it('saves the statement details for the only active campus', async () => {
    await withDb((db) => db.prepare('UPDATE campuses SET active = 0 WHERE id = 1').run());
    try {
      expect((await post('/admin/giving/statements', 'action=settings&giving.legal_name=Hill+Legal', await as('all'))).status).toBe(303);
      expect(await withDb((db) => db.prepare("SELECT campus_id FROM campus_settings WHERE key = 'giving.legal_name' AND value = 'Hill Legal'").first('campus_id'))).toBe(HILL);
    } finally {
      await withDb((db) => db.prepare('UPDATE campuses SET active = 1 WHERE id = 1').run());
      await withDb((db) => db.prepare(`DELETE FROM campus_settings WHERE campus_id = ${HILL}`).run());
    }
  });

  it('refuses the visitor form for a fund of another campus under All campuses, before any payment', async () => {
    const intents = () => withDb(async (db) => (await db.prepare('SELECT intent_id FROM identity_business_intents').all()).results.length);
    const before = await intents();
    const body = `flow=giving&locale=en&frequency=once&fund_id=${hillFund}&amount=25&name=Test+Giver&email=giver%40example.com`;
    expect((await post('/api/identity/continuation/start', body, await as('all'))).status).toBe(303);
    expect(await intents()).toBe(before);
  });

  it('points out gifts stored under another campus than their fund', async () => {
    const path = '/admin/giving/reconcile';
    expect(await (await get(path, await as('all'))).text()).toContain('id="gift-campus"');
    await withDb((db) => db.prepare('UPDATE gifts SET campus_id = 1 WHERE fund_id = ?1').bind(hillFund).run());
    await withDb((db) => db.prepare(`UPDATE mission_trip_i18n SET campus_id = 1 WHERE campus_id = ${HILL}`).run());
    for (const [campus, rows] of [['all', 1], ['hill', 1], ['main', 0]] as const) {
      expect((await (await get('/admin/giving', await as(campus))).text()).includes('data-gift-campus-notice')).toBe(rows > 0);
      const html = await (await get(path, await as(campus))).text();
      expect([campus, html.split('data-gift-campus-row').length - 1, html.split('data-record-campus-row="trip"').length - 1]).toEqual([campus, rows, rows]);
    }
  });

  it('the Stripe comparison follows the selected campus', async () => {
    const run = (statement: string) => withDb((db) => db.prepare(statement).run());
    await run('CREATE SCHEMA stripe');
    try {
      await run('CREATE TABLE stripe.checkout_sessions (id text, attrs jsonb)');
      await run('CREATE TABLE stripe.charges (payment_intent text, created timestamp, attrs jsonb)');
      for (const [name, fundId] of [['main', mainFund], ['hill', hillFund]]) {
        await run(`INSERT INTO stripe.checkout_sessions VALUES ('cs_${name}', jsonb_build_object('payment_status','paid','mode','payment','amount_total',700,
          'created',extract(epoch from now())::bigint,'customer_email','${name}-donor@example.com','metadata',jsonb_build_object('kind','gift','fund_id','${fundId}')))`);
      }
      for (const [campus, seen] of [['all', [true, true]], ['main', [true, false]], ['hill', [false, true]]] as const) {
        const html = await (await get('/admin/giving/reconcile', await as(campus))).text();
        expect([campus, html.includes('main-donor@example.com'), html.includes('hill-donor@example.com')]).toEqual([campus, ...seen]);
      }
      // A payment whose gift is stored under another campus is recorded, not missing.
      await withDb((db) => insertCardGift(db, { personId: null, donorName: 'Test Giver', donorEmail: null, fundId: hillFund, amountCents: 700, currency: 'usd', sessionId: 'cs_hill', paymentIntentId: 'pi_hill' }));
      await run("UPDATE gifts SET campus_id = 1 WHERE stripe_checkout_session_id = 'cs_hill'");
      expect(await (await get('/admin/giving/reconcile', await as('hill'))).text()).not.toContain('hill-donor@example.com');
    } finally {
      await run('DROP SCHEMA stripe CASCADE');
    }
  });

  it('names the donor of every gift of the campus, and nothing else of a profile that is not there', async () => {
    const names = ['Switched Off', 'Removed Donor', 'Ended Member', 'Main Donor', 'Foreign Donor'];
    const mail = (name: string) => `${name.toLowerCase().replace(' ', '.')}@donor.example.com`;
    await withDb(async (db) => {
      for (const name of names) {
        const id = await db.prepare('INSERT INTO people (display_name, email) VALUES (?1, ?2) RETURNING id').bind(name, mail(name)).first<number>('id');
        const campus = name === 'Main Donor' || name === 'Foreign Donor' ? 1 : HILL;
        await db.prepare(`INSERT INTO campus_memberships (campus_id, person_id) VALUES (?1, ?2) ON CONFLICT DO NOTHING`).bind(campus, id).run();
        if (campus === HILL) await db.prepare('DELETE FROM campus_memberships WHERE campus_id = 1 AND person_id = ?1').bind(id).run();
        await insertCardGift(db, { personId: id, donorName: null, donorEmail: null, fundId: name === 'Foreign Donor' ? mainFund : hillFund, amountCents: 900, currency: 'usd', sessionId: null, paymentIntentId: `pi_names_${id}` });
        await db.prepare("INSERT INTO giving_statement_outbox (campus_id, person_id, year, batch_id, status) VALUES (?1, ?2, 2020, 'names', 'failed')").bind(name === 'Foreign Donor' ? 1 : HILL, id).run();
      }
      await db.prepare(`UPDATE people SET active = 0 WHERE display_name = 'Switched Off'`).run();
      await db.prepare(`UPDATE people SET deleted_at = datetime('now') WHERE display_name = 'Removed Donor'`).run();
      await db.prepare(`UPDATE campus_memberships SET active = 0 WHERE person_id = (SELECT id FROM people WHERE display_name = 'Ended Member')`).run();
    });
    try {
      for (const [campus, seen] of [['hill', names.slice(0, 4)], ['all', names], ['main', ['Foreign Donor']]] as const) {
        const headers = await as(campus);
        const html = await (await get('/admin/giving', headers)).text();
        const ledger = html.slice(html.indexOf('<tbody'), html.indexOf('</tbody>'));
        expect([campus, names.filter((name) => ledger.includes(name))]).toEqual([campus, seen]);
        expect(ledger).not.toMatch(/@donor\.example\.com|\/admin\/people/);
        const csv = await (await get('/admin/giving/export.csv', headers)).text();
        expect([campus, names.filter((name) => csv.includes(name))]).toEqual([campus, seen]);
        const failures = await (await get('/admin/giving/statements', headers)).text();
        expect([campus, names.filter((name) => failures.includes(`>${name}<`))]).toEqual([campus, seen]);
        // The file also has the address, as before only of people of the campus.
        expect([campus, csv.includes(mail('Main Donor')), csv.includes(mail('Ended Member'))]).toEqual([campus, campus === 'all', campus === 'all']);
      }
    } finally {
      await withDb(async (db) => {
        await db.prepare(`DELETE FROM giving_statement_outbox WHERE batch_id = 'names'`).run();
        await db.prepare(`DELETE FROM gifts WHERE person_id IN (SELECT id FROM people WHERE email LIKE '%@donor.example.com')`).run();
        await db.prepare(`DELETE FROM campus_memberships WHERE person_id IN (SELECT id FROM people WHERE email LIKE '%@donor.example.com')`).run();
        await db.prepare(`DELETE FROM people WHERE email LIKE '%@donor.example.com'`).run();
      });
    }
  });

  it('a church with one campus sees no question, no extra section, and records as before', async () => {
    await withDb(async (db) => {
      await db.prepare('DELETE FROM gifts').run();
      await db.prepare(`DELETE FROM mission_trips WHERE campus_id = ${HILL}`).run();
      await db.prepare(`DELETE FROM funds WHERE campus_id = ${HILL}`).run();
      await db.prepare(`DELETE FROM campuses WHERE id = ${HILL}`).run();
    });
    const headers = await as('all');
    for (const path of ['/admin/giving', '/admin/giving/funds', '/admin/giving/statements', '/admin/pledges/new/edit', '/admin/missions/new']) {
      expect(await (await get(path, headers)).text()).not.toContain('data-choose-campus');
    }
    expect(await (await get('/admin/giving/reconcile', headers)).text()).not.toContain('id="gift-campus"');
    expect((await post('/admin/giving', gift(mainFund), headers)).headers.get('location')).toBe('/admin/giving?recorded=1');
    expect((await post('/admin/giving/statements', 'action=settings&giving.legal_name=One+Church', headers)).status).toBe(303);
  });
});
