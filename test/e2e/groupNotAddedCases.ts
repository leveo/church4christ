// Adding a person to a group with contact details that need a check: the page must say that
// nobody was added, and each way out that it names must work. Run against the built worker on
// D1 (test/e2e) and PostgreSQL (test/e2e-pg).
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { sha256Hex } from '../../src/lib/auth';
import { todayInTz } from '../../src/lib/dates';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { ensureActivePersonContactLink, upsertContactPoint } from '../../src/lib/identityDb';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

const NOT_ADDED = 'This person was not added to the group.';
const NOBODY_FOUND = 'No matching people.';
const manage = (groupId: number, query = '') => `/en/groups/${groupId}/manage${query}`;

async function withDb<T>(run: (db: AppDb) => Promise<T>): Promise<T> {
  const opened = openDb(env as unknown as DbEnv);
  try {
    return await run(opened.db);
  } finally {
    await opened.end();
  }
}

async function session(id: number, email: string, justSignedIn = false): Promise<Record<string, string>> {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await mintSession(
    (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET,
    { id, email, sessionEpoch: 0 },
    justSignedIn ? { authMethod: 'email_otp', authTime: now } : undefined,
  );
  return { cookie: `${SESSION_COOKIE}=${jwt}` };
}
// Both lead one group and hold no staff role: Ben group 1, Faithful group 2.
const ben = () => session(8, 'ben.wu@example.com');
const faithful = () => session(6, 'faithful.wang@example.com');

interface Entry { first: string; last: string; email?: string; phone?: string }
const add = (groupId: number, who: Record<string, string>, entry: Entry, query = '') => post(
  manage(groupId, query),
  new URLSearchParams({
    action: 'add-inline', first_name: entry.first, last_name: entry.last,
    email: entry.email ?? '', phone: entry.phone ?? '',
  }).toString(),
  who,
);

async function expectSaved(response: Response, saved = 'saved=1') {
  expect(response.status).toBe(303);
  expect(response.headers.get('location')).toContain(saved);
}

/** The page after a refused add. It must not claim a save, and must keep the form filled in. */
async function expectNotAdded(response: Response, entry: Entry): Promise<string> {
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).toContain(NOT_ADDED);
  expect(body).toContain('data-not-added');
  expect(body).toContain('The church office has not been told about this.');
  expect(body).not.toContain('Saved.');
  for (const [name, value] of [['first_name', entry.first], ['last_name', entry.last], ['email', entry.email], ['phone', entry.phone]]) {
    if (value) expect(body).toContain(`name="${name}" value="${value}"`);
  }
  return body;
}

const roster = (groupId: number) => withDb(async (db) => (await db
  .prepare('SELECT person_id, display_name FROM group_members WHERE group_id = ?1 AND removed_at IS NULL ORDER BY id')
  .bind(groupId).all<{ person_id: number | null; display_name: string }>()).results);
const newPerson = (displayName: string, email: string) => withDb(async (db) => (await db
  .prepare('INSERT INTO people (display_name, email) VALUES (?1, ?2) RETURNING id').bind(displayName, email).first<number>('id'))!);

const search = async (groupId: number, who: Record<string, string>, q: string) =>
  (await get(manage(groupId, `?q=${encodeURIComponent(q)}`), who)).text();
const addFound = (groupId: number, who: Record<string, string>, personId: number) =>
  post(manage(groupId), `action=add-person&person_id=${personId}`, who);
const addButton = (personId: number) => `name="person_id" value="${personId}"`;

