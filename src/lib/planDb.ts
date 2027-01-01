// Scheduling engine: plan creation/generation, per-plan position needs,
// assignments (leader-driven), open-slot claims (volunteer-driven), responses,
// conflicts, open-slot discovery, and team availability.
//
// Campus: a plan, its needs and its assignments belong together by their ids. Writes give a new row the
// campus of the plan, and plan pages read and count by plan, so a row with another campus is not missed.
// Which teams fit a plan follows from its service type, because an older plan can name another campus.
//
// Authorization invariant: every write that touches a position re-derives the
// team from position_id server-side (canEditPosition) — never trust form-posted
// team ids. Volunteers mutate only their own rows (verified by person_id).
//
// Ported faithfully from the reference stack's src/lib/planDb.ts, adapted to church-cms:
// localized names come from *_i18n companion tables (via i18nJoin), there is no
// congregation column, plans/roster_assignments have no updated_at column, and
// team_members has no deleted_at column. respondToAssignment is the slice-3
// contract and is preserved verbatim below.

import type { AppDb, AppStatement } from './appDb';
import { hasAreaAccess } from './adminAreas';
import { inCampus, unscopedDatabase } from './campusScope';
import { i18nJoin } from './db';
import { editorialEligible } from './editorialLocale';
import { addDays, nextWeekday, todayInTz, CHURCH_TZ } from './dates';
import type { Locale } from './locales';
import { queryInChunks } from './sqlIn';
import type { SessionUser } from './types';

const TZ = CHURCH_TZ;
/** PostgreSQL refuses to compare a number above its integer range. */
const MAX_ID = 2_147_483_647;

export interface Conflict {
  kind: 'blockout' | 'double';
  detail: string; // blockout reason/time, or the conflicting service — position label
}

export type AssignResult = 'ok' | 'not_member' | 'full' | 'conflicts' | 'duplicate';
export type ClaimResult = 'ok' | 'not_member' | 'closed' | 'full' | 'taken' | 'conflict';

export interface AssignArgs {
  planId: number;
  positionId: number;
  personId: number;
  assignedBy: number;
  force?: boolean;
}

export interface ClaimArgs {
  planId: number;
  positionId: number;
  personId: number;
}

export interface CreatePlanArgs {
  serviceTypeId: number;
  planDate: string;
  title?: string | null;
  series?: string | null;
}

// ── Authorization ──

/** True when the user may edit scheduling for this position's team: Serve access, or leading the team. */
export async function canEditPosition(db: AppDb, user: SessionUser, positionId: number): Promise<boolean> {
  if (hasAreaAccess(user, 'serve')) return true;
  if (positionId > MAX_ID) return false;
  const row = await db
    .prepare(`SELECT team_id FROM positions WHERE id = ? AND deleted_at IS NULL`)
    .bind(positionId)
    .first<{ team_id: number }>();
  return row !== null && user.leaderTeamIds.includes(row.team_id);
}

// ── Plan creation & weekly generation ──

/** Writes a plan with the campus of its service type, also over a row from an earlier version; null when the type is not in reach. */
async function writePlan(db: AppDb, serviceTypeId: number, planDate: string, text?: { title: string | null; series: string | null }): Promise<number | null> {
  if (serviceTypeId > MAX_ID) return null;
  const row = await unscopedDatabase(db)
    .prepare(
      `INSERT INTO plans (campus_id, service_type_id, plan_date, title, series)
       SELECT st.campus_id, st.id, CAST(?2 AS TEXT), CAST(?3 AS TEXT), CAST(?4 AS TEXT) FROM service_types st
       WHERE st.id = ?1 AND st.deleted_at IS NULL${inCampus(db, 'st.campus_id')}
       ON CONFLICT(service_type_id, plan_date) DO UPDATE SET campus_id = excluded.campus_id, deleted_at = NULL${
         text ? ', title = excluded.title, series = excluded.series' : ''}
       RETURNING id`,
    )
    .bind(serviceTypeId, planDate, text?.title ?? null, text?.series ?? null)
    .first<{ id: number }>();
  return row?.id ?? null;
}

/** Revive-or-create against UNIQUE(service_type_id, plan_date). Returns the id, or null when the service type is not in the campus of `db`. */
export async function createPlan(db: AppDb, args: CreatePlanArgs): Promise<number | null> {
  return writePlan(db, args.serviceTypeId, args.planDate, { title: args.title ?? null, series: args.series ?? null });
}

/** SQL: the needs of a plan, with a position that belongs to a team of the campus of that plan. */
const fittingNeeds = (plan: string) => `plan_positions pp
             JOIN plans source ON source.id = pp.plan_id
             JOIN service_types fit ON fit.id = source.service_type_id
             JOIN positions pos ON pos.id = pp.position_id AND pos.deleted_at IS NULL
             JOIN teams tm ON tm.id = pos.team_id AND tm.deleted_at IS NULL AND tm.campus_id = fit.campus_id
             WHERE pp.plan_id = ${plan}`;

/**
 * Create a plan for every `weekday` (0=Sun..6=Sat) from the next occurrence
 * through `throughDate` (idempotent). The horizon is clamped to +370 days so a
 * mis-typed year can't insert hundreds of junk plans (and blow the Workers
 * subrequest cap). Each newly-empty plan copies its position needs from the
 * nearest earlier plan of the same service type that has any.
 */
