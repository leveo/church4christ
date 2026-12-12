// Service Planning on Postgres: the same data layer, scheduling re-check, and
// notification path that the D1 suites cover, against a migrated and seeded
// Postgres. Self-skips when DATABASE_URL is unset.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
// The mail module imports the Workers `cloudflare:email` runtime, which the
// plain-Node PG project cannot resolve. Keep the real email_log write so the
// assertions still see one row per accepted message.
vi.mock('../../src/lib/email', async () => {
  const { logEmail } = await import('../../src/lib/emailSettingsDb');
  return {
    escapeHtml: (value: string) => value,
    sendEmail: async (_env: unknown, db: AppDb, msg: { to: string; toName?: string; kind: string; detail?: string }) => {
      await logEmail(db, { to_email: msg.to, to_name: msg.toName, kind: msg.kind, detail: msg.detail, status: 'devlog' });
      return true;
    },
  };
});

import { DATABASE_URL, hasPg, pgClient, resetSchema } from './helpers';
import { PgAdapter } from '../../src/lib/pgAdapter';
import type { AppDb } from '../../src/lib/appDb';
import {
  addAvailability,
  addItem,
  addSessionPeople,
  checkSession,
  copyRunSheet,
  createEvent,
  createSession,
  getEvent,
  getRule,
  getSession,
  listAvailability,
  listItems,
  listPeopleByIds,
  listRules,
  moveItem,
  setRule,
  updateEvent,
} from '../../src/lib/planningDb';
import { listDutiesForPerson, listSessionsForPerson } from '../../src/lib/planningCalendar';
import { planningRole } from '../../src/lib/planningAccess';
import { sendPlanningReminders } from '../../src/lib/planningNotify';
import { scheduleSession } from '../../src/lib/planningService';
import { getTeamAvailability } from '../../src/lib/planDb';
import { countPendingApplicationsForTeams, listPendingApplicationsForTeams, listPlanFills } from '../../src/lib/teamDb';
import { clearModuleCache } from '../../src/lib/modules';
import type { SessionUser } from '../../src/lib/types';

const MAIL = { EMAIL_DEV_LOG: '1', APP_ORIGIN: 'https://church.example' };

