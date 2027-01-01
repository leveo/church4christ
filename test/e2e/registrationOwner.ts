// A linked registration belongs to its person, whatever address it carries: the owner, a member
// whose account has the same address, somebody who got the address later, staff and a visitor.
// Run on D1 by registration-owner.e2e.test.ts and on PostgreSQL by its e2e-pg twin.
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { MODULE_KEYS } from '../../src/lib/modules';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { ownAddress } from '../support/addressOwner';
import { get, ORIGIN, post, send } from './helpers';

const secret = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
const PRAYER = 'A request shared with the registered people';
const FEEDS = new Map([[3, 'ownerfeedowner0000000000000000ab'], [4, 'ownerfeedother0000000000000000ab']]);

export function registrationOwner() {
  describe('Whose registration is it', () => {
    let db: ReturnType<typeof openDb>['db'];
    let admin: string;
    let owner: string;
    let sameAddress: string;
    let id: number;
    let manageToken: string;
    const run = (sql: string, ...values: unknown[]) => db.prepare(sql).bind(...values).run();
    const cookie = async (person: number, email: string) =>
      `${SESSION_COOKIE}=${await mintSession(secret, { id: person, email, sessionEpoch: 0 })}`;
    const row = () => db.prepare('SELECT person_id, name, status, party_size FROM registrations WHERE id = ?1').bind(id)
      .first<{ person_id: number | null; name: string; status: string; party_size: number }>();
    const text = async (path: string, as: string) => {
      const res = await get(path, { cookie: as });
      expect(res.status).toBe(200);
      return res.text();
    };
    const link = () => `/en/my/events/${id}"`;
    const pray = (as: string) => post('/en/my/prayer',
      new URLSearchParams({ tab: 'events', _action: 'post', scope: 'event', reg_event_id: '920', body: 'New request' }).toString(), { cookie: as });
    const feed = async (person: number) => {
      const res = await get(`/cal/${FEEDS.get(person)}.ics`);
      expect(res.status).toBe(200);
      return res.text();
    };
    const month = async () => (await db.prepare('SELECT starts_at FROM reg_events WHERE id = 920').first<string>('starts_at'))!.slice(0, 7);

    /** Everything a member reaches through a registration, for somebody it does not belong to. */
    async function expectNothing(as: string) {
      expect(await text('/en/my/events', as)).not.toContain(link());
      expect(await text('/en/my', as)).not.toContain('Neighbors Potluck Night');
      expect((await get(`/en/my/events/${id}`, { cookie: as })).status).toBe(404);
      const before = await row();
      const people = (await db.prepare('SELECT id FROM reg_attendees WHERE registration_id = ?1 ORDER BY sort').bind(id).all<{ id: number }>()).results;
      for (const body of [
        { action: 'cancel_all' },
        { action: 'cancel_attendee', attendee_id: String(people[1].id) },
        { action: 'update', name: 'Somebody Else', phone: '', [`attendee_${people[0].id}`]: 'Somebody Else' },
        { action: 'ics' },
      ]) {
        expect((await post(`/en/my/events/${id}`, new URLSearchParams(body as Record<string, string>).toString(), { cookie: as })).status).toBe(404);
      }
      expect(await row()).toEqual(before);
      expect(await text('/en/my/prayer?tab=events', as)).not.toContain(PRAYER);
      expect(await text('/en/my/prayer', as)).not.toContain('<option value="920"');
      expect((await pray(as)).headers.get('location')).toContain('err=not_eligible');
      expect(await text(`/en/my/calendar?month=${await month()}`, as)).not.toContain('Neighbors Potluck Night');
    }

    async function expectOwner(as: string) {
      expect(await text('/en/my/events', as)).toContain(link());
      expect(await text('/en/my', as)).toContain('Neighbors Potluck Night');
      const page = await text(`/en/my/events/${id}`, as);
      expect(page).toContain('Mia Johnson');
      expect(page).toContain('Noah Johnson');
      expect(await text('/en/my/prayer?tab=events', as)).toContain(PRAYER);
      expect(await text('/en/my/prayer', as)).toContain('<option value="920"');
      expect((await pray(as)).headers.get('location')).toContain('ok=posted');
      expect(await text(`/en/my/calendar?month=${await month()}`, as)).toContain('Neighbors Potluck Night');
    }

    beforeEach(async ({ onTestFinished }) => {
      const connection = openDb(env as unknown as DbEnv);
      db = connection.db;
      onTestFinished(() => connection.end());
      admin = await cookie(1, 'admin@example.com');
      owner = await cookie(3, 'sarah.johnson@example.com');
      sameAddress = await cookie(4, 'grace.lin@example.com');
      const modules = new URLSearchParams({ action: 'modules' });
      for (const key of MODULE_KEYS) modules.append(`module.${key}`, '1');
      expect((await post('/admin/settings', modules.toString(), { cookie: admin })).status).toBe(303);
      for (const table of ['prayer_items', 'reg_outbox', 'reg_activity', 'reg_answers', 'reg_attendees', 'registrations', 'email_log']) await run(`DELETE FROM ${table}`);
      await run('UPDATE reg_events SET capacity = 20 WHERE id = 920');
      for (const [person, email] of [[5, 'mark.liu@example.com'], [3, 'sarah.johnson@example.com'], [4, 'grace.lin@example.com']] as const) {
        await run('UPDATE people SET email = ?2, calendar_token = ?3 WHERE id = ?1', person, email, FEEDS.get(person) ?? null);
        await ownAddress(db, person, email, '2020-01-01 00:00:00', 'legacy_unique');
      }

      // The owner signs up with two children through the public form.
      const created = await post('/api/register/submit', new URLSearchParams({
        locale: 'en', event_id: '920', checkoutRequestId: crypto.randomUUID(), submission_key: crypto.randomUUID(),
        person_name_1: 'Mia Johnson', person_name_2: 'Noah Johnson', '921': 'Main dish',
      }).toString(), { cookie: owner });
      expect(created.status).toBe(303);
      manageToken = created.headers.get('location')!.split('#t=')[1];
      id = Number(await db.prepare('SELECT id FROM registrations').first<number>('id'));
      expect(await row()).toMatchObject({ person_id: 3, party_size: 3 });
      await run(`INSERT INTO prayer_items (author_person_id, scope, reg_event_id, body, status) VALUES (1, 'event', 920, ?1, 'approved')`, PRAYER);
    });

    it('keeps a linked registration with its person when another account has the same address', async () => {
      // Staff change the contact address to the one of another member, in other letters.
      await run(`UPDATE registrations SET email = 'Grace.Lin@Example.com' WHERE id = ?1`, id);
      await expectNothing(sameAddress);
      expect(await feed(4)).not.toContain('Neighbors Potluck Night');
      await expectOwner(owner);
      expect(await feed(3)).toContain('Neighbors Potluck Night');
    });

    it('does not pass a linked registration on with an address', async () => {
      await run(`UPDATE people SET email = 'sarah.new@example.com' WHERE id = 3`);
      await run(`UPDATE people SET email = 'sarah.johnson@example.com' WHERE id = 5`);
      await expectNothing(await cookie(5, 'sarah.johnson@example.com'));
      await expectOwner(await cookie(3, 'sarah.new@example.com'));
    });

    it('keeps a paid registration untouched for everybody but its person', async () => {
      await run(`UPDATE registrations SET email = 'grace.lin@example.com', amount_cents = 4500, payment_method = 'offline' WHERE id = ?1`, id);
      await expectNothing(sameAddress);
      const paid = await db.prepare('SELECT amount_cents, refunded_cents, person_id FROM registrations WHERE id = ?1').bind(id)
        .first<{ amount_cents: number; refunded_cents: number; person_id: number }>();
      expect(paid).toEqual({ amount_cents: 4500, refunded_cents: 0, person_id: 3 });
      expect(await db.prepare('SELECT COUNT(*) AS n FROM email_log WHERE kind <> ?1').bind('regConfirm').first<number>('n')).toBe(0);
    });

    it('lets the person who signed up a family change and cancel all of it', async () => {
      await run(`UPDATE registrations SET email = 'grace.lin@example.com' WHERE id = ?1`, id);
      const people = (await db.prepare('SELECT id FROM reg_attendees WHERE registration_id = ?1 ORDER BY sort').bind(id).all<{ id: number }>()).results;
      const one = await post(`/en/my/events/${id}`, new URLSearchParams({ action: 'cancel_attendee', attendee_id: String(people[2].id) }).toString(), { cookie: owner });
      expect(one.status).toBe(303);
      expect(await row()).toMatchObject({ status: 'confirmed', party_size: 2 });
      const all = await post(`/en/my/events/${id}`, 'action=cancel_all', { cookie: owner });
      expect(all.headers.get('location')).toBe(`/en/my/events/${id}?cancelled=1`);
      expect(await row()).toMatchObject({ status: 'cancelled' });
    });

    it('serves staff and the private link as before, and nobody without either', async () => {
      await run(`UPDATE registrations SET email = 'grace.lin@example.com' WHERE id = ?1`, id);
      expect(await text('/admin/registration/920', admin)).toContain('Sarah Johnson');

      const signedOut = await get(`/en/my/events/${id}`);
      expect(signedOut.status).toBeGreaterThanOrEqual(300);
      expect(await signedOut.text()).not.toContain('Mia Johnson');
      expect((await post(`/en/my/events/${id}`, 'action=cancel_all')).status).toBeGreaterThanOrEqual(300);
      expect(await row()).toMatchObject({ status: 'confirmed', party_size: 3 });

      // The link in the emails needs no account.
      const manage = (action: string) => send(`${ORIGIN}/api/register/manage`, {
        method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ token: manageToken, locale: 'en', action }),
      });
      const view = await manage('view');
      expect(view.status).toBe(200);
      expect(await view.text()).toContain('Mia Johnson');
      expect((await manage('cancel_all')).status).toBe(200);
      expect(await row()).toMatchObject({ status: 'cancelled' });
    });

    it('finds a registration without a person for the account that held its address at that time', async () => {
      await run(`UPDATE registrations SET person_id = NULL, email = 'Grace.Lin@Example.com' WHERE id = ?1`, id);
      await expectOwner(sameAddress);
      await expectNothing(owner);
      expect(await feed(4)).toContain('Neighbors Potluck Night');
      expect(await feed(3)).not.toContain('Neighbors Potluck Night');
      expect(await text('/en/my/events', sameAddress)).toContain('The church office can also send you a new link.');
    });

    it('does not pass a registration without a person on with its address', async () => {
      await run(`UPDATE registrations SET person_id = NULL, created_at = '2026-01-10 10:00:00' WHERE id = ?1`, id);
      await run(`UPDATE people SET email = 'sarah.new@example.com' WHERE id = 3`);
      await run(`UPDATE people SET email = 'sarah.johnson@example.com' WHERE id = 5`);
      await ownAddress(db, 5, 'sarah.johnson@example.com', '2026-02-01 00:00:00');
      await expectNothing(await cookie(5, 'sarah.johnson@example.com'));
      await expectNothing(await cookie(3, 'sarah.new@example.com'));
      // One that was made afterwards is theirs.
      await run(`UPDATE registrations SET created_at = '2026-02-02 10:00:00' WHERE id = ?1`, id);
      await expectOwner(await cookie(5, 'sarah.johnson@example.com'));
    });

    it('takes the safe side for accounts from older versions', async () => {
      await run(`UPDATE registrations SET person_id = NULL, email = 'grace.lin@example.com', created_at = '2026-08-01 10:00:00' WHERE id = ?1`, id);
      // The upgrade wrote its own time: older registrations stay with the private link.
      await ownAddress(db, 4, 'grace.lin@example.com', '2026-09-01 00:00:00', 'legacy_unique');
      await expectNothing(sameAddress);
      expect(await feed(4)).not.toContain('Neighbors Potluck Night');
      // No time at all.
      await run(`DELETE FROM verified_contact_owners WHERE person_id = 4`);
      await expectNothing(sameAddress);
    });

    it('closes the event prayers when the registration was declined', async () => {
      await run(`UPDATE registrations SET status = 'declined' WHERE id = ?1`, id);
      expect(await text('/en/my/events', owner)).not.toContain(link());
      expect(await text('/en/my/prayer?tab=events', owner)).not.toContain(PRAYER);
      expect((await pray(owner)).headers.get('location')).toContain('err=not_eligible');
    });
  });
}
