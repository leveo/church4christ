# v1.9.0 source release process

Church4Christ `v1.9.0` is a maintainer-created source checkpoint for operators who need a
reviewed revision that closes every application table to Supabase's browser API, with larger people
imports and exports, a backup status on the dashboard, the Planning Center people import, and Node.js
26.14.0 as the minimum. Version `v1.0.0` remains the historical
initial open-source checkpoint. Neither version makes the private package publishable, promises
managed upgrades, or removes the need to test custom implementations.

No release is created merely because `package.json` currently says `1.9.0`. The immutable
upgrade-rehearsal baseline for 1.0.0 is commit
`b85ad362b9f879408797270929c52dab7ad39d1d`; a version becomes a release only when a maintainer
completes the process below and deliberately creates an immutable tag and corresponding GitHub
Release. The older changelog preparation baseline `20b67f3` is historical context, not the
rehearsal source.

## What belongs in a checkpoint

A checkpoint should make the cost of maintaining a customized church-management system and
website easier to understand and control. Before selecting a version, summarize operator
impact under `Unreleased` in [`CHANGELOG.md`](../CHANGELOG.md), including:

- database migrations or data-shape changes;
- configuration, bindings, environment variables, secrets, provider plans, or schedules;
- changed module defaults, access rules, import/export behavior, or operational limits;
- deployment, backup, restore, monitoring, or manual follow-up steps;
- user-visible additions, fixes, security changes, removals, and known limitations.

Do not edit, rename, delete, or reorder a migration once it is merged into `main` or applied to
a persistent, shared, or deployed installation; waiting for a tag or GitHub Release is too
late. Before merge, a proposed migration applied only to disposable local or CI databases may
still change after those databases are reset or rebuilt. Merge to `main` establishes the
permanent boundary even when no deployed installation has applied it.
The 1.0.0 boundary froze files `0001` through `0016` in both migration directories. Version 1.1.0
adds forward files `0017` through `0026`; review both backends for exact name/order parity, and treat
those files as
frozen once merged or applied. Create a new, numbered, forward migration for every correction.
Never manufacture migration history by editing D1's `d1_migrations` table or
Supabase/Postgres's `_migrations` table.

Version 1.2.0 adds forward files `0027` through `0038`, including optional fellowship and campus workflows.
Version 1.3.0 adds no migrations; `0038` remains the latest forward file on both backends.
Version 1.4.0 adds no migrations either; `0038` is still the latest forward file.
Version 1.5.0 adds forward files `0039` and `0040` on both backends (D1: `0039_member_portal_d1.sql`,
`0040_service_planning.sql`; Supabase: `0039_giving_production.sql`, `0040_service_planning.sql`).
Version 1.6.0 adds D1 forward files `0041` through `0049` (`0041_supported_locales.sql`, then the
locale foreign-key rebuilds) and Supabase forward file `0041_supported_locales.sql`.
Version 1.7.0 adds D1 forward files `0050` through `0054` (`0050_registration_d1.sql` through
`0054_registration_logistics.sql`) and Supabase forward files `0042` through `0046`
(`0042_registration_v2.sql` through `0046_registration_logistics.sql`).
Version 1.8.0 adds D1 forward files `0055` through `0057` (`0055_pledges.sql`,
`0056_missions.sql`, `0057_sms.sql`) and Supabase forward files `0047` through `0049`
(`0047_pledges.sql`, `0048_missions.sql`, `0049_sms.sql`).
Version 1.9.0 adds Supabase forward file `0050_rls_all_tables.sql` and no D1 file; `0057_sms.sql`
remains the latest D1 forward file.

### The one exception: Supabase 0051

`migrations-supabase/0051_giving_expenses.sql` was merged to `main` on 27 December 2026 (#117) and taken out on
30 December, although merged migrations are otherwise never removed. This was possible because it was never in
a tagged release, and it is safe because the file returns unchanged, under the same name and number, with
the finance update. Databases that already ran it then skip it. It is not a precedent.

- `0051` stays reserved. The next Supabase migration is `0052`. `test/node/heldMigration.test.ts` fails if another
  file takes the number or if this one returns with different content.
- Migrations merged in the meantime run before 0051 on existing databases and after it on new ones, so they
  must not depend on it, touch its tables, or change `giving_audit_events_action_check`.
- The branch `feature/finance-update` keeps the last `main` that contains the feature. Merging that branch
  brings nothing back, because Git already counts its commits as merged. Start from the current `main` and
  revert the commit that removed the feature.

## Prepare the release pull request

1. Confirm that the release target is exactly `v1.9.0` and that the 1.8.0 → 1.9.0 upgrade
   adds exactly Supabase `0050_rls_all_tables.sql` after `0049_sms.sql` and no D1 file after
   `0057_sms.sql`.
   Keep the historical 1.0.0 baseline rehearsal as an additional forward-upgrade check.
2. Move the reviewed `Unreleased` entries into a dated version section and create a new empty
   `Unreleased` section. Link the upgrade notes for any change requiring operator action.
3. Update the private package metadata without creating a tag:

   ```bash
   npm version 1.9.0 --no-git-tag-version
   ```

   Review both `package.json` and `package-lock.json`. Keep `"private": true`; this repository
   does not publish an npm package.
4. Run the release-candidate checks from a clean install. The final doctor command must run
   with the candidate deployed to representative staging resources, not against production:

   ```bash
   npm ci
   npm run docs:check
   npm run tokens:check
   npm test
   npm run check
   npm run build
   npm run release:rehearse
   npm run doctor -- --strict
   ```

   Run backend-specific integration and end-to-end suites when the checkpoint affects those
   paths. Rehearse [`upgrade.md`](./upgrade.md) against representative staging backups.
5. Open a release-preparation pull request containing only reviewed release metadata, notes,
   and any necessary fixes. Merge it only after required CI and review are green.

`npm version --no-git-tag-version` prepares metadata; it does not authorize or create a tag or
GitHub Release.

## Create the immutable checkpoint

After the release-preparation pull request is merged and the exact `main` commit has green CI,
a maintainer must explicitly:

1. verify that the commit contains the intended version and changelog section;
2. create an annotated `v1.9.0` tag on that exact commit;
3. push the tag without force;
4. create the GitHub Release from the matching changelog text and link the upgrade runbook;
5. verify the published tag and Release both resolve to the reviewed commit;
6. render and publish the [single-feature editions](editions.md) pinned to the new tag.

Tags and published release notes are immutable records. Never move, replace, or force-push a
release tag, and never silently rewrite released migration history or artifacts. Correct an
error with a new commit and, when needed, a new versioned release.

There is intentionally no repository automation that versions, tags, publishes, deploys, or
migrates production on merge. Those are explicit maintainer and operator decisions.
