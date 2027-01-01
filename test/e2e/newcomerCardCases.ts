// The public newcomer form and the staff pages against the built worker, on D1 (test/e2e) and
// PostgreSQL (test/e2e-pg): a card is stored in every case, the visitor reads the same text,
// and nobody reads that a card was received when it was not. Made-up data.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { ensureActivePersonContactLink, upsertContactPoint } from '../../src/lib/identityDb';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

const RECEIVED = 'Your card has been received.';
const NOT_RECEIVED = 'Your card was not received.';
const NOT_SENT = 'Your card was not sent yet.';
const NOT_LINKED = 'Not linked';

async function withDb<T>(run: (db: AppDb) => Promise<T>): Promise<T> {
  const opened = openDb(env as unknown as DbEnv);
  try { return await run(opened.db); } finally { await opened.end(); }
}
const run = (sql: string, ...values: unknown[]) => withDb((db) => db.prepare(sql).bind(...values).run());

interface Card { id: string; email: string | null; phone: string | null; linked_person_id: number | null; campus_id: number; source: string }
const cards = () => withDb(async (db) => (await db
  .prepare('SELECT id, email, phone, linked_person_id, campus_id, source FROM newcomer_submissions ORDER BY created_at, id').all<Card>()).results);

async function session(id: number, email: string, campus?: string): Promise<Record<string, string>> {
  const jwt = await mintSession((env as unknown as { SESSION_SECRET: string }).SESSION_SECRET, { id, email, sessionEpoch: 0 });
  return { cookie: `${SESSION_COOKIE}=${jwt}${campus ? `; c4c_campus=${campus}` : ''}` };
}
const superAdmin = (campus?: string) => session(1, 'admin@example.com', campus);
const MEMBER = 9401;
const STAFF = 9402;
const staff = (campus?: string) => session(STAFF, 'card.staff@example.test', campus);

let address = 0;
const fields = (values: Record<string, string>) => new URLSearchParams({
  website: '', name: 'Robin Guest', email: '', phone: '', visit_date: '2032-01-04', service_type_id: '', contact_consent: 'true', ...values,
}).toString();
/** Another visitor each time, unless the test names the address. */
const send = (values: Record<string, string>, path = '/en/new-here', ip = `203.0.113.${++address}`) =>
  post(path, fields(values), { 'CF-Connecting-IP': ip });

async function opened(path: string): Promise<{ action: string; card: string }> {
  const page = await (await get(path)).text();
  const query = /<form method="post" action="(\?campus=[^"]+)"/.exec(page)?.[1];
  const card = /name="card" value="([^"]+)"/.exec(page)?.[1];
  if (!query || !card) throw new Error('the form was not offered');
  return { action: path.split('?')[0] + query, card };
}

