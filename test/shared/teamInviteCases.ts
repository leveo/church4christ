// Who can join a serving team, the audit history of its members, and the limits for
// invitations, on D1 and PostgreSQL. Made-up data.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import guide from '../../docs/upgrade.md?raw';
import type { AppDb, SnapshotBackend } from '../../src/lib/appDb';
import { createMinistryFromWizard } from '../../src/lib/ministryDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { addDays, todayInTz } from '../../src/lib/dates';
import {
  addTeamMember, applicationsForStaff, checkApplication, decideApplication, getTeamCandidate, listTeamCandidates, removeTeamMember,
} from '../../src/lib/teamDb';
import { inviteToServe, LEADER_INVITES, RECIPIENT_INVITES, STAFF_INVITES, suggestedToLeader } from '../../src/lib/teamInvite';

const TEAM = 8800;
const NORTH = 8801; // a team of campus 2
const P = { leader: 8801, adult: 8802, today18: 8803, almost18: 8804, child: 8805, off: 8806, gone: 8807, left: 8808, north: 8809, other: 8810, noEmail: 8811 };
const NOW = '2026-03-04 10:59:00';
const ENV = { EMAIL_DEV_LOG: '1', APP_ORIGIN: 'https://church.example' };
const sender = { id: P.leader, email: 'lena@example.test' };

