// Announcements module: staff write one announcement and send it to a part of the
// directory by email, by text, or both. Email goes to everyone in the audience;
// a text goes only to people who chose announcement texts on their profile, and
// only while an admin allows announcements by text. Before anything is queued the
// page shows how many people each channel reaches and what the texts should cost
// (recipients x segments x the price per message from the text settings).
//
// Sending uses an outbox like registration bulk email (lib/regOutbox.ts): one row
// per recipient and channel, claimed with a lease, retried up to three times. The
// request that queues an announcement sends the first rows, the page's "Continue
// sending" button sends more, and the hourly cron drains the rest. Never throws
// out of the drain.
import type { AppDb } from './appDb';
import { errorText } from './errorText';
import { campusIdForDatabase, scopeDatabase } from './campusScope';
import { getEffectiveCampusModules } from './campusDb';
import { getBackend, type DbEnv } from './dbProvider';
import { escapeHtml, sendEmail, type EmailEnv } from './email';
import { brandSms, loadBrandContext, type BrandContext, type MessageBrand } from './messageBrand';
import { getEnabledModules } from './modules';
import { getSiteIdentity } from './settings';
import { sendSms, smsBody, smsPhoneFor, smsSecretsFrom, smsSegments, type SmsEnv } from './sms';
import { getSmsSettings, smsReady, type SmsSettings } from './smsSettings';

export const MESSAGE_AUDIENCES = ['members', 'regulars', 'everyone'] as const;
export type MessageAudience = (typeof MESSAGE_AUDIENCES)[number];
export const MESSAGE_CHANNELS = ['email', 'text'] as const;
export type MessageChannel = (typeof MESSAGE_CHANNELS)[number];

export const MAX_SUBJECT_LENGTH = 200;
export const MAX_BODY_LENGTH = 10_000;
/** Typed text before the organization label and signature are added (a few SMS segments at most). */
export const MAX_TEXT_LENGTH = 480;
/** The most people one announcement may reach, so one send stays within a day of cron runs. */
export const MAX_RECIPIENTS = 5000;
/** Rows the request that queued an announcement (or the Continue sending button) sends at once. */
export const DRAIN_ON_REQUEST = 20;
/** Rows the hourly cron sends per run (each costs a few database calls and one provider call). */
export const CRON_DRAIN_LIMIT = 60;
export const OUTBOX_MAX_ATTEMPTS = 3;
const OUTBOX_LEASE_SECONDS = 600;
const MODULE = 'announcements';

const AUDIENCE_WHERE: Record<MessageAudience, string> = {
  members: `membership_status = 'member'`,
  regulars: `membership_status IN ('member','regular')`,
  everyone: `membership_status <> 'inactive'`,
};

export function isMessageAudience(value: string): value is MessageAudience {
  return (MESSAGE_AUDIENCES as readonly string[]).includes(value);
}

export interface MessageInput {
  audience: MessageAudience;
  subject: string;
  body: string;
  /** The text version; required when the text channel is chosen. */
  textBody: string;
  channels: MessageChannel[];
}

export type MessageFormField = 'audience' | 'channels' | 'subject' | 'body' | 'textBody';
export type MessageFormResult =
  | { ok: true; input: MessageInput }
  | { ok: false; errors: Partial<Record<MessageFormField, string>>; input: MessageInput };

/** Validate the compose form (audience, channel.email, channel.text, subject, body, text_body). */
export function parseMessageForm(fd: FormData): MessageFormResult {
  const audienceRaw = String(fd.get('audience') ?? '');
  const channels = MESSAGE_CHANNELS.filter((channel) => fd.get(`channel.${channel}`));
  const input: MessageInput = {
    audience: isMessageAudience(audienceRaw) ? audienceRaw : 'members',
    subject: String(fd.get('subject') ?? '').replace(/[\r\n]+/g, ' ').trim(),
    body: String(fd.get('body') ?? '').replace(/\r\n/g, '\n').trim(),
    textBody: String(fd.get('text_body') ?? '').replace(/\s+/g, ' ').trim(),
    channels,
  };
  const errors: Partial<Record<MessageFormField, string>> = {};
  if (!isMessageAudience(audienceRaw)) errors.audience = 'admin.messages.err.audience';
  if (channels.length === 0) errors.channels = 'admin.messages.err.channels';
  if (channels.includes('email')) {
    if (!input.subject || input.subject.length > MAX_SUBJECT_LENGTH) errors.subject = 'admin.messages.err.subject';
    if (!input.body || input.body.length > MAX_BODY_LENGTH) errors.body = 'admin.messages.err.body';
  }
  if (channels.includes('text') && (!input.textBody || input.textBody.length > MAX_TEXT_LENGTH)) {
    errors.textBody = 'admin.messages.err.textBody';
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors, input } : { ok: true, input };
}

