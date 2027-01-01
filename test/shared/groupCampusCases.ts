// A group's records stay in the campus of the group, also when they are written through an
// unscoped database (All campuses, the hourly job, an emailed link), and the queries in
// docs/upgrade.md correct the ones stored under the main campus before. D1 and PostgreSQL.
// Made-up data.
import { beforeEach, describe, expect, it } from 'vitest';
import { setPersonFlags } from '../../src/lib/adminDb';
import type { AppDb } from '../../src/lib/appDb';
import { upsertCampusMembership } from '../../src/lib/campusDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { addDays, todayInTz } from '../../src/lib/dates';
import { createAttendanceToken, getAttendanceMap, saveAttendance, verifyAttendanceToken } from '../../src/lib/groupAttendance';
import {
  addMemberByPerson, addMemberInline, createGroup, createJoinRequest, decideJoinRequest, listJoinRequests, listMembers, removeMember,
} from '../../src/lib/groupDb';
import {
  createEvent, ensureOccurrences, getEvent, listEventsForGroup, listUpcomingOccurrencesForGroup, topUpOccurrences,
} from '../../src/lib/groupEventDb';
import { listGroupFiles, saveGroupFile } from '../../src/lib/groupFiles';
import { createSpecialEvent, linkSpecialEvent, listLinkableEvents, listSpecialEventsForGroup } from '../../src/lib/groupRegDb';
import { listEventPrayersForPerson, listGroupPrayersForPerson, listPendingForApprover, postPrayerItem } from '../../src/lib/prayerDb';
import { CampusRequiredError } from '../../src/lib/staffCampus';

const GROUP = 7700;
const PEOPLE = [7701, 7702, 7703] as const;
const TABLES = [
  'group_members', 'group_events', 'group_event_occurrences', 'group_attendance', 'group_attendance_tokens',
  'group_join_requests', 'group_files', 'group_reg_events',
] as const;
const bucket = { put: async () => null, get: async () => null, delete: async () => undefined } as never;