export function newcomerCardCases() {
  describe('newcomer card', () => {
    beforeEach(async () => {
      for (const sql of ['DELETE FROM identity_newcomer_intents', 'DELETE FROM newcomer_submissions', 'DELETE FROM newcomer_rate_limits']) await run(sql);
      await withDb(async (db) => {
        for (const [id, name, email] of [[MEMBER, 'Known Member', 'known.member@example.test'], [STAFF, 'Card Staff', 'card.staff@example.test']] as const) {
          await db.prepare('INSERT INTO people (id, display_name, email) VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING').bind(id, name, email).run();
        }
        await db.prepare("UPDATE campus_memberships SET admin_areas = 'newcomers' WHERE person_id = ?1").bind(STAFF).run();
        const contact = await upsertContactPoint(db, { kind: 'email', value: 'known.member@example.test' });
        await ensureActivePersonContactLink(db, { personId: MEMBER, contactPointId: contact.id, kind: 'email', source: 'test' });
      });
    });

    /** The page after a stored card. It has to be the same page in every case. */
    async function thanks(response: Response): Promise<string> {
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toContain(RECEIVED);
      return body;
    }
    async function expectForStaff(card: Card) {
      const who = await staff();
      expect(await (await get('/admin/newcomers', who)).text()).toContain(NOT_LINKED);
      const detail = await (await get(`/admin/newcomers/${card.id}`, who)).text();
      expect(detail).toContain(NOT_LINKED);
      expect(detail).toContain('Nobody is linked to this card yet.');
      return detail;
    }

    it('is stored for an email address that is already known, and the visitor reads the same text', async () => {
      const first = await thanks(await send({ email: 'first.visit@example.test' }));
      expect(await thanks(await send({ email: 'known.member@example.test' }))).toBe(first);
      const known = async () => (await cards()).find((row) => row.email === 'known.member@example.test')!;
      const card = await known();
      expect(card).toMatchObject({ email: 'known.member@example.test', linked_person_id: null });

      // Somebody with the Newcomers grant alone cannot open People, so no link leads there.
      const detail = await expectForStaff(card);
      expect(detail).toContain(`#${MEMBER}`);
      expect(detail).toContain('ask an administrator');
      expect(detail).not.toContain('href="/admin/people/');
      const forAdmin = await (await get(`/admin/newcomers/${card.id}`, await superAdmin())).text();
      expect(forAdmin).toContain(`href="/admin/people/${MEMBER}"`);
      expect(forAdmin).not.toContain('ask an administrator');
      const linked = await post(`/admin/newcomers/${card.id}`, `action=link&version=0&operation_id=${crypto.randomUUID()}&person_id=${MEMBER}`, await staff());
      expect(linked.headers.get('location')).toContain('saved=1');
      expect(Number((await known()).linked_person_id)).toBe(MEMBER);
      const after = await (await get(`/admin/newcomers/${card.id}`, await staff())).text();
      expect(after).not.toContain(NOT_LINKED);
      expect(after).toContain(`#${MEMBER}`);
      expect([detail, after].map((body) => body.includes('value="link"'))).toEqual([true, false]);
    });

    it('is stored again for a second visit, and the visitor reads the same text', async () => {
      const first = await thanks(await send({ email: 'second.visit@example.test' }));
      expect(await thanks(await send({ email: 'second.visit@example.test', visit_date: '2032-01-11' }))).toBe(first);
      const stored = await cards();
      expect(stored).toHaveLength(2);
      const later = stored.find((card) => card.linked_person_id === null)!;
      const earlier = stored.find((card) => card.linked_person_id !== null)!;
      expect(await expectForStaff(later)).toContain(`href="/admin/newcomers/${earlier.id}"`);
    });

    it('is stored for a phone number in national format, also a second time', async () => {
      const first = await thanks(await send({ phone: '(202) 555-0163' }));
      expect(await thanks(await send({ phone: '202.555.0163' }))).toBe(first);
      const stored = await cards();
      expect(stored.map((card) => card.phone)).toEqual(['+12025550163', '+12025550163']);
      await expectForStaff(stored.find((card) => card.linked_person_id === null)!);
    });

    it('is stored once for a double click, and again when the form is opened again', async () => {
      for (const email of ['double.click@example.test', 'known.member@example.test']) {
        const before = (await cards()).length;
        const { action, card } = await opened('/en/new-here');
        const both = await Promise.all([send({ email, card }, action), send({ email, card }, action)]);
        for (const response of both) await thanks(response);
        expect(await cards()).toHaveLength(before + 1);
        const again = await opened('/en/new-here');
        await thanks(await send({ email, card: again.card }, again.action));
        expect(await cards()).toHaveLength(before + 2);
      }
    });

    it('reads the same for a double click whose second request meets the limit', async () => {
      const email = 'fifth.card@example.test';
      let status = 200;
      for (let sent = 0; sent < 4; sent++) status = (await send({ email })).status;
      expect(status).toBe(200);
      const { action, card } = await opened('/en/new-here');
      for (const response of await Promise.all([send({ email, card }, action), send({ email, card }, action)])) await thanks(response);
      expect(await cards()).toHaveLength(5);
    });

    it('asks next to the field when a contact is missing or wrong, and keeps the form', async () => {
      for (const [values, id, message] of [
        [{}, 'email', 'Please provide an email address or phone number.'],
        [{ email: 'robin@' }, 'email', 'Enter a valid email address.'],
        [{ phone: '555-0163' }, 'phone', 'start it with + and the country code'],
        [{ email: 'robin@example.test', name: '' }, 'name', 'This field is required.'],
      ] as Array<[Record<string, string>, string, string]>) {
        const response = await send(values);
        expect(response.status).toBe(400);
        const body = await response.text();
        expect(body).toContain(NOT_SENT);
        expect(body).not.toContain(RECEIVED);
        expect(new RegExp(`<p id="${id}-err"[^>]*>([^<]*)`).exec(body)?.[1]).toContain(message);
        for (const [name, value] of Object.entries({ name: 'Robin Guest', ...values })) if (value) expect(body).toContain(`value="${value}"`);
      }
      expect(await cards()).toEqual([]);
    });

    it('names the country code that a phone number without one gets', async () => {
      const hint = 'Without a country code, the number is stored with +1.';
      for (const body of [await (await get('/en/new-here')).text(), await (await get('/admin/newcomers/new', await staff('main'))).text()]) {
        expect(body).toContain(hint);
        expect(body).toContain('aria-describedby="phone-code"');
      }
      expect(await (await send({ phone: '+1 202 555 0147/2' })).text()).toContain('aria-describedby="phone-code phone-err"');
      expect(await cards()).toEqual([]);
    });

    it('asks a required question that was added while the form was open', async () => {
      const { action, card } = await opened('/en/new-here');
      for (const [id, required] of [[96, 1], [97, 0]]) {
        await run("INSERT INTO newcomer_fields (id, campus_id, key, type, required, active, sort, fixed) VALUES (?1, 1, ?2, 'checkbox', ?3, 1, 50, 0)", id, `late_${id}`, required);
        await run("INSERT INTO newcomer_field_i18n (field_id, campus_id, locale, label) VALUES (?1, 1, 'en', ?2), (?1, 1, 'zh', ?2)", id, `Late question ${id}`);
      }
      try {
        const asked = await send({ email: 'late.question@example.test', card }, action);
        expect(asked.status).toBe(400);
        const body = await asked.text();
        expect(body).toContain('Late question 96');
        expect(/<p id="answer_96-err"[^>]*>([^<]*)/.exec(body)?.[1]).toContain('This field is required.');
        expect(body).not.toContain('id="answer_97-err"');
        expect(await cards()).toEqual([]);
        await thanks(await send({ email: 'late.question@example.test', card, answer_96: 'true' }, action));
        const answers = await withDb(async (db) => (await db.prepare('SELECT field_id, value FROM newcomer_answers ORDER BY field_id').all<{ field_id: number; value: string }>()).results);
        expect(answers.map((row) => [Number(row.field_id), row.value])).toEqual([[96, 'true'], [97, 'false']]);
      } finally {
        await run('DELETE FROM newcomer_submissions');
        for (const table of ['newcomer_field_i18n WHERE field_id', 'newcomer_fields WHERE id']) await run(`DELETE FROM ${table} IN (96, 97)`);
      }
    });

    it('never says that a card was received when the limit, an unreadable form or a fault kept it out', async () => {
      // The limit counts in windows of ten minutes, and a new one can start during the test.
      let limited = await send({ email: 'many.cards@example.test' });
      let thanked = 0;
      while (limited.status === 200 && thanked < 11) {
        await thanks(limited);
        thanked += 1;
        limited = await send({ email: 'many.cards@example.test' });
      }
      expect(limited.status).toBe(429);
      const hidden = await send({ email: 'hidden.field@example.test', website: 'https://example.test' });
      expect(hidden.status).toBe(400);
      const unreadable = await post('/en/new-here', 'name=Robin&unknown=1');
      expect(unreadable.status).toBe(400);
      const [fault, repair] = (env as unknown as { DB_BACKEND?: string }).DB_BACKEND === 'supabase'
        ? ["ALTER TABLE newcomer_submissions ADD CONSTRAINT card_fault CHECK (name <> 'Fault') NOT VALID", 'ALTER TABLE newcomer_submissions DROP CONSTRAINT card_fault']
        : ["CREATE TRIGGER card_fault BEFORE INSERT ON newcomer_submissions WHEN NEW.name = 'Fault' BEGIN SELECT RAISE(ABORT, 'card_fault'); END", 'DROP TRIGGER card_fault'];
      await run(fault);
      let failed: Response;
      try { failed = await send({ name: 'Fault', email: 'fault@example.test' }); } finally { await run(repair); }
      expect(failed.status).toBe(503);
      for (const response of [limited, hidden, unreadable, failed]) {
        const body = await response.text();
        expect(body).toContain(NOT_RECEIVED);
        expect(body).not.toContain(RECEIVED);
      }
      expect(await cards()).toHaveLength(thanked);
    });

    it('is stored once when staff send their form twice, and says why no visitor was created', async () => {
      const who = await superAdmin();
      const card = /name="card" value="([^"]+)"/.exec(await (await get('/admin/newcomers/new', who)).text())![1];
      const add = (visit_date = '2032-01-04') => post('/admin/newcomers/new', new URLSearchParams({
        card, name: 'By Hand', email: 'member.twice@example.test', phone: '', locale: 'en', visit_date, service_type_id: '',
      }).toString(), who);
      const wrong = await (await add('')).text();
      expect(wrong).toContain('id="visit_date-err"');
      const both = await Promise.all([add(), add()]);
      const stored = await cards();
      expect(stored).toHaveLength(1);
      for (const response of both) expect(response.headers.get('location')).toBe(`/admin/newcomers/${stored[0].id}`);
      // Stands for a profile of another campus: the page offers the button, the address is taken.
      await run('UPDATE newcomer_submissions SET email = ?1 WHERE id = ?2', 'known.member@example.test', stored[0].id);
      const failed = await post(`/admin/newcomers/${stored[0].id}`, `action=visitor&version=0&operation_id=${crypto.randomUUID()}`, who);
      expect(await failed.text()).toContain('No profile was created.');
    });

    describe('in a second campus', () => {
      beforeEach(async () => {
        await run("INSERT INTO campuses (id, slug, name) VALUES (9, 'cards-north', 'Cards North') ON CONFLICT DO NOTHING");
        await run('UPDATE campuses SET active = 1 WHERE id = 9');
        await run("INSERT INTO campus_memberships (campus_id, person_id, role, admin_areas, active) VALUES (9, ?1, 'admin', 'newcomers', 1) ON CONFLICT DO NOTHING", STAFF);
      });
      // The files share one PostgreSQL database, and others expect a single open campus.
      afterEach(async () => { await run('UPDATE campuses SET active = 0 WHERE id = 9'); });

      it('is stored in the campus of the page, and that campus can follow it up', async () => {
        const { action, card } = await opened('/en/new-here?campus=cards-north');
        expect(action).toContain('campus=cards-north');
        // The browser may remember another campus by the time the form is sent.
        const sent = await post(action, fields({ email: 'north.guest@example.test', card }), { 'CF-Connecting-IP': '203.0.113.200', cookie: 'c4c_campus=main' });
        await thanks(sent);
        await thanks(await send({ email: 'north.guest@example.test' }, action));

        const north = await staff('cards-north');
        const added = await post('/admin/newcomers/new', new URLSearchParams({
          name: 'By Hand', email: '', phone: '202 555 0164', locale: 'en', visit_date: '2032-01-04', service_type_id: '',
        }).toString(), north);
        expect(added.status).toBe(303);
        const stored = await cards();
        expect(stored.map((row) => Number(row.campus_id))).toEqual([9, 9, 9]);
        const byHand = stored.find((row) => row.source === 'staff')!;
        expect(byHand.phone).toBe('+12025550164');

        const list = await (await get('/admin/newcomers', north)).text();
        for (const row of stored) expect(list).toContain(row.id);
        const elsewhere = await (await get('/admin/newcomers', await staff('main'))).text();
        for (const row of stored) expect(elsewhere).not.toContain(row.id);
        expect((await get(`/admin/newcomers/${byHand.id}`, await staff('main'))).status).toBe(404);

        const page = `/admin/newcomers/${byHand.id}`;
        const act = async (values: Record<string, string>, who = north) => {
          const response = await post(page, new URLSearchParams({ operation_id: crypto.randomUUID(), ...values }).toString(), who);
          expect(response.headers.get('location')).toContain('saved=1');
        };
        await act({ action: 'assign', version: '0', assignee_person_id: String(STAFF) });
        await act({ action: 'status', version: '1', status_id: '2' });
        await act({ action: 'follow-up', version: '2', follow_up_date: '2032-01-08' });
        // A super administrator under All campuses adds a note; the campus has to see it.
        await act({ action: 'note', version: '3', body: 'Called on Monday' }, await superAdmin('all'));
        expect(await (await get(page, north)).text()).toContain('Called on Monday');
      });

      it('asks for a campus under All campuses before a card is added by hand', async () => {
        const all = await superAdmin('all');
        expect(await (await get('/admin/newcomers/new', all)).text()).toContain('data-choose-campus');
        const refused = await post('/admin/newcomers/new', new URLSearchParams({
          name: 'By Hand', email: 'by.hand@example.test', phone: '', locale: 'en', visit_date: '2032-01-04', service_type_id: '',
        }).toString(), all);
        expect(await refused.text()).toContain('Nothing was saved.');
        // The public form belongs to one campus as well, so none is offered.
        const publicPage = await get('/en/new-here', all);
        expect(publicPage.status).toBe(503);
        expect(await publicPage.text()).not.toContain('name="card"');
        expect(await cards()).toEqual([]);
      });

      it('lets only a super administrator open or change the shared settings', async () => {
        const labels = () => withDb(async (db) => (await db.prepare('SELECT status_id, locale, label FROM newcomer_status_i18n ORDER BY status_id, locale').all()).results);
        const before = await labels();
        const change = 'action=update-status&id=1&sort=1&active=true&initial_status_id=1&label_en=Changed&label_zh=Changed';
        for (const campus of ['main', 'cards-north']) {
          expect((await get('/admin/newcomers/settings', await staff(campus))).status).toBe(403);
          expect((await post('/admin/newcomers/settings', change, await staff(campus))).status).toBe(403);
        }
        expect(await labels()).toEqual(before);
        expect(await (await get('/admin/newcomers/settings', await superAdmin('cards-north'))).text()).toContain('a change applies to every campus');
      });
    });
  });
}
