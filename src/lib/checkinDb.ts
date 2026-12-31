// Children's check-in: kiosk events admin (list/save/toggle), the kiosk
// household search that drives the "find your family" step, check-in/checkout,
// the kiosk household status view, the staff roster, and weekly stats.
// Children are household_members rows with role='child' and person_id NULL
// (see migrations/0003_people.sql).
import type { DbBackend } from './dbProvider';
import { assertRowLockSupport, type AppDb } from './appDb';
import { addDays } from './dates';
import { campusIdForDatabase } from './campusScope';
import { pickupWindow, type PickupWindow } from './pickupSetting';

export interface CheckinEvent {
  id: number;
  name: string;
  weekday: number | null;
  active: number;
}

export interface KioskHouseholdHit {
  id: number;
  name: string;
  phone: string | null;
  adults: string[];
  children: string[];
}

/** All check-in events (active and inactive), newest first, for the admin console. */
export async function listEventsAdmin(db: AppDb): Promise<CheckinEvent[]> {
  const { results } = await db
    .prepare(`SELECT id, name, weekday, active FROM checkin_events ORDER BY id DESC`)
    .all<CheckinEvent>();
  return results;
}

/** Active events offered on `weekday` (0=Sunday) or every day (weekday IS NULL) — the kiosk's event picker. */
export async function listActiveEvents(db: AppDb, weekday: number): Promise<CheckinEvent[]> {
  const { results } = await db
    .prepare(
      `SELECT id, name, weekday, active FROM checkin_events
       WHERE active = 1 AND (weekday IS NULL OR weekday = ?) ORDER BY id DESC`,
    )
    .bind(weekday)
    .all<CheckinEvent>();
  return results;
}

/** Create or update a check-in event. Returns the row's id. */
export async function saveEvent(db: AppDb, input: { id?: number; name: string; weekday: number | null }): Promise<number> {
  if (input.id === undefined) {
    const created = await db
      .prepare(`INSERT INTO checkin_events (name, weekday) VALUES (?, ?) RETURNING id`)
      .bind(input.name, input.weekday)
      .first<{ id: number }>();
    return created!.id;
  }
  await db
    .prepare(`UPDATE checkin_events SET name = ?, weekday = ?, updated_at = datetime('now') WHERE id = ?`)
    .bind(input.name, input.weekday, input.id)
    .run();
  return input.id;
}

/** Flip an event's active flag (quick list action). */
export async function toggleEventActive(db: AppDb, id: number, active: boolean): Promise<void> {
  await db
    .prepare(`UPDATE checkin_events SET active = ?, updated_at = datetime('now') WHERE id = ?`)
    .bind(active ? 1 : 0, id)
    .run();
}

/** Strip everything but digits, for phone-mode matching against user input. */
function digitsOf(s: string): string {
  return s.replace(/\D/g, '');
}

/** Escape LIKE wildcards (%, _, \) so a literal query searches for itself — see adminDb.ts:88-93. */
function likeEscape(s: string): string {
  return s.replace(/[%_\\]/g, '\\$&');
}

// Nested REPLACE chain that strips the formatting characters this app's phone
// inputs may contain, so a digits-only query can match regardless of how the
// stored phone is punctuated.
function digitStripExpr(col: string): string {
  return `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${col}, '-', ''), ' ', ''), '(', ''), ')', ''), '+', ''), '.', '')`;
}

/**
 * Kiosk household search: `digits.length >= 4` switches to phone mode (matching
 * household phone or an adult member's people.phone, digit-stripped), otherwise
 * name mode (case-insensitive substring match on a child's display_name). Only
 * households with at least one child ever appear, LIMIT 10. Runs two queries —
 * matched household ids, then their members grouped in JS — never N+1.
 */