interface Candidate {
  id: number;
  email: string | null;
  phone: string | null;
  sms_opt_in: number;
  sms_topics: string | null;
}

async function audienceCandidates(db: AppDb, audience: MessageAudience): Promise<Candidate[]> {
  const { results } = await db
    .prepare(
      `SELECT id, email, phone, sms_opt_in, sms_topics FROM people
       WHERE active = 1 AND deleted_at IS NULL AND identity_state = 'active' AND ${AUDIENCE_WHERE[audience]}
       ORDER BY id LIMIT ${MAX_RECIPIENTS + 1}`,
    )
    .all<Candidate>();
  return results;
}

export interface MessagePlan {
  /** Everyone in the audience, before channels: used to say who is not reachable. */
  audienceSize: number;
  emailIds: number[];
  textIds: number[];
  /** The text as it will go out: organization label, the typed text, signature. */
  textPreview: string;
  /** Billable units per recipient: SMS segments, or 1 for a WhatsApp template message. */
  unitsPerText: number;
  unicode: boolean;
  /** Recipients x units x price, or null when no price is set. */
  estimatedCost: number | null;
  currency: string;
  costPerMessage: number | null;
  /** Texts are off or not ready, so the text channel cannot be used right now. */
  textUnavailable: boolean;
  tooMany: boolean;
}

/** Who each channel reaches and what the texts cost, without queuing anything. */
export async function planMemberMessage(
  db: AppDb,
  input: MessageInput,
  context: { settings: SmsSettings; textReady: boolean; brand: MessageBrand; siteName: string },
): Promise<MessagePlan> {
  const people = await audienceCandidates(db, input.audience);
  const tooMany = people.length > MAX_RECIPIENTS;
  const listed = people.slice(0, MAX_RECIPIENTS);
  const textUnavailable = !context.textReady || !context.settings.notices.announcement;
  const wantsEmail = input.channels.includes('email');
  const wantsText = input.channels.includes('text') && !textUnavailable;
  const emailIds = wantsEmail ? listed.filter((p) => Boolean(p.email?.trim())).map((p) => p.id) : [];
  const textIds = wantsText ? listed.filter((p) => smsPhoneFor(p, context.settings, 'announcement')).map((p) => p.id) : [];
  const textPreview = input.textBody ? smsBody(brandSms(context.brand, context.siteName, input.textBody)) : '';
  const segments = smsSegments(textPreview);
  const unitsPerText = context.settings.provider === 'whatsapp' ? (textPreview ? 1 : 0) : segments.segments;
  const cost = context.settings.costPerMessage;
  return {
    audienceSize: listed.length,
    emailIds,
    textIds,
    textPreview,
    unitsPerText,
    unicode: segments.unicode,
    estimatedCost: cost === null ? null : Math.round(textIds.length * unitsPerText * cost * 100) / 100,
    currency: context.settings.costCurrency,
    costPerMessage: cost,
    textUnavailable,
    tooMany,
  };
}

/** Format a cost estimate in a locale, like $4.15 or ¥30.00. */
export function formatCost(amount: number, currency: string, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, { style: 'currency', currency, maximumFractionDigits: 2 }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

function sqlIntList(ids: number[]): string {
  return ids.map((id) => String(Math.trunc(Number(id)))).join(',');
}

/** Store the announcement and queue one outbox row per recipient and channel. Returns the message id. */
export async function queueMemberMessage(db: AppDb, input: MessageInput, plan: MessagePlan, actor: number | null): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO member_messages (audience, subject, body, text_body, email_count, text_count, text_segments, created_by)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) RETURNING id`,
    )
    .bind(
      input.audience,
      input.channels.includes('email') ? input.subject : '',
      input.channels.includes('email') ? input.body : '',
      plan.textIds.length > 0 ? plan.textPreview : '',
      plan.emailIds.length,
      plan.textIds.length,
      plan.textIds.length > 0 ? plan.unitsPerText : 0,
      actor,
    )
    .first<{ id: number }>();
  const messageId = Number(row!.id);
  const stmts = [];
  for (const [channel, ids] of [['email', plan.emailIds], ['text', plan.textIds]] as const) {
    for (let i = 0; i < ids.length; i += 200) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO member_message_outbox (message_id, person_id, channel)
             SELECT CAST(?1 AS INTEGER), p.id, '${channel}' FROM people p WHERE p.id IN (${sqlIntList(ids.slice(i, i + 200))})`,
          )
          .bind(messageId),
      );
    }
  }
  if (stmts.length > 0) await db.batch(stmts);
  return messageId;
}

