// groupAttendance (workers project, live D1). Token mint/verify/expiry/tamper,
// atomic email claim, saveAttendance upsert, the canRecordAttendance session
// check, and sendAttendanceEmails end-to-end with the EMAIL_DEV_LOG stub (see
// digest.test.ts) — asserting the returned count + email_log rows.
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppDb, AppStatement } from '../src/lib/appDb';
import { createEvent, ensureOccurrences, getEvent, type GroupEventInput } from '../src/lib/groupEventDb';
import { clearModuleCache } from '../src/lib/modules';
import { setSetting } from '../src/lib/settings';
import type { SessionUser } from '../src/lib/types';
import {
  canRecordAttendance,
  claimOccurrenceForEmail,
  createAttendanceToken,
  getAttendanceMap,
  saveAttendance,
  sendAttendanceEmails,
  verifyAttendanceToken,
} from '../src/lib/groupAttendance';

const ENV = { EMAIL_DEV_LOG: '1', APP_ORIGIN: 'https://church.example' };

async function reset(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM group_attendance'),
    env.DB.prepare('DELETE FROM group_attendance_tokens'),
    env.DB.prepare('DELETE FROM group_event_occurrences'),
    env.DB.prepare('DELETE FROM group_events'),
    env.DB.prepare('DELETE FROM group_members'),
    env.DB.prepare('DELETE FROM groups'),
    env.DB.prepare('DELETE FROM people'),
    env.DB.prepare('DELETE FROM email_log'),
  ]);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO people (id, display_name, email, role, active) VALUES (1, 'Site Admin', 'admin@example.com', 'admin', 1)"),
    env.DB.prepare("INSERT INTO people (id, display_name, email, role, active) VALUES (2, 'Member Two', 'p2@example.com', 'member', 1)"),
    env.DB.prepare("INSERT INTO people (id, display_name, email, role, active, lang) VALUES (3, 'Group Admin', 'p3@example.com', 'member', 1, 'en')"),
  ]);
  clearModuleCache();
}
beforeEach(reset);

function sessionUser(id: number, over: Partial<SessionUser> = {}): SessionUser {
  return {
    id,
    email: `person${id}@example.com`,
    displayName: `Person ${id}`,
    role: 'member',
    isAdmin: false,
    isEditor: false,
    finance: 0,
    memberTeamIds: [],
    leaderTeamIds: [],
    lang: 'en',
    isSuperAdmin: false,
    adminAreas: [],
    ...over,
  };
}

/** A group with a tracked event and one materialized occurrence; returns ids. */
async function scaffold(opts: { endsAt?: string; startsOn?: string } = {}): Promise<{ groupId: number; occId: number }> {
  const g = await env.DB.prepare(`INSERT INTO groups (name) VALUES ('YA') RETURNING id`).first<{ id: number }>();
  const ev = await env.DB
    .prepare(
      `INSERT INTO group_events (group_id, title, recurrence, starts_on, start_time, track_attendance, active)
       VALUES (?1, 'Study', 'none', ?2, '19:00', 1, 1) RETURNING id`,
    )
    .bind(g!.id, opts.startsOn ?? '2030-06-20')
    .first<{ id: number }>();
  const occ = await env.DB
    .prepare(
      `INSERT INTO group_event_occurrences (event_id, occurs_on, starts_at, ends_at)
       VALUES (?1, '2030-06-09', '2030-06-09 23:00:00', ?2) RETURNING id`,
    )
    .bind(ev!.id, opts.endsAt ?? '2030-06-10 11:00:00')
    .first<{ id: number }>();
  return { groupId: g!.id, occId: occ!.id };
}

/** Person 3 leads the group: an attendance link works only for a current leader. */
async function lead(groupId: number): Promise<void> {
  await env.DB.prepare(`INSERT INTO group_members (group_id, person_id, display_name, is_admin) VALUES (?1, 3, 'Group Admin', 1)`).bind(groupId).run();
}

