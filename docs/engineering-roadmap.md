# Engineering roadmap

This is the maintainers' backlog of engineering work: reliability, performance, hardcoded
values, extensibility, and build time. It is not a product roadmap, and nothing here is a
promise or a date. It comes from a full review of the codebase in December 2026 and lists
what that review found and has **not** been fixed yet. Work that shipped is recorded in
[`CHANGELOG.md`](../CHANGELOG.md), not here: delete an item from this file in the pull
request that resolves it.

Each item is marked with how well it is established:

- **Confirmed** — reproduced by a test or a measurement.
- **Read** — found by reading the code. Reproduce it with a failing test before fixing it;
  some of these will turn out to be wrong or already handled elsewhere.

File references were correct when written and drift over time. Search for the symbol if a
line number no longer matches.

## How to pick work from this list

1. Section 1 first. Those are defects a growing church will hit.
2. Prefer the items that remove a hand-kept list or a copy, because they make every later
   change cheaper.
3. Keep pull requests themed and small. Each of the changes that came out of this review
   was one theme, one changelog entry, and its own tests.
4. Changes to tenant isolation (`src/lib/campusScope.ts`), identity, and payments need a
   test that fails before the change. Do not rely on reading for those.

## Working through the list

The whole list is being worked through, under one rule: **a row is acted on only when it is
shown to improve the project.** A **Read** row gets a failing test or a measurement first.
If it does not reproduce, or the current behavior turns out to be deliberate, the row is
deleted or reworded with a note and no code changes.

Order: shared helpers and build time, then small fixes, then mechanical conversions split by
directory, then structural moves one at a time, then anything that needs a migration.

Rows that code alone cannot close:

| Row | Why it waits |
|---|---|
| `npm audit` advisories (section 1) | Fixed upstream only; the automatic fix downgrades Astro. |
| Delete the scoping oracle (section 8) | Deliberately kept until the optimized `scopeCampusSql` has shipped in a release. |
| Whether `db.batch()` counts as one query against the D1 Free cap (section 1, large batches) | Needs a measurement on a real Cloudflare account. |
| One deployment's identity is in the repository (section 3) | `astro.config.mjs` and `wrangler.jsonc` describe a live site and are fingerprinted by setup. The owner decides when and how they change. |
| Provider webhooks only see the default campus (section 1) | Needs a product decision: are provider connections campus data or site data? |
| `/respond/[token]` without a module check (section 1) | Gating it breaks links in emails already sent. A product decision. |
| Anonymous HTML is never cached at the edge (section 2) | A wrong cache key shows one campus's page to another. Needs an isolation test first and the owner's agreement to the trade-off. |

Rows that add a migration (the time zone and currency as settings, the `_en` / `_zh` column
pairs, the missing index) run on production data at the next deploy and cannot be taken back.
They are done last, one at a time, each with a forward migration in both migration trees.

## 1. Correctness and reliability

