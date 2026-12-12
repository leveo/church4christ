// groupEventDb (workers project, live D1). Event CRUD, occurrence generation for
// every recurrence kind (incl. ends_on, idempotency, horizon clamp), and the
// occurrence reads — especially the needing-attendance window boundaries.
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AppDb } from '../src/lib/appDb';
import { scopeDatabase } from '../src/lib/campusScope';
import { addDays, todayInTz } from '../src/lib/dates';
import {
  createEvent,
  ensureOccurrences,
  getEvent,
  getOccurrenceWithEvent,
  listEventsForGroup,
  listOccurrencesNeedingAttendance,
  listUpcomingOccurrencesForGroup,
  listUpcomingOccurrencesForPerson,
  setEventActive,
  softDeleteEvent,
  type GroupEventInput,
} from '../src/lib/groupEventDb';
import { addMemberByPerson, createGroup, removeMember } from '../src/lib/groupDb';

const TZ = 'America/Chicago';

async function reset(): Promise<number> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM group_attendance'),
    env.DB.prepare('DELETE FROM group_event_occurrences'),
    env.DB.prepare('DELETE FROM group_events'),
    env.DB.prepare('DELETE FROM group_members'),
    env.DB.prepare('DELETE FROM groups'),
  ]);
  const g = await env.DB.prepare(`INSERT INTO groups (name) VALUES ('G') RETURNING id`).first<{ id: number }>();
  return g!.id;
}

let groupId: number;
beforeEach(async () => {
  groupId = await reset();
});

const base: GroupEventInput = {
  title: 'Bible Study',
  description: 'desc',
  location: 'Hall',
  recurrence: 'weekly',
  startsOn: '2030-06-07',
  startTime: '19:00',
  durationMin: 90,
  endsOn: null,
  trackAttendance: true,
};

async function occurrenceDates(eventId: number): Promise<string[]> {
  const { results } = await env.DB
    .prepare(`SELECT occurs_on FROM group_event_occurrences WHERE event_id = ?1 AND deleted_at IS NULL ORDER BY occurs_on`)
    .bind(eventId)
    .all<{ occurs_on: string }>();
  return results.map((r: { occurs_on: string }) => r.occurs_on);
}

describe('event CRUD', () => {
  it('creates, reads, lists, and soft-deletes an event', async () => {
    const id = await createEvent(env.DB, groupId, base);
    expect((await getEvent(env.DB, id))).toMatchObject({ title: 'Bible Study', recurrence: 'weekly', track_attendance: 1 });
    expect(await listEventsForGroup(env.DB, groupId)).toHaveLength(1);
    await softDeleteEvent(env.DB, id);
    expect(await getEvent(env.DB, id)).toBeNull();
    expect(await listEventsForGroup(env.DB, groupId)).toHaveLength(0);
  });
});

