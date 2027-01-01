# Email and automation

## Deployment, cost, and availability

> **August 2026 snapshot; verify before deployment.** Cloudflare Email Sending is currently
> beta. `EMAIL_DEV_LOG=1` is local-development output only: messages, including magic links,
> print in the `npm run dev` terminal and are not sent. Do not use it as deployed email.

Before any production send, the sender domain must use Cloudflare DNS and be
[onboarded for Email Sending](https://developers.cloudflare.com/email-service/get-started/send-emails/).
The binding's `allowed_sender_addresses` allowlist limits which From addresses code may use; it
does **not** onboard or verify the domain. See Cloudflare's
[send-binding configuration](https://developers.cloudflare.com/email-service/configuration/send-bindings/).

Sending to arbitrary production recipients currently requires **Workers Paid**. A verified
destination address is free on all plans, but it is a controlled testing path rather than
production recipient coverage. Check the current
[Email Service pricing](https://developers.cloudflare.com/email-service/platform/pricing/) and
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) before rollout.

## What it does

When production email is configured, the site can send transactional messages for sign-in,
scheduling, volunteer responses, attendance links, application results, reminders, and the
weekly digest. With D1, the provider-specific fourth schedule is a nightly database backup to
R2. With Supabase, the fourth schedule instead runs the Stripe recovery path and delivers queued giving
statements every five minutes.

Every send request passes through one place in the code. That single door records each send
attempt consistently and prevents a provider error from crashing a separate database write.
The attempt log does not prove delivery, and a flow that depends on the recipient receiving a
link cannot complete without working email.

You stay in control from the admin Email tab. You can turn the automatic reminders and digest on
or off, edit the wording of the templates, and read the send-attempt log. During local development,
the site can print messages to the terminal instead of sending them, so a developer can copy the
printed magic-link URL without configuring remote email.

## How your team uses it

**Messages the site attempts when email is available:**

- **Sign-in magic link** — sent when someone requests a login link.
- **Scheduling request** — sent to a volunteer when a leader assigns them, with an accept/decline
  link.
- **Decline notice** — sent to a team's leaders when a volunteer declines, so they can find a
  replacement. It is sent and recorded in the campus of the team.
- **Application received / result** — leaders are told when someone applies; the applicant is told
  whether they were approved.
- **Reminders** — a nudge to anyone still unconfirmed as their service approaches.
- **Weekly digest** — a Thursday summary of each person's serving for the coming week.

**The Email tab.** From the admin area you manage all of this in one place: toggle which automatic
messages run, edit the templates, and browse the send log.

![The admin Email tab](../images/admin/email-tab.png)

**Rules (the toggles).** Three switches control the timed messages: the 7-day reminder, the 3-day
reminder, and the weekly digest. Out of the box the 7-day reminder and the digest are on and the
3-day reminder is off — flip any of them to suit your church.

**Templates.** The wording of the reminder, request, application-result, and digest emails is
editable, in both languages, so the messages sound like your church rather than a generic system.

**The send log.** Every attempt is recorded — who it was addressed to, what kind it was, and
whether the binding accepted it, failed, or (in local development) only logged it. A failed email
shows the code of the mail service, for example `E_DAILY_LIMIT_EXCEEDED`. An `email_log`
row is evidence of a send attempt, not proof that the message reached an inbox.

**Four triggers per database provider.** Three triggers are shared: daily **reminders**
(`0 13 * * *`), the weekly **digest** (`0 14 * * 4`), and an hourly **attendance-email** pass
(`0 * * * *`) that attempts to send eligible group admins a tracker link after a meeting. The
fourth trigger is provider-specific: D1 runs a nightly database **backup** (`0 9 * * *`) to R2,
while Supabase runs the Stripe recovery path every five minutes
(`*/5 * * * *`), followed by a bounded batch of queued annual giving-statement emails.

The D1 backup trigger sends no email and skips itself quietly if backup credentials are not
configured. The Supabase trigger sends only the queued annual giving statements (about ten per
run, with retries and backoff, from the `giving_statement_outbox`); Stripe sends donor
receipts and failed-payment notices itself.

**Development mode.** When the site is running locally with `EMAIL_DEV_LOG=1`, messages are
printed to the `npm run dev` terminal (magic link included) and marked as `devlog` in the log,
instead of being sent. This setting is terminal-only and must not be treated as deployed mail.

**Good to know:**

- Emails go out in the reader's own language when the site knows it, and in both languages stacked
  otherwise, so a message is never unreadable to its recipient.
- Some database writes are deliberately best-effort with respect to notification: a provider
  failure is logged instead of turning a saved record into a server error. That does not make
  mail-dependent follow-up usable.
- If email is unavailable, public content remains available. Magic-link sign-in, volunteer
  response and reminder links, attendance links, and other flows that depend on delivered mail
  are unavailable until production email works.

## How it fits together

The diagram shows the mail triggers on the left, the single choke point in the middle, the local
dev-log and remote-send branches on the right, and each provider's distinct fourth trigger below.

![Mail triggers to the email choke point, plus the provider-specific D1 backup or Supabase test-mode Stripe recovery trigger](../images/diagrams/email-automation.svg)

## For developers

- **The choke point:** `src/lib/email.ts` (`sendEmail`) — builds the MIME message (with a new
  `Message-ID` and `Date` each time; Cloudflare documents that it refuses a raw message
  without a `Message-ID`), attempts a send
  via the Cloudflare `send_email` binding, and records that attempt in `email_log`; a row does not
  guarantee delivery. Local `EMAIL_DEV_LOG=1` routes to the terminal + a `devlog` row.
- **Touchpoints:** `src/lib/notify.ts` (magic link, scheduling request, decline, application
  received/result), `src/lib/digest.ts` (`sendReminders`, `sendWeeklyDigest`), and
  `src/lib/groupAttendance.ts` (`sendAttendanceEmails`).
- **Scheduled triggers:** defined in `config/schedules.json`, with their jobs in
  `src/lib/scheduledJobs.ts` (full list in [architecture](../architecture.md#scheduled-work-cron-triggers)). Both
  providers run reminders (`0 13 * * *`), digest (`0 14 * * 4`), attendance
  (`0 * * * *`), and an isolated twice-hourly Learning provider maintenance pass
  (`15,45 * * * *`) that retries one durable Canvas disconnect before Google Classroom renewal. D1's
  fifth trigger is backup (`0 9 * * *`) via `src/lib/backup.ts`
  (`runBackup`, D1 → R2, skips gracefully without `D1_EXPORT_TOKEN`). Supabase's fifth trigger
  is the Stripe recovery path plus the giving-statement outbox drain (`*/5 * * * *`).
- **Rules, templates, log:** `src/lib/emailSettingsDb.ts` (`listRules`, `setRule`, templates,
  `listEmailLog`, `fillTemplate`) behind `src/components/admin/EmailTab.astro`.
- **Tests:** `test/email.test.ts`, `test/notify.test.ts`, `test/digest.test.ts`,
  `test/groupAttendance.test.ts`, `test/backup.test.ts`, `test/emailSettings.test.ts`.
