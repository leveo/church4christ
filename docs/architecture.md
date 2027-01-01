# Architecture

Church4Christ is a single **Astro** application rendered on the server and deployed as
one **Cloudflare Worker**. There is no separate application backend service. Public pages
render server-side HTML and do not ship a client framework; the authenticated admin page
builder is one deliberate client-only React exception. The Worker uses Cloudflare bindings
for D1 or Hyperdrive-to-Postgres, R2, Email, and scheduled work. This is a compact
architecture, but its deployment integration is Cloudflare-specific.

![How Church4Christ uses either D1 or Hyperdrive to Postgres, plus R2, email, and provider-specific schedules on Cloudflare](images/diagrams/architecture.svg)

## The request path

1. **A browser requests a page.** Cloudflare routes it to the Worker at the edge
   location nearest the visitor.
2. **Middleware runs first** (`src/middleware.ts`), on every request, in this order:
   - **Locale** — a bare `/` is content-negotiated from `Accept-Language` and redirected
     to `/en/…` or `/zh/…`; otherwise the locale is read from the leading path segment.
   - **Active theme** — the site's theme name is loaded from settings (cached per isolate)
     so the page renders in the right colors; a fresh/empty database falls back to the
     default theme rather than erroring.
   - **CSRF** — any non-`GET`/`HEAD`/`OPTIONS` request is rejected unless its `Origin`
     (or `Sec-Fetch-Site`) proves it is same-origin.
   - **Session** — the session cookie (a signed JWT) is verified and the person row is
     **reloaded from the database every request**, so a deactivation or a
     "sign out everywhere" takes effect on the very next page load.
   - **Campus context** — URL/cookie selection is validated against the signed-in person's
     campus membership, their role and grants are derived for that campus, and `locals.db`
     is wrapped so feature data and settings are campus-scoped. Only a master admin may use
     the unscoped all-campus context. See
     [`docs/features/multi-campus.md`](features/multi-campus.md).
   - **Route policy** — `src/lib/routePolicy.ts` classifies the path and enforces the
     required role. It **fails closed**: an unknown `/admin/*` path is denied, not
     allowed. Anonymous users hitting a protected page are redirected to sign in;
     signed-in users without the right role get a 403.
   - **Security headers** are applied to every response (`src/lib/securityHeaders.ts`).
3. **Astro renders** the matched page or API route (`src/pages/**`), reading data through
   the helpers in `src/lib/`.
4. **The response goes back** through the Worker to the browser, with `Cache-Control:
   no-store` on any page rendered for a signed-in user (public assets and media set their
   own caching).

These controls are security layers, not a guarantee. Optional Cloudflare Access can add
defense in depth around `/admin`, but it does not replace application review, dependency
updates, secret handling, backups, or monitoring.

## The pieces

| Layer | What it is | Where |
|---|---|---|
| **Worker entry** | `fetch` (Astro handler) + `scheduled` (cron dispatch) | `src/worker.ts` |
| **Middleware** | Auth, CSRF, route policy, locale, theme, headers | `src/middleware.ts` |
| **Campus boundary** | Campus selection, per-campus authority, modules/settings, and scoped SQL | `src/lib/campusDb.ts`, `src/lib/campusAuth.ts`, `src/lib/campusScope.ts` |
| **Pages & API** | Public site under `[locale]/`, admin under `/admin`, JSON under `/api` | `src/pages/**` |
| **Data helpers** | One module per domain (admin, plans, prayer, email, …) | `src/lib/*Db.ts` |
| **Database** | D1 or Supabase Postgres content, people, schedules, check-ins, revisions, logs | binding `DB` or `HYPERDRIVE` |
| **Object storage (R2)** | Uploaded media (`uploads/`) and, on the D1 profile only, nightly backups (`backups/`) | binding `MEDIA` |
| **Email** | Transactional mail through one choke point | binding `EMAIL` |

## Data: D1 or Supabase

Structured data lives in **D1** or **Supabase Postgres**, selected during setup. D1 is
reached through the `DB` binding; Supabase is reached through Hyperdrive. Schema changes
are SQL migration files under `migrations/` and `migrations-supabase/`. The application has
no automated D1↔Postgres data migration; changing backends requires a planned manual
export, transformation/migration, validation, and cutover. Translatable content uses
companion `*_i18n`
tables joined with a `COALESCE` fallback to the default language (see
[`docs/i18n.md`](i18n.md)), so adding a language never changes a table's shape.