describe('ensureOccurrences recurrence', () => {
  const NOW = new Date('2030-06-01T12:00:00Z');

  it('weekly generates every 7 days through the horizon', async () => {
    const id = await createEvent(env.DB, groupId, base);
    const n = await ensureOccurrences(env.DB, (await getEvent(env.DB, id))!, '2030-06-28', NOW);
    expect(n).toBe(4);
    expect(await occurrenceDates(id)).toEqual(['2030-06-07', '2030-06-14', '2030-06-21', '2030-06-28']);
  });

  it('biweekly generates every 14 days', async () => {
    const id = await createEvent(env.DB, groupId, { ...base, recurrence: 'biweekly' });
    await ensureOccurrences(env.DB, (await getEvent(env.DB, id))!, '2030-07-05', NOW);
    expect(await occurrenceDates(id)).toEqual(['2030-06-07', '2030-06-21', '2030-07-05']);
  });

  it('monthly keeps the day-of-month and skips months that lack it', async () => {
    const id = await createEvent(env.DB, groupId, { ...base, recurrence: 'monthly', startsOn: '2030-01-31' });
    await ensureOccurrences(env.DB, (await getEvent(env.DB, id))!, '2030-05-31', new Date('2030-01-01T12:00:00Z'));
    // Feb (28) and Apr (30) lack the 31st → skipped.
    expect(await occurrenceDates(id)).toEqual(['2030-01-31', '2030-03-31', '2030-05-31']);
  });

  it('none generates exactly one occurrence at starts_on', async () => {
    const id = await createEvent(env.DB, groupId, { ...base, recurrence: 'none' });
    const n = await ensureOccurrences(env.DB, (await getEvent(env.DB, id))!, '2030-12-31', NOW);
    expect(n).toBe(1);
    expect(await occurrenceDates(id)).toEqual(['2030-06-07']);
  });

  it('respects ends_on', async () => {
    const id = await createEvent(env.DB, groupId, { ...base, endsOn: '2030-06-14' });
    await ensureOccurrences(env.DB, (await getEvent(env.DB, id))!, '2030-07-31', NOW);
    expect(await occurrenceDates(id)).toEqual(['2030-06-07', '2030-06-14']);
  });

  it('is idempotent (ON CONFLICT revives, never duplicates)', async () => {
    const id = await createEvent(env.DB, groupId, base);
    const ev = (await getEvent(env.DB, id))!;
    await ensureOccurrences(env.DB, ev, '2030-06-28', NOW);
    await ensureOccurrences(env.DB, ev, '2030-06-28', NOW);
    expect(await occurrenceDates(id)).toEqual(['2030-06-07', '2030-06-14', '2030-06-21', '2030-06-28']);
  });

  it('clamps a runaway horizon to today+370 days', async () => {
    const id = await createEvent(env.DB, groupId, base);
    const n = await ensureOccurrences(env.DB, (await getEvent(env.DB, id))!, '2099-01-01', NOW);
    // 5+ years of weekly would be ~260 rows; the clamp keeps it near one year.
    expect(n).toBeLessThan(60);
    const dates = await occurrenceDates(id);
    const cap = addDays(todayInTz(TZ, NOW), 370);
    expect(dates[dates.length - 1] <= cap).toBe(true);
  });

  // D1 caps the queries of one Worker invocation, so a save must not cost one statement per meeting.
  // Every past meeting still gets its row: attendance history and the calendars read them.
  it.each([
    ['one year', '2029-06-01', 58, 2],
    ['ten years', '2020-06-05', 527, 18],
  ])('saves a weekly event that started %s ago in a few statements', async (_age, startsOn, rows, statements) => {
    const id = await createEvent(env.DB, groupId, { ...base, startsOn });
    const scoped = scopeDatabase(env.DB, 1);
    let prepared = 0;
    const counted: AppDb = { prepare: (sql) => { prepared += 1; return scoped.prepare(sql); }, batch: (s) => scoped.batch(s) };
    const through = addDays(todayInTz(TZ, NOW), 35);
    expect(await ensureOccurrences(counted, (await getEvent(env.DB, id))!, through, NOW)).toBe(rows);
    expect(prepared).toBe(statements);

    const expected = Array.from({ length: rows }, (_, i) => addDays(startsOn, 7 * i));
    expect(await occurrenceDates(id)).toEqual(expected);
    // 19:00 in Chicago is 00:00 UTC the next day in summer and 01:00 in winter.
    const { results } = await env.DB
      .prepare(`SELECT occurs_on, starts_at, ends_at FROM group_event_occurrences WHERE event_id = ?1 AND occurs_on IN ('2030-01-04', '2030-05-31') ORDER BY occurs_on`)
      .bind(id).all();
    expect(results).toEqual([
      { occurs_on: '2030-01-04', starts_at: '2030-01-05 01:00:00', ends_at: '2030-01-05 02:30:00' },
      { occurs_on: '2030-05-31', starts_at: '2030-06-01 00:00:00', ends_at: '2030-06-01 01:30:00' },
    ]);
  });

  it('computes UTC starts_at/ends_at with the duration applied', async () => {
    const id = await createEvent(env.DB, groupId, { ...base, recurrence: 'none' });
    await ensureOccurrences(env.DB, (await getEvent(env.DB, id))!, '2030-12-31', NOW);
    const row = await env.DB
      .prepare(`SELECT starts_at, ends_at FROM group_event_occurrences WHERE event_id = ?1`)
      .bind(id)
      .first<{ starts_at: string; ends_at: string }>();
    // 19:00 America/Chicago on 2030-06-07 (CDT, UTC-5) → 00:00 UTC next day; +90 min → 01:30.
    expect(row?.starts_at).toBe('2030-06-08 00:00:00');
    expect(row?.ends_at).toBe('2030-06-08 01:30:00');
  });
});

