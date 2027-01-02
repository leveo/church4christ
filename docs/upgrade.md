# Upgrading an existing installation

This runbook is for an installation that already has church data, uploaded media, and
deployment configuration. It is intentionally separate from first-time setup. Church4Christ
uses versioned releases, but interfaces and operating requirements may still change, so review
[`CHANGELOG.md`](../CHANGELOG.md) and the exact source diff before every upgrade.

An upgrade is an operator-reviewed deployment, not an unattended command. Keep a technical
owner responsible for backups, staging, schema changes, secret handling, verification, and
recovery.

**Children’s check-in, when you upgrade to 1.9.1 or later, or go back.** Choose a day
without a children’s program, and do not change versions while children are checked
in. After going back, leave the kiosk closed for the rest of that day. Reopen the
kiosk page on every tablet before the next program. If you come from 1.9.0 or older, or go
back to it, and have several campuses, first copy each campus’s kiosk link again from **Children → Kiosk**. Existing pickup
confirmations stay valid. See [Upgrading 1.9.0 to 1.9.1](#upgrading-190-to-191) and
[Upgrading 1.9.1 to 1.9.2](#upgrading-191-to-192).

## 1. Identify what will change

The current dependency refresh raises the minimum Node.js runtime to 26.14.0 (the current
LTS line). Install it first (`nvm install` reads `.nvmrc`), then run `npm ci` and a fresh
`npm run build` before deployment. It adds no database migration, reseeding, bindings,
secrets, or deployment procedure changes. Separately, a Supabase installation older than 1.9.0
also needs migration `0050_rls_all_tables.sql`; see [Upgrading 1.8.0 to 1.9.0](#upgrading-180-to-190).

Two packages stay one major version behind:

- TypeScript stays on 6.0.3 because
  [`@astrojs/check` 0.9.12](https://registry.npmjs.org/@astrojs/check/0.9.12)
  supports TypeScript `^5.0.0 || ^6.0.0`. Installing TypeScript 7 with forced peer
  resolution is not a supported upgrade path.
- Vitest stays on 4.1.12. `@cloudflare/vitest-plugin` 1.11.1 accepts Vitest 5, but with
  Vitest 5.1.2 the built-worker end-to-end suite loses test workers partway through
  ("Worker exited unexpectedly"), while Vitest 4.1.12 runs all of it. Retry Vitest 5 with
  `npm run test:e2e` after each plugin release.

If you maintain custom code, check these before building:

- postgres.js 4 lets the server decide parameter types and removes `sql.array()`; see
  [upgrading from v3](https://github.com/porsager/postgres#upgrading-from-v3).
- `@astrojs/react` 7 removes the `babel` option.
- Astro's parser misreads a TypeScript non-null assertion followed by `/` inside a template
  string in `.astro` frontmatter. Compute the value on its own line first.

For npm 12, `package.json` records exact native install-script approvals; review and update
those approvals when changing esbuild or workerd versions.

Record all of the following in the change ticket or maintenance notes:

- the currently deployed commit or immutable tag and the proposed target commit or tag;
- whether the installation uses D1 or Supabase/Postgres;
- enabled modules and any source-level customizations;
- changes listed under `Unreleased` or the target checkpoint in the changelog;
- new migrations, bindings, environment variables, secrets, scheduled jobs, or provider
  requirements in the source diff.

Do not assume `npm run setup` is a safe one-command upgrade. Setup can inspect or provision
provider resources, render configuration, apply migrations, initialize modules, and
bootstrap an administrator. Use it for a reviewed setup or recovery plan, not as a substitute
for reading the upgrade diff and this runbook.

## 2. Back up before staging and production

Take a fresh, restorable backup immediately before changing each environment. Store it
outside the deployment being upgraded, restrict access because it contains member data, and
record the backup timestamp and the source revision.

Back up:

1. **Database**
   - D1: from a checkout of 1.9.2 or later, `npm run backup` saves the export together with a
     `.manifest.json` file that holds the row counts. `DB` is the binding in that checkout's
     `wrangler.jsonc`, so check that it names the right database:

     ```bash
     npm run backup -- d1 /secure/backups/church4christ-before-upgrade.sql --source DB --remote
     ```

     The command stops on a D1 database from before 1.8.0. For those, or without the command, use
     Wrangler with the configured database name in place of `<database-name>`:

     ```bash
     npx wrangler d1 export <database-name> --remote \
       --output=/secure/backups/church4christ-before-upgrade.sql
     ```

   - Supabase/Postgres: prefer the provider's managed backup or snapshot and verify its restore
     instructions. On Supabase, make [its own three exports](supabase-setup.md#10-what-stays-on-cloudflare):
     `npm run backup` has not been tried on a live Supabase project. On other PostgreSQL servers, for a database from 1.9.0 or later, use
     `npm run backup -- postgres` as shown in the [practice restore guide](restore.md#postgresql);
     it also saves a `.manifest.json` file. Otherwise run `pg_dump`. Keep connection metadata and the password in
     separate libpq files outside the repository. The service file must not contain a password;
     both files must be owned by the operator and restricted to mode `0600`:

     ```bash
     PGSERVICE=church4christ-backup \
     PGSERVICEFILE=/secure/credentials/pg_service.conf \
     PGPASSFILE=/secure/credentials/pgpass \
       pg_dump --format=custom \
       --file=/secure/backups/church4christ-before-upgrade.dump
     ```

     Do not pass a credential-bearing connection URL or password as a `pg_dump` argument;
     command arguments can be exposed through process listings, logs, or shell history. Do not
     commit either libpq file.

2. **R2 media** — copy every object and its key to independent storage through the R2
   S3-compatible API or another verified export process. A database export does not contain
   uploaded files.
3. **Configuration** — preserve the deployed commit, `church.config.json`,
   `.church/setup-state.json`, `wrangler.jsonc`, custom source and design files,
   domain/routes, bindings, schedules, and provider resource identifiers.
   If browser onboarding was used, also preserve `.church/preferences.json`, its uploaded
   logo, and `.church/branding.json`. These files are Git-ignored; the brand file is needed
   when generating tokens or building the same brand on another machine. Reopening the
   form only saves preferences and is not an upgrade or a way to reapply initial branding.
4. **Secrets inventory** — record which secret names and provider-side values must exist, but
   do not put secret values in Git, a ticket, a changelog, `wrangler.jsonc`, or the backup
   manifest. Store values only in the approved secret manager.

Then practice restoring the backup. Use `npm run restore` only for a D1 export or a PostgreSQL custom
archive that it supports, and only with a new, empty target; follow the
[practice restore guide](restore.md). For Supabase's own exports or managed backups, follow Supabase's
restore procedure in a separate project. Then compare the row counts with the source, especially
`service_attendance`, `service_type_checkin_events` and `newcomer_activity`.

Also check that the R2 copy contains expected recent uploads. A backup that has never
been restored in a test environment is not a recovery plan. Read
[what the commands prove](#what-the-commands-prove) before you rely on the result. Restoring by hand
with `pg_restore`, `psql` or Wrangler has known problems; read [Backups](#backups) first.

## 3. Rehearse the target revision in staging

Restore a recent production backup into an isolated staging database and R2 bucket. For a D1 export or
a supported PostgreSQL custom archive, use `npm run restore` ([practice restore guide](restore.md)); it
needs a new, empty target and refuses backups from [older versions](#backups-you-already-have). For
Supabase's own exports or managed backups, follow Supabase's restore procedure in a separate project
and compare the row counts, as in [section 2](#2-back-up-before-staging-and-production). Keep
staging email and payment paths non-production, and point all bindings at staging resources.
Never run automated tests or seed commands against production data.

On the target source revision, run the same install and static checks used by CI:

```bash
npm ci
npm run cf-typegen
npm run docs:check
npm run tokens:check
npm test
npm run check
npm run build
npm run release:rehearse
```

Apply only the forward migrations for the selected staging backend. For D1, first compare the
staging binding with `npx wrangler d1 list --json` and confirm its exact database name and ID.
A bare `npm run db:migrate:remote` uses the default Wrangler configuration and must not be used
for a staging rehearsal. Choose one explicit staging target:

```bash
# Choose one; do not run both. Named environment in the reviewed Wrangler configuration:
npm run db:migrate:remote -- --env staging

# Or a separate reviewed staging configuration outside the production checkout
npx wrangler d1 migrations apply DB --remote \
  --config /secure/path/wrangler.staging.jsonc
```

For Supabase/Postgres staging, first compare the expected staging project reference and host
through the provider dashboard or approved connection profile. Record only those non-secret
target identifiers; do not print or log a connection URL or credential. After verifying the
target, inject `SUPABASE_DB_URL` through the approved secret channel without printing it or
placing it in the command text, then run:

```bash
npm run db:migrate:supabase
```

Do **not** run `npm run db:seed:local`, `npm run db:seed-media:local`, or
`npm run db:seed:supabase` in production. Seed data is for disposable local development and
tests; it is not an upgrade step.

Deploy the target revision through the same explicit staging Wrangler environment or
configuration. This target rule also applies to a Supabase-backed Worker. Then exercise
sign-in and the church's critical workflows:

```bash
# Use the matching choice; do not run both
npm run deploy -- --env staging
npm run deploy -- --config /secure/path/wrangler.staging.jsonc
```

The doctor accepts `--strict` and `--json`, but it does not accept Wrangler `--env` or
`--config` flags. Run it from an isolated staging checkout whose `church.config.json` and
default `wrangler.jsonc` both point to the staging resources. If migration/deploy used a
separate staging configuration, first render or place those reviewed settings as that
checkout's default `wrangler.jsonc`. Never perform a staging rehearsal or run its doctor from
a checkout whose manifest or default Wrangler configuration contains production bindings.
Then run the strict readiness check. It must list no errors and no warnings:

```bash
npm run doctor -- --strict
```

It also ends with an error code when only manual checks are left. Verify those by hand; the error
code stays.

For Supabase, provide the staging database connection in the environment when the doctor
needs it. Resolve every error and warning before scheduling production. Also test a restore
from the pre-upgrade backup with the code revision that would be used for recovery.

The repository rehearsal uses only baseline `b85ad362b9f879408797270929c52dab7ad39d1d`,
a `git archive` temporary checkout, and disposable targets. It needs the `git`, `tar` and `sqlite3`
commands; on Windows, run it from PowerShell, not Git Bash. It fails closed when full Git
history is absent. PostgreSQL rehearsal requires a local test-marked URL carrying
`c4c_rehearsal=1`; it uses a random schema and drops only that schema in `finally`.

## 4. Apply the reviewed production upgrade

Choose a maintenance window appropriate to the migration and expected traffic. Pause writes
when the reviewed migration or release note requires it. Confirm the fresh database, R2,
configuration, and secrets backups from step 2 before the first production mutation.

Use the ordering documented for the target checkpoint. Unless its notes require a different
compatibility sequence, the normal forward path is:

1. take and verify the final backups;
2. confirm the production target immediately before migration: for D1, compare the default
   production binding's exact database name and ID with `npx wrangler d1 list --json`; for
   Supabase/Postgres, compare the expected project reference and host through the provider
   dashboard or approved connection profile. Record the non-secret target identifiers, but
   never print or log a connection URL or credential;
3. apply all pending migrations for the selected backend with
   `npm run db:migrate:remote` (D1) or, after secure `SUPABASE_DB_URL` injection,
   `npm run db:migrate:supabase` (Supabase/Postgres);
4. deploy the exact reviewed source revision with `npm run deploy`;
5. run `npm run doctor -- --strict` against production configuration. It must list no errors and no
   warnings; it also ends with an error code when only manual checks are left;
6. smoke-test sign-in, public pages, admin access, media, email, and the workflows the church
   depends on;
7. record the deployed revision, migration result, verifier, and completion time.

Migration runners are forward-only. Never edit, delete, rename, reorder, or manually mark a
migration after it is merged into `main` or applied to a persistent, shared, or deployed
installation. Before merge, applying a proposed migration only to disposable local or CI
databases does not create a permanent freeze boundary: reset or rebuild those databases while
the migration remains under review. Merge to `main` freezes the file even if no production
deployment has used it. Files `0001` through `0016` in `migrations/` and
`migrations-supabase/` were the first frozen baseline; [CONTRIBUTING.md](../CONTRIBUTING.md) lists all
frozen files of the current `main`. In particular, do not rewrite
D1's `d1_migrations` table or the Supabase runner's `_migrations` table. Investigate a mismatch
and add a new numbered forward migration when correction is needed.

### Church4Christ 1.0.0 → 1.1.0 Learning sequence

The 1.1.0 Worker expects the complete Learning schema. From a 1.0.0 installation, rehearse the
exact production topology in staging first: restore a fresh database and R2 backup, copy only the
required secret *names/inventory* through the approved secret manager, apply the ten migrations
below, deploy the candidate, run `npm run doctor -- --strict` (read the result as in
[section 3](#3-rehearse-the-target-revision-in-staging)), and exercise Learning-off plus each
provider path the church plans to enable. Perform a separate restore drill with the pre-upgrade
backup and 1.0.0 code before accepting the production window. Do not seed Genesis or use real
production provider credentials in an automated rehearsal.

Apply these forward files in numeric order on exactly one backend; D1 uses `migrations/` and
Supabase/PostgreSQL uses the identically named files in `migrations-supabase/`:

1. `0017_learning.sql` creates the provider-neutral control-plane graph and privacy-bounded
   metadata/events.
2. `0018_learning_sync_leases.sql` adds bounded crash-recovery/finalization leases.
3. `0019_learning_sync_policy_fingerprint.sql` binds a run to its canonical URL policy.
4. `0020_learning_google.sql` adds Google OAuth state, registrations, and Pub/Sub receipts.
5. `0021_learning_google_receipt_lifecycle.sql` adds reclaimable receipt claims.
6. `0022_learning_google_cleanup_saga.sql` adds durable registration/disconnect cleanup.
7. `0023_learning_canvas.sql` adds Canvas OAuth, signed-event binding, and receipt lifecycle.
8. `0024_learning_canvas_cleanup_saga.sql` adds durable encrypted Canvas revocation cleanup.
9. `0025_learning_sync_schedule.sql` adds the fair scheduled-attempt cursor/index.
10. `0026_activity_score_learning.sql` adds default-disabled Learning engagement without
    rewriting frozen `0016_activity_score.sql`.

Back up immediately before the production migration, verify the exact target identifiers, apply
all ten files, deploy 1.1.0, run strict doctor, then verify module-off 404 behavior, authorized
admin/learner pages, a manual sync, the `:15` maintenance branch, the `:45` scheduled branch, and
authenticated notification delivery when configured. Keep Google/Canvas provider changes in the
same approved change record; Canvas remains a separate deployment with separate service/source and
backup/restore work.

There is no down migration. Migrations `0017`–`0025` add durable state and `0026` changes the
Activity Score dimension allowlist. **Do not roll back code alone.** If the prior Worker is not
forward-compatible, stop writes and recover the matched 1.0.0 application, database backup, R2
objects, configuration, schedules, and secrets. Restoring only the database does not undo provider
OAuth grants, Pub/Sub resources, registrations, Canvas Live Events, or external token revocation;
reconcile those explicitly before reopening traffic.

Migration `0011_people_exports.sql` creates `audit_events` for sensitive pastoral-notes
export auditing on both D1 and Supabase/PostgreSQL. Apply it before deploying code that
exposes `/admin/people/export-notes`; the standard People/Household export is read-only,
but a successful notes download must be able to append its audit row or it fails closed.

Migration `0012_people_import_mappings.sql` creates the immutable saved-profile table for
create-only source-column mappings on both providers. Apply it before deploying
`/admin/people/import/map`. It stores expected headers and mapping configuration; it does not
store uploaded CSV bytes, source rows, or sample values. Code rollback does not remove
profiles, and operators must not rewrite `0012` after this frozen boundary.

Migration `0013_service_attendance.sql` creates the aggregate Service Attendance tables on
both providers. Apply it before deploying `/admin/attendance` or enabling the `attendance`
module. The migration adds adult aggregates plus append/close Children-event links; it does
not create an adult roster. A code rollback does not remove those rows. Back up and verify
the schema on staging, and do not rewrite `0013` after this frozen boundary.

Migration `0016_activity_score.sql` creates the Activity Score model tables on both
providers. Apply it before deploying `/admin/activity-score` or enabling the
`activity-score` module. The migration stores configuration only; member and church-wide
scores are calculated live. A code rollback does not remove the model, and operators must
not rewrite `0016` after this frozen boundary.

Migration `0026_activity_score_learning.sql` adds the optional Learning engagement dimension
on both providers without rewriting frozen `0016`. Apply it only after the Learning schema
migrations. It preserves the existing model and all three earlier dimension rows, adds Learning
disabled with weight zero and target three, and creates the bounded submission-event index.
A pre-Task-11 Worker revision is schema-incompatible because it rejects this fourth
configuration row. Do not roll back code alone after applying `0026`: recover a matched database backup
from before the migration, or deploy a specifically forward-compatible Worker revision.
Do not delete historical Learning events merely because the module or provider connection is
unavailable.

## 5. Recovery boundaries

Code rollback and data recovery are different operations:

- **Code rollback:** redeploy the previously recorded immutable revision only when it remains
  compatible with the schema after the forward migrations. Reverting Worker code does not
  undo database or R2 changes.
- **Database restore:** restore the verified pre-upgrade backup into a new, empty database when the
  old code requires the old schema or when data was corrupted. Use `npm run restore` for a D1 export or a
  supported PostgreSQL custom archive ([practice restore guide](restore.md)). For Supabase's own exports or
  managed backups, follow Supabase's restore procedure in a separate project and compare the row counts, as in
  [section 2](#2-back-up-before-staging-and-production). For another provider's snapshot, or D1 Time Travel, use that
  provider's own procedure. A restore
  discards database writes made after the backup/restore point; account for that data loss and
  communicate it before restoring. Hosted backups and D1 Time Travel were not tested; read
  [Backups](#backups) first.
- **R2 restore:** recover media independently when objects were changed or deleted. Restoring
  the database alone cannot recover an R2 object.
- **Configuration and secrets:** restore bindings, routes, schedules, configuration, and
  provider-side secrets to the versions expected by the recovered code. Never recover secret
  values from Git because they must not be stored there.

If compatibility is uncertain, stop writes and restore the matched set: application revision,
database, R2 objects, configuration, and secrets. Validate that set in isolation before
redirecting production traffic.

## Upgrading 1.1.0 to 1.2.0

Back up the matched database, R2 media, Worker revision, and configuration. Apply every
outstanding migration from `0027_multi_campus.sql` through `0038_community_workflows.sql`
in numeric order for the selected backend before deploying 1.2.0. Keep the original files
and migration ledger intact. Follow-up tables are additive; existing groups remain campus
groups. Do not seed production or create example fellowships during upgrade.

Verify `/admin/community`, `/admin/workflows`, and `/en/my/workflows` with the correct
campus and permissions. Keep reminders off until the sending domain and `EMAIL_FROM`
are verified; then explicitly set `WORKFLOW_EMAIL_ENABLED=1`. See
[community workflows](features/community-workflows.md) for retry, pause, and recovery behavior.

## Upgrading 1.2.0 to 1.3.0

Version 1.3.0 adds no database migration, binding, secret, cron trigger, or reseeding step.
Back up as usual, run `npm ci` so the refreshed dependencies are installed, rebuild, and
deploy with your normal process. Node.js 22.22.1 remains the minimum runtime.

Before deploying, confirm `vars.APP_ORIGIN` is the domain visitors use. Canonical links,
`/robots.txt`, and `/sitemap.xml` are now generated from it; the old static
`public/robots.txt` is removed. See [Search engines](deploy.md#search-engines) for the
optional verification variables and sitemap submission.

`npm run onboard` only saves local preferences under the Git-ignored `.church/` directory.
It does not change an existing installation's brand, features, or data. Preserve
`.church/preferences.json`, any uploaded logo, and `.church/branding.json` when moving a
build to another machine.

## Upgrading 1.3.0 to 1.4.0

Version 1.4.0 adds no database migration, binding, secret, cron trigger, or reseeding step.
Back up as usual, run `npm ci`, rebuild, and deploy with your normal process.

The new `checkin`, `volunteer-scheduling`, and `small-groups` presets only affect new
installations. An existing installation keeps its recorded preset and module settings; turn
modules on or off in **Settings → Modules** as before.

## Upgrading 1.4.0 to 1.5.0

Version 1.5.0 adds forward migrations `0039` and `0040` on both backends. Apply them in order
before deploying: on D1, `0039_member_portal_d1.sql` and `0040_service_planning.sql`; on
Supabase, `0039_giving_production.sql` and `0040_service_planning.sql`. Run `npm ci` so the new
`qrcode-generator` dependency is installed. Member Portal and Service Planning stay off on an
existing installation until an administrator turns them on, and Stripe stays in test mode until
you opt into live mode. The sections below give the details.

### Member Portal on D1

The Member Portal now runs on the default Cloudflare D1 database. This adds one forward D1
migration, `migrations/0039_member_portal_d1.sql`, which creates the `group_files` and
`prayer_items` tables (each with `campus_id`). On an existing installation it also records
`module.portal = 0` when no portal choice is saved yet, so upgrading does not turn the portal
on by itself. It changes no other table or row.
Supabase installations are unaffected: there is no PostgreSQL migration and their
behavior does not change.

For a D1 installation, back up as usual and apply the new migration with your normal D1
migration step (`npm run db:migrate:remote`) **before** deploying the new build. Previously
the portal was force-disabled on D1. After upgrading it stays off until an administrator
turns on Member Portal in **Settings → Modules**. On D1 the
event-scope prayers, event administrators, and My registrations stay unavailable because
they depend on Registration, which remains Supabase-only.

### Production Giving

This adds one forward PostgreSQL migration, `migrations-supabase/0039_giving_production.sql`,
for installations with Giving. D1 has no Giving tables and no new D1 migration is needed for it.

1. Back up the Supabase database as usual (see section 2).
2. Apply the migration with your normal Supabase migration step **before** deploying the new
   build. It adds gift columns, widens the gift method/status and recurring interval checks, and
   creates `stripe_customers`, `giving_statement_outbox`, and `giving_audit_events`. It marks
   existing manual (check/cash) gifts as live, leaves existing Stripe gifts as test, and
   backfills each Stripe gift's `paid_at` from its creation time.
3. Deploy. The installation stays in **test mode**; nothing changes for donors until you opt
   into live mode. `STRIPE_MODE` accepts `test` or `live`; live also requires
   `STRIPE_LIVE_CONFIRMED=1`, a live key, and a live webhook secret.
4. Update the Stripe webhook endpoint's events to the twelve listed in
   [`supabase-setup.md`](supabase-setup.md#7c-the-webhook-endpoint), at API version
   `2025-03-31.basil`. Run `npm run doctor`; it warns when stored events came from another API
   version.
5. Before going live, follow the go-live checklist in `supabase-setup.md` (it includes draining
   Registration checkout requests that are still in `creating`).
6. Re-running setup on a live installation preserves the live opt-in in `wrangler.jsonc`.

There is no new cron trigger: annual statements are delivered by the existing five-minute job.
To roll back the application, redeploy the previous build; the new columns and tables are
additive and the previous build ignores them (it only reads the widened constraints' old values).
### Service Planning

Service Planning adds one forward migration on each backend, `migrations/0040_service_planning.sql`
(D1) and `migrations-supabase/0040_service_planning.sql` (Supabase). It creates
`planning_events`, `planning_event_coordinators`, `planning_items`, `planning_sessions`,
`planning_session_people`, `availability_windows`, and `planning_notification_rules`, seeds the
four default notification rules for the main campus, and adds five identity-merge reference keys.
On an existing installation it also records `module.planning = 0` when module choices or people
already exist, so upgrading does not switch the module on. It changes no other table or row.

1. Back up as usual (see section 2).
2. Apply the migration with your normal step, **before** deploying the new build:
   `npm run db:migrate:remote` (D1) or `npm run db:migrate:supabase` (Supabase). On Supabase, `0039` is
   Production Giving above; apply the files in order and do not renumber either.
3. Deploy. The module is off until an administrator turns on **Service Planning** in
   **Settings → Modules**. Grant the **Service planning** area on a person's page to let a limited
   admin manage events; event coordinators need no admin access.
4. Optional: open **Admin → Service planning** and review the notification rules. Reminders are sent
   by the existing daily reminder job; no cron trigger, binding, or secret is added.

No preset changes, so an installation's recorded module list stays valid.

## Upgrading 1.5.0 to 1.6.0

Version 1.6.0 adds twelve interface languages. Apply the new forward migrations before
deploying: on D1, `0041` through `0049`; on Supabase, `0041_supported_locales.sql`. There is no
new binding, secret, cron trigger, or dependency. Upgraded installations keep exactly English and
Chinese, with English as the default, until an administrator turns on more languages in
**Settings → Languages**. The sections below give the details.

### Language settings

- **No migration for the settings themselves.** Choosing languages stores two settings rows; the
  database change that lets more languages be stored is described in
  [Language lookup migrations](#language-lookup-migrations).
- **Upgraded installations keep English and Chinese, with English as the default,** until an
  administrator saves **Settings → Languages**. Nothing new appears and no behavior changes
  before then.
- **A legacy `locale.default` row is ignored until then.** It was never read at runtime; only an
  installation that has saved the new settings (the `locale.enabled` row exists) uses
  `locale.default`.
- **New setup flags:** `--locales en,zh` and `--default-locale en`. `--locale x` alone keeps its
  earlier meaning (English and Chinese enabled, `x` the default); `--locales` narrows or widens
  the set and wins when both are given. Setup manifests and onboarding preferences move to
  `schemaVersion: 2`; version 1 files are still read.
- **Disabling a language never deletes content.** It only hides the language; translations stay
  stored and reappear when it is enabled again.

### Language lookup migrations

Every locale column used a hard-coded `CHECK (locale IN ('en','zh'))`. A new `supported_locales`
table now holds the allowed language codes (seeded with `en`, `zh`, `es`, `pt`, `fr`, `de`, `ja`,
`ko`, `ms`, `id`, `vi`, `hi`) and the locale columns reference it, so adding a language later is
an `INSERT`, not a schema change. An upgraded installation still offers only English and Chinese
until an administrator enables more languages (see [docs/i18n.md](i18n.md)). **No data changes, no new
binding or secret, and no behavior changes** for existing content.

- **D1: nine forward migrations, `0041` to `0049`.** `0041_supported_locales.sql` creates and
  seeds the table. `0042` replaces the `people.lang` constraint in place; `0043` to `0049` rebuild
  the `*_i18n`, `testimonies`, `prayer_sheets`, `email_templates`, newcomer, recovery notification,
  and giving/registration continuation tables (SQLite cannot alter a `CHECK`), recreating every
  index and trigger unchanged. Each file is one transaction, so a failure leaves the database as
  it was and the migration can simply be re-run. **Back up first** (section 2 above) and apply
  with the normal migration step before deploying the new code:

  ```sh
  npx wrangler d1 migrations apply DB --remote --config <staging-or-production-config>
  ```

  Rebuilds copy every row once, so the time grows with table size. For a typical church the
  largest rebuilt table (`newcomer_submissions`) holds a few thousand rows and each file is
  expected to finish quickly; time it on a staging copy first. `people` is not rebuilt (its column is replaced in place), and rows in
  tables that reference the rebuilt ones are untouched.
- **Supabase/PostgreSQL: one migration, `0041_supported_locales.sql`.** It creates and seeds the
  table, then drops each unnamed locale `CHECK` and adds a named foreign key
  `<table>_<column>_locale_fk`. No table is rewritten; PostgreSQL validates the existing rows,
  which are all `en` or `zh`. Apply it with `npm run db:migrate:supabase`.
- **Order.** Apply the migrations before enabling any additional language. Code that still
  writes only `en`/`zh` works against either schema.
- **Recovery.** There is no down migration. Restore the pre-upgrade backup as in section 5 if you
  must go back.

## Upgrading 1.6.0 to 1.7.0

Version 1.7.0 is about event registration. Free events now run on Cloudflare D1, people can
register as a household or group, staff get an event builder and a back office with a phone
check-in desk, and an optional Event Logistics module handles rooms, tables and small groups.
Apply the new forward migrations in order before deploying: on D1, `0050` through `0054`; on
Supabase, `0042` through `0046`. Back up first (section 2 above). There is no new secret, binding
or cron trigger; the only new dependency is `jsqr` for the check-in desk scanner. Event Logistics
stays off after the upgrade until an administrator turns it on. The sections below give the
details.

### Registration on D1

- **Apply `migrations/0050_registration_d1.sql`** with your normal D1 step
  (`npm run db:migrate:remote`, or the `wrangler d1 migrations apply` command above) before
  deploying the new build. It creates the Registration tables, plus `group_reg_events` and
  `event_admins`, which the Member Portal's event prayers and the event-admins panel use.
- **Registration stays off after the upgrade.** On a database that already has data, the
  migration records `module.registration = 0`. An administrator turns it on in
  **Settings → Modules** when ready. A fresh install follows the module choice made in setup.
  An explicit saved choice is never changed.
- **Free events only on D1.** The price field is disabled and a priced event is refused. Paid
  events still need Supabase and Stripe.
- **Setup doctor** now expects the registration tables, `group_reg_events`, and
  `event_admins` on D1. Run the migration before running doctor.
- **Identity merge:** on D1, a person who is an event admin cannot be merged away. The merge
  shows a conflict, as it already did on Supabase.

### Registration on Supabase (PostgreSQL)

- **Apply `migrations-supabase/0042_registration_v2.sql`** with `npm run db:migrate:supabase`.
  It adds the new columns and fills them in for registrations you already have: a legacy
  idempotency key, one attendee row each, and a confirmation number per event such as
  `R26-0001`, counted in registration id order. Each event's next number is set after the
  last one. Existing registrations keep their status and answers. Back up first: the
  migration updates every registration row.
- **CSV export columns changed.** The roster CSV is now: Confirmation, Name, Email, Status,
  Party size, Amount, Registered, then one column per question. If a script or spreadsheet
  reads the old export by column position, update it.
- There is no down migration. Restore the pre-upgrade backup as in section 5 if you must go back.

### Registration party flow and emails

This part adds groups, a review step, emails, a private manage page, and automatic waitlist
promotion. It adds one more migration on each database and no new binding or cron trigger.

- **Apply the migrations** before deploying: D1 `migrations/0051_registration_party.sql`
  (`npm run db:migrate:remote`) and Postgres `migrations-supabase/0043_registration_party.sql`
  (`npm run db:migrate:supabase`). They add columns only, with no backfill. Existing events
  stay at 1 person per registration with self-service on. Existing registrations have no
  private link.
- **Secrets.** The private page's API needs `NEWCOMER_RATE_LIMIT_SECRET`. Setup generates it. If
  it is missing, the page says "can't load right now". Signed-in member sign-ups need the
  `IDENTITY_SOURCE_KEY_*` secrets, which setup manages. Re-run setup if unsure.
- **Time zone.** Registration pages and the admin events list now show church time. They showed
  UTC before.
- **Daily cron.** The `0 13 * * *` job also retries confirmation emails that did not send. The
  first run after the upgrade does not email people who registered before it.
- **Email.** Sending needs the Cloudflare email binding, as for other emails. Links in emails
  end in `?campus=<slug>`. A newer email's link replaces the link from an older one.
- **QR images.** `/register/qr/...` is public and cacheable. It encodes only the confirmation
  number.
- **CSV.** **People** and **Phone** are added as the last columns. Earlier columns keep their
  order.
- **Paid cancellations** do not refund automatically. Refund in Stripe.
- No down migration. Restore the pre-upgrade backup as in section 5 if you must go back.

### Registration form builder, ticket types and templates

This part adds the form builder, ticket types, per-person questions, templates, and the
page-builder Registration block. It adds one more migration on each database. There is no new
secret, binding, or cron trigger.

- **Apply the migrations** before deploying: D1 `migrations/0052_registration_builder.sql`
  (`npm run db:migrate:remote`) and Postgres `migrations-supabase/0044_registration_builder.sql`
  (`npm run db:migrate:supabase`). Back up first. Existing option text for dropdown and
  checkbox questions becomes option keys, with the old text copied as the labels. Stored
  answers are not rewritten, and existing events behave as before.
- **CSV.** **Ticket types** (only for events that have them) and one column per per-person
  question are added at the end. Earlier columns keep their order.
- **Admin editor.** The question editor is now a React island. It loads on admin pages only.
  Public pages are unchanged.
- **Paid tickets** need Postgres (Supabase) and Stripe. On D1 ticket prices must be free.
- No down migration. Restore the pre-upgrade backup as in section 5 if you must go back.

### Registration back office

This part adds the event page for staff (overview, roster, detail panel, approval, adding
registrations by hand, duplicates, reminder and bulk emails), the check-in desk, badges and a
sign-in sheet, refunds on Postgres, and access to one event. It adds one more migration on each
database. There is no new secret, binding, or cron trigger.

- **Apply the migrations** before deploying: D1 `migrations/0053_registration_back_office.sql`
  (`npm run db:migrate:remote`) and Postgres
  `migrations-supabase/0045_registration_back_office.sql` (`npm run db:migrate:supabase`). Back
  up first. They add columns with defaults and four new tables (`reg_checkins`, `reg_activity`,
  `reg_event_access`, `reg_outbox`). The one backfill sets `payment_method = 'stripe'` on every
  registration that has a Stripe Checkout session. Existing events do not require approval and
  send no reminders until you turn those on.
- **Setup doctor** now also expects `reg_checkins`, `reg_activity`, `reg_event_access`, and
  `reg_outbox`. Run the migration before running doctor.
- **Existing cron jobs carry the new email.** The daily `0 13 * * *` job also sends event
  reminders, up to 40 per run. The hourly `0 * * * *` job also sends queued bulk email, up to
  60 per run. The rest wait for the next run.
- **New dependency.** `jsqr` reads QR codes on the check-in desk when the browser has no
  built-in reader. It loads only on the desk page. Run `npm ci` before building.
- **Access to one event.** People given a role on one event can open
  `/admin/registration/<id>` (with its CSV exports, badges, and sign-in sheet) or
  `/admin/registration/<id>/checkin`, and nothing else in the admin area. The site checks the
  role before the page runs. Per-event viewers and registrars can download their event's CSV.
- **Identity merge.** A person who holds a role on one event is a hard conflict in the merge
  tool, the same as an event admin.
- **CSV.** Both roster exports now start with a UTF-8 byte-order mark so Excel shows accents and
  Chinese correctly. The columns of the existing export are unchanged. A script that reads the
  first column header may need to strip the mark. A new **Export people (CSV)** gives
  one row per person.
- **Refunds.** On Postgres with Stripe, staff with payment operations can refund from the
  registration's detail panel. Refunds made in the Stripe dashboard are recorded through the
  `charge.refunded` event you already send. Nothing to configure.
- No down migration. Restore the pre-upgrade backup as in section 5 if you must go back.

### Registration event logistics

This part adds the optional **Event Logistics** module: rooms, tables with Auto-seat, small
groups, tags, and their prints on a registration event's page. See
[Event logistics](features/event-logistics.md). It adds one more migration on each database.
There is no new secret, binding, cron trigger, or dependency.

- **Apply the migrations** before deploying: D1 `migrations/0054_registration_logistics.sql`
  (`npm run db:migrate:remote`) and Postgres
  `migrations-supabase/0046_registration_logistics.sql` (`npm run db:migrate:supabase`). Back up
  first. They add defaulted columns to `reg_events` (every switch starts off) and ten new tables
  (`reg_tags`, `reg_attendee_tags`, `reg_venues`, `reg_room_types`, `reg_rooms`,
  `reg_room_assignments`, `reg_tables`, `reg_table_seats`, `reg_groups`, `reg_group_members`).
  There is no backfill. Existing events and registrations behave as before.
- **The module stays off after the upgrade.** On a database that already has data, the
  migration records `module.event-logistics = 0`. An explicit saved choice is never changed. A
  fresh install follows the module choice made in setup, and no preset includes it.
- **To turn it on:** a super admin ticks **Event Logistics** in **Settings → Modules** (Registration
  must be on too). Then edit each event that needs it and, in its **Rooms, tables and groups**
  section, turn on **Housing (rooms)**, **Tables (seating)**, **Small groups**, and, if wanted,
  **Show registrants their room, table and group**.
- **Setup doctor** now also expects the ten new tables. Run the migration before running doctor.
- **Access to one event.** Per-event viewers and registrars can also open the event's room list,
  door signs, table list, table cards, and group list (names only). Viewers see the Housing,
  Tables, and Groups tabs without changing anything. Check-in desk volunteers see each person's
  room and table on the desk.
- **Identity merge.** Who placed a person in a room, at a table, or in a group is kept as history
  (`historical_preserve`). There is no new merge conflict.
- No down migration. Restore the pre-upgrade backup as in section 5 if you must go back.

## Upgrading 1.7.0 to 1.8.0

Version 1.8.0 adds three optional modules, [Pledges](features/pledges.md),
[Missions](features/missions.md) and [Announcements](features/announcements.md), optional public
dates for them, optional [text messages](sms.md) and branded email. There is no new binding,
cron trigger, or dependency. The only new secrets are the optional text-message provider keys
(`TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN`, `BREVO_API_KEY`, or `WHATSAPP_ACCESS_TOKEN`).

- **Apply the migrations** before deploying: D1 `migrations/0055_pledges.sql` and
  `migrations/0056_missions.sql` and `migrations/0057_sms.sql` (`npm run db:migrate:remote`),
  Postgres `migrations-supabase/0047_pledges.sql`, `migrations-supabase/0048_missions.sql` and
  `migrations-supabase/0049_sms.sql`
  (`npm run db:migrate:supabase`). Back up first. They add tables (`pledge_campaigns`,
  `pledge_campaign_i18n`, `pledges`, `pledge_installments`, `pledge_events`, `mission_trips`,
  `mission_trip_i18n`, `mission_trip_photos`, `sms_settings`, `sms_log`, `member_messages`,
  `member_message_outbox`) and three `people` columns (`sms_opt_in`, default off,
  `sms_opt_in_at` and `sms_topics`). There is no backfill.
- **The new modules stay off after the upgrade.** On a database that already has data, the
  migrations record `module.pledges = 0`, `module.missions = 0` and `module.announcements = 0`. An explicit saved choice is
  never changed. A fresh install follows the module choice made in setup, and no preset includes
  either module.
- **To turn one on:** a super admin ticks **Pledges** or **Missions** in **Settings → Modules**.
  Optionally set **Public from** / **Public until**: outside those dates the public pages and menu
  link are hidden, the admin pages are not. The dates are stored as `moduleWindow.<key>.start` and
  `.end` settings, outside the `module.<key>` rows that setup and doctor check.
- **Access.** Pledge records hold personal details: `/admin/pledges` is admin-only and needs the new
  **Pledges** area grant (super admins always pass). `/admin/missions` is open to editors and to
  admins with the new **Missions** area grant.
- **Email.** Pledge confirmations use the existing email binding and are logged in `email_log`
  with kind `pledgeConfirmation`. Local fixtures do not prove live delivery.
- **Menu.** When Missions is on, a **Missions** link appears in the default menu under Connect.
  A site with a saved custom menu keeps it unchanged; add the link under **Navigation**.
- **Text messages stay off after the upgrade.** No provider is chosen and every person's
  `sms_opt_in` is 0. To use them, a super admin follows [sms.md](sms.md): set the chosen
  provider's Worker secrets (`wrangler secret put`), then pick the provider under
  **Settings → Text messages** and send a test. US sending needs carrier registration first;
  WhatsApp needs a verified Meta business and an approved template. Only announcements may go by
  text by default; Service Planning notices stay email-only until switched on.
- **Announcements and branding.** To send announcements, tick **Announcements** in
  **Settings → Modules** and give staff the **Email & text announcements** area. Every email now
  uses the default branded layout (accent color, logo, footer); change or replace it under
  **Email & text announcements → Notices and branding**. See
  [features/announcements.md](features/announcements.md#branding).
- **Member app.** A new phone app for members is available at `/app` with no migration or new
  setting to supply. It is on by default with the tabs Main, Events, Groups and (Supabase with
  Giving on) Giving. To turn it or a tab off, use **Settings → Member app**. See
  [features/member-app.md](features/member-app.md).
- **Giving link (Supabase only).** With Giving on, a campaign and a trip can be linked to a fund
  (`fund_id` columns, no foreign key). Pledge progress reads gifts in that fund; only staff with the
  Giving area or the finance role see the amounts. Use a fund kept for one campaign. No change to
  Stripe settings or webhooks.
- **Setup doctor** now also expects the new tables. Run the migrations before running doctor.
- No down migration. Restore the pre-upgrade backup as in section 5 if you must go back.

## Upgrading 1.8.0 to 1.9.0

Version 1.9.0 adds one Supabase migration, `migrations-supabase/0050_rls_all_tables.sql`, and no
D1 migration. There is no new secret, binding or cron trigger. Install Node.js 26.14.0 first, then
run `npm ci` and a fresh `npm run build`; see [section 1](#1-identify-what-will-change).

### Closing Supabase's browser API (Supabase only)

Every Supabase project comes with a Data API that can serve the database's `public` schema
straight to browsers. Church4Christ never uses it: the site talks to the database over its own
server connection. Earlier versions closed only some modules' tables to that API. The rest,
including people, households, giving, registration, and the Pledges and Missions tables added
in 1.8.0, relied on the project's defaults. On a project whose defaults give new tables to the
API's `anon` and `authenticated` roles, someone holding the project's address and its
publishable (`anon`) key could read or change those tables through the API. The site's own
pages were never the problem, and Church4Christ does not publish that key; the exposure depends
on the key having been shared or used somewhere else.

- **Who needs this:** every Supabase (PostgreSQL) installation, whichever modules are turned
  on, because the tables exist either way. Sites on the default Cloudflare D1 database are not
  affected; D1 has no such API and gets no new migration.
- **Until you can upgrade,** open the Data API page in the Supabase dashboard and turn **Enable
  Data API** off. With it off, Supabase's API serves nothing, whatever the tables allow.
  Church4Christ does not need it. Leave it on only if you use Supabase's API for something of
  your own.
- **Apply the migration** `migrations-supabase/0050_rls_all_tables.sql`
  (`npm run db:migrate:supabase`). Back up first. It changes no data. It turns row-level
  security on for every table Church4Christ creates, and removes the `anon` and
  `authenticated` roles' access to those tables, the two views and the id sequences. It
  finishes in about a second but briefly locks every table, so run it at a quiet time. Tables
  you created yourself are not touched.
- **The site keeps working.** It connects as the database role that owns the tables, which
  row-level security does not restrict. Keep using the same `postgres` connection string for
  Hyperdrive and for migrations, as [`supabase-setup.md`](./supabase-setup.md) describes. A
  different, non-owner database role would now be refused. There is no new secret, binding,
  setting or dependency.
- **If you built something of your own on Supabase's API** that reads Church4Christ's tables
  with the publishable (`anon`) key or a signed-in Supabase user, it stops working after this
  migration. Move it to a server and use the project's secret (`service_role`) key or a direct
  database connection. Do not reopen the tables to the browser roles.
- **Supabase's Security Advisor** stops reporting these tables as publicly accessible. It now
  lists each one with the informational note "No access rules defined". That is expected: no
  rules means no access through the API, which is the point.
- **Optional check.** If you are concerned the data was read, look at your Supabase project's API
  request logs for requests to these tables. How far back they go depends on your
  Supabase plan.
- **Setup doctor** expects the new migration to be recorded. Run it before running doctor.
- No down migration. Restore the pre-upgrade backup as in section 5 if you must go back.

## Upgrading 1.9.0 to 1.9.1

Version 1.9.1 adds no database migration, binding, secret, cron trigger, or reseeding step on either
backend. Back up as usual, run `npm ci`, rebuild, and deploy with your normal process. Node.js
26.14.0 remains the minimum. If you installed or updated from `main` between 27 and 30 December 2026,
read [Expenses are held back](#expenses-are-held-back-main-from-27-to-30-december-2026) first.

### Children's check-in

- **Upgrade on a day without a children's program,** and before the next one.
- **Reopen the kiosk page on every tablet after deploying.** A family's page opened before the
  upgrade can still record a pickup but cannot check a child in; it asks to be reopened. An old search page
  works with one campus. With several it may show "not found", so open the campus's new link.
- **Each check-in gives one new code** for the children it checks in. Children who are already checked
  in stay as they are, and the kiosk shows no code for them. A child who arrives separately, or returns
  later the same day, gets a new code. Ask families to keep each confirmation.
- **Pickup at the kiosk** uses the code from that check-in, on the same day. If the pickup is already
  recorded, the kiosk says so and changes nothing.
- **The day ends at midnight US Central time,** wherever your church is. In Beijing that is 14:00 in winter and
  13:00 in summer. After that, the kiosk refuses the right code for a child who is still there, **Today** no
  longer lists the child, and the child can be checked in again with a new code. 1.9.0 counts days the same way.
  If your program runs across that time, keep a separate list of the children and hand them over in person.
- **Codes are drawn at random,** so two families can have the same one. Check the child's name too.
- **Lost a code?** Staff look it up, or check the child out, under **Children → Today**.
- **If a request fails,** the kiosk asks the family to speak to a staff member. After a lost connection,
  the button works again within a few seconds.
- **One campus or several:** with one active campus the kiosk opens directly. With several, copy each
  campus's link or QR code again from **Children → Kiosk**, because the link now names the campus.
  A super administrator who has **All campuses** selected chooses a campus before opening a kiosk or
  adding a check-in event.
- **If you go back to 1.9.0,** leave the kiosk closed for the rest of that day: put the tablets away and let
  staff check children out under **Children → Today**. Do not switch the Children module off, because that
  closes **Today** as well. Reopen the page on every tablet before using it again.
- Check-ins recorded before the upgrade stay valid, with the codes already given out.

### Backups

Keep every backup you have, and do not count on restoring one that you have not tested. We restored
exports of a made-up 1.9.0 site into empty local databases:

- **PostgreSQL:** `pg_restore` on the custom dump from [section 2](#2-back-up-before-staging-and-production)
  reported errors and left three tables empty, although the dump contains their rows: `service_attendance`,
  `service_type_checkin_events`, and `newcomer_activity`, the newcomer follow-up history. The last one is lost as
  soon as one newcomer has a note or a follow-up date. With `--exit-on-error` or `--single-transaction` the
  restore stopped instead.
- **PostgreSQL, plain SQL export:** restoring it with `psql` lost the same three tables, and `psql` still
  reported success (exit code 0).
- **D1:** importing the SQL export with Wrangler stopped with "no such table". The nightly D1 backup is the same
  kind of export, so it probably cannot be imported directly either, even when the dashboard shows it as
  successful. We did not test that on a live account.
- **Not tested:** Supabase's managed backups and D1 Time Travel. Time Travel overwrites the database in place,
  so do not practice with it on the live site.

These are problems of restoring by hand, on any version. Versions from 1.9.2 on have commands that avoid
them: see [Backup and restore commands](#backup-and-restore-commands). If you restore by hand anyway, for
the staging copy in [section 3](#3-rehearse-the-target-revision-in-staging) or a recovery in
[section 5](#5-recovery-boundaries), use a new, empty database, never the live
one. Treat any error as an incomplete restore, and compare the number of rows in every table with the
original, first of all in the three tables above.

**If a restore into staging fails:** coming from 1.9.0, there is no migration to rehearse, so you can try this
version on a staging site with made-up data instead. That does not show that your own backup can be restored.
Coming from an older version, you still have migrations to rehearse on a copy of your data.

### Planning Center plugin

Updating the site does not update the plugin. If you installed `planning-center-import`, update it to 0.1.4,
then restart any open session.

Claude Code:

```sh
claude plugin marketplace update church4christ
claude plugin update planning-center-import@church4christ
```

OpenAI Codex:

```sh
codex plugin marketplace upgrade
codex plugin add planning-center-import@church4christ
```

See [Planning Center](planning-center-mcp.md#install-the-plugin).

## Upgrading 1.9.1 to 1.9.2

**Every church should update.** In 1.9.1 the **Sign in** button behind an emailed link is refused in Chrome, Firefox
and WebKit, the engine of Safari. No setting fixes that, and none is needed after the update. Afterwards people use the
link in the most recent email, or ask for a new one: a link works once and for ten minutes, and a newer
request replaces it.

Version 1.9.2 adds two migrations on each backend and no binding, secret, or cron trigger. Node.js 26.14.0 remains
the minimum. On a day without a children's program:

1. **Back up**, as in [section 2](#2-back-up-before-staging-and-production). A 1.9.1 checkout does not have
   `npm run backup`: use a separate checkout of 1.9.2 for it, or the export commands in that section.
2. **Only if you connected Canvas:** add the new API permission to the developer key first; see
   [Learning](#learning-programs-participant-links-and-larger-classes-new-in-192).
3. **Get the 1.9.2 source** and run `npm ci`.
4. **Apply the migrations before you deploy**, even if you do not use Learning. First check that the
   command will reach the right database, as in [section 4](#4-apply-the-reviewed-production-upgrade). It applies every
   file your database does not have yet, in the right order:
   - Cloudflare D1: `npm run db:migrate:remote` applies `0058_learning_unlink.sql`, then
     `0059_learning_sync_continue.sql`.
   - Supabase: set `SUPABASE_DB_URL` as in section 4. `npm run db:migrate:supabase` then applies `0052_learning_unlink.sql`, then
     `0053_learning_sync_continue.sql`. Number `0051` is [missing on purpose](#expenses-are-held-back-main-from-27-to-30-december-2026).
5. **Ask staff to save their open work, then deploy** with `npm run deploy`, which also builds the site,
   then run `npm run doctor -- --strict`. The strict check also ends with an error code when only manual checks are left.
   The update is fine if it lists no errors and no warnings.
6. **Reload** every open staff page, and reopen the kiosk on every tablet.
7. **If your church never checks children out,** choose **Children → Kiosk → Pickup → Check-in only** now.
8. **Try it:** sign in with an emailed link, and send yourself a test from **Admin → Volunteer Console → Email**.
9. **Only if you use Learning:** press **Sync now** once for each class. With Canvas, authorize each connection
   again first.

**Going back to 1.9.1** brings the sign-in fault back, and emails may be refused again. If you use Learning, parts of it
stop working too; read [Going back to v1.9.1](#learning-programs-participant-links-and-larger-classes-new-in-192) before
you update.

From a version older than 1.9.1, also read the section for each version after yours. If your Supabase site was installed
or updated from `main` between 27 and 30 December 2026, first read
[Expenses are held back](#expenses-are-held-back-main-from-27-to-30-december-2026).

### Children's check-in follow-up

- **If your church never checks children out, choose Children → Kiosk → Pickup → Check-in only right after
  upgrading.** Pickup stays recorded until you do. A visit that nobody closes then keeps the child from
  checking in to another event for the rest of that day, as before, and now also after midnight, until twelve hours
  after its check-in. That event and its attendance would be counted too low. With several campuses, a super administrator makes this choice.
- **If you record pickup,** a code normally keeps working for the whole day of the check-in, as before. New is
  that the kiosk also accepts it after midnight, until twelve hours after the check-in. **Today** lists a visit
  left open until the end of the next day. The day still ends at
  [midnight US Central time](#childrens-check-in), wherever your church is.
- **Staff can check a child out from Today** only while pickup is recorded, only for a visit that was given a code,
  and only on the day of the check-in and the day after.
- **Upgrade on a day without a children's program.** Then reopen the kiosk on every tablet, and reload open
  **Children → Today** and household pages. A page opened before the upgrade cannot check a child in, check a child
  out from **Today**, or change a family member; it asks for another look.
- **Several wrong pickup codes** pause code entry for that family on that connection for up to ten minutes, and
  fifty from all connections together pause it everywhere. The kiosk then asks the family to see a staff member,
  who can check the child out under **Children → Today**.
- **When the last adult leaves a household on their own profile page,** it closes, also if a child has earlier
  check-ins. A child who is still checked in with a code is then finished under **Children → Today**, because the kiosk no
  longer shows the family.
- **Staff can no longer remove the last adult or make them a child** while the household has other members. They
  add or link another adult first, or remove the children one by one. Deleting a person's profile stays possible
  and keeps the household and its children.
- **Look at People once after upgrading.** Households without an adult, also from before the upgrade, are listed
  there. Link an adult who belongs to each one.
- **A campus that was switched off** still appears under **All campuses** on **Today** and the **Dashboard**. Finish
  its pickups there, on the day of the check-in or the day after. Its kiosk link stays closed.
- **If you go back to 1.9.1,** leave the kiosk closed for the rest of that day, then reopen the same pages. 1.9.1 does not
  have **Check-in only**: it gives codes and records pickup again.

### Staff pages keep to their campus

- **Save or finish open work before the upgrade, then reload every open staff page.** This applies to the admin
  area, service planning, team and group management, and group attendance. A page opened before the upgrade does
  not know its campus, so saving from it is refused once and nothing is saved. A form then shows what was typed,
  ready to copy. The page builder, the registration form builder, the event check-in desk, imports and the prayer
  wall opened before the upgrade may show only a general error.
- **Choosing another campus applies to every tab of the browser.** A page opened for the earlier campus no longer
  saves. It shows what was typed and asks the person to open the page again and check the campus. A single record,
  such as a sermon, is found only after switching back to its campus. Before, the page could save under the new campus.
- **Back after such a refusal opens the page empty of what was typed,** for the campus that is selected now. After
  switching back to the earlier campus, Back can bring the text back. This needs JavaScript in the browser; see
  [what depends on the browser](features/multi-campus.md#what-depends-on-the-browser).
- **Your own scripts** that send changes to staff pages must add `page_campus` to the address: the number of the
  selected campus, or `all` for **All campuses**. Every staff page names it in `<meta name="page_campus">`.

### Backup and restore commands

`npm run backup` saves a database together with a `.manifest.json` file: a checksum, the last migration and the
number of rows in every table. `npm run restore` loads a backup into a new, empty database and checks it. The
[practice restore guide](restore.md) has every step. Practice on a private computer, never on the live site.

If the nightly D1 backup is on, it writes the same kind of manifest beside each file, from the first night after you
deploy. The dashboard shows when the row counts could not be confirmed.

#### What the commands prove

- With a matching manifest, the file is unchanged since the backup, the migration history is complete, every
  table has the recorded number of rows, and the main links between people, households, groups, check-ins and
  registrations are intact. On PostgreSQL the numbers of constraints, triggers, access policies and tables with row
  security match too. If anything came back short, the restore stops and never reports success.
- They do not compare single values. A D1 export can change some line breaks, NUL characters and very large numbers. With a
  manifest, the command names up to ten rows to check, or gives the total if there are more. It does not repair them.
  Without a manifest, it can only say that this was not checked.
- They do not cover uploaded media or Worker secrets.
- We tested them with made-up data on local databases: D1 in the local emulator, and PostgreSQL 16 and 18. We
  did not test a live Cloudflare or Supabase account, Supabase's managed backups, `supabase db dump`, or D1 Time
  Travel. `npm run restore` refuses a target that is not empty. That includes a new Supabase project, because
  Supabase puts its own tables in it. Expect a backup taken from a live Supabase database to stop during a practice
  restore too; see [the limits](restore.md#postgresql).

#### Backups you already have

Keep them all. You do not have to upgrade the live site to test one: use a separate checkout of 1.9.2 or
later on a private computer.

- **D1 SQL exports and nightly files** from 1.8.0 or later, and **PostgreSQL custom dumps** (`pg_dump
  --format=custom`) from 1.9.0 or later, unless they come from a live Supabase database: try them with `npm run restore`. They have no manifest, so the command
  reports that completeness cannot be confirmed. Compare its row counts with your own records. On PostgreSQL it
  warns if `service_attendance`, `service_type_checkin_events` or `newcomer_activity` is empty; that is normal only
  if your church never used those features.
- **Older backups** are refused, because their migration history is too short. Keep each one together with the
  source version that made it. After you upgrade, make a new backup with `npm run backup`.
- **Plain SQL files from PostgreSQL**, including those from `supabase db dump`, are refused. Restoring one with
  `psql` can leave the same three tables empty without a clear error. Make a custom dump as well while the
  original database still exists.
- **A database that you restored by hand earlier** may already lack those rows, and so may every backup made from
  it since. Check the three tables there, and keep the original dump: it can still contain the rows.

## Expenses are held back (main from 27 to 30 December 2026)

The expenses feature (reimbursements, approvals, budget upload and the QuickBooks connection) was on `main`
from 27 to 30 December 2026. It was never in a release. It is taken out again and returns with a later finance
update.

**Nothing to do** if you installed a release, if your site runs on Cloudflare D1, or if your Supabase
database never ran `migrations-supabase/0051_giving_expenses.sql`. This query shows whether it did:

```sql
SELECT name FROM _migrations WHERE name = '0051_giving_expenses.sql';
```

If it returns a row, you installed or updated from `main` in those days:

- **Your data stays.** Updating drops nothing: the expense tables, their rows, the settings and the receipts
  in the media bucket all remain. Do not delete the tables or the `_migrations` row, because the finance update
  uses them as they are.
- **Update as usual.** `npm run db:migrate:supabase` has nothing to undo, and doctor reports
  `database.held-migration` as information, not as a problem.
- **The expense pages disappear until then**, for members, approvers and finance. Export the list under
  **Giving → Expenses** before you update, and finish open requests outside the site. If you already depend
  on expenses, you can stay on the revision you have, but you then miss the fixes made since.
- **QuickBooks: decide before you update.** Nothing is sent while expenses are held back, but waiting payments are
  only postponed.
  - *If you leave the connection as it is*, waiting payments are sent when the finance update arrives, or once
    you sign in to QuickBooks again if the sign-in has expired by then. Do not enter them in QuickBooks by hand
    in the meantime, or they are booked twice. Keep the `QUICKBOOKS_*` secrets.
  - *If you choose **Disconnect** on the QuickBooks page*, the sign-in, the account chosen for each budget code, and
    waiting payments that were never tried are deleted. You can enter those by hand. A payment that was tried
    before stays in the queue, so look in QuickBooks whether it arrived. If it is not there, do not enter it by hand:
    connect again when the finance update is here, and send it from the list of unsent payments. After connecting again,
    you choose the accounts again, and that list also includes the payments you entered by hand; do not send those.
  - Removing the app in QuickBooks ends the sign-in but does not clear the waiting payments.
  - If you installed the `quickbooks-expenses` plugin, you can uninstall it.
- **Two people records [cannot be merged](features/member-identity.md#merging-two-profiles-does-not-work-yet).** A merge
  is also refused when the record to be merged away has expense
  requests, is an approver, or has approvals waiting, because its expenses would stay behind. The page shows only a
  general message: that the operation was not created or, for a merge that was started or approved before the update,
  that nothing changed. To see whether expenses are the reason, run this query, which
  changes nothing, with the ids of the two records:

  ```sql
  SELECT p.id, p.display_name,
    (SELECT COUNT(*) FROM expense_requests r WHERE r.person_id = p.id) AS requests,
    (SELECT COUNT(*) FROM expense_approvers a WHERE a.person_id = p.id) AS approver_rules,
    (SELECT COUNT(*) FROM expense_approvals w WHERE w.person_id = p.id AND w.status = 'pending') AS approvals_waiting
  FROM people p WHERE p.id IN (101, 102);
  ```

  Do not wait for a merge: go on with the record that the person uses, and keep the other for its history. Requests cannot be moved to
  another person, so finance deals with the expenses on the record that has them.

  If the query says that a table does not exist, see which ones you have:

  ```sql
  SELECT to_regclass('expense_requests'), to_regclass('expense_approvers'), to_regclass('expense_approvals');
  ```

  If all three are empty, expenses are not the reason, and no merge is refused because of them. If only some are, every
  merge is refused until the missing tables are restored from a backup.

When the finance update arrives, databases that have 0051 skip it and find their data again. All others get it
with the normal migrate command, even if they already ran a later number.

## Learning: programs, participant links and larger classes (new in 1.9.2)

- **Apply the two migrations** before deploying: D1 `migrations/0058_learning_unlink.sql` and
  `migrations/0059_learning_sync_continue.sql` (`npm run db:migrate:remote`), or Supabase
  `migrations-supabase/0052_learning_unlink.sql` and `migrations-supabase/0053_learning_sync_continue.sql`
  (`npm run db:migrate:supabase`). They replace one trigger so that staff can remove a participant
  link, and add five columns to `learning_sync_runs`: counters for what a synchronization left out or
  postponed, and where the next one continues. No stored record changes.
- **Some items disappear at the next synchronization.** Only work that the provider confirms is for the
  whole class stays. Work for some students only, and Canvas pages, files, links, and tools from modules,
  is no longer shown. Items stored earlier stay until their class is synchronized, and the schedule does one
  class at a time, so press **Sync now** for each class after you deploy. See [what is left out](features/learning.md#what-members-see-and-what-is-left-out).
- **Members see courses only through a link that staff confirmed.** Links that already exist keep
  working. A synchronization does not add links by itself. Open **Admin → Learning → Participants**
  beside each course to link everyone else.
- **People who are inactive, deleted, merged, or no longer in the connection's campus** stop seeing
  Learning courses.
- **Google Classroom email permission is optional.** Existing connections keep working without it.
  To get suggestions, add the scope to your consent screen and authorize again with the box ticked;
  see the [deployment runbook](deploy.md#google-classroom-oauth-and-optional-pubsub).
- **Canvas needs one new API permission.** Add
  `url:GET|/api/v1/courses/:course_id/students/submissions` to the Canvas developer key before you
  deploy, then authorize each Canvas connection again. Until then its synchronization may stop and ask
  staff to authorize; members keep the last result. See the
  [deployment runbook](deploy.md#canvas-oauth-and-signed-live-events).
- **If Canvas course selection showed an error page**, no rebuild is needed: it now reads the Worker
  secrets that you already set.
- **With several campuses**, Learning asks for a campus first while **All campuses** is selected.
- **Setup doctor** notices missing migrations only on Supabase. On D1, check that `npm run db:migrate:remote` listed both
  files. Without them, **Admin → Learning** shows "Page not found".
- **Older Canvas servers.** Canvas must say who may see an assignment. In the public Canvas source, release
  branch `stable/2024-03-27` does and `stable/2024-03-13` does not. With an older server the assignments are left
  out, and the Learning page says why.
- **Going back to v1.9.1.** There is no down migration. v1.9.1 starts with the changed trigger and the extra columns,
  but Learning works only in part. This was read in the code of v1.9.1:
  - It does not accept work that was returned or graded without an online hand-in. As soon as this version has
    stored such work for a member, v1.9.1 shows that member an error instead of **all** their Learning courses,
    and its own synchronization of a class with such work stops.
  - It also shows that error to a member with more than 1,000 activities or more than 1,000 attachments and links in all
    courses together. In 1.9.2 each limit is 4,000.
  - It accepts only its own list of permissions. Canvas connections that were authorized for this version, and Google
    Classroom connections with the optional email permission, do not synchronize until you authorize them again after
    going back. The Canvas developer key must still have the permissions of v1.9.1, so remove none until
    you are sure that you will not go back.
  - A connection with more than 50 linked participants does not synchronize.
  - Its limits for one class are much smaller: 50 participants (also those who are not linked), activities, resources, and
    submissions together, and fewer requests. Classes that synchronize now may stop.

  Nothing is lost by this, and the courses return when you deploy this version again; Canvas connections that you
  authorized again for v1.9.1 must then be authorized once more, and Google Classroom connections only if you want
  the email suggestions. Back up the database before you upgrade, and prefer a fix in this version to going back.

## Upgrading 1.9.2 to 1.9.3

**Every church should update soon.** Signing up and group records work better, and some pages show fewer contact
details.

Version 1.9.3 adds one migration on each backend and no binding, secret, or cron trigger. Node.js 26.14.0 remains
the minimum. On a day without a children's program:

1. **Back up**, as in [section 2](#2-back-up-before-staging-and-production).
2. **If you use Giving,** let queued annual statements finish first; see
   [Giving](#giving-pledges-and-mission-trips-under-all-campuses).
3. **Check your mail service:** in Cloudflare, **Drop suppressed recipients** must be off for your sending domain, as it
   is by default; see [Account recoveries](#account-recoveries-and-serving-slots).
4. **Get the 1.9.3 source** and run `npm ci`.
5. **Apply the migration before you deploy.** First check that the command will reach the right database, as in
   [section 4](#4-apply-the-reviewed-production-upgrade). It applies every file your database does not have yet, in the
   right order:
   - Cloudflare D1: `npm run db:migrate:remote` applies `0060_signup_email_guard.sql`. Check that the command lists it:
     the setup doctor does not notice a missing migration on D1.
   - Supabase: set `SUPABASE_DB_URL` as in section 4. `npm run db:migrate:supabase` then applies
     `0054_signup_email_guard.sql`.
6. **Ask staff to save their open work, then deploy** with `npm run deploy`, which also builds the site,
   then run `npm run doctor -- --strict`. The strict check also ends with an error code when only manual checks are left.
   The update is fine if it lists no errors and no warnings.
7. **Reload** every open staff page.
8. **Try it:** sign up with an email address that the church does not have yet. This creates a real account, so use an address
   that nobody needs later.
9. **Tell people who got the review message** to [sign up again](#sign-up-and-people-the-church-already-knows). It works
   if the church has not entered their address itself.
10. **Ask group leaders** to check their member lists for people they added by email or phone, and tell team leaders to use
    **Invite to serve** for suggested volunteers. Tell group leaders about the
    [new people search](features/groups.md#how-your-team-uses-it).
11. **Only with several campuses:** check and correct the records of
    [groups](#members-and-events-of-groups-in-another-campus) and of
    [giving, pledges and mission trips](#giving-pledges-and-mission-trips-under-all-campuses).
12. **Only on Supabase:** read the [corrected backup advice](#backup-and-restore-advice-on-supabase) once.
13. **Only if you use the Planning Center synchronization:** look at the
    [connection](#planning-center-synchronization) some hours later.
14. **Look at open account recoveries** under **People → Recovery queue**, as a super administrator. With several
    campuses, select **All campuses** first; see
    [Account recoveries](#account-recoveries-and-serving-slots).

**Going back to 1.9.2.** First read [what this means for open account recoveries](#account-recoveries-and-serving-slots).
If you use the Planning Center synchronization, [pause the connection](#planning-center-synchronization)
first. Deploy the 1.9.2 code and leave the migration in place.
Only the deployed code goes back: the backup and restore commands of 1.9.2 refuse a database with the new migration. Keep a
1.9.3 checkout, and use it for manual backups and for restores. Nothing is lost, and records that you corrected
stay corrected. But the older code again stores some new records in the main campus: those made under **All campuses**, and, for
groups of another campus, people added by email or phone and the event dates that are added automatically. Check the records
again after you return to 1.9.3. New people may also get the review message again, a group page may again say **Saved**
when nobody was added, and team leaders see contact details as in 1.9.2.

From a version older than 1.9.2, also read the section for each version after yours.

### Members and events of groups in another campus

**Who should check.** Churches with several campuses that use Groups in a campus other than the main campus. Churches that always
had one campus have nothing to do. There is no database migration, and the upgrade changes no existing record.

**What happened.** Some records of such a group were stored under the main campus, so the group did not show them while its own
campus was selected. The upgrade stores new records in the campus of their group.

| Record | When it was stored under the main campus |
| --- | --- |
| Members | Added with an email address or a phone number, by anybody. Or added in any way, and approved join requests, while **All campuses** was selected. Join requests sent under **All campuses** too |
| Dates of events | Every date that the hourly job added, and dates of an event saved while **All campuses** was selected. The leader saw the dates end some weeks after the event was last saved |
| Events, files, links to registration events | Added while **All campuses** was selected |
| Attendance links and attendance | Links in the hourly emails did not open for such a group. Attendance recorded under **All campuses** was stored under the main campus |

**Find them** (D1 and PostgreSQL). Both queries only read. The first one lists members, also removed ones:

```sql
-- find-group-members
SELECT m.id AS member_id, m.display_name AS name, m.is_admin, m.removed_at, g.id AS group_id, g.name AS group_name,
  m.campus_id AS stored_campus, g.campus_id AS group_campus
FROM group_members m JOIN groups g ON g.id = m.group_id
WHERE m.campus_id <> g.campus_id
ORDER BY g.id, m.id;
```

The second one counts the other records of each group:

```sql
-- find-group-records
SELECT * FROM (
  SELECT g.id AS group_id, g.name AS group_name,
  (SELECT COUNT(*) FROM group_events x WHERE x.group_id = g.id AND x.campus_id <> g.campus_id) AS events,
  (SELECT COUNT(*) FROM group_event_occurrences x JOIN group_events e ON e.id = x.event_id
    WHERE e.group_id = g.id AND x.campus_id <> g.campus_id) AS dates,
  (SELECT COUNT(*) FROM group_attendance x JOIN group_event_occurrences o ON o.id = x.occurrence_id
    JOIN group_events e ON e.id = o.event_id WHERE e.group_id = g.id AND x.campus_id <> g.campus_id) AS attendance,
  (SELECT COUNT(*) FROM group_attendance_tokens x JOIN group_event_occurrences o ON o.id = x.occurrence_id
    JOIN group_events e ON e.id = o.event_id WHERE e.group_id = g.id AND x.campus_id <> g.campus_id) AS attendance_links,
  (SELECT COUNT(*) FROM group_join_requests x WHERE x.group_id = g.id AND x.campus_id <> g.campus_id) AS join_requests,
  (SELECT COUNT(*) FROM group_files x WHERE x.group_id = g.id AND x.campus_id <> g.campus_id) AS files,
  (SELECT COUNT(*) FROM group_reg_events x WHERE x.group_id = g.id AND x.campus_id <> g.campus_id) AS registration_links
  FROM groups g
) counted
WHERE events + dates + attendance + attendance_links + join_requests + files + registration_links > 0
ORDER BY group_id;
```

If both return nothing, and the query `find-group-registrations` below returns nothing too, you are done.

**Correct them** in this order:

1. [Make a backup](#2-back-up-before-staging-and-production) and install the upgrade.
2. Look through the members that the first query lists. Everybody with an empty `removed_at` belongs to the group again after the
   correction, and with `is_admin` 1 can manage it again.
3. Select **All campuses**, open each of these groups under **Admin → Groups**, and remove the people who should no longer be in it.
   Before the correction, the page lists them only under **All campuses**. Run the first query again: each person you removed now has
   a date in `removed_at`.
4. Run the correction below. An entry that was removed stays removed.
5. Select the campus of the group and check its member list.

Run all of this correction, in the order shown. It changes only records whose campus differs from the campus of their group, so
running it again changes nothing:

```sql
-- correct-group-campus
UPDATE group_members SET campus_id = (SELECT g.campus_id FROM groups g WHERE g.id = group_members.group_id)
WHERE campus_id <> (SELECT g.campus_id FROM groups g WHERE g.id = group_members.group_id);
UPDATE group_events SET campus_id = (SELECT g.campus_id FROM groups g WHERE g.id = group_events.group_id)
WHERE campus_id <> (SELECT g.campus_id FROM groups g WHERE g.id = group_events.group_id);
UPDATE group_join_requests SET campus_id = (SELECT g.campus_id FROM groups g WHERE g.id = group_join_requests.group_id)
WHERE campus_id <> (SELECT g.campus_id FROM groups g WHERE g.id = group_join_requests.group_id);
UPDATE group_files SET campus_id = (SELECT g.campus_id FROM groups g WHERE g.id = group_files.group_id)
WHERE campus_id <> (SELECT g.campus_id FROM groups g WHERE g.id = group_files.group_id);
UPDATE group_reg_events SET campus_id = (SELECT g.campus_id FROM groups g WHERE g.id = group_reg_events.group_id)
WHERE campus_id <> (SELECT g.campus_id FROM groups g WHERE g.id = group_reg_events.group_id);
UPDATE group_event_occurrences SET campus_id = (SELECT e.campus_id FROM group_events e WHERE e.id = group_event_occurrences.event_id)
WHERE campus_id <> (SELECT e.campus_id FROM group_events e WHERE e.id = group_event_occurrences.event_id);
UPDATE group_attendance SET campus_id = (SELECT o.campus_id FROM group_event_occurrences o WHERE o.id = group_attendance.occurrence_id)
WHERE campus_id <> (SELECT o.campus_id FROM group_event_occurrences o WHERE o.id = group_attendance.occurrence_id);
UPDATE group_attendance_tokens SET campus_id = (SELECT o.campus_id FROM group_event_occurrences o WHERE o.id = group_attendance_tokens.occurrence_id)
WHERE campus_id <> (SELECT o.campus_id FROM group_event_occurrences o WHERE o.id = group_attendance_tokens.occurrence_id);
```

Run both queries above again: they return nothing. Then check the member list, as in step 5.

**If the same person is already in the group.** The database allows one active entry for each profile in a group, whatever campus it
is stored under. The correction can therefore not create a second one, and an entry that was removed stays removed. Two entries
appear only if the person was entered a second time in another way, for example by name only, or with a second profile. Keep the
entry with the attendance history and remove the other one on the group's page. Attendance is not moved from one entry to the other.

**What the correction does not move.** A group created while **All campuses** was selected belongs to the main campus, with all its
records, and no query can tell that it was meant for another.
This is so up to 1.9.3; later versions [ask for the campus first](#new-groups-and-prayers). A registration event created on a group's page under **All campuses**
stays in the main campus too, and one of another campus that was linked there stays in its own. The group does not show either. This
query lists them:

```sql
-- find-group-registrations
SELECT g.id AS group_id, g.name AS group_name, g.campus_id AS group_campus, e.id AS event_id, e.campus_id AS event_campus
FROM group_reg_events l JOIN groups g ON g.id = l.group_id JOIN reg_events e ON e.id = l.reg_event_id
WHERE e.campus_id <> g.campus_id
ORDER BY g.id, e.id;
```

If nobody has signed up, create the event again on the group's page in the right campus and deactivate the old one. If people have
signed up, keep it: it works in its own campus, and you find it there under **Registration**.

### Backup and restore advice on Supabase

**Who should check.** Churches on Supabase that already acknowledged **Backups** or **Restore drill** in the
**Launch checklist**. The old advice told them to practice with `npm run restore`, which refuses Supabase's own exports and
managed backups. The checklist hides its advice while a check is acknowledged, and the upgrade keeps your acknowledgements.

**What to do once.** Read the corrected advice in [section 2](#2-back-up-before-staging-and-production). Then check that your backup can really
be restored: follow Supabase's restore procedure in a separate project, and compare the row counts with the source. Churches
on D1 have nothing to do. There is no database migration.

### Giving, pledges and mission trips under All campuses

**Who should check.** Churches with several campuses that use Giving, Pledges or Missions, if a super administrator ever
worked while **All campuses** was selected. That is their normal view until they choose a campus. Churches that always
had one campus have nothing to check. There is no database migration, and the upgrade changes no existing record.

**What changes.** Recording a check or cash gift, adding or changing a fund, queueing statements, saving the statement
details, and creating a pledge campaign or a mission trip ask for one campus first. Reading under **All campuses** works
as before. An existing pledge, campaign or trip stays in its own campus, also when it is edited under **All campuses**.
While one campus is selected, **Giving → Reconciliation** compares only that campus's payments with Stripe.

**What may be wrong from before the upgrade:**

| Record | What happened | How to find it |
| --- | --- | --- |
| Check and cash gifts | Stored under the main campus although the fund belongs to another | **Giving → Reconciliation** lists every such gift |
| Annual statements | Queued for the main campus only. Donors of other campuses got none, or a wrong amount | Not marked in the database: ask who queued them, and whether a campus was selected |
| Default fund | Only one campus kept its default | Look at **Giving → Funds** in each campus |
| New funds, new pledge campaigns, statement details | Saved for the main campus | Look at them in the main campus. No list shows them; see below for campaigns |
| Names of funds | A name added in another language was stored under the main campus | The name and description are missing in **Giving → Funds** of the fund's campus. Do not enter them again: saving would replace the stored description with an empty one. Correct them in the database, see below |
| Online gifts to another campus's fund | Paid in Stripe, not recorded | Select **All campuses** and open `/admin/stripe-events`: the status is ignored, the outcome `campus_mismatch`. Compare with the Stripe dashboard |
| Pledges | Stored under the main campus although the campaign belongs to another | **Giving → Reconciliation**, or the query below on D1. Run the correction right after the upgrade |
| Recurring gifts | Stored under the main campus although the fund belongs to another | **Giving → Reconciliation** lists them by subscription number |
| Mission trips | New trips, texts and photos stored under the main campus | **Giving → Reconciliation** lists some of them; see below |

**Online gifts that were not recorded.** This happened only when a super administrator gave while **All campuses** was
selected. The money arrived in Stripe, the donor got Stripe's receipt if you send them, and the gift is missing here.

The upgrade makes them recordable: a payment now takes the campus of its fund, also when Stripe names another campus. New
payments of such a recurring gift are recorded without any change in Stripe. The ones ignored before need a replay:

1. *Find them.* Select **All campuses**, open `/admin/stripe-events` and choose the status **Ignored**. Look for the
   outcome `campus_mismatch` with the types `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
   `checkout.session.async_payment_failed` and `invoice.paid`. Find each one in the Stripe dashboard by the event's
   number, or by the day and time if Stripe no longer shows the event. The metadata of the checkout or the subscription
   names the fund (`fund_id`): the number after `edit=` in the address when you edit the fund. Each
   Church4Christ installation needs its own Stripe account. If another website uses this one too, make sure that the payment was
   made on this site.
   **Giving → Reconciliation** lists single gifts only if the optional Stripe tables are connected, for at most the last 90
   days, and never recurring ones.
2. *Check that nobody entered the payment by hand.* Select the campus of the fund and look through its gifts. Never do both for
   one payment: the software cannot tell that they are the same, and the gift would count twice. If you have
   entered the payments of a recurring gift by hand until now, stop with the first payment after the upgrade.
3. *Replay it.* This works for 90 days after the event was ignored. For a single gift, choose **Replay** for its
   `checkout.session.completed` event. For a recurring gift, do that first too, so that the donor can manage it under
   **My giving**, and then replay each earlier `invoice.paid` event. For a bank payment, replay its later
   `checkout.session.async_payment_…` event as well. The gift is stored in the campus of its fund with its real payment date,
   and only once. Replaying sends no email. Check the result under the status **Processed**: the outcome is `gift_recorded` for
   a payment and `recurring_started` for the start of a recurring gift. An event that is still **Ignored** recorded nothing.
4. *Then replay its refunds and disputes.* Look in Stripe whether the payment was refunded or disputed. Without this step the
   gift counts in full.
   - The refund of a single gift (`charge.refunded`) has the status **Failed** and the outcome `gift_not_visible`: replay it
     after the gift. If it is still **Pending**, it is retried automatically.
   - The refund of a recurring gift, and every dispute, has the status **Ignored** and the outcome `not_our_charge`.
   - Replay the events of a dispute in the order in which they happened: `charge.dispute.created` first, then
     `charge.dispute.closed`. The page lists the newest first.
   - Afterwards compare the refunded amount and the status of the gift under **Giving** with Stripe.
5. *A payment that was ignored more than 90 days ago can only be entered by hand.*
   - Check in Stripe that it is a real, completed payment, not a test, and in the currency Giving uses here.
   - Under **Giving**, in the campus of the fund, record it for the donor and the fund, with the day of the payment and the
     amount left after any refund. There is no choice for online gifts: take **Cash** or **Check**, and write `Online gift`
     and Stripe's payment number (`pi_…`) in the note. Leave it out when you compare cash and checks with a bank deposit.
   - It then counts once, in the totals and in the donor's annual statement. Saving it sends no email.
   - A later refund or dispute in Stripe does not reach this gift. It has to be corrected in the database.
   - **Reconciliation** keeps listing the payment as missing while it is in the chosen period. Do not enter it again.

**Move a recurring gift to a fund of another campus.** No page here can do that. In Stripe, change `fund_id` in the
subscription's metadata to the number of the new fund, and `campus_id` to the number of its campus: select that campus, and the
source of any staff page names the number in `<meta name="page_campus">`. The campus here follows the fund, but both should
agree in Stripe. Every payment that Stripe reports afterwards goes to the new fund, also a late one for an earlier month.

**A super administrator who gives online to another campus** gets an annual statement from it only if they belong to that campus.
Add it to them under **Admin → Campuses**. The gift itself is recorded correctly either way.

**Closed campuses.** A closed campus cannot be selected. Its funds are no longer offered on the give page. While two or more
other campuses are active, its funds cannot be changed or switched off, and a late check for a closed campus can never be
entered. Before you close a campus, enter its last checks and switch off its funds. If something is still missing later, the
campus has to be made active again in the database for that time.

**Before every correction in the database:** [make a backup](#2-back-up-before-staging-and-production). Write down who
corrected which records, when, and why, and keep that note with your financial records, because such a correction leaves
no entry in the audit log. Afterwards, select **All campuses** and check the result in **Giving → Reconciliation**. That page only
reads. While a single campus is selected, it shows only records that belong to that campus.

**Correct a gift.** No page can move, edit or delete a gift. Someone with access to the PostgreSQL database has to do it:

1. Select **All campuses**, open **Giving → Reconciliation**, and write down the gift numbers. A listed gift is missing from
   the totals by fund, the export and the statements of both campuses.
2. Compare each gift with your paper records. Usually the fund is right and the campus is wrong. If the wrong fund was
   chosen, the correction below does not apply: the fund has to be changed instead.
3. [Back up the database](#2-back-up-before-staging-and-production), and write down who corrects which gifts and why.
4. Put the checked gift numbers in place of `0` and run:

   ```sql
   -- correct-gift-campus
   UPDATE gifts SET campus_id = (SELECT f.campus_id FROM funds f WHERE f.id = gifts.fund_id)
   WHERE id IN (0);
   ```

5. Open **Giving → Reconciliation** again under **All campuses**. The corrected gifts are gone from the list.
6. A statement lists only people who belong to the campus. Select the campus of the fund and look the donor up under
   **People**. If they are missing, add the campus to them under **Admin → Campuses**.

**Make statements again.** Statements already sent for a year with such a gift, or queued under **All campuses**, may be
wrong. After the correction, select each affected campus and queue the year again under **Giving → Giving statements**. **This
sends a new email to all donors of that campus** who have an email address and tax-deductible gifts in that year, also to
those whose statement was right. One donor cannot be picked. The email contains no amounts, and the statement page
always shows the current records, so an earlier link shows the corrected amount too. Links sent before the upgrade do
not name a campus: a donor of several campuses selects the right one first. Tell donors who already printed or used a
statement. Let queued statements finish before the upgrade: a batch queued under **All campuses** still goes out for the main campus.

**Names of funds** (PostgreSQL). After a backup, this brings names and descriptions back to the campus of their fund. It can be
run again without harm:

```sql
-- correct-fund-names
UPDATE fund_i18n SET campus_id = (SELECT f.campus_id FROM funds f WHERE f.id = fund_i18n.fund_id)
WHERE campus_id <> (SELECT f.campus_id FROM funds f WHERE f.id = fund_i18n.fund_id);
```

**Recurring gifts** (PostgreSQL). New payments already follow the fund. After a backup, this corrects the stored entry:

```sql
-- correct-recurring-campus
UPDATE recurring_gifts SET campus_id = (SELECT f.campus_id FROM funds f WHERE f.id = recurring_gifts.fund_id);
```

**Pledges** (D1 and PostgreSQL). Check them, and run the pledge correction below, right after the upgrade. This finds pledges
of which the entry, a planned gift or a line of the history is under another campus than the campaign:

```sql
-- find-pledge-campus
SELECT p.id, p.code, p.campus_id AS pledge_campus, c.campus_id AS campaign_campus
FROM pledges p JOIN pledge_campaigns c ON c.id = p.campaign_id
WHERE p.campus_id <> c.campus_id
  OR EXISTS (SELECT 1 FROM pledge_installments i WHERE i.pledge_id = p.id AND i.campus_id <> c.campus_id)
  OR EXISTS (SELECT 1 FROM pledge_events e WHERE e.pledge_id = p.id AND e.campus_id <> c.campus_id);
```

Until they are corrected, read and edit such pledges under **All campuses**. While one campus is selected, saving a changed
plan can fail without changing anything, sending the same online form again can end in an error, and an additional pledge can
be refused because the earlier one is not found.

A new campaign that was meant for another campus: if it has no pledges, set it to **Archived** and create it again in the
right campus. If it has pledges, move it in this order:

1. [Make a backup](#2-back-up-before-staging-and-production).
2. Run `move-campaign`, with the number of the right campus in place of the first zero and the number of the campaign (from its
   address, `/admin/pledges/…`) in place of the second.
3. Run `correct-pledge-campus` below immediately. It moves the texts, pledges, planned gifts and history to the new campus.
4. Only then open the campaign in its new campus, check its texts in every language, and choose a fund of that campus.

Nobody should open or save the campaign between steps 2 and 3: its texts are missing in the new campus until then, and saving
would replace the stored texts with empty ones. A campus number that does not exist changes nothing. If the campus already
has a campaign with the same web address, the database refuses the change; give one of them another address first:

```sql
-- move-campaign
UPDATE pledge_campaigns SET campus_id = c.id, fund_id = NULL
FROM campuses c
WHERE c.id = 0 AND pledge_campaigns.id = 0 AND pledge_campaigns.campus_id <> c.id;
```

A campaign belongs to one campus, so its texts, pledges, planned gifts and history follow it. After a backup, run:

```sql
-- correct-pledge-campus
UPDATE pledge_campaign_i18n SET campus_id = (SELECT c.campus_id FROM pledge_campaigns c WHERE c.id = pledge_campaign_i18n.campaign_id);
UPDATE pledges SET campus_id = (SELECT c.campus_id FROM pledge_campaigns c WHERE c.id = pledges.campaign_id);
UPDATE pledge_installments SET campus_id = (SELECT p.campus_id FROM pledges p WHERE p.id = pledge_installments.pledge_id);
UPDATE pledge_events SET campus_id = (SELECT p.campus_id FROM pledges p WHERE p.id = pledge_events.pledge_id);
```

A campaign listed in **Giving → Reconciliation** may instead be linked to a fund of another campus. After this
correction, open it in its campus and choose a fund.

**Mission trips** (D1 and PostgreSQL). A trip created under **All campuses** was stored under the main campus, complete
with its texts and photos. **Reconciliation** lists it only if it is linked to a fund of another campus, so look at
**Mission trips** in the main campus. The simplest correction is to select the right campus, create the trip there again, and delete the other one.

A trip of another campus that was edited under **All campuses** can miss new texts or photos in its own campus. Do not type
them in again there: the new input would replace the stored text. After a backup, this brings them back:

```sql
-- correct-trip-campus
UPDATE mission_trip_i18n SET campus_id = (SELECT t.campus_id FROM mission_trips t WHERE t.id = mission_trip_i18n.trip_id);
UPDATE mission_trip_photos SET campus_id = (SELECT t.campus_id FROM mission_trips t WHERE t.id = mission_trip_photos.trip_id);
```

A trip can also be linked to a fund of another campus. Its page then has no **Support this mission** button. Open the trip
in its campus, choose a fund, and save.

### Sign-up and people the church already knows

**What to do.** Apply the migration **before** you deploy: D1 `migrations/0060_signup_email_guard.sql`
(`npm run db:migrate:remote`), or Supabase `migrations-supabase/0054_signup_email_guard.sql`
(`npm run db:migrate:supabase`). It replaces one trigger on D1 and one function on Supabase. It changes no table and no row.

**What changes.** A sign-up no longer waits for a check that nobody can finish. A new account is compared by its confirmed
email address only. An address that belongs to a profile, a household or a Planning Center record still goes to review, also
when the profile is deleted or the address was used in the past. If the address belongs to an active account in the
same campus, the code signs the person in. A deactivated account, or one that belongs only to another campus, goes to review.

**People who got the review message before.** Tell them to sign up again with the same address. They are let in if no profile,
household or Planning Center record has the address. Their old request stays in the database and needs no action.
People whom staff added or imported, and people with a visitor card, cannot sign up with that address in 1.9.3. From 1.9.4 on, a super administrator
decides about them under [Sign-ups to check](#sign-ups-to-check).

**The name and email index.** This release improves index maintenance. Nothing has to be done: the next sign-up brings the
index up to date. If more than about 1,000 people are waiting, some
sign-ups are asked for the same code again until it is ready.

**If the code is deployed without the migration.** Sign-up works, but some people are asked for the same code
again and again. Apply the migration; a new deployment is not needed.

**Going back to v1.9.2.** Deploy the v1.9.2 code and leave the migration in place. The older code makes the stricter
comparison itself, so sign-up behaves as it did in v1.9.2. Accounts created meanwhile stay valid.

### Planning Center synchronization

For churches that use the [synchronization](deploy.md#9-optional-configure-planning-center-synchronization), not the
import plugin. This part needs no database migration, binding, or secret.

- **Look at the connection** under **People → Planning Center** some hours after the update, as a super administrator. It should not show
  `sync_failed`, and **Last success** should be recent. That does not mean that everybody has been processed. A connection
  that had stopped continues by itself. With many people, reading the whole list again takes hours; see the limits in the
  deployment guide. No page shows the open review cases yet.
- **Before you go back to 1.9.2 or an earlier version,** pause the connection and let a running synchronization end; it
  takes a few minutes at most. Sign in again right before: pausing works only for ten minutes after signing in. Otherwise the page
  says **Unable to update**, and the connection is not paused. Check that its state is `paused`. Keep the connection paused for as long as the old version is installed. Those versions stop
  when several people wait in line, and again at the next changed or deleted person. They also ignore open questions and can link the
  other person even when nothing changes. Resume the connection once a later version is installed again. Then check in
  Planning Center that the webhook subscription is still active: a paused connection answers "not found" (404), and
  Planning Center may switch the subscription off.

### Account recoveries and serving slots

This part needs no database migration and no new setting.

- **Before the upgrade,** check in Cloudflare that **Drop suppressed recipients** is off for your sending domain, as it is by
  default. With it, a notice that Cloudflare drops counts as sent.
- **Open account recoveries** follow the [rule for the waiting period](features/member-identity.md#waiting-period-between-the-two-approvals)
  from the upgrade on. Open the case page: after the first approval, it shows when the second approval is possible, or what is
  missing. Answers of the mail service from before the upgrade do not count, so for an address that Cloudflare refuses, a new request may be needed.
- **Notices that are still waiting** go out when somebody opens the case page, or in the first hourly job after the upgrade, also
  if the first approval was given earlier. The waiting
  period then counts from that email. Recoveries completed in the last seven days get their completion notice too.
- **Check completed recoveries once after the upgrade.** Recoveries completed more than seven days before it get no notice
  afterwards. Ask each of these people once whether they requested the new address. This query lists all completed recoveries, the
  newest first. It only reads:

  ```sql
  SELECT c.id, p.display_name AS name, c.state, c.resolved_at
  FROM identity_recovery_cases c LEFT JOIN people p ON p.id = c.person_id
  WHERE c.state = 'approved' ORDER BY c.resolved_at DESC;
  ```

- **Ended recovery requests** leave the recovery queue in the first hourly job after the upgrade and get an entry in the audit history.
- **Serving slots.** To schedule more people than a slot needs, first raise its number of people needed. A slot that
  already holds more people keeps them.
- **Going back to 1.9.2.** Complete open recovery requests before, or leave them without a further approval until a later version is
  installed again; a request ends after seven days. 1.9.2 applies other rules to the waiting period and its notices,
  so give no approval there. Requests that 1.9.3 marked as expired stay expired.

## Upgrading 1.9.3 to 1.9.4

**Every church should update soon.** Sign-in, sign-up and registration for free events work for more people, and this version has
stronger safeguards for emailed codes, sign-in, account recovery and permissions.

Version 1.9.4 adds one migration on each backend and no binding, secret, or cron trigger. Node.js 26.14.0 remains
the minimum. **The migration and the deployment belong together:** plan a quiet time without a children's program in which nobody edits
the site, and do steps 3 to 6 without a break.

1. **Get the 1.9.4 source** and run `npm ci`, then `npm run build`. If the build fails, solve that first: the live site has not changed yet.
2. **Check the target.** Make sure that the commands will reach the right database, as in
   [section 4](#4-apply-the-reviewed-production-upgrade).
3. **Ask everybody to save their work and to stop editing** content, settings and the menu until you say that the upgrade is done. See
   [why](#portuguese-becomes-two-languages).
4. **Back up**, as in [section 2](#2-back-up-before-staging-and-production).
5. **Apply the migration.** It applies every file your database does not have yet, in the right order:
   - Cloudflare D1: `npm run db:migrate:remote` applies `0061_pt_br_locale.sql`. Check that the command lists it:
     the setup doctor does not notice a missing migration on D1.
   - Supabase: set `SUPABASE_DB_URL` as in section 4. `npm run db:migrate:supabase` then applies
     `0055_pt_br_locale.sql`.
6. **Deploy right after it** with `npm run deploy`.
7. **Reload** every open admin page, and only then edit again. Run `npm run doctor -- --strict`. The strict check also ends with
   an error code when only manual checks are left. The update is fine if it lists no errors and no warnings.
8. **Try it:** open a private window, ask for a sign-in link and use it. Stay signed in in your usual window until this works.
9. **Only if you use Portuguese:** check the [language settings, menu and pages](#portuguese-becomes-two-languages).
10. **Decide about waiting sign-ups** under [**People → Sign-ups to check**](#sign-ups-to-check), as a super administrator. To decide, you
    confirm your own email address with a code, so check first that the site can send email. Look there regularly
    from now on: the site does not tell staff about a new one.
11. **Look at what your church uses:** [Registration](#guest-registrations-with-a-known-address) with
    [My events](#registrations-under-my-events), [Newcomers](#newcomer-cards), [serving teams](#serving-teams), and the
    [prayers of the member portal](#new-groups-and-prayers).
12. **Only with several campuses:** run the queries for earlier records. They only read, and the notes beside them say what to do with a result:
    - [registrations of guests](#guest-registrations-with-a-known-address),
    - [statuses and fields of newcomer cards](#newcomer-cards),
    - [serving teams and dates](#serving-teams), which has several steps,
    - [prayers and event admins](#new-groups-and-prayers). No query can find a group that was meant for another campus; look through the list.

    Then read [Links in emails](features/multi-campus.md#request-resolution) and decide whether to keep the default.

**Going back to 1.9.3.** Deploy the 1.9.3 code and leave the migration in place. Before you do:

- **Portuguese:** the older code runs without it, and **pages made with the page builder that have a Portuguese text are empty in every
  language**. Read [Going back](#portuguese-becomes-two-languages) at the end of that section first. Churches that never offered
  Portuguese, and have no Portuguese texts, people or newcomer cards, are not affected.
- **Sign-ups to check:** put addresses back first if you want to undo such a decision, see [that section](#sign-ups-to-check).
- **Backups:** the backup and restore commands of 1.9.3 refuse a database with the new migration. Keep a 1.9.4 checkout, and use it for
  manual backups and for restores.
- **Several campuses:** the older code again stores new groups and prayers made under **All campuses**, and registrations of guests who confirm
  a code, in the main campus. Run the queries again after you return to 1.9.4.

Records that you corrected stay corrected.

From a version older than 1.9.3, also read the section for each version after yours.

### Portuguese becomes two languages

**Who should read this.** Everybody has one migration to apply. The rest concerns churches that use Portuguese, or that saved
Portuguese texts at some time.

**What changes.** Until now `pt` meant Brazilian Portuguese. Brazilian Portuguese now has its own code, `pt-BR`, and `pt` is European
Portuguese. A church that offered Portuguese offers Brazilian Portuguese after the upgrade, with the same texts as before.
European Portuguese stays off until an administrator turns it on under **Settings → Languages**. Its interface text is an
AI-assisted first version that no native speaker has checked yet.

**What to do.**

1. Ask everybody to stop editing, then back up. Apply the migration with the normal step: D1 `migrations/0061_pt_br_locale.sql`
   (`npm run db:migrate:remote`), or Supabase `migrations-supabase/0055_pt_br_locale.sql`
   (`npm run db:migrate:supabase`). There is no new setting, binding, secret, or cron trigger.
2. **Deploy right after the migration.** Until then the older code does not know `pt-BR`: it hides Portuguese, sends `/pt/`
   addresses to the default language. Other public pages and menus work as before. The list of newcomers and the people
   export do not open while they hold a Portuguese record.
   **Nobody should edit content, settings or the menu in this time:** saving an announcement, an event or a page there
   deletes its Portuguese text, even if only the English was changed, and saving the settings turns Portuguese off. If that
   happened, turn on **Português (Brasil)** under **Settings → Languages** after the deployment.
3. After the deployment, reload every admin page that was open.
   - A page opened before the migration is safe to save: its Portuguese text is stored as Brazilian. To clear a
     Portuguese text, reload the page first.
   - An announcement, event or page that was opened **between** the migration and the deployment shows no Portuguese
     text, and saving it still deletes that text.
   - The form builder of a registration event that was opened in that time shows none either. Typing one Portuguese text
     there and saving removes the other Portuguese texts of that question or ticket type.
   - On an open people import page, `pt` now means European Portuguese, so start the import again.
4. Check **Settings → Languages**, the menu, the home page under `/pt-BR/`, and one saved email template.

**What moves from `pt` to `pt-BR`.** The enabled languages and the default, the church's name, tagline and service times,
menu labels, page-builder texts and their saved versions, all translated content, the language of people, registrations,
newcomer cards, pledges, prayer sheets and testimonies, and the language in saved import mappings. Where a text exists under both codes,
the `pt-BR` text stays in use and the `pt` text is kept beside it. Running the migration again changes nothing.
Menus and page-builder texts move with the first request after the deployment, because the older code cannot read a page
that names `pt-BR`.

Three tables with sign-in and payment steps in progress may not be changed afterwards. Their rows keep `pt`, and the site reads them as Brazilian
Portuguese while only that one is on.

**If the older code saved something in Portuguese after the migration,** for example a registration in the minute before the
deployment, the new code moves it once, with the first request. A member who saved a profile in that minute gets
Portuguese back. If somebody turned Portuguese on again in the older version, it becomes Brazilian Portuguese too: texts
typed there replace the earlier ones, and fields left empty keep them, except in announcements, events and pages (see step 2). Languages that somebody turned off there stay off.

**Old addresses and links.** While only one kind of Portuguese is on, `/pt/…` and `/pt-BR/…` both lead to that one. Links in
emails, private registration links, sign-in links, QR codes and calendar feeds keep working, with everything after the
question mark. Forms that were open during the upgrade arrive too. When a church turns on both, `/pt/…` shows the European pages, also for an old link.
An old language choice in the browser still means Brazilian Portuguese.

**The member app.** An app that somebody installed from `/pt/app/` keeps working, but its pages open with the browser's address bar.
To get rid of it, remove the app and install it again.

**Files that you keep yourself.** In a people import, `pt` in the language column now means European Portuguese. For
Brazilian members write `pt-BR`. Do not change `pt` in the `church.config.json` or `.church/preferences.json` of an installation that
already runs: they only record the first setup. If you saved onboarding answers with Portuguese but have not installed yet, run
`npm run onboard` again and choose the Portuguese you want.

**Going back.** The older code does not know `pt-BR`. It runs on the migrated database without Portuguese, and **shows page-builder
pages with a Portuguese text empty, in every language**; menu links with a Portuguese label disappear in every
language. Do not save the menu there, or these links are lost for good. The list of newcomers and the people export do not open while they hold a Portuguese record. **Do not edit announcements, events, pages, the menu or
settings there: saving one deletes its Portuguese text, or turns Portuguese off.** A person whose profile is saved there loses a Portuguese
language choice. Everything that nobody saved comes back when you deploy the new version again. To run the older version with
Portuguese, or for more than a short time, restore the backup from before the migration. Links with `/pt-BR/` in emails that 1.9.4 sent
do not open in 1.9.3. A restored backup does not have anything that was saved after it, see [section 5](#5-recovery-boundaries).

### Sign-ups to check

**What to do.** There is no migration. After the deployment, open **People → Sign-ups to check** as a super administrator. The list
also has sign-ups from before this version, but not event registrations or gifts, so it can be long at first. Decide the newest ones first: those people are
waiting for an answer.

**What each decision does** is described in
[Sign-ups to check](features/people-households.md#sign-ups-to-check). Each one sends the person an email, except
**Close**. Check that email works before you decide many requests.

**Going back.** Deploy the older code. Decisions stay valid, and open requests keep waiting, but there is no page for them.
A profile whose address went to a different person keeps its placeholder address; put the address back **before** you go back,
if you want to undo that.

### Guest registrations with a known address

**Who should check.** Churches that use Registration. There is no database migration.

**What changes.** A guest who registered with an address that the church already had, for example from People, an import or a visitor
card, was told that the right code was invalid, and nothing was stored. A registration for a free event is now stored
without a link to a person, and staff who may open People see **May be somebody you know** on it. See the
[registration guide](features/registration.md#signing-up). For a paid event or a gift, the page now asks such a guest to
contact the church office.

**What to do once.** Earlier tries cannot be brought back. This query only reads, and counts them for each event (D1 and
PostgreSQL). `addresses` counts each email address once and leaves out addresses that have a registration for the event.

```sql
-- count-unstored-registrations
SELECT e.id AS event_id, e.starts_at, t.title,
  COUNT(DISTINCT o.normalized_email) AS addresses, COUNT(*) AS tries
FROM identity_registration_continuations c
JOIN identity_business_intents i ON i.intent_id = c.intent_id
JOIN identity_source_records s ON s.id = i.source_record_id
JOIN identity_observations o ON o.id = s.observation_id
JOIN reg_events e ON e.id = c.event_id
LEFT JOIN reg_event_i18n t ON t.event_id = e.id AND t.locale = 'en'
WHERE c.state = 'review' AND NOT EXISTS (
  SELECT 1 FROM registrations r WHERE r.event_id = c.event_id
    AND (lower(r.email) = o.normalized_email OR r.submission_key = 'continuation:' || c.intent_id))
GROUP BY e.id, e.starts_at, t.title
ORDER BY e.starts_at, e.id;
```

If it returns nothing, you are done. For an event that is still to come, expect that some people believe they are registered: ask at
the event, and keep some places or meals if you can. Until 1.9.2, guests whose address the church did not have could also be
turned away, so the number can include them. After the upgrade, the query also counts guests of paid events who were asked
to contact the office, and guests who were told that the event is full.

**Several campuses.** Registrations of guests who confirmed their address with a code were stored under the main campus, also for an
event of another campus, so staff of that campus did not see them. New ones are stored under the campus of the event. This query only reads, and
lists earlier ones (D1 and PostgreSQL):

```sql
-- find-registrations-in-another-campus
SELECT r.id AS registration_id, r.event_id, r.confirmation_no, r.campus_id AS stored_campus, e.campus_id AS event_campus
FROM registrations r JOIN reg_events e ON e.id = r.event_id
WHERE r.campus_id <> e.campus_id
ORDER BY r.event_id, r.id;
```

If it returns nothing, you are done. Otherwise a super administrator sees these people with **All campuses** selected and can tell
the staff of that campus. The upgrade does not change them, and this version has no statement that moves them. They still count for the limits of the event and its ticket types when a guest
registers. The staff of that campus do not see them, so its list can show free places although the event is full.

As long as an event has such earlier registrations and a waitlist, a cancellation can move up the next person of one campus only,
and may go over the limit of the event or of a ticket type. This was so before. Until the event is over, a super
administrator checks its waitlist with **All campuses** selected.

### Newcomer cards

**Who should check.** Churches that use Newcomers. There is no database migration.

**What changes.** A card whose contact details need a check was not stored. It is now stored without a link to a person and marked
**Not linked** in the queue. The form also says when a card was not received; before, it thanked the visitor. Cards that were not
stored before the upgrade cannot be brought back, so ask your welcome team whether somebody waited for an answer.

**What to do once.** Outside the US and Canada, set the default country calling code in the
[text message settings](sms.md). It completes phone numbers typed without `+`, also when text messages are off.

**Several campuses.** The form and the queue did not work in campuses other than the main one, because the statuses and fields belonged
to the main campus. They are now shared by all campuses. Changes that a super administrator made to them while another campus was
selected may carry that campus's number. These rows now count everywhere: an active field appears on the form of every campus, and a
required one has to be answered there. This query only reads and lists them (D1 and PostgreSQL):

```sql
-- find-newcomer-settings
SELECT 'status' AS kind, id, key, active, campus_id FROM newcomer_statuses WHERE campus_id <> 1
UNION ALL
SELECT 'field' AS kind, id, key, active, campus_id FROM newcomer_fields WHERE campus_id <> 1
ORDER BY kind, id;
```

If it returns nothing, you are done. Otherwise open **Newcomers → Newcomer settings** and switch off what not every campus should use.
Cards that already use it keep it. The campus number itself no longer has any effect and needs no correction.

### Serving teams

**Who should check.** Churches that use the volunteer module. There is no database migration and no new setting.

**What changes.** Team leaders add, invite and approve active adults of the team's campus. Young helpers under 18 are added, invited
and approved by staff with the **Volunteer ministry** permission (the Serve grant) or a super administrator, after a confirmation. People who are already in a team stay in it.
See [who can be added](features/volunteer-serve.md#how-your-team-uses-it).

Only active members of the team who belong to its campus can be assigned to a date, whoever assigns them. Dates that people already
have stay, also for somebody who is not in the team. Add a person who helps once to the team before you assign them.

Somebody whose membership in the campus has ended stays in the lists of those who manage the team or the plan, with the note
*not in this campus now* and a button to remove them. Schedules are changed by staff with the Serve grant and by the leaders of the team.

**What to do once.** Open **Volunteer console → Applications** as staff with the Serve grant. Applications that wait for these staff come first.
Make sure that somebody in each campus has the Serve grant, and tell team leaders whom to ask about young helpers.

**Audit history.** From this version on, each person who is added to a team or removed from it has an entry. Earlier changes have none.
This query only reads and lists the newest entries (D1 and PostgreSQL):

```sql
-- list-team-changes
SELECT e.created_at, e.event_type, e.campus_id, e.metadata_json,
       subject.display_name AS person, actor.display_name AS changed_by
FROM identity_audit_events e
LEFT JOIN people subject ON subject.id = e.subject_person_id
LEFT JOIN people actor ON actor.id = e.actor_person_id
WHERE e.event_type IN ('team_member_added', 'team_member_removed')
ORDER BY e.id DESC LIMIT 100;
```

`metadata_json` holds the number of the team. The times are in UTC.

**New teams, ministries and service types.** With more than one active campus, a new team belongs to the campus of its ministry. While
**All campuses** is selected, the pages ask for a campus before a team without a ministry, a new ministry or a new service type is
created. A service type that exists is edited in its own campus.

**Campus of older entries.** Only for churches with more than one campus. Entries that were made earlier while **All campuses** was
selected can name the main campus instead of their own. Only people of the campus of the team can be added to a team and assigned to
its dates, so check this once. Follow the steps in this order. All queries here only read, and everything works on D1 and PostgreSQL.

*Step 1: teams.* The first query lists teams whose campus differs from their ministry, positions that differ from their team, and
active members who do not belong to the campus of their team, with a campus they belong to:

```sql
-- list-team-campus-differences
SELECT 'team' AS entry, tm.ministry_id, tm.id AS team_id, CAST(NULL AS INTEGER) AS position_id, CAST(NULL AS INTEGER) AS person_id,
       tm.campus_id AS stored_campus, mi.campus_id AS other_campus
FROM teams tm JOIN ministries mi ON mi.id = tm.ministry_id
WHERE tm.campus_id <> mi.campus_id
UNION ALL
SELECT 'position', tm.ministry_id, tm.id, pos.id, NULL, pos.campus_id, tm.campus_id
FROM positions pos JOIN teams tm ON tm.id = pos.team_id
WHERE pos.campus_id <> tm.campus_id
UNION ALL
SELECT 'member outside the campus', tm.ministry_id, tm.id, NULL, own.person_id, tm.campus_id,
       (SELECT MIN(cm.campus_id) FROM campus_memberships cm WHERE cm.person_id = own.person_id AND cm.active = 1)
FROM team_members own JOIN teams tm ON tm.id = own.team_id AND tm.deleted_at IS NULL
JOIN people p ON p.id = own.person_id AND p.active = 1 AND p.deleted_at IS NULL
WHERE NOT EXISTS (SELECT 1 FROM campus_memberships cm
                  WHERE cm.person_id = own.person_id AND cm.campus_id = tm.campus_id AND cm.active = 1)
ORDER BY 1, 2, 3, 4, 5;
```

*Step 2: dates.* The second query lists service dates, needed positions, assignments and team members that differ from their schedule
or team:

```sql
-- list-campus-differences
SELECT 'service date' AS entry, p.id AS plan_id, CAST(NULL AS INTEGER) AS team_id, CAST(NULL AS INTEGER) AS position_id,
       CAST(NULL AS INTEGER) AS person_id, p.campus_id AS stored_campus, st.campus_id AS expected_campus
FROM plans p JOIN service_types st ON st.id = p.service_type_id
WHERE p.campus_id <> st.campus_id
UNION ALL
SELECT 'needed position', pp.plan_id, pos.team_id, pp.position_id, NULL, pp.campus_id, p.campus_id
FROM plan_positions pp JOIN plans p ON p.id = pp.plan_id JOIN positions pos ON pos.id = pp.position_id
WHERE pp.campus_id <> p.campus_id
UNION ALL
SELECT 'assignment', ra.plan_id, pos.team_id, ra.position_id, ra.person_id, ra.campus_id, p.campus_id
FROM roster_assignments ra JOIN plans p ON p.id = ra.plan_id JOIN positions pos ON pos.id = ra.position_id
WHERE ra.campus_id <> p.campus_id
UNION ALL
SELECT 'team member', NULL, own.team_id, NULL, own.person_id, own.campus_id, tm.campus_id
FROM team_members own JOIN teams tm ON tm.id = own.team_id
WHERE own.campus_id <> tm.campus_id
UNION ALL
SELECT 'team of another campus', p.id, pos.team_id, pp.position_id, NULL, tm.campus_id, st.campus_id
FROM plan_positions pp JOIN plans p ON p.id = pp.plan_id JOIN service_types st ON st.id = p.service_type_id
JOIN positions pos ON pos.id = pp.position_id JOIN teams tm ON tm.id = pos.team_id
WHERE tm.campus_id <> st.campus_id
ORDER BY 1, 2, 3, 4, 5;
```

**If both queries return no rows, skip the corrections and run only the two queries at the end of this section.** A single member outside the campus can also be somebody who moved
away: remove them on the page of the team, or add them to the campus. But if most members of a team are listed, or the team itself is,
then the ministry or the team was stored in the wrong campus. And if the second query lists `team of another campus`, compare the team
and the service type: either of them can be the wrong one. Whenever a ministry, a team or a service type was stored in the wrong
campus, do not remove people or positions. Go on with step 3, also if the ministry itself is right already.

*Step 3: move a ministry to its campus.* Do this for one ministry at a time, and only when you are sure where it belongs. In the
examples, replace `12` with the number of the ministry and `2` with the number of its right campus. Look first at the service types
that its positions are used on and that are in another campus:

```sql
-- list-ministry-service-types
SELECT st.id AS service_type_id, (SELECT MIN(n.name) FROM service_type_i18n n WHERE n.service_type_id = st.id AND n.locale = 'en') AS name,
       st.campus_id AS stored_campus,
       (SELECT COUNT(*) FROM bulletins x WHERE x.service_type_id = st.id) AS bulletins,
       (SELECT COUNT(*) FROM sermons x WHERE x.service_type_id = st.id) AS sermons,
       (SELECT COUNT(*) FROM service_attendance x WHERE x.service_type_id = st.id) AS attendance,
       (SELECT COUNT(*) FROM service_type_checkin_events x WHERE x.service_type_id = st.id)
         + (SELECT COUNT(*) FROM service_checkin_link_state x WHERE x.service_type_id = st.id) AS checkin_links,
       (SELECT COUNT(*) FROM newcomer_submissions x WHERE x.service_type_id = st.id) AS newcomer_cards,
       (SELECT COUNT(DISTINCT tm.id) FROM plans p JOIN plan_positions pp ON pp.plan_id = p.id
          JOIN positions pos ON pos.id = pp.position_id JOIN teams tm ON tm.id = pos.team_id
        WHERE p.service_type_id = st.id AND tm.campus_id <> 2 AND (tm.ministry_id IS NULL OR tm.ministry_id <> 12)) AS other_teams
FROM service_types st
WHERE st.campus_id <> 2 AND st.id IN (SELECT p.service_type_id FROM plans p JOIN plan_positions pp ON pp.plan_id = p.id
  JOIN positions pos ON pos.id = pp.position_id JOIN teams tm ON tm.id = pos.team_id WHERE tm.ministry_id = 12)
ORDER BY st.id;
```

Go on if it returns no row, or if every listed service type really belongs to campus `2` and has only zeros after `stored_campus`.
Replace `34` in the statements with the numbers of these service types, for example `34, 35`, or with `0` if there are none. The
statements move the ministry, its teams and positions, and these service types. Running them again changes nothing:

```sql
-- move-ministry-to-campus
UPDATE ministries SET campus_id = 2 WHERE id = 12;
UPDATE ministry_i18n SET campus_id = (SELECT mi.campus_id FROM ministries mi WHERE mi.id = 12) WHERE ministry_id = 12;
UPDATE teams SET campus_id = (SELECT mi.campus_id FROM ministries mi WHERE mi.id = 12) WHERE ministry_id = 12;
UPDATE team_i18n SET campus_id = (SELECT mi.campus_id FROM ministries mi WHERE mi.id = 12)
WHERE team_id IN (SELECT tm.id FROM teams tm WHERE tm.ministry_id = 12);
UPDATE positions SET campus_id = (SELECT mi.campus_id FROM ministries mi WHERE mi.id = 12)
WHERE team_id IN (SELECT tm.id FROM teams tm WHERE tm.ministry_id = 12);
UPDATE position_i18n SET campus_id = (SELECT mi.campus_id FROM ministries mi WHERE mi.id = 12)
WHERE position_id IN (SELECT pos.id FROM positions pos JOIN teams tm ON tm.id = pos.team_id WHERE tm.ministry_id = 12);
UPDATE team_applications SET campus_id = (SELECT mi.campus_id FROM ministries mi WHERE mi.id = 12)
WHERE team_id IN (SELECT tm.id FROM teams tm WHERE tm.ministry_id = 12);
UPDATE service_types SET campus_id = (SELECT mi.campus_id FROM ministries mi WHERE mi.id = 12)
WHERE id IN (34)
  AND id IN (SELECT p.service_type_id FROM plans p JOIN plan_positions pp ON pp.plan_id = p.id
  JOIN positions pos ON pos.id = pp.position_id JOIN teams tm ON tm.id = pos.team_id WHERE tm.ministry_id = 12)
  AND NOT EXISTS (SELECT 1 FROM bulletins x WHERE x.service_type_id = service_types.id)
  AND NOT EXISTS (SELECT 1 FROM sermons x WHERE x.service_type_id = service_types.id)
  AND NOT EXISTS (SELECT 1 FROM service_attendance x WHERE x.service_type_id = service_types.id)
  AND NOT EXISTS (SELECT 1 FROM service_type_checkin_events x WHERE x.service_type_id = service_types.id)
  AND NOT EXISTS (SELECT 1 FROM service_checkin_link_state x WHERE x.service_type_id = service_types.id)
  AND NOT EXISTS (SELECT 1 FROM newcomer_submissions x WHERE x.service_type_id = service_types.id)
  AND NOT EXISTS (SELECT 1 FROM plans p JOIN plan_positions pp ON pp.plan_id = p.id
                    JOIN positions pos ON pos.id = pp.position_id JOIN teams tm ON tm.id = pos.team_id
                  WHERE p.service_type_id = service_types.id
                    AND tm.campus_id <> (SELECT mi.campus_id FROM ministries mi WHERE mi.id = 12));
UPDATE service_type_i18n SET campus_id = (SELECT st.campus_id FROM service_types st WHERE st.id = service_type_i18n.service_type_id)
WHERE service_type_id IN (34);
```

Otherwise stop. The statements do not move a service type whose bulletins, sermons, attendance, check-in links or newcomer cards belong
to its campus too, or that other teams use. If you moved only the ministry, nobody new could be assigned to the dates of that service
type. So:

- If only `other_teams` is not zero, and these teams have ministries that belong to campus `2` as well: run the query above for each of
  these ministries first. If nothing else stands in the way, put the statements for all of them into one file, each with the numbers of
  the service types. A shared service type moves with the last ministry.
- In all other cases, also if the service type is right where it is, select the right campus and create a service type there. Then run
  the statements for the ministry without the old service type, create the dates of the new one, and set the needed positions there.
  People on the old dates stay there, and can answer or be removed.

A team without a ministry cannot be moved this way. If the team is wrong, create it again in the right campus, add its members, and
archive the old one. If its service type is wrong, create that again in the right campus.

Events in **Planning** that are linked to a date do not move with it. Run the query for them below before and after this step.

*Step 4: correct the dates.* Run these statements in this order. They change only the campus of the entries from the second query,
and running them again changes nothing:

```sql
-- correct-campus-differences
UPDATE plans SET campus_id = (SELECT st.campus_id FROM service_types st WHERE st.id = plans.service_type_id)
WHERE campus_id <> (SELECT st.campus_id FROM service_types st WHERE st.id = plans.service_type_id);
UPDATE plan_positions SET campus_id = (SELECT p.campus_id FROM plans p WHERE p.id = plan_positions.plan_id)
WHERE campus_id <> (SELECT p.campus_id FROM plans p WHERE p.id = plan_positions.plan_id);
UPDATE roster_assignments SET campus_id = (SELECT p.campus_id FROM plans p WHERE p.id = roster_assignments.plan_id)
WHERE campus_id <> (SELECT p.campus_id FROM plans p WHERE p.id = roster_assignments.plan_id);
UPDATE team_members SET campus_id = (SELECT tm.campus_id FROM teams tm WHERE tm.id = team_members.team_id)
WHERE campus_id <> (SELECT tm.campus_id FROM teams tm WHERE tm.id = team_members.team_id);
```

Then run both queries again. In the second one, only entries of the kind `team of another campus` can be left: a position of one campus
on a date of another. New dates do not copy such positions. If the campus of the team or of the service type is wrong, go back to step 3. Only if the position
really does not belong on that date, open the plan with **All campuses** selected, remove the people there, and schedule them on a
plan of their own campus. This includes people who declined, because they count as people too. After that, this statement removes the
position from that one date. Replace `56` with the `plan_id` and `78` with the `position_id` from the list:

```sql
-- remove-position-of-another-campus
DELETE FROM plan_positions
WHERE plan_id = 56 AND position_id = 78
  AND NOT EXISTS (SELECT 1 FROM roster_assignments ra
                  WHERE ra.plan_id = plan_positions.plan_id AND ra.position_id = plan_positions.position_id AND ra.deleted_at IS NULL)
  AND EXISTS (SELECT 1 FROM plans p, service_types st, positions pos, teams tm
              WHERE p.id = plan_positions.plan_id AND st.id = p.service_type_id
                AND pos.id = plan_positions.position_id AND tm.id = pos.team_id
                AND tm.campus_id <> st.campus_id AND pos.campus_id = tm.campus_id
                AND EXISTS (SELECT 1 FROM plans q JOIN plan_positions qp ON qp.plan_id = q.id JOIN positions qo ON qo.id = qp.position_id
                              JOIN teams qt ON qt.id = qo.team_id WHERE q.service_type_id = st.id AND qt.campus_id = st.campus_id)
                AND NOT EXISTS (SELECT 1 FROM ministries mi WHERE mi.id = tm.ministry_id AND mi.campus_id <> tm.campus_id)
                AND EXISTS (SELECT 1 FROM team_members own JOIN campus_memberships cm ON cm.person_id = own.person_id
                            WHERE own.team_id = tm.id AND cm.campus_id = tm.campus_id AND cm.active = 1)
                AND NOT EXISTS (SELECT 1 FROM team_members own JOIN people who ON who.id = own.person_id AND who.active = 1 AND who.deleted_at IS NULL
                                WHERE own.team_id = tm.id
                                  AND NOT EXISTS (SELECT 1 FROM campus_memberships cm
                                                  WHERE cm.person_id = own.person_id AND cm.campus_id = tm.campus_id AND cm.active = 1)));
```

It removes nothing while the position has people on that date, while the first query still lists its team, while the team has no member
of its campus, or while no team of the campus of the service type is needed on any of its dates: then the service type is probably the
wrong one. Also look at the upcoming plans, because a position can have more people than it needs.

*Two more things to look at.* Assignments whose position is not needed on that date (any more) are not shown on the page of the plan.
This query lists them. Add the position on the page of the plan, and the people appear there and can be kept or removed. The page offers
only positions of teams that are not archived and are in the campus of the service type:

```sql
-- list-assignments-without-position
SELECT ra.id AS assignment_id, ra.plan_id, p.plan_date, ra.position_id, pos.team_id, ra.person_id, ra.status
FROM roster_assignments ra JOIN plans p ON p.id = ra.plan_id AND p.deleted_at IS NULL JOIN positions pos ON pos.id = ra.position_id
WHERE ra.deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM plan_positions pp WHERE pp.plan_id = ra.plan_id AND pp.position_id = ra.position_id)
ORDER BY p.plan_date, ra.id;
```

An event in **Planning** can be linked to a date of another campus. This query lists such events:

```sql
-- list-planning-differences
SELECT e.id AS event_id, e.event_date, e.title_en, e.campus_id AS stored_campus, e.plan_id, st.campus_id AS plan_campus
FROM planning_events e JOIN plans p ON p.id = e.plan_id JOIN service_types st ON st.id = p.service_type_id
WHERE e.campus_id <> st.campus_id
ORDER BY e.id;
```

No statement here changes them. In the campus of the event its page does not show that date, and saving the event there removes the
link. Keep the list, and plan the event again in the campus of the date if you need the link.

**How to run the statements.** Make a [backup](#2-back-up-before-staging-and-production) first, keep the results of the queries, and do it
while nobody edits schedules. Put the statements of steps 3 and 4 into one file, in this order, so that either all of them are saved or none:

- **Cloudflare D1:** `npm exec -- wrangler d1 execute DB --remote --file serving.sql`. Do not write `BEGIN` or `COMMIT` into the file:
  Wrangler returns the database to its earlier state if a statement fails. It may ask before it starts, because the site can stop answering for a short time.
  **This command does not show what a query finds.** It prints only totals, such as "Rows written", and these say nothing about the result. To read the
  result of a query, put only this one query into `query.sql`, with its name in the first line as it is here, and run one of these commands. Both leave out
  the line that begins with `--`. They print one table, or no table if the query finds nothing (JSON if you send the output to a file):
  - macOS, Linux and Git Bash: `npm exec -- wrangler d1 execute DB --remote --command "$(grep -v '^--' query.sql | tr '\n' ' ')"`
  - Windows PowerShell: `npm exec -- wrangler d1 execute DB --remote --command ((Get-Content query.sql | Where-Object { $_ -notmatch '^--' }) -join ' ')`
- **PostgreSQL:** set `SUPABASE_DB_URL` as in [section 4](#4-apply-the-reviewed-production-upgrade), then run
  `psql "$SUPABASE_DB_URL" -X -v ON_ERROR_STOP=1 --single-transaction -f serving.sql`. In Windows PowerShell, write `"$env:SUPABASE_DB_URL"` there. This command
  also shows the result of a query. In the SQL editor of Supabase, write `BEGIN;` before the statements and `COMMIT;` after them.

Try it on a copy of your data first if you can.

### New groups and prayers

**Who should check.** Churches with several campuses that use Groups, Registration or the prayers of the member portal (**My Portal → Prayer**), if a super administrator worked while **All campuses** was
selected. Churches that always had one campus have nothing to correct. Every church that uses these prayers and ended
campus memberships or merged profiles should look through the **Pending** tab, because older prayers of these people are shown again (see below). There is no database migration, and the upgrade changes no
existing record.

**What changes.** While **All campuses** is selected and more than one campus is active, **Admin → Groups** asks for one campus
before a new group is entered. Before, the group was stored in the main campus. A group that exists is edited in its own campus, as before.
The campus buttons there, and on the other staff pages that ask for a campus, leave out campuses where the feature is switched off.

Prayers in the member portal:

- A prayer for a group or a registration event is stored in the campus of that group or event. Before, one posted under **All campuses**
  was stored in the main campus, so people in another campus did not see it.
- A prayer for the whole church belongs to one campus. Under **All campuses** the form asks for it when several campuses are active; if
  only one is active, that one is used. Before, it always went to the main campus, even to a closed one.
- A prayer is shown in its campus also when its author is not, or no longer, an active member there. Before, such a prayer was missing from the
  lists, and from the waiting list. **This also brings back older ones**, with the name of the author, to those who may
  see them: approved prayers in the lists, and waiting ones for the leaders. Look through the **Pending** tab after the upgrade.
- Authors see and can delete their private prayers whichever campus is selected. Nobody else sees them, as before.

An event admin added under **All campuses** is stored in the campus of the event. Before, the entry was stored in the main campus, and
the person could not see or approve the prayers of the event in its own campus.

**Groups that were meant for another campus.** Select the main campus and look through **Admin → Groups**; no query can tell which
ones were meant for another. If such a group has no members, join requests, events, files or prayers yet, select the
right campus, create it there again, and delete the old one. Otherwise keep it: it works in the main campus. No page can move a
group with its members.

**Prayers.** This query finds the ones stored in another campus than their group or event. It only reads (D1 and PostgreSQL):

```sql
-- find-prayers
SELECT p.id, p.scope, p.group_id, p.reg_event_id AS event_id, p.status, p.created_at, p.campus_id AS stored_campus,
  COALESCE(g.campus_id, e.campus_id) AS right_campus
FROM prayer_items p LEFT JOIN groups g ON g.id = p.group_id LEFT JOIN reg_events e ON e.id = p.reg_event_id
WHERE p.campus_id <> COALESCE(g.campus_id, e.campus_id) AND p.deleted_at IS NULL
ORDER BY p.id;
```

If it returns nothing, no prayer needs the correction. Otherwise [make a backup](#2-back-up-before-staging-and-production), install the upgrade and
run the correction. Approved prayers then appear for the people of the group or event, and waiting ones for its leaders. Running it again
changes nothing:

```sql
-- correct-prayers
UPDATE prayer_items SET campus_id = (SELECT e.campus_id FROM reg_events e WHERE e.id = prayer_items.reg_event_id)
WHERE reg_event_id IS NOT NULL AND campus_id <> (SELECT e.campus_id FROM reg_events e WHERE e.id = prayer_items.reg_event_id);
UPDATE prayer_items SET campus_id = (SELECT g.campus_id FROM groups g WHERE g.id = prayer_items.group_id)
WHERE group_id IS NOT NULL AND campus_id <> (SELECT g.campus_id FROM groups g WHERE g.id = prayer_items.group_id);
```

No query can tell for which campus an older prayer for the whole church was meant. If one is missing in a campus, select that campus and
post it again.

**Event admins.** This query lists the entries stored in another campus than their event. It only reads (D1 and PostgreSQL):

```sql
-- find-event-admins
SELECT a.id, a.reg_event_id AS event_id, a.person_id, p.display_name AS name, a.campus_id AS stored_campus, e.campus_id AS right_campus
FROM event_admins a JOIN reg_events e ON e.id = a.reg_event_id JOIN people p ON p.id = a.person_id
WHERE a.campus_id <> e.campus_id
ORDER BY a.id;
```

If it returns nothing, no entry needs the correction. Otherwise read the list first: after the correction these people can read and approve the prayers of the event in
its campus. Remove anybody who should not on the page of the event under **All campuses**. Then make a backup, install the upgrade and
run the correction. Running it again changes nothing:

```sql
-- correct-event-admins
UPDATE event_admins SET campus_id = (SELECT e.campus_id FROM reg_events e WHERE e.id = event_admins.reg_event_id)
WHERE campus_id <> (SELECT e.campus_id FROM reg_events e WHERE e.id = event_admins.reg_event_id);
```

Only a super administrator can select a campus without belonging to it. Any other event admin must also be an active member of the campus of
the event; add them under **Admin → Campuses**.

### Registrations under My events

**Who should read this.** Churches that use Registration with the Member Portal. There is no database migration, no setting,
and the upgrade changes no record.

**What changes for members.** **My events**, the calendar, its feed, and the event prayers use one rule:

- A registration that is linked to a person belongs to that person. Everybody who signs up on the site is linked, except a guest whose address
  the church already had.
- A registration without a linked person is shown to a member if the account has had its address, confirmed and
  without a break, since before the registration was made. Staff create such registrations with **Add a registration by hand**, and sign-ups from before version 1.2.0 can be
  of this kind. So are the registrations of guests whose address the church already had: a guest who gets an account later does not see
  such a registration under **My events** and uses its private link.
- A declined registration no longer counts for the event prayers.

Some members may therefore miss an older registration, for example if they changed their address or signed up for an account later.
For accounts from before version 1.2.0 the site does not know since when they had their address. It uses the time of the upgrade to
1.2.0, so registrations without a linked person from before that upgrade are not listed.
This concerns Supabase only: Registration runs on D1 since version 1.7.0.

**What to tell them.** The newest private link from the emails of the registration still works. Registrations from before version 1.7.0, and
those that staff entered without sending a confirmation, have no link yet. Staff can send a new link with **Resend confirmation** in the
registration's detail panel, if the registration is confirmed, on the waitlist, or waiting for approval. It goes to the address on the
registration. Before staff correct an old address or send the link, they should check that the person who asks is really the one who
registered: whoever has the link can open the registration. Correcting the address does not always bring the registration back under **My events**: it is
listed only if the account already had the new address when the registration was made. A note under **My events** tells members about the link and the church office.

**See how many it concerns** (D1 and PostgreSQL). This query only reads. It lists registrations without a linked person that have
the address of an active profile but are not listed for it:

```sql
-- find-member-registrations
SELECT r.id AS registration_id, r.event_id, r.status, r.created_at, p.id AS person_id
FROM registrations r JOIN people p ON LOWER(p.email) = LOWER(r.email) AND p.active = 1 AND p.deleted_at IS NULL
WHERE r.person_id IS NULL AND r.status IN ('pending', 'review', 'confirmed', 'waitlist')
  AND NOT EXISTS (SELECT 1 FROM verified_contact_owners o
    JOIN contact_points c ON c.id = o.contact_point_id AND c.kind = 'email'
    WHERE o.person_id = p.id AND c.normalized_value = LOWER(r.email) AND o.verified_at <= r.created_at)
ORDER BY r.created_at, r.id;
```

It also finds profiles that cannot sign in, such as imported people. For them nothing changes.

## Upgrading 1.9.4 to 1.9.5

Version 1.9.5 adds one migration on each backend and no setting, binding, secret, or cron trigger. Node.js 26.14.0 remains the minimum.
**Apply the migration before you deploy.** The site of 1.9.4 keeps working with it, so there is no hurry between the two steps. Coming from an older
version, read the section of each version after yours first; its rules still hold.

1. **Get the 1.9.5 source** and run `npm ci`, then `npm run build`. If the build fails, solve that first: the live site has not changed yet.
2. **Check the target.** Make sure that the commands will reach the right database, as in
   [section 4](#4-apply-the-reviewed-production-upgrade).
3. **Only if you take payments with a restricted Stripe key:** check that it may read **PaymentIntents**, as listed in
   [Supabase setup](supabase-setup.md#7d-restricted-key-permissions-rk_live_). Otherwise a registration with a bank
   payment that is on its way or has failed cannot be cancelled, and some messages from Stripe about refunds and disputes cannot be processed.
4. **Back up**, as in [section 2](#2-back-up-before-staging-and-production).
5. **Apply the migration.** It applies every file your database does not have yet, in the right order:
   - Cloudflare D1: `npm run db:migrate:remote` applies `0062_signin_invitations.sql`. Check that the command lists it:
     the setup doctor does not notice a missing migration on D1.
   - Supabase: set `SUPABASE_DB_URL` as in section 4. `npm run db:migrate:supabase` then applies
     `0056_signin_invitations.sql`.
6. **Deploy.** If you have or had several campuses and use Registration, first ask staff not to edit event forms until step 7 is done. Then run `npm run deploy`.
   After that, run `npm run doctor -- --strict`. The strict check also ends with an error code when only manual checks are
   left. The update is fine if it lists no errors and no warnings.
7. **Only if you have or had several campuses and use Registration:** correct the [event forms](#event-forms-stored-under-another-campus) **before anybody edits an event
   form**. Then correct the [registrations](#registrations-stored-under-another-campus). Look through the forms only when both are corrected. After that, staff can
   edit forms again. Make one file for the event forms and one for the registrations, and write the name of this file instead of `serving.sql` in the commands under "How to run
   the statements" in [Serving teams](#serving-teams). On D1, queries and corrections need different commands. Do not write
   `BEGIN` or `COMMIT` there. On PostgreSQL, write them as these sections say, and leave out `--single-transaction`.
8. **Try it:** open a private window, ask for a sign-in link and use it. Then send an [invitation](#invitations-to-sign-in) to somebody who cannot sign in yet.
9. **Only if you take payments for events:** look once through [registrations that were cancelled while somebody
   paid](#payments-for-events-and-gifts).

**Going back to 1.9.4.** Deploy the 1.9.4 code and leave the migration in place. Links of open invitations do not work there. They
work again after you return, if they have not expired. Accounts of people who confirmed an invitation stay. The backup and restore
commands of 1.9.4 refuse a database with the new migration, so keep a checkout of 1.9.5 for them. The older code again stores registrations and event forms that are
added with **All campuses** selected under the main campus, and does not record a payment that arrives after a cancellation on the registration. It does not show the list
**Paid, but no place**, so write that list down first. After you return to 1.9.5, run the queries of the sections below again.

The sections about payments, registrations and event forms concern churches that use Registration or Giving. Without payments on the site, and if you never
had more than one campus, there is nothing to do for them.

### Invitations to sign in

To let somebody else sign in, for example a second staff person, open their profile under **People** and send an
[invitation](features/people-households.md#invite-somebody-to-sign-in). This sends a real email. Give the role or the rights after the person has confirmed.

The migration adds the table `identity_invitations` and the rules that end an open invitation. It changes no existing data.

Without the migration, two pages do not open for super administrators: the profile of somebody who cannot sign in, and a decided request
under **Sign-ups to check** whose address was released. No invitation can be sent.

**What is different for super administrators.** Saving **Campus roles** under **Campuses** now needs a confirmation of your own email
address in the last ten minutes, as changing a role in a profile does. The page has the button for it.

**What is different for setup.** `--promote-existing-admin` now gives rights only to somebody who can sign in. Nothing is taken away from
profiles that an earlier setup run promoted. If such a person cannot sign in, remove the role in the profile, invite them, and give the role again.

### Payments for events and gifts

This concerns Supabase only.

**What changes.** The [release notes of 1.9.4](releases/v1.9.4.md#known-limits) say how to work with paid registrations until this version.
As before, payments were tested only with a local stand-in for Stripe: try a payment and a refund in the test mode of your Stripe account first. From now on:

- **Cancelling:** you no longer have to wait until Stripe shows the final result. The site closes the payment page first, and does not cancel when Stripe says that the
  payment was made or that a bank payment was sent. A payment that still arrives is always recorded. See
  [Cancelling while somebody pays](features/registration.md#cancelling-while-somebody-pays).
- **Paid, but no place:** look at this list on the registration pages regularly. The site does not refund anything by itself.
- **Bank payments:** when one fails, the registration is cancelled and the person gets an email. You no longer have to tell them yourself, unless the
  email could not be sent. An administrator with the permission **Volunteer ministry** sees this under **Volunteer Console → Email**, in the list **Recent emails**. With several
  campuses, select the campus of the event first. The list shows the last 50 emails, so look soon. Without the feature
  **Volunteer Scheduling**, no page shows it. The page after paying no longer says that the payment was received.
- **Confirmations:** the site sends a confirmation later when it could not be sent. This does not include registrations that were confirmed before the
  upgrade: for them, use **Resend confirmation** as before.
- **Collected and Net collected** count a cancelled registration only when money came in for it, and a lost dispute counts as returned. Disputes
  that were lost before the upgrade are not added, and a dispute that Stripe reports before the payment is recorded has to be replayed in 1.9.5 (see the known limits in the
  [registration guide](features/registration.md#cancelling-while-somebody-pays)). Keep using the amounts from Stripe for your accounts.
- **Guests whose address the church already has** can pay for an event and give once. Staff do not have to add them by hand any more. Such a gift
  belongs to no person and is on no annual statement: before you send the statements, open **Giving**, choose **Donor → Without a person**, and check these gifts.
- **A restricted Stripe key** needs the permission to read **PaymentIntents**, as listed in
  [Supabase setup](supabase-setup.md#7d-restricted-key-permissions-rk_live_). Check this before you rely on cancelling.

**What to do once: look through registrations that were cancelled while somebody paid.** Up to 1.9.4, a payment that arrived after the cancellation
was not recorded on the registration. This query only reads. It lists cancelled registrations for which Stripe reported a payment (PostgreSQL). The messages
of Stripe are kept for about 90 days:

```sql
-- find-payments-after-cancellation
SELECT r.id AS registration_id, r.event_id, r.name, r.confirmation_no, r.amount_cents, r.currency, r.cancelled_at,
  w.event_id AS stripe_event, w.received_at
FROM church_private.stripe_webhook_events w
JOIN registrations r ON CAST(r.id AS TEXT) = CAST(w.payload_json AS jsonb) -> 'data' -> 'object' -> 'metadata' ->> 'registration_id'
WHERE w.event_type IN ('checkout.session.completed', 'checkout.session.async_payment_succeeded')
  AND w.outcome = 'registration_mismatch'
  AND CAST(w.payload_json AS jsonb) -> 'data' -> 'object' ->> 'payment_status' = 'paid'
  AND r.status = 'cancelled' AND r.stripe_payment_intent_id IS NULL
ORDER BY r.event_id, r.id;
```

Older cases are not in this list. This query lists every cancelled registration without a recorded payment, also those that nobody ever paid. Compare them with
the payments in Stripe; `stripe_checkout_session_id` is the number of the payment page there:

```sql
-- list-cancelled-without-payment
SELECT id AS registration_id, event_id, name, confirmation_no, amount_cents, currency, cancelled_at, stripe_checkout_session_id
FROM registrations
WHERE status = 'cancelled' AND amount_cents > 0 AND payment_method = 'stripe' AND stripe_payment_intent_id IS NULL
ORDER BY event_id, id;
```

For each payment that you find, look in Stripe first:

- **All of it was refunded, or the bank took it back after a dispute:** there is nothing to do. Do not press **Replay** for its message.
- **Only a part was refunded, or a dispute is still open:** ask your finance staff to settle this first. Do not press **Replay** before that.
- **Nothing was refunded, and there is no dispute or your church won it:** talk to the person. Then either refund it in Stripe, or, if the message is in the first list, open **Stripe operations**
  (`/admin/stripe-events`; with several campuses, select **All campuses** first). Choose the status **Ignored** and press **Filter**, look for the number from the
  column `stripe_event` (the page calls it **Event ID** and shows 25 messages at a time, with a link to the next page), and press the button that ends with **Replay**.
  The site then records the payment: the person gets the place back, with a confirmation by email, if it is still free and the event is not
  over. Otherwise the registration is listed under **Paid, but no place**, and the person gets an email about it.

**Count earlier tries.** Guests with an address that the church already had could not finish a paid event in 1.9.4, and the page asked them to contact the church office.
This query only reads and counts tries without a registration for each event, also those for free events from before 1.9.4. `addresses` counts each email address once:

```sql
-- count-unstored-registrations
SELECT e.id AS event_id, e.starts_at, t.title,
  COUNT(DISTINCT o.normalized_email) AS addresses, COUNT(*) AS tries
FROM identity_registration_continuations c
JOIN identity_business_intents i ON i.intent_id = c.intent_id
JOIN identity_source_records s ON s.id = i.source_record_id
JOIN identity_observations o ON o.id = s.observation_id
JOIN reg_events e ON e.id = c.event_id
LEFT JOIN reg_event_i18n t ON t.event_id = e.id AND t.locale = 'en'
WHERE c.state = 'review' AND NOT EXISTS (
  SELECT 1 FROM registrations r WHERE r.event_id = c.event_id
    AND (lower(r.email) = o.normalized_email
      OR r.submission_key IN ('continuation:' || c.intent_id, 'checkout:' || c.checkout_request_id)))
GROUP BY e.id, e.starts_at, t.title
ORDER BY e.starts_at, e.id;
```

If it returns nothing, you are done. Otherwise some people may still wait for an answer, or believe that they are registered. The query also counts guests who were told
that a free event is full.

**What the query does not count:** guests who never entered the right code, tries where the event had closed or its form had changed before the code was entered
(but it does count such a try if it was made before the upgrade with an address that the church already had),
gifts, events that were deleted since, and an address that has any other registration for the same event, also a cancelled one or one for somebody else. So
the real number can be higher. `title` is the English title. It is empty for an event without an English title; open
`/admin/registration/` followed by the `event_id` to see which event it is.

### Registrations stored under another campus

**Who should check.** Churches that have or had several campuses. Up to 1.9.3, registrations of guests who confirmed their address with a code were stored under the main campus,
also for an event of another campus. Up to 1.9.4, this also happened to registrations, people and answers that were added or changed with **All campuses** selected.
Everything new is stored in the campus of the event. This query only reads, and lists earlier registrations (D1 and PostgreSQL):

```sql
-- list-registrations-in-another-campus
SELECT r.id AS registration_id, r.event_id, r.confirmation_no, r.campus_id AS stored_campus, e.campus_id AS event_campus
FROM registrations r JOIN reg_events e ON e.id = r.event_id
WHERE r.campus_id <> e.campus_id
ORDER BY r.event_id, r.id;
```

If it returns nothing, run the check at the end of this section all the same: single people or answers can be stored under another campus. Otherwise a super
administrator sees these people with **All campuses** selected. The upgrade does
not change them, but it treats them as part of their event: they count for the limits of the event and its ticket types, they move up from the waitlist in
their order, and their private links open again. Until they are corrected, the staff of the campus of the event do not see them, so there **Seats taken** can be
higher than the number of people in the list, and a guest who got an account does not see the registration under **My Portal → Events**.

**Correct them** (D1 and PostgreSQL). [Make a backup](#2-back-up-before-staging-and-production), install the upgrade, and check the list: every
registration in it gets the campus of its event, so first make sure that each event itself is in the right campus. Then run all
of this correction in the order shown. It changes only the campus number of records that belong to a registration, and no status, place or payment. It sends no email,
and running it again changes nothing. The registrations themselves come last, so the list stays as it is until everything that belongs to them is corrected.
**If the correction stops before its end, run all of it again.**

**Private links and QR codes in earlier emails of these registrations stop working.** Plan to use **Resend confirmation** for them afterwards, above all before an event
that is close.

On PostgreSQL, start with these lines. They open a transaction, so that either everything is corrected or nothing, and correct what belongs to paid registrations:

```sql
-- correct-registration-payment-campus
BEGIN;
UPDATE church_private.stripe_checkout_requests SET campus_id = (SELECT e.campus_id FROM registrations r JOIN reg_events e ON e.id = r.event_id WHERE r.id = registration_id)
WHERE campus_id <> (SELECT e.campus_id FROM registrations r JOIN reg_events e ON e.id = r.event_id WHERE r.id = registration_id);
```

On D1 and PostgreSQL:

```sql
-- correct-registration-campus
UPDATE reg_attendee_answers SET campus_id = (SELECT e.campus_id FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id JOIN reg_events e ON e.id = r.event_id WHERE a.id = reg_attendee_answers.attendee_id)
WHERE campus_id <> (SELECT e.campus_id FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id JOIN reg_events e ON e.id = r.event_id WHERE a.id = reg_attendee_answers.attendee_id);
UPDATE reg_attendee_tags SET campus_id = (SELECT e.campus_id FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id JOIN reg_events e ON e.id = r.event_id WHERE a.id = reg_attendee_tags.attendee_id)
WHERE campus_id <> (SELECT e.campus_id FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id JOIN reg_events e ON e.id = r.event_id WHERE a.id = reg_attendee_tags.attendee_id);
UPDATE reg_checkins SET campus_id = (SELECT e.campus_id FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id JOIN reg_events e ON e.id = r.event_id WHERE a.id = reg_checkins.attendee_id)
WHERE campus_id <> (SELECT e.campus_id FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id JOIN reg_events e ON e.id = r.event_id WHERE a.id = reg_checkins.attendee_id);
UPDATE reg_group_members SET campus_id = (SELECT e.campus_id FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id JOIN reg_events e ON e.id = r.event_id WHERE a.id = reg_group_members.attendee_id)
WHERE campus_id <> (SELECT e.campus_id FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id JOIN reg_events e ON e.id = r.event_id WHERE a.id = reg_group_members.attendee_id);
UPDATE reg_table_seats SET campus_id = (SELECT e.campus_id FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id JOIN reg_events e ON e.id = r.event_id WHERE a.id = reg_table_seats.attendee_id)
WHERE campus_id <> (SELECT e.campus_id FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id JOIN reg_events e ON e.id = r.event_id WHERE a.id = reg_table_seats.attendee_id);
UPDATE reg_room_assignments SET campus_id = (SELECT e.campus_id FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id JOIN reg_events e ON e.id = r.event_id WHERE a.id = reg_room_assignments.attendee_id)
WHERE campus_id <> (SELECT e.campus_id FROM reg_attendees a JOIN registrations r ON r.id = a.registration_id JOIN reg_events e ON e.id = r.event_id WHERE a.id = reg_room_assignments.attendee_id);
UPDATE reg_attendees SET campus_id = (SELECT e.campus_id FROM registrations r JOIN reg_events e ON e.id = r.event_id WHERE r.id = reg_attendees.registration_id)
WHERE campus_id <> (SELECT e.campus_id FROM registrations r JOIN reg_events e ON e.id = r.event_id WHERE r.id = reg_attendees.registration_id);
UPDATE reg_answers SET campus_id = (SELECT e.campus_id FROM registrations r JOIN reg_events e ON e.id = r.event_id WHERE r.id = reg_answers.registration_id)
WHERE campus_id <> (SELECT e.campus_id FROM registrations r JOIN reg_events e ON e.id = r.event_id WHERE r.id = reg_answers.registration_id);
UPDATE reg_activity SET campus_id = (SELECT e.campus_id FROM registrations r JOIN reg_events e ON e.id = r.event_id WHERE r.id = reg_activity.registration_id)
WHERE campus_id <> (SELECT e.campus_id FROM registrations r JOIN reg_events e ON e.id = r.event_id WHERE r.id = reg_activity.registration_id);
UPDATE reg_outbox SET campus_id = (SELECT e.campus_id FROM registrations r JOIN reg_events e ON e.id = r.event_id WHERE r.id = reg_outbox.registration_id)
WHERE campus_id <> (SELECT e.campus_id FROM registrations r JOIN reg_events e ON e.id = r.event_id WHERE r.id = reg_outbox.registration_id);
UPDATE registrations SET campus_id = (SELECT e.campus_id FROM reg_events e WHERE e.id = registrations.event_id)
WHERE campus_id <> (SELECT e.campus_id FROM reg_events e WHERE e.id = registrations.event_id);
```

On PostgreSQL, finish with `COMMIT;`.

Then check the result (D1 and PostgreSQL). This query only reads, and counts what is still in another campus:

```sql
-- check-registration-campus
SELECT
  (SELECT COUNT(*) FROM registrations r JOIN reg_events e ON e.id = r.event_id WHERE r.campus_id <> e.campus_id) AS registrations,
  (SELECT COUNT(*) FROM reg_attendees x JOIN registrations r ON r.id = x.registration_id WHERE x.campus_id <> r.campus_id) AS people,
  (SELECT COUNT(*) FROM reg_answers x JOIN registrations r ON r.id = x.registration_id WHERE x.campus_id <> r.campus_id) AS answers,
  (SELECT COUNT(*) FROM reg_activity x JOIN registrations r ON r.id = x.registration_id WHERE x.campus_id <> r.campus_id) AS history,
  (SELECT COUNT(*) FROM reg_outbox x JOIN registrations r ON r.id = x.registration_id WHERE x.campus_id <> r.campus_id) AS emails,
  (SELECT COUNT(*) FROM reg_attendee_answers x JOIN reg_attendees a ON a.id = x.attendee_id WHERE x.campus_id <> a.campus_id) AS answers_of_people,
  (SELECT COUNT(*) FROM reg_attendee_tags x JOIN reg_attendees a ON a.id = x.attendee_id WHERE x.campus_id <> a.campus_id) AS tags,
  (SELECT COUNT(*) FROM reg_checkins x JOIN reg_attendees a ON a.id = x.attendee_id WHERE x.campus_id <> a.campus_id) AS checkins,
  (SELECT COUNT(*) FROM reg_group_members x JOIN reg_attendees a ON a.id = x.attendee_id WHERE x.campus_id <> a.campus_id) AS group_places,
  (SELECT COUNT(*) FROM reg_table_seats x JOIN reg_attendees a ON a.id = x.attendee_id WHERE x.campus_id <> a.campus_id) AS table_places,
  (SELECT COUNT(*) FROM reg_room_assignments x JOIN reg_attendees a ON a.id = x.attendee_id WHERE x.campus_id <> a.campus_id) AS rooms;
```

On PostgreSQL, also check the payment requests:

```sql
-- check-registration-payment-campus
SELECT COUNT(*) AS payment_requests FROM church_private.stripe_checkout_requests q JOIN registrations r ON r.id = q.registration_id WHERE q.campus_id <> r.campus_id;
```

**If a number is not 0, run the whole correction again.** When every number is 0, select the campus of the event and open its list.

Private links and the images of QR codes in emails from before the upgrade name the campus where the registration was stored, and no longer open after the correction.
**Resend confirmation** in the detail panel of the registration sends these people an email with a new link and a new QR code.

### Event forms stored under another campus

**Who should check.** Churches that have or had several campuses. Up to 1.9.4, texts, questions and ticket types that staff added to an event of another
campus with **All campuses** selected were stored under the main campus. Visitors and staff of the campus of the event did not see
them. They are now stored in the campus of the event. Correct the earlier ones **right after the upgrade, before anybody edits an
event form** (D1 and PostgreSQL). First make sure that each event itself is in the right campus, and
[make a backup](#2-back-up-before-staging-and-production). This query only reads, and counts what is in another campus than its event:

```sql
-- check-event-form-campus
SELECT
  (SELECT COUNT(*) FROM reg_event_i18n x JOIN reg_events e ON e.id = x.event_id WHERE x.campus_id <> e.campus_id) AS event_texts,
  (SELECT COUNT(*) FROM reg_questions x JOIN reg_events e ON e.id = x.event_id WHERE x.campus_id <> e.campus_id) AS questions,
  (SELECT COUNT(*) FROM reg_ticket_types x JOIN reg_events e ON e.id = x.event_id WHERE x.campus_id <> e.campus_id) AS ticket_types,
  (SELECT COUNT(*) FROM reg_question_i18n x JOIN reg_questions q ON q.id = x.question_id JOIN reg_events e ON e.id = q.event_id WHERE x.campus_id <> e.campus_id) AS question_texts,
  (SELECT COUNT(*) FROM reg_ticket_type_i18n x JOIN reg_ticket_types k ON k.id = x.ticket_type_id JOIN reg_events e ON e.id = k.event_id WHERE x.campus_id <> e.campus_id) AS ticket_texts;
```

If every number is 0, you are done. Otherwise list the events first, so that you know which forms to look through afterwards:

```sql
-- list-event-forms-to-check
SELECT e.id AS event_id, e.campus_id, e.starts_at FROM reg_events e
WHERE EXISTS (SELECT 1 FROM reg_event_i18n x WHERE x.event_id = e.id AND x.campus_id <> e.campus_id)
   OR EXISTS (SELECT 1 FROM reg_questions x WHERE x.event_id = e.id AND x.campus_id <> e.campus_id)
   OR EXISTS (SELECT 1 FROM reg_ticket_types x WHERE x.event_id = e.id AND x.campus_id <> e.campus_id)
   OR EXISTS (SELECT 1 FROM reg_question_i18n x JOIN reg_questions q ON q.id = x.question_id WHERE q.event_id = e.id AND x.campus_id <> e.campus_id)
   OR EXISTS (SELECT 1 FROM reg_ticket_type_i18n x JOIN reg_ticket_types k ON k.id = x.ticket_type_id WHERE k.event_id = e.id AND x.campus_id <> e.campus_id)
ORDER BY e.starts_at, e.id;
```

Then run the correction. It changes only the campus number, and running it again changes nothing. On PostgreSQL, put `BEGIN;` before it
and `COMMIT;` after it. If it stops before its end, run all of it again:

```sql
-- correct-event-form-campus
UPDATE reg_question_i18n SET campus_id = (SELECT e.campus_id FROM reg_questions q JOIN reg_events e ON e.id = q.event_id WHERE q.id = reg_question_i18n.question_id)
WHERE campus_id <> (SELECT e.campus_id FROM reg_questions q JOIN reg_events e ON e.id = q.event_id WHERE q.id = reg_question_i18n.question_id);
UPDATE reg_ticket_type_i18n SET campus_id = (SELECT e.campus_id FROM reg_ticket_types k JOIN reg_events e ON e.id = k.event_id WHERE k.id = reg_ticket_type_i18n.ticket_type_id)
WHERE campus_id <> (SELECT e.campus_id FROM reg_ticket_types k JOIN reg_events e ON e.id = k.event_id WHERE k.id = reg_ticket_type_i18n.ticket_type_id);
UPDATE reg_questions SET campus_id = (SELECT e.campus_id FROM reg_events e WHERE e.id = reg_questions.event_id)
WHERE campus_id <> (SELECT e.campus_id FROM reg_events e WHERE e.id = reg_questions.event_id);
UPDATE reg_ticket_types SET campus_id = (SELECT e.campus_id FROM reg_events e WHERE e.id = reg_ticket_types.event_id)
WHERE campus_id <> (SELECT e.campus_id FROM reg_events e WHERE e.id = reg_ticket_types.event_id);
UPDATE reg_event_i18n SET campus_id = (SELECT e.campus_id FROM reg_events e WHERE e.id = reg_event_i18n.event_id)
WHERE campus_id <> (SELECT e.campus_id FROM reg_events e WHERE e.id = reg_event_i18n.event_id);
```

Run the check again: every number must be 0. Then correct the [registrations](#registrations-stored-under-another-campus) too: until then, the exported file below can
lack answers. Only after that, **look through the form of each event in the list**. Questions and ticket types that were
hidden until now appear on it. If staff of the campus added a question or a ticket type again because they did not see it, or if the form was
saved with All campuses selected before the correction, it is there twice. What to do then:

- **Deleting a question also deletes its answers.** First open the registrations of the event, choose **Export CSV**, and keep the file. It has one column for each
  question; questions that each person answers are further to the right. Two equal questions of the same kind are there in the same order as on the form.
  Answers that belong to a cancelled person are not in the file, but they are deleted too.
- Then delete only a question that has no answers: its column is empty in the whole file. If both have answers, keep both, and make one of them optional: switch off **Required** and save the form.
- Switch off **Active** for the ticket type that you do not need.

A question that appears for the first time and is required has to be answered from now on.

A new event that is made with **All campuses** selected belongs to the main campus, as before. Select the campus first when the event is for another one.

## Unreleased changes after 1.9.5

There is no database migration, no new setting, binding, secret, or cron trigger.

### Disputes of event payments

**Who should check.** Churches that take payments for events (Supabase only) and had a dispute with 1.9.5 or an earlier version. If Stripe reported the dispute before the
payment was recorded on the registration, 1.9.5 ignored the message, and a lost dispute is missing. Earlier versions ignored every dispute of an event payment. From now on such a message waits
for the payment. The upgrade does not change earlier messages: **they still need a replay.** For each dispute that you lost, check that the registration shows
the amount as **Refunded**. If it does not, follow the known limits in the
[registration guide](features/registration.md#cancelling-while-somebody-pays), with the status **Ignored**. These messages are kept for about 90 days.

### Names in the giving ledger

There is nothing to do. The ledger now shows the name of the donor also when the profile was removed or is not in the selected campus. The
export, the failed statements and the gifts of a household now have the name of a donor who is not in the selected campus, and the history of a registration names
such staff. The export still has the email address of the profile only for people of the selected campus.

### Gifts and pledges

There is nothing to do. Gifts are matched to a pledge by the email address of the donor's profile, or else by the address on the gift. The profile now counts also when the donor is not
in the selected campus. So a pledge can show more received than before, for example from checks and cash. In rare cases an online gift moves from one
pledge to another, when the address on the gift differs from that of the profile.
