# Announcements (email and text)

> **Optional, and off until you turn it on.** Announcements works on the default Cloudflare D1
> database and on Supabase (Postgres). Email uses the site's existing email setup. Text messages
> are optional and need a provider set up as [Text messages](../sms.md) explains.

## What it does

**Email & text announcements** (`/admin/messages`) lets staff send one announcement to a group of
people, by email, by text, or both, with the organization's own branding.

- **Choose who gets it.** Members, members and regular attenders, or everyone active in People.
  People who are inactive, archived or merged are never included.
- **Choose how.** Tick **Email**, **Text message**, or both. Email reaches everyone in the list
  with an email address. Text reaches only people who turned on **announcement texts** on their
  profile, at the phone number on their profile.
- **Write it.** An email subject and message, and a short text version (up to 480 characters).
- **Check before sending.** **Check recipients and cost** shows how many people get the email
  and the text, how many SMS segments (or WhatsApp messages) each text takes, and the estimated
  cost from the price per message in Settings. Nothing is sent until **Send now**.
- **Sending.** The first messages go out right away; the rest go out within the hour from the
  hourly job, or sooner with **Continue sending**. Every email and text is logged
  (`email_log`, `sms_log`), and the list of sent announcements shows how many were sent, are
  waiting, failed or were skipped. A text is skipped if the person turned announcement texts off
  after it was queued.
- **Limits.** Up to 5,000 people per announcement. In multi-campus sites, pick one campus first:
  each campus sends and brands its own announcements.

The module's settings page (**Notices and branding**, `/admin/messages/settings`) holds the
notice switches and the branding.

### Which notices may go by text

| Notice | Default |
| --- | --- |
| Announcements | Email and text |
| Service Planning schedule notices | Email only |
| Service Planning reminders | Email only |

Frequent notices stay email-only unless a super admin allows texts for them. These switches are
installation-wide, so only a super admin can change them; other staff see them read-only. Each
member then picks, on their profile, which of the allowed kinds reach their phone. See
[Text messages](../sms.md#which-notices-go-by-text).

## Branding

Every email the site sends (sign-in links, receipts, reminders and announcements alike) uses one
branded layout by default: a white card on a light background, a top bar in the **accent
color**, the **site logo** from **Settings → Identity** (or the site name when there is no logo),
the message, and a **footer** (the site name unless you write one, for example your address).
The plain-text part of each email ends with the same footer.

Staff with the Announcements area can change it under **Notices and branding → Branding**:

- **Accent color** (`#rrggbb`), **show the logo**, and the **footer**.
- **Custom HTML template.** Paste your own layout to replace the default for every email. Put
  `{{content}}` where the message goes; `{{site}}`, `{{footer}}`, `{{color}}` and `{{logo}}`
  (the logo's address) are filled in too. Mail apps ignore most CSS, so use tables and inline
  styles, and test with your own address before relying on it.
- **Text messages.** A **label** every text starts with (the site name unless changed, for
  example `GCC:`) and an optional **signature** at the end. Service Planning texts use the same
  label and signature.
- **Back to the default** clears every branding value.

The page shows a live preview of an email and a text with the saved branding. Branding is stored
per campus in the `settings` table under `brand.*` keys. An email that is already a whole HTML
document is sent as it is.

## Turning it on

1. **Settings → Modules → Announcements**, then save. Recipients come from **People**.
2. Give staff the **Email & text announcements** area under **People → (person) → Admin areas**,
   or use an administrator account.
3. Optional: set up a text provider and a price per message in **Settings → Text messages**.

Upgraded sites keep the module off until an admin turns it on. Turning it off hides its pages
and stops the hourly job from sending queued messages; they stay queued and go out when it is
turned back on.

## Data

| Table | What it holds |
| --- | --- |
| `member_messages` | Each announcement: audience, subject, email text, final text message, counts, segments, who sent it and when |
| `member_message_outbox` | One row per recipient and channel: status (`queued`, `sent`, `failed`, `skipped`), attempts and send time |
| `people.sms_topics` | Which kinds of notice each member allows by text |

Both tables are campus-scoped. A failed send is retried up to three times.