export async function searchHouseholds(db: AppDb, q: string): Promise<KioskHouseholdHit[]> {
  const trimmed = q.trim();
  if (!trimmed) return [];
  const digits = digitsOf(trimmed);

  let matched: { id: number; name: string; phone: string | null }[];
  if (digits.length >= 4) {
    const { results } = await db
      .prepare(
        `SELECT DISTINCT h.id AS id, h.name AS name, h.phone AS phone
         FROM households h
         LEFT JOIN household_members hm ON hm.household_id = h.id AND hm.role = 'adult'
         LEFT JOIN people p ON p.id = hm.person_id
         WHERE h.deleted_at IS NULL
           AND EXISTS (SELECT 1 FROM household_members c WHERE c.household_id = h.id AND c.role = 'child')
           AND (
             (h.phone IS NOT NULL AND ${digitStripExpr('h.phone')} LIKE '%' || ? || '%' ESCAPE '\\')
             OR (p.phone IS NOT NULL AND ${digitStripExpr('p.phone')} LIKE '%' || ? || '%' ESCAPE '\\')
           )
         ORDER BY h.name
         LIMIT 10`,
      )
      .bind(likeEscape(digits), likeEscape(digits))
      .all<{ id: number; name: string; phone: string | null }>();
    matched = results;
  } else {
    const like = `%${likeEscape(trimmed)}%`;
    const { results } = await db
      .prepare(
        `SELECT DISTINCT h.id AS id, h.name AS name, h.phone AS phone
         FROM households h
         JOIN household_members c ON c.household_id = h.id AND c.role = 'child'
         WHERE h.deleted_at IS NULL AND LOWER(c.display_name) LIKE LOWER(?) ESCAPE '\\'
         ORDER BY h.name
         LIMIT 10`,
      )
      .bind(like)
      .all<{ id: number; name: string; phone: string | null }>();
    matched = results;
  }
  if (matched.length === 0) return [];

  const ids = matched.map((h) => h.id);
  const { results: members } = await db
    .prepare(
      `SELECT household_id, display_name, role FROM household_members
       WHERE household_id IN (${ids.map(() => '?').join(', ')})`,
    )
    .bind(...ids)
    .all<{ household_id: number; display_name: string; role: 'adult' | 'child' }>();

  return matched.map((h) => ({
    id: h.id,
    name: h.name,
    phone: h.phone,
    adults: members.filter((m) => m.household_id === h.id && m.role === 'adult').map((m) => m.display_name),
    children: members.filter((m) => m.household_id === h.id && m.role === 'child').map((m) => m.display_name),
  }));
}

export interface KioskChildStatus {
  memberId: number;
  /** When the row was created. With the id it names one person; see sameMember. */
  createdAt: string;
  name: string;
  checkins: KioskVisit[];
}

export interface KioskVisit {
  checkinId: number;
  eventId: number;
  eventName: string;
  /** The service day it started on: today, or yesterday for a visit that passed midnight. */
  date: string;
  checkedOutAt: string | null;
  /** Admitted with a code and not picked up yet. */
  waiting: boolean;
}

/** An open visit that was given a pickup code, on the service day or carried over midnight. */
const waitingSql = (c: string) => `(${c}.checked_out_at IS NULL AND ${c}.security_code <> ''
  AND ((${c}.checkin_date = ? AND ${c}.checked_in_at >= ?) OR (${c}.checkin_date = ? AND ${c}.checked_in_at >= ?)))`;
const waitingBinds = (w: PickupWindow) => [w.date, w.floor, w.previous, w.cutoff];

export interface RosterRow {
  checkinId: number;
  childName: string;
  householdName: string;
  campusName: string;
  eventName: string;
  /** Empty when the visit was admitted without recording pickup. */
  securityCode: string;
  checkedInAt: string;
  checkedOutAt: string | null;
}

export interface WeeklyStats {
  weeks: { weekStart: string; total: number }[];
  byEvent: { eventId: number; name: string; counts: number[] }[];
  thisWeek: number;
  fourWeekAvg: number;
  distinctChildrenThisMonth: number;
  activeEvents: number;
}

// Unambiguous alphabet for kiosk security codes — no 0/O/1/I/L, which are easy
// to confuse when a parent reads a printed code aloud at pickup.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/**
 * Random 4-char security code, e.g. `4X7Q`. The code guards child pickup, so
 * the default path uses the CSPRNG (crypto.getRandomValues); the injectable
 * `rand` exists for deterministic tests only. Discard the incomplete group at the
 * end of the uint32 range so every character has the same probability.
 */
