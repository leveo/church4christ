// Group attendance: expiring tracker links (SHA-256-at-rest, the auth.tokens
// precedent — but a dedicated table since tokens.purpose's CHECK can't be altered
// in SQLite), the hourly cron that mails group admins a link once a tracked
// occurrence ends, the attendance upsert, and the session-auth check. Emails are
// best-effort (email_log records the attempt) and module-gated on 'groups'.
import { emailLanguagesFor } from './emailLocales';
import type { AppDb } from './appDb';
import { errorText } from './errorText';
import { hasAreaAccess } from './adminAreas';
import { sha256Hex } from './auth';
import { addDays, todayInTz, CHURCH_TZ } from './dates';
import { getBackend, type DbEnv } from './dbProvider';
import { escapeHtml, sendEmail, type EmailEnv } from './email';
import { listOccurrencesNeedingAttendance, topUpOccurrences } from './groupEventDb';
import { t } from './i18n';
import { type Locale } from './locales';
import { getEffectiveCampusModules } from './campusDb';
import { getEnabledModules } from './modules';
import type { SessionUser } from './types';

const TZ = CHURCH_TZ;
const TOKEN_TTL = '+72 hours';
const TOPUP_DAYS = 35;

/** Campus of the group that occurrence ?1 belongs to. The hourly job, All campuses and the
 *  emailed link work on an unscoped database, whose column default is the main campus. */
const OCCURRENCE_CAMPUS = `(SELECT g.campus_id FROM group_event_occurrences geo
  JOIN group_events ge ON ge.id = geo.event_id JOIN groups g ON g.id = ge.group_id WHERE geo.id = ?1)`;

/** A raw 32-byte base64url token (auth.ts shape; only its SHA-256 hex is stored). */
function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

// ── Tokens ─────────────────────────────────────────────────────────────────

/** Mint a 72h attendance-tracker token bound to (occurrence, person). Returns the
 *  raw token (embed in the emailed link); only its SHA-256 hex hash is persisted. */
export async function createAttendanceToken(db: AppDb, occurrenceId: number, personId: number): Promise<string> {
  const raw = randomToken();
  await db
    .prepare(
      `INSERT INTO group_attendance_tokens (occurrence_id, campus_id, person_id, token_hash, expires_at)
       VALUES (?1, ${OCCURRENCE_CAMPUS}, ?2, ?3, datetime('now', ?4))`,
    )
    .bind(occurrenceId, personId, await sha256Hex(raw), TOKEN_TTL)
    .run();
  return raw;
}

/** Drop a token whose link never reached anyone. */
async function deleteAttendanceToken(db: AppDb, rawToken: string): Promise<void> {
  await db.prepare('DELETE FROM group_attendance_tokens WHERE token_hash = ?1').bind(await sha256Hex(rawToken)).run();
}

/** Whether the campus of the occurrence's group is open and uses Groups. */
export async function attendanceCampusOpen(db: AppDb, occurrenceId: number, installed: ReadonlySet<string>): Promise<boolean> {
  const campus = await db
    .prepare(`SELECT id FROM campuses WHERE active = 1 AND id = ${OCCURRENCE_CAMPUS}`)
    .bind(occurrenceId)
    .first<number>('id');
  return campus !== null && (await getEffectiveCampusModules(db, campus, installed)).has('groups');
}

export interface AttendanceTokenRow {
  occurrence_id: number;
  person_id: number;
}

/**
 * Verify an attendance token WITHOUT consuming it: valid (unexpired) tokens are
 * multi-use until expiry so an admin can correct a mistake. `used_at` is stamped
 * on first use for audit only (never a gate). Returns the bound occurrence +
 * person, or null when the token is unknown or expired, the person no longer leads
 * the occurrence's group, the group is deleted, or the person's account is off.
 * `people` stands behind a comma on purpose: campusScope.ts narrows FROM and JOIN people to
 * members of one campus, and a leader need not be a member of the campus of the group.
 */
export async function verifyAttendanceToken(db: AppDb, rawToken: string): Promise<AttendanceTokenRow | null> {
  const hash = await sha256Hex(rawToken);
  const row = await db
    .prepare(
      `SELECT gat.id AS id, gat.occurrence_id AS occurrence_id, gat.person_id AS person_id
       FROM group_attendance_tokens gat, people p
       WHERE p.id = gat.person_id AND p.active = 1 AND p.deleted_at IS NULL
         AND gat.token_hash = ?1 AND gat.expires_at > datetime('now')
         AND EXISTS (SELECT 1 FROM group_event_occurrences geo
           JOIN group_events ge ON ge.id = geo.event_id
           JOIN groups g ON g.id = ge.group_id AND g.deleted_at IS NULL
           JOIN group_members gm ON gm.group_id = g.id AND gm.person_id = gat.person_id AND gm.is_admin = 1 AND gm.removed_at IS NULL
           WHERE geo.id = gat.occurrence_id)`,
    )
    .bind(hash)
    .first<{ id: number; occurrence_id: number; person_id: number }>();
  if (!row) return null;
  // Audit-only first-use stamp; non-consuming (does not affect validity).
  await db
    .prepare(`UPDATE group_attendance_tokens SET used_at = datetime('now') WHERE id = ?1 AND used_at IS NULL`)
    .bind(row.id)
    .run();
  return { occurrence_id: row.occurrence_id, person_id: row.person_id };
}

