# v1.9.4 source release process

Church4Christ `v1.9.4` is a maintainer-created source checkpoint for operators who need a
reviewed revision of 1.9 in which sign-in, sign-up and free event registration work for people whom the church already knows, serving teams
and links in emails keep to their campus, emailed codes have stronger safeguards, and Brazilian and European Portuguese are two languages. Version `v1.0.0`
remains the historical initial open-source checkpoint. Neither version makes the private package publishable, promises
managed upgrades, or removes the need to test custom implementations.

No release is created merely because `package.json` currently says `1.9.4`. The immutable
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
Version 1.9.1 adds no migrations; `0057_sms.sql` (D1) and `0050_rls_all_tables.sql` (Supabase) are
still the latest forward files.
Version 1.9.2 adds D1 forward files `0058_learning_unlink.sql` and `0059_learning_sync_continue.sql` and Supabase
forward files `0052_learning_unlink.sql` and `0053_learning_sync_continue.sql`. Supabase `0051` is absent on purpose;
see below.
Version 1.9.3 adds D1 forward file `0060_signup_email_guard.sql` and Supabase forward file `0054_signup_email_guard.sql`.
Version 1.9.4 adds D1 forward file `0061_pt_br_locale.sql` and Supabase forward file `0055_pt_br_locale.sql`.
The next version adds D1 forward file `0062_signin_invitations.sql` and Supabase forward file `0056_signin_invitations.sql`.

### The one exception: Supabase 0051

`migrations-supabase/0051_giving_expenses.sql` was merged to `main` on 27 December 2026 (#117) and taken out on
30 December, although merged migrations are otherwise never removed. This was possible because it was never in
a tagged release, and it is safe because the file returns unchanged, under the same name and number, with
the finance update. Databases that already ran it then skip it. It is not a precedent.

- `0051` stays reserved. `0052_learning_unlink.sql` and `0053_learning_sync_continue.sql` follow it, as do `0054_signup_email_guard.sql`, `0055_pt_br_locale.sql` and `0056_signin_invitations.sql`, so the next new Supabase migration is `0057`. `test/node/heldMigration.test.ts` fails if another
  file takes the number or if this one returns with different content.
- Until 0051 returns, other migrations run before it on existing databases and after it on new ones. They must not
  depend on it, touch its tables, or change what it relies on: the constraint `giving_audit_events_action_check`, and
  the trigger `person_merge_registry_keys_append_only_insert` with its function
  `person_merge_registry_keys_append_only_insert_fn`. Dropping that trigger to add merge keys and creating it again
  unchanged, as earlier migrations do, is fine.
- **#126 was merged with a merge commit, not a squash or rebase,** so commit `94cad973`, which removed the feature, kept
  its id. Undoing that one commit leaves the setup fix, the check for 0051 and these notes in place.

#### Bringing the finance work back

The branch `feature/finance-update` holds the last `main` that contained the feature. Git counts its commits as merged,
so merging the branch brings nothing back.

1. Branch from the current `main` and run `git revert 94cad973`. Get this onto `main` first.
2. Only then merge new commits from `feature/finance-update`. Merged earlier, they bring back only the files they
   changed.
3. Never merge `main` into `feature/finance-update` before step 1 is on `main`. While the branch has no commits of its
   own, that only moves it to `main`, without the feature; later it deletes the files the branch did not change.

Finish by hand in step 1:

- `CHANGELOG.md`: **move the finance entries to `Unreleased`.** Git puts them into the 1.9.1 section without a conflict,
  although 1.9.1 does not contain them. Also restore the 1.9.1 sentence about plugin versions, and leave its "Removed"
  entry as it is.
- `docs/upgrade.md`: expect a conflict at the end. Keep both sections, rename "Upgrading from 1.9.0" to the version
  sites then upgrade from, and say in "Expenses are held back" that the feature is available again.
- `src/lib/identityMergeExecution.ts`: delete the temporary `HELD_EXPENSE_CONFLICT_QUERIES`, the function below it and
  its use, and delete `test/pg/heldExpenseMerge.test.ts`. The revert restores the permanent checks.
- `CONTRIBUTING.md`, `.github/PULL_REQUEST_TEMPLATE.md` and this section: 0051 is no longer reserved, and the frozen
  baseline includes it.
- Lists that `main` may have extended meanwhile: migrations in `test/node/setup/setup-doctor.test.ts` and
  `test/node/migrationTwins.test.ts`, tables in `test/pg/schema.test.ts`, plugins in `test/node/agentPlugins.test.ts`,
  the merge registry and its test, and `config/capabilities.json`. A language added meanwhile needs the expense texts.
- Keep `test/node/heldMigration.test.ts`: it proves that 0051 came back unchanged. Add a Postgres test that applies 0051
  after the later migrations and compares the schema with the one from the normal order; CI otherwise only tests the
  normal order.
- Tell operators that waiting QuickBooks payments are sent again from then on.

## Prepare the release pull request

1. Confirm that the release target is exactly `v1.9.4` and that the 1.9.3 → 1.9.4 upgrade
   adds exactly D1 `0061_pt_br_locale.sql` after `0060_signup_email_guard.sql`, and Supabase
   `0055_pt_br_locale.sql` after `0054_signup_email_guard.sql`.
   Keep the historical 1.0.0 baseline rehearsal as an additional forward-upgrade check.
2. Move the reviewed `Unreleased` entries into a dated version section and create a new empty
   `Unreleased` section. Link the upgrade notes for any change requiring operator action.
3. Update the private package metadata without creating a tag:

   ```bash
   npm version 1.9.4 --no-git-tag-version
   ```

   Review both `package.json` and `package-lock.json`. Keep `"private": true`; this repository
   does not publish an npm package.
4. Run the release-candidate checks from a clean install. The final doctor command must run
   with the candidate deployed to representative staging resources, not against production:

   ```bash
   npm ci
   npm run cf-typegen
   npm run docs:check
   npm run tokens:check
   npm test
   npm run check
   npm run build
   npm run release:rehearse
   npm run doctor -- --strict
   ```

   The doctor must list no errors and no warnings. With `--strict` it also ends with an error code when
   only manual checks are left; verify those by hand; the error code stays.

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
2. create an annotated `v1.9.4` tag on that exact commit;
3. push the tag without force;
4. create the GitHub Release from the matching notes in `docs/releases/`, or from the changelog text
   when there are none, and link the upgrade runbook;
5. verify the published tag and Release both resolve to the reviewed commit;
6. render and publish the [single-feature editions](editions.md) pinned to the new tag.

Tags and published release notes are immutable records. Never move, replace, or force-push a
release tag, and never silently rewrite released migration history or artifacts. Correct an
error with a new commit and, when needed, a new versioned release.

There is intentionally no repository automation that versions, tags, publishes, deploys, or
migrates production on merge. Those are explicit maintainer and operator decisions.