describe('attendance tokens', () => {
  it('mints, verifies (multi-use), and stamps used_at on first use', async () => {
    const { groupId, occId } = await scaffold();
    await lead(groupId);
    const raw = await createAttendanceToken(env.DB, occId, 3);

    const first = await verifyAttendanceToken(env.DB, raw);
    expect(first).toEqual({ occurrence_id: occId, person_id: 3 });
    const stamped = await env.DB.prepare('SELECT used_at FROM group_attendance_tokens WHERE person_id = 3').first<{ used_at: string | null }>();
    expect(stamped?.used_at).not.toBeNull();

    // Still valid after first use (multi-use until expiry).
    expect(await verifyAttendanceToken(env.DB, raw)).toEqual({ occurrence_id: occId, person_id: 3 });
  });

  it('rejects a tampered token', async () => {
    const { groupId, occId } = await scaffold();
    await lead(groupId);
    await createAttendanceToken(env.DB, occId, 3);
    expect(await verifyAttendanceToken(env.DB, 'not-a-real-token')).toBeNull();
  });

  it('rejects an expired token (past expires_at)', async () => {
    const { groupId, occId } = await scaffold();
    await lead(groupId);
    // Insert a token whose hash we know, with an expiry in the past.
    const raw = 'expired-raw-token';
    const hash = await sha256Hex(raw);
    await env.DB
      .prepare(`INSERT INTO group_attendance_tokens (occurrence_id, person_id, token_hash, expires_at) VALUES (?1, 3, ?2, datetime('now','-1 hour'))`)
      .bind(occId, hash)
      .run();
    expect(await verifyAttendanceToken(env.DB, raw)).toBeNull();
  });
});

describe('claimOccurrenceForEmail', () => {
  it('is won exactly once', async () => {
    const { occId } = await scaffold();
    expect(await claimOccurrenceForEmail(env.DB, occId)).toBe(true);
    expect(await claimOccurrenceForEmail(env.DB, occId)).toBe(false);
  });
});

describe('canRecordAttendance', () => {
  it('allows the occurrence group current admin', async () => {
    const { groupId, occId } = await scaffold();
    await env.DB.prepare(`INSERT INTO group_members (group_id, person_id, display_name, is_admin) VALUES (?1, 3, 'Group Admin', 1)`).bind(groupId).run();

    expect(await canRecordAttendance(env.DB, occId, sessionUser(3))).toBe(true);
  });

  it('rejects a removed group admin and a plain member', async () => {
    const { groupId, occId } = await scaffold();
    await env.DB.prepare(`INSERT INTO group_members (group_id, person_id, display_name, is_admin, removed_at) VALUES (?1, 3, 'Former Admin', 1, datetime('now'))`).bind(groupId).run();
    await env.DB.prepare(`INSERT INTO group_members (group_id, person_id, display_name, is_admin) VALUES (?1, 2, 'Member Two', 0)`).bind(groupId).run();

    expect(await canRecordAttendance(env.DB, occId, sessionUser(3))).toBe(false);
    expect(await canRecordAttendance(env.DB, occId, sessionUser(2))).toBe(false);
  });

  it('allows a super admin or a Groups-area admin without membership', async () => {
    const { occId } = await scaffold();

    expect(await canRecordAttendance(env.DB, occId, sessionUser(1, {
      role: 'admin', isAdmin: true, isSuperAdmin: true,
    }))).toBe(true);
    expect(await canRecordAttendance(env.DB, occId, sessionUser(1, {
      role: 'admin', isAdmin: true, adminAreas: ['groups'],
    }))).toBe(true);
  });

  it('rejects a generic admin and an attendance-only admin', async () => {
    const { occId } = await scaffold();

    expect(await canRecordAttendance(env.DB, occId, sessionUser(1, {
      role: 'admin', isAdmin: true,
    }))).toBe(false);
    expect(await canRecordAttendance(env.DB, occId, sessionUser(1, {
      role: 'admin', isAdmin: true, adminAreas: ['attendance'],
    }))).toBe(false);
  });
});

describe('saveAttendance', () => {
  it('upserts present/absent for every active member', async () => {
    const { groupId, occId } = await scaffold();
    const m1 = (await env.DB.prepare(`INSERT INTO group_members (group_id, person_id, display_name) VALUES (?1, 1, 'One') RETURNING id`).bind(groupId).first<{ id: number }>())!.id;
    const m2 = (await env.DB.prepare(`INSERT INTO group_members (group_id, person_id, display_name) VALUES (?1, 2, 'Two') RETURNING id`).bind(groupId).first<{ id: number }>())!.id;
    const m3 = (await env.DB.prepare(`INSERT INTO group_members (group_id, display_name) VALUES (?1, 'Guest') RETURNING id`).bind(groupId).first<{ id: number }>())!.id;

    await saveAttendance(env.DB, occId, [m1, m2], 1);
    expect(await presentSet(occId)).toEqual({ [m1]: 1, [m2]: 1, [m3]: 0 });

    // Re-save flips the set (upsert, not insert).
    await saveAttendance(env.DB, occId, [m3], 1);
    expect(await presentSet(occId)).toEqual({ [m1]: 0, [m2]: 0, [m3]: 1 });
  });
});

