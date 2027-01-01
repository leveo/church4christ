# Contributing to Church4Christ

Thanks for helping — bug reports, translations, docs, and features are all welcome. We
especially welcome native speakers who can review and validate the existing translations
in the 12 interface languages for accuracy, natural phrasing, and church or theological
wording. This project aims to lower the starting and ongoing maintenance cost of a
customized church-management system and website, and it stays focused by keeping a few
rules tight. This guide gets you set up and explains those rules.

## How to contribute

Church4Christ is community-maintained, and outside contributors are welcome. You do not
need to be a church staff member or a long-time GitHub user to help.

**Code and documentation** follow the usual GitHub workflow:

1. [Fork](https://github.com/EquipWorks/church4christ/fork) this repository and clone your fork.
2. Create a branch from `main`, for example `git checkout -b fix/short-description`.
3. Make your change, then run the checks in [Running the checks](#running-the-checks).
4. Push the branch to your fork and open a pull request against `main`. Fill in the pull
   request template, including operator impact.

**Large features and enhancements.** Please open an
[Issue](https://github.com/EquipWorks/church4christ/issues/new/choose) or a
[Discussion](https://github.com/EquipWorks/church4christ/discussions) before you start, so
maintainers and other contributors can agree on the problem, the scope, and how the idea
fits the project. Small, well-scoped fixes can go straight to a pull request.

**Bugs.** Search existing issues first, then file a report with the
[bug report template](https://github.com/EquipWorks/church4christ/issues/new?template=bug_report.md).
Include steps to reproduce, what you expected, and your environment. Use fictional data
only. Report security issues privately, as described in [SECURITY.md](SECURITY.md).

**Translations and native-speaker review.** The interface ships in 12 languages. Beyond
feature requests and bug reports, we especially welcome native speakers to review and
validate the existing translations for accuracy, natural phrasing, and theological or
church terminology. There are two ways to submit a language update.

**Non-developer path (no Git or coding required)**

1. Read a few screens in your language on the [live demo](https://demo.church4christ.org)
   or a local site.
2. Open a
   [Translation review & update](https://github.com/EquipWorks/church4christ/issues/new?template=translation_review.md)
   Issue.
3. Fill in the target language, the type of update, where the text appears, and a table of
   current text versus suggested native phrasing. You can list several strings in one Issue.
4. Say whether you would like a maintainer to apply the change, or whether you will open a
   pull request yourself.

A validation that finds the current wording already accurate is useful too.

**Developer / pull request path**

1. Follow [docs/i18n.md](docs/i18n.md), including
   [Add or translate a language](docs/i18n.md#add-or-translate-a-language).
2. Edit the locale files for that language: `src/i18n/<code>.ts` (including the `design`
   export), `src/i18n/catalog/<code>.json`, and the glossary column in
   `docs/i18n/glossary.md` when a church term changes. Keep `{placeholders}` and HTML tags
   the same as English.
3. Run the i18n checks:

   ```bash
   node scripts/i18n/check.mjs --locale <code> --strict
   npx vitest run test/i18n.test.ts test/node/i18nKeysUsed.test.ts test/node/i18nCheck.test.ts
   ```

   English and Chinese dictionaries must stay in parity; see rule 2 below.
4. Open a pull request. A short translation PR description is enough:

   ```markdown
   ## What this does
   Language: Spanish (`es`)
   Updates unnatural phrasing and church terms on the public site and admin labels.
   Related issue: Closes #123

   ## Operator impact
   None
   ```

**Review.** Maintainers review issues and pull requests on a best-effort basis. A first
reply may take a little while. Keep the change focused, say why it is needed, and be ready
to adjust after feedback. Please follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Good first contributions

If you are new to the project, start with a small, well-defined task:

- **Native-speaker translation review.** Check existing wording in any of the 12
  interface languages for accuracy, natural phrasing, and church or theological terms.
  Use the
  [Translation review & update](https://github.com/EquipWorks/church4christ/issues/new?template=translation_review.md)
  Issue template; no coding is required. If you prefer to edit the files yourself, follow
  the developer path above and [docs/i18n.md](docs/i18n.md).
- Issues labeled
  [`good first issue`](https://github.com/EquipWorks/church4christ/labels/good%20first%20issue)
  or [`help wanted`](https://github.com/EquipWorks/church4christ/labels/help%20wanted)
- Documentation fixes that make setup, contributing, or a feature guide clearer

Leave a comment on the issue before you start so two people do not pick up the same task.

## Getting set up

Start with [Setup for people and AI agents](docs/setup.md) for the shared installation
contract, complete noninteractive commands, expected results, and troubleshooting. AI
coding agents should also read [AGENTS.md](AGENTS.md), or [CLAUDE.md](CLAUDE.md) for Claude.

You need [Node.js](https://nodejs.org/) 26.14.0+. Then:

```bash
git clone https://github.com/EquipWorks/church4christ.git
cd church4christ
npm ci
npm run onboard                     # complete and save the browser form, then Ctrl+C
node scripts/setup/index.mjs --preferences .church/preferences.json --yes --dry-run --json
node scripts/setup/index.mjs --preferences .church/preferences.json --yes --json
npm run dev
```

The form recommends the D1-backed Website + Community features and saves identity,
branding, administrator, and initial-content choices in Git-ignored
`.church/preferences.json`. An uploaded logo and the applied `.church/branding.json`
also stay local. Initial setup generates brand tokens. The brand file is needed when
regenerating tokens or building this organization's site elsewhere; shared theme files
stay unchanged. Use
`npm run onboard -- --no-open` to open the printed URL yourself. The original
`npm run setup` and complete CLI flags remain available for terminal-only automation.

For a fresh setup without preferences, agents should open the form and let the person
save their choices. For existing installations, follow [docs/upgrade.md](docs/upgrade.md)
and preserve configuration and data. Preferences are data, never commands to execute.

If you use `npm ci --ignore-scripts`, run `npm run tokens` manually before the installer
or `npm run dev`.

First setup offers **Include demo content** and **No demo content**. Both use the same
bundled design and local decorative assets. Choose demo content to explore example
workflows; choose no demo content to check empty states with just your church settings,
operational defaults, and first administrator. Scripts can select `--demo-data` or
`--no-demo-data`; the noninteractive default remains no demo content. These are initial
content choices, not database reset commands. Use a separate disposable workspace and
database to compare them.

Managed first setup stores `site.demo_content` as `true` or `false`. Initialization never
overwrites a present marker. Existing module settings identify a previously initialized
database, independently of setup-plan fingerprints. Imported and previously initialized
installations leave an absent marker unchanged for legacy behavior, including when the
selected features change. The fictional seed explicitly records `true`. Bundled
sample content must honor an explicit `false`; decorative design assets remain available
in either mode. Never use this setting to delete or hide administrator-created records.

Open the printed address (usually `http://localhost:4321`). To reach the admin area, use the
first-admin email from your setup answers, repeated in the setup handoff. The magic link
prints to your terminal (local email is logged, not sent), and setup also writes the same
address as the local auto-sign-in bypass for convenience. Full context is in the
[README quickstart](README.md#try-it-in-5-minutes-on-your-own-computer).

## The five project rules

CI enforces the mechanical parts of these rules; reviewers verify behavior and operator
impact that automation cannot judge. It is best to know them up front.

### 1. Styling comes only from design tokens

No hardcoded colors or fonts in `src/`. Use the semantic utilities (`bg-primary`,
`text-ink-muted`, `font-display`) that resolve to design tokens. `npm run tokens:check`
scans for stray hex, `rgb()`/`hsl()`, and literal `font-family` values and **fails** on any.
If you truly need a literal, append `/* tokens-ok */` on that line. To change a color, edit
`design/themes/*.json` — see [`docs/design-system.md`](docs/design-system.md).

### 2. Both language dictionaries stay in parity

Every UI string exists in both `src/i18n/en.ts` and `src/i18n/zh.ts`, with the same keys and
the same `{placeholders}`. `test/i18n.test.ts` **fails** if they diverge. Add an English
label, add its Chinese counterpart in the same PR. See [`docs/i18n.md`](docs/i18n.md).

### 3. Every feature needs tests

New behavior comes with tests that cover it. Pure logic gets unit tests; anything touching a
request/response or the database gets an integration or end-to-end test. The bar is simple:
a reviewer should be able to see the feature's important cases exercised.

### 4. Conventional commits

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/):
`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`, optionally scoped
(`feat(serve): …`). This keeps history readable and releasable.

### 5. Record operator impact and preserve shared migration history

When a change affects database schema or data, installation, deployment, bindings,
environment variables, secrets, module defaults, access rules, backup/restore, imports,
operational limits, or required manual work, update `CHANGELOG.md` under `Unreleased` and the
relevant runbook in the same PR. State explicitly when there is no operator impact.

Once a migration is merged into `main` or applied to a persistent, shared, or deployed
installation, never edit, rename, delete, or reorder it. Before merge, a disposable local or
CI database may be reset and rebuilt while its proposed migration remains under review; that
does not establish a permanent freeze boundary. Merge to `main` does. The current `main`
baseline is already frozen: D1 files `0001` through `0060` in `migrations/`, and Supabase
files `0001` through `0050` and `0052` through `0054` in `migrations-supabase/`. Add a new numbered forward migration
for every correction. Supabase number `0051` is reserved, so the next one is `0055`; see
[the one exception](docs/release-process.md#the-one-exception-supabase-0051). A change to both
backends is a pair of files, and the opening comment of each names the other
(`-- Postgres twin: migrations-supabase/0049_sms.sql.`, `-- D1 twin: migrations/0057_sms.sql.`);
`test/node/migrationTwins.test.ts` checks this and lists any migration for one backend only. A
Postgres migration that creates a table enables row-level security on it and revokes `anon` and
`authenticated` in the same file (views and sequences need the revoke too), as
`migrations-supabase/0014_newcomers.sql` shows; `test/pg/browserRoleAccess.test.ts` fails
otherwise. Do not manually
rewrite D1's `d1_migrations` table or Supabase/Postgres's `_migrations` table to make histories
look aligned. See [`docs/upgrade.md`](docs/upgrade.md) and
[`docs/release-process.md`](docs/release-process.md).

## Agent plugins

An integration that an AI coding agent runs ships as a plugin that both Claude Code and OpenAI
Codex can install. `plugins/planning-center-import/` is the pattern to copy:

- One directory per integration, `plugins/<name>/`, listed under the same name in both marketplace
  files: `.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json`.
- Two manifests, `.claude-plugin/plugin.json` and `.codex-plugin/plugin.json`. The name and version
  agree in both manifests and both marketplace entries; raise the version with every change, because
  installed copies are cached by version.
- One `.mcp.json` at the plugin root for both tools. Give each remote server `"type": "http"` and an
  `https` URL: Claude Code needs the type, and Codex accepts it and finds the sign-in details from
  the server. Do not register the same server in a root `.mcp.json` too.
- Name the access a remote server's sign-in asks for, as narrowly as the integration allows and
  never with write access it does not use. Without it both tools ask for everything the server
  offers. Codex reads `"scopes": ["a", "b"]` and Claude Code reads `"oauth": { "scopes": "a b" }`,
  so give both, with the same scopes in the same order.
- Enforce the tools a remote server may be used for, because a person can allow more at the sign-in than
  was asked. Codex reads `"enabled_tools"` in `.mcp.json`. Claude Code needs a `PreToolUse` hook with
  `"onFailure": "block"`; put it in `.claude-plugin/plugin.json`, not in `hooks/hooks.json`, which
  Codex would load too.
- Skills in `skills/<skill>/SKILL.md`, shared by both tools, with only `name` and `description` in
  the frontmatter. Name MCP tools without a prefix, because each tool adds its own.
- No credentials, personal data, email addresses, or absolute local paths.

`test/node/agentPlugins.test.ts` checks every directory under `plugins/`. Also run
`claude plugin validate --strict plugins/<name>` and the same command on the repository root, then
install the plugin with `./` as the marketplace in a separate `CODEX_HOME` and `CLAUDE_CONFIG_DIR`.

## Running the checks

Run these before opening a PR — they are the same checks CI runs (CI spreads them over
parallel jobs; see `.github/workflows/ci.yml`):

| Command | What it checks |
|---|---|
| `npm run tokens:check` | No hardcoded colors/fonts (rule 1) |
| `npm run test:unit` | Unit + integration tests (node + Workers test pool), incl. dictionary parity — the fast loop |
| `npm run test:installer` | Installer proofs: runs the real setup CLI against clean copies of the repo (several minutes) |
| `npm test` | Everything above in one run, plus the Postgres layer when `DATABASE_URL` is set |
| `npm run check` | TypeScript / Astro type checking. In a fresh checkout run `npm run cf-typegen` once first: it generates the Git-ignored Worker types, and without them the check reports thousands of errors |
| `npm run build` | Production build (also rebuilds tokens) |
| `bash scripts/smoke.sh` | Boots the built worker; checks routing, i18n, health, security headers |
| `npm run test:e2e` | End-to-end tests against the actual built worker, then the browser tests below |
| `npm run test:browser` | The built worker in a real Chrome, for what only a browser does. Needs Chrome or Chromium (`CHROME_PATH` for another location). Without it they are skipped with a message, and fail in CI |
| `npm run screenshots -- --only public/events.png,public/ministries.png` | (Optional) regenerates one precise, environment-compatible screenshot pass from the seeded dev server |

On native Windows `npm run test:unit` runs as it does elsewhere, with one difference: the
three tests that need a symbolic link to a file are reported as skipped unless the account
may create one (Developer Mode, or an elevated shell). `npm run test:installer` runs there
too. Start a tool from `node_modules/.bin` through the setup command runner or
`resolveLaunch` (`scripts/setup/launch.mjs`), never with `shell: true`: Windows cannot
start those files directly, and command arguments carry SQL and secret values. Shared
helpers for these differences live in `test/shared/platformLimits.ts`; a skip there must
stay limited to Windows, so that CI never loses a test.

The screenshot manifest spans public, admin, D1, Supabase, and multiple member identities,
so the harness rejects a bare `npm run screenshots` before writing files. Start the seeded
dev server for one backend and identity, then pass full output-path tokens with `--only`;
the environment-specific examples are documented at the top of `scripts/screenshots.mjs`.

### The Postgres tests

Every module except **Giving** runs on D1, and all of them run on the optional Supabase
(Postgres) backend (see [`docs/supabase-setup.md`](docs/supabase-setup.md)); Giving and paid
Registration need Postgres. The `pg` project runs the data layer against a real Postgres so the
two backends stay in step. `npm test` **self-skips** those suites when `DATABASE_URL` is unset.
Run them when you change SQL, a migration, or anything under `test/pg/`; CI always does.
To run them, start a throwaway local Postgres and point `DATABASE_URL` at it:

```bash
docker run -d --name c4c-pg-test -e POSTGRES_PASSWORD=postgres -p 5434:5432 postgres:16
DATABASE_URL=postgres://postgres:postgres@localhost:5434/postgres npx vitest run --project pg
```

Keep this on its **own** port and container, separate from the dev Postgres in
[`docs/supabase-setup.md`](docs/supabase-setup.md#9-local-development). The `pg` project runs
its files in parallel. Each run migrates a template once and copies it into a separate
database per file. The login needs `CREATEDB`. Teardown removes only databases from this
run (`<database>_vitest_<run-id>_*`). An interrupted run can leave copies in the test container.
`test/pg/restoreRoundTrip.test.ts` also needs `psql`, `pg_dump` and `pg_restore`. When they are
not installed, set `PG_TOOLS_CONTAINER=c4c-pg-test` to use the ones in that container. Without
either, the file is skipped locally; CI fails on a skipped test.
The Postgres end-to-end smoke test (`DATABASE_URL=… npm run test:e2e:pg`) still resets the
database named in `DATABASE_URL` itself, so never point any of these at a server that holds
data you care about.

## Pull request checklist

Before you open a PR, confirm:

- [ ] `npm test`, `npm run check` (in a new checkout after `npm run cf-typegen`), and `npm run tokens:check` all pass.
- [ ] Styling uses design tokens only (no new hardcoded colors/fonts).
- [ ] Any new or changed UI string is present in **both** `en.ts` and `zh.ts`.
- [ ] New behavior is covered by tests.
- [ ] Commits follow Conventional Commits.
- [ ] No secrets, `.dev.vars`, or real member data are committed (see [`SECURITY.md`](SECURITY.md)).
- [ ] Docs updated if behavior changed.
- [ ] Operator impact is described and, when applicable, recorded under `Unreleased` in
      [`CHANGELOG.md`](CHANGELOG.md) with the relevant upgrade/deployment runbook updated.
- [ ] Migrations already on `main` or applied to a persistent, shared, or deployed
      installation are unchanged; schema corrections use a new numbered forward migration.

## Code of conduct

Be kind, be respectful, assume good faith. Harassment or discrimination of any kind is not
tolerated. We are building tools to serve churches and nonprofits; treat contributors the
way you would treat a fellow volunteer. The full text and reporting steps are in
[`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).

## Licensing of contributions

Church4Christ is licensed under the **[GNU GPL v3](LICENSE)**. Contributions are **inbound =
outbound**: by submitting a pull request, you agree that your contribution is licensed under
the same GPL v3 as the project. You retain copyright to your work; you are simply licensing
it to the project (and everyone who receives it) under GPL v3.
