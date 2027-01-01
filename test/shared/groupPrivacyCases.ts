// The people search of a group and the owner check of an attendance link, on D1 and
// PostgreSQL. Made-up data.
import { beforeEach, describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { todayInTz } from '../../src/lib/dates';
import { createAttendanceToken, verifyAttendanceToken } from '../../src/lib/groupAttendance';
import { canAddToGroup, searchPeopleForGroup, shortEmail } from '../../src/lib/groupDb';
import { getOccurrenceWithEvent } from '../../src/lib/groupEventDb';
import { GROUP_CONTACT_ADDS, GROUP_SEARCHES, limitedGroupSearch, STAFF_CONTACT_ADDS, takeGroupContactAdd } from '../../src/lib/groupSearchLimit';

const GROUP = 8800;
const NORTH = 8899; // a group in campus 2
const LEADER = 8801;

export function groupPrivacyCases(open: () => AppDb) {
  const run = async (...statements: string[]) => {
    for (const sql of statements) await open().prepare(sql).run();
  };
  /** The people found; each of them can also be added by number. */
  const search = async (q: string, groupId = GROUP) => {
    const ids = (await searchPeopleForGroup(open(), groupId, q)).map((p) => p.id);
    for (const id of ids) expect(await canAddToGroup(open(), groupId, id), `add ${id}`).toBe(true);
    return ids;
  };
  const canAdd = (id: number | null, groupId = GROUP) => canAddToGroup(open(), groupId, id);
  /** A birthday the given number of years ago, moved by some days. */
  const born = (years: number, days = 0) => {
    const [y, m, d] = todayInTz().split('-').map(Number);
    return new Date(Date.UTC(y - years, m - 1, d + days)).toISOString().slice(0, 10);
  };

  beforeEach(async () => {
    await run(
      `DELETE FROM group_attendance_tokens WHERE person_id BETWEEN 8800 AND 8899`,
      `DELETE FROM group_event_occurrences WHERE id = ${GROUP}`,
      `DELETE FROM group_events WHERE id = ${GROUP}`,
      `DELETE FROM group_members WHERE group_id = ${GROUP}`,
      `DELETE FROM groups WHERE id IN (${GROUP}, ${NORTH})`,
      `DELETE FROM household_members WHERE household_id = ${GROUP}`,
      `DELETE FROM households WHERE id = ${GROUP}`,
      `DELETE FROM campus_memberships WHERE person_id BETWEEN 8800 AND 8899`,
      `DELETE FROM people WHERE id BETWEEN 8800 AND 8899`,
      `INSERT INTO campuses (id, slug, name) VALUES (2, 'north', 'North') ON CONFLICT DO NOTHING`,
      `INSERT INTO people (id, display_name, email) VALUES
        (${LEADER}, 'Lena Leader', 'lena.leader@example.test'),
        (8802, 'Robin Quill', 'robinq1@example.test'),
        (8803, 'Robin Quill', 'robinq2@example.test'),
        (8804, '溪石', 'xishi.demo@example.test'),
        (8805, '강솔', 'sol.demo@example.test'),
        (8806, 'Quillon 100%', 'percent.demo@example.test')`,
      `INSERT INTO groups (id, campus_id, name) VALUES (${GROUP}, 1, 'River Group'), (${NORTH}, 2, 'North Group')`,
    );
  });

  describe('people search of a group', () => {
    it('returns a short address', async () => {
      expect(await searchPeopleForGroup(open(), GROUP, 'ROBIN qu')).toEqual([
        { id: 8802, display_name: 'Robin Quill', email: 'r***@example.test' },
        { id: 8803, display_name: 'Robin Quill', email: 'r***@example.test' },
      ]);
    });

    it('finds an address only when it is complete', async () => {
      expect(await search(' RobinQ1@Example.test ')).toEqual([8802]);
      for (const part of ['robinq1', 'robinq1@', 'obinq1@example.test', '@example.test', 'example', 'robinq_@example.test']) {
        expect(await search(part), part).toEqual([]);
      }
    });

    it('needs two characters of a name, or one Chinese, Japanese or Korean character', async () => {
      for (const short of ['', ' ', 'q', ' q ', 'q%', '%', '..', '1']) expect(await search(short), short).toEqual([]);
      expect(await search('qu')).toEqual([8806, 8802, 8803]);
      expect(await search('0%')).toEqual([]);
      expect(await search('00%')).toEqual([8806]);
      expect(await search('溪')).toEqual([8804]);
      expect(await search('솔')).toEqual([8805]);
    });

    it('finds nobody for a long name instead of failing', async () => {
      for (const long of ['Quill '.repeat(40), '溪'.repeat(40), '%_'.repeat(60) + 'ab', '\0zz']) expect(await search(long)).toEqual([]);
      const name = 'Quillon '.repeat(20).trim();
      await open().prepare('UPDATE people SET display_name = ?1 WHERE id = 8802').bind(name).run();
      expect(await search(name.toUpperCase())).toEqual([8802]);
    });

    it.each([
      ['switched off', 'active = 0', 'active = 1'],
      ['deleted', "deleted_at = datetime('now')", 'deleted_at = NULL'],
    ])('leaves out a profile that is %s', async (_name, change, undo) => {
      expect(await search('robin')).toEqual([8802, 8803]);
      await run(`UPDATE people SET ${change} WHERE id = 8802`);
      expect(await search('robin')).toEqual([8803]);
      expect(await search('robinq1@example.test')).toEqual([]);
      expect(await canAdd(8802)).toBe(false);
      await run(`UPDATE people SET ${undo} WHERE id = 8802`);
      expect(await canAdd(8802)).toBe(true);
    });

    it('lists at most 20 people', async () => {
      await run(`INSERT INTO people (id, display_name, email) VALUES ${Array.from({ length: 21 }, (_, i) =>
        `(${8820 + i}, 'Tansy Example', 'tansy${i}@example.test')`).join(',')}`);
      expect(await search('tansy')).toEqual(Array.from({ length: 20 }, (_, i) => 8820 + i));
    });

    it('refuses a number that belongs to nobody', async () => {
      for (const id of [null, 0, 8898, 3_000_000_000, 1e30]) expect(await canAdd(id), String(id)).toBe(false);
    });

    it('leaves out the profiles of children', async () => {
      await run(
        `INSERT INTO households (id, name) VALUES (${GROUP}, 'Quill Household')`,
        `INSERT INTO household_members (household_id, person_id, display_name, role) VALUES
          (${GROUP}, 8802, 'Robin Quill', 'child'), (${GROUP}, 8803, 'Robin Quill', 'adult')`,
      );
      expect(await search('robin')).toEqual([8803]);
      expect(await search('robinq1@example.test')).toEqual([]);
      expect(await canAdd(8802)).toBe(false);
      const birthday = (value: string) => open().prepare('UPDATE people SET birthday = ?1 WHERE id = 8803').bind(value).run();
      await birthday(born(18, 1));
      expect(await search('robin')).toEqual([]);
      expect(await canAdd(8803)).toBe(false);
      await birthday(born(18));
      expect(await search('robin')).toEqual([8803]);
    });

    it('stays in the campus of the group and knows a child from a household in another one', async () => {
      await run(
        `INSERT INTO campus_memberships (campus_id, person_id) VALUES (2, 8802), (2, 8803)`,
        `INSERT INTO households (id, campus_id, name) VALUES (${GROUP}, 1, 'Quill Household')`,
        `INSERT INTO household_members (household_id, campus_id, person_id, display_name, role)
          VALUES (${GROUP}, 1, 8802, 'Robin Quill', 'child')`,
      );
      expect(await search('robin', NORTH)).toEqual([8803]);
      expect(await canAdd(8802, NORTH)).toBe(false);
      expect(await search('lena')).toEqual([LEADER]);
      expect(await search('lena', NORTH)).toEqual([]);
      expect(await canAdd(LEADER, NORTH)).toBe(false);
      await run('UPDATE campus_memberships SET active = 0 WHERE campus_id = 2 AND person_id = 8803');
      expect(await search('robin', NORTH)).toEqual([]);
      expect(await canAdd(8803, NORTH)).toBe(false);
    });

    it('shortens every length of address', () => {
      expect(['a@x.test', 'abcd@x.test', '溪石溪石@x.test', 'abcde@x.test', '溪石溪石溪@x.test', 'abcdefgh@x.test'].map(shortEmail))
        .toEqual(['***@x.test', '***@x.test', '***@x.test', 'a***@x.test', '溪***@x.test', 'a***@x.test']);
      expect(shortEmail('no-address')).toBe('***');
    });

    it('stops after the searches of ten minutes, for one person over all groups', async () => {
      const at = (searcherId: number, groupId: number, now: string) =>
        limitedGroupSearch(open(), { groupId, searcherId, q: 'robin', now });
      const clean = () => run(`DELETE FROM newcomer_rate_limits WHERE window_start LIKE '2031-01-05%'`);
      await clean();
      try {
        for (let i = 0; i < GROUP_SEARCHES; i += 1) {
          expect(await at(LEADER, i % 2 ? GROUP : NORTH, '2031-01-05 10:00:01'), String(i)).not.toBeNull();
        }
        expect(await at(LEADER, GROUP, '2031-01-05 10:09:59')).toBeNull();
        expect(await at(LEADER, NORTH, '2031-01-05 10:09:59')).toBeNull();
        expect(await at(8802, GROUP, '2031-01-05 10:09:59')).toHaveLength(2);
        expect(await at(LEADER, GROUP, '2031-01-05 10:10:00')).toHaveLength(2);
      } finally {
        await clean();
      }
    });
  });

  it.each([['a leader', false, GROUP_CONTACT_ADDS], ['staff', true, STAFF_CONTACT_ADDS]])(
    'counts the new people with contact details of %s for a full hour', async (_name, staff, limit) => {
      const at = (now: string, adderId = LEADER) => takeGroupContactAdd(open(), { adderId, staff, now });
      const clean = () => run(`DELETE FROM newcomer_rate_limits WHERE window_start LIKE '2031-01-0%'`);
      await clean();
      try {
        // Across ten-minute windows and, for the end of the row, across midnight.
        for (let i = 0; i < limit; i += 1) expect(await at(`2031-01-05 23:${i % 2 ? '59:59' : '00:00'}`), String(i)).toBe(true);
        expect(await at('2031-01-05 23:30:00')).toBe(false);
        expect(await at('2031-01-05 23:30:00', 8802)).toBe(true);
        expect(await at('2031-01-06 00:00:00')).toBe(true);
      } finally {
        await clean();
      }
    }, 30_000);

  describe('owner of an attendance link', () => {
    const link = async () => {
      await run(
        `INSERT INTO group_members (id, group_id, person_id, display_name, is_admin) VALUES (${GROUP}, ${GROUP}, ${LEADER}, 'Lena Leader', 1)`,
        `INSERT INTO group_events (id, group_id, title, recurrence, starts_on, start_time) VALUES (${GROUP}, ${GROUP}, 'Study', 'none', '2030-06-09', '19:00')`,
        `INSERT INTO group_event_occurrences (id, event_id, occurs_on, starts_at, ends_at)
          VALUES (${GROUP}, ${GROUP}, '2030-06-09', '2030-06-09 23:00:00', '2030-06-10 01:00:00')`,
      );
      return createAttendanceToken(open(), GROUP, LEADER);
    };
    const valid = { occurrence_id: GROUP, person_id: LEADER };

    it.each([
      ['the person left the group', `UPDATE group_members SET removed_at = datetime('now') WHERE id = ${GROUP}`,
        `UPDATE group_members SET removed_at = NULL WHERE id = ${GROUP}`],
      ['the person is an ordinary member', `UPDATE group_members SET is_admin = 0 WHERE id = ${GROUP}`,
        `UPDATE group_members SET is_admin = 1 WHERE id = ${GROUP}`],
      ['the group was deleted', `UPDATE groups SET deleted_at = datetime('now') WHERE id = ${GROUP}`,
        `UPDATE groups SET deleted_at = NULL WHERE id = ${GROUP}`],
      ['the account is off', `UPDATE people SET active = 0 WHERE id = ${LEADER}`,
        `UPDATE people SET active = 1 WHERE id = ${LEADER}`],
      ['the profile was deleted', `UPDATE people SET deleted_at = datetime('now') WHERE id = ${LEADER}`,
        `UPDATE people SET deleted_at = NULL WHERE id = ${LEADER}`],
    ])('stops when %s', async (_name, change, undo) => {
      const raw = await link();
      expect(await verifyAttendanceToken(open(), raw)).toEqual(valid);
      await run(change);
      expect(await verifyAttendanceToken(open(), raw)).toBeNull();
      await run(undo);
      expect(await verifyAttendanceToken(open(), raw)).toEqual(valid);
    });

    it('has no signed-in sheet for a deleted group', async () => {
      await link();
      expect(await getOccurrenceWithEvent(open(), GROUP)).toMatchObject({ group_id: GROUP });
      await run(`UPDATE groups SET deleted_at = datetime('now') WHERE id = ${GROUP}`);
      expect(await getOccurrenceWithEvent(open(), GROUP)).toBeNull();
    });

    it('stays valid for a leader who is not a member of the campus of the group', async () => {
      const raw = await link();
      await run(`UPDATE campus_memberships SET active = 0 WHERE person_id = ${LEADER}`);
      expect(await verifyAttendanceToken(scopeDatabase(open(), 1), raw)).toEqual(valid);
    });

    it('does not follow a person who leads another group', async () => {
      const raw = await link();
      await run(`UPDATE group_members SET is_admin = 0 WHERE id = ${GROUP}`,
        `DELETE FROM group_members WHERE group_id = ${GROUP + 1}`, `DELETE FROM groups WHERE id = ${GROUP + 1}`,
        `INSERT INTO groups (id, name) VALUES (${GROUP + 1}, 'Hill Group')`,
        `INSERT INTO group_members (group_id, person_id, display_name, is_admin) VALUES (${GROUP + 1}, ${LEADER}, 'Lena Leader', 1)`);
      try {
        expect(await verifyAttendanceToken(open(), raw)).toBeNull();
      } finally {
        await run(`DELETE FROM group_members WHERE group_id = ${GROUP + 1}`, `DELETE FROM groups WHERE id = ${GROUP + 1}`);
      }
    });
  });
}
