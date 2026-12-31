// Adding a person to a group with contact details that need a check: the page must say that
// nobody was added, and each way out that it names must work. Run against the built worker on
// D1 (test/e2e) and PostgreSQL (test/e2e-pg).
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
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

async function expectSaved(response: Response) {
  expect(response.status).toBe(303);
  expect(response.headers.get('location')).toContain('saved=1');
}

/** The page after a refused add. It must not claim a save, and must keep the form filled in. */
async function expectNotAdded(response: Response, entry: Entry): Promise<string> {
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).toContain(NOT_ADDED);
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
      expect(body).not.toContain(NOT_ADDED);
      expect(body).not.toContain('Saved.');
      expect(await roster(1)).toEqual(before);
      await expectSaved(await add(1, await ben(), { ...entry, phone: '+1 202-555-0149' }));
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

    it('shows the notice in Chinese on the Chinese page', async () => {
      const response = await post('/zh/groups/1/manage',
        'action=add-inline&first_name=Casey&last_name=Sample&email=sarah.johnson%40example.com', await ben());
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('未能将此人添加到小组。');
    });
  });
}