export function groupNotAddedCases() {
  describe('adding a person to a group with contact details that need a check', () => {
    it('says that nobody was added, keeps the form, and shows nothing about the other person', async () => {
      const personId = await newPerson('Quinn Existing', 'quinn.primary@example.test');
      const entry = { first: 'Casey', last: 'Sample', email: 'quinn.second@example.test', phone: '+12025550147' };
      await withDb(async (db) => {
        const contact = await upsertContactPoint(db, { kind: 'email', value: entry.email });
        await ensureActivePersonContactLink(db, { personId, contactPointId: contact.id, kind: 'email', source: 'test' });
      });
      const before = await roster(1);
      const leader = await ben();

      // A page still showing "Saved." from the change before must not keep saying so.
      const body = await expectNotAdded(await add(1, leader, entry, '?saved=1'), entry);
      expect(body).not.toContain('Quinn');
      expect(body).not.toContain('quinn.primary@example.test');
      expect(body).not.toContain(addButton(personId));
      expect(await roster(1)).toEqual(before);

      // A second address finds nobody, but the name does.
      expect(await search(1, leader, entry.email)).toContain(NOBODY_FOUND);
      expect(await search(1, leader, 'quinn existing')).toContain(addButton(personId));
      await expectSaved(await addFound(1, leader, personId));
      expect((await roster(1)).map((member) => member.person_id)).toContain(personId);
    });

    it('is the same notice for a phone number', async () => {
      const leader = await ben();
      await expectSaved(await add(1, leader, { first: 'Robin', last: 'Phone', phone: '+12025550148' }));
      const again = { first: 'Jamie', last: 'Phone', phone: '+12025550148' };
      expect(await expectNotAdded(await add(1, leader, again), again)).toContain('these contact details');
    });

    it('adds the person after the contact details are corrected, or by name only', async () => {
      const entry = { first: 'Taylor', last: 'Typo', email: 'sarah.johnson@example.com' };
      const leader = await ben();
      await expectNotAdded(await add(1, leader, entry), entry);
      await expectSaved(await add(1, leader, { ...entry, email: 'taylor.typo@example.test' }));
      await expectSaved(await add(1, leader, { first: 'Nameonly', last: 'Guest' }));
      const members = await roster(1);
      expect(members.filter((member) => member.display_name.toLowerCase() === 'taylor typo')).toHaveLength(1);
      expect(members).toContainEqual({ person_id: null, display_name: 'Nameonly Guest' });
    });

    it('lets the office activate somebody another group added by email, who can then be found', async () => {
      const entry = { first: 'Morgan', last: 'Provisional', email: 'morgan.provisional@example.test' };
      await expectSaved(await add(1, await ben(), entry));
      const personId = (await roster(1)).find((member) => member.display_name.toLowerCase() === 'morgan provisional')!.person_id!;

      const leader = await faithful();
      await expectNotAdded(await add(2, leader, entry), entry);
      expect(await search(2, leader, 'morgan')).toContain(NOBODY_FOUND);

      // People lists the inactive profile by name. Only a super administrator who has just signed in may activate it.
      const office = await session(1, 'admin@example.com', true);
      expect(await (await get('/admin/people?q=morgan', office)).text()).toContain(`/admin/people/${personId}`);
      const activated = await post(`/admin/people/${personId}`, 'action=flags&role=member&active=on', office);
      expect(activated.status).toBe(303);

      expect(await search(2, leader, 'morgan')).toContain(addButton(personId));
      await expectSaved(await addFound(2, leader, personId));
      expect((await roster(2)).map((member) => member.person_id)).toContain(personId);
    });

    it('still allows a name-only member when the contact belongs to a household', async () => {
      const entry = { first: 'Jordan', last: 'Household', email: 'household.shared@example.test' };
      await withDb(async (db) => {
        const contact = await upsertContactPoint(db, { kind: 'email', value: entry.email });
        await db.prepare("INSERT INTO household_contact_links (household_id, contact_point_id, source) VALUES (1, ?1, 'test')").bind(contact.id).run();
      });
      const leader = await ben();
      await expectNotAdded(await add(1, leader, entry), entry);
      await expectSaved(await add(1, leader, { first: entry.first, last: entry.last }));
      expect(await roster(1)).toContainEqual({ person_id: null, display_name: 'Jordan Household' });
    });

    it('asks for the country code of a local phone number and keeps the form', async () => {
      const entry = { first: 'Lee', last: 'Local', phone: '202-555-0149' };
      const before = await roster(1);
      const response = await add(1, await ben(), entry, '?saved=1');
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toContain('Start the phone number with + and the country code');
      expect(body).toContain(`name="phone" value="${entry.phone}"`);
      expect(body).toContain('name="first_name" value="Lee"');
      // Also at the top of the page, where it is in view.
      expect(/<div[^>]*data-form-errors[^>]*>[\s\S]*?<\/div>/.exec(body)?.[0]).toMatch(/Phone[^:<]*:\s*Start the phone number with \+/);
      expect(body).not.toContain('data-not-added');
      expect(body).not.toContain('Saved.');
      expect(await roster(1)).toEqual(before);
      await expectSaved(await add(1, await ben(), { ...entry, phone: '+1 202-555-0149' }));
    });

    it('does not let a leader decide a request of another group', async () => {
      const personId = await newPerson('Other Request', 'other.request@example.test');
      const request = await withDb(async (db) => (await db
        .prepare('INSERT INTO group_join_requests (group_id, person_id) VALUES (2, ?1) RETURNING id').bind(personId).first<number>('id'))!);
      const status = () => withDb((db) => db.prepare('SELECT status FROM group_join_requests WHERE id = ?1').bind(request).first<string>('status'));
      try {
        for (const decision of ['approve', 'reject']) {
          // Ben leads group 1 only.
          const response = await post(manage(1), `action=decide&request_id=${request}&decision=${decision}`, await ben());
          expect(response.status).toBe(200);
          expect(await response.text()).toContain('This request was already decided');
          expect(await status()).toBe('pending');
        }
        for (const groupId of [1, 2]) expect((await roster(groupId)).map((member) => Number(member.person_id))).not.toContain(Number(personId));
      } finally {
        await withDb((db) => db.prepare('DELETE FROM group_join_requests WHERE id = ?1').bind(request).run());
      }
    });

    it('does not say Saved on the admin page of a group when nobody was added', async () => {
      const office = await session(1, 'admin@example.com');
      expect(await (await get('/admin/groups/1?saved=1', office)).text()).toContain('Saved.');
      const response = await post('/admin/groups/1?saved=1', 'action=addAdmin&person_id=987654', office);
      expect(response.status).toBe(200);
      expect(await response.text()).not.toContain('Saved.');
    });

    it('names the cause of a refused extension or name', async () => {
      const cases: Array<[Entry, RegExp]> = [
        [{ first: 'Lee', last: 'Local', phone: '+1 202 555 0149 ext 5' }, /Phone[^:<]*: Check the phone number\./],
        [{ first: '-', last: '.', email: 'no.letters@example.test' }, /First name: Enter a name with at least one letter or number\./],
      ];
      for (const [entry, message] of cases) {
        const response = await add(1, await ben(), entry);
        expect(response.status).toBe(200);
        expect(/<div[^>]*data-form-errors[^>]*>[\s\S]*?<\/div>/.exec(await response.text())?.[0]).toMatch(message);
      }
    });

    it('adds the person in the campus of the group, also under All campuses', async () => {
      const leaderId = await newPerson('North Leader', 'north.leader@example.test');
      try {
        await withDb(async (db) => {
          await db.prepare("INSERT INTO campuses (id, slug, name) VALUES (7, 'north', 'North')").run();
          await db.prepare("INSERT INTO groups (id, campus_id, name, description, is_public) VALUES (700, 7, 'North group', '', 1)").run();
          await db.prepare('UPDATE people SET home_campus_id = 7 WHERE id = ?1').bind(leaderId).run();
          await db.prepare('INSERT INTO campus_memberships (campus_id, person_id, active) VALUES (7, ?1, 1) ON CONFLICT DO NOTHING').bind(leaderId).run();
          await db.prepare("INSERT INTO group_members (group_id, campus_id, person_id, display_name, is_admin) VALUES (700, 7, ?1, 'North Leader', 1)").bind(leaderId).run();
        });
        const at = (who: Record<string, string>, campus: string) => ({ cookie: `${who.cookie}; c4c_campus=${campus}` });
        const leader = at(await session(leaderId, 'north.leader@example.test'), 'north');
        const office = at(await session(1, 'admin@example.com'), 'all');

        await expectSaved(await add(700, leader, { first: 'Nia', last: 'North', email: 'nia.north@example.test' }));
        await expectSaved(await add(700, office, { first: 'Omar', last: 'North', email: 'omar.north@example.test' }));
        await expectSaved(await add(700, office, { first: 'Pat', last: 'Nameonly' }));
        const refused = { first: 'Someone', last: 'Else', email: 'nia.north@example.test' };
        await expectNotAdded(await add(700, office, refused), refused);

        const page = await (await get(manage(700), leader)).text();
        for (const name of ['nia north', 'omar north', 'Pat Nameonly']) expect(page).toContain(name);

        // The same for an event, its dates and the attendance link that the hourly job emails.
        const today = todayInTz('America/Chicago');
        await expectSaved(await post(manage(700), new URLSearchParams({
          action: 'save-event', title: 'North supper', recurrence: 'weekly', starts_on: today, start_time: '18:00',
          duration_min: '60', track_attendance: 'on', active: 'on',
        }).toString(), office));
        const withEvent = await (await get(manage(700), leader)).text();
        expect(withEvent).toContain('North supper');
        const { occurrence, member } = await withDb(async (db) => ({
          occurrence: (await db.prepare(`SELECT o.id FROM group_event_occurrences o JOIN group_events e ON e.id = o.event_id
            WHERE e.group_id = 700 AND o.campus_id = 7 ORDER BY o.id`).first<number>('id'))!,
          member: (await db.prepare("SELECT id FROM group_members WHERE group_id = 700 AND display_name = 'Pat Nameonly'").first<number>('id'))!,
        }));
        const raw = 'made-up-attendance-token-north';
        await withDb(async (db) => db.prepare(`INSERT INTO group_attendance_tokens (occurrence_id, campus_id, person_id, token_hash, expires_at)
          VALUES (?1, 7, ?2, ?3, datetime('now', '+72 hours'))`).bind(occurrence, leaderId, await sha256Hex(raw)).run());
        // Opened without a session and without a chosen campus, as from an email.
        const sheet = await get(`/attendance/${raw}`);
        expect(sheet.status).toBe(200);
        expect(await sheet.text()).toContain('Pat Nameonly');
        expect((await post(`/attendance/${raw}`, `token=${raw}&member=${member}`)).status).toBe(303);
        const recorded = await withDb((db) => db.prepare('SELECT campus_id, present FROM group_attendance WHERE occurrence_id = ?1 AND member_id = ?2')
          .bind(occurrence, member).first<{ campus_id: number; present: number }>());
        expect([Number(recorded?.campus_id), Number(recorded?.present)]).toEqual([7, 1]);

        // The campus of the group decides about the link, not the one the request falls back to.
        const groupsOff = (campus: number) => withDb((db) => db.prepare("INSERT INTO campus_modules (campus_id, module_key, enabled) VALUES (?1, 'groups', 0)").bind(campus).run());
        const reset = () => withDb((db) => db.prepare("DELETE FROM campus_modules WHERE module_key = 'groups' AND campus_id IN (1, 7)").run());
        try {
          await groupsOff(1);
          expect((await get('/en/groups')).status).toBe(404);
          expect((await get(`/attendance/${raw}`)).status).toBe(200);
          await reset();
          await withDb((db) => db.prepare('UPDATE campuses SET active = 0 WHERE id = 7').run());
          expect((await get(`/attendance/${raw}`)).status).toBe(404); // a closed campus
          await withDb((db) => db.prepare('UPDATE campuses SET active = 1 WHERE id = 7').run());
          expect((await get(`/attendance/${raw}`)).status).toBe(200);
          await groupsOff(7);
          expect((await get(`/attendance/${raw}`)).status).toBe(404);
          expect((await post(`/attendance/${raw}`, `token=${raw}&member=${member}`)).status).toBe(404);
        } finally {
          await reset();
        }
      } finally {
        // The files share one PostgreSQL database, and others expect a single open campus.
        await withDb(async (db) => {
          await db.prepare("UPDATE groups SET deleted_at = datetime('now') WHERE id = 700").run();
          await db.prepare('UPDATE campuses SET active = 0 WHERE id = 7').run();
        });
      }
    });

    describe('in a second campus', () => {
      const GROUPS = [811, 812] as const;
      const campuses = (personId: number) => withDb(async (db) => (await db
        .prepare('SELECT campus_id, active FROM campus_memberships WHERE person_id = ?1 ORDER BY campus_id').bind(personId)
        .all<{ campus_id: number; active: number }>()).results.map((row) => [Number(row.campus_id), Number(row.active)]));
      const north = async (id: number, email: string, justSignedIn = false, campus = 'uptown') =>
        ({ cookie: `${(await session(id, email, justSignedIn)).cookie}; c4c_campus=${campus}` });
      const northPerson = (name: string, email: string) => withDb(async (db) => (await db
        .prepare('INSERT INTO people (display_name, email, home_campus_id) VALUES (?1, ?2, 8) RETURNING id').bind(name, email).first<number>('id'))!);
      const EMAILS = ['uptown.leader@example.test', 'robin.uptown@example.test', 'gone.uptown@example.test'];
      let leader: Record<string, string>;

      beforeEach(async () => {
        await withDb((db) => db.prepare("INSERT INTO campuses (id, slug, name) VALUES (8, 'uptown', 'Uptown') ON CONFLICT DO NOTHING").run());
        await withDb((db) => db.prepare('UPDATE campuses SET active = 1 WHERE id = 8').run());
        const leaderId = await northPerson('Uptown Leader', EMAILS[0]);
        for (const id of GROUPS) {
          await withDb((db) => db.prepare("INSERT INTO groups (id, campus_id, name, description, is_public) VALUES (?1, 8, 'Uptown group', '', 1) ON CONFLICT DO NOTHING").bind(id).run());
          await withDb((db) => db.prepare("INSERT INTO group_members (group_id, campus_id, person_id, display_name, is_admin) VALUES (?1, 8, ?2, 'Uptown Leader', 1)").bind(id, leaderId).run());
        }
        leader = await north(leaderId, EMAILS[0]);
      });
      // The files share one PostgreSQL database, and others expect a single open campus.
      afterEach(async () => {
        await withDb(async (db) => {
          for (const id of GROUPS) {
            await db.prepare('DELETE FROM group_join_requests WHERE group_id = ?1').bind(id).run();
            await db.prepare('DELETE FROM group_members WHERE group_id = ?1').bind(id).run();
          }
          for (const email of EMAILS) await db.prepare('DELETE FROM people WHERE email = ?1').bind(email).run();
          await db.prepare('UPDATE campuses SET active = 0 WHERE id = 8').run();
        });
      });

      it('the steps of the guide for the office lead to the member list', async () => {
        const entry = { first: 'Noor', last: 'Uptown', email: 'noor.uptown@example.test' };
        await expectSaved(await add(GROUPS[0], leader, entry));
        const personId = (await roster(GROUPS[0])).find((member) => member.display_name === 'noor uptown')!.person_id!;
        await expectNotAdded(await add(GROUPS[1], leader, entry), entry);
        expect(await search(GROUPS[1], leader, 'noor')).toContain(NOBODY_FOUND);

        // With one campus selected People leaves the profile out, so the guide says All campuses.
        const inUptown = await north(1, 'admin@example.com', true);
        expect(await (await get('/admin/people?q=noor', inUptown)).text()).not.toContain(`/admin/people/${personId}`);
        const office = await north(1, 'admin@example.com', true, 'all');
        expect(await (await get('/admin/people?q=noor', office)).text()).toContain(`/admin/people/${personId}`);
        expect(await (await get(`/admin/people/${personId}`, office)).text()).toMatch(/provisional\+[^"<]*@identity\.invalid/);
        await expectSaved(await post(`/admin/people/${personId}`, 'action=flags&role=member&active=on', office));
        expect(await campuses(personId)).toEqual([[8, 1]]);

        expect(await search(GROUPS[1], leader, 'noor')).toContain(addButton(personId));
        await expectSaved(await addFound(GROUPS[1], leader, personId));
        expect(await (await get(manage(GROUPS[1]), leader)).text()).toContain('noor uptown');
      });

      it('a super administrator can add somebody of another campus to this one, as the guide says', async () => {
        const personId = await newPerson('Robin Uptown', EMAILS[1]);
        expect(await search(GROUPS[0], leader, 'robin')).toContain(NOBODY_FOUND);
        const office = await north(1, 'admin@example.com', true, 'all');
        await expectSaved(await post('/admin/campuses', `action=membership&campusId=8&personId=${personId}&role=member&active=on`, office), 'saved=membership');
        expect(await campuses(personId)).toEqual([[1, 1], [8, 1]]);
        expect(await search(GROUPS[0], leader, 'robin')).toContain(addButton(personId));
      });

      it('shows a member whose entry was stored under the main campus once they are added or approved again', async () => {
        const personId = await northPerson('Robin Uptown', EMAILS[1]);
        for (const id of GROUPS) {
          await withDb((db) => db.prepare("INSERT INTO group_members (group_id, campus_id, person_id, display_name) VALUES (?1, 1, ?2, 'Robin Uptown')").bind(id, personId).run());
          expect(await (await get(manage(id), leader)).text()).not.toContain('Robin Uptown');
        }
        await expectSaved(await addFound(GROUPS[0], leader, personId));
        const request = await withDb(async (db) => (await db
          .prepare('INSERT INTO group_join_requests (group_id, campus_id, person_id) VALUES (?1, 8, ?2) RETURNING id').bind(GROUPS[1], personId).first<number>('id'))!);
        await expectSaved(await post(manage(GROUPS[1]), `action=decide&request_id=${request}&decision=approve`, leader));
        for (const id of GROUPS) {
          expect(await (await get(manage(id), leader)).text()).toContain('Robin Uptown');
          expect((await roster(id)).filter((member) => Number(member.person_id) === Number(personId))).toHaveLength(1);
        }
      });

      it('says that a request was already decided, unless the result is the same', async () => {
        const personId = await northPerson('Robin Uptown', EMAILS[1]);
        const ask = () => withDb(async (db) => (await db
          .prepare('INSERT INTO group_join_requests (group_id, campus_id, person_id) VALUES (?1, 8, ?2) RETURNING id').bind(GROUPS[0], personId).first<number>('id'))!);
        const decide = (request: number, decision: string) =>
          post(manage(GROUPS[0]), `action=decide&request_id=${request}&decision=${decision}`, leader);
        const refused = async (response: Response) => {
          expect(response.status).toBe(200);
          const page = await response.text();
          expect(page).toContain('This request was already decided');
          expect(page).not.toContain('Saved.');
        };
        const first = await ask();
        await expectSaved(await decide(first, 'reject'));
        await expectSaved(await decide(first, 'reject')); // a second click
        await refused(await decide(first, 'approve'));
        expect(await roster(GROUPS[0])).toHaveLength(1);
        const second = await ask();
        await expectSaved(await decide(second, 'approve'));
        await expectSaved(await decide(second, 'approve'));
        await refused(await decide(second, 'reject'));
        expect(await roster(GROUPS[0])).toHaveLength(2);
      });

      it('says that nobody was added when the profile is gone', async () => {
        const personId = await northPerson('Gone Uptown', EMAILS[2]);
        const request = await withDb(async (db) => (await db
          .prepare('INSERT INTO group_join_requests (group_id, campus_id, person_id) VALUES (?1, 8, ?2) RETURNING id').bind(GROUPS[0], personId).first<number>('id'))!);
        await withDb((db) => db.prepare("UPDATE people SET deleted_at = datetime('now') WHERE id = ?1").bind(personId).run());
        for (const body of [`action=add-person&person_id=${personId}`, 'action=add-person', `action=decide&request_id=${request}&decision=approve`]) {
          const response = await post(manage(GROUPS[0], '?saved=1'), body, leader);
          expect(response.status).toBe(200);
          const page = await response.text();
          expect([body, page.includes('Nobody was added.'), page.includes('Saved.')]).toEqual([body, true, false]);
        }
        expect(await roster(GROUPS[0])).toHaveLength(1);
      });
    });

    it('shows the notice in Chinese on the Chinese page', async () => {
      const response = await post('/zh/groups/1/manage',
        'action=add-inline&first_name=Casey&last_name=Sample&email=sarah.johnson%40example.com', await ben());
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('未能将此人添加到小组。');
    });
  });
}
