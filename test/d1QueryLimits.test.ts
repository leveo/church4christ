// D1 rejects a statement with more than 100 bound parameters, and the local pool
// enforces it. These tests drive the real readers with lists a larger church
// reaches: 150 called people, a 150-member team, 120 teams, 10 service types, 120 menu pages.
import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { AppDb } from '../src/lib/appDb';
import { scopeDatabase } from '../src/lib/campusScope';
import { addDays, todayInTz } from '../src/lib/dates';
import { NAV_SETTING_KEY, resolveNav } from '../src/lib/nav';
import { getTeamAvailability } from '../src/lib/planDb';
import { buildTeamCalendar, listEventTeam } from '../src/lib/planningCalendar';
import {
  addItem,
  addSessionPeople,
  checkSession,
  createEvent,
  createSession,
  getSession,
  listPeopleByIds,
  listSessionPeople,
  loadPersonFacts,
} from '../src/lib/planningDb';
import { setSetting } from '../src/lib/settings';
import { countPendingApplicationsForTeams, listPendingApplicationsForTeams, listPlanFills } from '../src/lib/teamDb';

const db = env.DB;
const PEOPLE = Array.from({ length: 150 }, (_, i) => 1001 + i);
const TEAMS = Array.from({ length: 120 }, (_, i) => 2001 + i);
const BIG_TEAM = 2001;
const DATE = addDays(todayInTz('America/Chicago'), 30);
/** Names run against the id order, so a concatenation of id chunks is never sorted. */
const nameOf = (id: number) => `Person ${String(2000 - id).padStart(4, '0')}`;
const range = (from: number, count: number) =>
  `WITH RECURSIVE seq(n) AS (SELECT ${from} UNION ALL SELECT n + 1 FROM seq WHERE n < ${from + count - 1})`;

/** Counts the statements that reach the database, whatever way they are sent. */
function countPrepares(target: AppDb): { db: AppDb; count: () => number } {
  let n = 0;
  return {
    db: { prepare: (sql) => { n += 1; return target.prepare(sql); }, batch: (s) => target.batch(s) },
    count: () => n,
  };
}

let eventId = 0;
let sessionId = 0;

beforeAll(async () => {
  await db.batch([
    db.prepare(`INSERT INTO people (id, display_name, email, active)
      ${range(1001, 150)} SELECT n, 'Person ' || substr('0000' || (2000 - n), -4), 'p' || n || '@example.com', 1 FROM seq`),
    db.prepare(`INSERT INTO teams (id) ${range(2001, 120)} SELECT n FROM seq`),
    db.prepare(`INSERT INTO team_i18n (team_id, locale, name) ${range(2001, 120)} SELECT n, 'en', 'Team ' || n FROM seq`),
    db.prepare(`INSERT INTO team_members (team_id, person_id) ${range(1001, 150)} SELECT ${BIG_TEAM}, n FROM seq`),
    // One pending application per team; the newest team applied first.
    db.prepare(`INSERT INTO team_applications (person_id, team_id, status, created_at)
      ${range(2001, 120)} SELECT 1001, n, 'P', '2030-01-01 00:' || substr('00' || ((2120 - n) / 60), -2) || ':' || substr('00' || ((2120 - n) % 60), -2) FROM seq`),
    db.prepare(`INSERT INTO positions (id, team_id) VALUES (3001, ${BIG_TEAM})`),
    db.prepare(`INSERT INTO position_i18n (position_id, locale, name) VALUES (3001, 'en', 'Usher')`),
    db.prepare(`INSERT INTO service_types (id, start_time, end_time) ${range(4001, 10)} SELECT n, '09:00', '10:00' FROM seq`),
    // Twelve plans for each of ten service types: what the plans page asks about.
    // Dates run day by day, so plan 5001 alone is the earliest.
    db.prepare(`INSERT INTO plans (id, service_type_id, plan_date)
      ${range(5001, 120)} SELECT n, 4001 + (n - 5001) / 12, date('${DATE}', '+' || (n - 5001) || ' days') FROM seq`),
    db.prepare(`INSERT INTO plan_positions (plan_id, position_id, needed) ${range(5001, 120)} SELECT n, 3001, 2 FROM seq`),
    // Facts for people at both ends of the id list.
    db.prepare(`INSERT INTO roster_assignments (plan_id, position_id, person_id, status) VALUES (5001, 3001, 1001, 'C'), (5001, 3001, 1150, 'C')`),
    db.prepare(`INSERT INTO blockout_dates (person_id, start_date, end_date) VALUES (1002, '${DATE}', '${DATE}'), (1149, '${DATE}', '${DATE}')`),
    db.prepare(`INSERT INTO availability_windows (person_id, kind, starts_on, ends_on, weekdays, start_minute, end_minute, note)
      VALUES (1003, 'available', '${DATE}', '${DATE}', '', 0, 1440, ''), (1148, 'available', '${DATE}', '${DATE}', '', 0, 1440, '')`),
  ]);
  eventId = await createEvent(db, {
    title_en: 'All hands', title_zh: '', event_date: DATE, start_time: '09:00', end_time: null,
    location_en: '', location_zh: '', notes_en: '', notes_zh: '', plan_id: null,
  }, null);
  sessionId = await createSession(db, eventId, {
    title_en: 'Rehearsal', title_zh: '', session_date: DATE, start_time: '09:00', end_time: '10:00',
    location_en: '', location_zh: '', note_en: '', note_zh: '',
  });
});

