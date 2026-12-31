# Cloudflare setup — a plain-language guide

New to all of this? Start here. This page explains **what you are setting up, which parts
can start within free allowances, and the two ways to do it** — without assuming you are a
developer. When you are ready for the exact commands, [`deploy.md`](./deploy.md) has the
precise step-by-step.

With Node.js 26.14.0 or newer installed, install the locked dependencies with `npm ci`.
The supported next step is:

```bash
npm run setup
```

Choose Local or Deploy, then choose Website, Website + Community, Full Church, or individual
features. Setup explains the required accounts, selects D1 or Supabase, prepares resources
and data, and bootstraps the first admin. Run `npm run doctor` for a readiness report.
Doctor checks what setup can inspect; it does not prove external email delivery, a live
sign-in, scheduled execution, or recovery from a backup.

You do **not** need to read this to try the site on your own computer first — that takes
five minutes and no accounts (see the [README quickstart](../README.md#try-it-in-5-minutes-on-your-own-computer)).
This page is for when you want to put your site **online for real**.

## What is Cloudflare, and why this project uses it

Cloudflare is a company that runs a huge, fast network of computers all over the world.
This project deploys to that network so pages can be served from locations near visitors.
Workers, D1, and R2 have free allowances that may cover a small site, but actual cost
depends on traffic, storage, email recipients, the selected database, and any optional
services.

This project uses four Cloudflare services. You do not need to understand how they work,
just what each one is for:

| Service | In plain terms | What it holds for your church |
|---|---|---|
| **Workers** | The engine that runs your website. | Every page, in both languages. |
| **D1** | A filing cabinet (a database). | Bulletins, sermons, events, people, the prayer wall. |
| **R2** | A photo/file storage room. | Images you upload in the admin area. |
| **Email** | A mail carrier. | Sign-in links and volunteer reminders. |

Email has different plan rules from the base Worker, database, and storage services. As of
this **August 2026 snapshot**:

- `EMAIL_DEV_LOG=1` is a local-development aid: it prints messages, including magic links,
  to the terminal and sends no email. Do not deploy it as an email configuration.
- Before any remote send, the sender domain must use Cloudflare DNS and be
  [onboarded for Email Sending](https://developers.cloudflare.com/email-service/get-started/send-emails/).
- After that onboarding, a destination address verified in your Cloudflare account can be
  used for free controlled testing. Sending to arbitrary recipients requires the current
  **Workers Paid** plan.
- `allowed_sender_addresses` is a Worker-binding allowlist and `EMAIL_FROM` chooses the
  application's From address; neither setting onboards or verifies a domain. Configure
  both with an address on the onboarded sender domain. See
  [send-binding configuration](https://developers.cloudflare.com/email-service/configuration/send-bindings/).

Plans and limits can change. Check the official [Email Service pricing](https://developers.cloudflare.com/email-service/platform/pricing/)
and [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) before
launch and during operation.

> **One choice to know about: your database.** The **D1** filing cabinet above is the
> default for 25 modules. **Giving** and *paid* **Registration** need Postgres. Setup selects **Supabase**
> when Giving is enabled. Free **Registration** runs on D1. Local D1 needs no external
> account; deployed D1 needs Cloudflare. Local Supabase needs a local or hosted Supabase
> database; deployed Supabase needs both Cloudflare and Supabase. There is no automated
> D1↔Supabase content migration yet, so choose before entering production content.

## What it costs — honestly

- **The base Worker, D1, and R2 resources** can begin within Cloudflare's free allowances
  when usage stays within current limits. This is not a promise that every production
  deployment remains free.
- **Production email to arbitrary recipients** currently requires Workers Paid. A
  Supabase/Postgres backend and optional operational services can also add charges.
- **A domain name** (like `yourchurch.org`) is another possible cost — usually
  about **$10–15 a year** — unless you already own one. If your church already has a
  domain, you can use it.
- The project has no per-page software fee, but hosting and third-party plans remain your
  responsibility. These statements are an August 2026 snapshot and are subject to change;
  review the pricing links above for current terms.

## Guided setup or manual reference

![Setup branches from local evaluation or deployment into D1-backed Website and Community presets or the Supabase-backed Full Church preset; production email is optional and Stripe starts in test mode](./images/diagrams/setup-paths-overview.png)

### Path A — Let an AI assistant do it (easiest)

If you have [Claude Code](https://claude.com/claude-code) or a similar AI coding assistant,
you can hand it this whole project and ask it to walk you through going live. The project is
written to be read by an AI: the guides explain every step, and the assistant can run the
commands for you and explain what each one does. A good first thing to say:

> "Read `docs/cloudflare-setup.md` and `docs/deploy.md`, then walk me through putting this
> church site online on Cloudflare. Ask me for anything you need (like my church's name and
> domain) one question at a time, and run the commands for me."

This is the recommended path if commands and terminals are not your comfort zone. The
[README's "Build it with an AI assistant"](../README.md#build-it-with-an-ai-assistant)
section has more example requests.

### Path B — Manual troubleshooting reference

You will use a terminal and copy-paste a handful of commands. You do not need to write any
code. Normally `npm run setup` performs these operations. Here is the underlying shape for
troubleshooting; the exact manual commands live in [`deploy.md`](./deploy.md).

1. **Make a free Cloudflare account** at
   [dash.cloudflare.com/sign-up](https://dash.cloudflare.com/sign-up). Just an email and a
   password.
2. **Install Node.js 26.14.0 or newer, then install the project** on your computer
   (`npm ci`) — this also installs
   `wrangler`, Cloudflare's command-line helper — and **sign in** once with
   `npx wrangler login`. A browser window confirms it is you.
3. **Follow the deployment guide's [manual database fork](./deploy.md#manual-database-fork).**
   D1 creates a D1 database and the shared R2 media bucket. Supabase creates **only** the
   R2 bucket on Cloudflare, then creates the Postgres project and Hyperdrive connection;
   do not create an unused D1 database for that path.
4. **Configure the selected database in `wrangler.jsonc`.** D1 uses the id printed by its
   create command. Supabase removes the sample D1 block and uses the Hyperdrive id. This
   file is safe to share — it holds no passwords.
5. **Create the tables** with the migration command for the selected database.
6. **Set the secret keys** (`SESSION_SECRET` and `NEWCOMER_RATE_LIMIT_SECRET`) — setup
   generates and stores strong random values without displaying either value. Supabase
   database URLs, Stripe credentials, and backup credentials are secrets too; none of them
   belongs in a file you share.
7. **For a local first try, use the terminal-only email log** (`EMAIL_DEV_LOG=1`, which
   guided Local setup writes to `.dev.vars`) to read your own sign-in link without sending
   email. A deployed test instead needs both an onboarded sender domain and a verified
   destination; production delivery also needs the plan described above.
8. **Publish** with `npm run deploy`. It prints a link you can open immediately.
9. **Point your own domain at it** (optional but nice). Setup has already bootstrapped the
   first administrator you selected.

Every one of these is spelled out, with the exact text to type, in
[`deploy.md`](./deploy.md).

**Stripe is Supabase-only and starts in test mode.** D1 does not support Giving,
paid Registration, or Stripe operations. If your selected Supabase features accept payments,
provide test credentials as one-shot inputs when you run setup:

```bash
CHURCH_SETUP_STRIPE_SECRET_KEY="sk_test_…" \
CHURCH_SETUP_STRIPE_WEBHOOK_SECRET="whsec_…" \
npm run setup
```

Setup stores the runtime secrets without printing them and writes `STRIPE_MODE=test`; this
setup input rejects live keys. Live mode is a separate opt-in (`STRIPE_MODE=live` plus
`STRIPE_LIVE_CONFIRMED=1`) described in the go-live checklist in
[`supabase-setup.md`](./supabase-setup.md#7-stripe-setup-and-go-live-giving-and-registration);
the site rejects any event whose mode does not match the configured mode. The Supabase
configuration also installs the five-minute recovery schedule; D1 installs no Stripe
schedule.

## After you are live

- **Changing your site** is one command: `npm run deploy`. Edit content in the admin area;
  redeploy only when you change the code or design.
- **Learning needs provider setup after infrastructure setup.** Enabling the module does not
  create a Google Classroom or Canvas connection. Follow
  [`deploy.md`'s Learning runbook](./deploy.md#learning-module-and-shared-credential-key-ring)
  for the credential key ring, exact callbacks/scopes, Pub/Sub or signed Live Events, split
  `15,45 * * * *` schedule, manual verification, retention, and disconnect cleanup. Doctor
  checks local configuration/schema readiness but cannot prove an external provider flow.
- **Keep control of your code and data.** Data lives in the Cloudflare D1 or Supabase
  account you select. Export it periodically; D1's optional nightly export is described in
  `deploy.md`, and Supabase needs the backup plan described in `supabase-setup.md`.
  [Practice restoring a backup](restore.md) before you rely on it, never on the live site. `npm run restore` is only
  for a D1 export or a supported PostgreSQL custom archive, with a new, empty target. For Supabase's own exports or
  managed backups, follow Supabase's restore procedure in a separate project and
  [compare the row counts](upgrade.md#2-back-up-before-staging-and-production). Restoring by hand has [known problems](upgrade.md#backups).
- **Operate it deliberately.** Read [`SECURITY.md`](../SECURITY.md), never share secret
  keys or commit `.dev.vars`, and keep up with dependency updates, backups, restore tests,
  and monitoring.

## If you get stuck

- The [full command walkthrough](./deploy.md) has a note on every step.
- Cloudflare's own docs are searchable at
  [developers.cloudflare.com](https://developers.cloudflare.com/).
- Or hand the error and this project to an AI assistant (Path A) and ask what to do next —
  that is often the fastest way through a snag.
