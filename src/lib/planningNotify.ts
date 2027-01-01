// Service Planning email: publish, change (reschedule), cancel, and the daily
// reminder pass. Every send is gated by planning_notification_rules and is
// best-effort per recipient. notified_at / reminded_at on planning_session_people
// make each notice idempotent: a person is told once per state, never twice.
import type { AppDb } from './appDb';
import { errorText } from './errorText';
import { getBackend, type DbEnv } from './dbProvider';
import { sendEmail, type EmailEnv } from './email';
import { getEffectiveCampusModules } from './campusDb';
import { linkCampus, withCampus } from './linkCampus';
import { todayInTz, addDays, CHURCH_TZ } from './dates';
import { getEnabledModules } from './modules';
import { bilingualEmail } from './notify';
import { pickPair } from './locales';
import { emailLanguagesFor } from './emailLocales';
import { t } from './i18n';
import { getSiteIdentity } from './settings';
import { sendSms, smsPhoneFor, smsSecretsFrom, type SmsEnv } from './sms';
import { getSmsSettings, smsReady, type SmsNotice, type SmsSettings } from './smsSettings';
import { getMessageBrand, smsLabel, type MessageBrand } from './messageBrand';
import { getEvent, getRule, getSession, listSessionPeople, type PlanningEvent, type PlanningSession, type RuleKey } from './planningDb';
import { parseHM } from './planningModel';
import type { Locale } from './locales';

const TZ = CHURCH_TZ;

export type PlanningNoticeKind = RuleKey;

/** Reminders are the most frequent planning texts, so they are a kind of notice of their own. */
const KIND_NOTICE: Record<PlanningNoticeKind, SmsNotice> = {
  publish: 'planning',
  change: 'planning',
  cancel: 'planning',
  remind: 'planning_remind',
};

interface PlanningSms {
  settings: SmsSettings;
  brand: MessageBrand;
}

const KIND_LOG: Record<PlanningNoticeKind, string> = {
  publish: 'planningPublish',
  change: 'planningChange',
  cancel: 'planningCancel',
  remind: 'planningRemind',
};


function both(en: string, zh: string, only: Locale | null): string {
  if (only) return pickPair(only, en, zh);
  return en && zh && en !== zh ? `${en} / ${zh}` : en || zh;
}