Both backends also support multiple campuses in one shared database. Shared identities live
in `people`; operational rows, settings, modules, and permissions are partitioned by campus.
Only a master admin can request an unscoped all-campus view. See
[`docs/features/multi-campus.md`](features/multi-campus.md).

Editable content (bulletins, sermons, announcements, events, prayer sheets) is written
with a **full-snapshot revision** in the same `db.batch`, which is what powers the
one-click "restore an earlier version" throughout the admin area.

Service Attendance follows a deliberately aggregate data boundary: it stores one adult
count per service type and date, never an adult roster or identity. Optional child totals
are calculated from historical Children's check-ins through date-effective links. Groups'
per-person attendance remains a separate data model and authorization surface. See
[`docs/features/service-attendance.md`](features/service-attendance.md).

A sign-up whose confirmed address is already known waits for a decision of staff (`src/lib/signupReview.ts`). The row in
`identity_account_review_cases` carries that decision, who made it, and when. A volunteer application that came with the
sign-up also has an internal record in `identity_business_intents`. That record **stays at `review` for good**, also after the
decision: the database lets it go on only with a code from the mailbox, and a staff decision is no such proof. To see what
became of an application, read the case with the same `signup_operation_id` (`operation_id` in the case), not the record.

Activity Score computes explainable member and church-wide results live from bounded,
person-linked evidence. It stores only one scoring configuration, never calculated score
snapshots, and excludes sensitive or non-attributable sources. Its optional Learning bridge
reads only bounded, deduplicated assignment/quiz submission events; provider content, grades,
answers, files, comments, and lateness remain outside the scoring boundary. See
[`docs/features/activity-score.md`](features/activity-score.md).

## The database seam: D1 or Postgres

Every data-access helper talks to an **`AppDb`** interface rather than to D1 directly
(`src/lib/appDb.ts`). `AppDb` is deliberately shaped like Cloudflare's D1 binding —
`prepare(...).bind(...).first/all/run` plus `batch(...)` — so the **D1 binding satisfies it
structurally, with no adapter and no copy** (a compile-time check in `appDb.ts` fails
`astro check` if a future D1 type bump ever breaks that). That one seam lets the whole app
run on either of two databases:

- **Cloudflare D1** (the default) — the `DB` binding *is* the `AppDb`. Local D1 needs no
  external database account; deployed D1 uses the allowances and limits of the selected
  Cloudflare plan.
- **Postgres / Supabase** — `PgAdapter` (`src/lib/pgAdapter.ts`) implements the same
  interface over the `postgres.js` driver, reached through the Cloudflare **Hyperdrive**
  binding. It rewrites D1/SQLite `?` placeholders to Postgres `$n` on the way to the driver
  and runs a `batch` as one real transaction.

<!-- capabilities:start -->
| Key | English | 中文 | Required database |
|---|---|---|---|
| `bulletins` | Bulletins | 周报 | Either |
| `sermons` | Sermons | 讲道 | Either |
| `prayer-sheets` | Prayer Sheets | 祷告单 | Either |
| `prayer-wall` | Prayer Wall | 祷告墙 | Either |
| `events` | Events | 活动 | Either |
| `serve` | Volunteer Scheduling | 服事排班 | Either |
| `gifts` | Spiritual Gifts | 恩赐探索 | Either |
| `testimonies` | Testimonies | 见证 | Either |
| `articles` | Articles | 文章 | Either |
| `fellowships` | Fellowships | 团契 | Either |
| `groups` | Groups | 小组 | Either |
| `people` | People & Households | 会友与家庭 | Either |
| `children` | Children Check-in | 儿童报到 | Either |
| `attendance` | Service Attendance | 崇拜出席 | Either |
| `newcomers` | Newcomer Follow-up | 新朋友跟进 | Either |
| `activity-score` | Activity Score | 活跃度评分 | Either |
| `page-builder` | Page Builder | 页面编辑器 | Either |
| `portal` | Member Portal | 会友平台 | Either |
| `giving` | Giving | 奉献 | Supabase |
| `registration` | Registration | 活动报名 | Either |
| `learning` | Learning | 学习 | Either |
| `planning` | Service Planning | 服事流程 | Either |
| `event-logistics` | Event Logistics | 活动后勤 | Either |
| `pledges` | Pledges | 认献 | Either |
| `missions` | Missions | 宣教 | Either |
| `announcements` | Announcements | 公告通知 | Either |
<!-- capabilities:end -->

