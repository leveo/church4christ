<!--
Thanks for contributing! Please read CONTRIBUTING.md if you haven't.
Keep the description focused on what changed and why.
-->

## What this does

A short summary of the change and the reason for it. Link any related issue (e.g. `Closes #12`).

## Operator impact

Describe any effect on schema/data, installation, deployment, bindings, environment variables,
secrets, module defaults, permissions, backup/restore, imports, operating limits, or manual
steps. Write `None` when there is no operator impact. For an impact, update `CHANGELOG.md`
under `Unreleased` and the relevant runbook.

## Checklist

Please confirm before requesting review (these mirror the five project rules):

- [ ] **Tokens only** — no hardcoded colors or fonts; `npm run tokens:check` passes.
- [ ] **i18n parity** — any new/changed UI string is in **both** `src/i18n/en.ts` and
      `src/i18n/zh.ts`, with matching keys and placeholders.
- [ ] **Tests** — new behavior is covered; `npm test` and `npm run test:e2e` pass.
- [ ] **Type check & build** — `npm run check` and `npm run build` pass.
- [ ] **Conventional commit** messages (`feat:`, `fix:`, `docs:`, …).
- [ ] **No secrets or real member data** committed (see `SECURITY.md`).
- [ ] Docs updated if behavior changed.
- [ ] **Operator impact** is stated above and recorded under `Unreleased` when applicable.
- [ ] **Merged/persistent migrations are immutable** — no migration already on `main` or
      applied to a persistent, shared, or deployed installation was edited, renamed, deleted,
      or reordered. A disposable local/CI database may be rebuilt while a migration is under
      review before merge; merge to `main` freezes it. The current `main` baseline stays
      frozen: D1 `0001`–`0062` in `migrations/` and Supabase `0001`–`0050` and `0052`–`0056` in
      `migrations-supabase/` (Supabase `0051` is reserved); corrections use a new numbered forward migration, and
      `d1_migrations` / `_migrations` history was not rewritten.

## Notes for the reviewer

Anything worth calling out — trade-offs, follow-ups, screenshots for UI changes.