export function generateSecurityCode(rand?: () => number): string {
  let code = '';
  if (rand) {
    for (let i = 0; i < 4; i++) code += CODE_ALPHABET[Math.floor(rand() * CODE_ALPHABET.length)];
    return code;
  }
  const buf = new Uint32Array(4);
  const limit = Math.floor(2 ** 32 / CODE_ALPHABET.length) * CODE_ALPHABET.length;
  while (code.length < 4) {
    crypto.getRandomValues(buf);
    for (const word of buf) {
      if (word < limit) code += CODE_ALPHABET[word % CODE_ALPHABET.length];
      if (code.length === 4) break;
    }
  }
  return code;
}

/** Sunday that starts the week containing `dateStr` (0=Sunday, per JS getUTCDay). */
function weekStartOf(dateStr: string): string {
  const dow = new Date(`${dateStr}T00:00:00Z`).getUTCDay();
  return addDays(dateStr, -dow);
}

/** One receipt per submission. A pickup timestamp identifies the visit the
 * picker offered for readmission. A missing timestamp means first admission.
 * `created` holds the createdAt the picker showed for each child: SQLite can give
 * a removed member's id to the next one, who must not be admitted from an old page.
 * With `recordPickup` false the visit gets no code, and nothing but a visit to the
 * same event on the same day stands in its way. After a pickup, that visit starts
 * again without a code under the same rule: only for the pickup time the page showed. */
export async function checkInChildren(
  db: AppDb,
  input: {
    eventId: number; householdId: number; memberIds: number[]; date: string;
    pickups?: ReadonlyMap<number, string>;
    otherPickups?: ReadonlyMap<number, ReadonlyMap<number, string>>;
    created?: ReadonlyMap<number, string>;
    recordPickup?: boolean;
    window?: PickupWindow;
  },
  backend: DbBackend,
) {
  assertRowLockSupport(db, backend);
  const campusId = campusIdForDatabase(db);
  if (campusId === null) throw new Error('campus_required');
  const { eventId, householdId, memberIds, date } = input;
  const requested = new Set(memberIds);
  if (!requested.size) throw new Error('no_children');

  // Resolve form choices from the household, keeping bind counts bounded
  // and acquiring rows in the same order on every device.
  const { results: children } = await db
    .prepare(`SELECT id FROM household_members
              WHERE household_id = ? AND role = 'child' ORDER BY id`)
    .bind(householdId)
    .all<{ id: number }>();
  const selected = children.filter(child => requested.has(child.id));
  if (!selected.length) throw new Error('no_children');

  const recordPickup = input.recordPickup ?? true;
  const window = input.window ?? pickupWindow(date);
  const candidate = recordPickup ? generateSecurityCode() : '';
  // D1 serializes batches. On Postgres lock each selected child before
  // reading visit state in a subsequent statement, even across events.
  const locks = db.supportsRowLocks ? selected.map(child => db.prepare(
    `SELECT id FROM household_members WHERE id = ? AND household_id = ? FOR UPDATE`,
  ).bind(child.id, householdId)) : [];

  // After a lock wait, the next statement must see the previous writer's commit.
  if (db.supportsRowLocks) locks.unshift(db.prepare('SET TRANSACTION ISOLATION LEVEL READ COMMITTED'));

  // A conflict outside the current household/campus must abort the entire
  // batch. The NOT NULL constraint makes this atomic on both databases.
  const writes = selected.map(child => {
    // Delimit exact event/time pairs. The pattern is built from database
    // values only. All picker entries together cost just one SQL parameter.
    const seen = [...(input.otherPickups?.get(child.id) ?? [])]
      .map(([id, time]) => `|${id}:${time}|`).join('');
    return db.prepare(
      `INSERT INTO checkins (event_id, household_id, household_member_id, child_name, security_code, checkin_date)
       SELECT ?, m.household_id, m.id, m.display_name, ?, ?
       FROM household_members m
       WHERE m.id = ? AND m.household_id = ? AND m.role = 'child'
         AND m.created_at = COALESCE(?, m.created_at)
         AND EXISTS (SELECT 1 FROM households h WHERE h.id = m.household_id AND h.deleted_at IS NULL)
${recordPickup ? `         AND NOT EXISTS (
         SELECT 1 FROM checkins prior
         WHERE prior.household_member_id = m.id AND prior.household_id = m.household_id
           AND prior.security_code <> '' AND (
             (prior.checkin_date = ? AND prior.event_id <> ? AND (
               (prior.checked_out_at IS NULL AND prior.checked_in_at >= ?) OR UPPER(prior.security_code) = ?
               OR (prior.checked_out_at IS NOT NULL
                   AND ? NOT LIKE '%|' || prior.event_id || ':' || prior.checked_out_at || '|%')))
             OR (prior.checkin_date = ? AND prior.checked_in_at >= ?
                 AND (prior.checked_out_at IS NULL OR UPPER(prior.security_code) = ?)))
       )` : ''}
       ON CONFLICT(event_id, household_member_id, checkin_date) DO UPDATE SET
         security_code = CASE WHEN checkins.campus_id = excluded.campus_id
                               AND checkins.household_id = excluded.household_id
                              THEN excluded.security_code ELSE NULL END,
         child_name = excluded.child_name, checked_in_at = excluded.checked_in_at, checked_out_at = NULL
       WHERE checkins.campus_id <> excluded.campus_id OR checkins.household_id <> excluded.household_id
          OR (checkins.checked_out_at IS NOT NULL AND checkins.checked_out_at = ?
              AND UPPER(checkins.security_code) <> excluded.security_code)
       RETURNING household_member_id, child_name`,
    ).bind(eventId, candidate, date,
      child.id, householdId, input.created ? input.created.get(child.id) ?? '' : null,
      ...(recordPickup
        ? [date, eventId, window.floor, candidate, seen, window.previous, window.cutoff, candidate] : []),
      input.pickups?.get(child.id) ?? null);
  });
  const results = (await db.batch<{ household_member_id: number; child_name: string }>([...locks, ...writes])).slice(locks.length);
  const checkedIn: string[] = [];
  const skipped: number[] = [];
  selected.forEach((child, i) => {
    const [saved] = results[i].results;
    if (saved) checkedIn.push(saved.child_name);
    else skipped.push(child.id);
  });
  return { code: checkedIn.length && recordPickup ? candidate : null, checkedIn, skipped };
}

