// Registration emails, as pure builders: a RegistrationSummary in, a { subject, html,
// text, attachments } out. Confirmation (confirmed, waitlist, or paid), promotion off
// the waitlist, and cancellation (the whole registration or one person). Sending,
// token rotation and the `confirmation_sent_at` stamp live in regNotify.ts.
//
// One language per message: the caller resolves `locale` (the registration's own
// language when it is enabled, else the installation default) and loads its
// dictionary. Copy lives in the `reg.email.*` dictionary keys; t() would HTML-escape
// substituted values, so values are substituted raw here and escaped exactly once
// where they enter the HTML part (the plain-text part and the subject stay raw).
import type { AppDb } from './appDb';
import { escapeHtml, type EmailAttachment } from './email';
import { t } from './i18n';
import { formatDateWithWeekday, utcToDatetimeLocal } from './dates';
import { registrationICalendar } from './ical';
import { localeMeta, type Locale } from './locales';
import { CONFIRMATION_NO_RE } from './qrPng';
import type { RegistrationSummary } from './regManage';

export interface RegEmailOptions {
  locale: Locale;
  /** `${origin}/{locale}/register/manage#t=<token>`; the button and link are omitted without it. */
  manageUrl?: string | null;
  /** The public QR image URL; shown only for a confirmed registration. */
  qrUrl?: string | null;
  /** The site origin, for the calendar UID host. */
  origin?: string;
}

export interface BuiltRegEmail {
  subject: string;
  html: string;
  text: string;
  attachments: EmailAttachment[];
}

type Variant =
  | 'confirmed' | 'waitlist' | 'paid' | 'promoted' | 'cancelled' | 'cancelledPerson' | 'paymentFailed' | 'paidNoPlace'
  // Approval events: "received, waiting for approval" (a new sign-up, or one moved off the waitlist) and the
  // staff decision mails (accepted, waitlisted, declined); the reminder goes to confirmed registrations.
  | 'review' | 'promotedReview' | 'accepted' | 'decidedWaitlist' | 'declined' | 'reminder';

/** Variants that tell the registrant they are registered: the only ones that may carry the QR code. */
const CONFIRMED_VARIANTS: Variant[] = ['confirmed', 'paid', 'promoted', 'accepted', 'reminder'];
/** Variants that carry the calendar file (the registrant has, or may get, a place). */
const CALENDAR_VARIANTS: Variant[] = ['confirmed', 'paid', 'promoted', 'accepted', 'reminder', 'waitlist', 'decidedWaitlist'];
/** Variants that never carry a manage link. */
const NO_LINK_VARIANTS: Variant[] = ['cancelled', 'cancelledPerson', 'paymentFailed', 'paidNoPlace', 'declined'];
/** Variants without the details of the event: there is no place at it. */
const NO_DETAILS_VARIANTS: Variant[] = ['cancelled', 'paymentFailed', 'paidNoPlace', 'declined'];
/** Variants that invite to register again. Not when money arrived: then the church office writes first. */
const HINT_VARIANTS: Variant[] = ['cancelled', 'cancelledPerson', 'paymentFailed'];

/** The status line a registration's own status earns: review is never labelled confirmed. */
function statusLine(status: RegistrationSummary['registration']['status'], variant: Variant): string {
  if (variant === 'cancelled') return 'cancelled';
  if (status === 'review' || status === 'waitlist' || status === 'declined' || status === 'cancelled') return status;
  return 'confirmed';
}

// Email clients cannot read CSS variables, so the markup carries inline literals.
const C_INK = '#1f2937'; /* tokens-ok */
const C_MUTED = '#6b7280'; /* tokens-ok */
const C_RULE = '#e5e7eb'; /* tokens-ok */
const C_BRAND = '#2f4a7d'; /* tokens-ok */
const BUTTON = `display:inline-block;padding:12px 24px;border-radius:999px;background:${C_BRAND};color:#ffffff;font-weight:600;text-decoration:none`; /* tokens-ok */

/** The manage page link. The token rides in the fragment so it never reaches a server log. */
export function registrationManageUrl(origin: string, locale: Locale, token: string, campusSlug?: string | null): string {
  // The campus selector keeps the link on the registration's own campus when it is opened with no campus cookie.
  return `${origin}/${locale}/register/manage${campusQuery(campusSlug)}#t=${token}`;
}

const campusQuery = (slug?: string | null): string => (slug ? `?campus=${encodeURIComponent(slug)}` : '');