export async function ensureWeeklyPlans(
  db: AppDb,
  serviceTypeId: number,
  weekday: number,
  throughDate: string,
  now: Date = new Date(),
): Promise<number> {
  const all = unscopedDatabase(db); // the plans follow from the service type
  const today = todayInTz(TZ, now);
  const cap = addDays(today, 370);
  if (throughDate > cap) throughDate = cap;
  let created = 0;
  for (let d = nextWeekday(today, weekday); d <= throughDate; d = addDays(d, 7)) {
    const planId = await writePlan(db, serviceTypeId, d);
    if (planId === null) return 0;

    const hasNeeds = await all
      .prepare(`SELECT 1 AS one FROM plan_positions WHERE plan_id = ? LIMIT 1`)
      .bind(planId)
      .first<{ one: number }>();
    if (!hasNeeds) {
      // Template = nearest earlier plan of this type that has needs.
      const template = await all
        .prepare(
          `SELECT plans.id FROM plans
           WHERE plans.service_type_id = ?1 AND plans.plan_date < ?2 AND plans.deleted_at IS NULL
             AND EXISTS (SELECT 1 FROM ${fittingNeeds('plans.id')})
           ORDER BY plans.plan_date DESC LIMIT 1`,
        )
        .bind(serviceTypeId, d)
        .first<{ id: number }>();
      if (template) {
        await all
          .prepare(
            `INSERT INTO plan_positions (campus_id, plan_id, position_id, needed, open_signup)
             SELECT tm.campus_id, CAST(?1 AS INTEGER), pp.position_id, pp.needed, pp.open_signup FROM ${fittingNeeds('?2')}`,
          )
          .bind(planId, template.id)
          .run();
      }
      created++;
    }
  }
  return created;
}

/**
 * Set (or clear, with needed <= 0) how many people a plan needs in a position of a team of its campus.
 * False when nothing was saved: the plan or the position is gone, or the team is of another campus.
 */
export async function setPlanPosition(
  db: AppDb,
  planId: number,
  positionId: number,
  needed: number,
  openSignup: boolean,
): Promise<boolean> {
  if (needed <= 0) {
    await unscopedDatabase(db)
      .prepare(
        `DELETE FROM plan_positions WHERE plan_id = ?1 AND position_id = ?2
         AND EXISTS (SELECT 1 FROM plans WHERE plans.id = ?1${inCampus(db, 'plans.campus_id')})`,
      )
      .bind(planId, positionId)
      .run();
    // Without an entry, also one that was cleared before, the position needs nobody.
    return (await unscopedDatabase(db)
      .prepare('SELECT 1 AS found FROM plan_positions WHERE plan_id = ?1 AND position_id = ?2')
      .bind(planId, positionId)
      .first()) === null;
  }
  const saved = await unscopedDatabase(db)
    .prepare(
      `INSERT INTO plan_positions (campus_id, plan_id, position_id, needed, open_signup)
       SELECT plans.campus_id, plans.id, pos.id, CAST(?3 AS INTEGER), CAST(?4 AS INTEGER)
       FROM plans
       JOIN positions pos ON pos.id = ?2 AND pos.deleted_at IS NULL
       JOIN service_types fit ON fit.id = plans.service_type_id
       JOIN teams tm ON tm.id = pos.team_id AND tm.deleted_at IS NULL AND tm.campus_id = fit.campus_id${inCampus(db, 'tm.campus_id')}
       WHERE plans.id = ?1 AND plans.deleted_at IS NULL${inCampus(db, 'plans.campus_id')}
       ON CONFLICT(plan_id, position_id) DO UPDATE SET campus_id = excluded.campus_id,
         needed = excluded.needed, open_signup = excluded.open_signup`,
    )
    .bind(planId, positionId, needed, openSignup ? 1 : 0)
    .run();
  return saved.meta.changes > 0;
}

// ── Conflicts ──

/**
 * Blockout + same-day double-booking warnings for scheduling personId on the
 * given plan. (a) Blockout overlap: the plan_date falls inside [start_date,
 * end_date]; when both the blockout and the plan's service type carry a time
 * range, a non-overlapping blockout auto-resolves (no conflict) — a whole-day
 * blockout always conflicts. (b) Double-booking: any non-declined, non-deleted
 * assignment the person holds on a same-date plan of ANY service type —
 * including a different position on this same plan. The exact target slot never
 * self-flags because assignPerson/claimOpenSlot return 'duplicate'/'taken'
 * before conflicts are checked, and declined/deleted rows are filtered here.
 * Double-booking labels use the English (default) name — callers needing the
 * viewer's locale re-localize from the ids.
 */
