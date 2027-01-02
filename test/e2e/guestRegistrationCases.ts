// A guest registers for a free event with an address that the church already has: the registration is stored without
// a person, nobody is signed in, and staff see that it may be somebody they know. Through the pages of the built
// site, on D1 (test/e2e) and PostgreSQL (test/e2e-pg). Made-up data.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { CAMPUS_COOKIE } from '../../src/lib/campusDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { saveLocaleSettings } from '../../src/lib/localeSettings';
import { completeVerifiedSignup } from '../../src/lib/identityAccount';
import { MODULE_KEYS } from '../../src/lib/modules';
import { PEOPLE_IMPORT_HEADERS } from '../../src/lib/peopleImport';
import { eventOverview } from '../../src/lib/regAdmin';
import { demandOf, shortfall } from '../../src/lib/regAdminCore';
import { createRegistration, hashManageToken, promoteWaitlist, registrationInsertStatements } from '../../src/lib/regDb';
import { t } from '../../src/lib/i18n';
import { completeGivingContinuation, completeRegistrationContinuation } from '../../src/lib/identityBusinessContinuation';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { resolveRegistrationCheckoutRequest } from '../../src/lib/stripeCheckoutRequests';
import upgradeGuide from '../../docs/upgrade.md?raw';
import { ownAddress } from '../support/addressOwner';
import { get, ORIGIN, post, send } from './helpers';

const vars = env as unknown as Record<string, string>;
const INVALID = 'That code is invalid or expired';
const OFFICE = 'Your code was right, but this can’t be finished online. Please contact the church office before you try again.';
const HINT = 'May be somebody you know';
const MANAGE = /^\/en\/register\/manage\?new=1&campus=[a-z0-9-]+#t=[A-Za-z0-9_-]{43}$/;
const tokenOf = (location: string) => location.split('#t=')[1];

async function withDb<T>(use: (db: AppDb) => Promise<T>): Promise<T> {
  const opened = openDb(env as unknown as DbEnv);
  try { return await use(opened.db); } finally { await opened.end(); }
}
const all = <T>(sql: string, ...values: unknown[]) => withDb(async (db) => (await db.prepare(sql).bind(...values).all<T>()).results);
const run = (sql: string, ...values: unknown[]) => withDb((db) => db.prepare(sql).bind(...values).run());
const count = async (sql: string, ...values: unknown[]) => Number((await all<{ n: number }>(sql, ...values))[0].n);

async function session(id: number, email: string): Promise<{ cookie: string }> {
  const jwt = await mintSession(vars.SESSION_SECRET, { id, email, sessionEpoch: 0 }, { authMethod: 'email_otp', authTime: Math.floor(Date.now() / 1000) });
  return { cookie: `${SESSION_COOKIE}=${jwt}` };
}
const superAdmin = () => session(1, 'admin@example.com');
const groupLeader = () => session(8, 'ben.wu@example.com');

let serial = 0;
const address = (name: string) => `${name}.${++serial}.${crypto.randomUUID().slice(0, 8)}@example.test`;
const visitorIp = () => `198.51.100.${1 + (++serial % 250)}`;
const form = (entries: Array<[string, string]>) => new URLSearchParams(entries).toString();

/** The hidden fields of one form on a page, as a browser would send them. */
function hidden(html: string, action: string): Array<[string, string]> {
  const start = html.indexOf(`action="${action}"`);
  if (start < 0) throw new Error(`no form for ${action}`);
  const plain = (text: string) => text.replaceAll('&quot;', '"').replaceAll('&#34;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&');
  return [...html.slice(start, html.indexOf('</form>', start)).matchAll(/<input[^>]*type="hidden"[^>]*>/g)].flatMap(([tag]) => {
    const name = /name="([^"]*)"/.exec(tag)?.[1];
    return name ? [[name, plain(/value="([^"]*)"/.exec(tag)?.[1] ?? '')] as [string, string]] : [];
  });
}

/** One visitor's browser: it keeps its cookies. */
class Visitor {
  private cookies = new Map<string, string>();
  private ip = visitorIp();
  constructor(other?: Visitor) { if (other) { this.cookies = new Map(other.cookies); this.ip = other.ip; } }
  select(campus: string) { this.cookies.set(CAMPUS_COOKIE, campus); }
  has(name: string) { return this.cookies.has(name); }
  private async request(path: string, body?: string) {
    const headers = { cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '), 'cf-connecting-ip': this.ip };
    const response = body === undefined ? await get(path, headers) : await post(path, body, headers);
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';'); const at = pair.indexOf('=');
      if (/max-age=0/i.test(line)) this.cookies.delete(pair.slice(0, at)); else this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return response;
  }
  async page(path: string) { return (await this.request(path)).text(); }
  async submit(path: string, body: string) { return this.request(path, body); }

  /** The form, the review page and the page that asks for the code. Returns the internal number of this try. */
  async begin(eventId: number, guest: { name?: string; email: string; family?: string[]; ticket?: number; campus?: string; fields?: Array<[string, string]>; locale?: string }): Promise<string> {
    await run('DELETE FROM identity_rate_limits'); // as if the last request for a code was a while ago
    const path = `/en/register/${eventId}`;
    if (guest.campus) this.select(guest.campus);
    const review = await (await this.submit(path, form([
      ...hidden(await this.page(path), path).filter(([name]) => name !== 'step' && !name.startsWith('person_id_')),
      ['step', 'review'], ['name', guest.name ?? 'Typed Name'], ['email', guest.email],
      ...(guest.ticket ? [['ticket_0', String(guest.ticket)] as [string, string]] : []),
      ...(guest.fields ?? []),
      ...(guest.family ?? []).map((name, index) => [`person_name_${index + 1}`, name] as [string, string]),
    ]))).text();
    const fields = hidden(review, '/api/identity/continuation/start').filter(([name]) => name !== 'step')
      .map(([name, value]): [string, string] => [name, name === 'locale' && guest.locale ? guest.locale : value]);
    const started = await this.submit('/api/identity/continuation/start', form([...fields, ['step', 'confirm']]));
    expect(started.headers.get('location')).toBe(`/${guest.locale ?? 'en'}/identity/continue`);
    expect(await this.page('/en/identity/continue')).toContain('We sent a one-time code to your email.');
    return fields.find(([name]) => name === 'identityIntentId')![1].toLowerCase();
  }
  async enter(code: string) {
    return (await this.submit('/api/identity/continuation/complete', form([['locale', 'en'], ['code', code]]))).headers.get('location') ?? '';
  }
}

/** The code from the email. The test mail service keeps no text, so this opens the encrypted copy kept for a second delivery. */
async function codeOf(intentId: string): Promise<string> {
  const [row] = await all<{ campus_id: number; operation: string; sealed: string }>(
    'SELECT campus_id, signup_operation_id AS operation, signup_delivery_ciphertext AS sealed FROM identity_business_intents WHERE intent_id = ?1', intentId);
  const bytes = (text: string) => new TextEncoder().encode(text);
  const packed = Uint8Array.from(atob(row.sealed.slice(3).replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', bytes(`identity-business-delivery:v1\0${vars.IDENTITY_VERIFICATION_SECRET}`)), 'AES-GCM', false, ['decrypt']);
  const text = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: packed.slice(0, 12),
    additionalData: bytes(`identity-business-delivery:v2\0${row.campus_id}\0${intentId}\0${row.operation}`) }, key, packed.slice(12));
  return (JSON.parse(new TextDecoder().decode(text)) as { code: string }).code;
}

let nextEvent = 7000;
async function newEvent(options: { capacity?: number; approval?: boolean; waitlist?: boolean; price?: number; campus?: number } = {}): Promise<number> {
  const id = ++nextEvent;
  const day = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
  await run('DELETE FROM reg_event_i18n WHERE event_id = ?1', id);
  await run('DELETE FROM reg_events WHERE id = ?1', id);
  await run(`INSERT INTO reg_events (id, starts_at, capacity, price_cents, currency, closes_at, active, waitlist_enabled, max_party_size, requires_approval, campus_id)
    VALUES (?1, ?2, ?3, ?4, 'usd', ?5, 1, ?6, 4, ?7, ?8)`, id, day(20), options.capacity ?? null, options.price ?? null, day(15), options.waitlist ? 1 : 0, options.approval ? 1 : 0, options.campus ?? 1);
  await run("INSERT INTO reg_event_i18n (event_id, locale, title, campus_id) VALUES (?1, 'en', 'Test Evening', ?2)", id, options.campus ?? 1);
  return id;
}

interface Stored { id: number; person_id: number | null; name: string; email: string; status: string; party_size: number }
const registrations = (eventId: number) => all<Stored>('SELECT id, person_id, name, email, status, party_size FROM registrations WHERE event_id = ?1 ORDER BY created_at, id', eventId);
/** Everything that would show an account, a link or a change in a profile. */
const identities = () => all<Record<string, unknown>>(`SELECT
  (SELECT count(*) FROM people) AS people, (SELECT count(*) FROM verified_contact_owners) AS owners,
  (SELECT count(*) FROM person_contact_links) AS links, (SELECT max(updated_at) FROM people) AS changed,
  (SELECT count(*) FROM campus_memberships) AS memberships`);
const mails = async (email: string) => (await all<{ kind: string }>('SELECT kind FROM email_log WHERE lower(to_email) = ?1 ORDER BY id', email)).map((row) => row.kind);
const sessionOf = (visitor: Visitor) => visitor.has(SESSION_COOKIE);

// How the church came to know an address: each through the page that staff or a visitor uses.
const person = async (email: string) => Number((await all<{ id: number }>('SELECT id FROM people WHERE email = ?1', email))[0]?.id);
async function staffAdds(email: string, first = 'Stan') {
  const saved = await post('/admin/people/new', form([['action', 'save'], ['display_name', `${first} Known`], ['first_name', first], ['last_name', 'Known'],
    ['email', email], ['role', 'member'], ['active', 'on'], ['lang', 'en']]), await superAdmin());
  expect(saved.status).toBe(303);
  return person(email);
}
async function imports(email: string, household: string) {
  const rows = [{ record_type: 'person', display_name: 'Ivy Import', email, ...(household ? { household_key: household, household_name: 'Import Family', household_role: 'adult', household_primary: 'true' } : {}) }];
  const csv = [PEOPLE_IMPORT_HEADERS.join(','), ...rows.map((row) => PEOPLE_IMPORT_HEADERS.map((header) => (row as Record<string, string>)[header] ?? '').join(','))].join('\n');
  const body = new FormData(); body.set('csv', new File([`${csv}\n`], 'people.csv', { type: 'text/csv' })); body.set('acknowledge_warnings', 'true');
  const response = await send(`${ORIGIN}/admin/people/import/commit`, { method: 'POST', headers: { ...(await superAdmin()), origin: ORIGIN }, body, redirect: 'manual' });
  expect(response.status).toBe(201);
}
async function visitorCard(email: string) {
  const headers = { 'cf-connecting-ip': visitorIp() };
  const page = await (await get('/en/new-here', headers)).text();
  const card = /name="card" value="([^"]+)"/.exec(page)![1];
  await post('/en/new-here', form([['card', card], ['website', ''], ['name', 'Vera Visitor'], ['email', email], ['phone', ''],
    ['visit_date', '2026-01-04'], ['service_type_id', ''], ['contact_consent', 'true']]), headers);
  expect(await count('SELECT count(*) AS n FROM newcomer_submissions WHERE email = ?1', email)).toBe(1);
}
async function leaderAdds(email: string) {
  const added = await post('/en/groups/1/manage', form([['action', 'add-inline'], ['first_name', 'Gina'], ['last_name', 'Group'], ['email', email], ['phone', '']]), await groupLeader());
  expect(added.status).toBe(303);
}
async function makesAccount(email: string, name = 'Abe Account') {
  const visitor = new Visitor();
  expect(await visitor.enter(await codeOf(await visitor.begin(await newEvent(), { email, name })))).toMatch(MANAGE);
  expect(sessionOf(visitor)).toBe(true);
  return person(email);
}
async function deactivate(id: number) {
  expect((await post(`/admin/people/${id}`, form([['action', 'flags'], ['role', 'member']]), await superAdmin())).status).toBe(303);
}
async function householdAddress(email: string, name = 'Shared Home', campus = 1) {
  const id = 880_000 + ++serial;
  await run('INSERT INTO households (id, name, campus_id) VALUES (?1, ?2, ?3)', id, name, campus);
  await run("INSERT INTO contact_points (kind, normalized_value, display_value) VALUES ('email', ?1, ?1) ON CONFLICT DO NOTHING", email);
  await run("INSERT INTO household_contact_links (household_id, contact_point_id, source, campus_id) SELECT ?1, id, 'staff', CAST(?3 AS INTEGER) FROM contact_points WHERE normalized_value = ?2", id, email, campus);
}

const northCampus = () => run("INSERT INTO campuses (id, slug, name, active) SELECT 7, 'north', 'North', 1 WHERE NOT EXISTS (SELECT 1 FROM campuses WHERE id = 7)");