/**
 * The kiosk's household view for pickup/status: the household plus each
 * child and their check-ins for `date` (possibly across multiple events), with
 * yesterday's visits that still count after midnight.
 * Returns null if the household doesn't exist or is soft-deleted.
 */
export async function getHouseholdForKiosk(
  db: AppDb,
  householdId: number,
  date: string,
  window: PickupWindow = pickupWindow(date),
): Promise<{ id: number; name: string; children: KioskChildStatus[] } | null> {
  const household = await db
    .prepare(`SELECT id, name FROM households WHERE id = ? AND deleted_at IS NULL`)
    .bind(householdId)
    .first<{ id: number; name: string }>();
  if (!household) return null;

  const { results: children } = await db
    .prepare(`SELECT id, display_name, created_at FROM household_members WHERE household_id = ? AND role = 'child' ORDER BY id`)
    .bind(householdId)
    .all<{ id: number; display_name: string; created_at: string }>();

  const { results: checkins } = await db
    .prepare(
      `SELECT c.id AS "checkinId", c.household_member_id AS "memberId", c.event_id AS "eventId", e.name AS "eventName",
              c.checkin_date AS "date", c.checked_out_at AS "checkedOutAt",
              CASE WHEN ${waitingSql('c')} THEN 1 ELSE 0 END AS waiting
       FROM checkins c JOIN checkin_events e ON e.id = c.event_id
       WHERE c.household_id = ? AND (c.checkin_date = ? OR (c.checkin_date = ? AND c.checked_in_at >= ?))
       ORDER BY c.checkin_date, c.id`,
    )
    .bind(...waitingBinds(window), householdId, date, window.previous, window.cutoff)
    .all<Omit<KioskVisit, 'waiting'> & { memberId: number; waiting: number }>();

  return {
    id: household.id,
    name: household.name,
    children: children.map((c) => ({
      memberId: c.id,
      createdAt: c.created_at,
      name: c.display_name,
      checkins: checkins
        .filter((ci) => ci.memberId === c.id)
        .map(({ memberId: _member, ...ci }) => ({ ...ci, waiting: Number(ci.waiting) === 1 })),
    })),
  };
}

