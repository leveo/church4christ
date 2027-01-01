// Notification mail. Beyond the magic sign-in link this now carries the slice-6
// scheduling touchpoints: request emails (with a single-use respond link),
// decline notices to team leaders, and application received / result emails.
// Every touchpoint is best-effort — each function catches its own errors so a
// mail failure can never fail the request that triggered it. Bodies are written
// in the recipient's saved language (`lang`) when they have one, otherwise
// bilingually (zh then en stacked); every interpolated variable is HTML-escaped
// by `t()` before it reaches the message.
import type { AppDb } from './appDb';
import { errorText } from './errorText';
import { createLoginToken, createRespondToken, LOGIN_TTL_MIN } from './auth';
import { scopeDatabase, unscopedDatabase } from './campusScope';
import { i18nJoin } from './db';
import { escapeHtml, sendEmail, type EmailEnv } from './email';
import { t } from './i18n';
import { type Locale } from './locales';
import { emailLanguagesFor } from './emailLocales';
import { linkCampus, withCampus } from './linkCampus';

/** The person fields sendMagicLink needs (subset of the people row). */
interface MagicLinkPerson {
  id: number;
  email: string;
  display_name: string;
  lang: string | null;
}

/**
 * Issue a one-time login token and email its magic link. The email is written in
 * the person's saved language when they have one, otherwise bilingually (leading
 * with the locale they were viewing sign-in in). Returns false without sending
 * when the person has hit the login rate limit — the sign-in page shows the same
 * "check your email" state either way (anti-enumeration).
 */
export async function sendMagicLink(
  env: EmailEnv,
  db: AppDb,
  person: MagicLinkPerson,
  locale: Locale,
): Promise<boolean> {
  const token = await createLoginToken(db, person.id);
  if ('rateLimited' in token || 'notEligible' in token) return false;

  const link = `${env.APP_ORIGIN ?? ''}/auth/${token.raw}`;
  const langs: Locale[] = await emailLanguagesFor(db, person.lang, locale);

  const subject = langs.map((l) => t(l, 'auth.email.subject', { site: t(l, 'site.name') })).join(' · ');
  const text = `${langs.map((l) => t(l, 'auth.email.body', { minutes: LOGIN_TTL_MIN })).join('\n\n')}\n\n${link}\n`;
  const html = `${langs.map((l) => `<p>${t(l, 'auth.email.body', { minutes: LOGIN_TTL_MIN })}</p>`).join('')}<p><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p>`;

  return sendEmail(env, db, {
    to: person.email,
    toName: person.display_name,
    kind: 'signin',
    subject,
    html,
    text,
  });
}

/**
 * Email the confirmation link for a pending email change to the NEW address (the
 * caller has already minted `raw` via requestEmailChange). Written in the
 * person's saved language when they have one, otherwise bilingually. Delivery to
 * the new address is itself the proof the member controls it.
 */
export async function sendEmailChangeLink(
  env: EmailEnv,
  db: AppDb,
  person: MagicLinkPerson,
  raw: string,
  newEmail: string,
  locale: Locale,
): Promise<boolean> {
  const link = `${env.APP_ORIGIN ?? ''}/email-change/${raw}`;
  const langs: Locale[] = await emailLanguagesFor(db, person.lang, locale);

  const subject = langs
    .map((l) => t(l, 'portal.emailChange.email.subject', { site: t(l, 'site.name') }))
    .join(' · ');
  const text = `${langs.map((l) => t(l, 'portal.emailChange.email.body')).join('\n\n')}\n\n${link}\n`;
  const html = `${langs.map((l) => `<p>${t(l, 'portal.emailChange.email.body')}</p>`).join('')}<p><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p>`;

  return sendEmail(env, db, {
    to: newEmail,
    toName: person.display_name,
    kind: 'emailchange',
    subject,
    html,
    text,
  });
}

/**
 * After an email change is confirmed, notify the FORMER address so a hijack is
 * visible to the original owner. Best-effort (swallows its own errors). Written
 * in the member's saved language, otherwise both stacked.
 */
export async function sendEmailChangedNotice(
  env: EmailEnv,
  db: AppDb,
  args: { oldEmail: string; newEmail: string; name: string; lang: string | null },
): Promise<void> {
  try {
    const built = bilingualEmail({
      subjectKey: 'portal.emailChange.notice.subject',
      bodyKey: 'portal.emailChange.notice.body',
      vars: { name: args.name, email: args.newEmail },
      langs: await emailLanguagesFor(db, args.lang),
    });
    await sendEmail(env, db, {
      to: args.oldEmail,
      toName: args.name,
      kind: 'emailchangeNotice',
      detail: args.newEmail,
      ...built,
    });
  } catch (e) {
    console.error('email-changed notice failed', errorText(e));
  }
}