/** The slug of the campus of a registration's event (not secret), or null when unknown. */
export async function registrationCampusSlug(db: AppDb, registrationId: number): Promise<string | null> {
  const row = await db
    .prepare(`SELECT c.slug AS slug FROM registrations r JOIN reg_events e ON e.id = r.event_id JOIN campuses c ON c.id = e.campus_id WHERE r.id = ?1`)
    .bind(registrationId)
    .first<{ slug: string }>();
  return row?.slug ?? null;
}

/** The QR image URL for a confirmed registration, or null when it has no usable confirmation number. */
export function registrationQrUrl(origin: string, eventId: number, confirmationNo: string | null, campusSlug?: string | null): string | null {
  return confirmationNo && CONFIRMATION_NO_RE.test(confirmationNo)
    ? `${origin}/register/qr/${eventId}/${confirmationNo}.png${campusQuery(campusSlug)}`
    : null;
}

/** Copy with `{name}` placeholders filled by RAW values (callers escape for HTML). */
function copy(locale: Locale, key: string, vars: Record<string, string | number> = {}): string {
  return t(locale, `reg.email.${key}`).replace(/\{(\w+)\}/g, (match, name: string) =>
    name in vars ? String(vars[name]) : match,
  );
}

/** "Sunday, July 5, 2026 18:00–20:00" in the church time zone (local to the event). */
function whenText(event: RegistrationSummary['event'], locale: Locale): string {
  const [date, time] = utcToDatetimeLocal(event.starts_at).split('T');
  if (!date) return '';
  let out = `${formatDateWithWeekday(date, locale)} ${time}`;
  const [endDate, endTime] = utcToDatetimeLocal(event.ends_at).split('T');
  if (endDate && endTime) {
    out += endDate === date ? `–${endTime}` : ` – ${formatDateWithWeekday(endDate, locale)} ${endTime}`;
  }
  return out;
}

