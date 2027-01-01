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
- **The card could not be stored,** because of the limits below, very long answers, a form that changed
  in the meantime or a fault: the visitor reads that it was not received and what to do. The form never thanks for a card that is not stored.
- **Double click:** the same page sent twice with the same content stores one card. This also applies to the staff form.

**Phone numbers** can be typed as at home. The site adds the default country calling code of the
installation from the [text message settings](../sms.md), which also applies when text messages are
off. It is 1 (US and Canada) until you change it, so **churches elsewhere should set it**. The form names
this code next to the field. When the number does not fit that country, or the site does not know how
numbers are written there, the form asks for `+` and the country code. It asks the same for a number with
a country code that contains a slash, and with the codes 39, 52, 55, 57 and 91 for a number written in groups of three,
three and four, as in North America. A number of another country can still look like one of yours;
it is then stored with the code named next to the field, so visitors with a number from another country should
start it with `+`.

## Several campuses

A card is stored in the campus whose page was opened:

1. a link with `?campus=<slug>`, for example `/en/new-here?campus=north`; use this on the website
   or QR code of a campus;
2. otherwise the campus this browser chose before;
3. otherwise the default campus, or for somebody signed in the first campus they belong to.

The form keeps its campus until it is sent. Somebody who is signed in can open the link of a campus only
if they belong to it; signed out, everybody can. Staff see and follow up only the cards of their own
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
A card can be assigned to people who belong to the campus of the card: super admins, and people with the
Newcomers grant there.
Phone-only records remain in the handoff workflow.

A card marked **Not linked** is not connected to a person in People yet; the person may already have a profile. Assigning, notes, status and
follow-up work as for any card. To link it, open the card and look under **Possible matches**:

- **A person is listed:** open the profile, check that it is the same person, then choose **Link
  exact match**.
- **Another newcomer card is listed:** open it. It is often an earlier visit of the same person.
- **Nobody is listed:** look for the name in People. If you find the person and the card has a phone
  number, add it to the profile with `+` and the country code; the match then appears on the card. The
  email address of a profile is its sign-in address and is not changed for this. Such a card stays
  unlinked, and you follow up from the card.
- **The profile may be inactive or belong to another campus:** such a profile is usually not listed, and
  neither the card nor People shows it while one campus is selected. A super admin can look for it under
  **All campuses**; the groups guide says [how to activate it or add it to a
  campus](groups.md#how-your-team-uses-it). The match then appears on the card.
- **Nobody is found in People:** choose **Create visitor in People**. The button needs an email address on
  the card, and it is not shown when the address belongs to a listed profile, also a deleted one. If no
  profile is created, the address may already be in use, often by a profile that is not listed; a super admin
  can check that.

Opening profiles and creating visitors needs People access. Staff with the Newcomers grant alone ask an
administrator to do these steps; they can still link a listed person, assign the card and follow up.

No email is sent and no task is created automatically when a card arrives. Staff find it in the queue.

When a person signs up with the address of a visitor card that is linked to a profile, a super administrator decides
under [Sign-ups to check](people-households.md#sign-ups-to-check).
