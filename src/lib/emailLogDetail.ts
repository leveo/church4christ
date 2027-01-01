// What `email_log.detail` keeps about a delivery, in front of the text the caller gave: the sender
// address, and for a refused email also the code the mail service answered with. Written as
// `<sender>` or `<sender CODE>`. Only lib/email.ts writes it, for every email it gave to the mail
// service, so a caller's text can never stand in its place.
const SENDER = /^[^\s<>@]+@[^\s<>@]+$/u;
const CODE = /^[A-Z0-9_]{1,64}$/u;
const DELIVERY = /^<[^\s<>@]+@[^\s<>@]+(?: ([A-Z0-9_]{1,64}))?>(?: ([\s\S]*))?$/u;

/** The error code of the mail service, or null when it gave none. */
export function mailServiceCode(error: unknown): string | null {
  const code = error instanceof Error ? (error as { code?: unknown }).code : null;
  return typeof code === 'string' && CODE.test(code) ? code : null;
}

export function detailWithDelivery(detail: string | null, sender: string, code: string | null = null): string | null {
  if (!SENDER.test(sender)) return detail;
  return `<${sender}${code ? ` ${code}` : ''}>${detail ? ` ${detail}` : ''}`;
}

/** For staff: the code, if any, and the caller's text; the sender is left out. */
export function readableDetail(detail: string | null): string | null {
  const delivery = DELIVERY.exec(detail ?? '');
  if (!delivery) return detail;
  return [delivery[1], delivery[2]].filter(Boolean).join(' · ') || null;
}