/**
 * Authorize a session (not token) actor to record attendance for an occurrence:
 * a super-admin or Groups-area admin always, otherwise a current group-admin of
 * the occurrence's group. Aggregate Attendance access deliberately grants no
 * access to this per-person checklist.
 */
export async function canRecordAttendance(db: AppDb, occurrenceId: number, user: SessionUser): Promise<boolean> {
  if (user.isSuperAdmin || hasAreaAccess(user, 'groups')) return true;
  const row = await db
    .prepare(
      `SELECT 1 AS x FROM group_event_occurrences geo
       JOIN group_events ge ON ge.id = geo.event_id
       JOIN group_members gm ON gm.group_id = ge.group_id AND gm.person_id = ?2 AND gm.is_admin = 1 AND gm.removed_at IS NULL
       WHERE geo.id = ?1`,
    )
    .bind(occurrenceId, user.id)
    .first<{ x: number }>();
  return row !== null;
}

// ── Attendance upsert ──────────────────────────────────────────────────────

/**
 * Record attendance for an occurrence: for every ACTIVE member of the occurrence's
 * group, upsert a row with present = 1 when its id is in `presentMemberIds`, else
 * 0 (so unchecking someone persists as absent). Idempotent via
 * ON CONFLICT(occurrence_id, member_id). `recordedBy` is the acting person's id
 * (audit; null for none). No-op when the occurrence is missing.
 */
export async function saveAttendance(
  db: AppDb,
  occurrenceId: number,
  presentMemberIds: number[],
  recordedBy: number | null = null,
): Promise<void> {
  const occ = await db
    .prepare(
      `SELECT ge.group_id AS group_id FROM group_event_occurrences geo
       JOIN group_events ge ON ge.id = geo.event_id WHERE geo.id = ?1`,
    )
    .bind(occurrenceId)
    .first<{ group_id: number }>();
  if (!occ) return;
  const { results: members } = await db
    .prepare(`SELECT id FROM group_members WHERE group_id = ?1 AND removed_at IS NULL`)
    .bind(occ.group_id)
    .all<{ id: number }>();
  if (members.length === 0) return;
  const present = new Set(presentMemberIds);
  await db.batch(
    members.map((m) =>
      db
        .prepare(
          `INSERT INTO group_attendance (occurrence_id, campus_id, member_id, present, recorded_by, recorded_at)
           VALUES (?1, ${OCCURRENCE_CAMPUS}, ?2, ?3, ?4, datetime('now'))
           ON CONFLICT(occurrence_id, member_id)
           DO UPDATE SET campus_id = excluded.campus_id, present = excluded.present, recorded_by = excluded.recorded_by, recorded_at = datetime('now')`,
        )
        .bind(occurrenceId, m.id, present.has(m.id) ? 1 : 0, recordedBy),
    ),
  );
}

/**
 * The existing attendance for an occurrence as a `member_id → present (0|1)` map
 * — what the attendance sheet pre-checks its boxes from. A member absent from the
 * map has no recorded row yet (rendered unchecked); present = 1 is checked, a
 * recorded present = 0 stays unchecked.
 */
export async function getAttendanceMap(db: AppDb, occurrenceId: number): Promise<Record<number, number>> {
  const { results } = await db
    .prepare(`SELECT member_id, present FROM group_attendance WHERE occurrence_id = ?1`)
    .bind(occurrenceId)
    .all<{ member_id: number; present: number }>();
  return Object.fromEntries(results.map((r) => [r.member_id, r.present]));
}

// ── Cron: attendance emails ─────────────────────────────────────────────────

/** Atomically claim an occurrence for the attendance email so two concurrent cron
 *  passes can never both send. Returns true when THIS call won the claim. */
export async function claimOccurrenceForEmail(db: AppDb, occurrenceId: number): Promise<boolean> {
  const row = await db
    .prepare(
      `UPDATE group_event_occurrences SET attendance_email_sent_at = datetime('now')
       WHERE id = ?1 AND attendance_email_sent_at IS NULL RETURNING id`,
    )
    .bind(occurrenceId)
    .first<{ id: number }>();
  return row !== null;
}

/** Give the claim back after a pass that could not reach everyone, so the next hourly pass
 *  retries. Only the pass that won the claim may call this, once it has stopped sending. */
async function releaseOccurrenceClaim(db: AppDb, occurrenceId: number): Promise<void> {
  await db
    .prepare('UPDATE group_event_occurrences SET attendance_email_sent_at = NULL WHERE id = ?1')
    .bind(occurrenceId)
    .run();
}

interface AdminRecipient {
  person_id: number;
  name: string;
  email: string;
  lang: string | null;
}

/** Build the { subject, html, text } attendance email (bilingual, or the admin's
 *  saved lang). Interpolated values are HTML-escaped by t(); the link is escaped
 *  separately in the HTML anchor. */