function moneyText(cents: number, currency: string, locale: Locale): string {
  try {
    return new Intl.NumberFormat(localeMeta(locale).intl, { style: 'currency', currency: currency.toUpperCase() }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency.toUpperCase()}`;
  }
}

function host(origin: string | undefined): string {
  try {
    return origin ? new URL(origin).host || 'localhost' : 'localhost';
  } catch {
    return 'localhost';
  }
}

const multiline = (value: string): string => escapeHtml(value).replace(/\r?\n/g, '<br>');

/** "Ana Lopez: Room 101 (Pine Lodge) · Table 2 · Group Blue" per active person who has event logistics to show. */
function assignmentLines(summary: RegistrationSummary, locale: Locale): string[] {
  const none = copy(locale, 'assign.none');
  const lines: string[] = [];
  for (const a of summary.attendees) {
    const x = a.assignments;
    if (a.status !== 'active' || !x) continue;
    const parts: string[] = [];
    if (x.room !== undefined) parts.push(`${copy(locale, 'assign.room')}: ${x.room ? (x.room.venue ? `${x.room.label} (${x.room.venue})` : x.room.label) : none}`);
    if (x.table !== undefined) parts.push(`${copy(locale, 'assign.table')}: ${x.table ? x.table.label : none}`);
    if (x.group !== undefined) parts.push(`${copy(locale, 'assign.group')}: ${x.group ? x.group.name : none}`);
    if (parts.length > 0) lines.push(`${a.name}: ${parts.join(' · ')}`);
  }
  return lines;
}

function build(summary: RegistrationSummary, variant: Variant, opts: RegEmailOptions, person?: string): BuiltRegEmail {
  const { locale } = opts;
  const { event, registration } = summary;
  const title = event.title;
  // A person on a ticket type is listed with it (and its price when it costs something): "Ada (Adult · $20.00)".
  const active = summary.attendees.filter((a) => a.status === 'active').map((a) => {
    if (!a.ticket_label) return a.name;
    const price = (a.ticket_price_cents ?? 0) > 0 ? ` · ${moneyText(a.ticket_price_cents!, registration.currency, locale)}` : '';
    return `${a.name} (${a.ticket_label}${price})`;
  });
  const showDetails = !NO_DETAILS_VARIANTS.includes(variant);

  const statusKey = statusLine(registration.status, variant);
  const intro = copy(locale, `intro.${variant}`, { person: person ?? '' });
  const subject = copy(locale, `subject.${variant}`, { title });
  const greeting = copy(locale, 'greeting', { name: registration.name });

  const rows: Array<[string, string, string]> = []; // [label, raw value, html value]
  const add = (label: string, value: string | null | undefined, html?: string) => {
    if (value) rows.push([label, value, html ?? escapeHtml(value)]);
  };
  add(copy(locale, 'label.confirmation'), registration.confirmation_no);
  add(copy(locale, 'label.status'), copy(locale, `status.${statusKey}`));
  if (showDetails) {
    add(copy(locale, 'label.when'), whenText(event, locale));
    add(copy(locale, 'label.where'), event.location);
    if (active.length > 0) add(copy(locale, 'label.people'), active.join(', '));
    // The reminder carries each person's room / table / group when the event shows them (see registrationSummary).
    if (variant === 'reminder') {
      const placed = assignmentLines(summary, locale);
      if (placed.length > 0) add(copy(locale, 'label.assignments'), placed.join('\n'), placed.map(escapeHtml).join('<br>'));
    }
    if (variant === 'paid' && registration.amount_cents > 0) {
      add(copy(locale, 'label.amount'), moneyText(registration.amount_cents, registration.currency, locale));
    }
    if (event.notes) add(copy(locale, 'label.notes'), event.notes, multiline(event.notes));
  }

  if (variant === 'paidNoPlace') add(copy(locale, 'label.amount'), moneyText(registration.amount_cents, registration.currency, locale));

  const manageLabel = copy(locale, 'manage.button');
  const showManage = !NO_LINK_VARIANTS.includes(variant) && Boolean(opts.manageUrl);
  // The QR is the check-in pass: only a registration that really is confirmed gets one.
  const showQr = CONFIRMED_VARIANTS.includes(variant) && registration.status === 'confirmed' && Boolean(opts.qrUrl);
  const attach = CALENDAR_VARIANTS.includes(variant) && (registration.status === 'confirmed' || registration.status === 'waitlist');

  const textParts = [greeting, '', intro, '', title];
  if (rows.length > 0) textParts.push('', ...rows.map(([label, value]) => `${label}: ${value}`));
  if (showManage) textParts.push('', `${manageLabel}: ${opts.manageUrl}`, copy(locale, 'manage.note'));
  if (showQr) textParts.push('', copy(locale, 'qr.caption'));
  if (attach) textParts.push('', copy(locale, 'ics.note'));
  if (HINT_VARIANTS.includes(variant)) textParts.push('', copy(locale, 'cancelled.hint'));

  const cell = 'padding:6px 12px 6px 0;vertical-align:top';
  const table = rows.length === 0 ? '' : `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:16px 0">${rows
    .map(([label, , html]) => `<tr><td style="${cell};color:${C_MUTED}">${escapeHtml(label)}</td><td style="${cell};color:${C_INK}">${html}</td></tr>`)
    .join('')}</table>`;
  const html = [
    `<div style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-size:16px;line-height:1.5;color:${C_INK};max-width:560px">`, /* tokens-ok */
    `<p>${escapeHtml(greeting)}</p>`,
    `<p>${escapeHtml(intro)}</p>`,
    `<h2 style="margin:20px 0 4px;font-size:20px;color:${C_INK}">${escapeHtml(title)}</h2>`,
    table,
    showQr
      ? `<p style="margin:16px 0 4px"><img src="${escapeHtml(opts.qrUrl!)}" alt="${escapeHtml(copy(locale, 'qr.alt'))}" width="160" height="160" style="display:block;border:1px solid ${C_RULE}"></p><p style="margin:0 0 16px;color:${C_MUTED};font-size:14px">${escapeHtml(copy(locale, 'qr.caption'))}</p>`
      : '',
    showManage
      ? `<p style="margin:20px 0 8px"><a href="${escapeHtml(opts.manageUrl!)}" style="${BUTTON}">${escapeHtml(manageLabel)}</a></p><p style="margin:0 0 16px;color:${C_MUTED};font-size:14px">${escapeHtml(copy(locale, 'manage.note'))}</p>`
      : '',
    attach ? `<p style="color:${C_MUTED};font-size:14px">${escapeHtml(copy(locale, 'ics.note'))}</p>` : '',
    HINT_VARIANTS.includes(variant)
      ? `<p style="color:${C_MUTED};font-size:14px">${escapeHtml(copy(locale, 'cancelled.hint'))}</p>`
      : '',
    '</div>',
  ].filter(Boolean).join('');

  const attachments: EmailAttachment[] = attach
    ? [{
        filename: 'event.ics',
        contentType: 'text/calendar; charset=utf-8; method=PUBLISH',
        content: registrationICalendar(
          {
            id: registration.id,
            title,
            starts_at: event.starts_at,
            ends_at: event.ends_at,
            location: event.location,
            description: [registration.confirmation_no, event.notes].filter(Boolean).join('\n'),
          },
          host(opts.origin),
        ),
      }]
    : [];
  return { subject, html, text: textParts.join('\n') + '\n', attachments };
}