describe('occurrence reads', () => {
  it('listUpcomingOccurrencesForGroup returns future occurrences of live active events', async () => {
    const id = await createEvent(env.DB, groupId, base);
    await ensureOccurrences(env.DB, (await getEvent(env.DB, id))!, '2030-06-28', new Date('2030-06-01T12:00:00Z'));
    const upcoming = await listUpcomingOccurrencesForGroup(env.DB, groupId, new Date('2030-06-15T12:00:00Z'));
    expect(upcoming.map((o) => o.occurs_on)).toEqual(['2030-06-21', '2030-06-28']);
    expect(upcoming[0]).toMatchObject({ title: 'Bible Study', track_attendance: 1 });
  });

  it('getOccurrenceWithEvent joins the event + group, null when missing', async () => {
    const id = await createEvent(env.DB, groupId, { ...base, recurrence: 'none' });
    await ensureOccurrences(env.DB, (await getEvent(env.DB, id))!, '2030-12-31', new Date('2030-06-01T12:00:00Z'));
    const occ = (await occurrenceRow(id));
    const got = await getOccurrenceWithEvent(env.DB, occ);
    expect(got).toMatchObject({ group_id: groupId, group_name: 'G', title: 'Bible Study', occurs_on: '2030-06-07' });
    expect(await getOccurrenceWithEvent(env.DB, 999999)).toBeNull();
  });
});

describe('listOccurrencesNeedingAttendance boundaries', () => {
  const NOW = new Date('2030-06-10T12:00:00Z'); // nowSql = '2030-06-10 12:00:00'

  async function occ(endsAt: string, opts: { claimed?: boolean; track?: boolean; active?: boolean } = {}): Promise<void> {
    const ev = await env.DB
      .prepare(
        `INSERT INTO group_events (group_id, title, recurrence, starts_on, start_time, track_attendance, active)
         VALUES (?1, 'E', 'weekly', '2030-06-01', '19:00', ?2, ?3) RETURNING id`,
      )
      .bind(groupId, opts.track === false ? 0 : 1, opts.active === false ? 0 : 1)
      .first<{ id: number }>();
    await env.DB
      .prepare(
        `INSERT INTO group_event_occurrences (event_id, occurs_on, starts_at, ends_at, attendance_email_sent_at)
         VALUES (?1, ?2, '2030-06-01 00:00:00', ?3, ?4)`,
      )
      .bind(ev!.id, endsAt.slice(0, 10), endsAt, opts.claimed ? '2030-06-10 11:00:00' : null)
      .run();
  }

  it('includes just-ended, excludes >24h, not-ended, already-claimed, untracked, inactive', async () => {
    await occ('2030-06-10 11:00:00'); // 1h ago → YES
    await occ('2030-06-09 10:00:00'); // 26h ago → too old
    await occ('2030-06-10 13:00:00'); // future → not ended
    await occ('2030-06-10 11:30:00', { claimed: true }); // already claimed
    await occ('2030-06-10 11:15:00', { track: false }); // not tracked
    await occ('2030-06-10 11:45:00', { active: false }); // inactive event

    const due = await listOccurrencesNeedingAttendance(env.DB, NOW);
    expect(due.map((o) => o.ends_at)).toEqual(['2030-06-10 11:00:00']);
  });
});

async function occurrenceRow(eventId: number): Promise<number> {
  const row = await env.DB.prepare(`SELECT id FROM group_event_occurrences WHERE event_id = ?1`).bind(eventId).first<{ id: number }>();
  return row!.id;
}

