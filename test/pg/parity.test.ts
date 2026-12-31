import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { hasPg, pgClient, DATABASE_URL } from './helpers';
import { PgAdapter } from '../../src/lib/pgAdapter';
import type { AppDb } from '../../src/lib/appDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { getSetting, setSetting, getSettings, setSettings } from '../../src/lib/settings';
import { createLoginToken, consumeToken } from '../../src/lib/auth';
import { listMinistries, getPersonByEmail } from '../../src/lib/db';
import { listHouseholds, linkPersonToHousehold, getHousehold } from '../../src/lib/householdDb';
import { listPeople, saveEvent } from '../../src/lib/adminDb';
import { getNeedsAttention } from '../../src/lib/adminOverviewDb';
import { countRecentEmails, logEmail } from '../../src/lib/emailSettingsDb';
import type { SessionUser } from '../../src/lib/types';
import { listPlans } from '../../src/lib/planDb';
import { listActiveEvents } from '../../src/lib/publicDb';
import { getEnabledModules, clearModuleCache, MODULE_KEYS } from '../../src/lib/modules';
import { addNote, listNotes } from '../../src/lib/notesDb';
import { addMemberByPerson, listMembers, listPublicGroups } from '../../src/lib/groupDb';
import { createEvent, ensureOccurrences, topUpOccurrences, getEvent, listEventsForGroup } from '../../src/lib/groupEventDb';