/** Languages for one recipient plus the single language when exactly one applies
 *  (used for links and name lookups; null when two are stacked). */
async function resolveLang(db: AppDb, lang: string | null): Promise<{ langs: Locale[]; only: Locale | null }> {
  const langs = await emailLanguagesFor(db, lang);
  return { langs, only: langs.length === 1 ? langs[0] : null };
}

// ── Bilingual message builder (shared by every scheduling touchpoint) ──

interface BilingualArgs {
  subjectKey: string;
  bodyKey: string;
  vars?: Record<string, string | number>;
  link?: string;
  /** Dictionary key for a short button label; when set the HTML shows a styled button instead of the raw URL. */
  linkLabelKey?: string;
  /** Explicit languages (from emailLanguagesFor); wins over `only`. */
  langs?: Locale[];
  /** When set, emit only that locale; otherwise stack zh then en. */
  only?: Locale | null;
}

// Email clients cannot read CSS variables, so the button carries inline literals.
const EMAIL_BUTTON_STYLE = 'display:inline-block;padding:12px 24px;border-radius:999px;background:#2f4a7d;color:#ffffff;font-weight:600;text-decoration:none'; /* tokens-ok */

/**
 * Build a { subject, html, text } message from dictionary keys. When `only` is a
 * locale the message is single-language; otherwise both locales are stacked
 * (zh then en). Interpolated `vars` are HTML-escaped by `t()`; the trailing link
 * is appended once (escaped in the HTML anchor).
 */
export function bilingualEmail({ subjectKey, bodyKey, vars, link, linkLabelKey, only, langs: explicit }: BilingualArgs): {
  subject: string;
  html: string;
  text: string;
} {
  const langs: Locale[] = explicit ?? (only ? [only] : ['zh', 'en']);
  const subject = langs.map((l) => t(l, subjectKey, vars)).join(' · ');
  const bodyText = langs.map((l) => t(l, bodyKey, vars)).join('\n\n');
  const text = link ? `${bodyText}\n\n${link}\n` : `${bodyText}\n`;
  const html =
    langs.map((l) => `<p>${t(l, bodyKey, vars)}</p>`).join('') +
    (link
      ? linkLabelKey
        ? `<p><a href="${escapeHtml(link)}" style="${EMAIL_BUTTON_STYLE}">${langs.map((l) => t(l, linkLabelKey)).join(' · ')}</a></p>`
        : `<p><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p>`
      : '');
  return { subject, html, text };
}

// ── Detail reads (English/default names for the email variables) ──

interface AssignmentDetail {
  person_id: number;
  person_name: string;
  person_email: string | null;
  person_lang: string | null;
  position_name: string;
  team_id: number;
  team_name: string;
  team_campus_id: number;
  plan_id: number;
  plan_campus_id: number;
  plan_date: string;
  service_type_name: string;
}

async function getAssignmentDetail(db: AppDb, assignmentId: number): Promise<AssignmentDetail | null> {
  const stJ = i18nJoin('service_type_i18n', 'st', 'service_type_id', ['name'], 'en');
  const posJ = i18nJoin('position_i18n', 'pos', 'position_id', ['name'], 'en');
  const tmJ = i18nJoin('team_i18n', 'tm', 'team_id', ['name'], 'en');
  return db
    .prepare(
      `SELECT ra.person_id AS person_id, people.display_name AS person_name,
              people.email AS person_email, people.lang AS person_lang,
              COALESCE(pos_l.name, pos_d.name) AS position_name,
              tm.id AS team_id, COALESCE(tm_l.name, tm_d.name) AS team_name, tm.campus_id AS team_campus_id,
              ra.plan_id AS plan_id, plans.campus_id AS plan_campus_id, plans.plan_date AS plan_date,
              COALESCE(st_l.name, st_d.name) AS service_type_name
       FROM roster_assignments ra
       JOIN people ON people.id = ra.person_id
       JOIN plans ON plans.id = ra.plan_id AND plans.deleted_at IS NULL
       JOIN service_types st ON st.id = plans.service_type_id
       ${stJ.joins}
       JOIN positions pos ON pos.id = ra.position_id
       ${posJ.joins}
       JOIN teams tm ON tm.id = pos.team_id
       ${tmJ.joins}
       WHERE ra.id = ? AND ra.deleted_at IS NULL`,
    )
    .bind(assignmentId)
    .first<AssignmentDetail>();
}

interface ApplicationDetail {
  person_id: number;
  applicant_name: string;
  applicant_email: string | null;
  applicant_lang: string | null;
  team_id: number;
  team_name: string;
  team_campus_id: number;
  team_campus_active: number;
}