interface OutboxRow {
  id: number;
  campus_id: number;
  message_id: number;
  person_id: number;
  channel: MessageChannel;
  attempts: number;
}

function toUtcSql(date: Date): string {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

async function claimRows(db: AppDb, limit: number, messageId: number | undefined, now: Date): Promise<OutboxRow[]> {
  const take = Math.min(Math.max(1, Math.trunc(limit) || 1), 500);
  const stale = toUtcSql(new Date(now.getTime() - OUTBOX_LEASE_SECONDS * 1000));
  const scope = messageId === undefined ? '' : `AND message_id = ${Math.trunc(messageId)}`;
  const { results } = await db
    .prepare(
      `UPDATE member_message_outbox SET claimed_at = CAST(?1 AS TEXT), attempts = attempts + 1
       WHERE id IN (SELECT id FROM member_message_outbox WHERE status = 'queued' AND (claimed_at IS NULL OR claimed_at < CAST(?2 AS TEXT)) ${scope}
                    ORDER BY id LIMIT ${take})
         AND status = 'queued' AND (claimed_at IS NULL OR claimed_at < CAST(?2 AS TEXT))
       RETURNING id, campus_id, message_id, person_id, channel, attempts`,
    )
    .bind(toUtcSql(now), stale)
    .all<OutboxRow>();
  return [...results].sort((a, b) => a.id - b.id);
}

async function finish(db: AppDb, id: number, outcome: 'sent' | 'failed' | 'skipped'): Promise<'sent' | 'requeued' | 'failed' | 'skipped'> {
  if (outcome === 'sent') {
    await db.prepare(`UPDATE member_message_outbox SET status = 'sent', sent_at = datetime('now'), claimed_at = NULL WHERE id = ?1 AND status = 'queued'`).bind(id).run();
    return 'sent';
  }
  if (outcome === 'skipped') {
    await db.prepare(`UPDATE member_message_outbox SET status = 'skipped', claimed_at = NULL WHERE id = ?1 AND status = 'queued'`).bind(id).run();
    return 'skipped';
  }
  const row = await db
    .prepare(
      `UPDATE member_message_outbox SET claimed_at = NULL, status = CASE WHEN attempts >= ${OUTBOX_MAX_ATTEMPTS} THEN 'failed' ELSE 'queued' END
       WHERE id = ?1 AND status = 'queued' RETURNING status`,
    )
    .bind(id)
    .first<{ status: string }>();
  return row?.status === 'failed' ? 'failed' : 'requeued';
}

/** Plain staff text as HTML paragraphs (escaped; blank lines split paragraphs, single newlines break). */
export function messageHtml(body: string): string {
  return body
    .split(/\n{2,}/)
    .map((paragraph) => `<p style="margin:0 0 16px">${escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

export interface DrainResult {
  claimed: number;
  sent: number;
  requeued: number;
  failed: number;
  skipped: number;
}

interface CampusContext {
  db: AppDb;
  siteName: string;
  brand: { brand: MessageBrand; context: BrandContext };
  enabled: boolean;
}

/**
 * Claim up to `limit` queued rows (optionally of one announcement) and send each.
 * With `respectModules` (the cron) nothing is claimed while the module is off, and
 * rows of a campus that has it off are skipped. Never throws.
 */
export async function drainMemberMessages(
  env: EmailEnv,
  db: AppDb,
  opts: { limit: number; messageId?: number; respectModules?: boolean; now?: Date },
): Promise<DrainResult> {
  const result: DrainResult = { claimed: 0, sent: 0, requeued: 0, failed: 0, skipped: 0 };
  try {
    let globalModules: ReadonlySet<string> | null = null;
    if (opts.respectModules) {
      globalModules = await getEnabledModules(db, getBackend(env as unknown as DbEnv));
      if (!globalModules.has(MODULE)) return result;
    }
    const rows = await claimRows(db, opts.limit, opts.messageId, opts.now ?? new Date());
    result.claimed = rows.length;
    if (rows.length === 0) return result;
    const settings = await getSmsSettings(db);
    const textReady = smsReady(settings, smsSecretsFrom(env)) && settings.notices.announcement;
    const campuses = new Map<number, CampusContext>();
    const messages = new Map<number, { subject: string; body: string; text_body: string } | null>();
    const global = campusIdForDatabase(db) === null;
    for (const row of rows) {
      let outcome: 'sent' | 'failed' | 'skipped' = 'failed';
      try {
        let campus = campuses.get(row.campus_id);
        if (!campus) {
          const campusDb = global ? scopeDatabase(db, row.campus_id) : db;
          const siteName = (await getSiteIdentity(campusDb, 'en')).name;
          campus = {
            db: campusDb,
            siteName,
            brand: await loadBrandContext(campusDb, siteName, env.APP_ORIGIN ?? ''),
            enabled: globalModules
              ? (await getEffectiveCampusModules(db, row.campus_id, globalModules as never)).has(MODULE)
              : true,
          };
          campuses.set(row.campus_id, campus);
        }
        if (!messages.has(row.message_id)) {
          messages.set(
            row.message_id,
            await campus.db
              .prepare(`SELECT subject, body, text_body FROM member_messages WHERE id = ?1`)
              .bind(row.message_id)
              .first<{ subject: string; body: string; text_body: string }>(),
          );
        }
        const message = messages.get(row.message_id);
        const person = await campus.db
          .prepare(`SELECT id, display_name, email, phone, sms_opt_in, sms_topics FROM people WHERE id = ?1 AND active = 1 AND deleted_at IS NULL`)
          .bind(row.person_id)
          .first<Candidate & { display_name: string }>();
        if (!campus.enabled || !message || !person) {
          outcome = 'skipped';
        } else if (row.channel === 'email') {
          if (!person.email?.trim() || !message.subject) {
            outcome = 'skipped';
          } else {
            const ok = await sendEmail(env, campus.db, {
              to: person.email,
              toName: person.display_name,
              kind: 'announcement',
              detail: `announcement ${row.message_id}`,
              subject: message.subject,
              html: messageHtml(message.body),
              text: `${message.body}\n`,
              brand: campus.brand,
            });
            outcome = ok ? 'sent' : 'failed';
          }
        } else {
          // Re-check at send time: the person may have turned announcement texts off since it was queued.
          const phone = textReady ? smsPhoneFor(person, settings, 'announcement') : null;
          if (!message.text_body || (textReady && !phone)) {
            outcome = 'skipped';
          } else if (!phone) {
            outcome = 'failed';
          } else {
            const sent = await sendSms(
              env as unknown as SmsEnv,
              campus.db,
              { to: phone, personId: person.id, kind: 'announcement', detail: `announcement ${row.message_id}`, body: message.text_body },
              { settings },
            );
            outcome = sent.ok ? 'sent' : sent.optedOut ? 'skipped' : 'failed';
          }
        }
      } catch (e) {
        console.error(`announcement row ${row.id} failed`, errorText(e));
        outcome = 'failed';
      }
      try {
        const final = await finish(db, row.id, outcome);
        result[final]++;
      } catch (e) {
        console.error(`announcement row ${row.id} could not be marked`, errorText(e));
      }
    }
  } catch (e) {
    console.error('announcement drain failed', errorText(e));
  }
  return result;
}

export interface MessageSummary {
  id: number;
  audience: MessageAudience;
  subject: string;
  text_body: string;
  email_count: number;
  text_count: number;
  text_segments: number;
  created_at: string;
  queued: number;
  sent: number;
  failed: number;
  skipped: number;
}

/** Recent announcements with how far each has got. */
export async function listMemberMessages(db: AppDb, limit = 20): Promise<MessageSummary[]> {
  const { results } = await db
    .prepare(
      `SELECT m.id, m.audience, m.subject, m.text_body, m.email_count, m.text_count, m.text_segments, m.created_at,
              COALESCE(SUM(CASE WHEN o.status = 'queued' THEN 1 ELSE 0 END), 0) AS queued,
              COALESCE(SUM(CASE WHEN o.status = 'sent' THEN 1 ELSE 0 END), 0) AS sent,
              COALESCE(SUM(CASE WHEN o.status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
              COALESCE(SUM(CASE WHEN o.status = 'skipped' THEN 1 ELSE 0 END), 0) AS skipped
       FROM member_messages m LEFT JOIN member_message_outbox o ON o.message_id = m.id
       GROUP BY m.id, m.audience, m.subject, m.text_body, m.email_count, m.text_count, m.text_segments, m.created_at
       ORDER BY m.id DESC LIMIT ${Math.min(Math.max(1, Math.trunc(limit)), 100)}`,
    )
    .all<MessageSummary>();
  return results.map((r) => ({
    ...r,
    queued: Number(r.queued),
    sent: Number(r.sent),
    failed: Number(r.failed),
    skipped: Number(r.skipped),
  }));
}

/** How many rows are still waiting, so the page can offer Continue sending. */
export async function queuedCount(db: AppDb): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM member_message_outbox WHERE status = 'queued'`).first<{ n: number }>();
  return Number(row?.n ?? 0);
}