describe('getAttendanceMap', () => {
  it('returns member_id → present for recorded rows only (unrecorded members absent)', async () => {
    const { groupId, occId } = await scaffold();
    const m1 = (await env.DB.prepare(`INSERT INTO group_members (group_id, person_id, display_name) VALUES (?1, 1, 'One') RETURNING id`).bind(groupId).first<{ id: number }>())!.id;
    const m2 = (await env.DB.prepare(`INSERT INTO group_members (group_id, person_id, display_name) VALUES (?1, 2, 'Two') RETURNING id`).bind(groupId).first<{ id: number }>())!.id;
    const m3 = (await env.DB.prepare(`INSERT INTO group_members (group_id, display_name) VALUES (?1, 'Guest') RETURNING id`).bind(groupId).first<{ id: number }>())!.id;

    expect(await getAttendanceMap(env.DB, occId)).toEqual({}); // nothing recorded yet

    await saveAttendance(env.DB, occId, [m1], 1); // m1 present, m2/m3 absent
    expect(await getAttendanceMap(env.DB, occId)).toEqual({ [m1]: 1, [m2]: 0, [m3]: 0 });
  });
});

describe('sendAttendanceEmails', () => {
  it('emails each group admin with an email, claims the occurrence, and logs it', async () => {
    const NOW = new Date('2030-06-10T12:00:00Z');
    const { groupId, occId } = await scaffold({ endsAt: '2030-06-10 11:00:00' });
    // Person 3 is the group admin (has an email); person 2 is a non-admin member.
    await env.DB.prepare(`INSERT INTO group_members (group_id, person_id, display_name, is_admin) VALUES (?1, 3, 'Group Admin', 1)`).bind(groupId).run();
    await env.DB.prepare(`INSERT INTO group_members (group_id, person_id, display_name, is_admin) VALUES (?1, 2, 'Member Two', 0)`).bind(groupId).run();

    const sent = await sendAttendanceEmails(ENV, env.DB, NOW);
    expect(sent).toBe(1);

    const log = await env.DB.prepare("SELECT to_email, kind FROM email_log WHERE kind = 'attendance'").all<{ to_email: string; kind: string }>();
    expect(log.results.map((r: { to_email: string }) => r.to_email)).toEqual(['p3@example.com']);

    const claimed = await env.DB.prepare('SELECT attendance_email_sent_at FROM group_event_occurrences WHERE id = ?').bind(occId).first<{ attendance_email_sent_at: string | null }>();
    expect(claimed?.attendance_email_sent_at).not.toBeNull();

    // A second pass sends nothing (already claimed).
    expect(await sendAttendanceEmails(ENV, env.DB, NOW)).toBe(0);
  });

  describe('when the provider refuses a message', () => {
    const NOW = new Date('2030-06-10T12:00:00Z');
    const HOUR = 60 * 60 * 1000;
    /** A provider that refuses every address for which `refuses` is true, and records what it accepted. */
    function provider(refuses: (to: string) => boolean) {
      const accepted: string[] = [];
      const attempts: string[] = [];
      const send = async (message: { to: string }) => {
        attempts.push(message.to);
        await Promise.resolve();
        if (refuses(message.to)) throw new Error('provider unavailable');
        accepted.push(message.to);
      };
      return { accepted, attempts, env: { EMAIL: { send }, EMAIL_FROM: 'serve@example.com', APP_ORIGIN: 'https://church.example' } as never };
    }
    async function twoAdmins(): Promise<number> {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { groupId, occId } = await scaffold({ endsAt: '2030-06-10 11:00:00' });
      await env.DB.prepare(`INSERT INTO group_members (group_id, person_id, display_name, is_admin) VALUES (?1, 2, 'Two', 1), (?1, 3, 'Three', 1)`).bind(groupId).run();
      return occId;
    }

    it('retries only the admins who were not reached, on the next pass, and then stops', async () => {
      const occId = await twoAdmins();
      let down = true;
      const mail = provider((to) => down && to === 'p3@example.com');
      expect(await sendAttendanceEmails(mail.env, env.DB, NOW)).toBe(1);
      expect(mail.accepted).toEqual(['p2@example.com']);

      down = false;
      expect(await sendAttendanceEmails(mail.env, env.DB, new Date(NOW.getTime() + HOUR))).toBe(1);
      expect(mail.accepted).toEqual(['p2@example.com', 'p3@example.com']);
      expect(await sendAttendanceEmails(mail.env, env.DB, new Date(NOW.getTime() + 2 * HOUR))).toBe(0);
      expect(mail.attempts).toHaveLength(3);
      // One live link per person reached; the undelivered one is gone.
      const links = await env.DB.prepare('SELECT person_id FROM group_attendance_tokens WHERE occurrence_id = ?1 ORDER BY person_id').bind(occId).all<{ person_id: number }>();
      expect(links.results.map((r: { person_id: number }) => r.person_id)).toEqual([2, 3]);
    });

    it('gives up once the meeting ended more than a day ago', async () => {
      await twoAdmins();
      const mail = provider(() => true);
      for (let hour = 0; hour < 48; hour++) {
        expect(await sendAttendanceEmails(mail.env, env.DB, new Date(NOW.getTime() + hour * HOUR))).toBe(0);
      }
      // The meeting ended at 11:00: hourly passes from 12:00 to 10:00 the next day, two admins each.
      expect(mail.attempts).toHaveLength(23 * 2);
    });

    it('never mails anyone twice when passes overlap, during the first attempt or a retry', async () => {
      await twoAdmins();
      let down = true;
      const mail = provider((to) => down && to === 'p3@example.com');
      const overlap = () => Promise.all([1, 2, 3].map(() => sendAttendanceEmails(mail.env, env.DB, NOW)));
      await overlap();
      down = false;
      await overlap();
      expect([...mail.accepted].sort()).toEqual(['p2@example.com', 'p3@example.com']);
    });
  });

  it('skips entirely when the groups module is disabled', async () => {
    const NOW = new Date('2030-06-10T12:00:00Z');
    const { groupId } = await scaffold({ endsAt: '2030-06-10 11:00:00' });
    await env.DB.prepare(`INSERT INTO group_members (group_id, person_id, display_name, is_admin) VALUES (?1, 3, 'Group Admin', 1)`).bind(groupId).run();

    await setSetting(env.DB, 'module.groups', '0');
    clearModuleCache();
    expect(await sendAttendanceEmails(ENV, env.DB, NOW)).toBe(0);

    await setSetting(env.DB, 'module.groups', '1');
    clearModuleCache();
  });
});

