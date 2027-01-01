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
| Cloudflare limits on a deployed site (section 1) | The documentation now settles how a batch is counted. CPU time, batch duration and memory need a measurement on a real Cloudflare account. |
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
| **A very large class does not fit in one synchronization.** A school year fits (see the limits in `docs/features/learning.md`), but a class of 230 with more than about 35 linked participants and 60 assignments does not. Reading a course over several runs would remove the limit; it needs somewhere to keep the position and the partial result, so a migration. | Read | `src/lib/learningSync.ts` (`submissionReads`), `src/lib/learningSyncOrchestration.ts` |
| **Canvas modules and work for some students are not shown.** The Canvas module list does not say whether a module is open to some students only, and work given to some students is left out for everybody. Showing either needs a stored audience for each item, so a migration, and for Canvas one more request per module. | Read | `src/lib/learningCanvasProvider.ts` (`readActivity`), `src/lib/learningGoogleProvider.ts` |
| **Program names are limited by bytes.** The database allows 200 bytes, so a Chinese, Japanese, Korean or Hindi name stops at about 66 characters although the field accepts 100. A longer name is refused with a message. Allowing 100 characters in every language needs a forward migration of the `CHECK` in both trees. | Confirmed | `migrations/0017_learning.sql`, `src/lib/learningStaffDb.ts` (`learningProgramName`) |
| **The Learning screens were tested only against stand-ins.** Authorization, the participant list and the optional email permission have not been exercised with a real Google Classroom or Canvas account. Whether Classroom shares names with the roster permission alone is unconfirmed; the page shows the account ID when it does not. | Read | `src/lib/learningRoster.ts`, `test/support/fakeClassroom.ts` |
| **Limits of the nightly backup that were never exercised on a real account.** One R2 upload stops at 5 GiB, and on the Workers Free plan the upload-in-parts path copies bytes in JavaScript and may exceed the CPU limit. Backup warnings appear only on the dashboard and in the doctor; nobody is emailed. Removing a backup credential also removes the notice, so backups that stop that way are still silent. | Read | `src/lib/backup.ts`, `src/lib/backupStatus.mjs`, `docs/deploy.md` |
| **Large directories: what is left after the 30,000-row export.** The pastoral notes export fails once the directory holds more than 5,000 people, even with few notes: its ordering projection reads every person and stops there, and the notes limit itself is fixed by a `CHECK` in migration 0011. An export over the limit shows the generic "Repair required" page with zero counts instead of saying the directory is too large. Each single-part download rebuilds the whole export. 20,000 people is still about 100 files to review one by one; one approval for all of them would be the owner's decision. A direct sign-in exporter for Planning Center is not started. | Read | `src/lib/peopleExportDb.ts`, `src/lib/pastoralNotesExport.ts`, `src/pages/admin/people/export.astro`, `docs/planning-center-mcp.md` |
| **Cloudflare limits are taken from its documentation, not measured on a deployed site.** The D1 limits page now says a `db.batch()` call counts as one query against the per-invocation cap, so `saveEventForm` (over 300 statements for 150 questions) and a full People import (1,100) are one query each. Not measured: CPU time on Workers Free (10 ms) for a full import file, the 30-second limit for a whole batch, and memory for a 30,000-row export (about 78 MB locally, of a Worker's 128 MB; two at once could pass it). | Read | `src/lib/regDb.ts` (`saveEventForm`), `src/lib/peopleExport.ts`, `docs/deploy.md` |
| **Two functions are called only by tests, and have limits no caller has met.** `saveQuestions` (a `NOT IN` over a form's questions) and `upsertIdentityObservation` (a `NOT IN` over up to 100 candidates plus two more parameters). Tests use both as setup, `saveQuestions` in about 35 places, so removing them means moving those tests to `saveEventForm` first. Fix their limits before giving either a caller in `src/`. | Read | `src/lib/regDb.ts`, `src/lib/identityDb.ts`, `test/shared/regCoreCases.ts` |
| **Recurring group events: old series and changed schedules.** A weekly event that started more than about 19 years ago reaches the generator's 1,000-date stop before today and gets no upcoming meetings. Changing an event's weekday or recurrence does not remove meetings already generated on the old dates. | Read | `src/lib/groupEventDb.ts` (`occurrenceDates`, `updateEvent`, `ensureOccurrences`) |
| **A signup in one campus can send another campus's signup with the same email to review.** The check compares emails site-wide, so this happens once the other campus's signup has created the account. Decide whether that is intended before changing it. | Confirmed | `src/lib/identityAccount.ts` (`refusedSignup`) |
| **Follow-ups to the concurrent sign-up fix.** Three collisions in a row on one contact change still end in "invalid"; a sign-up asks for the same code again. The recovery-approval guard (migration 0032) has the same stale-key check and was not tested. In `completeRegistrationContinuation`, any database error on a full event returns "invalid" even with the waitlist on. Limiting the PostgreSQL key trigger to `INSERT OR UPDATE OF email, display_name`, as D1 does, would remove most stale keys at the source (forward migration). | Read | `src/lib/identityAccount.ts`, `src/lib/identityBusinessContinuation.ts`, `migrations-supabase/` |
| **Serving replies ignore the module switch.** `/respond/[token]` handles replies without a module check. Gating it would break links in emails already sent, so decide deliberately. | Read | `src/pages/respond/[token].astro` |
| **Custom page history is read-only.** Revisions of a custom page can be viewed, but `restoreRevision` does not support them, so there is no Restore button. | Confirmed | `src/lib/adminDb.ts` (`restoreRevision`), `src/pages/admin/revisions/[entity]/[id].astro` |
| **Community and Workflows answer a post that is not a form with 200.** They show the page with "Save failed"; the other pages that were checked answer 400. `community.e2e.test.ts` expects the 200. Decide whether to align them. | Confirmed | `src/pages/admin/community/index.astro`, `src/pages/admin/workflows/index.astro`, `test/e2e/community.e2e.test.ts` |
| **`npm audit` reports 5 moderate advisories** (`css-what` through `svgo` through Astro). The only automatic fix downgrades Astro; do not run `npm audit fix --force`. Re-check when Astro updates its dependency. | Confirmed | `package-lock.json` |

## 2. Work done on every request

The campus rewrite itself is cheap now. What remains is the number of queries.

| Item | Status | Where |
|---|---|---|
| **Fixed queries before a page does anything.** Middleware costs 1 query for an anonymous visitor and 3 for a campus member; the public layout costs 1. On a cold isolate, languages, modules and module windows are three reads that could be one. A page that rewrites to `/404` runs the middleware twice. Campus lookups are deliberately not cached, because they decide access. `test/e2e/queryCounts.e2e.test.ts` bounds the count per route. | Measured | `src/middleware.ts`, `src/lib/siteShell.ts` |
| **Calendar feeds and QR images still resolve session and campus** (1 query anonymous, 3 for a member) and never answer 304. Both need the campus, so they cannot skip it. `/healthz` still costs one campus query. | Measured | `src/middleware.ts` |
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
| **Inline scripts still stand in the way of a strict Content-Security-Policy.** No form has an inline `onsubmit` any more, but three inline handlers remain (`onclick` on the calendar link field and the pledge print button, `onerror` on the sermon thumbnail, which is a deliberate fallback) and 14 `is:inline` scripts. | Read | `src/pages/[locale]/my/calendar.astro`, `src/pages/[locale]/pledge/[slug].astro`, `src/components/YouTubeEmbed.astro` |
| **The print-button listener is written nine times.** | Read | `src/layouts/PrintSheet.astro` |
| **Four shared UI components for 250 templates.** Label + input + error is hand-written 521 times (12 set `aria-invalid`); 147 single-button POST forms; 197 flash banners; 150 empty states in 35 class strings; 72 tables. Build `Field`, `PostButton`, `Notice`, `EmptyState`, `DataTable` under `src/components/ui/`. | Read | `src/components/ui/` |
| **JSON endpoints disagree.** Five local JSON helpers with three signatures; `invalid_request` and `bad_request` both in use; 403 as text in some places and JSON in others. `src/lib/http.ts` holds only the shared response headers today; add the JSON helpers there, reproducing today's responses, then converge. | Read | `src/pages/api/**` |
| **Very large pages.** The import mapping page (1,012 lines, with a 690-line client script that repeats helpers from the import page), the person page (1,019), group management (775), the profile page (630, with a household panel duplicated from another page). | Read | `src/pages/admin/people/import/map/index.astro` |

## 6. Languages

Loading is sound: English and Chinese are bundled, the other eleven are loaded on demand.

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
| **The Postgres tests run on PostgreSQL 16 only.** Code 23001 for a `RESTRICT` violation in PostgreSQL 18 is handled from its release notes, not from a run. Add a second Postgres version to CI when Supabase offers one. | Read | `.github/workflows/ci.yml`, `src/lib/dbErrors.ts` |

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
| **Measure installer time after grouping local D1 reads and demo media operations.** Local R2 upload and verification each use one process. Compare both clean-room jobs with the previous CI timings. | Open | `scripts/setup/reads.mjs`, `scripts/setup/r2-local.mjs` |
| **About 40 test files assert on source text** rather than behavior (about 250 tests). Roughly 12 are real guards, 10 could become behavioral tests, and 18 only detect change — including every `*-docs.test.ts`, which also pin changelog prose. They make refactors expensive without catching defects. Convert or delete the change detectors when touching their area. | Read | `test/node/setup/`, `test/*Ui.test.ts` |
| **`INSERT INTO people` is written 363 times across 143 test files** in at least four column shapes. A `seedPerson()` factory would absorb the next schema change. | Read | `test/` |
| **Delete the scoping oracle after the next release.** `test/fixtures/campusScopeReference.ts` is a copy of the previous `scopeCampusSql`, kept only to prove the optimized version returns the same bytes. Once that has shipped, remove it and `test/node/campusScopeEquivalence.test.ts`. Keep `test/fixtures/campusSqlCorpus.ts`: `test/node/campusScopeCoverage.test.ts` uses it to prove that no statement in `src/` is rejected by scoping. | Confirmed | `test/fixtures/`, `test/node/campusScopeEquivalence.test.ts` |
| **Native Windows is tested only on a workstation.** No CI job runs on Windows, so the `node` and `installer` projects can regress there unnoticed; a Windows runner for those two would catch it. The Postgres installer proof (`clean-room-pg`) passed on native Windows. Deployment was tested only with a stand-in for Wrangler. | Read | `.github/workflows/ci.yml`, `test/setup/` |
| **Windows leftovers in setup.** `.dev.vars` has no `0600` protection on Windows; a doctor warning when other accounts can read it is cheaper than resetting its access rules after every write. The path-length check covers local D1 files, not R2 files. Large D1 batches travel on the command line (the longest seen was 14,060 of 32,767 characters) and would need a file beyond that. `scripts/release/rehearse-upgrade.mjs` still needs the `sqlite3` command. | Read | `scripts/setup/secrets.mjs`, `scripts/setup/persistence.mjs` (`assertLocalD1PathFits`), `scripts/setup/providers/d1.mjs` (`executeStatements`), `scripts/release/rehearse-upgrade.mjs` |
| **Track PostgreSQL test storage and teardown time.** Each file gets its own copy of a migrated template. Only migration-history suites need to replay migrations. A slow disk can delay the checkpoint when dropping copies. | Open | `test/pg/globalSetup.ts`, `test/pg/helpers.ts` |
