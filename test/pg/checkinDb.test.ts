import { familyVisits, familyBatch, returnVisit } from '../shared/childrenVisits';
import { checkInOnly, openVisitsDoNotBlock, overnightVisit, switchPickup } from '../shared/childrenPickup';
import { scopeDatabase } from '../../src/lib/campusScope';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { checkInChildren, checkOutChild, getHouseholdForKiosk, todayRoster, weeklyStats } from '../../src/lib/checkinDb';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { DATABASE_URL, hasPg, inFlight, pgClient } from './helpers';

describe.skipIf(!hasPg)('children check-in result contracts (PostgreSQL)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  let db: PgAdapter;
  const today = '2026-07-05';

  beforeAll(async () => {
    db = new PgAdapter(sql);
    await sql.unsafe(`
      INSERT INTO households (id, name) VALUES (1, 'Chen Family');
      INSERT INTO household_members (id, household_id, display_name, role) VALUES
        (1, 1, 'Ethan Chen', 'child'), (2, 1, 'Mia Chen', 'child');
      INSERT INTO checkin_events (id, name, active) VALUES
        (10, 'Nursery', 1), (11, 'Blue Room', 1);
      INSERT INTO checkins
        (id, event_id, household_id, household_member_id, child_name, security_code,
         checkin_date, checked_in_at, checked_out_at) VALUES
        (1, 10, 1, 1, 'Ethan Chen', 'A2B3', '2026-06-27', '2026-06-27 09:00:00', NULL),
        (2, 10, 1, 1, 'Ethan Chen', 'A2B3', '2026-06-28', '2026-06-28 09:00:00', NULL),
        (3, 10, 1, 2, 'Mia Chen', 'C4D5', '2026-07-05', '2026-07-05 09:00:00', NULL),
        (4, 11, 1, 2, 'Mia Chen', 'E6F7', '2026-07-05', '2026-07-05 09:30:00', '2026-07-05 10:00:00')
    `);
    await sql.unsafe("SELECT setval(pg_get_serial_sequence('checkins', 'id'), 4)");
  });

  afterAll(async () => { await sql?.end(); });

  it('buckets TEXT check-in dates across Saturday/Sunday and preserves numeric event totals', async () => {
    const stats = await weeklyStats(db, { today });
    expect(stats.weeks).toHaveLength(12);
    expect(stats.weeks.slice(-4)).toEqual([
      { weekStart: '2026-06-14', total: 0 },
      { weekStart: '2026-06-21', total: 1 },
      { weekStart: '2026-06-28', total: 1 },
      { weekStart: today, total: 2 },
    ]);
    expect(stats).toMatchObject({ thisWeek: 2, fourWeekAvg: 1, distinctChildrenThisMonth: 1, activeEvents: 2 });
    expect(stats.byEvent.slice().sort((a, b) => a.eventId - b.eventId)).toEqual([
      { eventId: 10, name: 'Nursery', counts: [0, 1, 1, 1] },
      { eventId: 11, name: 'Blue Room', counts: [0, 0, 0, 1] },
    ]);
  });

  it('returns the staff roster identities, pickup codes, and timestamp strings under their declared keys', async () => {
    expect(await todayRoster(db, today)).toEqual([
      { checkinId: 3, childName: 'Mia Chen', householdName: 'Chen Family', campusName: 'Main Campus', eventName: 'Nursery',
        securityCode: 'C4D5', checkedInAt: '2026-07-05 09:00:00', checkedOutAt: null },
      { checkinId: 4, childName: 'Mia Chen', householdName: 'Chen Family', campusName: 'Main Campus', eventName: 'Blue Room',
        securityCode: 'E6F7', checkedInAt: '2026-07-05 09:30:00', checkedOutAt: '2026-07-05 10:00:00' },
    ]);
  });

  it('associates existing open and checked-out kiosk entries with the correct child', async () => {
    expect(await getHouseholdForKiosk(db, 1, today)).toEqual({
      id: 1, name: 'Chen Family', children: [
        { memberId: 1, createdAt: expect.any(String), name: 'Ethan Chen', checkins: [] },
        { memberId: 2, createdAt: expect.any(String), name: 'Mia Chen', checkins: expect.arrayContaining([
          { checkinId: 3, eventId: 10, eventName: 'Nursery', date: today, checkedOutAt: null, waiting: true },
          { checkinId: 4, eventId: 11, eventName: 'Blue Room', date: today, checkedOutAt: '2026-07-05 10:00:00', waiting: false },
        ]) },
      ],
    });
  });

  it.each(['same child', 'siblings', 'two events'])('matches simultaneous admissions to the roster for %s', async scenario => {
    const date = scenario === 'two events' ? '2026-08-16' : scenario === 'siblings' ? '2026-08-02' : '2026-08-09';
    const ids = [1, scenario === 'siblings' ? 2 : 1];
    const url = new URL(DATABASE_URL);
    url.searchParams.set('default_transaction_isolation', 'repeatable read');
    const clients = [pgClient(url.href), pgClient(url.href)];
    try {
      for (const client of clients) {
        const [defaults] = await client.unsafe('SHOW default_transaction_isolation');
        expect(defaults.default_transaction_isolation).toBe('repeatable read');
      }
      // Hold both admission locks until the two connections are waiting to write.
      const pending = await sql.begin(async tx => {
        await tx.unsafe('LOCK TABLE household_members IN EXCLUSIVE MODE');
        const requests = clients.map((client, i) => inFlight(
          checkInChildren(scopeDatabase(new PgAdapter(client), 1), { eventId: scenario === 'two events' && i ? 11 : 10, householdId: 1, memberIds: [ids[i]], date }, 'supabase'),
        ));
        await vi.waitFor(async () => {
          const waiting = await tx.unsafe(`
            SELECT relation = 'household_members'::regclass AS writing
            FROM pg_locks JOIN pg_stat_activity USING (pid)
            WHERE NOT granted AND datname = current_database()
          `);
          expect(waiting).toHaveLength(2);
          expect(waiting.filter(lock => lock.writing)).toHaveLength(2);
        }, { timeout: 3000 });
        return { requests };
      });
      const receipts = await Promise.all(pending.requests);
      const rows = await todayRoster(db, date);
      expect(rows).toHaveLength(new Set(ids).size);
      expect(receipts.filter(r => r.code)).toHaveLength(rows.length);
      expect(receipts.flatMap(r => r.checkedIn).sort()).toEqual(rows.map(row => row.childName).sort());
      for (const row of rows) {
        expect(receipts.find(r => r.checkedIn.includes(row.childName))?.code).toBe(row.securityCode);
      }
      for (const row of rows) expect(row.securityCode).toMatch(/^[A-HJKMNP-Z2-9]{4}$/);
    } finally {
      await Promise.all(clients.map(client => client.end()));
    }
  });

  it('admits a return once from two devices, whichever choice each of them read', async () => {
    for (const recording of [[false, false], [false, true], [true, false]]) {
      const date = `2026-09-0${2 + recording.indexOf(true)}`;
      const visit = { eventId: 10, householdId: 1, memberIds: [1], date };
      const scoped = scopeDatabase(db, 1);
      const code = (await checkInChildren(scoped, visit, 'supabase')).code!;
      const [{ checkinId }] = await todayRoster(db, date);
      expect(await checkOutChild(scoped, { checkinId, householdId: 1, date, code })).toBe(true);
      const pickups = new Map([[1, (await todayRoster(db, date))[0].checkedOutAt!]]);
      const clients = [pgClient(), pgClient()];
      try {
        // Connect first: only the wait for the lock may count below.
        for (const client of clients) await client.unsafe('SELECT 1');
        const pending = await sql.begin(async tx => {
          await tx.unsafe('LOCK TABLE household_members IN EXCLUSIVE MODE');
          const requests = clients.map((client, i) => inFlight(checkInChildren(
            scopeDatabase(new PgAdapter(client), 1), { ...visit, pickups, recordPickup: recording[i] }, 'supabase')));
          await vi.waitFor(async () => {
            expect(await tx.unsafe(`SELECT 1 FROM pg_locks JOIN pg_stat_activity USING (pid)
              WHERE NOT granted AND datname = current_database()`)).toHaveLength(2);
          }, { timeout: 3000 });
          return { requests };
        });
        const receipts = await Promise.all(pending.requests);
        expect(receipts.map(r => r.checkedIn.length).sort()).toEqual([0, 1]);
        const winner = receipts.find(r => r.checkedIn.length)!;
        expect(await todayRoster(db, date)).toMatchObject([{ checkinId, securityCode: winner.code ?? '', checkedOutAt: null }]);
      } finally {
        await Promise.all(clients.map(client => client.end()));
      }
    }
  });

  it('checks admission capabilities on a scoped adapter', async () => {
    const wrapped = scopeDatabase({ prepare: db.prepare.bind(db), batch: db.batch.bind(db) }, 1);
    await expect(checkInChildren(wrapped, {
      eventId: 10, householdId: 1, memberIds: [1], date: '2027-10-10',
    }, 'supabase')).rejects.toThrow('row_locks_unavailable');
  });

  it.each(['same event', 'another event'])('checks the return confirmation for %s', event =>
    returnVisit(db, 'supabase', event === 'another event'));
  it('tracks a family through multiple visits', () => familyVisits(db, 'supabase'));
  it('applies a family submission as one campus batch', () => familyBatch(db, 'supabase'));
  it('checks children in without a code when pickup is not recorded', () => checkInOnly(db, 'supabase'));
  it('lets an open visit pass when pickup is not recorded', () => openVisitsDoNotBlock(db, 'supabase'));
  it('keeps a visit present for twelve hours across midnight', () => overnightVisit(db, 'supabase'));
  it('switches pickup recording without reviving old visits', () => switchPickup(db, 'supabase'));
});