**Which backend runs** is the `DB_BACKEND` var: `getBackend` (`src/lib/dbProvider.ts`) reads
it and defaults only an unset/empty value to D1. The exact values `d1` and `supabase`
select their respective providers; any unknown non-empty value throws instead of silently
selecting a provider. `openDb` then returns a **per-request** `{ db, backend, end }` — on
D1 a zero-copy passthrough whose `end()` is a no-op; on Postgres a fresh postgres.js client
over Hyperdrive (Workers sockets are request-scoped, so the client is never cached across
requests) whose `end()` drains it after the response. The middleware opens this once per
request and hands the page `locals.db` and `locals.dbBackend` (`src/middleware.ts`); the
`scheduled` handler opens its own for the cron jobs that touch data.

**One module requires Postgres, and one needs it for payments.** `giving` is marked
`requiresBackend: 'supabase'` in `src/lib/modules.ts`, and `getEnabledModules` force-disables
any such module on a mismatched backend, so it stays off on D1 even when its
settings row says on. `registration` runs on both: free events work on D1, and D1
refuses a priced event because paid checkout needs Stripe on Postgres. `portal` runs on either backend; its
Registration-dependent parts are gated on `modules.has('registration')`. See [`docs/supabase-setup.md`](supabase-setup.md) and
[`docs/features/giving.md`](features/giving.md).

## Portability and operations

The code, SQL migrations, Markdown, and media formats provide useful control over the
application and its data. They do not remove switching work: deployment configuration,
bindings, scheduled jobs, email delivery, database behavior, and provider APIs would need
replacement or adaptation away from Cloudflare. D1↔Postgres moves are manual; keep current
exports and rehearse the migration or restore process before relying on it.

Managed services also do not remove application operations. A production owner still
needs a plan for dependency and security updates, scoped credentials, database and media
backups, restore drills, logs and alerting, capacity/plan limits, and incident response.

## Media & backups: Cloudflare R2

Uploaded images live in **R2** under the `uploads/` prefix and are served back only
through the `/media/[...key]` route, whose key validation restricts requests to `uploads/`.
The D1 backup job writes to the separate `backups/` prefix, which that route does not
serve. Uploads are restricted to a small allowlist of image types (no SVG) with a size cap;
see [`SECURITY.md`](../SECURITY.md). These are defense-in-depth controls, not a substitute
for private-bucket configuration, access review, or restore testing.

Local demo media uses the same path as real uploads. The generated image pack in
`seed/media/` contains WebP hero, event, ministry-cover, and profile-avatar images plus a
manifest of their content-addressed `uploads/...` keys. `npm run db:seed-media:local`
verifies those keys from the file bytes, writes the objects to local R2, registers them in
the `media` table, and refreshes the local D1 references. Because keys are content based,
the command is idempotent and can be rerun after `npm run db:seed:local`.

## Scheduled work: cron triggers

Cron expressions are written once, in `config/schedules.json`. The setup renderer generates
`wrangler.jsonc` from that file, the doctor compares a deployment's triggers with it, and
`src/lib/scheduledJobs.ts` registers the jobs that run on each schedule. The Worker's
`scheduled` handler (`src/worker.ts`) only dispatches. Generated configuration enables exactly
five triggers for either provider: four shared ones plus the D1 backup or the Supabase
payment recovery.

Jobs of one trigger run in the order listed, except that `attendance-email` and
`community-workflows` start together. A failing job does not stop the jobs after it, and the
run is then recorded as failed in Cloudflare. A job whose module is switched off stops after
reading the switches; "per campus" means it also obeys the switch of each record's campus.