async function getApplicationDetail(db: AppDb, applicationId: number): Promise<ApplicationDetail | null> {
  const tmJ = i18nJoin('team_i18n', 'tm', 'team_id', ['name'], 'en');
  return db
    .prepare(
      `SELECT ta.person_id AS person_id, people.display_name AS applicant_name,
              people.email AS applicant_email, people.lang AS applicant_lang,
              tm.id AS team_id, COALESCE(tm_l.name, tm_d.name) AS team_name, tm.campus_id AS team_campus_id,
              (SELECT active FROM campuses WHERE id = tm.campus_id) AS team_campus_active
       FROM team_applications ta
       JOIN people ON people.id = ta.person_id
       JOIN teams tm ON tm.id = ta.team_id
       ${tmJ.joins}
       WHERE ta.id = ?`,
    )
    .bind(applicationId)
    .first<ApplicationDetail>();
}

interface LeaderRecipient {
  email: string;
  name: string;
  lang: string | null;
}

/** Active team leaders with an email (recipients of decline / application mail). */
async function listTeamLeaders(db: AppDb, teamId: number): Promise<LeaderRecipient[]> {
  const { results } = await db
    .prepare(
      `SELECT people.email AS email, people.display_name AS name, people.lang AS lang
       FROM team_members
       JOIN people ON people.id = team_members.person_id
         AND people.deleted_at IS NULL AND people.active = 1 AND people.email IS NOT NULL
       WHERE team_members.team_id = ? AND team_members.is_leader = 1
       ORDER BY people.display_name`,
    )
    .bind(teamId)
    .all<LeaderRecipient>();
  return results;
}

// ── Scheduling touchpoints (all best-effort) ──

/**
 * Email a scheduling request to the assignee with a single-use accept/decline
 * link, and stamp `notified_at`. No-op when the assignment is gone or the person
 * has no email. Also used by the daily reminder cron to re-nudge unconfirmed
 * requests.
 */
export async function sendSchedulingRequest(env: EmailEnv, db: AppDb, assignmentId: number): Promise<void> {
  try {
    const d = await getAssignmentDetail(db, assignmentId);
    if (!d?.person_email) return;
    const { raw } = await createRespondToken(db, d.person_id, assignmentId);
    const link = `${env.APP_ORIGIN ?? ''}/respond/${raw}`;
    const built = bilingualEmail({
      subjectKey: 'email.requestSubject',
      bodyKey: 'email.requestBody',
      vars: { name: d.person_name, position: d.position_name, team: d.team_name, date: d.plan_date, service: d.service_type_name },
      link,
      linkLabelKey: 'email.requestButton',
      langs: await emailLanguagesFor(db, d.person_lang),
    });
    await sendEmail(env, db, { to: d.person_email, toName: d.person_name, kind: 'request', detail: `${d.plan_date} ${d.position_name}`, ...built });
    await db.prepare(`UPDATE roster_assignments SET notified_at = datetime('now') WHERE id = ?`).bind(assignmentId).run();
  } catch (e) {
    console.error(`scheduling request failed for assignment ${assignmentId}`, errorText(e));
  }
}

/**
 * When a volunteer declines, notify the leaders of the position's team so they
 * can find a replacement instead of discovering the hole on Sunday. Each leader
 * gets the mail in their own language with a link to the plan. The caller has found the
 * assignment; the leaders, the sender's name and the mail history are those of the team's campus.
 */
export async function sendDeclineNotice(
  env: EmailEnv,
  requestDb: AppDb,
  assignmentId: number,
  reason: string | null,
): Promise<void> {
  try {
    const all = unscopedDatabase(requestDb);
    const d = await getAssignmentDetail(all, assignmentId);
    if (!d) return;
    const db = scopeDatabase(all, Number(d.team_campus_id));
    const campus = await linkCampus(db, d.plan_campus_id);
    const leaders = await listTeamLeaders(db, d.team_id);
    const origin = env.APP_ORIGIN ?? '';
    for (const ldr of leaders) {
      const { langs, only } = await resolveLang(db, ldr.lang);
      const link = withCampus(`${origin}/${only ?? 'en'}/serve/plans/${d.plan_id}`, campus);
      const built = bilingualEmail({
        subjectKey: 'email.declineSubject',
        bodyKey: 'email.declineBody',
        vars: { name: d.person_name, position: d.position_name, team: d.team_name, date: d.plan_date, service: d.service_type_name, reason: reason ?? '—' },
        link,
        only,
        langs,
      });
      await sendEmail(env, db, { to: ldr.email, toName: ldr.name, kind: 'decline', detail: `${d.plan_date} ${d.position_name}`, ...built });
    }
  } catch (e) {
    console.error(`decline notice failed for assignment ${assignmentId}`, errorText(e));
  }
}