// Preserve UTC SQL timestamps while distinguishing even two pickups within
// the same millisecond. Only the exact value from the picker admits a return.
function pickupTime(): string {
  const fraction = crypto.getRandomValues(new Uint32Array(1))[0].toString().padStart(10, '0');
  return new Date().toISOString().slice(0, -1).replace('T', ' ') + fraction;
}

/**
 * Parent-facing checkout: requires the security code (case-insensitive) and
 * only closes a waiting row for this household and service day. Returns false for a wrong code, an already
 * checked-out row, a visit without a code, or an unknown checkinId — never throws.
 */
export async function checkOutChild(db: AppDb, input: {
  checkinId: number; householdId: number; date: string; code: string; window?: PickupWindow;
}): Promise<boolean> {
  if (campusIdForDatabase(db) === null) return false;
  const { meta } = await db
    .prepare(`UPDATE checkins SET checked_out_at = ? WHERE id = ? AND household_id = ? AND ${waitingSql('checkins')} AND UPPER(security_code) = UPPER(?)`)
    .bind(pickupTime(), input.checkinId, input.householdId, ...waitingBinds(input.window ?? pickupWindow(input.date)), input.code)
    .run();
  return meta.changes > 0;
}

/** A repeated confirmation is read-only and must match the completed visit. */
export async function pickupComplete(db: AppDb, input: {
  checkinId: number; householdId: number; date: string; window?: PickupWindow;
}): Promise<boolean> {
  if (campusIdForDatabase(db) === null) return false;
  const window = input.window ?? pickupWindow(input.date);
  return !!await db.prepare(`SELECT id FROM checkins WHERE id = ? AND household_id = ?
    AND (checkin_date = ? OR (checkin_date = ? AND checked_in_at >= ?)) AND checked_out_at IS NOT NULL`)
    .bind(input.checkinId, input.householdId, window.date, window.previous, window.cutoff).first();
}

/**
 * Staff-facing checkout override: nobody has to know the security code. A return
 * to the same event reuses the row, so the code and time from the roster say which
 * visit is meant. A visit that was closed already stays as it is and counts as done,
 * so a second click is no surprise. Returns false when the roster row is out of date.
 */
export async function staffCheckOut(
  db: AppDb,
  visit: Pick<RosterRow, 'checkinId' | 'securityCode' | 'checkedInAt'>,
): Promise<boolean> {
  const { meta } = await db
    .prepare(`UPDATE checkins SET checked_out_at = ?
              WHERE id = ? AND security_code = ? AND checked_in_at = ? AND checked_out_at IS NULL
                AND security_code <> ''`)
    .bind(pickupTime(), visit.checkinId, visit.securityCode, visit.checkedInAt)
    .run();
  return meta.changes > 0 || !!await db
    .prepare(`SELECT id FROM checkins WHERE id = ? AND security_code = ? AND checked_in_at = ? AND checked_out_at IS NOT NULL
              AND security_code <> ''`)
    .bind(visit.checkinId, visit.securityCode, visit.checkedInAt)
    .first();
}

const ROSTER = `SELECT c.id AS "checkinId", c.child_name AS "childName", h.name AS "householdName", ca.name AS "campusName", e.name AS "eventName",
              c.security_code AS "securityCode", c.checked_in_at AS "checkedInAt", c.checked_out_at AS "checkedOutAt"
       FROM checkins c
       JOIN households h ON h.id = c.household_id
       JOIN campuses ca ON ca.id = c.campus_id
       JOIN checkin_events e ON e.id = c.event_id`;

/** All check-ins for `date`, joined with child/household/event names, oldest first — the staff roster screen. */
export async function todayRoster(db: AppDb, date: string): Promise<RosterRow[]> {
  const { results } = await db
    .prepare(`${ROSTER} WHERE c.checkin_date = ? ORDER BY c.checked_in_at, c.id`)
    .bind(date)
    .all<RosterRow>();
  return results;
}

/** Yesterday's visits with a code that were never closed. Staff see them all day, also when the
 * kiosk refuses the code because of its age or because pickup recording was switched off meanwhile. */
