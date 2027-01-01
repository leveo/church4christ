// Prayers and event admins with several campuses, on D1 (test/prayerCampus.test.ts) and PostgreSQL
// (test/pg/prayerCampus.test.ts). The author is a super administrator who belongs to the main
// campus only, which is the default. Made-up data.
import { beforeEach, describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { campusesWithModule, upsertCampusMembership } from '../../src/lib/campusDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import {
  addEventAdmin, decidePrayerItem, deletePrayerItem, isEventAdmin, listChurchPrayers, listEventPrayersForPerson, listGroupPrayersForPerson,
  listMyPrayerItems, listPendingForApprover, postPrayerItem, type PrayerItem, type PrayerScope,
} from '../../src/lib/prayerDb';
import { CampusRequiredError } from '../../src/lib/staffCampus';

const [AUTHOR, LEADER, OUTSIDER] = [7801, 7802, 7803];
const [MAIN, NORTH, SOUTH] = [1, 2, 3];
const GROUP = 7800;
const EVENT = 7800;
const REG = { registration: true } as const;
const nobody = { isSuperAdmin: false };
const superAdmin = { isSuperAdmin: true };

export function prayerCampusCases(open: () => AppDb, guide: string) {
  const at = (campus: number) => scopeDatabase(open(), campus);
  const run = async (...statements: string[]) => { for (const statement of statements) await open().prepare(statement).run(); };
  const block = (name: string) => {
    const found = new RegExp(`-- ${name}\\s+([\\s\\S]*?)\`\`\``).exec(guide);
    if (!found) throw new Error(`docs/upgrade.md has no ${name}`);
    return found[1].split(';').map((part) => part.trim()).filter(Boolean);
  };
  const post = async (db: AppDb, scope: PrayerScope, author = AUTHOR) => Number(await postPrayerItem(db, {
    authorPersonId: author, authorEmail: `person${author}@example.test`, scope, body: `A ${scope} prayer`,
    groupId: scope === 'group' ? GROUP : null, regEventId: scope === 'event' ? EVENT : null, ...REG,
  }));
  const campusOf = async (table: 'prayer_items' | 'event_admins', where: string) =>
    (await open().prepare(`SELECT campus_id FROM ${table} WHERE ${where} ORDER BY id`).all<{ campus_id: number }>()).results.map((row) => Number(row.campus_id));
  const ids = (items: PrayerItem[]) => items.map((item) => Number(item.id)).sort((a, b) => a - b);
  const names = (items: PrayerItem[]) => [...new Set(items.map((item) => item.author_name))];
  const waiting = (db: AppDb, person = LEADER, moderator = nobody) => listPendingForApprover(db, person, moderator, 'en', REG);
  const wall = async (db: AppDb, person: number) => [
    ...await listChurchPrayers(db, 'en', REG), ...await listGroupPrayersForPerson(db, person, 'en', REG),
    ...await listEventPrayersForPerson(db, person, `person${person}@example.test`, 'en', REG),
  ];

  describe('prayers and event admins with several campuses', () => {
    beforeEach(async () => {
      const clean = () => run(
        'DELETE FROM prayer_items', `DELETE FROM event_admins WHERE reg_event_id = ${EVENT}`, `DELETE FROM reg_events WHERE id = ${EVENT}`,
        `DELETE FROM group_members WHERE group_id = ${GROUP}`, `DELETE FROM groups WHERE id = ${GROUP}`,
        `DELETE FROM campus_modules WHERE campus_id IN (${NORTH}, ${SOUTH})`,
      );
      await run("INSERT INTO campuses (id, slug, name) VALUES (2, 'north', 'North') ON CONFLICT DO NOTHING", "INSERT INTO campuses (id, slug, name) VALUES (3, 'south', 'South') ON CONFLICT DO NOTHING");
      const active = (await open().prepare('SELECT id FROM campuses WHERE active = 1').all<{ id: number }>()).results.map((row) => Number(row.id));
      await clean();
      for (const [id, name] of [[AUTHOR, 'Avery Sample'], [LEADER, 'Lee Sample'], [OUTSIDER, 'Ola Sample']] as const) {
        await open().prepare('INSERT INTO people (id, display_name, email) VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING').bind(id, name, `person${id}@example.test`).run();
      }
      for (const personId of [LEADER, OUTSIDER]) await upsertCampusMembership(open(), { campusId: NORTH, personId, role: 'member', finance: false, adminAreas: [], active: true });
      await run(
        `INSERT INTO groups (id, campus_id, name) VALUES (${GROUP}, ${NORTH}, 'North circle')`,
        `INSERT INTO group_members (group_id, campus_id, person_id, display_name, is_admin) VALUES (${GROUP}, ${NORTH}, ${AUTHOR}, 'Avery', 0), (${GROUP}, ${NORTH}, ${LEADER}, 'Lee', 1)`,
        `INSERT INTO reg_events (id, campus_id, starts_at, active) VALUES (${EVENT}, ${NORTH}, '2099-01-01 10:00:00', 1)`,
      );
      for (const person of [AUTHOR, LEADER]) await addEventAdmin(open(), EVENT, person);
      return async () => {
        await clean();
        for (const id of active) await open().prepare('UPDATE campuses SET active = 1 WHERE id = ?1').bind(id).run();
      };
    });

    it('shows a prayer in its campus with the name of an author who is not a member there, and nowhere else', async () => {
      expect(await open().prepare(`SELECT campus_id FROM campus_memberships WHERE person_id = ${AUTHOR} AND campus_id = ${NORTH}`).first()).toBeNull();
      const [group, event] = [await post(open(), 'group'), await post(open(), 'event')];
      const church = await post(at(NORTH), 'church');
      expect(await campusOf('prayer_items', '1 = 1')).toEqual([NORTH, NORTH, NORTH]);

      // Waiting: the leader sees what they may decide, a super administrator everything of the campus.
      expect([ids(await waiting(at(NORTH))), names(await waiting(at(NORTH)))]).toEqual([[group, event], ['Avery Sample']]);
      expect(ids(await waiting(at(NORTH), AUTHOR, superAdmin))).toEqual([group, event, church]);
      for (const campus of [MAIN, SOUTH]) expect([await waiting(at(campus)), await waiting(at(campus), AUTHOR, superAdmin)]).toEqual([[], []]);
      expect(await waiting(at(NORTH), OUTSIDER)).toEqual([]);
      expect(await wall(at(NORTH), LEADER)).toEqual([]);

      const decide = (db: AppDb, itemId: number, moderator = nobody) => decidePrayerItem(db, { itemId, approve: true, approverId: LEADER, moderator, ...REG });
      expect(await decide(at(SOUTH), group, superAdmin)).toBe(false);
      await expect(decide(at(NORTH), church)).rejects.toThrow('not_authorized');
      expect([await decide(at(NORTH), group), await decide(at(NORTH), event), await decide(at(NORTH), church, superAdmin)]).toEqual([true, true, true]);
      expect(await waiting(at(NORTH), LEADER, superAdmin)).toEqual([]);

      const shown = await wall(at(NORTH), LEADER);
      expect([ids(shown), names(shown)]).toEqual([[group, event, church], ['Avery Sample']]);
      expect(Object.keys(shown[0]).sort()).toEqual([
        'author_name', 'author_person_id', 'body', 'created_at', 'event_title', 'group_id', 'group_name', 'id', 'reg_event_id', 'scope', 'status',
      ]);
      // Somebody else of the campus sees the church prayer only; the other campuses nothing.
      expect(ids(await wall(at(NORTH), OUTSIDER))).toEqual([church]);
      for (const campus of [MAIN, SOUTH]) for (const person of [AUTHOR, LEADER]) expect(await wall(at(campus), person)).toEqual([]);
      expect(ids(await wall(open(), LEADER))).toEqual([group, event, church]);
    });

    it('needs a campus for a church prayer when several are active, and uses the only active one', async () => {
      await expect(post(open(), 'church')).rejects.toBeInstanceOf(CampusRequiredError);
      expect(await campusOf('prayer_items', '1 = 1')).toEqual([]);
      await run(`UPDATE campuses SET active = 0 WHERE id <> ${NORTH}`);
      await post(open(), 'church');
      expect(await campusOf('prayer_items', '1 = 1')).toEqual([NORTH]);
      await run("UPDATE prayer_items SET status = 'approved'");
      expect(names(await listChurchPrayers(at(NORTH), 'en', REG))).toEqual(['Avery Sample']);
    });

    it('shows and deletes a private prayer in every campus, for its author alone', async () => {
      const own = await post(open(), 'private');
      const inNorth = await post(at(NORTH), 'private');
      const church = await post(at(NORTH), 'church');
      const mine = async (db: AppDb, person = AUTHOR) => ids(await listMyPrayerItems(db, person, 'en', REG));
      expect(await mine(open())).toEqual([own, inNorth, church]);
      expect(await mine(at(NORTH))).toEqual([own, inNorth, church]);
      for (const campus of [MAIN, SOUTH]) expect(await mine(at(campus))).toEqual([own, inNorth]);
      // A group leader and even a super administrator of another campus do not reach it.
      for (const moderator of [nobody, superAdmin]) {
        expect(await mine(at(SOUTH), LEADER)).toEqual([]);
        expect(ids(await waiting(at(SOUTH), LEADER, moderator))).toEqual([]);
        expect(await deletePrayerItem(at(SOUTH), { itemId: inNorth, actorId: LEADER, moderator, ...REG })).toBe(false);
      }
      expect(ids(await wall(at(NORTH), AUTHOR))).toEqual([]);
      // The others keep their campus, also for the author.
      expect(await deletePrayerItem(at(SOUTH), { itemId: church, actorId: AUTHOR, moderator: nobody, ...REG })).toBe(false);
      expect(await deletePrayerItem(at(SOUTH), { itemId: inNorth, actorId: AUTHOR, moderator: nobody, ...REG })).toBe(true);
      expect(await mine(at(NORTH))).toEqual([own, church]);
    });

    it('stores an event admin in the campus of the event, and the guide corrects older entries', async () => {
      expect(await campusOf('event_admins', `reg_event_id = ${EVENT}`)).toEqual([NORTH, NORTH]);
      expect([await isEventAdmin(at(NORTH), EVENT, LEADER), await isEventAdmin(at(SOUTH), EVENT, LEADER)]).toEqual([true, false]);
      await addEventAdmin(at(SOUTH), EVENT, OUTSIDER); // not an event of that campus
      expect(await isEventAdmin(open(), EVENT, OUTSIDER)).toBe(false);

      // As an earlier version stored them. Adding the person again repairs one.
      const old = () => run(`UPDATE event_admins SET campus_id = ${MAIN} WHERE reg_event_id = ${EVENT}`);
      await old();
      expect(await isEventAdmin(at(NORTH), EVENT, LEADER)).toBe(false);
      await addEventAdmin(at(NORTH), EVENT, LEADER);
      expect(await campusOf('event_admins', `reg_event_id = ${EVENT}`)).toEqual([MAIN, NORTH]);

      await old();
      const find = async () => (await open().prepare(block('find-event-admins')[0]).all<Record<string, number>>()).results
        .map((row) => [row.event_id, row.person_id, row.stored_campus, row.right_campus].map(Number));
      const listed = [[EVENT, AUTHOR, MAIN, NORTH], [EVENT, LEADER, MAIN, NORTH]];
      expect(await find()).toEqual(listed);
      expect(await find()).toEqual(listed); // it only reads
      for (let again = 0; again < 2; again++) {
        for (const statement of block('correct-event-admins')) await run(statement);
        expect([await find(), await campusOf('event_admins', `reg_event_id = ${EVENT}`)]).toEqual([[], [NORTH, NORTH]]);
      }
    });

    it('knows the campuses where a feature is switched on', async () => {
      const all = [{ id: MAIN }, { id: NORTH }, { id: SOUTH }];
      const on = async (module: string | null) => (await campusesWithModule(open(), all, module)).map((campus) => campus.id);
      await run(`INSERT INTO campus_modules (campus_id, module_key, enabled) VALUES (${NORTH}, 'groups', 0), (${NORTH}, 'portal', 1)`);
      // South has no switches of its own, so it has every feature of the site.
      expect([await on('groups'), await on('portal'), await on(null)]).toEqual([[MAIN, SOUTH], [MAIN, NORTH, SOUTH], [MAIN, NORTH, SOUTH]]);
    });
  });
}