/** Counts D1 round trips: every run/first/all, and one per batch() call. */
function countTrips(target: AppDb): { db: AppDb; trips: () => number } {
  let trips = 0;
  const inner = new WeakMap<AppStatement, AppStatement>();
  const wrap = (stmt: AppStatement): AppStatement => {
    const wrapped: AppStatement = {
      bind: (...values) => wrap(stmt.bind(...values)),
      first: <T,>(col?: string) => { trips += 1; return col === undefined ? stmt.first<T>() : stmt.first<T>(col); },
      all: <T,>() => { trips += 1; return stmt.all<T>(); },
      run: <T,>() => { trips += 1; return stmt.run<T>(); },
    };
    inner.set(wrapped, stmt);
    return wrapped;
  };
  return {
    db: {
      prepare: (sql) => wrap(target.prepare(sql)),
      batch: (stmts) => { trips += 1; return target.batch(stmts.map((s) => inner.get(s)!)); },
    },
    trips: () => trips,
  };
}

describe('hourly occurrence top-up', () => {
  const NOW = new Date('2030-06-10T12:00:00Z'); // a Monday, 07:00 in Chicago
  const input: GroupEventInput = {
    title: 'Study', description: '', location: null, recurrence: 'weekly', startsOn: '2029-06-11',
    startTime: '19:00', durationMin: 90, endsOn: null, trackAttendance: false,
  };
  const newGroup = async () => (await env.DB.prepare(`INSERT INTO groups (name) VALUES ('YA') RETURNING id`).first<{ id: number }>())!.id;
  const rowsOf = async (eventId: number) => (await env.DB
    .prepare(`SELECT occurs_on, starts_at, ends_at, deleted_at FROM group_event_occurrences WHERE event_id = ?1 ORDER BY occurs_on`)
    .bind(eventId)
    .all<{ occurs_on: string; starts_at: string; ends_at: string; deleted_at: string | null }>()).results;
  const tripsFor = async () => {
    clearModuleCache();
    const counted = countTrips(env.DB);
    await sendAttendanceEmails(ENV, counted.db, NOW);
    return counted.trips();
  };

  it('costs the same number of round trips however old or numerous the events are', async () => {
    const groupId = await newGroup();
    const idle = await tripsFor();
    await createEvent(env.DB, groupId, { ...input, startsOn: '2030-06-10' });
    const fresh = await tripsFor();
    expect(fresh).toBe(idle + 1);
    await createEvent(env.DB, groupId, { ...input, startsOn: '2029-06-11' }); // one year old
    await createEvent(env.DB, groupId, { ...input, startsOn: '2027-06-14' }); // three years old
    expect(await tripsFor()).toBe(fresh);
    // 51 weekly events send one upsert each: one more batch, and nothing is dropped.
    for (let i = 0; i < 48; i++) await createEvent(env.DB, groupId, { ...input, startsOn: '2030-06-10' });
    expect(await tripsFor()).toBe(fresh + 1);
    const written = await env.DB.prepare(`SELECT COUNT(*) AS n FROM group_event_occurrences WHERE occurs_on >= '2030-06-10'`).first<{ n: number }>();
    expect(written!.n).toBe(306);
  });

  it.each([
    ['weekly', '2029-06-11'],
    ['weekly', '2029-06-10'], // yesterday is an occurrence
    ['biweekly', '2029-06-18'],
    ['monthly', '2029-01-31'],
    ['monthly', '2029-05-09'],
    ['none', '2030-06-09'],
    ['none', '2030-06-08'],
    ['weekly', '2030-06-25'],
  ] as const)('writes the same rows as a full backfill from yesterday on (%s from %s)', async (recurrence, startsOn) => {
    const groupId = await newGroup();
    const full = await createEvent(env.DB, groupId, { ...input, recurrence, startsOn });
    await ensureOccurrences(env.DB, (await getEvent(env.DB, full))!, '2030-07-15', NOW);
    const expected = (await rowsOf(full)).filter((r) => r.occurs_on >= '2030-06-09');
    await env.DB.prepare('UPDATE group_events SET active = 0 WHERE id = ?1').bind(full).run();

    const cron = await createEvent(env.DB, groupId, { ...input, recurrence, startsOn });
    await sendAttendanceEmails(ENV, env.DB, NOW);
    expect(await rowsOf(cron)).toEqual(expected);
  });

  it('stops at ends_on, revives and corrects rows in the window, and leaves the past alone', async () => {
    const groupId = await newGroup();
    const id = await createEvent(env.DB, groupId, { ...input, endsOn: '2030-06-24' });
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO group_event_occurrences (event_id, occurs_on, starts_at, ends_at, deleted_at)
        VALUES (?1, '2030-06-03', '2030-06-03 01:00:00', '2030-06-03 02:00:00', NULL),
               (?1, '2030-05-27', '2030-05-27 01:00:00', '2030-05-27 02:00:00', '2030-05-28 00:00:00'),
               (?1, '2030-06-17', '2030-06-17 01:00:00', '2030-06-17 02:00:00', '2030-06-01 00:00:00')`).bind(id),
    ]);
    await sendAttendanceEmails(ENV, env.DB, NOW);
    expect(await rowsOf(id)).toEqual([
      { occurs_on: '2030-05-27', starts_at: '2030-05-27 01:00:00', ends_at: '2030-05-27 02:00:00', deleted_at: '2030-05-28 00:00:00' },
      { occurs_on: '2030-06-03', starts_at: '2030-06-03 01:00:00', ends_at: '2030-06-03 02:00:00', deleted_at: null },
      { occurs_on: '2030-06-10', starts_at: '2030-06-11 00:00:00', ends_at: '2030-06-11 01:30:00', deleted_at: null },
      { occurs_on: '2030-06-17', starts_at: '2030-06-18 00:00:00', ends_at: '2030-06-18 01:30:00', deleted_at: null },
      { occurs_on: '2030-06-24', starts_at: '2030-06-25 00:00:00', ends_at: '2030-06-25 01:30:00', deleted_at: null },
    ]);
  });
});

async function presentSet(occId: number): Promise<Record<number, number>> {
  const { results } = await env.DB.prepare('SELECT member_id, present FROM group_attendance WHERE occurrence_id = ?').bind(occId).all<{ member_id: number; present: number }>();
  return Object.fromEntries(results.map((r: { member_id: number; present: number }) => [r.member_id, r.present]));
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