export async function yesterdayRoster(db: AppDb, window: PickupWindow): Promise<RosterRow[]> {
  const { results } = await db
    .prepare(`${ROSTER} WHERE c.checkin_date = ? AND c.checked_out_at IS NULL
              AND c.security_code <> '' ORDER BY c.checked_in_at, c.id`)
    .bind(window.previous)
    .all<RosterRow>();
  return results;
}

/** Visits whose pickup code the kiosk would still accept — what turning pickup recording off affects. */
export async function unusedCodes(db: AppDb, window: PickupWindow): Promise<RosterRow[]> {
  const { results } = await db
    .prepare(`${ROSTER} WHERE ${waitingSql('c')} ORDER BY c.checked_in_at, c.id`)
    .bind(...waitingBinds(window))
    .all<RosterRow>();
  return results;
}

/**
 * Admin dashboard stats: a zero-filled `weeksBack`-week (default 12) series
 * of Sunday-starting weeks ending with the week containing `today`, per-event
 * breakdown for the last 4 of those weeks, and a few at-a-glance totals.
 */
export async function weeklyStats(db: AppDb, opts: { today: string; weeksBack?: number }): Promise<WeeklyStats> {
  const weeksBack = opts.weeksBack ?? 12;
  const oldestWeekStart = addDays(weekStartOf(opts.today), -7 * (weeksBack - 1));

  const { results: rows } = await db
    .prepare(
      `SELECT c.checkin_date AS "checkinDate", c.event_id AS "eventId", e.name AS "eventName", COUNT(*) AS n
       FROM checkins c JOIN checkin_events e ON e.id = c.event_id
       WHERE c.checkin_date >= ?
       GROUP BY c.checkin_date, c.event_id, e.name`,
    )
    .bind(oldestWeekStart)
    .all<{ checkinDate: string; eventId: number; eventName: string; n: number }>();

  const weeks = Array.from({ length: weeksBack }, (_, i) => ({ weekStart: addDays(oldestWeekStart, i * 7), total: 0 }));
  const weekIndex = new Map(weeks.map((w, i) => [w.weekStart, i]));

  const byEventMap = new Map<number, { name: string; perWeek: Map<string, number> }>();
  for (const row of rows) {
    const ws = weekStartOf(row.checkinDate);
    const idx = weekIndex.get(ws);
    if (idx === undefined) continue; // outside the window (defensive; shouldn't happen)
    weeks[idx].total += row.n;

    const entry = byEventMap.get(row.eventId) ?? { name: row.eventName, perWeek: new Map<string, number>() };
    entry.perWeek.set(ws, (entry.perWeek.get(ws) ?? 0) + row.n);
    byEventMap.set(row.eventId, entry);
  }

  const last4Weeks = weeks.slice(-4);
  const byEvent = [...byEventMap.entries()].map(([eventId, { name, perWeek }]) => ({
    eventId,
    name,
    counts: last4Weeks.map((w) => perWeek.get(w.weekStart) ?? 0),
  }));

  const thisWeek = weeks[weeks.length - 1].total;
  const fourWeekAvg = Math.round(last4Weeks.reduce((sum, w) => sum + w.total, 0) / last4Weeks.length);

  const monthPrefix = opts.today.slice(0, 7);
  const monthRow = await db
    .prepare(`SELECT COUNT(DISTINCT household_member_id) AS n FROM checkins WHERE checkin_date LIKE ?`)
    .bind(`${monthPrefix}-%`)
    .first<{ n: number }>();
  const distinctChildrenThisMonth = monthRow?.n ?? 0;

  const activeRow = await db.prepare(`SELECT COUNT(*) AS n FROM checkin_events WHERE active = 1`).first<{ n: number }>();
  const activeEvents = activeRow?.n ?? 0;

  return { weeks, byEvent, thisWeek, fourWeekAvg, distinctChildrenThisMonth, activeEvents };
}

// The check-in batch uses this specific constraint to signal a roster conflict.
export function isRosterConflict(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const pg = error as Error & { code?: string; table_name?: string; column_name?: string };
  return (pg.code === '23502' && pg.table_name === 'checkins' && pg.column_name === 'security_code')
    || /NOT NULL constraint failed: checkins\.security_code\b/.test(error.message);
}