export async function getConflicts(db: AppDb, personId: number, planId: number): Promise<Conflict[]> {
  const plan = await db
    .prepare(
      `SELECT plans.plan_date, service_types.start_time, service_types.end_time
       FROM plans JOIN service_types ON service_types.id = plans.service_type_id
       WHERE plans.id = ? AND plans.deleted_at IS NULL`,
    )
    .bind(planId)
    .first<{ plan_date: string; start_time: string | null; end_time: string | null }>();
  if (!plan) return [];

  const conflicts: Conflict[] = [];
  const { results: blockouts } = await db
    .prepare(
      `SELECT reason, start_time, end_time FROM blockout_dates
       WHERE person_id = ?1 AND start_date <= ?2 AND end_date >= ?2`,
    )
    .bind(personId, plan.plan_date)
    .all<{ reason: string | null; start_time: string | null; end_time: string | null }>();
  for (const b of blockouts) {
    if (b.start_time && b.end_time && plan.start_time && plan.end_time) {
      const overlaps = b.start_time < plan.end_time && b.end_time > plan.start_time;
      if (!overlaps) continue;
    }
    const time = b.start_time && b.end_time ? `${b.start_time}–${b.end_time}` : '';
    const detail = [time, b.reason ?? ''].filter(Boolean).join(' · ');
    conflicts.push({ kind: 'blockout', detail });
  }

  const stJ = i18nJoin('service_type_i18n', 'st', 'service_type_id', ['name'], 'en');
  const posJ = i18nJoin('position_i18n', 'pos', 'position_id', ['name'], 'en');
  const { results: doubles } = await unscopedDatabase(db)
    .prepare(
      `SELECT COALESCE(st_l.name, st_d.name) AS st_name,
              COALESCE(pos_l.name, pos_d.name) AS pos_name
       FROM roster_assignments ra
       JOIN plans p ON p.id = ra.plan_id AND p.deleted_at IS NULL
       JOIN service_types st ON st.id = p.service_type_id
       ${stJ.joins}
       JOIN positions pos ON pos.id = ra.position_id
       ${posJ.joins}
       WHERE ra.person_id = ?1 AND p.plan_date = ?2
         AND ra.status != 'D' AND ra.deleted_at IS NULL${inCampus(db, 'p.campus_id')}`,
    )
    .bind(personId, plan.plan_date)
    .all<{ st_name: string; pos_name: string }>();
  for (const d of doubles) conflicts.push({ kind: 'double', detail: `${d.st_name} — ${d.pos_name}` });
  return conflicts;
}

// ── Assignment (leader-driven) ──

/**
 * Leader-driven assignment: creates/revives an Unconfirmed request. Returns
 * 'not_member' when the person cannot be assigned (see canBeAssigned), also with `force`;
 * 'duplicate' when the person is already actively assigned to this slot; 'full'
 * when the position's `needed` cap (counting non-declined assignees) is reached;
 * 'conflicts' when getConflicts is non-empty and `force` is not set (conflicts
 * are warnings — pass force=true to override); otherwise 'ok'. A soft-deleted or
 * previously-declined row for the same slot is revived to status 'U'.
 */
export async function assignPerson(db: AppDb, args: AssignArgs): Promise<AssignResult> {
  const { planId, positionId, personId, assignedBy, force = false } = args;
  const all = unscopedDatabase(db);

  const plan = await db
    .prepare(`SELECT id FROM plans WHERE id = ? AND deleted_at IS NULL`)
    .bind(planId)
    .first<{ id: number }>();
  if (!plan) return 'full';
  // Checked first, so the answer does not depend on the slot.
  if (!(await canBeAssigned(db, planId, positionId, personId))) return 'not_member';

  // Already actively assigned to this exact slot → duplicate. A declined or
  // soft-deleted row is not a duplicate; it gets revived below.
  const existing = await all
    .prepare(
      `SELECT status FROM roster_assignments
       WHERE plan_id = ?1 AND position_id = ?2 AND person_id = ?3
         AND deleted_at IS NULL AND status != 'D'`,
    )
    .bind(planId, positionId, personId)
    .first<{ status: string }>();
  if (existing) return 'duplicate';

  const cap = await all
    .prepare(
      `SELECT (SELECT needed FROM plan_positions WHERE plan_id = ?1 AND position_id = ?2) AS needed,
              (SELECT COUNT(*) FROM roster_assignments
               WHERE plan_id = ?1 AND position_id = ?2 AND status != 'D' AND deleted_at IS NULL
                 AND person_id != ?3) AS taken`,
    )
    .bind(planId, positionId, personId)
    .first<{ needed: number | null; taken: number }>();
  if ((cap?.needed ?? 0) <= (cap?.taken ?? 0)) return 'full';

  if (!force) {
    const conflicts = await getConflicts(db, personId, planId);
    if (conflicts.length > 0) return 'conflicts';
  }

  const written = await inSlot(all, planId, positionId, all
    .prepare(
      `INSERT INTO roster_assignments (campus_id, plan_id, position_id, person_id, status, assigned_by)
       SELECT plans.campus_id, pp.plan_id, pp.position_id, CAST(?3 AS INTEGER), 'U', CAST(?4 AS TEXT)
       FROM plan_positions pp
       JOIN plans ON plans.id = pp.plan_id AND plans.deleted_at IS NULL
       WHERE pp.plan_id = ?1 AND pp.position_id = ?2 AND ${slotInTeam(db)} AND ${TAKEN} < pp.needed
       ON CONFLICT(plan_id, position_id, person_id)
       DO UPDATE SET campus_id = excluded.campus_id, status = 'U', decline_reason = NULL, responded_at = NULL, notified_at = NULL,
                     is_signup = 0, assigned_by = excluded.assigned_by, deleted_at = NULL
         WHERE roster_assignments.status = 'D' OR roster_assignments.deleted_at IS NOT NULL`,
    )
    .bind(planId, positionId, personId, String(assignedBy)));
  if (written) return 'ok';
  if (!(await canBeAssigned(db, planId, positionId, personId))) return 'not_member';
  return (await holdsSlot(all, args)) ? 'duplicate' : 'full';
}