export function teamInviteCases(open: () => AppDb, backend: SnapshotBackend) {
  const run = async (...statements: string[]) => {
    for (const sql of statements) await open().prepare(sql).run();
  };
  const rows = async (sql: string) => (await open().prepare(sql).all<Record<string, unknown>>()).results;
  const audit = () => rows(`SELECT campus_id, event_type, actor_person_id, subject_person_id, metadata_json FROM identity_audit_events
    WHERE event_type LIKE 'team_member_%' ORDER BY id`);

  beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const [year, ...day] = todayInTz().split('-');
    const birthday = [Number(year) - 18, ...day].join('-');
    await run(
      "INSERT INTO campuses (id, slug, name) VALUES (2, 'north', 'North') ON CONFLICT DO NOTHING",
      `INSERT INTO people (id, display_name, email, birthday) VALUES
        (${P.leader}, 'Lena Leader', 'lena@example.test', NULL), (${P.adult}, 'Ada Adult', 'ada@example.test', NULL),
        (${P.today18}, 'Theo Today', 'theo@example.test', '${birthday}'),
        (${P.almost18}, 'Alma Almost', 'alma@example.test', '${addDays(birthday, 1)}'),
        (${P.child}, 'Cora Child', 'cora@example.test', NULL), (${P.off}, 'Otto Off', 'otto@example.test', NULL),
        (${P.gone}, 'Gail Gone', 'gail@example.test', NULL), (${P.left}, 'Levi Left', 'levi@example.test', NULL),
        (${P.north}, 'Nora North', 'nora@example.test', NULL), (${P.other}, 'Olga Other', 'olga@example.test', NULL),
        (${P.noEmail}, 'Nemo Mail', '', NULL)`,
      `UPDATE people SET active = 0 WHERE id = ${P.off}`,
      `UPDATE people SET deleted_at = datetime('now') WHERE id = ${P.gone}`,
      `UPDATE campus_memberships SET active = 0 WHERE person_id IN (${P.left}, ${P.north})`,
      `INSERT INTO campus_memberships (campus_id, person_id, active) VALUES (2, ${P.north}, 1) ON CONFLICT (campus_id, person_id) DO UPDATE SET active = 1`,
      // The household of the child is in the other campus.
      "INSERT INTO households (id, campus_id, name) VALUES (8800, 2, 'North Household')",
      `INSERT INTO household_members (household_id, campus_id, person_id, display_name, role) VALUES (8800, 2, ${P.child}, 'Cora Child', 'child')`,
      "INSERT INTO ministries (id, slug, category) VALUES (8800, 'case-care', 'care')",
      `INSERT INTO teams (id, campus_id, ministry_id) VALUES (${TEAM}, 1, 8800), (${NORTH}, 2, NULL)`,
      `INSERT INTO team_i18n (team_id, campus_id, locale, name) VALUES (${TEAM}, 1, 'en', 'Care team'), (${NORTH}, 2, 'en', 'North team')`,
      `INSERT INTO person_interests (person_id, category) SELECT id, 'care' FROM people WHERE id BETWEEN ${P.adult} AND ${P.north} OR id = ${P.noEmail}`,
    );
  });
  beforeEach(() => run('DELETE FROM newcomer_rate_limits', 'DELETE FROM team_applications WHERE person_id BETWEEN 8800 AND 8899',
    'DELETE FROM team_members WHERE person_id BETWEEN 8800 AND 8899'));

  describe('who can join a team', () => {
    const own = (list: { id: number }[]) => list.map((p) => Number(p.id)).filter((id) => id >= 8800 && id < 8900).sort();

    it('lists active adults of the campus, and for serving staff also people under 18', async () => {
      const adults = [P.leader, P.adult, P.today18, P.other, P.noEmail];
      expect(own(await listTeamCandidates(open(), { teamId: TEAM }, false))).toEqual(adults);
      expect(own(await listTeamCandidates(open(), { teamId: TEAM }, true))).toEqual([...adults, P.almost18, P.child].sort());
      expect(own(await listTeamCandidates(open(), { teamId: NORTH }, true))).toEqual([P.north]);
      expect(own(await listTeamCandidates(open(), { campusId: 2 }, true))).toEqual([P.north]);
    });

    it.each([
      ['an adult', P.adult, 0], ['18 today', P.today18, 0], ['18 tomorrow', P.almost18, 1], ['a child of a household', P.child, 1],
      ['switched off', P.off, null], ['deleted', P.gone, null], ['left the campus', P.left, null], ['another campus', P.north, null],
      ['unknown', 99_999_999, null], ['beyond the integer range', 3_000_000_000, null], ['nobody', null, null],
    ])('%s', async (_name, id, young) => {
      const person = await getTeamCandidate(open(), { teamId: TEAM }, id);
      expect(person?.young ?? null).toBe(young);
      expect((await getTeamCandidate(open(), { campusId: 1 }, id))?.young ?? null).toBe(young);
    });
  });

  describe('audit history of team members', () => {
    it('has one entry for each person who joins or leaves, in the campus of the team', async () => {
      const start = (await audit()).length;
      for (const [db, team, person] of [[scopeDatabase(open(), 1), TEAM, P.adult], [open(), NORTH, P.north]] as const) {
        await addTeamMember(db, team, person, P.leader);
        await addTeamMember(db, team, person, P.leader);
        await removeTeamMember(db, team, person, P.other);
        await removeTeamMember(db, team, person, P.other);
      }
      // A team of another campus stays out of reach.
      await addTeamMember(scopeDatabase(open(), 1), NORTH, P.adult, P.leader);
      const entry = (campus_id: number, event_type: string, actor_person_id: number, subject_person_id: number, teamId: number) =>
        ({ campus_id, event_type, actor_person_id, subject_person_id, metadata_json: JSON.stringify({ teamId }) });
      expect((await audit()).slice(start)).toEqual([
        entry(1, 'team_member_added', P.leader, P.adult, TEAM), entry(1, 'team_member_removed', P.other, P.adult, TEAM),
        entry(2, 'team_member_added', P.leader, P.north, NORTH), entry(2, 'team_member_removed', P.other, P.north, NORTH),
      ]);
      const before = (await audit()).length;
      await Promise.all([1, 2, 3].map(() => addTeamMember(open(), TEAM, P.adult, P.leader)));
      expect((await audit()).length).toBe(before + 1);
      await Promise.all([1, 2, 3].map(() => removeTeamMember(open(), TEAM, P.adult, P.leader)));
      expect((await audit()).length).toBe(before + 2);
      await addTeamMember(open(), NORTH, P.north, P.leader);
      expect(await rows(`SELECT campus_id FROM team_members WHERE team_id = ${NORTH}`)).toEqual([{ campus_id: 2 }]);
    });

    it('can be listed with the query of the upgrade notes', async () => {
      await addTeamMember(open(), TEAM, P.adult, P.leader);
      const list = /(?<=-- list-team-changes\s)[^;]+/.exec(guide)![0];
      expect((await rows(list))[0]).toMatchObject({ event_type: 'team_member_added', campus_id: 1, person: 'Ada Adult', changed_by: 'Lena Leader' });
    });

    it('has an entry for an approved application, none for a declined one, and one for a new ministry', async () => {
      await run(`INSERT INTO team_applications (id, team_id, person_id) VALUES (8801, ${TEAM}, ${P.adult}), (8802, ${TEAM}, ${P.other})`);
      const start = (await audit()).length;
      await decideApplication(open(), 8801, true, sender, TEAM);
      await decideApplication(open(), 8801, true, sender, TEAM);
      await decideApplication(open(), 8802, false, sender, TEAM);
      await createMinistryFromWizard(scopeDatabase(open(), 1), {
        name_en: 'Case Ministry', name_zh: '', category: 'care', icon: '', intro_en: null, intro_zh: null, leader_person_id: P.other,
        actor_person_id: P.leader, meeting_time: null, positions: [], frequency: 'irregular', autoGenerate: false,
      });
      expect((await audit()).slice(start).map((e) => [e.event_type, e.actor_person_id, e.subject_person_id])).toEqual([
        ['team_member_added', P.leader, P.adult], ['team_member_added', P.leader, P.other],
      ]);
      expect(await rows(`SELECT team_id, is_leader FROM team_members WHERE person_id = ${P.adult}`)).toEqual([{ team_id: TEAM, is_leader: 0 }]);
      expect((await rows(`SELECT is_leader FROM team_members WHERE person_id = ${P.other}`))).toEqual([{ is_leader: 1 }]);
    });
  });

  it('leaves applications of people a leader cannot add to the serving staff', async () => {
    const ids = [P.adult, P.almost18, P.child, P.off, P.left];
    await run(`INSERT INTO team_applications (id, team_id, person_id) VALUES ${ids.map((id) => `(${id}, ${TEAM}, ${id})`).join(', ')}`);
    const many = [...ids, ...Array.from({ length: 120 }, (_, i) => 70_000 + i)].map((id) => ({ id }));
    expect([...await applicationsForStaff(open(), many)].sort()).toEqual(ids.slice(1).sort());
    expect((await applicationsForStaff(open(), [])).size).toBe(0);
    const check = (applicationId: number, approve: boolean, anyAge: boolean) =>
      checkApplication(open(), open(), { applicationId, teamId: TEAM, approve, anyAge });
    for (const approve of [true, false]) {
      expect(await check(P.adult, approve, false)).toBe('ok');
      for (const id of ids.slice(1)) expect(await check(id, approve, false), String(id)).toBe('staff');
    }
    expect(await check(P.almost18, true, true)).toEqual({ young: 'Alma Almost' });
    expect(await check(P.almost18, false, true)).toBe('ok');
    expect(await check(P.off, true, true)).toBe('inactive');
    expect(await check(P.off, false, true)).toBe('ok');
  });

  describe('invitations', () => {
    const base = { campusId: null, teamId: TEAM, sender, staff: false, anyAge: false, suggestedOnly: true, confirmed: false, backend, now: NOW };
    const invite = (personId: number, extra: Partial<Parameters<typeof inviteToServe>[2]> = {}) =>
      inviteToServe(ENV, open(), { ...base, personId, ...extra });
    const leader = {};
    const serving = { staff: true, anyAge: true, suggestedOnly: false };
    const people = { staff: true, anyAge: false, suggestedOnly: false };
    const sent = async () => Number((await rows("SELECT COUNT(*) AS n FROM email_log WHERE kind = 'outreach'"))[0].n);

    it.each([
      ['suggested', P.adult, '1', '1', '1'],
      ['not suggested', P.other, 'not-listed', '1', '1'],
      ['under 18', P.almost18, 'not-listed', { confirm: 'Alma Almost' }, 'staff'],
      ['a child of a household', P.child, 'not-listed', { confirm: 'Cora Child' }, 'staff'],
      ['switched off', P.off, 'not-listed', 'not-here', 'not-here'],
      ['another campus', P.north, 'not-listed', 'not-here', 'not-here'],
      ['without an email', P.noEmail, '0', '0', '0'],
    ])('%s', async (_name, id, asLeader, asServing, asPeople) => {
      for (const [who, expected] of [[leader, asLeader], [serving, asServing], [people, asPeople]] as const) {
        const before = await sent();
        expect(await invite(id, who)).toEqual(expected);
        expect(await sent()).toBe(before + (expected === '1' ? 1 : 0));
      }
      expect(await suggestedToLeader(open(), TEAM, id, backend)).toBe(asLeader === '1' || asLeader === '0');
    });

    it('sends to somebody under 18 after staff have confirmed, and a confirmation of a leader changes nothing', async () => {
      expect(await invite(P.almost18, { ...serving, confirmed: true })).toBe('1');
      expect(await invite(P.almost18, { confirmed: true })).toBe('not-listed');
    });

    it('says when the person has joined the team meanwhile, or the team is gone', async () => {
      await run(`INSERT INTO team_members (team_id, person_id) VALUES (${TEAM}, ${P.adult})`);
      expect(await invite(P.adult)).toBe('member');
      expect(await invite(P.adult, serving)).toBe('member');
      expect(await suggestedToLeader(open(), TEAM, P.adult, backend)).toBe(false);
      expect(await invite(P.other, { ...serving, teamId: 99_999 })).toBe('not-here');
      expect(await invite(3_000_000_000, serving)).toBe('not-here');
    });

    it('does not count an invitation that the mail service could not send', async () => {
      const silent = vi.spyOn(console, 'error').mockImplementation(() => {});
      const failing = { APP_ORIGIN: 'https://church.example' }; // no sender address
      for (let i = 0; i <= RECIPIENT_INVITES; i++) {
        expect(await inviteToServe(failing, open(), { ...base, personId: P.adult })).toBe('0');
      }
      silent.mockRestore();
      expect(await invite(P.adult)).toBe('1');
    });

    it('knows only teams of the selected campus', async () => {
      for (const who of [leader, serving, people]) {
        expect(await invite(P.adult, { ...who, campusId: 2 })).toBe(who === leader ? 'not-listed' : 'not-here');
        expect(await invite(P.adult, { ...who, campusId: 1 })).toBe('1');
      }
    });

    it('logs the invitation in the campus of the team', async () => {
      expect(await invite(P.north, { ...serving, teamId: NORTH })).toBe('1');
      expect(await rows("SELECT campus_id FROM email_log WHERE to_email = 'nora@example.test'")).toEqual([{ campus_id: 2 }]);
    });

    it('stops a sender for the rest of the hour, staff much later than a leader', async () => {
      // Only the counter of the sender is filled; the row holds one more than it counts.
      const fill = async (n: number) => {
        await run('DELETE FROM newcomer_rate_limits');
        expect(await invite(P.adult, { now: NOW })).toBe('1');
        await run(`UPDATE newcomer_rate_limits SET attempts = ${n + 1} WHERE window_start = '2026-03-04 10:00:00'`);
        await run("DELETE FROM newcomer_rate_limits WHERE window_start = '2026-03-04 00:00:00'");
      };
      await fill(LEADER_INVITES - 1);
      expect(await invite(P.adult)).toBe('1');
      expect(await invite(P.adult)).toBe('wait');
      expect(await invite(P.today18)).toBe('wait');
      expect(await invite(P.today18, { sender: { ...sender, id: P.other } })).toBe('1');
      expect(await invite(P.adult, serving)).toBe('1');
      expect(await invite(P.today18, { now: '2026-03-04 11:00:00' })).toBe('1');
      await fill(STAFF_INVITES - 1);
      expect(await invite(P.adult, serving)).toBe('1');
      expect(await invite(P.adult, serving)).toBe('wait');
    });

    it('stops invitations to the same person for the rest of the day, whoever sends them', async () => {
      for (let i = 0; i < RECIPIENT_INVITES; i++) {
        expect(await invite(P.adult, { sender: { ...sender, id: [P.leader, P.other, P.north][i % 3] } })).toBe('1');
      }
      for (let i = 0; i < LEADER_INVITES; i++) expect(await invite(P.adult)).toBe('person-wait');
      // Refused invitations do not count for the sender, and neither does one without an address.
      for (let i = 0; i < 4; i++) expect(await invite(P.noEmail)).toBe('0');
      expect(await invite(P.today18)).toBe('1');
      expect(await invite(P.adult, serving)).toBe('person-wait');
      expect(await invite(P.adult, { now: '2026-03-05 00:00:00' })).toBe('1');
    });
  });
}