| Cron | Configuration | Job | Module | What it does |
|---|---|---|---|---|
| `0 13 * * *` | D1 and Supabase | `serving-reminders` | `serve` | Daily serving reminders |
| `0 13 * * *` | D1 and Supabase | `event-reminders` | `registration`, per campus | Reminders for registration events, up to 40 per run |
| `0 13 * * *` | D1 and Supabase | `planning-reminders` | `planning`, per campus | Service Planning session reminders |
| `0 13 * * *` | D1 and Supabase | `confirmation-retries` | `registration`, per campus | Registration confirmations that did not send |
| `0 14 * * 4` | D1 and Supabase | `serving-digest` | `serve` | Weekly serving digest |
| `0 9 * * *` | D1 only | `database-backup` | - | Export D1 → `backups/YYYY-MM-DD.sql` in R2 |
| `0 * * * *` | D1 and Supabase | `attendance-email` | `groups` | Group-attendance tracker links |
| `0 * * * *` | D1 and Supabase | `community-workflows` | `groups`, per campus | Workflow enrollment, and task reminders when `WORKFLOW_EMAIL_ENABLED=1` |
| `0 * * * *` | D1 and Supabase | `planning-center-sync` | - | Queues and runs due Planning Center syncs; skips without credentials |
| `0 * * * *` | D1 and Supabase | `identity-recovery-notices` | - | Queued account-recovery notices |
| `0 * * * *` | D1 and Supabase | `identity-recovery-expiry` | - | Marks account-recovery requests that have ended as expired |
| `0 * * * *` | D1 and Supabase | `identity-continuation-expiry` | - | Clears abandoned sign-up continuations |
| `0 * * * *` | D1 and Supabase | `registration-bulk-email` | `registration`, per campus | Queued bulk email, up to 60 per run |
| `0 * * * *` | D1 and Supabase | `announcements` | `announcements`, per campus | Queued announcement emails and texts, up to 60 per run |
| `15,45 * * * *` | D1 and Supabase | `course-reconciliation` | `learning` | At `:45`, fairly reconciles one active mapped course |
| `15,45 * * * *` | D1 and Supabase | `canvas-cleanup` | `learning` | At `:15`, tries one durable Canvas token revocation |
| `15,45 * * * *` | D1 and Supabase | `classroom-registrations` | `learning` | At `:15`, Google Classroom registration cleanup and renewal |
| `*/5 * * * *` | Supabase only | `stripe-recovery` | - | Stripe webhook inbox and Checkout recovery; checks the Giving and Registration switches itself |
| `*/5 * * * *` | Supabase only | `giving-statements` | - | A bounded drain of the giving-statement outbox |

The backup **skips gracefully** (logs a line, no error) when its account/database/token
config is absent, so the demo deploy runs all its crons without backups configured. Otherwise
the outcome of each run goes to the site-wide `settings` table (`backup.last_success`,
`backup.last_failure`), where the admin dashboard and the doctor read it. See
`src/lib/backup.ts` and [`docs/deploy.md`](deploy.md) for enabling it.

## Design & internationalization

- **Design tokens** (`design/*.json`) compile into CSS variables and three themes — see
  [`docs/design-system.md`](design-system.md).
- **Thirteen interface languages** share one codebase; each site enables its own set — see [`docs/i18n.md`](i18n.md).

## Testing

The system has **extensive automated coverage across unit, Worker/D1, Postgres, and
end-to-end workflows**. The default `npm test` configuration separates four projects:
pure Node tests for filesystem, setup, and generation logic; installer proofs that run the
real setup CLI against clean copies of the repository; Workers tests running in workerd
with a live D1 binding; and `test/pg/**` tests running in Node against Postgres.
Database-dependent `pg` suites self-skip when `DATABASE_URL` is unset, while their
database-independent logic still runs. `npm run test:unit` runs only the Node and Workers
projects for a fast local loop.

The built-Worker suites are separate. `npm run test:e2e` exercises the D1 build
and then opens it in an installed Chrome (`npm run test:browser` runs only that part);
`npm run test:e2e:pg` uses `vitest.e2e.pg.config.ts` for the Supabase-backed smoke path and
**requires** `DATABASE_URL` (it fails before running if the variable is absent).
`scripts/smoke.sh` also boots the production build and checks routing, i18n, the health
probe, and security headers over HTTP. See [`CONTRIBUTING.md`](../CONTRIBUTING.md) for the
commands and the warning about using a disposable Postgres database.