describe('Service Planning with more than 100 people', () => {
  it('calls 150 people to one session', async () => {
    expect(await addSessionPeople(db, sessionId, PEOPLE)).toBe(150);
    expect((await listSessionPeople(db, sessionId)).map((p) => p.person_id).sort()).toEqual(PEOPLE);
  });

  it('lists 150 people by id, each once, in name order', async () => {
    const people = await listPeopleByIds(db, [...PEOPLE, ...PEOPLE]);
    expect(people.map((p) => p.id)).toEqual([...PEOPLE].reverse());
    expect(people[0]).toEqual({ id: 1150, display_name: nameOf(1150) });
  });

  it('orders names above the limit exactly as SQLite orders them', async () => {
    const odd = ['ann', 'Zed', 'Ann', '陈', 'Éva', '𠮷田', 'ﬁn', 'Ann'];
    await db.batch(odd.map((name, i) =>
      db.prepare(`INSERT INTO people (id, display_name, email) VALUES (?, ?, ?)`).bind(1201 + i, name, `odd${i}@example.com`)));
    const ids = [...PEOPLE, ...odd.map((_, i) => 1201 + i)];
    const { results } = await db
      .prepare(`SELECT id FROM people WHERE id BETWEEN 1001 AND 1299 ORDER BY display_name, id`)
      .all<{ id: number }>();
    expect((await listPeopleByIds(db, ids)).map((p) => p.id)).toEqual(results.map((r) => r.id));
  });

  it('loads every kind of fact for 150 people', async () => {
    const facts = await loadPersonFacts(db, PEOPLE, DATE, DATE);
    expect(facts.size).toBe(150);
    for (const id of [1001, 1150]) expect(facts.get(id)!.busy).toEqual([{ date: DATE, startMin: 540, endMin: 600 }]);
    for (const id of [1002, 1149]) expect(facts.get(id)!.blockouts).toHaveLength(1);
    for (const id of [1003, 1148]) expect(facts.get(id)!.windows).toHaveLength(1);
    expect(facts.get(1075)).toEqual({ blockouts: [], busy: [], windows: [] });
  });

  it('checks a session and builds the team calendar for a 150-person event', async () => {
    const check = await checkSession(db, (await getSession(db, sessionId))!, PEOPLE);
    expect(check.blocked.sort()).toEqual([1002, 1149]);
    expect(check.busy.sort()).toEqual([1001, 1150]);
    expect(check.unknown).toHaveLength(144);

    await addItem(db, eventId, 1, {
      kind: 'segment', duration_min: 5, fixed_start_time: null, title_en: 'Opening', title_zh: '', details_en: '', details_zh: '',
      owner_team_id: BIG_TEAM, owner_person_id: null, owner_label: null, cue_notes: '',
    });
    const team = await listEventTeam(db, eventId);
    expect(team.map((p) => p.id)).toEqual([...PEOPLE].reverse().slice(0, 120)); // the page's own cap, by name
    const [day] = await buildTeamCalendar(db, team, [DATE]);
    expect(day.people).toHaveLength(120);
  });

  it('still sends one query per read when the list fits', async () => {
    const people = countPrepares(db);
    await listPeopleByIds(people.db, PEOPLE.slice(0, 90));
    expect(people.count()).toBe(1);
    const facts = countPrepares(db);
    await loadPersonFacts(facts.db, PEOPLE.slice(0, 90), DATE, DATE);
    expect(facts.count()).toBe(4);
  });
});