function stamp(): string {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Send one kind of notice for a session to the people who should get it:
 * publish -> not yet notified; change/cancel -> already notified;
 * remind -> not yet reminded. Returns how many mails were accepted.
 */
export async function notifySession(
  env: EmailEnv,
  db: AppDb,
  sessionId: number,
  kind: PlanningNoticeKind,
): Promise<number> {
  try {
    const session = await getSession(db, sessionId);
    if (!session) return 0;
    const event = await getEvent(db, session.event_id);
    if (!event) return 0;
    const rule = await getRule(db, kind, session.campus_id);
    if (!rule.enabled) return 0;
    const sms = await planningSmsSettings(env, db, KIND_NOTICE[kind]);
    const people = (await listSessionPeople(db, sessionId)).filter((p) => {
      if (!p.email && !(sms && smsPhoneFor(p, sms.settings, KIND_NOTICE[kind]))) return false;
      if (kind === 'publish') return p.notified_at === null;
      if (kind === 'remind') return p.reminded_at === null;
      return p.notified_at !== null;
    });
    const campus = people.length > 0 ? await linkCampus(db, event.campus_id) : null;
    let sent = 0;
    for (const person of people) {
      try {
        if (await sendOne(env, db, session, event, person, kind, sms, campus)) sent++;
      } catch (e) {
        console.error(`planning ${kind} notice failed for person ${person.person_id}`, errorText(e));
      }
    }
    return sent;
  } catch (e) {
    console.error(`planning ${kind} notice failed for session ${sessionId}`, errorText(e));
    return 0;
  }
}

async function sendOne(
  env: EmailEnv,
  db: AppDb,
  session: PlanningSession,
  event: PlanningEvent,
  person: {
    person_id: number;
    display_name: string;
    email: string | null;
    lang: string | null;
    phone: string | null;
    sms_opt_in: number;
    sms_topics: string | null;
    call_time: string | null;
  },
  kind: PlanningNoticeKind,
  sms: PlanningSms | null,
  campus: string | null,
): Promise<boolean> {
  const langs = await emailLanguagesFor(db, person.lang);
  const only: Locale | null = langs.length === 1 ? langs[0] : null;
  const call = person.call_time && parseHM(person.call_time) !== null ? person.call_time : session.start_time;
  const built = bilingualEmail({
    subjectKey: `planning.email.${kind}Subject`,
    bodyKey: `planning.email.${kind}Body`,
    vars: {
      name: person.display_name,
      title: both(session.title_en, session.title_zh, only),
      event: both(event.title_en, event.title_zh, only),
      date: session.session_date,
      time: `${session.start_time}-${session.end_time}`,
      call,
      location: both(session.location_en, session.location_zh, only) || '-',
    },
    link: withCampus(`${env.APP_ORIGIN ?? ''}/${only ?? 'en'}/planning/${event.id}`, campus),
    only,
    langs,
  });
  const detail = `${session.session_date} ${session.start_time} #${session.id}`;
  const emailOk = person.email
    ? await sendEmail(env, db, {
        to: person.email,
        toName: person.display_name,
        kind: KIND_LOG[kind],
        detail,
        ...built,
      })
    : false;
  // A text goes out too when an admin allows this kind of notice by text and the
  // person chose it on their profile with a usable number. Either channel getting through counts
  // as notified, so a person whose email failed but whose text went out is not
  // texted again on the next pass.
  const phone = sms ? smsPhoneFor(person, sms.settings, KIND_NOTICE[kind]) : null;
  let smsOk = false;
  if (sms && phone) {
    const lang: Locale = langs[0];
    const site = smsLabel(sms.brand, (await getSiteIdentity(db, lang)).name || t(lang, 'site.name'));
    const signature = sms.brand.smsSignature ? ` ${sms.brand.smsSignature}` : '';
    const result = await sendSms(
      env as unknown as SmsEnv,
      db,
      {
        to: phone,
        personId: person.person_id,
        kind: KIND_LOG[kind],
        detail,
        body: t(lang, `planning.sms.${kind}`, {
          site,
          title: pickPair(lang, session.title_en, session.title_zh),
          event: pickPair(lang, event.title_en, event.title_zh),
          date: session.session_date,
          call,
          link: withCampus(`${env.APP_ORIGIN ?? ''}/${lang}/planning/${event.id}`, campus),
        }) + signature,
      },
      { settings: sms.settings },
    );
    smsOk = result.ok;
  }
  if (!emailOk && !smsOk) return false;
  if (kind === 'remind') {
    await db
      .prepare(`UPDATE planning_session_people SET reminded_at = ? WHERE session_id = ? AND person_id = ?`)
      .bind(stamp(), session.id, person.person_id)
      .run();
  } else if (kind === 'publish' || kind === 'change') {
    // A change makes any earlier reminder stale, so the person is reminded again.
    await db
      .prepare(
        `UPDATE planning_session_people SET notified_at = ?, reminded_at = NULL
         WHERE session_id = ? AND person_id = ?`,
      )
      .bind(stamp(), session.id, person.person_id)
      .run();
  }
  return true;
}

/** Text settings when this kind of planning notice may also go by text, else null (texts off, not ready, or unreadable). */
async function planningSmsSettings(env: EmailEnv, db: AppDb, notice: SmsNotice): Promise<PlanningSms | null> {
  try {
    const settings = await getSmsSettings(db);
    if (!settings.notices[notice] || !smsReady(settings, smsSecretsFrom(env))) return null;
    return { settings, brand: await getMessageBrand(db) };
  } catch (e) {
    console.error('planning sms settings unreadable', errorText(e));
    return null;
  }
}

/** Hours from `now` until the session starts, both read as church-local wall clock. */
export function hoursUntilSession(session: Pick<PlanningSession, 'session_date' | 'start_time'>, now: Date): number | null {
  const start = parseHM(session.start_time);
  if (start === null) return null;
  const [y, m, d] = session.session_date.split('-').map(Number);
  const sessionMs = Date.UTC(y, m - 1, d, Math.floor(start / 60), start % 60);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const nowMs = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  return (sessionMs - nowMs) / 3_600_000;
}

/**
 * Daily reminder pass (called from the existing reminder cron): remind called
 * people of scheduled sessions that start within the rule's lead time. Skipped
 * entirely when the planning module is off.
 */
export async function sendPlanningReminders(env: EmailEnv, db: AppDb, now: Date = new Date()): Promise<number> {
  const globalModules = await getEnabledModules(db, getBackend(env as unknown as DbEnv));
  if (!globalModules.has('planning')) return 0;
  const today = todayInTz(TZ, now);
  const { results } = await db
    .prepare(
      `SELECT s.id AS id, s.session_date AS session_date, s.start_time AS start_time, s.campus_id AS campus_id
       FROM planning_sessions s
       JOIN planning_events e ON e.id = s.event_id AND e.status <> 'cancelled'
       WHERE s.status = 'scheduled' AND s.session_date >= ? AND s.session_date <= ?
       ORDER BY s.session_date, s.start_time, s.id`,
    )
    .bind(today, addDays(today, 15))
    .all<{ id: number; session_date: string; start_time: string; campus_id: number }>();
  const campusModules = new Map<number, Set<string>>();
  let sent = 0;
  for (const row of results) {
    let modules = campusModules.get(row.campus_id);
    if (!modules) {
      modules = await getEffectiveCampusModules(db, row.campus_id, globalModules);
      campusModules.set(row.campus_id, modules);
    }
    if (!modules.has('planning')) continue;
    const rule = await getRule(db, 'remind', row.campus_id);
    if (!rule.enabled) continue;
    const hours = hoursUntilSession(row, now);
    if (hours === null || hours < 0 || hours > rule.lead_hours) continue;
    sent += await notifySession(env, db, row.id, 'remind');
  }
  return sent;
}