const caseOf = (intentId: string) => all(`SELECT c.state, c.resolution FROM identity_account_review_cases c
  JOIN identity_business_intents i ON i.signup_operation_id = c.operation_id WHERE i.intent_id = ?1`, intentId);

const challengeOf = async (intentId: string) => (await all<{ challenge: string }>(`SELECT c.public_id AS challenge FROM identity_business_intents i
  JOIN identity_account_operations op ON op.operation_id = i.signup_operation_id JOIN identity_challenges c ON c.id = op.challenge_id WHERE i.intent_id = ?1`, intentId))[0].challenge;
/** As after the upgrade that made Brazilian Portuguese a language of its own: what was `pt` is `pt-BR` now. */
async function withBrazilian(use: (db: AppDb) => Promise<void>) {
  await withDb((db) => saveLocaleSettings(db, ['en', 'pt-BR'], 'en'));
  try { await withDb(use); } finally { await withDb((db) => saveLocaleSettings(db, ['en', 'zh'], 'en')); }
}

/**
 * Stands in for Stripe: nothing leaves this computer. It answers like the Checkout API, gives the same session for the
 * same idempotency key, leaves out metadata with an empty value, closes a page on request, and sends the signed event of a
 * paid or expired session to the site. `lost`: it makes the page, but the answer does not arrive. `busy`: the same request is being answered.
 */
function stubStripe() {
  const sessions: Array<Record<string, unknown> & { url: string; sent: Record<string, string> }> = [];
  const state = { sessions, keys: [] as string[], answer: 'ok' as 'ok' | 'none' | 'lost' | 'busy' | 'refused', closed: [] as string[], paid, expired };
  const byKey = new Map<string, (typeof sessions)[number]>(); const bodies = new Map<string, string>();
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const known = sessions.find((session) => String(url).startsWith(`https://api.stripe.com/v1/checkout/sessions/${String(session.id)}`));
    if (known) {
      if (state.answer === 'none') throw new TypeError('network');
      if (String(url).endsWith('/expire')) {
        if (known.status !== 'open') return Response.json({ error: { type: 'invalid_request_error', message: 'not open' } }, { status: 400 });
        known.status = 'expired'; state.closed.push(String(known.id));
      }
      return Response.json(known);
    }
    if (String(url) !== 'https://api.stripe.com/v1/checkout/sessions') throw new Error(`unexpected request to ${String(url)}`);
    const key = new Headers(init?.headers).get('idempotency-key')!; state.keys.push(key);
    if (state.answer === 'none') throw new TypeError('network');
    if (state.answer === 'busy') return Response.json({ error: { type: 'idempotency_error', message: 'in progress' } }, { status: 409 });
    const text = String(init?.body); const earlier = bodies.get(key);
    if (earlier !== undefined && earlier !== text) return Response.json({ error: { type: 'idempotency_error', message: 'other parameters' } }, { status: 400 });
    if (state.answer === 'refused') return Response.json({ error: { type: 'invalid_request_error', message: 'refused' } }, { status: 400 });
    let session = byKey.get(key);
    if (!session) {
      const sent = Object.fromEntries(new URLSearchParams(String(init?.body)));
      const id = `cs_test_${crypto.randomUUID().replaceAll('-', '')}`;
      const total = Object.keys(sent).filter((name) => name.endsWith('[quantity]'))
        .reduce((sum, name) => sum + Number(sent[name]) * Number(sent[name.replace('[quantity]', '[price_data][unit_amount]')]), 0);
      session = { id, url: `https://checkout.stripe.com/c/pay/${id}`, object: 'checkout.session', mode: 'payment', livemode: false, status: 'open',
        payment_status: 'unpaid', payment_intent: null, amount_total: total, currency: sent['line_items[0][price_data][currency]'], customer: null,
        metadata: Object.fromEntries(Object.entries(sent).flatMap(([name, value]) => { const match = /^metadata\[(.+)\]$/.exec(name); return match && value !== '' ? [[match[1], value]] : []; })), sent };
      byKey.set(key, session); bodies.set(key, text); sessions.push(session);
    }
    if (state.answer === 'lost') throw new TypeError('network');
    return Response.json(session);
  });
  async function paid(index: number) { await event(index, 'checkout.session.completed', { status: 'complete', payment_status: 'paid', payment_intent: `pi_${String(sessions[index].id).slice(8)}` }); }
  async function expired(index: number) { await event(index, 'checkout.session.expired', { status: 'expired', url: null }); }
  async function event(index: number, type: string, change: Record<string, unknown>) {
    Object.assign(sessions[index], change); const { sent, ...session } = sessions[index]; const bytes = (text: string) => new TextEncoder().encode(text);
    const at = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({ id: `evt_${crypto.randomUUID().replaceAll('-', '')}`, object: 'event', api_version: '2024-06-20', created: at, livemode: false,
      type, data: { object: { ...session,
        customer_details: { email: sent.customer_email } } } });
    const key = await crypto.subtle.importKey('raw', bytes(vars.STRIPE_WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signature = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes(`${at}.${body}`)))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    const response = await send(`${ORIGIN}/api/stripe/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${at},v1=${signature}` }, body, redirect: 'manual' });
    expect(response.status).toBe(200);
  }
  return state;
}

/** The event page as staff see it: what the hint of this registration says, or null. */
async function hint(eventId: number, as: { cookie: string }, suffix = ''): Promise<{ text: string; html: string } | null> {
  const response = await get(`/admin/registration/${eventId}${suffix}`, as);
  expect(response.status).toBe(200);
  const html = /<div class="text-xs text-ink-muted" data-known-address[\s\S]*?<\/div>/.exec(await response.text())?.[0];
  return html ? { html, text: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() } : null;
}