describe.skipIf(!hasPg)('service planning (Postgres)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  let db: AppDb;

  const run = (script: string) =>
    execFileSync('node', [`scripts/db/${script}`], {
      env: { ...process.env, SUPABASE_DB_URL: DATABASE_URL },
      encoding: 'utf8',
    });

  beforeAll(async () => {
    await resetSchema(sql);
    run('migrate-supabase.mjs');
    run('seed-supabase.mjs');
    db = new PgAdapter(sql);
    clearModuleCache();
  });
  afterAll(async () => {
    await sql?.end();
  });

  it('seeds the demo event, run sheet, rehearsals, and four default rules', async () => {
    const event = await getEvent(db, 31000);
    expect(event).toMatchObject({ title_en: 'Christmas Service', status: 'published', revision: 1 });
    expect(await listItems(db, 31000)).toHaveLength(9);
    expect((await listRules(db, 1)).every((r) => r.enabled)).toBe(true);
  });

  it('applies the optimistic lock to events and run-sheet writes', async () => {
    const id = await createEvent(db, {
      title_en: 'PG event', title_zh: '', event_date: '2031-05-01', start_time: '10:00', end_time: null,
      location_en: '', location_zh: '', notes_en: '', notes_zh: '', plan_id: null,
    }, 1);
    const input = { title_en: 'Renamed', title_zh: '', event_date: '2031-05-01', start_time: '10:00', end_time: null, location_en: '', location_zh: '', notes_en: '', notes_zh: '', plan_id: null };
    expect(await updateEvent(db, id, 1, input)).toEqual({ ok: true, revision: 2 });
    expect(await updateEvent(db, id, 1, input)).toEqual({ ok: false, reason: 'conflict' });
    const item = (title: string) => ({ kind: 'segment' as const, duration_min: 5, fixed_start_time: null, title_en: title, title_zh: '', details_en: '', details_zh: '', owner_team_id: null, owner_person_id: null, owner_label: null, cue_notes: '' });
    expect(await addItem(db, id, 2, item('A'))).toEqual({ ok: true, revision: 3 });
    expect(await addItem(db, id, 3, item('B'))).toEqual({ ok: true, revision: 4 });
    const [a] = await listItems(db, id);
    expect(await moveItem(db, id, a.id, 4, 'down')).toEqual({ ok: true, revision: 5 });
    expect((await listItems(db, id)).map((i) => i.title_en)).toEqual(['B', 'A']);
    const copy = await createEvent(db, { ...input, title_en: 'Copy' }, 1);
    expect(await copyRunSheet(db, copy, id, 1)).toMatchObject({ ok: true, copied: 2 });
  });

  it('schedules with a conflict re-check and reminds once', async () => {
    const eventId = await createEvent(db, {
      title_en: 'PG rehearsal event', title_zh: '', event_date: '2031-05-20', start_time: '10:00', end_time: null,
      location_en: '', location_zh: '', notes_en: '', notes_zh: '', plan_id: null,
    }, 1);
    const sessionId = await createSession(db, eventId, {
      title_en: 'PG rehearsal', title_zh: '', session_date: '2031-05-10', start_time: '19:00', end_time: '20:00',
      location_en: 'Room', location_zh: '', note_en: '', note_zh: '',
    });
    await addSessionPeople(db, sessionId, [3, 8]);
    await sql.unsafe(`INSERT INTO blockout_dates (person_id, start_date, end_date) VALUES (8, '2031-05-10', '2031-05-10')`);
    expect(await scheduleSession(MAIL, db, sessionId, true)).toMatchObject({ ok: false, error: 'conflict', blocked: [8] });
    await sql.unsafe(`DELETE FROM blockout_dates WHERE person_id = 8 AND start_date = '2031-05-10'`);
    await addAvailability(db, 3, { starts_on: '2031-05-10', ends_on: '2031-05-10', weekdays: [], start_minute: 1000, end_minute: 1300, note: '' });
    expect(await scheduleSession(MAIL, db, sessionId, false)).toMatchObject({ ok: false, error: 'unknown', unknown: [8] });
    expect(await scheduleSession(MAIL, db, sessionId, true)).toEqual({ ok: true });
    const sent = await sql.unsafe(`SELECT COUNT(*)::int AS n FROM email_log WHERE kind = 'planningPublish'`);
    expect(sent[0].n).toBe(2);

    expect(await sendPlanningReminders(MAIL, db, new Date('2031-05-10T01:00:00Z'))).toBe(2);
    expect(await sendPlanningReminders(MAIL, db, new Date('2031-05-10T01:00:00Z'))).toBe(0);
    expect((await listSessionsForPerson(db, 3, '2031-05-01', '2031-05-31')).map((s) => s.title_en)).toEqual(['PG rehearsal']);
  });

  it('stores availability, rules, and role checks on Postgres', async () => {
    await addAvailability(db, 5, { starts_on: '2031-06-01', ends_on: '2031-06-30', weekdays: [1, 3], start_minute: 1080, end_minute: 1260, note: 'n' });
    expect((await listAvailability(db, 5, '2031-01-01'))[0]).toMatchObject({ weekdays: '1,3', start_minute: 1080 });
    await setRule(db, 'remind', false, 12);
    expect(await getRule(db, 'remind', 1)).toEqual({ rule_key: 'remind', enabled: false, lead_hours: 12 });
    const user = (id: number): SessionUser => ({
      id, email: `u${id}@example.com`, displayName: 'U', role: 'member', isAdmin: false, isEditor: false, finance: 0,
      memberTeamIds: [], leaderTeamIds: [], lang: 'en', isSuperAdmin: false, adminAreas: [],
    });
    expect(await planningRole(db, user(3), { id: 31000 })).toBe('coordinator');
    expect(await planningRole(db, user(5), { id: 31000 })).toBe('participant'); // called to a rehearsal and on the Worship team
    expect(await planningRole(db, user(10), { id: 31000 })).toBeNull();
    expect(await listDutiesForPerson(db, 3, '2000-01-01', '2999-12-31')).not.toEqual([]);
  });

  it('returns every row in a fixed order when an id list is split into chunks', async () => {
    const ids = Array.from({ length: 250 }, (_, i) => 70001 + i);
    // Names run against the ids, and half are lower case, which a locale collation interleaves.
    const nameOf = (id: number) => `${id % 2 ? 'P' : 'p'}erson ${80000 - id}`;
    for (const id of ids) {
      await sql.unsafe('INSERT INTO people (id, display_name, email) VALUES ($1, $2, $3)', [id, nameOf(id), `p${id}@example.com`]);
    }
    const byName = [...ids].sort((a, b) => (nameOf(a) < nameOf(b) ? -1 : 1));
    expect((await listPeopleByIds(db, [...ids, ...ids])).map((p) => p.id)).toEqual(byName);

    const eventId = await createEvent(db, {
      title_en: 'PG large event', title_zh: '', event_date: '2031-07-20', start_time: '10:00', end_time: null,
      location_en: '', location_zh: '', notes_en: '', notes_zh: '', plan_id: null,
    }, 1);
    const sessionId = await createSession(db, eventId, {
      title_en: 'Large rehearsal', title_zh: '', session_date: '2031-07-10', start_time: '19:00', end_time: '20:00',
      location_en: '', location_zh: '', note_en: '', note_zh: '',
    });
    expect(await addSessionPeople(db, sessionId, ids)).toBe(200); // the per-session cap
    await sql.unsafe(`INSERT INTO blockout_dates (person_id, start_date, end_date) VALUES (70001, '2031-07-10', '2031-07-10'), (70250, '2031-07-10', '2031-07-10')`);
    const check = await checkSession(db, (await getSession(db, sessionId))!, ids);
    expect(check.blocked).toEqual([70001, 70250]);
    expect(check.unknown).toHaveLength(248);

    const teams = Array.from({ length: 120 }, (_, i) => 70001 + i);
    await sql.unsafe(`INSERT INTO teams (id) SELECT generate_series(70001, 70120)`);
    await sql.unsafe(`INSERT INTO team_i18n (team_id, locale, name) SELECT n, 'en', 'Team ' || n FROM generate_series(70001, 70120) n`);
    await sql.unsafe(`INSERT INTO team_applications (person_id, team_id, created_at) SELECT 70001, n, '2030-01-01 00:00:' || lpad(((70120 - n) / 10)::text, 2, '0') FROM generate_series(70001, 70120) n`);
    expect(await countPendingApplicationsForTeams(db, teams)).toBe(120);
    const apps = await listPendingApplicationsForTeams(db, teams, 'en');
    expect(apps).toHaveLength(120);
    expect(apps).toEqual([...apps].sort((a, b) => (a.created_at === b.created_at ? a.id - b.id : a.created_at < b.created_at ? -1 : 1)));
    expect(apps[0].team_id).toBeGreaterThan(70110);

    await sql.unsafe(`INSERT INTO team_members (team_id, person_id) SELECT 70001, generate_series(70001, 70250)`);
    await sql.unsafe(`INSERT INTO positions (id, team_id) VALUES (70001, 70001)`);
    await sql.unsafe(`INSERT INTO position_i18n (position_id, locale, name) VALUES (70001, 'en', 'Usher')`);
    await sql.unsafe(`INSERT INTO service_types (id) VALUES (70001)`);
    await sql.unsafe(`INSERT INTO plans (id, service_type_id, plan_date) SELECT n, 70001, to_char(date '2031-07-10' + (n - 70001), 'YYYY-MM-DD') FROM generate_series(70001, 70120) n`);
    await sql.unsafe(`INSERT INTO plan_positions (plan_id, position_id, needed) SELECT n, 70001, 1 FROM generate_series(70001, 70120) n`);
    await sql.unsafe(`INSERT INTO roster_assignments (plan_id, position_id, person_id, status) VALUES (70001, 70001, 70249, 'C')`);
    const grid = await getTeamAvailability(db, 70001, 'en');
    expect(grid.rows).toHaveLength(250);
    const state = (id: number) => grid.rows.find((r) => r.person_id === id)!.cells[0].state;
    expect([state(70001), state(70250), state(70249), state(70100)]).toEqual(['blocked', 'blocked', 'scheduled', 'available']);
    const fills = await listPlanFills(db, teams); // plan ids share the range
    expect(fills).toHaveLength(120);
    expect(fills.find((f) => f.plan_id === 70001)).toEqual({ plan_id: 70001, needed: 1, filled: 1 });
  });
});
