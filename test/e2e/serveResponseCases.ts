// Links in emails for a campus that the browser has not selected: accepting or declining a date
// in every state of the browser, and the other links that name their campus. Run against the built
// worker on D1 (test/e2e) and PostgreSQL (test/e2e-pg). Made-up data.
import { env } from 'cloudflare:test';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { createRespondToken } from '../../src/lib/auth';
import { beginSignin, beginSignup } from '../../src/lib/identityAccount';
import { CAMPUS_COOKIE } from '../../src/lib/campusDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { loadDict, t } from '../../src/lib/i18n';
import { SUPPORTED_LOCALES } from '../../src/lib/locales';
import { identityTrustedRequestContext } from '../../src/lib/identityAuth';
import { sendApplicationReceived, sendApplicationResult, sendDeclineNotice, sendServeInvite } from '../../src/lib/notify';
import { notifySession } from '../../src/lib/planningNotify';
import { sendPledgeConfirmation } from '../../src/lib/pledgeNotify';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

const HILL = 96;
const PLAIN = 97; // every feature is switched off here
const ID = 9_600; // team, position, service type and plan
const OTHER = 9_601; // another position of the same plan
const VERA = 9_601; // volunteer, only in the hill campus
const LENA = 9_602; // leads the team
const OWEN = 9_603; // has the other position
const NOAH = 9_604; // only in the main campus
const NINA = 9_605; // in no open campus
const DATE = '2031-05-04';

async function withDb<T>(run: (db: AppDb) => Promise<T>): Promise<T> {
  const opened = openDb(env as unknown as DbEnv);
  try {
    return await run(opened.db);
  } finally {
    await opened.end();
  }
}
const run = (...statements: string[]) => withDb(async (db) => {
  for (const sql of statements) await db.prepare(sql).run();
});
const rows = (sql: string) => withDb(async (db) => (await db.prepare(sql).all<Record<string, unknown>>()).results.map((row) => Object.values(row)));

const EMAILS: Record<number, string> = { 1: 'admin@example.com', 3: 'sarah.johnson@example.com', 5: 'mark.liu@example.com', [VERA]: 'vera.hill@example.test', [LENA]: 'lena.hill@example.test', [NOAH]: 'noah.main@example.test', [NINA]: 'nina.none@example.test' };
async function browser(person: number | null, campus: string | null): Promise<Record<string, string>> {
  const jwt = person && await mintSession((env as unknown as { SESSION_SECRET: string }).SESSION_SECRET, { id: person, email: EMAILS[person], sessionEpoch: 0 });
  const cookie = [jwt && `${SESSION_COOKIE}=${jwt}`, campus && `${CAMPUS_COOKIE}=${campus}`].filter(Boolean).join('; ');
  return cookie ? { cookie } : {};
}

const STATES: [string, number | null, string | null][] = [
  ['signed out, no campus selected', null, null],
  ['signed out, another campus selected', null, 'main'],
  ['signed out, a campus without features selected', null, 'response-plain'],
  ['signed out, All campuses left over', null, 'all'],
  ['signed out, an unknown campus', null, 'gone'],
  ['signed out, the campus of the date', null, 'response-hill'],
  ['the volunteer, no campus selected', VERA, null],
  ['the volunteer, a campus without access', VERA, 'main'],
  ['somebody else, no campus selected', 3, null],
  ['somebody else, a campus without access', 3, 'response-hill'],
  ['somebody else, All campuses left over', 3, 'all'],
  ['administrator, no campus selected', 1, null],
  ['administrator, All campuses', 1, 'all'],
  ['administrator, another campus', 1, 'main'],
];

const assignment = async () => Number((await rows(`SELECT id FROM roster_assignments WHERE plan_id = ${ID} AND person_id = ${VERA}`))[0][0]);
const status = async () => (await rows(`SELECT status, decline_reason FROM roster_assignments WHERE plan_id = ${ID} AND person_id = ${VERA}`))[0];
async function link(): Promise<string> {
  const id = await assignment();
  await run(`UPDATE roster_assignments SET status = 'U', decline_reason = NULL WHERE id = ${id}`);
  return `/respond/${(await withDb((db) => createRespondToken(db, VERA, id))).raw}`;
}
/** Used links of the volunteer. */
const used = async () => Number((await rows(`SELECT COUNT(*) AS n FROM tokens WHERE person_id = ${VERA} AND purpose = 'respond' AND used_at IS NOT NULL`))[0][0]);
const text = async (res: Response) => (await res.text()).replaceAll('&#39;', "'");
const keepsCampus = (res: Response) => expect(res.headers.get('set-cookie') ?? '').not.toContain(CAMPUS_COOKIE);

const campuses = async () => Number((await rows('SELECT COUNT(*) AS n FROM campuses'))[0][0]);