/**
 * The confirmation: "you're registered" (confirmed), "you're on the waitlist", or, for
 * a paid registration, "payment received" (a priced registration that is confirmed).
 */
export function confirmationEmail(summary: RegistrationSummary, opts: RegEmailOptions): BuiltRegEmail {
  const status = summary.registration.status;
  const variant: Variant = status === 'review'
    ? 'review' // "received, waiting for approval": no QR, never "confirmed"
    : status === 'waitlist'
      ? 'waitlist'
      : summary.registration.amount_cents > 0 ? 'paid' : 'confirmed';
  return build(summary, variant, opts);
}

/**
 * "A place opened up": a waitlisted registration that is now confirmed, or, on an event that requires
 * approval, one that is now waiting for approval (status review: no QR, no confirmation wording).
 */
export function promotedEmail(summary: RegistrationSummary, opts: RegEmailOptions): BuiltRegEmail {
  return build(summary, summary.registration.status === 'review' ? 'promotedReview' : 'promoted', opts);
}

/**
 * The staff decision on an approval event: accepted (the confirmation: QR and calendar), waitlisted (the
 * waitlist notice) or declined (a courteous no: no manage link, no details, no calendar).
 */
export function decisionEmail(summary: RegistrationSummary, decision: 'accept' | 'waitlist' | 'decline', opts: RegEmailOptions): BuiltRegEmail {
  return build(summary, decision === 'accept' ? 'accepted' : decision === 'waitlist' ? 'decidedWaitlist' : 'declined', opts);
}

/** The pre-event reminder to a confirmed registration: details, people, notes, the manage link and the QR. */
export function reminderEmail(summary: RegistrationSummary, opts: RegEmailOptions): BuiltRegEmail {
  return build(summary, 'reminder', opts);
}

export const BULK_SUBJECT_MAX = 200;
export const BULK_BODY_MAX = 10_000;

/** `{name}`, `{event}`, `{confirmation}` filled in one pass (a value that itself holds a placeholder is not expanded again). */
export function fillBulkPlaceholders(text: string, vars: { name: string; event: string; confirmation: string }): string {
  return text.replace(/\{(name|event|confirmation)\}/g, (_m, key: 'name' | 'event' | 'confirmation') => vars[key]);
}

/**
 * A staff-written message to registrants. The subject and body are PLAIN TEXT: placeholders are filled with
 * raw values and the result is escaped exactly once into the standard layout (line breaks become <br>), so no
 * markup typed by staff, or hidden in a name, ever reaches the HTML. No manage link and no QR (nothing is
 * rotated, so a bulk email can never invalidate a link the registrant already holds).
 */
export function bulkEmail(
  input: { subject: string; body: string; name: string; eventTitle: string; confirmationNo: string | null },
  opts: { locale: Locale },
): BuiltRegEmail {
  const vars = { name: input.name, event: input.eventTitle, confirmation: input.confirmationNo ?? '' };
  const subject = fillBulkPlaceholders(input.subject, vars).replace(/[\r\n]+/g, ' ').trim();
  const body = fillBulkPlaceholders(input.body, vars);
  const footer = copy(opts.locale, 'bulk.footer', { title: input.eventTitle });
  const html = [
    `<div style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-size:16px;line-height:1.5;color:${C_INK};max-width:560px">`, /* tokens-ok */
    `<p style="white-space:normal">${multiline(body)}</p>`,
    `<p style="margin:24px 0 0;padding-top:12px;border-top:1px solid ${C_RULE};color:${C_MUTED};font-size:14px">${escapeHtml(footer)}</p>`,
    '</div>',
  ].join('');
  return { subject, html, text: `${body}\n\n${footer}\n`, attachments: [] };
}

/**
 * Cancellation. With `attendeeName`, one person left a registration that goes on (the
 * remaining people are listed); without it the whole registration was cancelled. No
 * manage link is ever included. `reason`: the bank payment failed, or the payment arrived
 * and there is no place any more.
 */
export function cancelledEmail(
  summary: RegistrationSummary,
  opts: Omit<RegEmailOptions, 'manageUrl' | 'qrUrl'> & { attendeeName?: string; reason?: 'payment_failed' | 'paid_no_place' },
): BuiltRegEmail {
  const variant = opts.reason === 'payment_failed' ? 'paymentFailed' : opts.reason === 'paid_no_place' ? 'paidNoPlace' : opts.attendeeName ? 'cancelledPerson' : 'cancelled';
  return build(summary, variant, opts, opts.attendeeName);
}