function buildAttendanceEmail(args: {
  name: string;
  group: string;
  title: string;
  date: string;
  link: string;
  /** Languages from emailLanguagesFor; `only` stays for direct (test) callers. */
  langs?: Locale[];
  only?: Locale | null;
}): { subject: string; html: string; text: string } {
  const langs: Locale[] = args.langs ?? (args.only ? [args.only] : ['zh', 'en']);
  const vars = { name: args.name, group: args.group, title: args.title, date: args.date };
  const subject = langs.map((l) => t(l, 'attendance.email.subject', vars)).join(' · ');
  const intro = langs.map((l) => t(l, 'attendance.email.intro', vars));
  const cta = langs.map((l) => t(l, 'attendance.email.cta')).join(' · ');
  const expiry = langs.map((l) => t(l, 'attendance.email.expiry')).join(' ');
  const text = `${intro.join('\n\n')}\n\n${cta}: ${args.link}\n\n${expiry}\n`;
  const html =
    `${intro.map((p) => `<p>${p}</p>`).join('')}` +
    `<p><a href="${escapeHtml(args.link)}">${cta}</a></p>` +
    `<p>${expiry}</p>`;
  return { subject, html, text };
}

/**
 * Hourly cron pass. Gated on the 'groups' module (skips entirely when off). Tops
 * up occurrences for every active event from yesterday through +35 days first (so a just-ended
 * meeting always has its row), then finds tracked occurrences that ended in the
 * last 24h, atomically claims each, and emails a fresh 72h tracker link to every
 * group admin who has a linked person with an email. Best-effort — one bad
 * recipient never stops the rest.
 *
 * Retry: an admin's token row for the occurrence is the record that they were
 * mailed. When the provider refuses a message its token is deleted and, after the
 * loop, the claim is released; the next pass then mails only admins without a
 * token. The 24h window of listOccurrencesNeedingAttendance bounds the retries. A
 * pass that dies midway keeps its claim and is not retried: a missed email is
 * better than a duplicate. Returns the number of emails sent (or dev-logged).
 */
export async function sendAttendanceEmails(env: EmailEnv, db: AppDb, now: Date = new Date()): Promise<number> {
  if (!(await getEnabledModules(db, getBackend(env as unknown as DbEnv))).has('groups')) {
    console.log('attendance: groups module disabled — skipping');
    return 0;
  }

  // Top-up: keep every active event's occurrences generated through +35 days.
  const through = addDays(todayInTz(TZ, now), TOPUP_DAYS);
  const { results: events } = await db
    .prepare(
      `SELECT id, recurrence, starts_on, start_time, duration_min, ends_on
       FROM group_events WHERE deleted_at IS NULL AND active = 1`,
    )
    .all<{ id: number; recurrence: 'none' | 'weekly' | 'biweekly' | 'monthly'; starts_on: string; start_time: string; duration_min: number; ends_on: string | null }>();
  await topUpOccurrences(db, events, through, now);

  const occurrences = await listOccurrencesNeedingAttendance(db, now);
  const origin = env.APP_ORIGIN ?? '';
  let sent = 0;
  for (const occ of occurrences) {
    if (!(await claimOccurrenceForEmail(db, occ.id))) continue; // lost the race / already sent
    const { results: admins } = await db
      .prepare(
        `SELECT gm.person_id AS person_id, p.display_name AS name, p.email AS email, p.lang AS lang
         FROM group_members gm
         JOIN people p ON p.id = gm.person_id AND p.deleted_at IS NULL AND p.active = 1 AND p.email IS NOT NULL
         WHERE gm.group_id = ?1 AND gm.is_admin = 1 AND gm.removed_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM group_attendance_tokens gat WHERE gat.occurrence_id = ?2 AND gat.person_id = gm.person_id)`,
      )
      .bind(occ.group_id, occ.id)
      .all<AdminRecipient>();
    let retry = false;
    for (const admin of admins) {
      let raw: string | null = null;
      let delivered = false;
      try {
        raw = await createAttendanceToken(db, occ.id, admin.person_id);
        const link = `${origin}/attendance/${raw}`;
        const built = buildAttendanceEmail({
          name: admin.name,
          group: occ.group_name,
          title: occ.title,
          date: occ.occurs_on,
          link,
          langs: await emailLanguagesFor(db, admin.lang),
        });
        delivered = await sendEmail(env, db, {
          to: admin.email,
          toName: admin.name,
          kind: 'attendance',
          detail: `${occ.group_name} · ${occ.occurs_on}`,
          ...built,
        });
        if (delivered) sent++;
      } catch (e) {
        console.error(`attendance email failed for occurrence ${occ.id} admin ${admin.person_id}`, errorText(e));
      }
      if (delivered) continue;
      try {
        if (raw) await deleteAttendanceToken(db, raw);
        retry = true;
      } catch (e) {
        console.error(`attendance email for occurrence ${occ.id} admin ${admin.person_id} will not be retried`, errorText(e));
      }
    }
    if (retry) await releaseOccurrenceClaim(db, occ.id);
  }
  return sent;
}