export function guestRegistrationCases(postgres: boolean) {
  describe('guest registration with an address the church knows', { timeout: 30_000 }, () => {
    beforeEach(async () => {
      const body = new URLSearchParams({ action: 'modules' });
      for (const key of MODULE_KEYS) body.append(`module.${key}`, '1');
      expect((await post('/admin/settings', body.toString(), await superAdmin())).status).toBe(303);
    });

    const known: Array<[string, (email: string) => Promise<unknown>]> = [
      ['staff added', (email) => staffAdds(email)],
      ['an import added', (email) => imports(email, '')],
      ['an import added with a household', (email) => imports(email, `k${serial}`)],
      ['a visitor card has', visitorCard],
      ['a group leader added', leaderAdds],
      ['a household has', (email) => householdAddress(email)],
      ['a deactivated person without an account has', async (email) => deactivate(await staffAdds(email))],
      ['a deactivated person with an account has', async (email) => deactivate(await makesAccount(email))],
      ['a removed person had', async (email) => { await run("UPDATE people SET deleted_at = '2026-01-01 00:00:00' WHERE id = ?1", await staffAdds(email)); }],
      ['a person used before', async (email) => { await staffAdds(email); await run("UPDATE person_contact_links SET ended_at = '2026-01-01 00:00:00' WHERE contact_point_id = (SELECT id FROM contact_points WHERE normalized_value = ?1)", email); }],
    ];
    it.each(known)('stores it without a person: an address that %s', async (_, prepare) => {
      const email = address('known'); await prepare(email);
      for (const family of [undefined, ['Kid One', 'Kid Two']]) {
        const eventId = await newEvent({ capacity: 10 });
        await run('DELETE FROM email_log');
        const before = await identities();
        const visitor = new Visitor(); const intentId = await visitor.begin(eventId, { email, family });
        const location = await visitor.enter(await codeOf(intentId));
        expect(location).toMatch(MANAGE);
        expect(sessionOf(visitor)).toBe(false);
        expect(await registrations(eventId)).toMatchObject([{ person_id: null, name: 'Typed Name', email, status: 'confirmed', party_size: family ? 3 : 1 }]);
        expect((await all<{ name: string; person_id: number | null }>('SELECT a.name, a.person_id FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id WHERE r.event_id = ?1 ORDER BY a.sort', eventId)))
          .toEqual(['Typed Name', ...(family ?? [])].map((name) => ({ name, person_id: null })));
        expect(await identities()).toEqual(before);
        expect(await mails(email)).toEqual(['identitySignupOtp', 'regConfirm']);
        const manage = await post('/api/register/manage', JSON.stringify({ token: tokenOf(location), locale: 'en', action: 'view' }), { 'content-type': 'application/json' });
        expect(manage.status).toBe(200);
        // Nobody has to decide about a sign-up that was never asked for.
        expect(await caseOf(intentId)).toEqual([{ state: 'dismissed', resolution: 'guest_registration' }]);
        expect(await (await get(`/admin/registration/${eventId}`, await superAdmin())).text()).toContain(email);
      }
    });

    it('still gives an unknown address an account and signs an account in', async () => {
      const email = address('new'); const id = await makesAccount(email);
      const eventId = await newEvent(); const visitor = new Visitor();
      expect(await visitor.enter(await codeOf(await visitor.begin(eventId, { email })))).toMatch(MANAGE);
      expect(sessionOf(visitor)).toBe(true);
      expect(await registrations(eventId)).toMatchObject([{ person_id: id, name: 'Abe Account' }]);
      expect(await hint(eventId, await superAdmin())).toBeNull();
    });

    it('follows approval and the waiting list', async () => {
      const email = address('rules'); await staffAdds(email);
      const approval = await newEvent({ approval: true }); const first = new Visitor();
      expect(await first.enter(await codeOf(await first.begin(approval, { email })))).toMatch(MANAGE);
      expect(await registrations(approval)).toMatchObject([{ person_id: null, status: 'review' }]);
      const full = await newEvent({ capacity: 1, waitlist: true }); const second = new Visitor();
      expect(await second.enter(await codeOf(await second.begin(full, { email, family: ['Kid One'] })))).toMatch(MANAGE);
      expect(await registrations(full)).toMatchObject([{ person_id: null, status: 'waitlist', party_size: 2 }]);
      expect((await mails(email)).filter((kind) => kind === 'regConfirm')).toHaveLength(2);
    });

    it.each(['a known', 'an unknown'])('tells %s guest that the last place is gone', async (who) => {
      const email = address('last'); if (who === 'a known') await staffAdds(email);
      const taken = (eventId: number) => run(`INSERT INTO registrations (event_id, name, email, status, amount_cents, currency, submission_key, party_size)
        VALUES (?1, 'Quick Guest', 'quick@example.test', 'confirmed', 0, 'usd', ?2, 1)`, eventId, crypto.randomUUID());
      const single = await newEvent({ capacity: 1 }); const visitor = new Visitor(); const code = await codeOf(await visitor.begin(single, { email }));
      await taken(single);
      const location = await visitor.enter(code);
      expect(location).toBe(`/en/register/${single}?error=full`);
      const page = await visitor.page(location);
      expect(page).toContain('This event is full.'); expect(page).not.toContain(INVALID);
      expect(await registrations(single)).toHaveLength(1);
      // The place becomes free again: the same code still works.
      await run('DELETE FROM registrations WHERE event_id = ?1', single);
      expect(await visitor.enter(code)).toMatch(MANAGE);
      const pair = await newEvent({ capacity: 2 }); const family = new Visitor(); const second = await codeOf(await family.begin(pair, { email: who === 'a known' ? email : address('last'), family: ['Kid One'] }));
      await taken(pair);
      expect(await family.enter(second)).toBe(`/en/register/${pair}?error=not_enough`);
      expect(await family.page(`/en/register/${pair}?error=not_enough`)).toContain('There aren’t enough places left for this many people.');
    });

    it('stores one registration when the same code arrives twice, one after the other or together', async () => {
      const email = address('twice'); await staffAdds(email);
      const eventId = await newEvent({ approval: true }); const visitor = new Visitor(); const code = await codeOf(await visitor.begin(eventId, { email }));
      const again = new Visitor(visitor);
      expect(await visitor.enter(code)).toMatch(MANAGE);
      expect(await again.enter(code)).toBe('/en/register/done?ok=1&status=review');
      expect(sessionOf(again)).toBe(false);
      const both = await newEvent(); const left = new Visitor(); const shared = await codeOf(await left.begin(both, { email })); const right = new Visitor(left);
      const places = await Promise.all([left.enter(shared), right.enter(shared)]);
      expect(places.some((place) => MANAGE.test(place))).toBe(true);
      expect(places.every((place) => MANAGE.test(place) || place === '/en/register/done?ok=1')).toBe(true);
      expect(await registrations(eventId)).toHaveLength(1); expect(await registrations(both)).toHaveLength(1);
      expect((await mails(email)).filter((kind) => kind === 'regConfirm')).toHaveLength(2);
      // The guest who has the last place is never told that the event is full.
      const last = await newEvent({ capacity: 1 }); const one = new Visitor(); const lastCode = await codeOf(await one.begin(last, { email })); const two = new Visitor(one);
      const answers = await Promise.all([one.enter(lastCode), two.enter(lastCode)]);
      expect(answers.every((place) => MANAGE.test(place) || place === '/en/register/done?ok=1'), answers.join()).toBe(true);
      expect(await registrations(last)).toHaveLength(1);
    });

    it('finishes with the same code after a stop between the two steps, and the upgrade notes count a try that was not stored', async () => {
      const query = /(?<=-- count-unstored-registrations\s)[^;]+/.exec(upgradeGuide)![0];
      const unstored = async (id: number) => (await all<{ event_id: number; title: string; addresses: number; tries: number }>(query))
        .filter((row) => Number(row.event_id) === id).map((row) => [row.title, Number(row.addresses), Number(row.tries)]);
      const email = address('stopped'); await staffAdds(email);
      const eventId = await newEvent(); const visitor = new Visitor(); const intentId = await visitor.begin(eventId, { email }); const code = await codeOf(intentId);
      const [row] = await all<{ campus: number; operation: string; challenge: string }>(`SELECT op.campus_id AS campus, op.operation_id AS operation, c.public_id AS challenge
        FROM identity_business_intents i JOIN identity_account_operations op ON op.operation_id = i.signup_operation_id JOIN identity_challenges c ON c.id = op.challenge_id WHERE i.intent_id = ?1`, intentId);
      expect(await withDb((db) => completeVerifiedSignup(db, vars as never, { campusId: Number(row.campus), operationId: row.operation, publicId: row.challenge, code, source: 'web' })))
        .toMatchObject({ status: 'review' });
      expect(await registrations(eventId)).toHaveLength(0);
      expect(await visitor.enter(code)).toMatch(MANAGE);
      expect(await registrations(eventId)).toHaveLength(1);
      expect(await unstored(eventId)).toEqual([]);
      // Up to 1.9.3 the try ended like this: marked for review, and no registration.
      const before = await newEvent();
      for (const to of [email, email, address('other')]) {
        const tried = await new Visitor().begin(before, { email: to });
        await run("UPDATE identity_registration_continuations SET state = 'review' WHERE intent_id = ?1", tried);
      }
      expect(await unstored(before)).toEqual([['Test Evening', 2, 3]]);
    });

    it.each(['a known', 'an unknown'])('takes the same code of %s guest again when the questions or prices could not be read', async (who) => {
      for (const table of ['reg_questions', 'reg_ticket_types']) {
        const email = address('unread'); if (who === 'a known') await staffAdds(email);
        const eventId = await newEvent(); const visitor = new Visitor(); const code = await codeOf(await visitor.begin(eventId, { email }));
        await run(`ALTER TABLE ${table} RENAME TO unread_table`);
        try { expect(await visitor.enter(code)).toBe('/en/identity/continue?error=waiting'); }
        finally { await run(`ALTER TABLE unread_table RENAME TO ${table}`); }
        expect(await registrations(eventId)).toHaveLength(0);
        expect(await visitor.enter(code)).toMatch(MANAGE);
        expect(await registrations(eventId)).toHaveLength(1);
      }
    });

    it.each(['a known', 'an unknown'])('takes the same code of %s guest again when the database could not answer', async (who) => {
      const email = address('nodb'); if (who === 'a known') await staffAdds(email);
      const eventId = await newEvent(); const visitor = new Visitor(); const code = await codeOf(await visitor.begin(eventId, { email }));
      await run('ALTER TABLE identity_business_intents RENAME TO identity_business_intents_away');
      try { expect(await visitor.enter(code)).toBe('/en/identity/continue?error=waiting'); } finally { await run('ALTER TABLE identity_business_intents_away RENAME TO identity_business_intents'); }
      expect(await visitor.page('/en/identity/continue?error=waiting')).not.toContain(INVALID);
      expect(await visitor.enter(code)).toMatch(MANAGE);
    });

    it('accepts only the code of this registration, and keeps the limit on attempts', async () => {
      const email = address('codes'); await staffAdds(email);
      const firstEvent = await newEvent(); const secondEvent = await newEvent();
      const first = new Visitor(); const second = new Visitor();
      const firstCode = await codeOf(await first.begin(firstEvent, { email })); const secondCode = await codeOf(await second.begin(secondEvent, { email }));
      if (firstCode !== secondCode) expect(await second.enter(firstCode)).toBe('/en/identity/continue?error=invalid');
      const wrong = ['000000', '111111', '222222', '333333', '444444', '555555', '666666'].filter((code) => code !== secondCode);
      for (const code of wrong) expect(await second.enter(code)).toBe('/en/identity/continue?error=invalid');
      expect(await second.enter(secondCode)).toBe('/en/identity/continue?error=invalid');
      expect(await registrations(firstEvent)).toHaveLength(0); expect(await registrations(secondEvent)).toHaveLength(0);
    });

    const later = "'2099-01-01 00:00:00'";
    const changes: Array<[string, 'closed' | 'changed', (id: number) => string, (id: number) => string]> = [
      ['the event closed', 'closed', (id) => `UPDATE reg_events SET active = 0 WHERE id = ${id}`, (id) => `UPDATE reg_events SET active = 1 WHERE id = ${id}`],
      ['the opening date moved into the future', 'closed', (id) => `UPDATE reg_events SET opens_at = ${later} WHERE id = ${id}`, (id) => `UPDATE reg_events SET opens_at = NULL WHERE id = ${id}`],
      ['the event is hidden', 'closed', (id) => `UPDATE reg_events SET visible_from = ${later} WHERE id = ${id}`, (id) => `UPDATE reg_events SET visible_from = NULL WHERE id = ${id}`],
      ['the limit for one registration went down', 'changed', (id) => `UPDATE reg_events SET max_party_size = 1 WHERE id = ${id}`, (id) => `UPDATE reg_events SET max_party_size = 4 WHERE id = ${id}`],
      ['a question was added', 'changed', (id) => `INSERT INTO reg_questions (id, event_id, sort, type, required, scope) VALUES (${id * 10 + 5}, ${id}, 1, 'text', 0, 'registration')`, (id) => `DELETE FROM reg_questions WHERE event_id = ${id}`],
      ['the price changed', 'changed', (id) => `UPDATE reg_events SET price_cents = COALESCE(price_cents, 0) + 500 WHERE id = ${id}`, (id) => `UPDATE reg_events SET price_cents = NULLIF(price_cents - 500, 0) WHERE id = ${id}`],
    ];
    describe.each(['a known', 'an unknown'])('tells %s guest the truth', (who) => {
      it.each(changes)('when %s in the meantime', async (_, answer, change, undo) => {
        for (const price of postgres ? [undefined, 1500] : [undefined]) {
          const stripe = price ? stubStripe() : null;
          try {
            const email = address('meantime'); if (who === 'a known') await staffAdds(email);
            const eventId = await newEvent({ price }); const visitor = new Visitor(); const code = await codeOf(await visitor.begin(eventId, { email, family: ['Kid One'] }));
            await run(change(eventId));
            const location = await visitor.enter(code); expect(location).toBe(`/en/register/${eventId}?error=${answer}`);
            const page = await visitor.page(location); expect(page).not.toContain(INVALID);
            expect(page).toContain(answer === 'closed' ? 'Registration is closed.' : 'This event or its form has changed in the meantime. Please fill in the form again.');
            expect(await registrations(eventId)).toHaveLength(0);
            // Put back, the same code still works.
            await run(undo(eventId));
            expect(await visitor.enter(code)).toMatch(stripe ? /^https:\/\/checkout\.stripe\.com\// : MANAGE);
            expect(await registrations(eventId)).toMatchObject([{ party_size: 2 }]);
          } finally { if (stripe) vi.unstubAllGlobals(); }
        }
      });
    });

    it('checks the opening date and the limit again in the write itself', async () => {
      const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
      for (const change of ["opens_at = '2099-01-01 00:00:00'", "visible_from = '2099-01-01 00:00:00'", 'max_party_size = 1', 'active = active']) {
        const fits = change === 'active = active'; const eventId = await newEvent(); await run(`UPDATE reg_events SET ${change} WHERE id = ?1`, eventId);
        const people = [{ name: 'One Guest' }, { name: 'Kid One' }];
        await withDb((db) => db.batch(registrationInsertStatements(db, { eventId, personId: null, name: 'One Guest', email: 'guard@example.test', status: 'confirmed',
          amountCents: 0, currency: 'usd', submissionKey: crypto.randomUUID(), allowWaitlist: true, answers: [], attendees: people, guard: { now, currency: 'usd' } })));
        expect(await registrations(eventId), change).toHaveLength(fits ? 1 : 0);
        if (!postgres) continue;
        const paidEvent = await newEvent({ price: 1500 }); await run(`UPDATE reg_events SET ${change} WHERE id = ?1`, paidEvent);
        const paid = withDb((db) => resolveRegistrationCheckoutRequest(db, { requestId: crypto.randomUUID(), eventId: paidEvent, personId: null, name: 'One Guest', email: 'guard@example.test',
          amountCents: 1500, currency: 'usd', answers: [], party: { phone: null, attendees: people.map((one) => ({ ...one, personId: null })) },
          eventTitle: 'Test Evening', locale: 'en', appOrigin: ORIGIN, openAt: now }));
        if (fits) expect((await paid).kind).toBe('create'); else await expect(paid).rejects.toThrow();
        expect(await registrations(paidEvent), change).toHaveLength(fits ? 1 : 0);
      }
    });

    it.each(['a known', 'an unknown'])('shows %s guest no success page for a registration that was cancelled or declined', async (who) => {
      for (const [status, text] of [['cancelled', 'Your registration has been cancelled.'], ['declined', 'Declined']]) {
        const email = address('gone'); if (who === 'a known') await staffAdds(email);
        const eventId = await newEvent(); const visitor = new Visitor(); const code = await codeOf(await visitor.begin(eventId, { email })); const again = new Visitor(visitor);
        expect(await visitor.enter(code)).toMatch(MANAGE);
        await run('UPDATE registrations SET status = ?1 WHERE event_id = ?2', status, eventId);
        const location = await again.enter(code); expect(location).toBe(`/en/register/${eventId}?error=${status}`);
        const page = await again.page(location); expect(page).toContain(text); expect(page).not.toContain('You’re registered!');
        expect(await registrations(eventId)).toHaveLength(1);
      }
    });

    it.each(['a known', 'an unknown'])('registers %s guest who chose Portuguese before it became two languages', async (who) => {
      const email = address('portuguese'); if (who === 'a known') await staffAdds(email);
      const eventId = await newEvent(); const question = eventId * 10 + 1;
      await run("INSERT INTO reg_questions (id, event_id, sort, type, required, scope) VALUES (?1, ?2, 1, 'text', 1, 'registration')", question, eventId);
      await run("INSERT INTO reg_question_i18n (question_id, locale, label) VALUES (?1, 'en', 'Diet'), (?1, 'pt', 'Dieta')", question);
      const intentId = await new Visitor().begin(eventId, { email, locale: 'pt', fields: [[String(question), 'Vegetariana']] });
      const sent = { campusId: 1, intentId, publicId: await challengeOf(intentId), code: await codeOf(intentId), appOrigin: ORIGIN };
      await run("UPDATE reg_question_i18n SET locale = 'pt-BR' WHERE locale = 'pt' AND question_id = ?1", question);
      await withBrazilian(async (db) => { expect(await completeRegistrationContinuation(db, vars as never, sent)).toMatchObject({ status: 'done' }); });
      expect(await all('SELECT locale FROM registrations WHERE event_id = ?1', eventId)).toEqual([{ locale: 'pt-BR' }]);
    });

    it.each(['a known', 'an unknown'])('keeps the phone number and the answers of %s guest', async (who) => {
      const email = address('answers'); if (who === 'a known') await staffAdds(email);
      const eventId = await newEvent(); const [all1, each1] = [eventId * 10 + 1, eventId * 10 + 2];
      for (const [id, scope] of [[all1, 'registration'], [each1, 'attendee']] as const) {
        await run("INSERT INTO reg_questions (id, event_id, sort, type, required, scope) VALUES (?1, ?2, 1, 'text', 1, ?3)", id, eventId, scope);
        await run("INSERT INTO reg_question_i18n (question_id, locale, label) VALUES (?1, 'en', 'Question')", id);
      }
      const visitor = new Visitor();
      expect(await visitor.enter(await codeOf(await visitor.begin(eventId, { email, family: ['Kid One'],
        fields: [['phone', '555-0100'], [String(all1), 'By bus'], [`pq_0_${each1}`, 'No nuts'], [`pq_1_${each1}`, 'No milk']] })))).toMatch(MANAGE);
      expect(await all('SELECT phone FROM registrations WHERE event_id = ?1', eventId)).toEqual([{ phone: '555-0100' }]);
      expect(await all('SELECT a.value FROM reg_answers a JOIN registrations r ON r.id = a.registration_id WHERE r.event_id = ?1', eventId)).toEqual([{ value: 'By bus' }]);
      expect(await all(`SELECT p.name, a.value FROM reg_attendee_answers a JOIN reg_attendees p ON p.id = a.attendee_id JOIN registrations r ON r.id = p.registration_id
        WHERE r.event_id = ?1 ORDER BY p.sort`, eventId)).toEqual([{ name: who === 'a known' ? 'Typed Name' : expect.any(String), value: 'No nuts' }, { name: 'Kid One', value: 'No milk' }]);
    });

    it('refuses a guest form that is sent under All campuses for an event of another campus', async () => {
      await northCampus();
      const begun = (eventId: number) => count('SELECT count(*) AS n FROM identity_registration_continuations WHERE event_id = ?1', eventId);
      for (const campus of [1, 7]) {
        const eventId = await newEvent({ campus }); const path = `/en/register/${eventId}`; const guest = new Visitor(); if (campus === 7) guest.select('north');
        const review = await (await guest.submit(path, form([...hidden(await guest.page(path), path).filter(([name]) => name !== 'step'), ['step', 'review'], ['name', 'Typed Name'], ['email', address('oldform')]]))).text();
        const body = form([...hidden(review, '/api/identity/continuation/start').filter(([name]) => name !== 'step'), ['step', 'confirm']]);
        const sent = await post('/api/identity/continuation/start', body, { cookie: `${(await superAdmin()).cookie}; ${CAMPUS_COOKIE}=all` });
        expect(sent.headers.get('location')).toBe('/en/identity/continue');
        expect(sent.headers.getSetCookie().some((line) => line.startsWith('c4_identity_continuation='))).toBe(campus === 1);
        expect(await begun(eventId)).toBe(campus === 1 ? 1 : 0);
      }
    });

    it.each(['a known', 'an unknown'])('says that codes are paused when the daily limit is reached, and stores nothing (%s guest)', async (who) => {
      const email = address('paused'); if (who === 'a known') await staffAdds(email);
      const eventId = await newEvent(); const visitor = new Visitor(); const code = await codeOf(await visitor.begin(eventId, { email }));
      expect(await visitor.enter(code === '000000' ? '111111' : '000000')).toBe('/en/identity/continue?error=invalid');
      await run("UPDATE identity_rate_limits SET count = 20 WHERE scope = 'otp_failure_day_address'");
      expect(await visitor.enter(code)).toBe('/en/identity/continue?error=paused');
      expect(await visitor.page('/en/identity/continue?error=paused')).toContain('Codes can’t be used at the moment');
      expect(await registrations(eventId)).toEqual([]);
      await run("DELETE FROM identity_rate_limits WHERE scope = 'otp_failure_day_address'");
      expect(await visitor.enter(code)).toMatch(MANAGE);
    });

    it('keeps people of another campus apart', async () => {
      await northCampus();
      const email = address('north'); const id = await makesAccount(email, 'Nora North');
      await run('UPDATE people SET home_campus_id = 7 WHERE id = ?1', id);
      await run('DELETE FROM campus_memberships WHERE person_id = ?1', id);
      await run("INSERT INTO campus_memberships (campus_id, person_id, role, active) VALUES (7, ?1, 'member', 1)", id);
      const eventId = await newEvent(); const visitor = new Visitor();
      expect(await visitor.enter(await codeOf(await visitor.begin(eventId, { email })))).toMatch(MANAGE);
      expect(sessionOf(visitor)).toBe(false);
      expect(await registrations(eventId)).toMatchObject([{ person_id: null, name: 'Typed Name' }]);
      expect(await hint(eventId, await superAdmin())).toBeNull();
    });

    it.each(['a known', 'an unknown'])('keeps the registration of %s guest in the campus of the event', async (who) => {
      await northCampus();
      const email = address('there');
      if (who === 'a known') {
        // The same address for a household in each campus: only the one of the event's campus counts.
        await householdAddress(email, 'Main Home'); await householdAddress(email, 'North Home', 7);
      }
      const eventId = await newEvent({ campus: 7 }); const visitor = new Visitor();
      const location = await visitor.enter(await codeOf(await visitor.begin(eventId, { email, campus: 'north', family: ['Kid One'] })));
      expect(location).toMatch(MANAGE); expect(location).toContain('campus=north');
      expect(await all('SELECT r.campus_id AS r, a.campus_id AS a FROM registrations r JOIN reg_attendees a ON a.registration_id = r.id WHERE r.event_id = ?1', eventId))
        .toEqual([{ r: 7, a: 7 }, { r: 7, a: 7 }]);
      const elsewhere = /(?<=-- find-registrations-in-another-campus\s)[^;]+/.exec(upgradeGuide)![0];
      expect(await all(elsewhere)).toEqual([]);
      expect(await all("SELECT campus_id FROM email_log WHERE lower(to_email) = ?1 AND kind = 'regConfirm'", email)).toEqual([{ campus_id: 7 }]);
      const opens = async (campus: string) => (await post(`/api/register/manage?campus=${campus}`, JSON.stringify({ token: tokenOf(location), locale: 'en', action: 'view' }), { 'content-type': 'application/json' })).status;
      // As it was stored up to 1.9.3, with what staff had added to it.
      await run("INSERT INTO reg_activity (event_id, registration_id, action) SELECT event_id, id, 'note' FROM registrations WHERE event_id = ?1", eventId);
      await run('INSERT INTO reg_checkins (attendee_id) SELECT a.id FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id WHERE r.event_id = ?1', eventId);
      const asBefore = async () => {
        await run('UPDATE reg_activity SET campus_id = 1'); await run('UPDATE reg_checkins SET campus_id = 1');
        await run('UPDATE reg_attendees SET campus_id = 1 WHERE registration_id IN (SELECT id FROM registrations WHERE event_id = ?1)', eventId);
        await run('UPDATE registrations SET campus_id = 1 WHERE event_id = ?1', eventId);
      };
      await asBefore();
      // Its private link opens in the campus of the event, and in the one where it is stored, as in the emails up to 1.9.4.
      expect([await opens('north'), await opens('main')]).toEqual([200, 200]);
      expect((await all<{ event_id: number; stored_campus: number; event_campus: number }>(elsewhere)).map((row) => [row.event_id, row.stored_campus, row.event_campus].map(Number)))
        .toEqual([[eventId, 1, 7]]);
      const kept = () => all('SELECT id, event_id, person_id, status, party_size, manage_token_hash, updated_at FROM registrations ORDER BY id'); const before = await kept();
      const correct = (name: string) => new RegExp(`-- ${name}\\s+([\\s\\S]*?)\`\`\``).exec(upgradeGuide)![1].split(';').map((part) => part.trim()).filter((part) => part && part !== 'BEGIN');
      const corrections = [...(postgres ? correct('correct-registration-payment-campus') : []), ...correct('correct-registration-campus')];
      const stored = () => Promise.all(['registrations', 'reg_attendees', 'reg_activity', 'reg_checkins'].map((table) => all(`SELECT * FROM ${table} ORDER BY 1, 2`)));
      // The check of the guide: the sum of its numbers.
      const checks = ['check-registration-campus', ...(postgres ? ['check-registration-payment-campus'] : [])].flatMap(correct);
      const wrong = async () => { let sum = 0; for (const check of checks) for (const number of Object.values((await all<Record<string, unknown>>(check))[0])) sum += Number(number); return sum; };
      expect(await wrong()).toBeGreaterThan(0);
      for (const statement of corrections) await run(statement);
      expect(await all(elsewhere)).toEqual([]); expect(await kept()).toEqual(before); expect(await wrong()).toBe(0);
      // A second run changes nothing.
      const corrected = await stored(); for (const statement of corrections) await run(statement);
      expect(await stored()).toEqual(corrected);
      // Stopped after any of its statements, the list and the check still show that it is not finished, and running all of it again finishes it.
      for (let done = 1; done < corrections.length; done++) {
        await asBefore();
        for (const statement of corrections.slice(0, done)) await run(statement);
        expect(await all(elsewhere), `stopped after ${done}`).toHaveLength(1); expect(await wrong(), `stopped after ${done}`).toBeGreaterThan(0);
        for (const statement of corrections) await run(statement);
        expect(await wrong(), `repeated after ${done}`).toBe(0);
        expect(await stored(), `repeated after ${done}`).toEqual(corrected);
      }
      for (const table of ['reg_activity', 'reg_attendees']) {
        expect(await all(`SELECT DISTINCT campus_id FROM ${table} WHERE registration_id IN (SELECT id FROM registrations WHERE event_id = ?1)`, eventId), table).toEqual([{ campus_id: 7 }]);
      }
      expect(await all('SELECT DISTINCT c.campus_id FROM reg_checkins c JOIN reg_attendees a ON a.id = c.attendee_id JOIN registrations r ON r.id = a.registration_id WHERE r.event_id = ?1', eventId)).toEqual([{ campus_id: 7 }]);
      expect([await opens('north'), await opens('main')]).toEqual([200, 404]);
      for (const campus of ['north', 'all']) {
        const shown = await hint(eventId, await superAdmin(), `?campus=${campus}`);
        expect(shown?.text ?? null).toBe(who === 'a known' ? `${HINT} Household: North Home` : null);
      }
    });

    // Up to 1.9.3, guests of an event of another campus were stored under the main campus. They still hold their places.
    describe.each(['a known', 'an unknown'])('counts the earlier registrations of an event of another campus: %s guest', (who) => {
      beforeEach(northCampus);
      const email = async () => { const to = address('later'); if (who === 'a known') await staffAdds(to); return to; };
      let old: number[] = [];
      const earlier = async (eventId: number, guest: { status?: string; people?: number; ticket?: number } = {}) => {
        const key = crypto.randomUUID(); const people = guest.people ?? 1;
        await run(`INSERT INTO registrations (event_id, name, email, status, amount_cents, currency, submission_key, party_size, campus_id, created_at)
          VALUES (?1, 'Earlier Guest', 'earlier@example.test', ?2, 0, 'usd', ?3, ?4, 1, '2026-01-01 00:00:00')`, eventId, guest.status ?? 'confirmed', key, people);
        const [{ id }] = await all<{ id: number }>('SELECT id FROM registrations WHERE submission_key = ?1', key);
        for (let sort = 0; sort < people; sort++) await run("INSERT INTO reg_attendees (registration_id, sort, name, ticket_type_id, campus_id) VALUES (?1, ?2, 'Earlier Guest', ?3, 1)", id, sort, guest.ticket ?? null);
        old.push(Number(id));
      };
      beforeEach(() => { old = []; });
      const later = async (eventId: number) => (await registrations(eventId)).filter((row) => !old.includes(Number(row.id)));
      const start = async (eventId: number, guest: { family?: string[]; ticket?: number; fields?: Array<[string, string]> } = {}) => {
        const visitor = new Visitor(); const code = await codeOf(await visitor.begin(eventId, { email: await email(), campus: 'north', ...guest })); return { visitor, code };
      };
      const campuses = async (eventId: number) => {
        const ids = (await later(eventId)).map((row) => Number(row.id)).join(); const found: Record<string, number[]> = {};
        const people = `SELECT id FROM reg_attendees WHERE registration_id IN (${ids})`;
        for (const [table, where] of [['registrations', `id IN (${ids})`], ['reg_attendees', `registration_id IN (${ids})`], ['reg_answers', `registration_id IN (${ids})`], ['reg_attendee_answers', `attendee_id IN (${people})`],
          ...(postgres ? [['church_private.stripe_checkout_requests', `registration_id IN (${ids})`]] : [])]) {
          found[table] = (await all<{ campus_id: number }>(`SELECT campus_id FROM ${table} WHERE ${where}`)).map((row) => Number(row.campus_id));
        }
        return found;
      };
      const tickets = async (eventId: number, price: number) => {
        const [small, large] = [eventId * 10, eventId * 10 + 1];
        for (const [id, label, capacity] of [[small, 'Small', 1], [large, 'Large', null]] as const) {
          await run('INSERT INTO reg_ticket_types (id, event_id, price_cents, capacity, sort, active, campus_id) VALUES (?1, ?2, ?3, ?4, 0, 1, 7)', id, eventId, price, capacity);
          await run("INSERT INTO reg_ticket_type_i18n (ticket_type_id, locale, label, campus_id) VALUES (?1, 'en', ?2, 7)", id, label);
        }
        return { small, large };
      };
      const FULL = (eventId: number, reason = 'full') => `/en/register/${eventId}?error=${reason}`;

      it('refuses the next guest when the event is full, and a group that does not fit', async () => {
        const single = await newEvent({ campus: 7, capacity: 1 }); const one = await start(single); await earlier(single);
        expect(await one.visitor.enter(one.code)).toBe(FULL(single)); expect(await later(single)).toEqual([]);
        const group = await newEvent({ campus: 7, capacity: 3 }); const two = await start(group, { family: ['Kid One'] }); await earlier(group, { people: 2 });
        expect(await two.visitor.enter(two.code)).toBe(FULL(group, 'not_enough')); expect(await later(group)).toEqual([]);
      });

      it('puts the next guest on the waiting list, behind the people who wait', async () => {
        const eventId = await newEvent({ campus: 7, capacity: 1, waitlist: true }); const next = await start(eventId);
        await earlier(eventId); await earlier(eventId, { status: 'waitlist' });
        expect(await next.visitor.enter(next.code)).toMatch(MANAGE);
        expect(await later(eventId)).toMatchObject([{ status: 'waitlist' }]);
        expect(await campuses(eventId)).toMatchObject({ registrations: [7], reg_attendees: [7] });
      });

      it('keeps the limit of a ticket type', async () => {
        const eventId = await newEvent({ campus: 7, capacity: 10 }); const { small, large } = await tickets(eventId, 0);
        const next = await start(eventId, { ticket: small }); await earlier(eventId, { ticket: small });
        expect(await next.visitor.enter(next.code)).toBe(FULL(eventId, 'sold_out')); expect(await later(eventId)).toEqual([]);
        const other = await start(eventId, { ticket: large }); expect(await other.visitor.enter(other.code)).toMatch(MANAGE);
        expect(await campuses(eventId)).toMatchObject({ registrations: [7], reg_attendees: [7] });
      });

      it('gives the last place to one of two guests at once, and once to the same code', async () => {
        const eventId = await newEvent({ campus: 7, capacity: 2 }); await earlier(eventId);
        for (const [id, scope] of [[eventId * 10 + 1, 'registration'], [eventId * 10 + 2, 'attendee']] as const) {
          await run("INSERT INTO reg_questions (id, event_id, sort, type, required, scope, campus_id) VALUES (?1, ?2, 1, 'text', 1, ?3, 7)", id, eventId, scope);
          await run("INSERT INTO reg_question_i18n (question_id, locale, label, campus_id) VALUES (?1, 'en', 'Question', 7)", id);
        }
        const fields: Array<[string, string]> = [[String(eventId * 10 + 1), 'By bus'], [`pq_0_${eventId * 10 + 2}`, 'No nuts']];
        const [one, two] = [await start(eventId, { fields }), await start(eventId, { fields })]; const again = [new Visitor(one.visitor), new Visitor(two.visitor)];
        const places = await Promise.all([one.visitor.enter(one.code), two.visitor.enter(two.code)]);
        expect(places.filter((place) => MANAGE.test(place)), places.join()).toHaveLength(1); expect(places).toContain(FULL(eventId));
        const winner = places[0] === FULL(eventId) ? 1 : 0;
        expect(await again[winner].enter([one.code, two.code][winner])).toContain('/en/register/done?ok=1');
        expect(await later(eventId)).toHaveLength(1);
        expect(await campuses(eventId)).toMatchObject({ registrations: [7], reg_attendees: [7], reg_answers: [7], reg_attendee_answers: [7] });
      });

      it.each(['the guest', 'staff'])('gives a place that becomes free to the person who waits longest, and only once (%s cancels)', async (by) => {
        const eventId = await newEvent({ campus: 7, capacity: 2, waitlist: true }); await earlier(eventId);
        const [seat, first, second] = [await start(eventId), await start(eventId), await start(eventId)];
        const link = await seat.visitor.enter(seat.code); expect(link).toMatch(MANAGE);
        await earlier(eventId, { status: 'waitlist' });
        const links = [await first.visitor.enter(first.code), await second.visitor.enter(second.code)];
        const byNumber = (await all<{ id: number }>('SELECT id FROM registrations WHERE event_id = ?1 AND campus_id = 7 ORDER BY confirmation_no', eventId)).map((row) => Number(row.id));
        const [mine, next, last] = byNumber;
        // Two guests in the same second have no order of their own.
        await run("UPDATE registrations SET created_at = '2099-01-01 00:00:00' WHERE id = ?1", last);
        const states = async () => Object.fromEntries((await registrations(eventId)).map((row) => [Number(row.id), row.status]));
        expect(await states()).toEqual({ [old[0]]: 'confirmed', [old[1]]: 'waitlist', [mine]: 'confirmed', [next]: 'waitlist', [last]: 'waitlist' });
        const manage = (token: string, action: string) => post('/api/register/manage?campus=north', JSON.stringify({ token, locale: 'en', action }), { 'content-type': 'application/json' });
        const promoted = () => all<{ to_email: string; detail: string }>("SELECT to_email, detail FROM email_log WHERE kind = 'regPromoted' ORDER BY id");
        await run('DELETE FROM email_log');
        const shown: string[] = [];
        if (by === 'the guest') { const answer = await manage(tokenOf(link), 'cancel_all'); expect(answer.status).toBe(200); shown.push(await answer.text()); }
        else {
          const answer = await post(`/admin/registration/${eventId}?campus=north`, form([['action', 'cancel'], ['registration_id', String(mine)]]), await superAdmin()); expect(answer.status).toBe(303);
          shown.push(answer.headers.get('location')!);
        }
        expect(await states()).toEqual({ [old[0]]: 'confirmed', [old[1]]: 'confirmed', [mine]: 'cancelled', [next]: 'waitlist', [last]: 'waitlist' });
        expect(await promoted()).toMatchObject([{ to_email: 'earlier@example.test', detail: `registration ${old[1]}` }]);
        shown.push(await (await get(`/admin/registration/${eventId}?campus=north`, await superAdmin())).text());
        for (const text of shown) expect(text).not.toMatch(/Earlier Guest|earlier@example/);
        // A place that is still free goes to the next one, and nobody goes beyond the capacity.
        if (by === 'staff') await run("UPDATE registrations SET status = 'cancelled' WHERE id = ?1", old[1]);
        else {
          // The guest stored under the main campus cancels with the private link: the next one is told, too.
          const token = btoa(crypto.randomUUID() + crypto.randomUUID()).slice(0, 43); await run('UPDATE registrations SET manage_token_hash = ?1 WHERE id = ?2', await hashManageToken(token), old[1]);
          expect((await manage(token, 'cancel_all')).status).toBe(200);
          expect((await promoted()).map((mail) => mail.detail)).toEqual([`registration ${old[1]}`, `registration ${next}`]);
        }
        // All these emails are those of the campus of the event, and only its staff find them.
        expect((await all<{ campus_id: number }>("SELECT campus_id FROM email_log WHERE kind IN ('regPromoted', 'regCancelled')")).map((row) => Number(row.campus_id)))
          .toEqual(by === 'staff' ? [7, 7] : [7, 7, 7, 7]);
        expect((await manage(tokenOf(links[1]), 'cancel_all')).status).toBe(200);
        expect(await states()).toMatchObject({ [next]: 'confirmed', [last]: 'cancelled' });
        expect(await withDb((db) => promoteWaitlist(scopeDatabase(db, 7), eventId))).toEqual([]);
        expect(await count("SELECT count(*) AS n FROM registrations WHERE event_id = ?1 AND status = 'confirmed'", eventId)).toBe(2);
        // Another campus cannot move anybody of this event.
        await run("UPDATE registrations SET status = 'waitlist' WHERE id = ?1", next);
        expect(await withDb((db) => promoteWaitlist(scopeDatabase(db, 1), eventId))).toEqual([]);
      });

      it('counts them for members, for staff and on the pages', async () => {
        const eventId = await newEvent({ campus: 7, capacity: 2 }); await earlier(eventId);
        const add = (partySize: number) => withDb((db) => createRegistration(scopeDatabase(db, 7), { eventId, personId: null, name: 'A Member', email: 'member@example.test', status: 'confirmed', amountCents: 0, currency: 'usd',
          answers: [], submissionKey: crypto.randomUUID(), partySize, attendees: Array.from({ length: partySize }, () => ({ name: 'A Member' })) }).then((made) => made.status, (error: Error) => error.constructor.name));
        expect(await add(2)).not.toBe('confirmed'); expect(await add(1)).toBe('confirmed'); expect(await add(1)).not.toBe('confirmed');
        const seen = await withDb(async (db) => { const north = scopeDatabase(db, 7); const overview = (await eventOverview(north, eventId))!;
          return { taken: overview.seatsTaken, left: overview.seatsLeft, listed: overview.statuses.confirmed.people, short: await shortfall(north, eventId, demandOf(1, [])) }; });
        expect(seen).toEqual({ taken: 2, left: 0, listed: 1, short: 'event_full' });
      });

      it('keeps the limit of a ticket type when a place becomes free', async () => {
        const eventId = await newEvent({ campus: 7, capacity: 2, waitlist: true }); const { small } = await tickets(eventId, 0); await earlier(eventId, { ticket: small });
        const next = await start(eventId, { ticket: small }); expect(await next.visitor.enter(next.code)).toMatch(MANAGE);
        expect(await later(eventId)).toMatchObject([{ status: 'waitlist' }]);
        expect(await withDb((db) => promoteWaitlist(scopeDatabase(db, 7), eventId))).toEqual([]);
        await run("UPDATE registrations SET status = 'cancelled' WHERE id = ?1", old[0]);
        expect(await withDb((db) => promoteWaitlist(scopeDatabase(db, 7), eventId))).toHaveLength(1);
      });

      if (postgres) {
        it('keeps the limits of a paid event', async () => {
          // Stands in for Stripe: nothing leaves this computer.
          const sent: string[] = [];
          vi.stubGlobal('fetch', async (url: RequestInfo | URL) => {
            expect(String(url)).toBe('https://api.stripe.com/v1/checkout/sessions'); const id = `cs_test_${crypto.randomUUID().replaceAll('-', '')}`; sent.push(id);
            return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
          });
          try {
            const single = await newEvent({ campus: 7, capacity: 1, price: 1500 }); const typed = await newEvent({ campus: 7, capacity: 10 }); const { small } = await tickets(typed, 1500);
            for (const [eventId, ticket, reason] of [[single, undefined, 'full'], [typed, small, 'sold_out']] as const) {
              const next = await start(eventId, { ticket }); await earlier(eventId, { ticket });
              expect(await next.visitor.enter(next.code)).toBe(FULL(eventId, reason));
              expect(await later(eventId), reason).toEqual([]);
            }
            expect(sent).toEqual([]);
            const last = await newEvent({ campus: 7, capacity: 2, price: 1500 }); await earlier(last);
            const both = [await start(last), await start(last)];
            await Promise.all(both.map((one) => one.visitor.enter(one.code)));
            const stored = await later(last); expect(stored).toHaveLength(1);
            expect(await campuses(last)).toMatchObject({ registrations: [7], reg_attendees: [7], 'church_private.stripe_checkout_requests': [7] });
          } finally { vi.unstubAllGlobals(); }
        });
      }
    });

    it('says that a ticket type is sold out when only other types are left', async () => {
      const email = address('ticket'); await staffAdds(email); const eventId = await newEvent({ capacity: 10 });
      const [small, large] = [eventId * 10, eventId * 10 + 1];
      for (const [id, label, capacity] of [[small, 'Small', 1], [large, 'Large', null]] as const) {
        await run('INSERT INTO reg_ticket_types (id, event_id, price_cents, capacity, sort, active) VALUES (?1, ?2, 0, ?3, 0, 1)', id, eventId, capacity);
        await run("INSERT INTO reg_ticket_type_i18n (ticket_type_id, locale, label) VALUES (?1, 'en', ?2)", id, label);
      }
      const visitor = new Visitor(); const code = await codeOf(await visitor.begin(eventId, { email, ticket: small }));
      const other = new Visitor(); await other.enter(await codeOf(await other.begin(eventId, { email: address('faster'), ticket: small })));
      expect(await visitor.enter(code)).toBe(`/en/register/${eventId}?error=sold_out`);
      expect(await visitor.page(`/en/register/${eventId}?error=sold_out`)).not.toContain('This event is full.');
      expect(await registrations(eventId)).toHaveLength(1);
    });

    describe('My events, the calendar and the event prayers', () => {
      const PRAYER = 'A request for the registered people';
      /** The known person signs in with an address confirmed at this time, relative to the registration. */
      const givesAccount = async (id: number, email: string, eventId: number, when: 'before' | 'after') => {
        const [{ made }] = await all<{ made: string }>('SELECT created_at AS made FROM registrations WHERE event_id = ?1', eventId);
        const since = new Date(Date.parse(`${made.slice(0, 19).replace(' ', 'T')}Z`) + (when === 'after' ? 1000 : -1000)).toISOString().slice(0, 19).replace('T', ' ');
        await run("UPDATE people SET active = 1, identity_state = 'active', auth_disabled_at = NULL, provisional_source = NULL WHERE id = ?1", id);
        await withDb((db) => ownAddress(db, id, email, since));
      };
      const joins = (id: number, campus: number) => run("INSERT INTO campus_memberships (campus_id, person_id, role, active) VALUES (?1, ?2, 'member', 1) ON CONFLICT (campus_id, person_id) DO UPDATE SET active = 1", campus, id);
      /** What an account reaches through a registration for this event, in the selected campus. */
      async function reaches(id: number, email: string, eventId: number, campus: string) {
        const [registration] = await registrations(eventId);
        const [{ starts_at: starts }] = await all<{ starts_at: string }>('SELECT starts_at FROM reg_events WHERE id = ?1', eventId);
        const as = { cookie: `${(await session(id, email)).cookie}; ${CAMPUS_COOKIE}=${campus}` };
        const read = async (path: string) => { const page = await get(path, as); expect(page.status).toBe(200); return page.text(); };
        const title = `Guest Night ${eventId}`;
        const prayed = await post('/en/my/prayer', form([['tab', 'events'], ['_action', 'post'], ['scope', 'event'], ['reg_event_id', String(eventId)], ['body', `New request ${id}`]]), as);
        return {
          list: (await read('/en/my/events')).includes(`/en/my/events/${registration.id}"`),
          page: (await get(`/en/my/events/${registration.id}`, as)).status === 200,
          home: (await read('/en/my')).includes(title),
          calendar: (await read(`/en/my/calendar?month=${starts.slice(0, 7)}`)).includes(title),
          prayers: (await read('/en/my/prayer?tab=events')).includes(`${PRAYER} ${eventId}`),
          choice: (await read('/en/my/prayer')).includes(`<option value="${eventId}"`),
          prayed: (prayed.headers.get('location') ?? '').includes('ok=posted'),
        };
      }
      const each = (value: boolean) => ({ list: value, page: value, home: value, calendar: value, prayers: value, choice: value, prayed: value });
      const eventWithPrayer = async (campus: number) => {
        const eventId = await newEvent({ campus });
        await run('UPDATE reg_event_i18n SET title = ?2 WHERE event_id = ?1', eventId, `Guest Night ${eventId}`);
        await run("INSERT INTO prayer_items (author_person_id, scope, reg_event_id, body, status, campus_id) VALUES (1, 'event', ?1, ?2, 'approved', ?3)", eventId, `${PRAYER} ${eventId}`, campus);
        return eventId;
      };
      const register = async (eventId: number, email: string, campus: string) => {
        const visitor = new Visitor();
        const location = await visitor.enter(await codeOf(await visitor.begin(eventId, { email, campus, family: ['Kid One'] })));
        expect(location).toMatch(MANAGE);
        return { visitor, location };
      };
      const worksByLink = async (location: string, campus: string) => {
        const manage = (action: string) => post(`/api/register/manage?campus=${campus}`, JSON.stringify({ token: tokenOf(location), locale: 'en', action }), { 'content-type': 'application/json' });
        const view = await manage('view'); expect(view.status).toBe(200); expect(await view.text()).toContain('Kid One');
        expect((await manage('cancel_all')).status).toBe(200);
      };

      it.each([['main', 1], ['north', 7]] as const)('show nothing to the known person who gets an account later, and the private link works (%s)', async (slug, campus) => {
        await northCampus();
        const email = address('later'); const id = await staffAdds(email); await joins(id, campus);
        const eventId = await eventWithPrayer(campus);
        const { location } = await register(eventId, email, slug);
        expect(await registrations(eventId)).toMatchObject([{ person_id: null, party_size: 2, status: 'confirmed' }]);
        await givesAccount(id, email, eventId, 'after');
        expect(await reaches(id, email, eventId, slug)).toEqual(each(false));
        await worksByLink(location, slug);
        expect(await registrations(eventId)).toMatchObject([{ person_id: null, status: 'cancelled' }]);
      });

      it('show nothing to the people of a household that has the address', async () => {
        const email = address('family'); const own = address('member'); const id = await makesAccount(own);
        await householdAddress(email); await run("INSERT INTO household_members (household_id, person_id, display_name) SELECT id, ?1, 'Abe Account' FROM households WHERE name = 'Shared Home' ORDER BY id DESC LIMIT 1", id);
        const eventId = await eventWithPrayer(1); await register(eventId, email, 'main');
        expect(await reaches(id, own, eventId, 'main')).toEqual(each(false));
      });

      it('show it to an account that had confirmed the address before, once it can sign in again', async () => {
        const email = address('again'); const id = await makesAccount(email); await deactivate(id);
        const eventId = await eventWithPrayer(1); await register(eventId, email, 'main');
        expect(await registrations(eventId)).toMatchObject([{ person_id: null }]);
        await joins(id, 1); await givesAccount(id, email, eventId, 'before');
        expect(await reaches(id, email, eventId, 'main')).toEqual(each(true));
      });

      it('show a new account its own registration in another campus, and keep the prayer there', async () => {
        await northCampus();
        const email = address('newnorth'); const eventId = await eventWithPrayer(7); const { visitor, location } = await register(eventId, email, 'north');
        expect(sessionOf(visitor)).toBe(true); const id = await person(email);
        expect(await registrations(eventId)).toMatchObject([{ person_id: id }]);
        expect(await reaches(id, email, eventId, 'north')).toEqual(each(true));
        expect(await all('SELECT campus_id FROM prayer_items WHERE author_person_id = ?1', id)).toEqual([{ campus_id: 7 }]);
        await worksByLink(location, 'north');
      });
    });

    describe('hint for staff', () => {
      const LIMITED = 9501; const VIEWER = 9502;
      const limited = () => session(LIMITED, 'limited.staff@example.test');
      const viewer = () => session(VIEWER, 'event.viewer@example.test');
      beforeEach(async () => {
        for (const [id, name, email, role] of [[LIMITED, 'Limited Staff', 'limited.staff@example.test', 'admin'], [VIEWER, 'Event Viewer', 'event.viewer@example.test', 'member']] as const) {
          await run(`INSERT INTO people (id, display_name, email, role, admin_areas) VALUES (?1, ?2, ?3, ?4, '') ON CONFLICT DO NOTHING`, id, name, email, role);
        }
        for (const table of ['people', 'campus_memberships']) await run(`UPDATE ${table} SET admin_areas = 'registration' WHERE ${table === 'people' ? 'id' : 'person_id'} = ?1`, LIMITED);
      });
      const register = async (email: string) => {
        const eventId = await newEvent(); const visitor = new Visitor();
        expect(await visitor.enter(await codeOf(await visitor.begin(eventId, { email })))).toMatch(MANAGE);
        await run("INSERT INTO reg_event_access (event_id, person_id, role) VALUES (?1, ?2, 'viewer')", eventId, VIEWER);
        return eventId;
      };

      it('names the profile for staff who may see People, in the list and in the panel, and for nobody else', async () => {
        const email = address('hint'); const id = await staffAdds(email); const eventId = await register(email);
        const [{ id: registration }] = await registrations(eventId);
        for (const who of [superAdmin, limited]) {
          for (const suffix of ['', `?view=person&reg=${registration}`]) {
            const shown = await hint(eventId, await who(), suffix);
            expect(shown?.text).toBe(`${HINT} Stan Known`);
            expect(shown?.html).toContain(`href="/admin/people/${id}"`);
          }
          expect((await get(`/admin/people/${id}`, await who())).status).toBe(200);
        }
        expect(await hint(eventId, await viewer())).toBeNull();
        expect(await hint(eventId, await viewer(), `?reg=${registration}`)).toBeNull();
        // It is worked out on the page: with another address it is gone.
        await run("UPDATE registrations SET email = 'else@example.test' WHERE event_id = ?1", eventId);
        expect(await hint(eventId, await superAdmin())).toBeNull();
      });

      it('goes away when the person is deleted or has another address', async () => {
        for (const change of ['deleted', 'replaced']) {
          const email = address('former'); const id = await staffAdds(email); const eventId = await register(email);
          expect((await hint(eventId, await superAdmin()))?.text).toBe(`${HINT} Stan Known`);
          if (change === 'deleted') await run("UPDATE people SET deleted_at = '2026-01-01 00:00:00' WHERE id = ?1", id);
          else {
            // As after a confirmed change of the address: the old one is ended, not deleted.
            await run('UPDATE person_contact_links SET ended_at = ?1 WHERE person_id = ?2', '2026-01-01 00:00:00', id);
            await run('UPDATE people SET email = ?1 WHERE id = ?2', address('newer'), id);
          }
          expect(await hint(eventId, await superAdmin()), change).toBeNull();
        }
      });

      it('says that a profile is deactivated, with the name only where People shows the profile', async () => {
        const email = address('off'); const id = await staffAdds(email); await deactivate(id); const eventId = await register(email);
        expect((await hint(eventId, await superAdmin()))?.text).toMatch(/^May be somebody you know (Stan Known · )?Deactivated profile$/);
        for (const who of [superAdmin, limited]) {
          const shown = (await hint(eventId, await who()))!;
          expect(shown.text).toContain('Deactivated profile');
          expect(shown.html.includes(`/admin/people/${id}"`)).toBe((await get(`/admin/people/${id}`, await who())).status === 200);
        }
        expect(await hint(eventId, await viewer())).toBeNull();
      });

      it('names no one for a hidden profile, and names the household', async () => {
        for (const prepare of [visitorCard, leaderAdds]) {
          const email = address('hidden'); await prepare(email); const eventId = await register(email);
          expect((await hint(eventId, await superAdmin()))?.text).toBe(HINT);
          expect(await hint(eventId, await viewer())).toBeNull();
        }
        const email = address('home'); await householdAddress(email, 'Lakeside Home');
        expect((await hint(await register(email), await limited()))?.text).toBe(`${HINT} Household: Lakeside Home`);
      });
    });

    if (postgres) {
      describe('paid events', () => {
        afterEach(() => { vi.unstubAllGlobals(); });

        it.each(known)('sends the guest to Stripe and confirms after the payment: an address that %s', async (_, prepare) => {
          const email = address('paid'); await prepare(email);
          for (const family of [undefined, ['Kid One', 'Kid Two']]) {
            const people = family ? 3 : 1; const stripe = stubStripe();
            await run('DELETE FROM email_log');
            const eventId = await newEvent({ price: 1500, capacity: 10 }); const before = await identities();
            const visitor = new Visitor(); const intentId = await visitor.begin(eventId, { email, family });
            expect(await visitor.enter(await codeOf(intentId))).toBe(stripe.sessions[0].url);
            expect(sessionOf(visitor)).toBe(false);
            expect(stripe.sessions).toHaveLength(1);
            expect(stripe.sessions[0]).toMatchObject({ amount_total: 1500 * people, sent: { customer_email: email } });
            expect(await registrations(eventId)).toMatchObject([{ person_id: null, name: 'Typed Name', email, status: 'pending', party_size: people }]);
            expect(await all('SELECT DISTINCT a.person_id FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id WHERE r.event_id = ?1', eventId)).toEqual([{ person_id: null }]);
            expect(await caseOf(intentId)).toEqual([{ state: 'dismissed', resolution: 'guest_registration' }]);
            expect(await mails(email)).toEqual(['identitySignupOtp']);

            await stripe.paid(0);
            await expect.poll(async () => (await registrations(eventId))[0].status, { timeout: 15_000 }).toBe('confirmed');
            await expect.poll(() => mails(email), { timeout: 15_000 }).toEqual(['identitySignupOtp', 'regConfirm']);
            expect(await registrations(eventId)).toMatchObject([{ person_id: null, party_size: people }]);
            expect(await identities()).toEqual(before);
          }
        });

        it.each(['a known', 'an unknown'])('holds one place and one payment when the same code of %s guest arrives twice, one after the other or together', async (who) => {
          const stripe = stubStripe();
          for (const together of [false, true]) {
            const email = address('paidtwice'); if (who === 'a known') await staffAdds(email);
            const eventId = await newEvent({ price: 1500, capacity: 1 }); const one = new Visitor(); const code = await codeOf(await one.begin(eventId, { email })); const two = new Visitor(one);
            const places = together ? await Promise.all([one.enter(code), two.enter(code)]) : [await one.enter(code), await two.enter(code)];
            expect(await registrations(eventId)).toHaveLength(1);
            expect(new Set(places.filter((place) => place !== '/en/identity/continue?error=waiting'))).toEqual(new Set([stripe.sessions.at(-1)!.url]));
          }
          expect(stripe.sessions).toHaveLength(2);
        });

        it('lets the guest go back from the page of Stripe and continue to the same payment', async () => {
          const email = address('back'); await staffAdds(email); const stripe = stubStripe();
          const eventId = await newEvent({ price: 1500, capacity: 1 }); const visitor = new Visitor(); const owners = await identities();
          await visitor.enter(await codeOf(await visitor.begin(eventId, { email })));
          const cancel = new URL(stripe.sessions[0].sent.cancel_url);
          const fields = hidden(await visitor.page(cancel.pathname + cancel.search), '/api/register/submit');
          const continued = await visitor.submit('/api/register/submit', form(fields));
          expect(continued.headers.get('location')).toBe(stripe.sessions[0].url); expect(sessionOf(visitor)).toBe(false);
          // Somebody else who is signed in on this device gets nothing attached.
          const other = await post('/api/register/submit', form(fields), await superAdmin());
          expect(other.headers.get('location')).toBe(stripe.sessions[0].url);
          expect(await registrations(eventId)).toMatchObject([{ person_id: null, status: 'pending' }]);
          expect(await identities()).toEqual(owners); expect(stripe.sessions).toHaveLength(1);
          // An unknown request, another event, and the payment of somebody with an account still need a sign-in.
          const wrong = (name: string, value: string) => visitor.submit('/api/register/submit', form(fields.map(([key, old]) => [key, key === name ? value : old])));
          expect((await wrong('checkoutRequestId', crypto.randomUUID())).headers.get('location')).toContain('/en/signin');
          expect((await wrong('event_id', String(await newEvent({ price: 1500 })))).headers.get('location')).toContain('/en/signin');
          await run('UPDATE registrations SET person_id = 1 WHERE event_id = ?1', eventId);
          expect((await wrong('locale', 'en')).headers.get('location')).toContain('/en/signin');
        });

        it('finishes with the same code after Stripe did not answer', async () => {
          const email = address('offline'); await staffAdds(email); const stripe = stubStripe(); stripe.answer = 'none';
          const eventId = await newEvent({ price: 1500 }); const visitor = new Visitor(); const code = await codeOf(await visitor.begin(eventId, { email }));
          expect(await visitor.enter(code)).toBe('/en/identity/continue?error=waiting');
          expect(await registrations(eventId)).toMatchObject([{ status: 'pending', person_id: null }]);
          stripe.answer = 'ok';
          expect(await visitor.enter(code)).toBe(stripe.sessions[0].url);
          expect(stripe.keys[0]).toBe(stripe.keys.at(-1));
          expect(await registrations(eventId)).toHaveLength(1);
        });

        it.each(['a known', 'an unknown'])('gives the place back and asks %s guest to contact the office when Stripe refuses', async (who) => {
          const email = address('refused'); if (who === 'a known') await staffAdds(email); const stripe = stubStripe(); stripe.answer = 'refused';
          const eventId = await newEvent({ price: 1500, capacity: 1 }); const visitor = new Visitor();
          expect(await visitor.enter(await codeOf(await visitor.begin(eventId, { email })))).toBe('/en/identity/continue?error=office');
          const page = await visitor.page('/en/identity/continue?error=office');
          expect(page).toContain(OFFICE); expect(page).not.toContain(INVALID); expect(page).not.toContain('name="code"');
          expect(await registrations(eventId)).toMatchObject([{ status: 'cancelled', person_id: who === 'a known' ? null : await person(email) }]);
        });

        it('asks a new guest to contact the office when Stripe refuses only the second try', async () => {
          const email = address('refusedlater'); const stripe = stubStripe(); stripe.answer = 'none';
          const eventId = await newEvent({ price: 1500 }); const visitor = new Visitor(); const code = await codeOf(await visitor.begin(eventId, { email })); const again = new Visitor(visitor);
          expect(await visitor.enter(code)).toBe('/en/identity/continue?error=waiting');
          stripe.answer = 'refused';
          expect(await again.enter(code)).toBe('/en/identity/continue?error=office');
        });

        it.each(['a known', 'an unknown'])('does not tell %s guest who holds the last place that the event is full, when the answer of the database was lost', async (who) => {
          const email = address('lost'); if (who === 'a known') await staffAdds(email); const stripe = stubStripe();
          const eventId = await newEvent({ price: 1500, capacity: 1 }); const visitor = new Visitor(); const intentId = await visitor.begin(eventId, { email }); const code = await codeOf(intentId);
          const sent = { campusId: 1, intentId, publicId: await challengeOf(intentId), code, appOrigin: ORIGIN }; let lost = false;
          await withDb(async (db) => {
            const loses = { supportsRowLocks: db.supportsRowLocks, prepare: db.prepare.bind(db), async batch(statements: never) {
              const answer = await db.batch(statements);
              if (!lost && (await registrations(eventId)).length) { lost = true; throw new Error('connection lost'); }
              return answer;
            } } as unknown as AppDb;
            expect((await completeRegistrationContinuation(loses, vars as never, sent)).status).toBe('waiting');
          });
          expect(lost).toBe(true); expect(stripe.sessions).toHaveLength(0);
          expect(await visitor.enter(code)).toBe(stripe.sessions[0].url);
          expect(await registrations(eventId)).toHaveLength(1);
        });

        it.each(['a known', 'an unknown'])('tells %s guest that the event is full, also with a waiting list', async (who) => {
          const stripe = stubStripe();
          for (const waitlist of [false, true]) {
            const email = address('paidfull'); if (who === 'a known') await staffAdds(email);
            const eventId = await newEvent({ price: 1500, capacity: 1, waitlist }); const visitor = new Visitor(); const code = await codeOf(await visitor.begin(eventId, { email }));
            await run(`INSERT INTO registrations (event_id, name, email, status, amount_cents, currency, submission_key, party_size)
              VALUES (?1, 'Quick Guest', 'quick@example.test', 'confirmed', 1500, 'usd', ?2, 1)`, eventId, crypto.randomUUID());
            expect(await visitor.enter(code)).toBe(`/en/register/${eventId}?error=full`);
            expect(await registrations(eventId)).toHaveLength(1);
          }
          expect(stripe.sessions).toHaveLength(0);
        });

        it.each(['a known', 'an unknown'])('shows %s guest no success page for a paid registration that was cancelled', async (who) => {
          const email = address('paidgone'); if (who === 'a known') await staffAdds(email); const stripe = stubStripe();
          const eventId = await newEvent({ price: 1500 }); const visitor = new Visitor(); const code = await codeOf(await visitor.begin(eventId, { email })); const again = new Visitor(visitor);
          expect(await visitor.enter(code)).toBe(stripe.sessions[0].url);
          await run("UPDATE registrations SET status = 'cancelled' WHERE event_id = ?1", eventId);
          expect(await again.enter(code)).toBe(`/en/register/${eventId}?error=cancelled`);
          expect(stripe.sessions).toHaveLength(1); expect(await registrations(eventId)).toHaveLength(1);
        });

        describe('a registration that staff cancel while the guest is on the page of Stripe', () => {
          const paying = async (stripe: ReturnType<typeof stubStripe>, capacity = 1) => {
            const email = address('paying'); await staffAdds(email); const eventId = await newEvent({ price: 1500, capacity }); const visitor = new Visitor();
            expect(await visitor.enter(await codeOf(await visitor.begin(eventId, { email, family: capacity > 1 ? ['Kid One'] : undefined })))).toBe(stripe.sessions.at(-1)!.url);
            const [{ id }] = await registrations(eventId);
            const cancel = async () => (await post(`/admin/registration/${eventId}`, form([['action', 'cancel'], ['registration_id', String(id)]]), await superAdmin()));
            return { email, eventId, id, cancel };
          };
          const page = async (path: string, as = superAdmin()) => (await get(path, await as)).text();
          const notice = (html: string) => /<section[^>]*data-paid-no-place[\s\S]*?<\/section>/.exec(html)?.[0] ?? null;

          it('closes the page first, and leaves the registration alone when it was paid or Stripe does not answer', async () => {
            const stripe = stubStripe(); const one = await paying(stripe);
            stripe.answer = 'none'; expect(await (await one.cancel()).text()).toContain('Stripe');
            expect(await registrations(one.eventId)).toMatchObject([{ status: 'pending' }]);
            stripe.answer = 'ok'; await one.cancel();
            expect(stripe.closed).toEqual([stripe.sessions[0].id]); expect(await registrations(one.eventId)).toMatchObject([{ status: 'cancelled' }]);
            const two = await paying(stripe); Object.assign(stripe.sessions[1], { status: 'complete', payment_status: 'paid' }); await two.cancel();
            expect(await registrations(two.eventId)).toMatchObject([{ status: 'pending' }]);
            await stripe.paid(1); await expect.poll(async () => (await registrations(two.eventId))[0].status, { timeout: 15_000 }).toBe('confirmed');
          });

          it('gets its place back with its people when the payment arrives all the same and the place is free', async () => {
            const stripe = stubStripe(); const { email, eventId, cancel } = await paying(stripe, 2); await cancel();
            expect(await registrations(eventId)).toMatchObject([{ status: 'cancelled' }]); await stripe.paid(0);
            await expect.poll(async () => (await registrations(eventId))[0].status, { timeout: 15_000 }).toBe('confirmed');
            expect(await all('SELECT a.status FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id WHERE r.event_id = ?1', eventId)).toEqual([{ status: 'active' }, { status: 'active' }]);
            await expect.poll(async () => (await mails(email)).filter((kind) => kind === 'regConfirm'), { timeout: 15_000 }).toHaveLength(1);
            expect(notice(await page(`/admin/registration/${eventId}`))).toBeNull();
          });

          it('is shown as paid without a place to registration staff and to finance staff when the place is taken, until somebody decides', async () => {
            const stripe = stubStripe(); const { eventId, id, cancel } = await paying(stripe); await cancel();
            const panel = () => page(`/admin/registration/${eventId}?reg=${id}`); expect(await panel()).not.toContain('value="refund"');
            await run(`INSERT INTO registrations (event_id, name, email, status, amount_cents, currency, submission_key, party_size) VALUES (?1, 'Quick Guest', 'quick@example.test', 'confirmed', 1500, 'usd', ?2, 1)`, eventId, crypto.randomUUID());
            await stripe.paid(0); const places = [`/admin/registration/${eventId}`, '/admin/registration', '/admin/giving', '/admin/stripe-events'];
            await expect.poll(async () => (await all<{ pi: string | null }>('SELECT stripe_payment_intent_id AS pi FROM registrations WHERE id = ?1', id))[0].pi, { timeout: 15_000 }).not.toBeNull();
            expect((await registrations(eventId)).map((row) => row.status)).toEqual(['cancelled', 'confirmed']);
            for (const place of places) { const shown = notice(await page(place)); expect(shown, place).toContain(`data-registration="${id}"`); expect(shown, place).toContain('Typed Name'); expect(shown, place).toContain('$15.00'); expect(shown, place).toContain(`href="/admin/registration/${eventId}?reg=${id}`); }
            expect(await panel()).toContain('data-testid="paid-no-place"'); expect(await panel()).toContain('value="refund"');
            // Finance staff who may not open registrations see it in the ledger, without a link.
            await run("INSERT INTO people (id, display_name, email, role, finance) VALUES (9503, 'Finance Only', 'finance.only@example.test', 'member', 1) ON CONFLICT DO NOTHING");
            const ledger = notice(await page('/admin/giving', session(9503, 'finance.only@example.test'))); expect(ledger).toContain(`data-registration="${id}"`); expect(ledger).not.toContain('href=');
            await post(`/admin/registration/${eventId}`, form([['action', 'settle_payment'], ['registration_id', String(id)]]), await superAdmin());
            for (const place of places) expect(notice(await page(place)) ?? '', place).not.toContain(`data-registration="${id}"`);
          });
        });

        it.each(['expires', 'is refused'])('gives the place to the waiting list and tells the person when the payment page %s', async (what) => {
          const stripe = stubStripe(); const eventId = await newEvent({ capacity: 1, waitlist: true }); const email = address('leaves'); const waits = address('waits'); await staffAdds(email);
          for (const [id, label, price] of [[eventId * 10, 'Paid', 1500], [eventId * 10 + 1, 'Free', 0]] as const) {
            await run('INSERT INTO reg_ticket_types (id, event_id, price_cents, sort, active) VALUES (?1, ?2, ?3, 0, 1)', id, eventId, price); await run("INSERT INTO reg_ticket_type_i18n (ticket_type_id, locale, label) VALUES (?1, 'en', ?2)", id, label);
          }
          const first = new Visitor(); const code = await codeOf(await first.begin(eventId, { email, ticket: eventId * 10 }));
          stripe.answer = what === 'expires' ? 'ok' : 'none'; await first.enter(code);
          await withDb((db) => createRegistration(db, { eventId, personId: null, name: 'Wanda Waits', email: waits, status: 'confirmed', amountCents: 0, currency: 'usd', answers: [], attendees: [{ name: 'Wanda Waits', ticketTypeId: eventId * 10 + 1 }], submissionKey: crypto.randomUUID() }));
          const status = async () => Object.fromEntries((await registrations(eventId)).map((row) => [row.email, row.status])); expect(await status()).toEqual({ [email]: 'pending', [waits]: 'waitlist' });
          if (what === 'expires') await stripe.expired(0); else { stripe.answer = 'refused'; expect(await first.enter(code)).toBe('/en/identity/continue?error=office'); }
          await expect.poll(status, { timeout: 15_000 }).toEqual({ [email]: 'cancelled', [waits]: 'confirmed' });
          await expect.poll(async () => (await mails(waits)).filter((kind) => kind === 'regPromoted'), { timeout: 15_000 }).toHaveLength(1);
        });

        it('finishes a registration of another campus that an earlier version stored under the main campus and did not finish', async () => {
          await northCampus(); const email = address('interrupted'); const stripe = stubStripe(); stripe.answer = 'none';
          const eventId = await newEvent({ price: 1500, campus: 7, capacity: 1 }); const visitor = new Visitor(); const intentId = await visitor.begin(eventId, { email, campus: 'north' }); const code = await codeOf(intentId);
          // As the earlier version left it: the payment request is stored, under campus 1, and its number was not written back.
          const TABLE = 'identity_business_intent_receipts';
          await run(`ALTER TABLE ${TABLE} ADD CONSTRAINT test_interrupted CHECK (intent_id <> '${intentId}') NOT VALID`);
          expect(await visitor.enter(code)).toBe('/en/identity/continue?error=waiting');
          await run(`ALTER TABLE ${TABLE} DROP CONSTRAINT test_interrupted`);
          const ofEvent = '(SELECT id FROM registrations WHERE event_id = ?1)';
          for (const sql of [`UPDATE church_private.stripe_checkout_requests SET campus_id = 1 WHERE registration_id IN ${ofEvent}`, `UPDATE reg_attendees SET campus_id = 1 WHERE registration_id IN ${ofEvent}`, 'UPDATE registrations SET campus_id = 1 WHERE event_id = ?1']) await run(sql, eventId);
          expect(await all('SELECT registration_id FROM identity_registration_continuations WHERE intent_id = ?1', intentId)).toEqual([{ registration_id: null }]);
          await run("UPDATE identity_registration_continuations SET claim_expires_at = '2026-01-01 00:00:00' WHERE intent_id = ?1 AND claim_expires_at IS NOT NULL", intentId);
          stripe.answer = 'ok';
          expect(await visitor.enter(code)).toBe(stripe.sessions[0].url);
          expect(sessionOf(visitor)).toBe(true); expect(stripe.sessions).toHaveLength(1);
          expect(await registrations(eventId)).toMatchObject([{ status: 'pending', person_id: await person(email) }]);
        });

        it('stays in the campus of the event, and shows the hint', async () => {
          await northCampus(); const email = address('paidnorth'); await householdAddress(email, 'North Home', 7); const stripe = stubStripe();
          const eventId = await newEvent({ price: 1500, campus: 7 }); const visitor = new Visitor();
          expect(await visitor.enter(await codeOf(await visitor.begin(eventId, { email, campus: 'north', family: ['Kid One'] })))).toBe(stripe.sessions[0].url);
          expect(await all('SELECT DISTINCT r.campus_id AS r, a.campus_id AS a FROM registrations r JOIN reg_attendees a ON a.registration_id = r.id WHERE r.event_id = ?1', eventId)).toEqual([{ r: 7, a: 7 }]);
          expect((await hint(eventId, await superAdmin(), '?campus=north'))?.text).toBe(`${HINT} Household: North Home`);
          await stripe.paid(0);
          await expect.poll(() => all("SELECT campus_id FROM email_log WHERE lower(to_email) = ?1 AND kind = 'regConfirm'", email), { timeout: 15_000 }).toEqual([{ campus_id: 7 }]);
        });
      });

      describe('one-time gifts', () => {
        afterEach(() => { vi.unstubAllGlobals(); });
        const NOTE = 'This gift will not be on an annual giving statement by itself.';
        const fund = async (id: number, campus = 1) => {
          await run("INSERT INTO funds (id, fund_number, active, sort, campus_id, tax_deductible) VALUES (?1, ?3, 1, 1, ?2, true) ON CONFLICT DO NOTHING", id, campus, String(id));
          await run("INSERT INTO fund_i18n (fund_id, locale, name, campus_id) VALUES (?1, 'en', 'General', ?2) ON CONFLICT DO NOTHING", id, campus);
          return id;
        };
        const give = async (visitor: Visitor, fundId: number, email: string, locale = 'en') => {
          const fields = hidden(await visitor.page('/en/give'), '/api/identity/continuation/start').map(([name, value]): [string, string] => [name, name === 'locale' ? locale : value]);
          await visitor.submit('/api/identity/continuation/start', form([...fields, ['fund_id', String(fundId)], ['amount', '25'], ['frequency', 'once'], ['name', 'Typed Name'], ['email', email]]));
          const intentId = fields.find(([name]) => name === 'checkoutRequestId')![1].toLowerCase();
          return { intentId, code: await codeOf(intentId) };
        };
        const gifts = (fundId: number) => all('SELECT person_id, donor_name, donor_email, amount_cents, status, campus_id FROM gifts WHERE fund_id = ?1 ORDER BY id', fundId);

        it.each(known)('takes the gift without a person: an address that %s', async (_, prepare) => {
          const email = address('gift'); await prepare(email); const stripe = stubStripe(); const fundId = await fund(7800 + ++serial);
          const before = await identities(); const visitor = new Visitor(); const { intentId, code } = await give(visitor, fundId, email);
          expect(await visitor.enter(code)).toBe(stripe.sessions[0].url);
          expect(sessionOf(visitor)).toBe(false);
          expect(await caseOf(intentId)).toEqual([{ state: 'dismissed', resolution: 'guest_gift' }]);
          // Stripe's page says it before the donor pays, and the page after the payment says it again.
          const { sent } = stripe.sessions[0];
          expect(sent['custom_text[submit][message]']).toContain(NOTE);
          expect(sent).toMatchObject({ customer_email: email, 'payment_intent_data[receipt_email]': email, 'metadata[fund_id]': String(fundId), 'metadata[campus_id]': '1' });
          expect(Object.keys(sent).filter((name) => name.includes('[person_id]'))).toEqual([]);
          const thanks = await visitor.page(sent.success_url.replace(ORIGIN, ''));
          expect(thanks).toContain(NOTE); expect(thanks).not.toContain('under My giving');

          await stripe.paid(0);
          await expect.poll(() => gifts(fundId), { timeout: 15_000 })
            .toEqual([{ person_id: null, donor_name: 'Typed Name', donor_email: email, amount_cents: 2500, status: 'succeeded', campus_id: 1 }]);
          expect(await identities()).toEqual(before);
          expect(await count('SELECT count(*) AS n FROM stripe_customers WHERE customer_id IS NOT NULL AND person_id IN (SELECT id FROM people WHERE email = ?1)', email)).toBe(0);
        });

        it('keeps the gift out of every account and statement, and lets finance staff find it', async () => {
          const email = address('ledger'); const id = await staffAdds(email); const stripe = stubStripe(); const fundId = await fund(7800 + ++serial);
          const visitor = new Visitor(); await visitor.enter((await give(visitor, fundId, email)).code); await stripe.paid(0);
          await expect.poll(async () => (await gifts(fundId)).length, { timeout: 15_000 }).toBe(1);
          await run("INSERT INTO gifts (person_id, donor_name, fund_id, amount_cents, currency, method, status, received_on, livemode) VALUES (?1, NULL, ?2, 700, 'usd', 'cash', 'succeeded', '2026-01-02', true)", id, fundId);
          // The same person later signs in: their own gift is there, the one without a person is not.
          await run("UPDATE people SET identity_state = 'active', auth_disabled_at = NULL, provisional_source = NULL WHERE id = ?1", id);
          const mine = await (await get('/en/my/giving', await session(id, email))).text();
          expect(mine).toContain('$7.00'); expect(mine).not.toContain('$25.00');
          const ledger = async (query: string, as = superAdmin()) => (await get(`/admin/giving?fund=${fundId}${query}`, await as)).text();
          const every = await ledger(''); const only = await ledger('&donor=none');
          expect(every).toContain('$7.00'); expect(every).toContain('$25.00');
          const table = only.slice(only.indexOf('<tbody>'), only.indexOf('</tbody>'));
          expect(table).toContain('Typed Name'); expect(table).toContain('$25.00'); expect(table).not.toContain('$7.00');
          const csv = await (await get(`/admin/giving/export.csv?fund=${fundId}&donor=none`, await superAdmin())).text();
          expect(only).toMatch(new RegExp(`/admin/giving/export\\.csv\\?fund=${fundId}&(amp;|#38;)?donor=none"`));
          expect(csv).toContain('25.00'); expect(csv).not.toContain('7.00');
          expect(table).toContain(HINT); expect(table).toContain(`href="/admin/people/${id}"`);
          // Finance staff without access to People see the gift, but not the hint.
          await run("INSERT INTO people (id, display_name, email, role, finance) VALUES (9503, 'Finance Only', 'finance.only@example.test', 'member', 1) ON CONFLICT DO NOTHING");
          const finance = await ledger('&donor=none', session(9503, 'finance.only@example.test'));
          expect(finance).toContain('Typed Name'); expect(finance).not.toContain(HINT);
        });

        it('makes one payment page when the same code arrives twice, and finishes after Stripe did not answer', async () => {
          const email = address('gifttwice'); await staffAdds(email); const stripe = stubStripe(); const fundId = await fund(7800 + ++serial);
          const one = new Visitor(); const { code } = await give(one, fundId, email); const two = new Visitor(one); const three = new Visitor(one);
          stripe.answer = 'none';
          expect(await three.enter(code)).toBe('/en/identity/continue?error=waiting');
          stripe.answer = 'ok';
          const places = await Promise.all([one.enter(code), two.enter(code)]);
          expect(places).toEqual([stripe.sessions[0].url, stripe.sessions[0].url]);
          expect(stripe.sessions).toHaveLength(1); expect(new Set(stripe.keys).size).toBe(1);
        });

        it.each(['a known', 'an unknown'])('asks %s donor to contact the office when the answer of Stripe was lost and the fund got another name', async (who) => {
          const email = address('giftname'); if (who === 'a known') await staffAdds(email); const stripe = stubStripe(); const fundId = await fund(7800 + ++serial);
          const visitor = new Visitor(); const { code } = await give(visitor, fundId, email);
          stripe.answer = 'lost'; expect(await visitor.enter(code)).toBe('/en/identity/continue?error=waiting');
          stripe.answer = 'ok'; await run("UPDATE fund_i18n SET name = 'Renamed' WHERE fund_id = ?1", fundId);
          expect(await visitor.enter(code)).toBe('/en/identity/continue?error=office');
          const page = await visitor.page('/en/identity/continue?error=office'); expect(page).toContain(OFFICE); expect(page).not.toContain('name="code"');
          // There is only the first page, so the donor cannot pay twice.
          expect(stripe.sessions).toHaveLength(1);
        });

        it('finishes with the same code when only the answer of Stripe was lost', async () => {
          const email = address('giftlost'); await staffAdds(email); const stripe = stubStripe(); const visitor = new Visitor(); const { code } = await give(visitor, await fund(7800 + ++serial), email);
          for (const answer of ['lost', 'busy'] as const) { stripe.answer = answer; expect(await visitor.enter(code)).toBe('/en/identity/continue?error=waiting'); }
          stripe.answer = 'ok'; expect(await visitor.enter(code)).toBe(stripe.sessions[0].url); expect(stripe.sessions).toHaveLength(1);
        });

        it('writes the note in the language of the donor, also in a process that has not loaded it yet', async () => {
          const email = address('giftde'); await staffAdds(email); const stripe = stubStripe();
          const { intentId, code } = await give(new Visitor(), await fund(7800 + ++serial), email, 'de');
          const challenge = await challengeOf(intentId);
          expect(t('de', 'give.checkout.noStatement')).toContain(NOTE);
          expect(await withDb((db) => completeGivingContinuation(db, vars as never, { campusId: 1, intentId, publicId: challenge, code }))).toMatchObject({ status: 'redirect', guest: true });
          expect(stripe.sessions[0].sent['custom_text[submit][message]']).toContain('Spendenbescheinigung');
        });

        it('sends a gift that began as Portuguese to Stripe in Brazilian Portuguese, with its pages and texts', async () => {
          const email = address('giftpt'); await staffAdds(email); const stripe = stubStripe(); const fundId = await fund(7800 + ++serial);
          await run("INSERT INTO fund_i18n (fund_id, locale, name, campus_id) VALUES (?1, 'pt-BR', 'Ofertas', 1)", fundId);
          const { intentId, code } = await give(new Visitor(), fundId, email, 'pt'); const publicId = await challengeOf(intentId);
          await withBrazilian(async (db) => {
            expect(await completeGivingContinuation(db, vars as never, { campusId: 1, intentId, publicId, code })).toMatchObject({ status: 'redirect', guest: true });
          });
          const { sent } = stripe.sessions[0];
          expect(sent['custom_text[submit][message]']).toContain('em um extrato anual'); expect(JSON.stringify(sent)).toContain('Ofertas');
          expect(sent.success_url).toContain('/pt-BR/give/thanks?'); expect(sent.cancel_url).toContain('/pt-BR/give');
        });

        it('says that the code was right when Stripe refuses or the fund was closed', async () => {
          const email = address('giftoffice'); await staffAdds(email); const stripe = stubStripe(); const fundId = await fund(7800 + ++serial);
          for (const close of [false, true]) {
            stripe.answer = close ? 'ok' : 'refused';
            const visitor = new Visitor(); const { code } = await give(visitor, fundId, email);
            if (close) await run('UPDATE funds SET active = 0 WHERE id = ?1', fundId);
            expect(await visitor.enter(code)).toBe('/en/identity/continue?error=office');
            const page = await visitor.page('/en/identity/continue?error=office');
            expect(page).toContain(OFFICE); expect(page).not.toContain(INVALID); expect(page).not.toContain('name="code"');
          }
          expect(stripe.sessions).toHaveLength(0);
        });

        it('keeps the campus of the fund, and tells other donors nothing about statements', async () => {
          await northCampus(); const stripe = stubStripe(); const north = await fund(7800 + ++serial, 7);
          const email = address('giftnorth'); await householdAddress(email, 'North Home', 7);
          const visitor = new Visitor(); visitor.select('north'); await visitor.enter((await give(visitor, north, email)).code); await stripe.paid(0);
          await expect.poll(() => gifts(north), { timeout: 15_000 }).toMatchObject([{ person_id: null, campus_id: 7 }]);
          const fresh = new Visitor(); await fresh.enter((await give(fresh, await fund(7800 + ++serial), address('giftnew'))).code);
          expect(sessionOf(fresh)).toBe(true);
          expect(stripe.sessions[1].sent['custom_text[submit][message]']).toBeUndefined();
          expect(stripe.sessions[1].sent.success_url).not.toContain('statement');
        });
      });
    }
  });
}
