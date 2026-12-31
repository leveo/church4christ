# Newcomer follow-up

The `newcomers` capability adds a consent-first public form at `/en/new-here` and
`/zh/new-here`, plus the staff queue at `/admin/newcomers`. It works with D1 or
PostgreSQL, depends on People, and does not require email delivery.

## Access and privacy

A narrow Newcomers grant can receive forms, use the queue, and perform follow-up actions
without gaining People or console-wide admin access. Only super admins can change statuses,
fields, and options. Disabling the capability returns 404 for its public and admin routes.

The public form requires explicit contact consent and shows the same text for every stored card.
It never changes an existing profile. For a new contact it prepares an inactive profile that
cannot sign in, and links the card to it. Staff entry records the consent choice that staff
actually received. Answers and notes are rendered as text, not HTML.

## When a card is stored

A card with a name, a usable email address or phone number, a visit date and consent is always
stored, also for a second visit. A card whose contact details need a check is stored without a
link to a person, and staff decide; see [Staff workflow](#staff-workflow).

- **Something is missing or wrong:** the form stays filled in, with a message next to the field.
- **The card could not be stored,** because of the limits below or a fault: the visitor reads that
  it was not received and can send it again. The form never thanks for a card that is not stored.
- **Double click:** the same page sent twice with the same content stores one card.

**Phone numbers** can be typed as at home. The site adds the default country calling code of the
installation from the [text message settings](../sms.md), which also applies when text messages are
off. It is 1 (US and Canada) until you change it, so **churches elsewhere should set it**. When the
number does not clearly fit that country, the form asks for `+` and the country code.

## Several campuses

A card is stored in the campus whose page was opened:

1. a link with `?campus=<slug>`, for example `/en/new-here?campus=north`; use this on the website
   or QR code of a campus;
2. otherwise the campus this browser chose before;
3. otherwise the default campus, or for somebody signed in the first campus they belong to.

The form keeps its campus until it is sent. Staff see and follow up only the cards of their own
campus. Under **All campuses**, adding a card asks for a campus first, and the public form is not
offered, unless only one campus is open.

**Statuses, fields, options and their labels are shared.** Only super admins can change them, and a
change applies to every campus. A field that is required is required everywhere.

## Rate limiting

Setup manages `NEWCOMER_RATE_LIMIT_SECRET`; manual deployments must add it with
`npx wrangler secret put NEWCOMER_RATE_LIMIT_SECRET`. The public route limits each normalized
contact to five attempts per ten minutes, a trusted `CF-Connecting-IP` to twenty, and the
shared unknown-IP bucket to five. `X-Forwarded-For` is ignored. Database rows contain only
keyed HMAC hashes and counters and expire after 48 hours. If the secret is missing, the page
says that the form is unavailable (503) and performs no database write.

## Staff workflow

Staff can filter the queue, open a card, assign it, change its core status, schedule a
follow-up, and add a note with conflict-safe updates. Duplicate suggestions are derived on
the server; linking is allowed only for an exact live contact match. Creating a visitor
requires both Newcomers and full People access, the People module, and an email address.
Phone-only records remain in the handoff workflow.

A card marked **Not linked** belongs to nobody in People yet. Assigning, notes, status and
follow-up work as for any card. To link it, open the card and look under **Possible matches**:

- **A person is listed:** open the profile, check that it is the same person, then choose **Link
  exact match**. An inactive profile has to be activated in People first.
- **Another newcomer card is listed:** open it. It is often an earlier visit of the same person.
- **Nobody is listed:** look for the name in People. If you find the person, add the email address or
  phone number of the card to the profile; the match then appears on the card. Otherwise choose
  **Create visitor in People**.

No email is sent and no task is created automatically when a card arrives. Staff find it in the queue.