/**
 * The person is in the team of the position, active, and in the campus of the team, which is the
 * campus of the service type: an older plan can name another campus. For the unscoped database.
 */
const inTeam = (db: AppDb, plan: string, position: string, person: string) => `EXISTS (SELECT 1 FROM positions own
              JOIN teams tm ON tm.id = own.team_id AND tm.deleted_at IS NULL${inCampus(db, 'tm.campus_id')}
              JOIN plans date ON date.id = ${plan}
              JOIN service_types fit ON fit.id = date.service_type_id AND fit.campus_id = tm.campus_id
              JOIN team_members mine ON mine.team_id = tm.id AND mine.person_id = ${person}
              JOIN people p ON p.id = mine.person_id AND p.active = 1 AND p.deleted_at IS NULL
              JOIN campus_memberships cm ON cm.person_id = p.id AND cm.campus_id = tm.campus_id AND cm.active = 1
              WHERE own.id = ${position} AND own.deleted_at IS NULL)`;
const slotInTeam = (db: AppDb) => inTeam(db, '?1', '?2', '?3');

/**
 * Who can be put on a date: an active member of the position's team, in the campus of the service type. The
 * same for everybody who assigns, without an age limit. Only for new assignments: those that
 * exist stay, also after the person left the team.
 */
export async function canBeAssigned(db: AppDb, planId: number, positionId: number, personId: number): Promise<boolean> {
  if (Math.max(planId, positionId, personId) > MAX_ID) return false;
  return (await unscopedDatabase(db)
    .prepare(`SELECT 1 AS yes FROM plans WHERE plans.id = ?1${inCampus(db, 'plans.campus_id')} AND ${slotInTeam(db)}`)
    .bind(planId, positionId, personId)
    .first()) !== null;
}

/** The members of a team who can be put on a date, for the lists on the pages. */
export async function listAssignable(db: AppDb, teamId: number): Promise<{ person_id: number; display_name: string }[]> {
  const { results } = await unscopedDatabase(db)
    .prepare(
      `SELECT p.id AS person_id, p.display_name AS display_name
       FROM teams tm
       JOIN team_members mine ON mine.team_id = tm.id
       JOIN people p ON p.id = mine.person_id AND p.active = 1 AND p.deleted_at IS NULL
       JOIN campus_memberships cm ON cm.person_id = p.id AND cm.campus_id = tm.campus_id AND cm.active = 1
       WHERE tm.id = ? AND tm.deleted_at IS NULL${inCampus(db, 'tm.campus_id')}
       ORDER BY mine.is_leader DESC, p.display_name, p.id`,
    )
    .bind(teamId)
    .all<{ person_id: number; display_name: string }>();
  return results;
}

/** SQL: 1 when the person does not belong to the campus now, else 0. */
export const leftCampus = (person: string, campus: string): string => `CASE WHEN EXISTS (SELECT 1 FROM campus_memberships here
              WHERE here.person_id = ${person} AND here.campus_id = ${campus} AND here.active = 1) THEN 0 ELSE 1 END`;

/** The people who hold the slot of the plan `?1` and the position `?2`. */
const TAKEN = `(SELECT COUNT(*) FROM roster_assignments
              WHERE plan_id = ?1 AND position_id = ?2 AND status != 'D' AND deleted_at IS NULL)`;

/**
 * Runs a write that counts the places of a slot itself; true when it changed something. Such
 * writes to one slot run one after another: D1 serializes batches, PostgreSQL locks the slot and
 * counts in the next statement.
 */
async function inSlot(db: AppDb, planId: number, positionId: number, write: AppStatement): Promise<boolean> {
  const lock = db.supportsRowLocks ? [
    db.prepare('SET TRANSACTION ISOLATION LEVEL READ COMMITTED'),
    db.prepare('SELECT needed FROM plan_positions WHERE plan_id = ?1 AND position_id = ?2 FOR UPDATE').bind(planId, positionId),
  ] : [];
  const results = await db.batch([...lock, write]);
  return results[results.length - 1].meta.changes > 0;
}