describe('serve team pages above 100 members, teams or plans', () => {
  it('builds the availability grid for a 150-member team', async () => {
    const { plans, rows } = await getTeamAvailability(db, BIG_TEAM, 'en');
    expect(rows.map((r) => r.person_id)).toEqual([...PEOPLE].reverse());
    const cell = (id: number) => rows.find((r) => r.person_id === id)!.cells[plans.findIndex((p) => p.id === 5001)];
    expect([cell(1001).state, cell(1150).state]).toEqual(['scheduled', 'scheduled']);
    expect([cell(1002).state, cell(1149).state]).toEqual(['blocked', 'blocked']);
    expect(cell(1075).state).toBe('available');
  });

  it('counts and lists pending applications across 120 teams, oldest first', async () => {
    expect(await countPendingApplicationsForTeams(db, TEAMS)).toBe(120);
    expect(await countPendingApplicationsForTeams(db, [])).toBe(0);
    const apps = await listPendingApplicationsForTeams(db, TEAMS, 'en');
    expect(apps.map((a) => a.team_id)).toEqual([...TEAMS].reverse());
  });

  it('sums the fills of 120 plans', async () => {
    const fills = await listPlanFills(db, Array.from({ length: 120 }, (_, i) => 5001 + i));
    expect(new Set(fills.map((f) => f.plan_id)).size).toBe(120);
    expect(fills).toHaveLength(120);
    expect(fills.find((f) => f.plan_id === 5001)).toEqual({ plan_id: 5001, needed: 2, filled: 2 });
    expect(fills.find((f) => f.plan_id === 5120)).toEqual({ plan_id: 5120, needed: 2, filled: 0 });
  });
});

describe('site menu with more than 100 page links', () => {
  it('resolves every published page in menu order', async () => {
    const slugs = Array.from({ length: 120 }, (_, i) => `page-${6120 - i}`);
    await db.batch([
      db.prepare(`INSERT INTO custom_pages (id, slug, published) ${range(6001, 120)} SELECT 'p' || n, 'page-' || n, CASE WHEN n = 6050 THEN 0 ELSE 1 END FROM seq`),
      db.prepare(`INSERT INTO custom_page_i18n (page_id, locale, title) ${range(6001, 120)} SELECT 'p' || n, 'en', 'Title ' || n FROM seq`),
      db.prepare(`INSERT INTO custom_page_i18n (page_id, locale, title) VALUES ('p6001', 'zh', '标题')`),
    ]);
    await setSetting(db, NAV_SETTING_KEY, JSON.stringify(slugs.map((slug) => ({ type: 'page', slug }))));
    const visible = slugs.filter((slug) => slug !== 'page-6050');
    const links = await resolveNav(scopeDatabase(db, 1), 'zh', new Set());
    expect(links.map((l) => l.href)).toEqual(visible.map((slug) => `/zh/p/${slug}`));
    expect([links[0].label, links.at(-1)!.label]).toEqual(['Title 6120', '标题']);
  });
});