export function groupCampusCases(open: () => AppDb, guide: string) {
  const block = (name: string) => {
    const found = new RegExp(`-- ${name}\\s+([\\s\\S]*?)\`\`\``).exec(guide);
    if (!found) throw new Error(`docs/upgrade.md has no ${name}`);
    return found[1].split(';').map((part) => part.trim()).filter(Boolean);
  };
  const correct = async () => {
    for (const statement of block('correct-group-campus')) await open().prepare(statement).run();
  };
  const find = async <T>(name: string) => (await open().prepare(block(name)[0]).all<T>()).results;
  const findMembers = () => find<{ member_id: number; name: string; group_campus: number; stored_campus: number }>('find-group-members');
  const findRegistrations = () => find<{ group_id: number; event_id: number }>('find-group-registrations');
  const findRecords = () => find<Record<string, number | string>>('find-group-records');
  const campuses = async (table: string) => (await open().prepare(`SELECT DISTINCT campus_id FROM ${table} ORDER BY campus_id`)
    .all<{ campus_id: number }>()).results.map((row) => Number(row.campus_id));
  const north = () => scopeDatabase(open(), 2);

  const joinNorth = (personId: number, active = true) =>
    upsertCampusMembership(open(), { campusId: 2, personId, role: 'member', finance: false, adminAreas: [], active });

  describe('records of a group in a second campus', () => {
    beforeEach(async () => {
      const db = open();
      for (const table of [...TABLES].reverse()) if (table !== 'group_members' && table !== 'group_events' && table !== 'group_event_occurrences') await db.prepare(`DELETE FROM ${table}`).run();
      for (const table of ['group_event_occurrences', 'group_events', 'group_members']) await db.prepare(`DELETE FROM ${table}`).run();
      await db.prepare("INSERT INTO campuses (id, slug, name) VALUES (2, 'north', 'North') ON CONFLICT DO NOTHING").run();
      await db.prepare(`INSERT INTO groups (id, campus_id, name) VALUES (${GROUP}, 2, 'North group') ON CONFLICT DO NOTHING`).run();
      for (const id of PEOPLE) {
        await db.prepare("INSERT INTO people (id, display_name, email) VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING")
          .bind(id, `Person ${id}`, `person${id}@example.test`).run();
      }
    });

    /** One record of every kind, all written without a selected campus. */
    async function writeAll() {
      const db = open();
      const member = await addMemberByPerson(db, GROUP, PEOPLE[0], true);
      await addMemberInline(db, GROUP, { firstName: 'Name', lastName: 'Only', email: null, phone: null });
      await createJoinRequest(db, GROUP, PEOPLE[1]);
      await decideJoinRequest(db, (await listJoinRequests(db, GROUP))[0].id, true, PEOPLE[0]);
      const today = todayInTz('America/Chicago');
      const event = await createEvent(db, GROUP, {
        title: 'Study', description: '', location: null, recurrence: 'weekly', startsOn: today, startTime: '19:00',
        durationMin: 60, endsOn: null, trackAttendance: true,
      });
      const row = (await getEvent(db, event))!;
      await ensureOccurrences(db, row, addDays(today, 7));
      await topUpOccurrences(db, [row], addDays(today, 14)); // the hourly job
      const occurrence = (await listUpcomingOccurrencesForGroup(db, GROUP))[0].id;
      await saveAttendance(db, occurrence, [member], PEOPLE[0]);
      const token = await createAttendanceToken(db, occurrence, PEOPLE[0]);
      await saveGroupFile(db, bucket, { groupId: GROUP, uploadedBy: PEOPLE[0], file: new File(['x'], 'notes.pdf', { type: 'application/pdf' }) });
      await createSpecialEvent(db, GROUP, { title_en: 'Retreat', starts_at: '2099-01-01 18:00:00' });
      return { member, event, occurrence, token };
    }

    /** What a leader who works in the group's own campus sees. */
    async function expectVisible({ member, occurrence, token }: Awaited<ReturnType<typeof writeAll>>) {
      expect((await listMembers(north(), GROUP)).map((m) => m.display_name).sort()).toEqual(['Name Only', 'Person 7701', 'Person 7702']);
      expect(await listEventsForGroup(north(), GROUP)).toHaveLength(1);
      expect(await listUpcomingOccurrencesForGroup(north(), GROUP)).toHaveLength(3);
      expect(Number((await getAttendanceMap(north(), occurrence))[member])).toBe(1);
      expect(await verifyAttendanceToken(north(), token)).not.toBeNull();
      expect(await open().prepare(`SELECT COUNT(*) AS n FROM group_files WHERE campus_id = 2`).first('n').then(Number)).toBe(1);
    }

    it('are stored in the campus of the group when no campus is selected', async () => {
      const written = await writeAll();
      for (const table of TABLES) expect([table, await campuses(table)]).toEqual([table, [2]]);
      await expectVisible(written);
      expect((await listSpecialEventsForGroup(north(), GROUP, 'en')).map((e) => e.title)).toEqual(['Retreat']);
      expect(await listGroupFiles(north(), GROUP)).toHaveLength(1);
      expect(await findRegistrations()).toEqual([]);
      expect(await findMembers()).toEqual([]);
      expect(await findRecords()).toEqual([]);
    });

    it('are found and corrected by the queries in the upgrade guide, also when they run twice', async () => {
      const written = await writeAll();
      // A group of the main campus is not touched.
      await open().prepare("INSERT INTO groups (id, campus_id, name) VALUES (7799, 1, 'Main group') ON CONFLICT DO NOTHING").run();
      const main = await addMemberByPerson(open(), 7799, PEOPLE[2]);
      for (const table of TABLES) await open().prepare(`UPDATE ${table} SET campus_id = 1`).run();
      expect(await listMembers(north(), GROUP)).toEqual([]);

      const found = await findMembers();
      expect(found.map((row) => [row.name, Number(row.stored_campus), Number(row.group_campus)]))
        .toEqual([['Person 7701', 1, 2], ['Name Only', 1, 2], ['Person 7702', 1, 2]]);
      const [counted, ...others] = await findRecords();
      expect(others).toEqual([]);
      expect(Object.fromEntries(Object.entries(counted).map(([key, value]) => [key, key === 'group_name' ? value : Number(value)]))).toEqual({
        group_id: GROUP, group_name: 'North group', events: 1, dates: 3, attendance: 3, attendance_links: 1, join_requests: 1, files: 1, registration_links: 1,
      });

      for (let run = 0; run < 2; run++) {
        await correct();
        await expectVisible(written);
        expect(await findMembers()).toEqual([]);
        expect(await findRecords()).toEqual([]);
        expect(Number(await open().prepare('SELECT campus_id FROM group_members WHERE id = ?1').bind(main).first('campus_id'))).toBe(1);
      }
    });

    it('return to the campus of the group when the event and its attendance are saved again', async () => {
      const { member, event, occurrence } = await writeAll();
      for (const table of ['group_event_occurrences', 'group_attendance']) await open().prepare(`UPDATE ${table} SET campus_id = 1`).run();
      await ensureOccurrences(open(), (await getEvent(open(), event))!, addDays(todayInTz('America/Chicago'), 14));
      await saveAttendance(open(), occurrence, [member], PEOPLE[0]);
      expect(await campuses('group_event_occurrences')).toEqual([2]);
      expect(await campuses('group_attendance')).toEqual([2]);
    });

    it('leave a join request open when the profile is not in this campus, instead of approving nobody', async () => {
      await open().prepare('DELETE FROM campus_memberships WHERE campus_id = 2 AND person_id = ?1').bind(PEOPLE[1]).run();
      await createJoinRequest(open(), GROUP, PEOPLE[1]);
      const { id } = await open().prepare('SELECT id FROM group_join_requests').first<{ id: number }>() ?? { id: 0 };
      await expect(decideJoinRequest(north(), id, true, PEOPLE[0])).rejects.toThrow('person_not_found');
      expect(await open().prepare('SELECT status FROM group_join_requests WHERE id = ?1').bind(id).first('status')).toBe('pending');
      expect(await listMembers(open(), GROUP)).toEqual([]);
    });

    it('do not offer a registration event of another campus, and the guide finds one linked before', async () => {
      const db = open();
      const id = (await db.prepare(`INSERT INTO reg_events (campus_id, starts_at, active) VALUES (1, '2099-02-01 18:00:00', 1) RETURNING id`)
        .first<number>('id'))!;
      try {
        expect((await listLinkableEvents(db, GROUP)).map((e) => Number(e.id))).not.toContain(Number(id));
        await linkSpecialEvent(db, GROUP, id);
        expect(await campuses('group_reg_events')).toEqual([2]);
        expect((await findRegistrations()).map((row) => [Number(row.group_id), Number(row.event_id)])).toEqual([[GROUP, Number(id)]]);
      } finally {
        await db.prepare('DELETE FROM group_reg_events WHERE reg_event_id = ?1').bind(id).run();
        await db.prepare('DELETE FROM reg_events WHERE id = ?1').bind(id).run();
      }
    });

    it('keep one entry when the same person is already in the group in the right campus', async () => {
      const db = open();
      const hidden = await addMemberByPerson(db, GROUP, PEOPLE[0], true);
      const hide = () => db.prepare('UPDATE group_members SET campus_id = 1 WHERE id = ?1').bind(hidden).run();
      await joinNorth(PEOPLE[0]);
      // Adding the person again shows the entry that was hidden, from the search or by a join request.
      const request = async () => {
        await createJoinRequest(north(), GROUP, PEOPLE[0]);
        await decideJoinRequest(north(), (await listJoinRequests(north(), GROUP))[0].id, true, PEOPLE[1]);
      };
      for (const again of [() => addMemberByPerson(north(), GROUP, PEOPLE[0]), () => addMemberByPerson(db, GROUP, PEOPLE[0]), request]) {
        await hide();
        expect(await listMembers(north(), GROUP)).toEqual([]);
        await again();
        expect((await listMembers(north(), GROUP)).map((m) => [Number(m.id), m.is_admin])).toEqual([[Number(hidden), 1]]);
      }
      expect(await listJoinRequests(north(), GROUP)).toEqual([]);
      await hide();
      // An entry removed earlier stays removed, and one typed by name stays a separate entry.
      const earlier = await db.prepare("INSERT INTO group_members (group_id, campus_id, person_id, display_name, removed_at) VALUES (?1, 2, ?2, 'Person 7701', '2026-01-01 00:00:00') RETURNING id")
        .bind(GROUP, PEOPLE[0]).first<number>('id');
      const typed = await addMemberInline(north(), GROUP, { firstName: 'Person', lastName: '7701', email: null, phone: null });
      await correct();
      const entries = await listMembers(north(), GROUP);
      expect(entries.map((m) => Number(m.id)).sort()).toEqual([Number(hidden), Number(typed)].sort());
      expect(entries.map((m) => Number(m.id))).not.toContain(Number(earlier));
      await removeMember(north(), typed);
      expect((await listMembers(north(), GROUP)).map((m) => Number(m.id))).toEqual([Number(hidden)]);
    });
  });

  describe('a new group and the prayers of a group', () => {
    const input = { name: 'New circle', description: '', isPublic: true, kind: 'fellowship', termLabel: null, termStart: null, termEnd: null } as const;
    const stored = async () => (await open().prepare("SELECT campus_id FROM groups WHERE name = 'New circle' ORDER BY id").all<{ campus_id: number }>())
      .results.map((row) => Number(row.campus_id));

    beforeEach(async () => {
      const db = open();
      await db.prepare("INSERT INTO campuses (id, slug, name) VALUES (2, 'north', 'North') ON CONFLICT DO NOTHING").run();
      const active = (await db.prepare('SELECT id FROM campuses WHERE active = 1').all<{ id: number }>()).results.map((row) => Number(row.id));
      return async () => {
        await open().prepare("DELETE FROM groups WHERE name = 'New circle'").run();
        for (const id of active) await open().prepare('UPDATE campuses SET active = 1 WHERE id = ?1').bind(id).run();
      };
    });

    it('needs a campus when several are active, and uses the only active one', async () => {
      await expect(createGroup(open(), input)).rejects.toBeInstanceOf(CampusRequiredError);
      expect(await stored()).toEqual([]);
      await createGroup(north(), input);
      expect(await stored()).toEqual([2]);
      await open().prepare('UPDATE campuses SET active = 0 WHERE id <> 2').run();
      await createGroup(open(), input);
      expect(await stored()).toEqual([2, 2]);
    });

    it('stores a prayer in the campus of its group or event, and the guide corrects one stored before', async () => {
      const db = open();
      await db.prepare(`INSERT INTO groups (id, campus_id, name) VALUES (${GROUP}, 2, 'North group') ON CONFLICT DO NOTHING`).run();
      for (const id of PEOPLE) {
        await db.prepare('INSERT INTO people (id, display_name, email) VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING')
          .bind(id, `Person ${id}`, `person${id}@example.test`).run();
        await joinNorth(id);
      }
      await db.prepare('DELETE FROM prayer_items').run();
      await db.prepare(`DELETE FROM group_members WHERE group_id = ${GROUP}`).run();
      await addMemberByPerson(db, GROUP, PEOPLE[0], true);
      await addMemberByPerson(db, GROUP, PEOPLE[1]);
      const event = await createSpecialEvent(db, GROUP, { title_en: 'Prayer retreat', starts_at: '2099-01-01 18:00:00' });
      for (const person of [PEOPLE[0], PEOPLE[1]]) await db.prepare('INSERT INTO event_admins (reg_event_id, campus_id, person_id) VALUES (?1, 2, ?2)').bind(event, person).run();
      const post = (scope: 'group' | 'event' | 'private') => postPrayerItem(db, {
        authorPersonId: PEOPLE[1], authorEmail: 'person7702@example.test', scope, body: 'For our circle',
        groupId: scope === 'group' ? GROUP : null, regEventId: scope === 'event' ? event : null, registration: true,
      });
      const ids = [Number(await post('group')), Number(await post('event'))];
      const own = await post('private');
      const waiting = async () => (await listPendingForApprover(north(), PEOPLE[0], { isSuperAdmin: false }, 'en', { registration: true })).map((item) => Number(item.id)).sort((a, b) => a - b);
      expect(await waiting()).toEqual(ids);
      await db.prepare("UPDATE prayer_items SET campus_id = 1, status = 'approved' WHERE id <> ?1").bind(own).run();
      const shown = async () => [
        ...await listGroupPrayersForPerson(north(), PEOPLE[0], 'en', { registration: true }),
        ...await listEventPrayersForPerson(north(), PEOPLE[0], 'person7701@example.test', 'en', { registration: true }),
      ].map((item) => Number(item.id));
      expect(await shown()).toEqual([]);
      expect((await find<{ id: number }>('find-prayers')).map((row) => Number(row.id))).toEqual(ids);
      for (let run = 0; run < 2; run++) {
        for (const statement of block('correct-prayers')) await db.prepare(statement).run();
        expect(await shown()).toEqual(ids);
        expect(await find('find-prayers')).toEqual([]);
      }
      // A prayer without a group is not touched.
      expect(Number(await db.prepare('SELECT campus_id FROM prayer_items WHERE id = ?1').bind(own).first('campus_id'))).toBe(1);
      await db.prepare('DELETE FROM prayer_items').run();
      await db.prepare('DELETE FROM event_admins WHERE reg_event_id = ?1').bind(event).run();
    });
  });

  describe('activating a profile', () => {
    const PERSON = 7710;
    const memberships = async () => (await open().prepare('SELECT campus_id, role, active FROM campus_memberships WHERE person_id = ?1 ORDER BY campus_id')
      .bind(PERSON).all<{ campus_id: number; role: string; active: number }>()).results.map((row) => [Number(row.campus_id), row.role, Number(row.active)]);
    /** A profile as a group or the newcomer form of that campus creates it. */
    const create = (campus: number, active = 0) => open()
      .prepare("INSERT INTO people (id, display_name, email, active, home_campus_id) VALUES (?1, 'robin sample', 'provisional+robin@identity.invalid', ?2, ?3)")
      .bind(PERSON, active, campus).run();

    beforeEach(async () => {
      await open().prepare('DELETE FROM people WHERE id = ?1').bind(PERSON).run();
      for (const [id, slug] of [[2, 'north'], [3, 'south']] as const) {
        await open().prepare('INSERT INTO campuses (id, slug, name) VALUES (?1, ?2, ?2) ON CONFLICT DO NOTHING').bind(id, slug).run();
      }
      return async () => { await open().prepare('DELETE FROM people WHERE id = ?1').bind(PERSON).run(); };
    });

    it('activates the campus of the profile and adds no other', async () => {
      for (const campus of [2, 1]) {
        await open().prepare('DELETE FROM people WHERE id = ?1').bind(PERSON).run();
        await create(campus);
        expect(await memberships()).toEqual([[campus, 'member', 0]]);
        await setPersonFlags(open(), PERSON, { role: 'member', active: true, superAdmin: false, adminAreas: [] });
        expect(await memberships()).toEqual([[campus, 'member', 1]]);
      }
    });

    it('leaves a membership alone that a campus ended or keeps', async () => {
      const save = (active: boolean) => setPersonFlags(open(), PERSON, { role: 'member', active, superAdmin: false, adminAreas: [] });
      const member = (campusId: number, active: boolean) =>
        upsertCampusMembership(open(), { campusId, personId: PERSON, role: 'admin', finance: false, adminAreas: ['groups'], active });
      await create(2);
      await member(3, true);
      await open().prepare("UPDATE campus_memberships SET created_at = '2030-01-01 00:00:00' WHERE campus_id = 3 AND person_id = ?1").bind(PERSON).run();
      await member(3, false); // South ended it
      await save(true);
      expect(await memberships()).toEqual([[2, 'member', 1], [3, 'admin', 0]]);
      await save(false);
      await save(true);
      expect(await memberships()).toEqual([[2, 'member', 1], [3, 'admin', 0]]);
      // Saved as inactive from the start, so nothing was changed since.
      await open().prepare('DELETE FROM campus_memberships WHERE campus_id = 3 AND person_id = ?1').bind(PERSON).run();
      await member(3, false);
      await save(true);
      expect(await memberships()).toEqual([[2, 'member', 1], [3, 'admin', 0]]);
    });

    it('lets the main campus decide about somebody of another campus, unless they have a role there', async () => {
      const save = (active: boolean, role: 'member' | 'editor' = 'member') =>
        setPersonFlags(open(), PERSON, { role, active, superAdmin: false, adminAreas: [] });
      const main = (active: boolean) =>
        upsertCampusMembership(open(), { campusId: 1, personId: PERSON, role: 'member', finance: false, adminAreas: [], active });
      await create(2);
      // Activated in the main campus only, as before this change; the form repairs it.
      await main(true);
      await open().prepare('UPDATE people SET active = 1 WHERE id = ?1').bind(PERSON).run();
      await main(false); // the office ends the wrong one
      await save(true);
      expect(await memberships()).toEqual([[1, 'member', 0], [2, 'member', 1]]);
      await main(true);
      for (const active of [false, true]) {
        await save(active);
        expect(await memberships()).toEqual([[1, 'member', 1], [2, 'member', 1]]);
      }
      await main(false);
      await save(true, 'editor');
      expect(await memberships()).toEqual([[1, 'editor', 1], [2, 'member', 1]]);
    });

    it('leaves a membership alone that the campus of the profile ended, and one of somebody switched off', async () => {
      await create(2);
      await setPersonFlags(open(), PERSON, { role: 'member', active: false });
      expect(await memberships()).toEqual([[2, 'member', 0]]);
      // Older than the change that ended it.
      await open().prepare("UPDATE campus_memberships SET created_at = '2030-01-01 00:00:00' WHERE person_id = ?1").bind(PERSON).run();
      await joinNorth(PERSON, false);
      await setPersonFlags(open(), PERSON, { role: 'member', active: true });
      expect(await memberships()).toEqual([[2, 'member', 0]]);
    });

    it('switches somebody of the main campus on and off there', async () => {
      await create(1, 1);
      for (const active of [false, true]) {
        await setPersonFlags(open(), PERSON, { role: 'member', active, superAdmin: false, adminAreas: [] });
        expect(await memberships()).toEqual([[1, 'member', Number(active)]]);
      }
    });

    it('counts finance and an area as a grant for the main campus', async () => {
      for (const grant of [{ finance: true }, { adminAreas: ['newcomers'] }]) {
        for (const listed of [false, true]) {
          await open().prepare('DELETE FROM people WHERE id = ?1').bind(PERSON).run();
          await create(2, 1);
          if (listed) await upsertCampusMembership(open(), { campusId: 1, personId: PERSON, role: 'member', finance: false, adminAreas: [], active: false });
          await setPersonFlags(open(), PERSON, { role: 'member', active: true, ...grant });
          expect([grant, listed, await memberships()]).toEqual([grant, listed, [[1, 'member', 1], [2, 'member', 1]]]);
        }
      }
    });

    it('adds the main campus only with a role or grant for it', async () => {
      await create(2, 1);
      await setPersonFlags(open(), PERSON, { role: 'member', active: false });
      expect(await memberships()).toEqual([[2, 'member', 1]]);
      await setPersonFlags(open(), PERSON, { role: 'editor', active: true });
      expect(await memberships()).toEqual([[1, 'editor', 1], [2, 'member', 1]]);
      await setPersonFlags(open(), PERSON, { role: 'member' });
      expect(await memberships()).toEqual([[1, 'member', 1], [2, 'member', 1]]);
    });
  });
}