// Cross-backend parity: every core *Db module runs unchanged against Postgres.
// The suite migrates + seeds a real PG database the way an operator would (the
// Task 6 runner pattern), constructs a PgAdapter over it, and exercises at least
// one read AND one write path per module — asserting on the real seeded rows.
// Any failure here is a portability bug to fix in the *source* (portably), never
// in the test. Self-skips (like every pg suite) when DATABASE_URL is unset.
describe.skipIf(!hasPg)('cross-backend parity (Postgres)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  let db: AppDb;

  const run = (script: string) =>
    execFileSync('node', [`scripts/db/${script}`], {
      env: { ...process.env, SUPABASE_DB_URL: DATABASE_URL },
      encoding: 'utf8',
    });

  beforeAll(async () => {
    run('seed-supabase.mjs');
    db = new PgAdapter(sql);
    clearModuleCache();
  });
  afterAll(async () => {
    await sql?.end();
  });

  // ── email log ─────────────────────────────────────────────────────────────
  it('counts the last 7 days of emails without refused ones', async () => {
    const before = await countRecentEmails(db);
    await logEmail(db, { to_email: 'parity-sent@example.com', kind: 'parity', status: 'sent' });
    await logEmail(db, { to_email: 'parity-failed@example.com', kind: 'parity', status: 'failed' });
    await db.prepare(`INSERT INTO email_log (to_email, kind, status, created_at) VALUES ('parity-old@example.com', 'parity', 'sent', datetime('now', '-8 days'))`).run();
    expect(await countRecentEmails(db)).toBe(before + 1);
  });

  // ── settings ──────────────────────────────────────────────────────────────
  describe('settings', () => {
    it('reads a seeded localized value', async () => {
      expect(await getSetting(db, 'site.name.en')).toBe('Church4Christ');
      expect(await getSetting(db, 'site.name.zh')).toBe('四方基督教会');
      expect(await getSetting(db, 'missing.key', 'fb')).toBe('fb');
    });
    it('setSetting round-trips and the ON CONFLICT upsert overwrites', async () => {
      await setSetting(db, 'parity.single', 'v1');
      expect(await getSetting(db, 'parity.single')).toBe('v1');
      await setSetting(db, 'parity.single', 'v2');
      expect(await getSetting(db, 'parity.single')).toBe('v2');
    });
    it('setSettings writes several in one batch', async () => {
      await setSettings(db, { 'parity.a': '1', 'parity.b': '2' });
      const got = await getSettings(db, ['parity.a', 'parity.b']);
      expect(got).toEqual({ 'parity.a': '1', 'parity.b': '2' });
    });
  });

  // ── auth (datetime('now', ?) modifiers) ─────────────────────────────────────
  describe('auth tokens', () => {
    it('createLoginToken issues a token that consumeToken atomically redeems once', async () => {
      const issued = await createLoginToken(db, 1);
      expect('raw' in issued).toBe(true);
      const raw = (issued as { raw: string }).raw;

      const first = await consumeToken(db, raw, 'login');
      expect(first).toEqual({ person_id: 1, assignment_id: null, expected_session_epoch: 0 });
      // Second consume must fail — used_at is now set (the WHERE clause is the guard).
      expect(await consumeToken(db, raw, 'login')).toBeNull();
    });
  });

  // ── db.ts: i18nJoin-backed ministries index ────────────────────────────────
  describe('ministries index (i18nJoin)', () => {
    it('lists active ministries localized, with team/open-signup rollups', async () => {
      const en = await listMinistries(db, 'en');
      expect(en).toHaveLength(10);
      const worship = en[0];
      expect(worship.slug).toBe('worship');
      expect(worship.name).toBe('Worship');
      expect(worship.teamCount).toBe(1);
      // Plan 1 (date('now','weekday 0')) is always today-or-future, so its one
      // open-signup worship position always counts.
      expect(worship.openSignupSlots).toBe(1);
      expect(en.find((m) => m.slug === 'children')?.teamCount).toBe(0);
    });
    it('falls back through the locale join to zh', async () => {
      const zh = await listMinistries(db, 'zh');
      expect(zh[0].name).toBe('敬拜');
    });
    it('getPersonByEmail finds a seeded person (lowercased)', async () => {
      const p = await getPersonByEmail(db, 'ADMIN@example.com');
      expect(p?.id).toBe(1);
      expect(p?.role).toBe('admin');
    });
  });

  // ── householdDb: rollup read + link write ──────────────────────────────────
  describe('households', () => {
    it('listHouseholds rolls up member_count and filters by name (LOWER LIKE)', async () => {
      const all = await listHouseholds(db);
      expect(await listHouseholds(scopeDatabase(db, 1))).toEqual(all);
      expect(all).toHaveLength(3);
      const chen = all.find((h) => h.name.startsWith('Chen Family'));
      expect(chen?.member_count).toBe(4); // David + Amy + dependents Ethan & Mia

      const filtered = await listHouseholds(db, { q: 'lin' });
      expect(filtered).toHaveLength(1);
      expect(filtered[0].name).toContain('Lin');
    });
    it('linkPersonToHousehold adds a real member (RETURNING id)', async () => {
      // Person 5 (Mark) and household 3 (Zhao) are both unlinked in the seed.
      const memberId = await linkPersonToHousehold(db, 3, 5);
      expect(typeof memberId).toBe('number');
      const h = await getHousehold(db, 3);
      expect(h?.members).toHaveLength(2);
      expect(h?.members.some((m) => m.person_id === 5)).toBe(true);
    });
  });

  // ── adminDb: people search (LOWER LIKE) + saveEvent (RETURNING + batch) ─────
  describe('adminDb people + events', () => {
    it('listPeople returns all seeded people and searches case-insensitively', async () => {
      expect(await listPeople(db)).toHaveLength(11);
      const chen = await listPeople(db, { q: 'CHEN' });
      expect(chen.map((p) => p.email).sort()).toEqual([
        'amy.chen@example.com',
        'pastor.david@example.com',
      ]);
      // The LIKE-wildcard escape: a literal '%' matches itself, nothing here.
      expect(await listPeople(db, { q: '%' })).toHaveLength(0);
    });
    it('listPeople filters by membership_status and household presence', async () => {
      const members = await listPeople(db, { status: 'member' });
      expect(members.every((p) => p.membership_status === 'member')).toBe(true);
      expect(members.length).toBeGreaterThan(0);
      const withHousehold = await listPeople(db, { household: true });
      expect(withHousehold.every((p) => p.household_name !== null)).toBe(true);
    });
    it('saveEvent inserts parent + i18n children + a revision in one transaction', async () => {
      const before = (await sql.unsafe('SELECT count(*)::int AS c FROM revisions'))[0].c as number;
      const res = await saveEvent(
        db,
        {
          id: null,
          titles: { en: 'Parity Event', zh: '平行事件' },
          blurbs: { en: 'EN blurb', zh: '中文简介' },
          imageKey: null,
          url: null,
          sort: 99,
          active: false, // keep it out of the public window so other tests are unaffected
          startsAt: null,
          endsAt: null,
        },
        'admin@example.com',
      );
      expect(typeof res.id).toBe('number');
      const i18n = await sql.unsafe('SELECT locale FROM event_i18n WHERE event_id = $1 ORDER BY locale', [res.id]);
      expect(i18n.map((r) => r.locale)).toEqual(['en', 'zh']);
      const after = (await sql.unsafe('SELECT count(*)::int AS c FROM revisions'))[0].c as number;
      expect(after).toBe(before + 1);
    });
  });

  // ── adminOverviewDb: the shortfall / HAVING-rewrite / GROUP BY query ────────
  describe('needs-attention (Postgres shortfall query)', () => {
    const adminUser: SessionUser = {
      id: 1, email: 'admin@example.com', displayName: 'Admin', role: 'admin',
      isAdmin: true, isEditor: true, isSuperAdmin: false, adminAreas: [],
      finance: 0, memberTeamIds: [], leaderTeamIds: [], lang: 'en',
    };

    it('admin scope reports the seeded pending app + testimony and the exact per-plan shortfalls', async () => {
      // Plans 1 (English service) and 9 (Chinese service) both land on the first
      // upcoming Sunday (seed: date('now','weekday 0')). Scoping the window to that
      // one day makes the grouped shortfall query return exactly those two plans.
      const anchor = (await db.prepare("SELECT date('now','weekday 0') AS d").first<{ d: string }>())!.d;
      const items = await getNeedsAttention(db, 'admin', adminUser, anchor, anchor, 'en');
      const byKind = (k: string) => items.filter((i) => i.kind === k);

      // One pending team application (person 9 → Worship), one pending testimony (#4).
      expect(byKind('apps')).toHaveLength(1);
      expect(byKind('apps')[0].en).toContain('1 new serving applications');
      expect(byKind('testimonies')).toHaveLength(1);
      expect(byKind('testimonies')[0].en).toContain('1 testimonies');
      // The seed never sets notified_at, so nothing is "stale".
      expect(byKind('stale')).toHaveLength(0);

      // Shortfall math per plan (needed − non-declined assignments, floored at 0,
      // summed): plan 1 → pos2 short 1 + pos8 short 2 = 3; plan 9 → pos6 short 1.
      const understaffed = byKind('understaffed');
      expect(understaffed).toHaveLength(2);
      const gapByHref = Object.fromEntries(
        understaffed.map((i) => [i.href, Number(/needs (\d+) role/.exec(i.en)![1])]),
      );
      expect(gapByHref['/en/serve/plans/1']).toBe(3);
      expect(gapByHref['/en/serve/plans/9']).toBe(1);
      // Service name resolved through the localized i18nJoin.
      expect(understaffed.find((i) => i.href === '/en/serve/plans/1')!.en).toContain('Sunday Worship (English)');
    });
  });

  // ── planDb: one read ───────────────────────────────────────────────────────
  describe('planDb', () => {
    it('listPlans returns the seeded future plans with localized service names', async () => {
      const plans = await listPlans(db, null, 'en');
      expect(plans.length).toBeGreaterThanOrEqual(16);
      const names = new Set(plans.map((p) => p.service_type_name));
      expect(names.has('Sunday Worship (English)')).toBe(true);
      expect(names.has('Chinese Sunday Worship')).toBe(true);
    });
  });

  // ── groupDb: public directory read + membership write ──────────────────────
  describe('groupDb', () => {
    it('listPublicGroups shows the seeded public group; listMembers rolls up its roster', async () => {
      const pub = await listPublicGroups(db);
      expect(pub.some((g) => g.name.startsWith('Young Adults'))).toBe(true);
      expect(pub.some((g) => g.name.startsWith('Prayer Partners'))).toBe(false); // private, hidden

      const ya = pub.find((g) => g.name.startsWith('Young Adults'))!;
      const members = await listMembers(db, ya.id);
      // Ben (admin) + Mark + Joshua + one name-only member (Hannah).
      expect(members).toHaveLength(4);
      expect(members[0].is_admin).toBe(1); // admins first
      expect(members.some((m) => m.person_id === null)).toBe(true); // name-only row
    });

    it('addMemberByPerson links a real person (RETURNING id)', async () => {
      const pub = await listPublicGroups(db);
      const ya = pub.find((g) => g.name.startsWith('Young Adults'))!;
      // Person 3 (Sarah) is not seeded into any group.
      const memberId = await addMemberByPerson(db, ya.id, 3);
      expect(typeof memberId).toBe('number');
      expect((await listMembers(db, ya.id)).some((m) => m.person_id === 3)).toBe(true);
    });
  });

  // ── groupEventDb: event read + occurrence generation write ──────────────────
  describe('groupEventDb', () => {
    it('listEventsForGroup returns the seeded weekly event', async () => {
      const pub = await listPublicGroups(db);
      const ya = pub.find((g) => g.name.startsWith('Young Adults'))!;
      const events = await listEventsForGroup(db, ya.id);
      expect(events.some((e) => e.title.startsWith('Friday Bible Study'))).toBe(true);
      expect(events.find((e) => e.title.startsWith('Friday Bible Study'))!.recurrence).toBe('weekly');
    });

    it('createEvent + ensureOccurrences write through the ON CONFLICT upsert', async () => {
      const pub = await listPublicGroups(db);
      const ya = pub.find((g) => g.name.startsWith('Young Adults'))!;
      const id = await createEvent(db, ya.id, {
        title: 'Parity Study',
        description: '',
        location: null,
        recurrence: 'none',
        startsOn: '2030-06-07',
        startTime: '19:00',
        durationMin: 90,
        endsOn: null,
        trackAttendance: false,
      });
      expect((await getEvent(db, id))!.title).toBe('Parity Study');
      const now = new Date('2030-06-01T12:00:00Z');
      const first = await ensureOccurrences(db, (await getEvent(db, id))!, '2030-12-31', now);
      expect(first).toBe(1);
      // Idempotent second run (ON CONFLICT DO UPDATE) still leaves one row.
      await ensureOccurrences(db, (await getEvent(db, id))!, '2030-12-31', now);
      const rows = await sql.unsafe('SELECT count(*)::int AS c FROM group_event_occurrences WHERE event_id = $1', [id]);
      expect(rows[0].c).toBe(1);
    });

    it('ensureOccurrences backfills a year-old weekly event, and a second save updates the same rows', async () => {
      const ya = (await listPublicGroups(db)).find((g) => g.name.startsWith('Young Adults'))!;
      const id = await createEvent(db, ya.id, {
        title: 'Year-old Study', description: '', location: null, recurrence: 'weekly', startsOn: '2029-06-01',
        startTime: '19:00', durationMin: 90, endsOn: null, trackAttendance: false,
      });
      const now = new Date('2030-06-01T12:00:00Z');
      const event = (await getEvent(db, id))!;
      expect(await ensureOccurrences(db, event, '2030-07-06', now)).toBe(58);
      expect(await ensureOccurrences(scopeDatabase(db, 1), { ...event, duration_min: 60 }, '2030-07-06', now)).toBe(58);
      const rows = await sql.unsafe(
        'SELECT count(*)::int AS c, min(occurs_on) AS first, max(occurs_on) AS last, min(ends_at) AS ends FROM group_event_occurrences WHERE event_id = $1', [id]);
      expect(rows[0]).toEqual({ c: 58, first: '2029-06-01', last: '2030-07-05', ends: '2029-06-02 01:00:00' });
    });

    it('topUpOccurrences batches only the window from yesterday on', async () => {
      const ya = (await listPublicGroups(db)).find((g) => g.name.startsWith('Young Adults'))!;
      const id = await createEvent(db, ya.id, {
        title: 'Old Study', description: '', location: null, recurrence: 'weekly', startsOn: '2029-06-10',
        startTime: '19:00', durationMin: 90, endsOn: null, trackAttendance: false,
      });
      const now = new Date('2030-06-10T12:00:00Z');
      const event = (await getEvent(db, id))!;
      await topUpOccurrences(db, [event], '2030-06-30', now);
      await topUpOccurrences(db, [event], '2030-06-30', now);
      const rows = await sql.unsafe('SELECT occurs_on, starts_at FROM group_event_occurrences WHERE event_id = $1 ORDER BY occurs_on', [id]);
      expect(rows.map((r) => r.occurs_on)).toEqual(['2030-06-09', '2030-06-16', '2030-06-23', '2030-06-30']);
      expect(rows[0].starts_at).toBe('2030-06-10 00:00:00');
    });
  });

  // ── publicDb: listActiveEvents ─────────────────────────────────────────────
  describe('publicDb', () => {
    it('listActiveEvents applies the visibility window + i18n fallback', async () => {
      const today = (await db.prepare("SELECT date('now','start of day') AS d").first<{ d: string }>())!.d;
      const events = await listActiveEvents(db, 'en', today);
      const titles = events.map((e) => e.title);
      expect(titles).toContain('Summer Bible Camp'); // event 1, active, window straddles today
      expect(titles).toContain('Baptism Sunday'); // event 2
      expect(titles).not.toContain('Easter Celebration'); // event 3, inactive + expired
      const camp = events.find((e) => e.title === 'Summer Bible Camp');
      expect(camp?.blurb).toContain('joyful week');
      // imageKey is a quoted (case-preserved) alias and the demo seed now media-backs events.
      expect(camp?.imageKey).toBe('uploads/40f5b98116a62896-event-summer-bible-camp.webp');
    });
  });

  // ── modules: getEnabledModules with the supabase backend ────────────────────
  describe('modules', () => {
    it("enables all modules on 'supabase' (giving + registration present)", async () => {
      clearModuleCache();
      const enabled = await getEnabledModules(db, 'supabase');
      expect(enabled.size).toBe(MODULE_KEYS.length);
      expect(enabled.has('giving')).toBe(true);
      expect(enabled.has('registration')).toBe(true);
    });
    it("backend gate drops giving on 'd1' and keeps portal and registration", async () => {
      clearModuleCache();
      const enabled = await getEnabledModules(db, 'd1');
      expect(enabled.size).toBe(MODULE_KEYS.length - 1);
      expect(enabled.has('giving')).toBe(false);
      expect(enabled.has('registration')).toBe(true);
      expect(enabled.has('portal')).toBe(true);
    });
  });

  // ── notesDb: create + list ─────────────────────────────────────────────────
  describe('notesDb', () => {
    it('addNote inserts (RETURNING id) and listNotes reads newest-first', async () => {
      const seeded = await listNotes(db, 2); // person 2 has one seeded note
      expect(seeded).toHaveLength(1);
      const noteId = await addNote(db, 2, 'admin@example.com', 'Parity follow-up note');
      expect(typeof noteId).toBe('number');
      const after = await listNotes(db, 2);
      expect(after).toHaveLength(2);
      expect(after[0].body).toBe('Parity follow-up note'); // newest first
    });
  });
});
