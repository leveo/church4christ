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
| **Limits of the nightly backup that were never exercised on a real account.** One R2 upload stops at 5 GiB, and on the Workers Free plan the upload-in-parts path copies bytes in JavaScript and may exceed the CPU limit. Backup warnings appear only on the dashboard and in the doctor; nobody is emailed. Removing a backup credential also removes the notice, so backups that stop that way are still silent. | Read | `src/lib/backup.ts`, `src/lib/backupStatus.mjs`, `docs/deploy.md` |
| **The Planning Center converter skips people whose email starts with `+`, `=`, `-` or `@`** as `email_invalid`, although the import now accepts such addresses. | Read | `scripts/planning-center/convert.mjs` |
| **The People export stops at 5,000 rows**, so the Planning Center converter's `--existing` option cannot cover a larger directory, and a large directory means dozens of upload files (200 rows each). A direct sign-in exporter and a multi-file upload queue are the next steps for large churches. | Read | `docs/planning-center-mcp.md`, `src/pages/admin/people/import/index.astro` |
| **Large batches may exceed the D1 Free per-invocation query cap.** Whether a `db.batch()` counts as one query or one per statement is not settled by Cloudflare's documentation. `saveEventForm` sends at least two statements per question, so a 150-question save is over 300 statements in one batch. Measure on a real account before relying on batching. | Read | `src/lib/regDb.ts` (`saveEventForm`) |
| **Limits that hold only because nothing calls the code.** `saveQuestions` (a `NOT IN` over a form's questions) and `upsertIdentityObservation` (a `NOT IN` over up to 100 candidates plus two more parameters) are called only by tests. Remove them, or fix their limits before giving them a caller. A forged check-in post with more than 99 child ids gets an error page. | Read | `src/lib/regDb.ts`, `src/lib/identityDb.ts`, `src/lib/checkinDb.ts` |
| **Recurring group events: old series and changed schedules.** A weekly event that started more than about 19 years ago reaches the generator's 1,000-date stop before today and gets no upcoming meetings. Changing an event's weekday or recurrence does not remove meetings already generated on the old dates. | Read | `src/lib/groupEventDb.ts` (`occurrenceDates`, `updateEvent`, `ensureOccurrences`) |
| **A signup in one campus can send another campus's signup with the same email to review.** The duplicate check compares emails site-wide; a repeat attempt within one campus does the same. Decide whether that is intended before changing it. | Read | `src/lib/identityBusinessIntent.ts` |
| **Follow-ups to the concurrent sign-up fix.** Three collisions in a row on one sign-up still end in "invalid". The recovery-approval guard (migration 0032) has the same stale-key check and was not tested. In `completeRegistrationContinuation`, any database error on a full event returns "invalid" even with the waitlist on. Limiting the PostgreSQL key trigger to `INSERT OR UPDATE OF email, display_name`, as D1 does, would remove most stale keys at the source (forward migration). | Read | `src/lib/identityAccount.ts`, `src/lib/identityBusinessContinuation.ts`, `migrations-supabase/` |
| **Serving replies ignore the module switch.** `/respond/[token]` handles replies without a module check. Gating it would break links in emails already sent, so decide deliberately. | Read | `src/pages/respond/[token].astro` |
| **Custom page history is read-only.** Revisions of a custom page can be viewed, but `restoreRevision` does not support them, so there is no Restore button. | Confirmed | `src/lib/adminDb.ts` (`restoreRevision`), `src/pages/admin/revisions/[entity]/[id].astro` |
| **The dashboard links to history pages of switched-off modules.** Its recent-revisions table is not filtered by module, so a link can lead to a 404. | Read | `src/pages/admin/index.astro` |
| **Five token pages fall back to English**, not to the site default, for a person with no saved language: `/email-change/[token]`, `/attendance/[token]`, `/attendance/o/[id]`, `/respond/[token]` and `/signout`. The sign-in landing page was fixed with `userLocale`; do the same here after reproducing. | Read | the pages named, `src/lib/tokenPagePresentation.ts` |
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
| **The product name shows where the church's name is known.** Email sender and identity email subjects, calendar feed title, admin brand and tab titles, serving invitation, token pages. A product decision per surface; literal defaults already read `PRODUCT_NAME`. Keep identifiers (Stripe keys, export file names, `PRODID`) as they are. The identity email subjects are the ones members see first. | Read | `src/lib/identityNotify.ts`, `src/lib/notify.ts`, `src/lib/email.ts`, `src/layouts/Admin.astro` |
| **The time zone is one constant, not a setting.** Every module now imports `CHURCH_TZ`, so the next step is small: read it from site settings. Onboarding already collects a time zone and does not apply it. | Read | `src/lib/dates.ts` |
| **A comment in `wrangler.jsonc` still points at `src/worker.ts`.** It says to keep the cron strings in step with "the switch in src/worker.ts"; they come from `config/schedules.json` now. Setup fingerprints this file, so change the comment together with the deployment identity row below. | Read | `wrangler.jsonc:8` |

## 4. Making the next module cheap to add

The Service Planning module touched 34 files. These are the reasons, in the order that
pays back fastest.

| Item | Status | Where |
|---|---|---|
| **Admin routes are declared in five hand-kept places.** The catalog, the area map, the route-class lists, the sidebar and the navigation list. `test/node/adminRoutes.test.ts` now fails when the first three disagree with the real pages; the sidebar and navigation list are not covered. The real fix is to declare admin routes once in the catalog and derive the rest. | Confirmed (the guard found four unlisted routes and two dead ones) | `config/capabilities.json`, `src/lib/adminAreas.ts`, `src/lib/routePolicy.ts`, `src/layouts/Admin.astro`, `src/lib/adminNavigation.ts` |
| **Seven ways to ask "may this person do this".** `hasAreaAccess` (105 calls), `isSuperAdmin`, `leaderTeamIds`, `isAdmin`, `isEditor`, `finance === 1`, and per-module role helpers, plus 183 `modules.has` checks. Introduce one `can(user, action, context)` with a permission-matrix test, and migrate module by module. | Read | `src/lib/adminAreas.ts`, `src/lib/routePolicy.ts` |
| **Two hourly jobs start together.** Attendance email and community workflows run as one step. When one fails, the next step starts while the other may still be running, and on Supabase the shared client can close under it. | Read | `src/lib/scheduledJobs.ts` (`hourly`) |
| **The giving-statement drain does not check the Giving switch**, so statements already queued still go out after Giving is turned off. Decide whether that is intended. | Read | `src/lib/givingStatements.ts` (`runStatementDrain`) |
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
| **One new string touches 12 files** (22 when it is catalog copy), with no tool to fan a key out and no detection of keys nothing uses. `en.ts` has about 4,300 flat keys. | Read | `src/i18n/` |
| **English text outside the dictionaries**: the community and workflows admin pages, the workflow tasks component, and a few strings on the SMS settings and registration pages. | Read | `src/pages/admin/community/index.astro`, `src/pages/admin/workflows/index.astro`, `src/components/community/WorkflowTasks.astro` |
| **`_en` / `_zh` column pairs** remain in 49 files (723 identifier occurrences) although generic `*_i18n` tables exist. A site with another default language cannot store planning or ministry text properly. Migrate area by area with new forward migrations in both migration trees. | Read | `src/lib/planningDb.ts`, `src/lib/validate.ts`, `src/lib/ministryDb.ts` |

## 7. Two database backends

SQL is written once in the SQLite dialect and adapted for Postgres; only seven real dialect
branches exist. The risks are in keeping the two schemas and test suites honest.

| Item | Status | Where |
|---|---|---|
| **Some `CHECK` constraints differ between the backends.** `DIFFERENT_CHECKS` lists each one: D1 accepts looser hashes, keys and timestamps in the merge and onboarding tables, Planning Center limits count characters on D1 and bytes on Postgres, and Postgres refuses more control characters. Decide which side is right, then close each with a forward migration pair and remove its entry. | Confirmed | `test/pg/checkDifferences.ts` |
| **Postgres coverage is uneven.** Nine registration suites share their cases across both backends; 28 other pairs are separate files with far fewer Postgres cases (check-in 26 against 3, newcomer mutations 41 against 17, people import 37 against 11). Share cases the way `test/shared/*Cases.ts` does. | Read | `test/shared/`, `test/pg/` |
| **`identityDb.ts` still classifies two errors by their text.** Move them to the helpers in `src/lib/dbErrors.ts`, pinning the current behaviour first as the other three modules did. | Read | `src/lib/identityDb.ts:158,187` |
| **PostgreSQL 18 may report `ON DELETE RESTRICT` with code 23001**, which `isForeignKeyViolation` does not match. Check when the supported Postgres version moves. | Read | `src/lib/dbErrors.ts` |
| **65 Postgres suites each drop the schema and apply every migration.** A `setupPgSuite()` helper would remove the repetition, and creating each worker's database from a migrated template database would remove most of the remaining Postgres job time. On SQLite the cost was the history's `ALTER TABLE` statements, not round trips, and creating the finished schema directly removed it (`test/schemaSnapshot.ts`); the same may hold for Postgres. | Read | `test/pg/helpers.ts` |

## 8. Tests and build time

Continuous integration is nine parallel jobs behind one required check. Before they were
split, one serial job took 21–37 minutes. The eight most recent pushes to `main` took
between 3.7 and 5.5 minutes of wall-clock time. In the latest of them the slowest jobs were
the two longest installer proofs (3.6 and 3.7 minutes), the end-to-end tests (2.9), the
Postgres tests (2.9) and the unit tests (2.6, down from about 5 since the Workers tests
create the finished schema directly). If a run takes much longer than that, compare job
times against these before changing anything.

| Item | Status | Where |
|---|---|---|
| **The installer starts 28 Wrangler processes for a fresh site, 112 with demo data.** Demo media alone accounts for 79 (one upload plus three verification commands per file); module initialisation for 11; the doctor for 5, including a `--help` probe whose answer is always the same. Batching the reads brings a fresh run from 28 to about 15. Running local D1 and R2 in-process through Wrangler's platform proxy would bring it to 2–3 and shorten both setup for people and the slowest CI jobs. Tests pin the current command shapes and must move with it. | Read | `scripts/setup/media.mjs`, `scripts/setup/apply.mjs`, `scripts/setup/checks/database.mjs`, `test/node/setup/setup-providers.test.ts` |
| **About 40 test files assert on source text** rather than behavior (about 250 tests). Roughly 12 are real guards, 10 could become behavioral tests, and 18 only detect change — including every `*-docs.test.ts`, which also pin changelog prose. They make refactors expensive without catching defects. Convert or delete the change detectors when touching their area. | Read | `test/node/setup/`, `test/*Ui.test.ts` |
| **`INSERT INTO people` is written 363 times across 143 test files** in at least four column shapes. A `seedPerson()` factory would absorb the next schema change. | Read | `test/` |
| **Delete the scoping oracle after the next release.** `test/fixtures/campusScopeReference.ts` is a copy of the previous `scopeCampusSql`, kept only to prove the optimized version returns the same bytes. Once that has shipped, remove it and `test/node/campusScopeEquivalence.test.ts`. Keep `test/fixtures/campusSqlCorpus.ts`: `test/node/campusScopeCoverage.test.ts` uses it to prove that no statement in `src/` is rejected by scoping. | Confirmed | `test/fixtures/`, `test/node/campusScopeEquivalence.test.ts` |
| **Native Windows is tested only on a workstation.** No CI job runs on Windows, so the `node` and `installer` projects can regress there unnoticed; a Windows runner for those two would catch it. A deploy from native Windows was only ever run against a stand-in for Wrangler, and the Postgres installer proof (`clean-room-pg`) has not run on Windows. | Read | `.github/workflows/ci.yml`, `test/setup/` |
| **Windows leftovers in setup.** `.dev.vars` has no `0600` protection on Windows; a doctor warning when other accounts can read it is cheaper than resetting its access rules after every write. The path-length check covers local D1 files, not R2 files. Large D1 batches travel on the command line (the longest seen was 14,060 of 32,767 characters) and would need a file beyond that. `scripts/release/rehearse-upgrade.mjs` still needs the `sqlite3` command. | Read | `scripts/setup/secrets.mjs`, `scripts/setup/persistence.mjs` (`assertLocalD1PathFits`), `scripts/setup/providers/d1.mjs` (`executeStatements`), `scripts/release/rehearse-upgrade.mjs` |
| **Every Postgres suite replays all migrations before it starts.** The replay runs in a child process in `beforeAll`, once per file, on parallel workers. It crossed Vitest's 10-second default once on CI and failed two files that never ran a test, so the `pg` project now allows 60 seconds. That tolerates the cost; the template-database idea in section 7 would remove it. | Confirmed | `vitest.config.ts`, `test/pg/helpers.ts` |