async function holdsSlot(db: AppDb, slot: { planId: number; positionId: number; personId: number }): Promise<boolean> {
  const mine = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM roster_assignments
       WHERE plan_id = ?1 AND position_id = ?2 AND person_id = ?3 AND status != 'D' AND deleted_at IS NULL`,
    )
    .bind(slot.planId, slot.positionId, slot.personId)
    .first<number>('n');
  return Number(mine) > 0;
}

// ── Open-slot claim (volunteer-driven) ──

/**
 * Volunteer-driven claim of an open slot: creates a Confirmed self-signup.
 * Guards (re-derived server-side): the person must be a member of the position's
 * team, active and in its campus ('not_member'); the slot must exist and be open_signup ('closed'); the
 * person must not already hold it ('taken'); it must not be full ('full'); and
 * getConflicts must be empty — claims NEVER force ('conflict'). On success the
 * row is status 'C', is_signup 1.
 */
export async function claimOpenSlot(db: AppDb, args: ClaimArgs): Promise<ClaimResult> {
  const { planId, positionId, personId } = args;
  const all = unscopedDatabase(db);

  const state = await all
    .prepare(
      `SELECT pos.team_id AS team_id, pp.needed AS needed, pp.open_signup AS open_signup,
              CASE WHEN ${slotInTeam(db)} THEN 1 ELSE 0 END AS is_member,
              (SELECT COUNT(*) FROM roster_assignments
               WHERE plan_id = ?1 AND position_id = ?2 AND status != 'D' AND deleted_at IS NULL) AS taken,
              (SELECT COUNT(*) FROM roster_assignments
               WHERE plan_id = ?1 AND position_id = ?2 AND person_id = ?3 AND status != 'D' AND deleted_at IS NULL) AS mine
       FROM plan_positions pp
       JOIN plans ON plans.id = pp.plan_id AND plans.deleted_at IS NULL
       JOIN positions pos ON pos.id = pp.position_id AND pos.deleted_at IS NULL
       WHERE pp.plan_id = ?1 AND pp.position_id = ?2${inCampus(db, 'plans.campus_id')}`,
    )
    .bind(planId, positionId, personId)
    .first<{ team_id: number; needed: number; open_signup: number; is_member: number; taken: number; mine: number }>();
  if (!state) return 'closed';
  if (Number(state.is_member) === 0) return 'not_member';
  if (state.open_signup !== 1) return 'closed';
  if (state.mine > 0) return 'taken';
  if (state.taken >= state.needed) return 'full';

  const conflicts = await getConflicts(db, personId, planId);
  if (conflicts.length > 0) return 'conflict';

  const claimed = await inSlot(all, planId, positionId, all
    .prepare(
      `INSERT INTO roster_assignments (campus_id, plan_id, position_id, person_id, status, is_signup, assigned_by, responded_at)
       SELECT plans.campus_id, pp.plan_id, pp.position_id, CAST(?3 AS INTEGER), 'C', 1, CAST(?4 AS TEXT), datetime('now')
       FROM plan_positions pp
       JOIN plans ON plans.id = pp.plan_id AND plans.deleted_at IS NULL
       WHERE pp.plan_id = ?1 AND pp.position_id = ?2 AND pp.open_signup = 1
         AND ${slotInTeam(db)} AND ${TAKEN} < pp.needed
       ON CONFLICT(plan_id, position_id, person_id)
       DO UPDATE SET campus_id = excluded.campus_id, status = 'C', is_signup = 1, decline_reason = NULL,
                     responded_at = datetime('now'), deleted_at = NULL`,
    )
    // assigned_by is text, person_id a number: PostgreSQL gives each parameter one type.
    .bind(planId, positionId, personId, String(personId)));
  if (claimed) return 'ok';
  if (!(await canBeAssigned(db, planId, positionId, personId))) return 'not_member';
  return (await holdsSlot(all, args)) ? 'taken' : 'full';
}

// ── Removal ──

/** Soft-delete an assignment. Authorize via getAssignmentPositionId + canEditPosition. */
export async function removeAssignment(db: AppDb, assignmentId: number): Promise<void> {
  await unscopedDatabase(db)
    .prepare(
      `UPDATE roster_assignments SET deleted_at = datetime('now') WHERE id = ?
       AND EXISTS (SELECT 1 FROM plans WHERE plans.id = roster_assignments.plan_id${inCampus(db, 'plans.campus_id')})`,
    )
    .bind(assignmentId)
    .run();
}

/** The position_id of a live assignment (for re-deriving the team to authorize). */
export async function getAssignmentPositionId(db: AppDb, assignmentId: number): Promise<number | null> {
  if (assignmentId > MAX_ID) return null;
  const row = await unscopedDatabase(db)
    .prepare(
      `SELECT ra.position_id AS position_id FROM roster_assignments ra JOIN plans ON plans.id = ra.plan_id
       WHERE ra.id = ? AND ra.deleted_at IS NULL${inCampus(db, 'plans.campus_id')}`,
    )
    .bind(assignmentId)
    .first<{ position_id: number }>();
  return row?.position_id ?? null;
}

// ── Open-slot discovery (volunteer) ──

export interface OpenSlot {
  plan_id: number;
  position_id: number;
  needed: number;
  taken: number;
  plan_date: string;
  service_type_name: string;
  position_name: string;
  team_id: number;
  team_name: string;
}

/**
 * Future open-signup slots the person could still claim (see canBeAssigned): on teams they belong
 * to, in a campus they belong to, not full, not already theirs, and excluding dates where they're blocked
 * out or already serving. Localized names via i18n with an en fallback.
 */
export async function listOpenSlotsForPerson(db: AppDb, personId: number, locale: Locale): Promise<OpenSlot[]> {
  const fromDate = todayInTz(TZ);
  const stJ = i18nJoin('service_type_i18n', 'st', 'service_type_id', ['name'], locale);
  const posJ = i18nJoin('position_i18n', 'pos', 'position_id', ['name'], locale);
  const tmJ = i18nJoin('team_i18n', 'tm', 'team_id', ['name'], locale);
  const { results } = await unscopedDatabase(db)
    .prepare(
      `SELECT pp.plan_id AS plan_id, pp.position_id AS position_id, pp.needed AS needed,
              plans.plan_date AS plan_date,
              COALESCE(st_l.name, st_d.name) AS service_type_name,
              COALESCE(pos_l.name, pos_d.name) AS position_name,
              tm.id AS team_id, COALESCE(tm_l.name, tm_d.name) AS team_name,
              (SELECT COUNT(*) FROM roster_assignments ra
               WHERE ra.plan_id = pp.plan_id AND ra.position_id = pp.position_id
                 AND ra.status != 'D' AND ra.deleted_at IS NULL) AS taken
       FROM plan_positions pp
       JOIN plans ON plans.id = pp.plan_id AND plans.deleted_at IS NULL
       JOIN service_types st ON st.id = plans.service_type_id AND st.deleted_at IS NULL
       ${stJ.joins}
       JOIN positions pos ON pos.id = pp.position_id AND pos.deleted_at IS NULL
       ${posJ.joins}
       JOIN teams tm ON tm.id = pos.team_id AND tm.deleted_at IS NULL
       ${tmJ.joins}
       WHERE pp.open_signup = 1 AND plans.plan_date >= ?1${inCampus(db, 'plans.campus_id')}
         AND ${inTeam(db, 'plans.id', 'pos.id', '?2')}
         AND (SELECT COUNT(*) FROM roster_assignments ra
              WHERE ra.plan_id = pp.plan_id AND ra.position_id = pp.position_id
                AND ra.status != 'D' AND ra.deleted_at IS NULL) < pp.needed
         AND NOT EXISTS (SELECT 1 FROM roster_assignments ra
              WHERE ra.plan_id = pp.plan_id AND ra.position_id = pp.position_id
                AND ra.person_id = ?2 AND ra.status != 'D' AND ra.deleted_at IS NULL)
         AND NOT EXISTS (SELECT 1 FROM blockout_dates b
              WHERE b.person_id = ?2 AND b.start_date <= plans.plan_date AND b.end_date >= plans.plan_date${inCampus(db, 'b.campus_id')})
         AND NOT EXISTS (SELECT 1 FROM roster_assignments ra2
              JOIN plans p2 ON p2.id = ra2.plan_id AND p2.deleted_at IS NULL
              WHERE ra2.person_id = ?2 AND p2.plan_date = plans.plan_date
                AND ra2.status != 'D' AND ra2.deleted_at IS NULL${inCampus(db, 'p2.campus_id')})
       ORDER BY plans.plan_date, tm.sort, pos.sort`,
    )
    .bind(fromDate, personId)
    .all<OpenSlot>();
  return results;
}

// ── Team availability matrix (members × next N plans) ──

export interface AvailPlan {
  id: number;
  plan_date: string;
}

export interface AvailCell {
  /** 'none' for somebody who does not belong to the campus now: nothing about when they can serve. */
  state: 'scheduled' | 'available' | 'blocked' | 'none';
  label: string; // scheduled position name, or blockout time/reason
}

export interface AvailRow {
  person_id: number;
  name: string;
  /** 1 when the person does not belong to the campus of the team now. */
  left_campus: number;
  cells: AvailCell[];
}

export interface AvailabilityData {
  plans: AvailPlan[];
  rows: AvailRow[];
}

/** Team roster availability across the next 4 plans carrying any of the team's positions. */
export async function getTeamAvailability(db: AppDb, teamId: number, locale: Locale): Promise<AvailabilityData> {
  const fromDate = todayInTz(TZ);
  const all = unscopedDatabase(db); // plans and members follow from the team, whatever campus their rows name
  const { results: plans } = await all
    .prepare(
      `SELECT DISTINCT plans.id, plans.plan_date
       FROM plans
       JOIN plan_positions ON plan_positions.plan_id = plans.id
       JOIN positions ON positions.id = plan_positions.position_id
         AND positions.team_id = ?1 AND positions.deleted_at IS NULL
       JOIN service_types fit ON fit.id = plans.service_type_id
       JOIN teams ON teams.id = positions.team_id AND teams.campus_id = fit.campus_id${inCampus(db, 'teams.campus_id')}
       WHERE plans.plan_date >= ?2 AND plans.deleted_at IS NULL${inCampus(db, 'plans.campus_id')}
       ORDER BY plans.plan_date LIMIT 4`,
    )
    .bind(teamId, fromDate)
    .all<AvailPlan>();

  const { results: members } = await all
    .prepare(
      `SELECT people.id AS person_id, people.display_name AS name, ${leftCampus('own.person_id', 'tm.campus_id')} AS left_campus
       FROM team_members own
       JOIN teams tm ON tm.id = own.team_id${inCampus(db, 'tm.campus_id')}
       JOIN people ON people.id = own.person_id AND people.deleted_at IS NULL
       WHERE own.team_id = ?
       ORDER BY people.display_name, people.id`,
    )
    .bind(teamId)
    .all<{ person_id: number; name: string; left_campus: number }>();

  if (plans.length === 0 || members.length === 0) return { plans, rows: [] };

  const planIds = plans.map((p) => p.id);
  const memberIds = members.map((m) => m.person_id);
  const hereIds = members.filter((m) => !Number(m.left_campus)).map((m) => m.person_id);
  const planPh = planIds.map(() => '?').join(',');
  const posJ = i18nJoin('position_i18n', 'pos', 'position_id', ['name'], locale);

  const [assignments, blockouts] = await Promise.all([
    queryInChunks(memberIds, (marks, chunk) =>
      all
        .prepare(
          `SELECT ra.plan_id, ra.person_id, COALESCE(pos_l.name, pos_d.name) AS position_name
           FROM roster_assignments ra
           JOIN positions pos ON pos.id = ra.position_id
           ${posJ.joins}
           WHERE ra.plan_id IN (${planPh}) AND ra.person_id IN (${marks})
             AND ra.status != 'D' AND ra.deleted_at IS NULL`,
        )
        .bind(...planIds, ...chunk)
        .all<{ plan_id: number; person_id: number; position_name: string }>(),
    ),
    queryInChunks(hereIds, (marks, chunk) =>
      db
        .prepare(
          `SELECT person_id, start_date, end_date, start_time, end_time, reason
           FROM blockout_dates WHERE person_id IN (${marks})`,
        )
        .bind(...chunk)
        .all<{ person_id: number; start_date: string; end_date: string; start_time: string | null; end_time: string | null; reason: string | null }>(),
    ),
  ]);

  const rows = members.map((m) => ({
    person_id: m.person_id,
    name: m.name,
    left_campus: Number(m.left_campus),
    cells: plans.map((p): AvailCell => {
      const sched = assignments.find((a) => a.plan_id === p.id && a.person_id === m.person_id);
      if (sched) return { state: 'scheduled', label: sched.position_name };
      if (Number(m.left_campus)) return { state: 'none', label: '' };
      const blocked = blockouts.find(
        (b) => b.person_id === m.person_id && b.start_date <= p.plan_date && b.end_date >= p.plan_date,
      );
      if (blocked) {
        const time = blocked.start_time && blocked.end_time ? `${blocked.start_time}–${blocked.end_time}` : '';
        return { state: 'blocked', label: [time, blocked.reason ?? ''].filter(Boolean).join(' · ') };
      }
      return { state: 'available', label: '' };
    }),
  }));

  return { plans, rows };
}

// ── Plan detail & listing reads ──

export interface PlanAssignee {
  assignment_id: number;
  person_id: number;
  person_name: string;
  status: 'U' | 'C' | 'D';
  decline_reason: string | null;
  is_signup: number;
  /** 1 when the person does not belong to the campus of the plan now. Only for those who manage the team. */
  left_campus: number;
}

export interface PlanDetailPosition {
  position_id: number;
  team_id: number;
  team_name: string;
  position_name: string;
  needed: number;
  open_signup: number;
  assignees: PlanAssignee[];
}

interface PlanEditorialDisplay {
  /** Optional subtitles safe for this locale; raw title/series remain available for editing. */
  display_title: string | null;
  display_series: string | null;
}

function planEditorialDisplay(plan: { title: string | null; series: string | null }, locale: Locale): PlanEditorialDisplay {
  return {
    display_title: editorialEligible(locale, plan.title) ? plan.title : null,
    display_series: editorialEligible(locale, plan.series) ? plan.series : null,
  };
}

export interface PlanDetail extends PlanEditorialDisplay {
  id: number;
  service_type_id: number;
  service_type_name: string;
  plan_date: string;
  title: string | null;
  series: string | null;
  positions: PlanDetailPosition[];
}

/** Full plan detail: metadata + positions (needed/open) each with their assignees. */
export async function getPlan(db: AppDb, id: number, locale: Locale): Promise<PlanDetail | null> {
  const stJ = i18nJoin('service_type_i18n', 'st', 'service_type_id', ['name'], locale);
  const meta = await db
    .prepare(
      `SELECT plans.id, plans.service_type_id,
              COALESCE(st_l.name, st_d.name) AS service_type_name,
              plans.plan_date, plans.title, plans.series
       FROM plans
       JOIN service_types st ON st.id = plans.service_type_id
       ${stJ.joins}
       WHERE plans.id = ? AND plans.deleted_at IS NULL`,
    )
    .bind(id)
    .first<{ id: number; service_type_id: number; service_type_name: string; plan_date: string; title: string | null; series: string | null }>();
  if (!meta) return null;

  const posJ = i18nJoin('position_i18n', 'pos', 'position_id', ['name'], locale);
  const tmJ = i18nJoin('team_i18n', 'tm', 'team_id', ['name'], locale);
  const all = unscopedDatabase(db); // the plan was found above; the rest follows from its id
  const { results: positions } = await all
    .prepare(
      `SELECT pp.position_id AS position_id, pos.team_id AS team_id,
              COALESCE(tm_l.name, tm_d.name) AS team_name,
              COALESCE(pos_l.name, pos_d.name) AS position_name,
              pp.needed AS needed, pp.open_signup AS open_signup
       FROM plan_positions pp
       JOIN positions pos ON pos.id = pp.position_id AND pos.deleted_at IS NULL
       ${posJ.joins}
       JOIN teams tm ON tm.id = pos.team_id AND tm.deleted_at IS NULL${inCampus(db, 'tm.campus_id')}
       ${tmJ.joins}
       WHERE pp.plan_id = ?
       ORDER BY tm.sort, tm.id, pos.sort, pos.id`,
    )
    .bind(id)
    .all<{ position_id: number; team_id: number; team_name: string; position_name: string; needed: number; open_signup: number }>();

  const { results: assignees } = await all
    .prepare(
      `SELECT ra.id AS assignment_id, ra.position_id, ra.person_id,
              people.display_name AS person_name, ra.status, ra.decline_reason, ra.is_signup,
              ${leftCampus('ra.person_id', 'fit.campus_id')} AS left_campus
       FROM roster_assignments ra
       JOIN plans ON plans.id = ra.plan_id
       JOIN service_types fit ON fit.id = plans.service_type_id
       JOIN people ON people.id = ra.person_id
       WHERE ra.plan_id = ? AND ra.deleted_at IS NULL
       ORDER BY ra.id`,
    )
    .bind(id)
    .all<PlanAssignee & { position_id: number }>();

  return {
    ...meta,
    ...planEditorialDisplay(meta, locale),
    positions: positions.map((p) => ({
      ...p,
      assignees: assignees
        .filter((a) => a.position_id === p.position_id)
        .map(({ position_id: _pid, ...rest }) => rest),
    })),
  };
}

export interface PlanListRow extends PlanEditorialDisplay {
  id: number;
  service_type_id: number;
  service_type_name: string;
  plan_date: string;
  title: string | null;
  series: string | null;
}

/** Plans on/after `from` (default today), soonest first. Optionally scoped to one service type. */
export async function listPlans(
  db: AppDb,
  serviceTypeId: number | null,
  locale: Locale,
  opts: { from?: string; limit?: number } = {},
): Promise<PlanListRow[]> {
  const from = opts.from ?? todayInTz(TZ);
  const limit = opts.limit ?? 100;
  const stJ = i18nJoin('service_type_i18n', 'st', 'service_type_id', ['name'], locale);
  const { results } = await db
    .prepare(
      `SELECT plans.id, plans.service_type_id,
              COALESCE(st_l.name, st_d.name) AS service_type_name,
              plans.plan_date, plans.title, plans.series
       FROM plans
       JOIN service_types st ON st.id = plans.service_type_id
       ${stJ.joins}
       WHERE plans.deleted_at IS NULL AND plans.plan_date >= ?1
         -- CAST anchors the optional filter param's type: Postgres cannot infer
         -- the type of a bare NULL bind in ?2 IS NULL; the cast is a no-op on
         -- SQLite/D1 (CAST(NULL AS INTEGER) stays NULL).
         AND (CAST(?2 AS INTEGER) IS NULL OR plans.service_type_id = ?2)
       ORDER BY plans.plan_date LIMIT ?3`,
    )
    .bind(from, serviceTypeId, limit)
    .all<Omit<PlanListRow, keyof PlanEditorialDisplay>>();
  return results.map((plan) => ({ ...plan, ...planEditorialDisplay(plan, locale) }));
}

// ── Response (slice 3 — preserved verbatim) ──

export type RespondAction = 'accept' | 'decline';
export type RespondResult = { ok: true } | { ok: false; reason: 'past' | 'notfound' | 'full' };

/**
 * A volunteer accepts or declines a serving request via their single-use respond
 * link. Scoped to `personId` (the token's owner) so a token can only touch its
 * own assignment. Refuses to rewrite serving history for a service that has
 * already happened — `plan_date` earlier than yesterday returns
 * `{ ok: false, reason: 'past' }` (a 1-day grace absorbs timezone slop). Accept
 * sets status 'C' and clears any prior decline reason; decline sets 'D' and
 * stores the reason. Accepting after a decline needs a free place in the slot;
 * without one it returns `{ ok: false, reason: 'full' }`. Returns
 * `{ ok: false, reason: 'notfound' }` when no such
 * assignment belongs to the person.
 */
export async function respondToAssignment(
  db: AppDb,
  assignmentId: number,
  personId: number,
  action: RespondAction,
  reason: string | null,
): Promise<RespondResult> {
  const status = action === 'accept' ? 'C' : 'D';
  const declineReason = action === 'accept' ? null : reason;

  // The WHERE clause is the guard: right person, live assignment, and a plan
  // whose date is not in the past. changes>0 means all held and we mutated.
  // Whoever declined has given the place back.
  const owned = await db
    .prepare(
      `SELECT plan_id, position_id FROM roster_assignments WHERE id = ? AND person_id = ? AND deleted_at IS NULL`,
    )
    .bind(assignmentId, personId)
    .first<{ plan_id: number; position_id: number }>();
  if (!owned) return { ok: false, reason: 'notfound' };
  const all = unscopedDatabase(db); // `owned` has found the row in the campus
  const written = await inSlot(all, owned.plan_id, owned.position_id, all
    .prepare(
      `UPDATE roster_assignments
       SET status = ?3, decline_reason = ?4, responded_at = datetime('now')
       WHERE id = ?5 AND person_id = ?6 AND deleted_at IS NULL
         AND (CAST(?3 AS TEXT) = 'D' OR status != 'D'
           OR ${TAKEN} < (SELECT needed FROM plan_positions WHERE plan_id = ?1 AND position_id = ?2))
         AND EXISTS (SELECT 1 FROM plans
                       WHERE plans.id = roster_assignments.plan_id
                         AND plans.deleted_at IS NULL
                         AND plans.plan_date >= date('now', '-1 day'))`,
    )
    .bind(owned.plan_id, owned.position_id, status, declineReason, assignmentId, personId));
  if (written) return { ok: true };

  // Nothing changed: say whether the assignment is gone, the service is past or the slot is full.
  const now = await db
    .prepare(
      `SELECT CASE WHEN plans.deleted_at IS NULL AND plans.plan_date >= date('now', '-1 day') THEN 1 ELSE 0 END AS upcoming
       FROM roster_assignments ra JOIN plans ON plans.id = ra.plan_id
       WHERE ra.id = ? AND ra.person_id = ? AND ra.deleted_at IS NULL`,
    )
    .bind(assignmentId, personId)
    .first<{ upcoming: number }>();
  if (!now) return { ok: false, reason: 'notfound' };
  return { ok: false, reason: now.upcoming ? 'full' : 'past' };
}