export function serveResponseCases() {
  let alone: [campuses: number, setting: boolean];
  beforeAll(async () => {
    alone = [await campuses(), (await text(await get('/admin/campuses', await browser(1, null)))).includes('value="refuse"')];
    await run(
    `INSERT INTO campuses (id, slug, name, active) VALUES (${HILL}, 'response-hill', 'Response Hill', 1), (${PLAIN}, 'response-plain', 'Response Plain', 1) ON CONFLICT (id) DO UPDATE SET active = 1`,
    `INSERT INTO campus_modules (campus_id, module_key, enabled) VALUES (${PLAIN}, 'serve', 0)`,
    `INSERT INTO people (id, home_campus_id, display_name, email, lang) VALUES (${VERA}, ${HILL}, 'Vera Hill', '${EMAILS[VERA]}', 'en'), (${LENA}, ${HILL}, 'Lena Hill', '${EMAILS[LENA]}', 'en'), (${OWEN}, ${HILL}, 'Owen Hill', 'owen.hill@example.test', 'en'), (${NOAH}, 1, 'Noah Main', '${EMAILS[NOAH]}', 'en'), (${NINA}, 1, 'Nina None', '${EMAILS[NINA]}', 'en')`,
    `UPDATE campus_memberships SET active = 0 WHERE person_id = ${NINA}`,
    `INSERT INTO teams (id, campus_id) VALUES (${ID}, ${HILL})`,
    `INSERT INTO team_i18n (team_id, campus_id, locale, name) VALUES (${ID}, ${HILL}, 'en', 'Hill Ushers')`,
    `INSERT INTO team_members (team_id, campus_id, person_id, is_leader) VALUES (${ID}, ${HILL}, ${VERA}, 0), (${ID}, ${HILL}, ${LENA}, 1), (${ID}, ${HILL}, ${OWEN}, 0)`,
    `INSERT INTO positions (id, campus_id, team_id) VALUES (${ID}, ${HILL}, ${ID}), (${OTHER}, ${HILL}, ${ID})`,
    `INSERT INTO position_i18n (position_id, campus_id, locale, name) VALUES (${ID}, ${HILL}, 'en', 'Door usher'), (${OTHER}, ${HILL}, 'en', 'Balcony usher')`,
    `INSERT INTO service_types (id, campus_id, start_time) VALUES (${ID}, ${HILL}, '10:15')`,
    `INSERT INTO service_type_i18n (service_type_id, campus_id, locale, name) VALUES (${ID}, ${HILL}, 'en', 'Hill Morning')`,
    `INSERT INTO plans (id, campus_id, service_type_id, plan_date) VALUES (${ID}, ${HILL}, ${ID}, '${DATE}')`,
    `INSERT INTO plan_positions (campus_id, plan_id, position_id, needed) VALUES (${HILL}, ${ID}, ${ID}, 1), (${HILL}, ${ID}, ${OTHER}, 1)`,
    `INSERT INTO roster_assignments (campus_id, plan_id, position_id, person_id, status) VALUES (${HILL}, ${ID}, ${ID}, ${VERA}, 'U'), (${HILL}, ${ID}, ${OTHER}, ${OWEN}, 'U')`,
    );
  });
  // The files share one PostgreSQL database, and others expect a single open campus.
  afterAll(() => run(`UPDATE campuses SET active = 0 WHERE id IN (${HILL}, ${PLAIN})`));

  describe('the link to accept or decline a date', () => {
    it.each(STATES)('%s: opens, and answers only this date', async (_name, person, campus) => {
      const headers = await browser(person, campus);
      const before = await used();
      const path = await link();
      for (let times = 0; times < 2; times++) {
        const page = await get(path, headers);
        keepsCampus(page);
        expect(page.status).toBe(200);
        const html = await text(page);
        for (const shown of ['Door usher', 'Hill Morning', '10:15', 'value="accept"', 'value="decline"']) expect(html).toContain(shown);
        for (const hidden of ['Balcony usher', 'Owen Hill', 'Lena Hill', 'Hill Ushers', 'vera.hill@']) expect(html).not.toContain(hidden);
      }
      expect([await status(), await used()]).toEqual([['U', null], before]); // opening answers nothing

      const accepted = await post(path, 'action=accept', headers);
      keepsCampus(accepted);
      const answer = await text(accepted);
      expect(answer).toContain(t('en', 'respond.accepted'));
      // The buttons lead to the campus of the date, but not somebody else.
      const someoneElse = person === 1 || (person === 3 && campus === null);
      expect(answer.includes('href="/en/my?campus=response-hill"')).toBe(!someoneElse);
      expect([await status(), await used()]).toEqual([['C', null], before + 1]);
      for (const again of [await get(path, headers), await post(path, 'action=decline', headers)]) expect(await text(again)).toContain(t('en', 'respond.invalid'));
      expect(await status()).toEqual(['C', null]);

      const notices = `SELECT campus_id, to_email FROM email_log WHERE kind = 'decline' AND detail LIKE '%Door usher'`;
      const sent = (await rows(notices)).length;
      const declined = await post(await link(), 'action=decline&reason=Away', headers);
      keepsCampus(declined);
      expect(await text(declined)).toContain(t('en', 'respond.declined'));
      expect(await status()).toEqual(['D', 'Away']);
      const now = await rows(notices);
      expect(now.length).toBe(sent + 1);
      for (const row of now) expect(row).toEqual([HILL, EMAILS[LENA]]);
      expect(await rows(`SELECT status FROM roster_assignments WHERE plan_id = ${ID} AND person_id = ${OWEN}`)).toEqual([['U']]);
    });
    it('a changed, expired or foreign link answers nothing', async () => {
      const path = await link();
      const before = await used();
      const invalid = async (address: string) => {
        for (const res of [await get(address), await post(address, 'action=accept')]) {
          expect(res.status).toBe(200);
          const html = await text(res);
          expect(html).toContain(t('en', 'respond.invalid'));
          for (const hidden of ['Door usher', 'Hill Morning']) expect(html).not.toContain(hidden);
        }
        expect([await status(), await used()]).toEqual([['U', null], before]);
      };
      await invalid(`${path.slice(0, -1)}${path.endsWith('A') ? 'B' : 'A'}`);
      // A token for the date of another person, as only a fault in the data could make it.
      const foreign = Number((await rows(`SELECT id FROM roster_assignments WHERE plan_id = ${ID} AND person_id = ${OWEN}`))[0][0]);
      await invalid(`/respond/${(await withDb((db) => createRespondToken(db, VERA, foreign))).raw}`);
      await run(`UPDATE tokens SET expires_at = '2020-01-01 00:00:00' WHERE person_id = ${VERA} AND used_at IS NULL`);
      await invalid(path);
      const wrong = await link();
      expect(await text(await post(wrong, 'action=maybe'))).toContain(t('en', 'respond.invalid'));
      expect(await used()).toBe(before); // and the link still works:
      expect(await text(await get(wrong))).toContain('Door usher');
      // A closed campus takes no answers, and the link is not used up.
      await run(`UPDATE campuses SET active = 0 WHERE id = ${HILL}`);
      try {
        await invalid(wrong);
      } finally {
        await run(`UPDATE campuses SET active = 1 WHERE id = ${HILL}`);
      }
      expect(await text(await get(wrong))).toContain('Door usher');
    });
  });

  describe('other links in emails', () => {
    /** The link in the message that `send` writes. */
    async function mailed(send: (db: AppDb) => Promise<unknown>): Promise<string> {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await withDb(send);
        const message = log.mock.calls.map(([line]) => String(line)).find((line) => line.startsWith('[email dev-log]')) ?? '';
        return new URL(/https:\/\/church\.example\/\S+/.exec(message)![0]).href.slice('https://church.example'.length);
      } finally {
        log.mockRestore();
      }
    }
    const MAIL = { EMAIL_DEV_LOG: '1', APP_ORIGIN: 'https://church.example' };
    const own = (path: string) => `${path}${path.includes('?') ? '&' : '?'}campus=response-hill`;

    it('an invitation opens the team in its campus, through every step of the form', async () => {
      const path = await mailed((db) => sendServeInvite(MAIL, db, { personId: VERA, teamId: ID, invitedByEmail: 'x@example.test' }));
      expect(path).toBe(own(`/en/serve/apply?team=${ID}`));
      for (const [person, campus] of [[null, null], [null, 'main'], [3, null], [VERA, 'main'], [1, 'all']] as const) {
        const page = await get(path, await browser(person, campus));
        keepsCampus(page);
        const html = await text(page);
        expect(html).toContain('Hill Ushers');
        expect(html).toContain('href="/en/serve/apply?campus=response-hill"'); // another team
      }
      expect(await text(await get(own('/en/serve/apply')))).toContain('name="campus" value="response-hill"');
      // Mark of the seed has a verified address and belongs to both campuses now.
      await run(`INSERT INTO campus_memberships (campus_id, person_id, active) VALUES (${HILL}, 5, 1)`);
      const intent = crypto.randomUUID();
      const sent = await post(path, `action=begin&intent_id=${intent}&team_id=${ID}`, await browser(5, 'main'));
      expect([sent.status, sent.headers.get('location')]).toEqual([303, own('/en/serve/apply?sent=1')]);
      expect(await rows(`SELECT campus_id FROM team_applications WHERE team_id = ${ID} AND person_id = 5`)).toEqual([[HILL]]);
    });

    it('a leader who belongs to both campuses reaches the plan and the team, and stays there after a change', async () => {
      await run(`INSERT INTO campus_memberships (campus_id, person_id, active) VALUES (1, ${LENA}, 1) ON CONFLICT (campus_id, person_id) DO UPDATE SET active = 1`);
      const headers = await browser(LENA, 'main');
      const plan = await mailed(async (db) => sendDeclineNotice(MAIL, db, await assignment(), 'Away'));
      expect(plan).toBe(own(`/en/serve/plans/${ID}`));
      expect(await text(await get(plan, headers))).toContain('Door usher');
      const saved = await post(plan, `_action=setNeed&position_id=${ID}&needed=2`, headers);
      expect([saved.status, saved.headers.get('location')]).toEqual([303, plan]);
      const [[application]] = await rows(`SELECT id FROM team_applications WHERE team_id = ${ID}`);
      const team = await mailed((db) => sendApplicationReceived(MAIL, db, Number(application)));
      expect(team).toBe(own(`/en/serve/teams/${ID}`));
      expect(await text(await get(team, headers))).toContain('Hill Ushers');
      const result = await mailed((db) => sendApplicationResult(MAIL, db, Number(application), false));
      expect(result).toBe(own('/zh/my')); // Mark reads Chinese
      expect(await text(await get(result, await browser(5, 'main')))).toContain('Hill Ushers');
      // Pages send through the database of one campus.
      const scoped = (send: typeof sendApplicationReceived) => mailed((db) => send(MAIL, scopeDatabase(db, HILL), Number(application)));
      expect(await scoped(sendApplicationReceived)).toBe(team);
      expect(await scoped((mail, db, id) => sendApplicationResult(mail, db, id, true))).toBe(own('/zh/my'));
      // The page of a closed campus opens for nobody, so the link leaves it out.
      await run(`UPDATE campuses SET active = 0 WHERE id = ${HILL}`);
      try {
        const closed = await mailed((db) => sendApplicationResult(MAIL, db, Number(application), false));
        expect(closed).toBe('/zh/my');
        expect((await get(closed, await browser(5, null))).status).toBe(200);
      } finally {
        await run(`UPDATE campuses SET active = 1 WHERE id = ${HILL}`);
      }
      const refused = await post(team, '_action=addMember&person_id=999999', headers);
      expect([refused.status, refused.headers.get('location')]).toEqual([303, own(`/en/serve/teams/${ID}?added=0`)]);
    });

    it('a pledge confirmation opens the campaign in its campus', async () => {
      await run(
        `INSERT INTO pledge_campaigns (id, campus_id, slug, status, giving_start, giving_end) VALUES (${ID}, ${HILL}, 'hill-roof', 'published', '2031-01-01', '2031-12-31')`,
        `INSERT INTO pledge_campaign_i18n (campaign_id, campus_id, locale, title) VALUES (${ID}, ${HILL}, 'en', 'Hill Roof')`,
        `INSERT INTO pledges (id, campus_id, campaign_id, code, idempotency_key, pledge_type, name, email, mode, frequency, interval_months, duration_months, gift_count, total_cents, installment_cents, final_cents, start_date, end_date, giving_method, signer_name, consent, source, locale, email_status)
         SELECT ${ID}, ${HILL}, ${ID}, 'HLLLKWRT', 'a0000000-0000-4000-8000-000000009600', 'initial', 'Vera Hill', 'vera.hill@example.test', mode, frequency, interval_months, duration_months, gift_count, total_cents, installment_cents, final_cents, start_date, end_date, giving_method, 'Vera Hill', consent, source, 'en', email_status FROM pledges WHERE id = 1`,
      );
      const path = await mailed((db) => sendPledgeConfirmation(MAIL, db, ID, ''));
      expect(path).toBe(own('/en/pledge/hill-roof'));
      for (const [person, campus] of [[null, null], [3, 'main'], [VERA, 'main']] as const) expect(await text(await get(path, await browser(person, campus)))).toContain('Hill Roof');
    });

    it('a planning notice opens the event in its campus', async () => {
      await run(
        `INSERT INTO campus_memberships (campus_id, person_id, active) VALUES (1, ${VERA}, 1) ON CONFLICT (campus_id, person_id) DO UPDATE SET active = 1`,
        `INSERT INTO planning_events (id, campus_id, title_en, event_date, start_time, status) VALUES (${ID}, ${HILL}, 'Hill Festival', '${DATE}', '10:00', 'published')`,
        `INSERT INTO planning_sessions (id, campus_id, event_id, title_en, session_date, start_time, end_time, status) VALUES (${ID}, ${HILL}, ${ID}, 'Hill Rehearsal', '${DATE}', '08:00', '09:00', 'scheduled')`,
        `INSERT INTO planning_session_people (campus_id, session_id, person_id) VALUES (${HILL}, ${ID}, ${VERA})`,
      );
      const path = await mailed((db) => notifySession(MAIL, db, ID, 'publish'));
      expect(path).toBe(own(`/en/planning/${ID}`));
      expect(await text(await get(path, await browser(VERA, 'main')))).toContain('Hill Festival');
    });

    it('a sign-in link and a calendar address work while somebody else is signed in', async () => {
      await run(`UPDATE people SET calendar_token = 'hillfeed000000000000000000000000' WHERE id = ${VERA}`);
      const other = await browser(3, null);
      const feed = await get(own('/cal/hillfeed000000000000000000000000.ics'), other);
      expect([feed.status, (await feed.text()).includes('Hill Morning')]).toEqual([200, true]);
      const begun = await withDb((db) => beginSignin(db, env as never, {
        campusId: HILL, email: EMAILS[5], source: 'web', requestContext: identityTrustedRequestContext(new Headers({ 'CF-Connecting-IP': '203.0.113.96' }), 'serve-response'),
      }));
      const { publicId, token } = (begun as unknown as { delivery: { publicId: string; token: string } }).delivery;
      const path = own(`/auth/${publicId}.${token}`);
      expect(await text(await get(path, other))).toContain(t('en', 'auth.confirm.title'));
      const signedIn = await post(path, '', other);
      expect([signedIn.status, signedIn.headers.get('location')]).toEqual([303, own('/zh/my/opportunities')]);
      expect(signedIn.headers.get('set-cookie')).toContain(`${SESSION_COOKIE}=`);
    });

    it.each([
      ['signed out, another campus selected', null, 'main'],
      ['signed out, no campus selected', null, null],
      ['somebody else is signed in', 3, null],
    ] as const)('sign-up ends on a page of its campus: %s', async (name, person, campus) => {
      const email = `new.member.${name.length}@example.test`;
      const begun = await withDb((db) => beginSignup(db, env as never, {
        campusId: HILL, email, displayName: 'New Member', source: 'web', requestContext: identityTrustedRequestContext(new Headers({ 'CF-Connecting-IP': '203.0.113.97' }), `sign-up-${name.length}`),
      }));
      const form = new URLSearchParams({ action: 'verify', operation_id: begun.public.operationId, public_id: begun.delivery.publicId, code: begun.delivery.code });
      const done = await post(own('/en/signup'), form.toString(), await browser(person, campus));
      keepsCampus(done);
      expect([done.status, done.headers.get('location')]).toEqual([303, own('/en/my/opportunities')]);
      const session = new RegExp(`${SESSION_COOKIE}=[^;]+`).exec(done.headers.get('set-cookie') ?? '')![0];
      const cookie = [session, campus && `${CAMPUS_COOKIE}=${campus}`].filter(Boolean).join('; ');
      const landed = await get(own('/en/my/opportunities'), { cookie });
      await landed.text();
      expect(landed.status).toBe(200);
    });

    it('the links between sign-in, sign-up and account recovery keep the campus', async () => {
      const links = async (path: string, headers = {}) => [...(await text(await get(path, headers))).matchAll(/href="(\/en\/(?:signin|signup|recover)[^"]*)" class="font-semibold/g)].map(([, href]) => href);
      const away = await browser(null, 'main');
      expect(await links(own('/en/signin'), away)).toEqual([own('/en/signup'), own('/en/recover')]);
      expect(await links(own('/en/signup'), away)).toEqual([own('/en/signin')]);
      expect(await links('/en/signin', away)).toEqual(['/en/signup', '/en/recover']);
      // A link to a page behind the sign-in leads there first.
      const first = await get(own('/en/my'), away);
      expect([first.status, first.headers.get('location')]).toEqual([303, own(`/en/signin?next=${encodeURIComponent(own('/en/my'))}`)]);
      expect(await links(first.headers.get('location')!, away)).toEqual([own('/en/signup'), own('/en/recover')]);
      expect((await get('/en/my', away)).headers.get('location')).toBe(`/en/signin?next=${encodeURIComponent('/en/my')}`);
      const other = await browser(3, null);
      expect(await links(own('/en/signin'), other)).toEqual([own('/en/signup'), own('/en/recover')]);
      for (const headers of [away, other]) {
        const recovery = new URLSearchParams({ action: 'begin', account_email: 'nobody@example.test', reachable_email: `reach.${headers === away ? 'a' : 'b'}@example.test` });
        const started = await post(own('/en/recover'), recovery.toString(), headers);
        keepsCampus(started);
        expect([started.status, (await text(started)).includes('name="code"')]).toEqual([200, true]);
      }
      expect(await rows(`SELECT DISTINCT campus_id FROM identity_account_operations WHERE kind = 'recovery'`)).toEqual([[HILL]]);
      for (const path of ['/en/recover/x', '/en/recovery', '/en/settings/security']) {
        const res = await get(own(path), other);
        await res.text();
        expect([path, res.status]).toEqual([path, 403]);
      }
    });

    it('a member without access applies like somebody who is signed out', async () => {
      const form = new URLSearchParams({ action: 'begin', intent_id: crypto.randomUUID(), team_id: String(ID), name: 'New Helper', email: 'new.helper@example.test' });
      const res = await post(own('/en/serve/apply'), form.toString(), await browser(3, null));
      expect([res.status, (await res.text()).includes('name="code"')]).toEqual([200, true]);
      expect(await rows(`SELECT id FROM team_applications WHERE team_id = ${ID} AND person_id = 3`)).toEqual([]);
    });

    it('a link that needs no session is not refused because of who is signed in', async () => {
      const code = '0a0a0a0a-0a0a-0a0a-0a0a-0a0a0a0a0a0a.aaaaaaaaaaaaaaaaaaaaaaaa';
      const statuses = async (person: number | null, campus: string | null, paths: string[]) => Promise.all(paths.map(async (path) => {
        const res = await get(path, await browser(person, campus));
        keepsCampus(res);
        await res.text();
        return [path, res.status];
      }));
      const named = [`/auth/${code}`, `/auth/invite/${code}`, '/cal/unknown.ics', '/en/register/manage', '/api/register/manage', '/register/qr/1/X.png', '/en/serve/apply', '/en/signin', '/en/signup', '/en/recover', '/en/pledge/hill-roof'].map(own);
      const coded = ['/attendance/unknown', '/en/recovery-veto/unknown', '/respond/unknown'];
      const signedOut = await statuses(null, null, [...named, ...coded]);
      for (const [, status] of signedOut) expect([200, 404]).toContain(status);
      expect(await statuses(3, null, [...named, ...coded])).toEqual(signedOut);
      expect(await statuses(3, 'all', [...named, ...coded])).toEqual(signedOut);
      // Every other page still refuses, and a campus that does not exist opens nothing.
      for (const path of [own('/en/my'), own('/en'), own(`/en/serve/teams/${ID}`), own('/en/events')]) expect((await get(path, await browser(3, null))).status).toBe(403);
      expect((await get('/en/serve/apply', await browser(3, 'response-hill'))).status).toBe(403);
      expect((await get('/en/serve/apply?campus=gone', await browser(3, null))).status).toBe(403);
      expect((await get('/en/serve/apply?campus=gone')).status).toBe(404);
    });
  });

  describe('the choice of the church for links of a campus without access', () => {
    const KEY = 'campus.email_links';
    const HTML = { accept: 'text/html,application/xhtml+xml' };
    const own = (path: string) => `${path}?campus=response-hill`;
    const NAMED = ['/auth/0a0a0a0a-0a0a-0a0a-0a0a-0a0a0a0a0a0a.aaaaaaaaaaaaaaaaaaaaaaaa', '/auth/invite/0a0a0a0a-0a0a-0a0a-0a0a-0a0a0a0a0a0a.aaaaaaaaaaaaaaaaaaaaaaaa', '/cal/unknown.ics', '/en/register/manage', '/api/register/manage', '/register/qr/1/X.png', '/en/serve/apply', '/en/signin', '/en/signup', '/en/recover', '/en/pledge/hill-roof'];
    const CODED = ['/attendance/unknown', '/en/recovery-veto/unknown', '/respond/unknown'];
    const choose = (value: string | null) => run(`DELETE FROM settings WHERE key = '${KEY}'`, ...(value === null ? [] : [`INSERT INTO settings (key, value) VALUES ('${KEY}', '${value}')`]));
    const stored = async () => (await rows(`SELECT value FROM settings WHERE key = '${KEY}'`)).flat();
    const status = async (path: string, headers: Record<string, string>) => {
      const res = await get(path, headers);
      keepsCampus(res);
      await res.text();
      return [path, res.status];
    };
    const all = (paths: string[], headers: Record<string, string>) => Promise.all(paths.map((path) => status(path, headers)));
    afterEach(() => choose(null));

    it('a missing or unknown choice opens them', async () => {
      const signedOut = await all(NAMED.map(own), {});
      for (const value of [null, '', 'never', 'open']) {
        await choose(value);
        expect(await all(NAMED.map(own), await browser(NOAH, null))).toEqual(signedOut);
      }
    });

    it.each([null, 'main', 'response-hill', 'all', 'gone'])('refused with a reason and a way out, remembered campus: %s', async (campus) => {
      await choose('refuse');
      const headers = { ...await browser(NOAH, campus), ...HTML };
      for (const path of NAMED) {
        for (const res of [await get(own(path), headers), await post(own(path), 'action=begin', headers)]) {
          expect([path, res.status, res.headers.get('cache-control'), res.headers.get('referrer-policy')]).toEqual([path, 403, 'no-store', 'strict-origin']);
          expect(res.headers.get('set-cookie')).toBeNull();
          const html = await text(res);
          for (const shown of [t('en', 'campusLink.title'), t('en', 'campusLink.body'), 'action="/signout"', 'name="campus" value="main"']) expect(html).toContain(shown);
          for (const hidden of ['Response Hill', 'response-hill', 'Noah', 'noah.main@', path]) expect(html).not.toContain(hidden);
        }
      }
      // A program that does not show pages gets one word.
      const plain = await get(own('/cal/unknown.ics'), await browser(NOAH, campus));
      expect([plain.status, plain.headers.get('content-type'), await plain.text()]).toEqual([403, 'text/plain; charset=utf-8', 'Forbidden']);
      // These always open.
      expect((await all(CODED, headers)).map(([, code]) => code)).not.toContain(403);
      expect(await text(await get(await link(), headers))).toContain('Door usher');
    });

    it('nothing is sent or saved by a refused form', async () => {
      await choose('refuse');
      const counts = () => rows('SELECT (SELECT COUNT(*) FROM identity_account_operations) AS a, (SELECT COUNT(*) FROM identity_challenges) AS b, (SELECT COUNT(*) FROM team_applications) AS c');
      const before = await counts();
      const form = new URLSearchParams({ action: 'begin', first_name: 'New', email: EMAILS[VERA], account_email: EMAILS[VERA], reachable_email: 'x@example.test', name: 'New', team_id: String(ID), intent_id: crypto.randomUUID() }).toString();
      for (const path of ['/en/signin', '/en/signup', '/en/recover', '/en/serve/apply']) expect((await post(own(path), form, await browser(NOAH, null))).status).toBe(403);
      expect(await counts()).toEqual(before);
    });

    it('nobody who is signed out is refused, nor somebody with access', async () => {
      const states = async () => {
        const seen = [];
        for (const [person, campus] of [[null, null], [null, 'main'], [null, 'all'], [null, 'gone'], [VERA, null], [VERA, 'main'], [1, null], [1, 'all'], [1, 'gone']] as const) {
          seen.push([person, campus, await all(NAMED.map(own), await browser(person, campus))]);
        }
        return seen;
      };
      const opened = await states();
      expect(opened.flatMap(([, , pages]) => pages as [string, number][]).map(([, code]) => code)).not.toContain(403);
      await choose('refuse');
      expect(await states()).toEqual(opened);
      // A closed campus and one that does not exist look alike.
      const html = { ...await browser(NOAH, null), ...HTML };
      const unknown = await (await get('/en/signin?campus=gone', html)).text();
      await run(`UPDATE campuses SET active = 0 WHERE id = ${HILL}`);
      try {
        expect(await (await get(own('/en/signin'), html)).text()).toBe(unknown);
      } finally {
        await run(`UPDATE campuses SET active = 1 WHERE id = ${HILL}`);
      }
    });

    it.each(['response-hill', 'all', 'gone', 'main'])('signing out and choosing a campus work, remembered campus: %s', async (campus) => {
      await choose('refuse');
      for (const person of [NOAH, NINA]) {
        const headers = await browser(person, campus);
        const page = await text(await get(own('/en/signin'), { ...headers, ...HTML }));
        expect(page.includes('action="/campus/switch"')).toBe(person === NOAH); // Nina belongs to none
        const chosen = await post('/campus/switch', 'campus=main&next=/en/', headers);
        expect(chosen.status === 303).toBe(person === NOAH);
        if (person === NOAH) {
          expect([chosen.headers.get('location'), chosen.headers.get('set-cookie')]).toEqual(['/en/', expect.stringContaining(`${CAMPUS_COOKIE}=main`)]);
          expect((await post('/campus/switch', 'campus=response-hill&next=/en/', headers)).status).toBe(403);
        }
        const left = await post('/signout', '', headers);
        expect([left.status, left.headers.get('set-cookie')]).toEqual([303, expect.stringMatching(new RegExp(`${SESSION_COOKIE}=;.*Max-Age=0`, 'i'))]);
        if (person === NOAH) {
          // A campus that was refused gives way to the person's own, a selected one stays.
          if (campus === 'main') keepsCampus(left);
          else expect(left.headers.get('set-cookie')).toContain(`${CAMPUS_COOKIE}=main;`);
        }
        // The old session has ended everywhere, and then the link opens.
        expect(await rows(`SELECT session_epoch FROM people WHERE id = ${person}`)).toEqual([[1]]);
        expect((await get(own('/en/signin'), { ...headers, ...HTML })).status).toBe(200);
        await run(`UPDATE people SET session_epoch = 0 WHERE id = ${person}`);
      }
    });

    it.each([null, 'refuse'])('a remembered campus without access: every page says so and offers the ways out, choice %s', async (value) => {
      await choose(value);
      for (const campus of ['response-hill', 'all', 'gone']) {
        const headers = { ...await browser(NOAH, campus), ...HTML };
        for (const path of ['/en/', '/en/my', '/en/signin', '/en/recover', '/admin']) {
          for (const res of [await get(path, headers), await post(path, 'action=begin', headers)]) {
            expect([path, res.status, res.headers.get('cache-control'), res.headers.get('set-cookie')]).toEqual([path, 403, 'no-store', null]);
            const html = await text(res);
            for (const shown of [t('en', 'campusRefused.title'), t('en', 'campusRefused.body'), 'action="/signout"', 'name="campus" value="main"']) expect(html).toContain(shown);
            for (const hidden of ['Response Hill', 'response-hill', 'Noah', 'noah.main@']) expect(html).not.toContain(hidden);
          }
        }
        const plain = await get('/api/register/manage', await browser(NOAH, campus));
        expect([plain.status, await plain.text()]).toEqual([403, 'Forbidden']);
      }
      // The page for a person without any open campus offers to sign out only.
      const none = await text(await get('/en/', { ...await browser(NINA, null), ...HTML }));
      expect([none.includes('action="/signout"'), none.includes('action="/campus/switch"')]).toEqual([true, false]);
      // Only what the campus refuses: a page for staff keeps its answer.
      const staff = await text(await get('/admin/campuses', { ...await browser(NOAH, 'main'), ...HTML }));
      expect(staff).not.toContain(t('en', 'campusRefused.title'));
    });

    it('after signing out, the sign-in email is sent in the campus of the person', async () => {
      // Mark has a verified address. For this test he belongs only to the hill campus.
      await run(
        `INSERT INTO campus_memberships (campus_id, person_id, active) VALUES (${HILL}, 5, 1) ON CONFLICT (campus_id, person_id) DO UPDATE SET active = 1`,
        'UPDATE campus_memberships SET active = 0 WHERE campus_id = 1 AND person_id = 5',
      );
      const mails = async () => Number((await rows(`SELECT COUNT(*) AS n FROM email_log WHERE kind = 'identitySignin' AND to_email = '${EMAILS[5]}'`))[0][0]);
      try {
        for (const campus of ['response-hill', 'main', 'gone']) { // selected, and refused to him
          const before = await mails();
          await run('DELETE FROM identity_rate_limits');
          const left = await post('/signout', '', await browser(5, campus));
          expect(left.status).toBe(303);
          await run('UPDATE people SET session_epoch = 0 WHERE id = 5');
          const set = new RegExp(`${CAMPUS_COOKIE}=([^;]*)`).exec(left.headers.get('set-cookie') ?? '');
          expect(set?.[1] ?? 'kept').toBe(campus === 'response-hill' ? 'kept' : 'response-hill');
          const asked = await post('/en/signin', new URLSearchParams({ email: EMAILS[5] }).toString(), { cookie: `${CAMPUS_COOKIE}=${set?.[1] ?? campus}`, 'CF-Connecting-IP': '203.0.113.98' });
          expect(await text(asked)).toContain(t('en', 'signin.sentTitle'));
          await vi.waitFor(async () => expect(await mails()).toBe(before + 1), { timeout: 5_000, interval: 50 });
        }
      } finally {
        await run('UPDATE campus_memberships SET active = 1 WHERE campus_id = 1 AND person_id = 5');
      }
      // All campuses needs a sign-in, so it is forgotten.
      const left = await post('/signout', '', await browser(1, 'all'));
      await run('UPDATE people SET session_epoch = 0 WHERE id = 1');
      expect(left.headers.get('set-cookie')).toContain(`${CAMPUS_COOKIE}=deleted`);
    });

    it('a super administrator chooses for the whole church, whichever campus is selected', async () => {
      const checked = async (campus: string) => [...(await text(await get('/admin/campuses', await browser(1, campus)))).matchAll(/<input[^>]*name="rule"[^>]*>/g)].filter(([input]) => /\schecked/.test(input)).map(([input]) => /value="(\w+)"/.exec(input)![1]);
      expect(await checked('all')).toEqual(['open']);
      for (const [campus, value, code] of [['all', 'refuse', 403], ['main', 'open', 200], ['response-hill', 'refuse', 403]] as const) {
        const saved = await post('/admin/campuses', `action=links&rule=${value}`, await browser(1, campus));
        expect([saved.status, saved.headers.get('location')]).toEqual([303, '/admin/campuses?saved=links']);
        expect(await stored()).toEqual([value]);
        for (const other of ['all', 'main']) expect(await checked(other)).toEqual([value]);
        expect((await status(own('/en/signin'), await browser(NOAH, 'main')))[1]).toBe(code);
      }
      for (const wrong of ['rule=maybe', 'rule=', '']) {
        expect((await post('/admin/campuses', `action=links&${wrong}`, await browser(1, 'all'))).headers.get('location')).toBe('/admin/campuses?error=1');
      }
      // An administrator of one campus, a leader, a member and a visitor may not.
      await run(`UPDATE campus_memberships SET role = 'admin' WHERE person_id = ${NOAH} AND campus_id = 1`);
      for (const [person, campus] of [[NOAH, 'main'], [LENA, 'response-hill'], [3, 'main'], [null, null]] as const) {
        expect((await post('/admin/campuses', 'action=links&rule=open', await browser(person, campus))).status).toBe(403);
      }
      await run(`UPDATE campus_memberships SET role = 'member' WHERE person_id = ${NOAH} AND campus_id = 1`);
      expect(await stored()).toEqual(['refuse']);
      expect(await rows(`SELECT value FROM campus_settings WHERE key = '${KEY}' AND value <> 'refuse'`)).toEqual([]);
    });

    it('the choice is shown only when the church has several campuses', () => {
      expect(alone[1]).toBe(alone[0] > 1);
    });
  });

  describe('saving on the serving pages', () => {
    it('the plan page says when the needed number was not saved', async () => {
      const plan = `/en/serve/plans/${ID}`;
      const needed = () => rows(`SELECT position_id, needed FROM plan_positions WHERE plan_id = ${ID} ORDER BY position_id`);
      const admin = await browser(1, 'all');
      const before = await needed();
      for (const value of ['', 'two', '1.5', '-5', '3000000000']) {
        const res = await post(plan, `_action=setNeed&position_id=${ID}&needed=${value}`, admin);
        expect(res.status).toBe(200);
        expect(await text(res)).toContain(t('en', 'serve.plans.needNumber'));
      }
      // Position 1 of the seed belongs to a team of the main campus.
      const other = await post(plan, '_action=setNeed&position_id=1&needed=2', admin);
      expect(await text(other)).toContain(t('en', 'serve.plans.needNotSaved'));
      expect(await needed()).toEqual(before);
      expect((await post(plan, `_action=setNeed&position_id=${ID}&needed=4`, admin)).status).toBe(303);
      expect(await needed()).toEqual([[ID, 4], [OTHER, 1]]);
      for (let times = 0; times < 2; times++) expect((await post(plan, `_action=setNeed&position_id=${ID}&needed=0`, admin)).status).toBe(303);
      expect(await needed()).toEqual([[OTHER, 1]]);
    });

    it('a service type of a closed campus is saved while only one campus is open', async () => {
      await run(`UPDATE campuses SET active = 0 WHERE id IN (${HILL}, ${PLAIN})`);
      try {
        const admin = await browser(1, 'all');
        expect(await text(await get('/admin/service-types', admin))).toContain('Hill Morning');
        expect((await post('/admin/service-types', `_action=save&id=${ID}&name_en=Hill+Early&start_time=08:30&sort=3`, admin)).status).toBe(303);
        expect(await rows(`SELECT st.campus_id, st.start_time, n.campus_id AS named, n.name FROM service_types st JOIN service_type_i18n n ON n.service_type_id = st.id WHERE st.id = ${ID}`))
          .toEqual([[HILL, '08:30', HILL, 'Hill Early']]);
      } finally {
        await run(`UPDATE campuses SET active = 1 WHERE id IN (${HILL}, ${PLAIN})`);
      }
    });

    it('says it in every language', async () => {
      for (const key of ['serve.plans.needNumber', 'serve.plans.needNotSaved', 'campusLink.title', 'campusLink.body', 'campusLink.signOut', 'campusLink.own', 'campusRefused.title', 'campusRefused.body', 'campusRefused.signOut', 'admin.campuses.linksTitle', 'admin.campuses.linksIntro', 'admin.campuses.linksQuestion', 'admin.campuses.links.open', 'admin.campuses.links.refuse', 'admin.campuses.linksAlways', 'admin.campuses.linksSave']) {
        const seen = new Set<string>();
        for (const lang of SUPPORTED_LOCALES) {
          await loadDict(lang);
          seen.add(t(lang, key));
          if (lang !== 'en') expect([lang, t(lang, key)]).not.toEqual([lang, t('en', key)]);
        }
        // The two kinds of Portuguese, and Indonesian and Malay, may share a sentence.
        expect(seen.size).toBeGreaterThanOrEqual(SUPPORTED_LOCALES.length - 2);
      }
    });
  });
}