| Item | Status | Where |
|---|---|---|
| **Provider webhooks only see the default campus.** A Canvas or Google Classroom delivery is an anonymous request, so its database is scoped to the default campus. The delivery is matched against provider connections inside that scope, so a connection that belongs to another campus is never found. Decide whether provider connections are campus data or site data, and resolve the campus from the connection instead of from the request. | Read | `src/pages/api/learning/canvas/live-events.ts`, `src/pages/api/learning/google/pubsub.ts`, `src/middleware.ts` (`scopeDatabase`) |
| **A failed nightly backup is only a log line.** `runBackup` swallows every failure so the other scheduled jobs keep running, and an existing test requires that. Nothing alerts anyone. Record the last successful backup (a settings row or an R2 marker) and show its age on the admin dashboard and in the doctor. Related limits: one R2 upload stops at 5 GiB, and on the Workers Free plan the upload-in-parts path copies bytes in JavaScript and may exceed the CPU limit. None of this could be exercised against a real account. | Read | `src/lib/backup.ts`, `docs/deploy.md` |
| **The People export cannot be imported back unchanged for phone numbers.** The export puts an apostrophe before a phone number that starts with `+` (spreadsheet formula protection), and importing that file stores the apostrophe. | Read | `src/lib/peopleExport*.ts`, `src/lib/peopleImport.ts` |
| **The People export stops at 5,000 rows**, so the Planning Center converter's `--existing` option cannot cover a larger directory, and a large directory means dozens of upload files (200 rows each). A direct sign-in exporter and a multi-file upload queue are the next steps for large churches. | Read | `docs/planning-center-mcp.md`, `src/pages/admin/people/import/index.astro` |
| **Large batches may exceed the D1 Free per-invocation query cap.** Whether a `db.batch()` counts as one query or one per statement is not settled by Cloudflare's documentation. `saveEventForm` sends at least two statements per question, so a 150-question save is over 300 statements in one batch. Measure on a real account before relying on batching. | Read | `src/lib/regDb.ts` (`saveEventForm`) |
| **Limits that hold only because nothing calls the code.** `saveQuestions` (a `NOT IN` over a form's questions) and `upsertIdentityObservation` (a `NOT IN` over up to 100 candidates plus two more parameters) are called only by tests. Remove them, or fix their limits before giving them a caller. A forged check-in post with more than 99 child ids gets an error page. | Read | `src/lib/regDb.ts`, `src/lib/identityDb.ts`, `src/lib/checkinDb.ts` |
| **Recurring group events: old series and changed schedules.** A weekly event that started more than about 19 years ago reaches the generator's 1,000-date stop before today and gets no upcoming meetings. Changing an event's weekday or recurrence does not remove meetings already generated on the old dates. | Read | `src/lib/groupEventDb.ts` (`occurrenceDates`, `updateEvent`, `ensureOccurrences`) |
| **Three tables with a `campus_id` are neither scoped nor confirmed global.** `identity_business_intents`, `identity_business_intent_receipts`, `identity_otp_failure_claims`. The code that reads and updates them filters by campus, or by the single-use issuance token, in its own SQL, and intent ids are random UUIDs, so this is an unfinished classification rather than a known leak. Decide per table and remove them from the test's "not yet classified" list. | Read | `test/campusScopeCompleteness.test.ts`, `src/lib/campusScope.ts` |
| **Serving replies ignore the module switch.** `/respond/[token]` handles replies without a module check. Gating it would break links in emails already sent, so decide deliberately. | Read | `src/pages/respond/[token].astro` |
| **Custom page history is read-only.** Revisions of a custom page can be viewed, but `restoreRevision` does not support them, so there is no Restore button. | Confirmed | `src/lib/adminDb.ts` (`restoreRevision`), `src/pages/admin/revisions/[entity]/[id].astro` |
| **The dashboard links to history pages of switched-off modules.** Its recent-revisions table is not filtered by module, so a link can lead to a 404. | Read | `src/pages/admin/index.astro` |
| **The sign-in landing page falls back to English**, not to the site default, for a person with no saved language. | Read | `src/pages/auth/[token].astro` |
| **Two admin pages log a client's malformed post as a server error.** Community and Workflows answer it correctly but still write it to the error log through `communityActionError`. Some pages that read the post inside a broad `try` answer a bad body with 200 instead of 400. | Read | `src/pages/admin/community/index.astro`, `src/pages/admin/workflows/index.astro`, `test/node/formDataGuard.test.ts` |
| **A badly encoded continuation cookie is probably a 500.** `decodeURIComponent` runs outside any `try`. Reproduce before changing. | Read | `src/pages/api/identity/continuation/complete.ts` |
| **`npm audit` reports 5 moderate advisories** (`css-what` through `svgo` through Astro). The only automatic fix downgrades Astro; do not run `npm audit fix --force`. Re-check when Astro updates its dependency. | Confirmed | `package-lock.json` |

## 2. Work done on every request

The campus rewrite itself is cheap now. What remains is the number of queries.

| Item | Status | Where |
|---|---|---|
| **Fixed queries before a page does anything.** Middleware costs 1 query for an anonymous visitor and 3 for a campus member; the public layout costs 1. On a cold isolate, languages, modules and module windows are three reads that could be one. A page that rewrites to `/404` runs the middleware twice. Campus lookups are deliberately not cached, because they decide access. `test/e2e/queryCounts.e2e.test.ts` bounds the count per route. | Measured | `src/middleware.ts`, `src/lib/siteShell.ts` |
| **Calendar feeds and QR images still resolve session and campus** (1 query anonymous, 3 for a member) and never answer 304. Both need the campus, so they cannot skip it. `/healthz` still costs one campus query. | Measured | `src/middleware.ts` |
| **Calendar links may fail outside the default campus.** `/my/calendar` gives a link without a campus, and calendar apps send no cookie, so the person is looked up in the default campus. Found by reading; reproduce before changing. | Read | `src/pages/[locale]/my/calendar.astro`, `src/pages/cal/` |
| **Repeated queries remain inside some pages**: `/en/bulletin`, `/en/my/opportunities`, `/admin/navigation` (the menu is read three times), `/admin/campuses` and `/admin/registration`. | Read | the pages named |
| **Anonymous HTML is never cached at the edge.** Nothing sets `Cache-Control` for public pages or uses `caches.default`. A cache key must vary by campus (cookie and `?campus=`) and by date-based module windows, and must skip responses with a session cookie or a form token. | Read | `src/middleware.ts` |
| **Queries in loops.** Prayer wall (one query per request; `?all=1` is unbounded), the weekly digest (no cap; brand settings re-read per email), assignment notifications (about 7 per unconfirmed assignment), the planning calendar (up to 60 events × 3), Planning Center sync (about 8 per person), the groups admin list, the bulletin index, ticket types per event. | Read | `src/pages/admin/prayer-wall/index.astro`, `src/lib/digest.ts`, `src/lib/notify.ts`, `src/lib/planningCalendar.ts`, `src/lib/planningCenterSync.ts` |
| **Lists without a limit.** `listPeople` has no `LIMIT` and is used by the admin people page, the donor picker on every giving page view, and the campuses page. 72 tables in 54 files; only the Stripe events page paginates, and there is no shared pagination helper. Build the helper first, then convert the largest lists. | Read | `src/lib/adminDb.ts`, `src/lib/teamDb.ts`, `src/lib/prayerDb.ts`, `src/lib/groupDb.ts`, `src/lib/myDb.ts` |
| **Missing index and unindexable filters.** `group_attendance(member_id)` has no index (a forward migration in both `migrations/` and `migrations-supabase/`). Giving date filters wrap the column in `to_char(… AT TIME ZONE …)` and run three times per view. | Read | `src/lib/givingDb.ts` |

## 3. Values that should be configuration

| Item | Status | Where |
|---|---|---|
| **One deployment's identity is in the repository.** A real site URL in `astro.config.mjs`, and a sender address, origin and allow-list in `wrangler.jsonc`. `wrangler.jsonc` is fingerprinted by setup (`BASELINE_WRANGLER_SHA256` in `scripts/setup/index.mjs`), so changing it changes the baseline-import path: plan the two together. `config/wrangler.template.jsonc` is already clean. | Read | `astro.config.mjs`, `wrangler.jsonc`, `seed/dev-seed.sql` |
| **The product name as a runtime default.** Email sender name, calendar `PRODID` and feed title, eight export file names, the admin sidebar brand, a fallback origin. Use the site identity. Do **not** change the `church4christ:` idempotency prefix in `src/lib/stripe.ts`: existing Stripe requests depend on it. | Read | `src/lib/email.ts`, `src/lib/ical.ts`, `src/pages/cal/[token].ics.ts`, `src/layouts/Admin.astro`, `src/lib/workflowReminders.ts` |
| **The time zone is one constant, not a setting.** Every module now imports `CHURCH_TZ`, so the next step is small: read it from site settings. Onboarding already collects a time zone and does not apply it. | Read | `src/lib/dates.ts` |
| **Currency is `'usd'` in 16 places across 8 files** although `src/lib/money.ts` exists. | Read | `src/lib/money.ts` |
| **Cron expressions are written in six places** that must agree: the Worker, `wrangler.jsonc`, the setup renderer, the doctor check (which parses the Worker's source), tests and docs. See the job registry in section 4. | Read | `src/worker.ts`, `scripts/setup/render-wrangler.mjs`, `scripts/setup/checks/config.mjs` |
| **The database backend type is declared three times**, two helpers default an optional backend to D1, and about 25 scattered checks decide whether paid features are available. One capability helper should answer that. | Read | `src/lib/appDb.ts`, `src/env.d.ts`, `src/lib/teamDb.ts`, `src/lib/regDb.ts` |
| **Provider URLs repeated** three or four times each (Classroom, Drive, Forms, the privacy-enhanced video host, one JWKS endpoint). | Read | `src/lib/learning*.ts` |

## 4. Making the next module cheap to add

The Service Planning module touched 34 files. These are the reasons, in the order that
pays back fastest.

| Item | Status | Where |
|---|---|---|
| **Admin routes are declared in five hand-kept places.** The catalog, the area map, the route-class lists, the sidebar and the navigation list. `test/node/adminRoutes.test.ts` now fails when the first three disagree with the real pages; the sidebar and navigation list are not covered. The real fix is to declare admin routes once in the catalog and derive the rest. | Confirmed (the guard found four unlisted routes and two dead ones) | `config/capabilities.json`, `src/lib/adminAreas.ts`, `src/lib/routePolicy.ts`, `src/layouts/Admin.astro`, `src/lib/adminNavigation.ts` |
| **Seven ways to ask "may this person do this".** `hasAreaAccess` (105 calls), `isSuperAdmin`, `leaderTeamIds`, `isAdmin`, `isEditor`, `finance === 1`, and per-module role helpers, plus 183 `modules.has` checks. Introduce one `can(user, action, context)` with a permission-matrix test, and migrate module by module. | Read | `src/lib/adminAreas.ts`, `src/lib/routePolicy.ts` |
| **Scheduled work is a hand-written switch.** Six cron cases, `try/finally` nested five deep, about ten jobs that each re-check their module. A registry of `{ id, cron, module, campusAware, run }` would also remove the duplicated cron strings; the doctor check that parses `src/worker.ts` must be rewritten with it. Leave `src/middleware.ts` alone: only about 35 of its lines are feature-specific. | Read | `src/worker.ts` |
| **Layering is by convention.** 22 of 215 page files run SQL directly, and some library modules import "upwards" (validation imports modules and checkout; identity continuation imports giving, registration, newcomers and groups; giving and registration import each other). Add an import-boundary test with an allow-list of today's exceptions so the list can only shrink. | Read | `src/pages/**`, `src/lib/validate.ts`, `src/lib/identityBusinessContinuation*.ts` |
| **`src/lib` is flat: 259 files.** Learning (26 files), registration (37) and giving with Stripe (22) are the largest clusters. Move toward `core/`, `platform/`, `access/` and `modules/<key>/` behind the boundary test, starting with learning and registration. | Read | `src/lib/` |
| **Two files carry too much.** `regDb.ts` (2,900 lines, 54 exports, 85 importers) and `adminDb.ts` (1,580 lines, eight content types). Split each behind a facade that re-exports the same names, so importers do not change in the same pull request. | Read | `src/lib/regDb.ts`, `src/lib/adminDb.ts` |
| **Catalog fields nothing reads** (`readinessChecks`, `seedProfiles`), and tests that pin the exact module list and counts. | Read | `src/lib/capabilityCatalog.ts`, `test/modules.test.ts`, `test/node/setup/capability-catalog.test.ts` |

## 5. Pages, forms and components

| Item | Status | Where |
|---|---|---|
| **Page guards are copied.** 47 one-line guards express eight policies in twelve spellings; 35 admin pages repeat the same four-line block; 72 of 83 localized pages repeat the same five-line locale check; 36 pages repeat a module check the middleware already makes. Add `src/lib/pageGuard.ts` (`adminPage(locals, allow)`, `routeLocale(Astro)`) and convert a few pages at a time. | Read | `src/pages/admin/**`, `src/pages/[locale]/**` |
| **83 pages handle their own POST inline** (about 3,200 lines), with two spellings of the action field (`action`, `_action`) and three ways to report an error. Move handlers into `src/lib/*Actions.ts`, following `runRegAdminAction`. The largest: the person page (13 actions), group management, the ministries console, the profile page, identity merge. | Read | `src/lib/regAdminPage.ts` (the pattern to copy) |
| **28 inline `onsubmit="return confirm(…)"` handlers** beside 16 uses of the shared `data-confirm`. Inline handlers also block a strict Content-Security-Policy. | Read | `src/lib/confirm-client.ts` |
| **The print-button listener is written nine times.** | Read | `src/layouts/PrintSheet.astro` |
| **Four shared UI components for 250 templates.** Label + input + error is hand-written 521 times (12 set `aria-invalid`); 147 single-button POST forms; 197 flash banners; 150 empty states in 35 class strings; 72 tables. Build `Field`, `PostButton`, `Notice`, `EmptyState`, `DataTable` under `src/components/ui/`. | Read | `src/components/ui/` |
| **JSON endpoints disagree.** Five local JSON helpers with three signatures; `invalid_request` and `bad_request` both in use; 403 as text in some places and JSON in others. `src/lib/http.ts` holds only the shared response headers today; add the JSON helpers there, reproducing today's responses, then converge. | Read | `src/pages/api/**` |
| **Very large pages.** The import mapping page (1,012 lines, with a 690-line client script that repeats helpers from the import page), the person page (1,019), group management (775), the profile page (630, with a household panel duplicated from another page). | Read | `src/pages/admin/people/import/map/index.astro` |

## 6. Languages

Loading is sound: English and Chinese are bundled, the other ten are loaded on demand.

| Item | Status | Where |
|---|---|---|
| **No bundle budget.** A static import of one more dictionary would pass the production bundle check and add hundreds of kilobytes to every request's startup. Add a size and chunk assertion. | Read | `scripts/check-production-bundle.mjs`, `src/lib/i18n.ts` |
| **One new string touches 12 files** (22 when it is catalog copy), with no tool to fan a key out and no detection of keys nothing uses. `en.ts` has about 4,300 flat keys. | Read | `src/i18n/` |
| **English text outside the dictionaries**: the community and workflows admin pages, the workflow tasks component, and a few strings on the SMS settings and registration pages. | Read | `src/pages/admin/community/index.astro`, `src/pages/admin/workflows/index.astro`, `src/components/community/WorkflowTasks.astro` |
| **`_en` / `_zh` column pairs** remain in 49 files (723 identifier occurrences) although generic `*_i18n` tables exist. A site with another default language cannot store planning or ministry text properly. Migrate area by area with new forward migrations in both migration trees. | Read | `src/lib/planningDb.ts`, `src/lib/validate.ts`, `src/lib/ministryDb.ts` |

## 7. Two database backends

SQL is written once in the SQLite dialect and adapted for Postgres; only seven real dialect
branches exist. The risks are in keeping the two schemas and test suites honest.

| Item | Status | Where |
|---|---|---|
| **The schema parity test skips `CHECK` constraints** (835 on D1, 821 on Postgres), and its exception lists go stale: `event_admins` is still listed as Postgres-only although D1 has had it since migration 0050. | Read | `test/pg/schema.test.ts`, `test/pg/schemaParity.ts`, `src/lib/campusScope.ts` (`POSTGRES_ONLY_CAMPUS_SCOPED_TABLES`) |
| **Migration numbering diverged at 0039.** Add a check that a new migration's `twin:` header names a file that exists in the other tree. | Read | `migrations/`, `migrations-supabase/` |
| **Postgres coverage is uneven.** Nine registration suites share their cases across both backends; 28 other pairs are separate files with far fewer Postgres cases (check-in 26 against 3, newcomer mutations 41 against 17, people import 37 against 11). Share cases the way `test/shared/*Cases.ts` does. | Read | `test/shared/`, `test/pg/` |
| **Three modules still classify constraint errors by matching text.** Unique violations have one helper (`isUniqueViolation`). The newcomer and service-attendance mutations each keep a wider "any constraint failed" test that mixes Postgres codes, SQLite messages and trigger names, and Stripe checkout checks Postgres code 23505 directly. Give `src/lib/dbErrors.ts` a foreign-key and a check-constraint test and build these on it. | Read | `src/lib/dbErrors.ts`, `src/lib/newcomerDb.ts`, `src/lib/serviceAttendanceDb.ts`, `src/lib/stripeCheckoutRequests.ts` |
| **65 Postgres suites each drop the schema and apply every migration.** A `setupPgSuite()` helper would remove the repetition, and creating each worker's database from a migrated template database would remove most of the remaining Postgres job time. On SQLite the cost was the history's `ALTER TABLE` statements, not round trips, and creating the finished schema directly removed it (`test/schemaSnapshot.ts`); the same may hold for Postgres. | Read | `test/pg/helpers.ts` |

## 8. Tests and build time

Continuous integration is six parallel jobs behind one required check. Three runs on the
pull request that introduced it took 6.1, 3.8 and 5.3 minutes of wall-clock time, down from
21–37 minutes in one serial job; the pushes to `main` that followed took between 4.6 and
5.4 minutes. The slowest jobs were the unit tests (about 5 minutes) and
the two longest installer proofs (4–5 minutes each). If a run takes much longer than that,
compare job times against these before changing anything.

| Item | Status | Where |
|---|---|---|
| **The installer starts 28 Wrangler processes for a fresh site, 112 with demo data.** Demo media alone accounts for 79 (one upload plus three verification commands per file); module initialisation for 11; the doctor for 5, including a `--help` probe whose answer is always the same. Batching the reads brings a fresh run from 28 to about 15. Running local D1 and R2 in-process through Wrangler's platform proxy would bring it to 2–3 and shorten both setup for people and the slowest CI jobs. Tests pin the current command shapes and must move with it. | Read | `scripts/setup/media.mjs`, `scripts/setup/apply.mjs`, `scripts/setup/checks/database.mjs`, `test/node/setup/setup-providers.test.ts` |
| **About 40 test files assert on source text** rather than behavior (about 250 tests). Roughly 12 are real guards, 10 could become behavioral tests, and 18 only detect change — including every `*-docs.test.ts`, which also pin changelog prose. They make refactors expensive without catching defects. Convert or delete the change detectors when touching their area. | Read | `test/node/setup/`, `test/*Ui.test.ts` |
| **`INSERT INTO people` is written 363 times across 143 test files** in at least four column shapes. A `seedPerson()` factory would absorb the next schema change. | Read | `test/` |
| **Delete the scoping oracle after the next release.** `test/fixtures/campusScopeReference.ts` is a copy of the previous `scopeCampusSql`, kept only to prove the optimized version returns the same bytes. Once that has shipped, remove it and `test/node/campusScopeEquivalence.test.ts`. Keep `test/fixtures/campusSqlCorpus.ts`: `test/node/campusScopeCoverage.test.ts` uses it to prove that no statement in `src/` is rejected by scoping. | Confirmed | `test/fixtures/`, `test/node/campusScopeEquivalence.test.ts` |
| **Every Postgres suite replays all migrations before it starts.** The replay runs in a child process in `beforeAll`, once per file, on parallel workers. It crossed Vitest's 10-second default once on CI and failed two files that never ran a test, so the `pg` project now allows 60 seconds. That tolerates the cost; the template-database idea in section 7 would remove it. | Confirmed | `vitest.config.ts`, `test/pg/helpers.ts` |