describe('listUpcomingOccurrencesForPerson', () => {
  const NOW = new Date('2030-06-01T12:00:00Z');
  const groupInput = { description: '', isPublic: true, kind: 'fellowship' as const, termLabel: null, termStart: null, termEnd: null };

  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM group_attendance'),
      env.DB.prepare('DELETE FROM group_event_occurrences'),
      env.DB.prepare('DELETE FROM group_events'),
      env.DB.prepare('DELETE FROM group_members'),
      env.DB.prepare('DELETE FROM groups'),
      env.DB.prepare('DELETE FROM people'),
    ]);
    await env.DB.batch(
      [1, 2].map((id) =>
        env.DB.prepare('INSERT INTO people (id, display_name, email) VALUES (?, ?, ?)').bind(id, `Person ${id}`, `p${id}@example.com`),
      ),
    );
  });

  it('returns only occurrences of groups the person actively belongs to, within the window', async () => {
    const gA = await createGroup(env.DB, { ...groupInput, name: 'Alpha' });
    const gB = await createGroup(env.DB, { ...groupInput, name: 'Beta' });
    await addMemberByPerson(env.DB, gA, 1); // person 1 is a member of Alpha only
    const eA = await createEvent(env.DB, gA, { ...base, title: 'A study' });
    const eB = await createEvent(env.DB, gB, { ...base, title: 'B study' });
    await ensureOccurrences(env.DB, (await getEvent(env.DB, eA))!, '2030-06-21', NOW);
    await ensureOccurrences(env.DB, (await getEvent(env.DB, eB))!, '2030-06-21', NOW);

    const rows = await listUpcomingOccurrencesForPerson(env.DB, 1, '2030-06-07', '2030-06-21');
    expect(rows.every((r) => r.group_id === gA)).toBe(true);
    expect(rows.map((r) => r.occurs_on)).toEqual(['2030-06-07', '2030-06-14', '2030-06-21']);
    expect(rows[0]).toMatchObject({ group_name: 'Alpha', title: 'A study', location: 'Hall' });
    expect(typeof rows[0].id).toBe('number');
    expect(typeof rows[0].starts_at).toBe('string');
  });

  it('clips to [from, to] and drops a removed membership', async () => {
    const gA = await createGroup(env.DB, { ...groupInput, name: 'Alpha' });
    const memberId = await addMemberByPerson(env.DB, gA, 1);
    const eA = await createEvent(env.DB, gA, { ...base });
    await ensureOccurrences(env.DB, (await getEvent(env.DB, eA))!, '2030-06-28', NOW);

    const win = await listUpcomingOccurrencesForPerson(env.DB, 1, '2030-06-10', '2030-06-21');
    expect(win.map((r) => r.occurs_on)).toEqual(['2030-06-14', '2030-06-21']);

    await removeMember(env.DB, memberId);
    expect(await listUpcomingOccurrencesForPerson(env.DB, 1, '2030-06-07', '2030-06-28')).toEqual([]);
  });

  it('excludes inactive events and soft-deleted occurrences', async () => {
    const gA = await createGroup(env.DB, { ...groupInput, name: 'Alpha' });
    await addMemberByPerson(env.DB, gA, 1);
    const eActive = await createEvent(env.DB, gA, { ...base, title: 'Active' });
    const eInactive = await createEvent(env.DB, gA, { ...base, title: 'Inactive' });
    await ensureOccurrences(env.DB, (await getEvent(env.DB, eActive))!, '2030-06-14', NOW);
    await ensureOccurrences(env.DB, (await getEvent(env.DB, eInactive))!, '2030-06-14', NOW);
    await setEventActive(env.DB, eInactive, false);

    const rows = await listUpcomingOccurrencesForPerson(env.DB, 1, '2030-06-07', '2030-06-21');
    expect(rows.every((r) => r.title === 'Active')).toBe(true);

    await env.DB.prepare(`UPDATE group_event_occurrences SET deleted_at = datetime('now') WHERE occurs_on = '2030-06-07'`).run();
    const after = await listUpcomingOccurrencesForPerson(env.DB, 1, '2030-06-07', '2030-06-21');
    expect(after.map((r) => r.occurs_on)).toEqual(['2030-06-14']);
  });
});