/** Notify a team's leaders that a new serving application is awaiting review. */
export async function sendApplicationReceived(env: EmailEnv, db: AppDb, applicationId: number): Promise<void> {
  try {
    const a = await getApplicationDetail(db, applicationId);
    if (!a) return;
    const campus = await linkCampus(db, a.team_campus_id);
    const leaders = await listTeamLeaders(db, a.team_id);
    const origin = env.APP_ORIGIN ?? '';
    for (const ldr of leaders) {
      const { langs, only } = await resolveLang(db, ldr.lang);
      const link = withCampus(`${origin}/${only ?? 'en'}/serve/teams/${a.team_id}`, campus);
      const built = bilingualEmail({
        subjectKey: 'email.appReceivedSubject',
        bodyKey: 'email.appReceivedBody',
        vars: { name: a.applicant_name, team: a.team_name },
        link,
        only,
        langs,
      });
      await sendEmail(env, db, { to: ldr.email, toName: ldr.name, kind: 'appReceived', detail: a.team_name, ...built });
    }
  } catch (e) {
    console.error(`application-received notice failed for application ${applicationId}`, errorText(e));
  }
}

// ── Outreach (people module: "proactively reach out") ──

interface InviteRecipient {
  name: string;
  email: string | null;
  lang: string | null;
  active: number;
}

/**
 * Invite a person to serve on a team (people-module outreach). Best-effort: reads
 * the recipient from the people row and no-ops (returns false) when the person is
 * inactive, soft-deleted, or has no email, or when the team is gone. The mail is
 * written in the person's saved language (otherwise both stacked) and links the
 * team's apply flow; it is logged in email_log as kind 'outreach' (its detail
 * records the team and the inviting leader/admin for the audit trail). The
 * caller (admin page / leader surface) is responsible for the authorization to
 * invite for THIS team; this function only derives the recipient. Returns whether
 * a mail was sent (or dev-logged).
 */
export async function sendServeInvite(
  env: EmailEnv,
  db: AppDb,
  args: { personId: number; teamId: number; invitedByEmail: string },
): Promise<boolean> {
  try {
    const person = await db
      .prepare(
        `SELECT display_name AS name, email, lang, active FROM people
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .bind(args.personId)
      .first<InviteRecipient>();
    if (!person || person.active !== 1 || !person.email) return false;

    // Resolve the team name in the RECIPIENT's language (i18nJoin COALESCEs to
    // en when no localized row exists); no saved lang → en name inside the
    // bilingual stacked body.
    const { langs, only } = await resolveLang(db, person.lang);
    const tmJ = i18nJoin('team_i18n', 'tm', 'team_id', ['name'], only ?? 'en');
    const team = await db
      .prepare(
        `SELECT tm.id AS id, tm.campus_id AS campus_id, COALESCE(tm_l.name, tm_d.name) AS name
         FROM teams tm ${tmJ.joins}
         WHERE tm.id = ? AND tm.deleted_at IS NULL`,
      )
      .bind(args.teamId)
      .first<{ id: number; campus_id: number; name: string }>();
    if (!team) return false;
    const link = withCampus(`${env.APP_ORIGIN ?? ''}/${only ?? 'en'}/serve/apply?team=${team.id}`, await linkCampus(db, team.campus_id));
    const built = bilingualEmail({
      subjectKey: 'invite.email.subject',
      bodyKey: 'invite.email.body',
      vars: { name: person.name, team: team.name },
      link,
      only,
      langs,
    });
    return await sendEmail(env, db, {
      to: person.email,
      toName: person.name,
      kind: 'outreach',
      detail: `${team.name} · ${args.invitedByEmail}`,
      ...built,
    });
  } catch (e) {
    console.error(`serve invite failed for person ${args.personId} team ${args.teamId}`, errorText(e));
    return false;
  }
}

/** Tell the applicant whether their serving application was approved or rejected. */
export async function sendApplicationResult(
  env: EmailEnv,
  db: AppDb,
  applicationId: number,
  approved: boolean,
): Promise<void> {
  try {
    const a = await getApplicationDetail(db, applicationId);
    if (!a?.applicant_email) return;
    const { langs, only } = await resolveLang(db, a.applicant_lang);
    // A closed campus opens for nobody; without it the page opens in the applicant's own campus.
    const campus = Number(a.team_campus_active) === 1 ? await linkCampus(db, a.team_campus_id) : null;
    const link = withCampus(`${env.APP_ORIGIN ?? ''}/${only ?? 'en'}/my`, campus);
    const built = bilingualEmail({
      subjectKey: approved ? 'email.appApprovedSubject' : 'email.appRejectedSubject',
      bodyKey: approved ? 'email.appApprovedBody' : 'email.appRejectedBody',
      vars: { name: a.applicant_name, team: a.team_name },
      link,
      only,
      langs,
    });
    await sendEmail(env, db, { to: a.applicant_email, toName: a.applicant_name, kind: 'appResult', detail: a.team_name, ...built });
  } catch (e) {
    console.error(`application-result notice failed for application ${applicationId}`, errorText(e));
  }
}
