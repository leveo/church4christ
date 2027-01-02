# Deploying to Cloudflare

Start with [Setup for people and AI agents](setup.md) to choose the installation path,
collect required inputs, and preview a complete setup plan. This runbook covers the
deployment-specific infrastructure and operational checks.

This is the full, from-scratch walkthrough to put Church4Christ online on Cloudflare's
platform, with your own domain. The base Worker, D1, and R2 resources can start within free
allowances; production email and usage beyond plan limits can require a paid plan. It takes
most people under an hour the first time. If you would rather have an AI assistant do it,
hand it this file (see the README's "Build it with an AI assistant").

> **Not sure what any of this means?** Read [`cloudflare-setup.md`](./cloudflare-setup.md)
> first — it explains, in plain language, what Cloudflare is, what it costs, and the two
> ways to set it up. Then come back here for the exact commands.

> **Cost (August 2026 snapshot; subject to change).** Workers, D1, and R2 have free
> allowances, but a production deployment is not guaranteed to remain free. Sending email
> to arbitrary recipients currently requires Workers Paid. Check the official
> [Email Service pricing](https://developers.cloudflare.com/email-service/platform/pricing/)
> and [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/).

> **Choose the setup path before you deploy.** For the recommended guided path, stay on
> this page and run `npm run setup`; it selects D1 for Website / Website + Community and
> Supabase for Full Church or any custom selection with Giving or paid Registration
> (Member Portal alone stays on D1). The manual reference has an explicit [database fork](#manual-database-fork):
> D1 uses the numbered D1 steps, while Supabase creates only R2 here, completes the
> database steps in [`supabase-setup.md`](./supabase-setup.md), and resumes at email setup.
> There is no automated D1↔Supabase content migration yet.

## Recommended: guided setup

After installing Node.js 26.14.0 or newer and running `npm ci`, run the guided installer
first:

```bash
npm run setup
```

Choose **Deploy**, then Website (8 modules), Website + Community (18 modules), Full Church (all 26 installed, 21 turned on), or a custom feature list. Setup selects the database,
creates or imports D1/R2/Hyperdrive resources, writes generated configuration, applies
migrations, stores explicit module settings, and bootstraps the first admin. It prints the
next command, normally `npm run deploy`. Verify readiness at any time with:

```bash
npm run doctor
```

Choose **No demo content** for a church's initial deployment. The matching scripted flag
is `--no-demo-data`, also the noninteractive default. It retains the bundled design and
decorative images, schema, operational defaults, selected modules, church settings, and
first administrator. **Include demo content** (`--demo-data`) adds fictional examples for
a disposable evaluation installation. Neither choice resets an existing installation;
use a fresh workspace/database to evaluate the other mode and follow the upgrade runbook
for an established church.

Doctor reports configuration and resource readiness that the installer can inspect. It
does not prove production email delivery, successful sign-in, route behavior, scheduled-job
execution, or backup recovery; verify those outcomes with the go-live checklist below.

Deploying D1 requires a Cloudflare account. Deploying Supabase requires Cloudflare and
Supabase. When a deploy setup must create or recover a Hyperdrive configuration, it refuses
to put the connection URL in Wrangler's child-process arguments unless you explicitly add
`--allow-hyperdrive-secret-in-argv` after reviewing that exposure. Importing an existing
Hyperdrive does not require that consent.

## First deployment versus an upgrade

This walkthrough provisions a new installation. Once an environment contains church data,
uploaded media, custom code, or production configuration, treat the next deployment as an
upgrade: review [`CHANGELOG.md`](../CHANGELOG.md), take verified database and R2 backups,
rehearse the target revision in staging, apply only forward migrations, and test recovery.
Follow the dedicated [`upgrade.md`](./upgrade.md) runbook rather than rerunning setup as an
unreviewed one-click update. Setup can change resources, configuration, schema, module rows,
and administrator state; it does not replace an operator-approved upgrade plan.

## Manual reference and troubleshooting

The remaining commands explain the underlying Cloudflare operations for troubleshooting
or maintaining an installation created by guided setup. They are not a replacement for
setup's module initialization and first-admin bootstrap on a new installation.

## Before you start

You need:

- **[Node.js](https://nodejs.org/) 26.14.0 or newer** and the project installed locally
  with `npm ci`. The Cloudflare CLI, `wrangler`, comes with it.
- A **free Cloudflare account** — sign up at [dash.cloudflare.com](https://dash.cloudflare.com/sign-up).
- Optionally, a **domain** you want the site to live on (for example `church.yourname.com`).

Authenticate the CLI once:

```bash
npx wrangler login
```

If this computer also signs in to another Cloudflare account, bind the right login to this
folder first. `npx wrangler auth create church` signs in under a name you choose, and
`npx wrangler auth activate church .` uses it for this folder. Guided setup and deploys then
create everything in that account. Check with `npx wrangler whoami` before you start.

### Manual database fork

- **D1:** continue with step 1 below.
- **Supabase:** do **not** create a D1 database or run the D1 migration in steps 1–4.
  Create only the shared media bucket:

  ```bash
  npx wrangler r2 bucket create church4christ-media
  ```

  Then complete sections 2–5 of [`supabase-setup.md`](./supabase-setup.md#2-create-the-supabase-project)
  for the project, Hyperdrive configuration, Postgres migrations, and session secret.
  Return to this page at [step 5, Set up email](#5-set-up-email), then continue through
  deploy, domain, sign-in, and the go-live checklist. Skip the D1-only backup step 10.

## 1. Create the database (D1) and media bucket (R2) — D1 path only

```bash
npx wrangler d1 create church4christ-db
npx wrangler r2 bucket create church4christ-media
```

The `d1 create` command prints a **`database_id`** — copy it, you need it next.

## 2. Fill in `wrangler.jsonc`

Open `wrangler.jsonc` and:

- Paste your `database_id` in place of `YOUR_D1_DATABASE_ID`.
- Set `vars.APP_ORIGIN` and `vars.EMAIL_FROM` to your own domain (see steps 5 and 6). The
  defaults point at the project's demo domain — change them.
- Leave the `name`, bindings (`DB`, `MEDIA`, `EMAIL`), and cron triggers as they are unless
  you have a reason to rename.

The placeholder IDs and the domain in this file are **safe to commit** — they are not
secrets. (Secrets are set separately in step 4 and never go in this file.)

### Learning module and shared credential key ring

Learning works on D1 or Supabase/PostgreSQL and depends on the `people` capability for the
live Person-to-provider identity chain. The Website + Community and Full Church presets enable
it; Website does not. Custom setup must select both People and Learning. Turning Learning off
makes learner/admin/API routes return 404 and skips provider work without deleting the saved
graph. Provider configuration is still operator work: setup and doctor verify schema/catalog
state, not a real OAuth grant, notification delivery, provider round trip, or restore.

Before authorizing either provider, create an AES-256-GCM key and store a canonical compact JSON
key ring as the `LEARNING_CREDENTIAL_KEYS` Worker secret. `LEARNING_CREDENTIAL_KEYS` rotation is
add-first; the old key remains present until no envelope references it:

```text
{"currentVersion":1,"keys":{"1":"<canonical base64 for exactly 32 random bytes>"}}
```

Generate the random bytes through the church's approved secret manager or cryptographic tooling;
do not paste a real key into a shell command, Git, tickets, logs, fixtures, or screenshots. Store
the complete JSON value through the interactive prompt:

```bash
npx wrangler secret put LEARNING_CREDENTIAL_KEYS
```

For key rotation, add a new version/key while retaining every old key, set `currentVersion` to the
new version, and deploy the expanded ring. New or refreshed envelopes use the current version.
Reconnect or successfully refresh each provider connection as needed and let Google/Canvas cleanup
tasks finish. OAuth-state expiration does not delete or re-encrypt a stored envelope. Starting a
replacement OAuth flow for the same connection supersedes its pending state under the current key;
successfully completing the flow deletes that state.

Use these read-only inventories before and after rotation. They expose only key versions and
counts, not encrypted values:

```sql
SELECT key_version, COUNT(*) AS envelope_count
FROM learning_provider_credentials
GROUP BY key_version ORDER BY key_version;

SELECT key_version, COUNT(*) AS envelope_count
FROM learning_google_oauth_states
GROUP BY key_version ORDER BY key_version;

SELECT key_version, COUNT(*) AS envelope_count
FROM learning_canvas_oauth_states
GROUP BY key_version ORDER BY key_version;

SELECT key_version, COUNT(*) AS envelope_count
FROM learning_canvas_cleanup_tasks
GROUP BY key_version ORDER BY key_version;
```

For an abandoned state that will not be superseded, take a backup, obtain change approval, and
delete only the reviewed connection row after confirming that it is expired and unclaimed. Use a
bound `:connection_id` and `:old_key_version`; never substitute untrusted text or run a blanket
delete. D1 uses these guarded statements:

```sql
DELETE FROM learning_google_oauth_states
WHERE connection_id = :connection_id AND key_version = :old_key_version
  AND claim_marker IS NULL AND datetime(expires_at) <= datetime('now');

DELETE FROM learning_canvas_oauth_states
WHERE connection_id = :connection_id AND key_version = :old_key_version
  AND claim_marker IS NULL AND datetime(expires_at) <= datetime('now');
```

On PostgreSQL, use the same exact connection/key predicates and `claim_marker IS NULL`, replacing
the final time predicate with `expires_at::timestamptz <= CURRENT_TIMESTAMP`. Verify that exactly
one approved row was affected.

A Google callback can claim a state immediately before an administrator disconnects the connection
or another operation changes its revision. A claim has no independent expiry cleanup, and an
expired claimed state cannot then be superseded or completed. Before retiring an old key, use this
read-only detail inventory to identify only old-key claimed states whose connection is deleted or
whose revision no longer matches:

```sql
SELECT s.connection_id, s.connection_revision,
       c.revision AS current_connection_revision,
       s.expires_at, s.claim_marker, s.key_version
FROM learning_google_oauth_states AS s
JOIN learning_provider_connections AS c ON c.id = s.connection_id
WHERE s.key_version = :old_key_version
  AND s.claim_marker IS NOT NULL
  AND (c.deleted_at IS NOT NULL OR c.revision <> s.connection_revision)
ORDER BY s.connection_id;
```

Record the reviewed detail result as change evidence without copying the encrypted verifier. For
each approved result, bind its exact connection, old key version, and claim marker to this D1
statement. It deletes no current-revision state and no unexpired state:

```sql
DELETE FROM learning_google_oauth_states
WHERE connection_id = :connection_id
  AND key_version = :old_key_version
  AND claim_marker = :reviewed_claim_marker
  AND datetime(expires_at) <= datetime('now')
  AND EXISTS (
    SELECT 1 FROM learning_provider_connections AS c
    WHERE c.id = learning_google_oauth_states.connection_id
      AND c.provider = 'google_classroom'
      AND (c.deleted_at IS NOT NULL
           OR c.revision <> learning_google_oauth_states.connection_revision)
  );
```

For PostgreSQL, use the same exact predicates and replace the expiry line with
`expires_at::timestamptz <= CURRENT_TIMESTAMP`. Run one reviewed connection at a time, verify that
exactly one row was affected, and rerun both inventories. Never delete a current-revision,
unexpired, unreviewed, or differently claimed state.

Verify that no credential, OAuth-state, or cleanup envelope still references the old
`key_version`; **do not remove an old key** before that inventory reaches zero and a rollback window
has passed. Removing a referenced key fails closed and can prevent refresh or cleanup; there is no
bulk automatic re-encryption command in 1.1.0.

### Google Classroom OAuth and optional Pub/Sub

In the Google Cloud project that will own the integration, enable the Google Classroom API and
configure an OAuth consent screen with the church's reviewed name, support contact, authorized
domain, privacy policy, and only the scopes below. Create a Web application OAuth client with the
canonical `APP_ORIGIN` callback (replace the example host; do not add alternates):

```text
https://church.example.org/admin/learning/google/callback
```

Store both OAuth values only through Worker secrets:

```bash
npx wrangler secret put GOOGLE_CLASSROOM_CLIENT_ID
npx wrangler secret put GOOGLE_CLASSROOM_CLIENT_SECRET
```

The implementation always requests these five scopes; review Google's consent/verification rules for
the selected deployment and do not grant broader write, Drive, or domain-wide delegation access:

```text
https://www.googleapis.com/auth/classroom.courses.readonly
https://www.googleapis.com/auth/classroom.coursework.students.readonly
https://www.googleapis.com/auth/classroom.courseworkmaterials.readonly
https://www.googleapis.com/auth/classroom.push-notifications
https://www.googleapis.com/auth/classroom.rosters.readonly
```

One more read-only scope is optional and off by default. It is requested only when the staff member
ticks *Also allow reading participants' email addresses* while authorizing:

```text
https://www.googleapis.com/auth/classroom.profile.emails
```

It lets the participants page suggest a church person who has verified the same address. The address
is not stored, and linking by hand works without it. Add this scope to the consent screen only if the
church wants the suggestion. To stop using it, authorize the connection again without the box.

Domain-wide delegation is not supported for Google Classroom notification registrations; the
authorizing administrator/teacher must retain the OAuth grant and access to each mapped course.
For scheduled/manual polling only, leave all three Pub/Sub identifiers below absent. To enable
notifications, create one Pub/Sub topic and grant
`classroom-notifications@system.gserviceaccount.com` permission to publish to it. Create a push
subscription for that topic with this exact HTTPS endpoint:

```text
https://church.example.org/api/learning/google/pubsub
```

Enable authenticated push. Attach a user-managed service account in the same Google Cloud project,
set the OIDC audience to that exact endpoint URL, and grant the Pub/Sub service agent the documented
permission to mint OIDC tokens for that service account. Church4Christ verifies the Google issuer,
RS256 signature, exact audience, service-account email, verified-email claim, token lifetime, and
exact subscription name. Set all three non-secret identifiers together in Worker vars (or the
equivalent reviewed environment configuration); partial configuration fails closed:

```text
GOOGLE_CLASSROOM_PUBSUB_TOPIC=projects/<project>/topics/<topic>
GOOGLE_PUBSUB_SERVICE_ACCOUNT_EMAIL=<push-identity>@<project>.iam.gserviceaccount.com
GOOGLE_PUBSUB_SUBSCRIPTION_NAME=projects/<project>/subscriptions/<subscription>
```

See Google's official [Classroom push-notification guide](https://developers.google.com/workspace/classroom/best-practices/push-notifications),
[OAuth scope catalog](https://developers.google.com/identity/protocols/oauth2/scopes), and
[authenticated Pub/Sub push guide](https://cloud.google.com/pubsub/docs/authenticate-push-subscriptions).
Classroom registrations last one week; the `:15` maintenance pass renews registrations nearing
expiry and cleans replaced registrations. Notifications only schedule authoritative reconciliation.
On disconnect, the local connection and its credential are disabled from active use, and live
registration rows are removed. The encrypted row in `learning_provider_credentials` remains
available only so the durable
`0022_learning_google_cleanup_saga.sql` path can call `registrations.delete()` and revoke the
Google refresh token with bounded retry. Successful finalization deletes the encrypted credential
and cleanup tasks. Google OAuth states and notification receipts are not removed by disconnect;
they remain subject to the documented retention policy and reviewed key-rotation procedure. Do not
delete a pending cleanup row or old credential key just to hide an error.

### Canvas OAuth and signed Live Events

Canvas is disabled until all three Canvas bindings are configured with `wrangler secret put`:
`CANVAS_OAUTH_CLIENT_ID`, `CANVAS_OAUTH_CLIENT_SECRET`, and `CANVAS_ALLOWED_ORIGINS`.
The allowlist value is non-secret configuration encoded as a JSON array of one to sixteen
exact public HTTPS origins, for example `["https://canvas.example.org"]`; it is kept out of
tracked configuration so no real institution URL is committed. The Worker rejects private,
loopback, local-only, duplicate, non-canonical, and unlisted origins before any OAuth secret or
provider token is sent. A Canvas connection's origin is immutable; moving to another Canvas
instance requires a new pending connection and a new OAuth authorization.

Create the Canvas developer key with this exact OAuth redirect URI (replace the host with the
canonical `APP_ORIGIN` host):

```text
https://church.example.org/admin/learning/canvas/callback
```

Grant only the API scopes the adapter calls. Canvas scope templates are literal; in particular,
the single-course read is `:id`, while course-child endpoints use `:course_id`:

```text
url:GET|/api/v1/courses
url:GET|/api/v1/courses/:id
url:GET|/api/v1/courses/:course_id/enrollments
url:GET|/api/v1/courses/:course_id/assignments
url:GET|/api/v1/courses/:course_id/quizzes
url:GET|/api/v1/courses/:course_id/students/submissions
```

The requests use no `include` parameter, so the key setting **Allow Include Parameters** is not needed.

Version 1.9.2 replaces six permissions of earlier versions with `students/submissions`, which reads
the submissions of several learners at once. When upgrading a connected Canvas:

1. Add `url:GET|/api/v1/courses/:course_id/students/submissions` to the developer key first.
2. Deploy, then authorize each Canvas connection again at **Admin → Learning**.
3. Remove the six permissions that are no longer used: modules, their items, one module item (`items/:id`),
   pages, files, and the submissions of one assignment. Wait until you are sure that you will not go back
   to v1.9.1, which still needs them.

Until step 2, a key that enforces scopes refuses the submissions, so synchronization stops and the Learning
page asks staff to authorize again. The connection stays active and members keep the last complete result.

For Canvas Live Events, configure the HTTPS delivery URL as
`https://church.example.org/api/learning/canvas/live-events`. Church4Christ accepts only signed compact
JWT requests verified as `RS256` against Instructure's fixed JWKS URL,
`https://8axpcl50e4.execute-api.us-east-1.amazonaws.com/main/jwks`. Map a course before enabling
its events: Church4Christ reads `root_account_id` from Canvas's authoritative
`GET /api/v1/courses/:id` response and persists it as the account binding. There is deliberately
no administrator-entered root-account field, and a later course whose authoritative root differs
is rejected. Configure Live Events in that same Canvas root account; do not proxy the delivery URL
or substitute another JWKS endpoint.

Canvas OAuth/provider requests use a single ten-second deadline covering both response headers
and the entire response body; the Live Events reconciliation pass has a 25-second parent deadline.
Disconnect first commits a local disable, deletes the active credential envelope and Canvas private
state, and moves the encrypted token envelope into forward migration
`0024_learning_canvas_cleanup_saga.sql`. A Canvas outage therefore cannot keep a connection active.
This local disable is committed before the bounded cleanup retry, so provider downtime cannot
reactivate the connection.
The twice-hourly Learning maintenance pass retries at most one encrypted Canvas revocation task,
refreshing an expired access token when safe and persisting the rotated envelope before revoke. If
a prior revoke succeeded but local task deletion crashed, a later Canvas `400`/`401` is followed by
one bounded retained-refresh attempt. Only an exact bounded HTTP `400` JSON response whose `error`
is `invalid_grant` completes the task; `401` responses such as `invalid_client`, transport failures,
timeouts, and `5xx` responses retain it for retry after operator configuration is corrected.

For D1 Free budgeting, the worst Canvas cleanup pass uses at most six database queries and three
provider requests. It shares the `15,45 * * * *` invocation with the existing bounded Google
Classroom pass, whose covered worst case is 43 database queries and 18 provider requests; the
combined ceilings are therefore 49 D1 queries and 21 provider requests. Canvas admin disconnect is
also bounded (at most 13 application queries and three provider requests), and Canvas Live
Events reconciliation caps normalized provider pages at 47. Every page is at most one Canvas request,
so 47 pages plus the reserved JWKS, refresh, and course reads are 50 requests. Enrollment records are collected across bounded remote pages before one
coherent tuple per Canvas user is emitted; cached output pages consume the same page/item/byte
budgets but no additional Canvas subrequests. Keep these constants and their budget tests in sync
when adding endpoints.

Manual sync is an authenticated Learning-admin action. Scheduled sync scans one fair active mapped
course; `:45` reconciliation runs that bounded sync. Authenticated Google Pub/Sub or Canvas Live
Events notifications deduplicate and acknowledge promptly, then schedule the same authoritative
reconciliation through `ctx.waitUntil`; a notification payload is never treated as the snapshot.
At `:15`, the separate bounded maintenance half handles one Canvas disconnect cleanup and Google
registration cleanup/renewal. Transient provider `429`/`5xx` results use at most two attempts with
bounded backoff; permanent auth or permission failures require reconnect and preserve the last
complete snapshot.

Two separate Cloudflare limits apply to one Worker invocation. D1 allows 1,000 queries on the Free plan, and
on Workers Paid 10,000 unless you configure another limit. Workers Free allows 50 external subrequests, which are
requests to other services such as Google or Canvas; D1 queries do not count towards these 50. The Learning
sync keeps its own, lower ceiling of 50 D1 queries. The reconciliation
planner reserves cold middleware, route/receipt, identity, credential-refresh, and finalization
work. Google reserves 12 D1 queries per attempt and Canvas 14; the two-attempt invocation tests
remain at or below 50. The 47 Google pages plus three reserved provider/JWKS/refresh requests and
47 Canvas normalized pages plus reserved Live Events JWK/refresh/course reads are provider-library
internal hard maxima. Every production sync
trigger—manual, scheduled, Google Pub/Sub, and Canvas Live Events—uses the lower orchestration caps
of 21 Google pages or 21 Canvas pages per attempt. The two attempts share that budget: the first may
use all 42 Google or 42 Canvas pages, and a retry starts only with what is left. Do not raise page, item, byte, elapsed-time,
retry, query, or subrequest constants without rerunning boundary tests against current
[D1 limits](https://developers.cloudflare.com/d1/platform/limits/) and
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/).

## 3. Create the database tables

Apply the migrations to your new remote database:

```bash
npm run db:migrate:remote
```

This creates every table. It does **not** load the demo content — a real deployment starts
empty, and you add your church's content through the admin area.

The local `npm run db:seed-media:local` command is only for the developer demo. Uploaded
media starts empty too; the bundled decorative images ship with the application. Admins
can upload the homepage hero, event images, ministry covers, and profile pictures through
the admin area or profile pages after the site is live.

### D1 capacity for People CSV imports

The People admin's CSV importer is atomic on both D1 and PostgreSQL: it reparses and
preflights the selected file on the server, then commits every person, household, and
membership together or commits nothing. Do **not** work around a D1 limit by splitting one
request into chunks; the importer intentionally never makes partial commits.

D1 currently allows 1,000 queries per Worker invocation on the Free plan and 10,000 by default on Workers Paid,
and counts one atomic batch as a single query. The largest accepted CSV (200 people in 100
households) is one batch of about 1,100 statements on D1, and of 1,500 on PostgreSQL. Its preflight reads every stored email and household
name in pages of 5,000, so the number of queries follows the size of the directory and not the
size of the file: with 20,000 people and 8,000 households, a preview uses 12 queries and a commit 25.
The Free plan also limits a request to 10 ms of CPU time, which a full file or an export of a large
directory can pass, so plan for Workers Paid when you import or export thousands of people. These
query counts were measured with a local D1 database, not on a deployed Free plan. Cloudflare prices
and limits change, so treat the current
[Cloudflare D1 limits](https://developers.cloudflare.com/d1/platform/limits/) and
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/) as
authoritative rather than relying on this snapshot.

Saved mapping profiles use forward migration `0012_people_import_mappings.sql`. Profiles
store expected headers and mapping configuration, never uploaded source rows or sample
values. The mapping workflow keeps the same 200-row atomic import boundary and the same
preflight, so a D1 deployment with large mapped imports should be on Workers Paid too. Profile
storage does not change the cost of a commit.

Aggregate Service Attendance uses forward migration `0013_service_attendance.sql` on both
backends. Apply it before enabling the `attendance` module or deploying
`/admin/attendance`; it creates the adult aggregate, effective Children-event links, and
link-state tables. See [`features/service-attendance.md`](./features/service-attendance.md)
for the privacy, access, and report limits.

Activity Score uses forward migration `0016_activity_score.sql` on both backends. Apply it
before enabling `activity-score` or deploying `/admin/activity-score`; it stores the
church-wide model while scores remain live calculations. See
[`features/activity-score.md`](./features/activity-score.md).

After the Learning schema is present, apply `0026_activity_score_learning.sql` on both
backends before exposing Learning as an Activity Score source. It preserves the existing
model and adds Learning disabled with weight zero; grades and provider content are not copied.

For Learning 1.1.0, the portable forward sequence is identical on both backends and must remain
in this exact numeric order:

1. `0017_learning.sql` — provider-neutral connections, programs, courses, identities,
   enrollments, metadata snapshots/events, and bounded sync runs.
2. `0018_learning_sync_leases.sql` — crash-recovery and finalization leases.
3. `0019_learning_sync_policy_fingerprint.sql` — URL-policy fingerprint on each run.
4. `0020_learning_google.sql` — Google OAuth, registration, and receipt metadata.
5. `0021_learning_google_receipt_lifecycle.sql` — reclaimable Pub/Sub receipt lifecycle.
6. `0022_learning_google_cleanup_saga.sql` — durable registration/disconnect cleanup.
7. `0023_learning_canvas.sql` — Canvas OAuth, account binding, Live Events receipts.
8. `0024_learning_canvas_cleanup_saga.sql` — durable encrypted token-revocation cleanup.
9. `0025_learning_sync_schedule.sql` — fair scheduled-attempt timestamp/index.
10. `0026_activity_score_learning.sql` — default-disabled Learning engagement dimension.

Never load the Genesis fixture in production. It is a local fictional snapshot, has no provider
credential or network dependency, and all of its Canvas/provider launch URLs use `.example.test`.

## 4. Set the session secret

Sessions are signed with `SESSION_SECRET`. Generate a strong random value (32+ bytes) and
store it as a Cloudflare **secret** — never in `wrangler.jsonc` or `vars`:

```bash
# Generate a value:
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"

# Store it (paste the value when prompted):
npx wrangler secret put SESSION_SECRET
npx wrangler secret put NEWCOMER_RATE_LIMIT_SECRET
```

Rotate this secret if it is ever exposed; changing it signs everyone out. See
[`SECURITY.md`](../SECURITY.md).

### Stable identity-source key

Giving, Registration, Groups, Teams, Newcomer, import, and Planning Center source
record identifiers use a separate HMAC secret so routine OTP or magic-link key rotation
cannot make an existing record unreachable and create a duplicate. Guided setup creates
`IDENTITY_SOURCE_KEY_SECRET` as a Worker secret and sets `IDENTITY_SOURCE_KEY_ID=v1`.
The end-to-end ownership, OTP, review, recovery, business-continuation, and Planning Center
boundaries are described in [Member identity](features/member-identity.md).
For a manual installation, run:

```bash
npx wrangler secret put IDENTITY_VERIFICATION_SECRET
npx wrangler secret put IDENTITY_SOURCE_KEY_SECRET
npx wrangler secret put IDENTITY_RECOVERY_KEY_SECRET
```

`IDENTITY_SOURCE_KEY_SECRET` and `IDENTITY_SOURCE_KEY_ID` are pinned in
`identity_source_key_config` with a non-secret verification tag before the first source
record is accepted. Do not rotate either value in place. Runtime source lookup and the
doctor canary fail closed if the binding differs from the database pin, before any lookup
or insert occurs. A future rotation must ship a reviewed transactional rewrap migration
that retains the old key until every source and observation digest has moved to the new
key id; simply replacing the Worker secret is not a rotation procedure.

### Stable identity-recovery key

High-risk recovery veto tokens and encrypted security-notification payloads use
`IDENTITY_RECOVERY_KEY_SECRET` with `IDENTITY_RECOVERY_KEY_ID=v1`, independently of the
rotatable `IDENTITY_VERIFICATION_SECRET`. The runtime pins the key id and a non-secret
verification tag in `identity_recovery_key_config` before it creates or drains recovery
mail. A mismatched or missing binding fails closed before an outbox row is claimed, so it
must never be replaced in place. Restore the pinned key if configuration drifts; a real
rotation requires a reviewed transactional migration that re-encrypts every unsent payload
and preserves old-key verification for already-delivered veto links.

Recovery request, first-approval, and completion notices are enqueued in the same database
transaction as their state change. Delivery uses retryable leases and immutable receipts.
The Worker's bounded hourly scheduled sweep retries pending/failed rows and expired leases;
page traffic and `waitUntil` availability are not liveness requirements. Treat an invalid
recovery-key doctor/health result as a deployment blocker, especially because first-approval
mail carries the fraud-veto link.

Before production traffic, verify that OTP email delivery works through the configured sender
and that repeated requests are rate-limited without exposing whether a Person exists. Do not
seed verified owners, source attachments, recovery approvals, or merge approvals with ad-hoc
SQL. These records are version-bound security evidence and must be created through the
application workflows. Migration 0033 provides sealed merge preview/approval controls;
0036 adds the closed-handler execution and separately approved 24-hour rollback path.
Two profiles [cannot be merged yet](features/member-identity.md#merging-two-profiles-does-not-work-yet), so do not plan
with merges. The safeguards and irreversible boundaries are in the
[feature guide](features/member-identity.md#merge-execution-and-24-hour-rollback). Never restore credentials, sessions, revocations, or
privileges from the rollback journal.

## 5. Set up email

Church4Christ sends transactional email (sign-in magic links, scheduling requests, the
weekly digest) through the Cloudflare **Email** binding declared in `wrangler.jsonc`
(`send_email`). Before any remote send, put the sender domain on Cloudflare DNS and
[onboard it for Email Sending](https://developers.cloudflare.com/email-service/get-started/send-emails/)
in the Cloudflare dashboard. The `allowed_sender_addresses` binding option restricts which
From addresses the Worker may use, and `EMAIL_FROM` selects the application's From address;
neither setting onboards or verifies the sending domain. See the official
[send-binding configuration](https://developers.cloudflare.com/email-service/configuration/send-bindings/).

Then choose the path that matches what you are doing:

- **Local development only:** guided Local setup writes `EMAIL_DEV_LOG=1` to `.dev.vars`.
  Messages, including magic links, print in the `npm run dev` terminal and are not sent.
  Do not add this setting to deployed `wrangler.jsonc` configuration.
- **Controlled deployed testing:** after onboarding the sending domain, verify a
  destination address in your Cloudflare account and send only to that address. Cloudflare
  currently does not charge for sends to verified destinations.
- **Production recipients:** after onboarding the sending domain, sending to arbitrary
  addresses currently requires the **Workers Paid** plan. Set
  `allowed_sender_addresses` and `EMAIL_FROM` to an address on that onboarded domain.

These plan rules are an **August 2026 snapshot** and are subject to change. Confirm them on
the official [Email Service pricing](https://developers.cloudflare.com/email-service/platform/pricing/)
and [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) pages.

## 6. Deploy

```bash
npm run deploy
```

This builds the site and pushes the Worker. It prints a `*.workers.dev` URL you can open
right away to confirm it is live.

## 7. Point your own domain at it

Using `church.yunfei-song.com` as the example:

1. Make sure the domain (`yunfei-song.com`) is on your Cloudflare account (add it as a site
   if it is not).
2. In the dashboard, go to **Workers & Pages → church4christ → Settings → Domains & Routes
   → Add → Custom domain**, and enter `church.yunfei-song.com`. Cloudflare creates the DNS
   record and certificate for you.
3. Update `vars.APP_ORIGIN` to `https://church.yunfei-song.com` and `vars.EMAIL_FROM` to
   an address on that domain, then `npm run deploy` again so the running Worker knows its own
   origin (this matters for CSRF checks and absolute links).

### Search engines

`APP_ORIGIN` also sets the canonical links, Open Graph URLs, `/robots.txt`, and
`/sitemap.xml`, so set it to the domain visitors use. The sitemap lists the public landing
pages of enabled modules and published custom pages in both languages; signed-in, admin,
token, and kiosk pages are excluded and disallowed in `robots.txt`.

To verify ownership with an HTML meta tag instead of DNS, add the token (only the
`content` value) as a plain Worker variable and redeploy:

```jsonc
"vars": {
  "GOOGLE_SITE_VERIFICATION": "token-from-google-search-console",
  "BING_SITE_VERIFICATION": "token-from-bing-webmaster-tools"
}
```

Then submit `https://<your-domain>/sitemap.xml` in Google Search Console and Bing
Webmaster Tools. A DNS-verified domain property needs no meta tag.

## 8. Sign in as the first admin

`npm run setup` creates or explicitly promotes the first administrator through the same
validated bootstrap path on both databases. For a new administrator, the trusted CLI
operation creates the person, active email contact link, verified owner, and ownership
audit together in one transaction. This runs with **Include demo content** and **No demo
content**; it does not depend on demo identities or the migration's legacy backfill.

Setup verifies the administrator's current sign-in eligibility before marking that step
complete. If the transaction fails, its writes roll back. If only the local checkpoint
write fails, rerunning verifies the committed identity without creating another owner or
audit. Existing accounts retain their contact ownership: `--promote-existing-admin`
changes privileges, but does not verify an email, transfer ownership, or restore revoked
ownership. An existing administrator without an eligible identity must complete the
[trusted identity review or recovery workflow](features/member-identity.md) before setup
can finish. Do not insert an admin or verified owner with ad-hoc SQL.

**Running setup again with another administrator address.** The plan then shows the old and the new address, for a local
and for a deployed site. What happens depends on the new address:

- **Nobody has it under People:** setup creates another super administrator with this address as confirmed. The earlier
  administrator stays one.
- **It is already under People:** setup never confirms the address of an existing profile. It stops if that profile is not an
  administrator who can sign in.

`--promote-existing-admin` makes somebody who can sign in already a super administrator. Setup checks first whether the person can
sign in with this address in their home campus. If not, it stops and gives this person no rights; other steps of the same run may already be done:
[send an invitation](features/people-households.md#invite-somebody-to-sign-in) first, and run setup again after the person has
confirmed. Up to 1.9.4, setup gave the rights before this check. A profile that got them that way keeps them: remove the role
before you send the invitation.

Setup does not ask the person for a confirmation, so check the address twice. Whoever runs it has full access to the
database anyway. To let somebody else sign in, use the normal way: add the person under **People** and
[send an invitation](features/people-households.md#invite-somebody-to-sign-in).

Use the email you supplied to setup. Open `https://church.yunfei-song.com/en/signin`, enter
that email, and request a link.
The magic link is delivered by email. For a local run only, `EMAIL_DEV_LOG=1` prints it in
the `npm run dev` terminal instead. Click it and you are in as an admin. From there, set
your church's name, address, service times, and theme in **Settings**, and start adding
content.

Local setup also writes `AUTH_DEV_BYPASS_EMAIL` for development. Remove that line from
`.dev.vars` when checking the real sign-in flow; automatic development access does not
prove that email delivery or contact ownership works.

## 9. (Optional) Configure Planning Center synchronization

This read-only synchronization links Planning Center person records to people who already exist
here; it does not create them. To bring the directory itself across first, see
[Move people out of Planning Center with an AI agent](planning-center-mcp.md).

Planning Center uses the official two-field Personal Access Token through Worker secrets:

```bash
npx wrangler secret put PLANNING_CENTER_CLIENT_ID
npx wrangler secret put PLANNING_CENTER_SECRET
npx wrangler secret put PLANNING_CENTER_WEBHOOK_SECRET
npx wrangler secret put PLANNING_CENTER_USER_AGENT
```

The User-Agent must identify the application and include a contact URL or email, for
example `Church CMS (https://church.example/contact)`. The webhook secret must contain
at least 16 non-space characters. After setting the secrets, a
super-admin with a recent email step-up configures an active campus and numeric
organization ID at **Admin → People → Planning Center**. The application
performs an authoritative `GET /people/v2` Organization check before creating or
resuming a connection, so a PAT/org/campus mismatch fails closed; connections can be
paused there without exposing credentials. An organization is pinned to one current
campus connection. To replace it, pause and permanently disable the old connection,
then create the replacement; the old connection ID and append-only evidence remain for
audit, while cursors and mappings are never reused across organizations. The database
stores only the fixed official API URL/organization and redacted job status; it never
stores credentials, webhook bodies, or contact fields in receipts. Configure the webhook
endpoint as
`/api/planning-center/webhook/<connection-id>` and use the `X-PCO-Webhooks-Authenticity`
HMAC header. The hourly Worker schedule enqueues and retries authoritative sync work
even when an incoming request has no `waitUntil` context; a 200 webhook response means
the receipt and durable jobs were committed together. Super-admin manual sync requires
a recent email step-up. Both hourly and manual enqueue are bounded and fair across current
connections. Sync jobs use durable leases and persisted retry times; official rate headers
and `Retry-After` delay the next attempt instead of causing a tight retry loop.

What the synchronization does with a person:

- **New or changed.** The name, email and phone that Planning Center has are kept as evidence, and a verified contact
  that belongs to one active member of the campus links the two records. A change becomes a new version of the
  evidence. It never changes the person's name, contacts, membership or campus here. Another campus or an inactive
  profile in Planning Center therefore changes nothing here either. An answer older than the last one is ignored.
- **Details that now belong to somebody else here.** The link is not moved. It goes to review, and a review case for the
  two church people opens. No page shows the open cases yet, and none can decide them. The link comes back when the
  details in Planning Center point to the first person again.
- **Deleted.** Only the link is removed. The person's account, membership, contacts and records in the church stay. If
  the person comes back in Planning Center, the next synchronization links them again, but only if the details still fit
  the same church person. Otherwise the link waits in review, and somebody has to decide. If the details now belong to
  somebody else here, a review case opens. This also holds when a connection was disabled and made again for the same
  organization. To remove somebody from the church, do that under **People**.
- **Merged.** Before the link of a missing person is removed, the application asks Planning Center for a merge. If both
  profiles were linked to different church people, a review case opens. Nothing is merged here.

Each hourly run asks for up to 10 people one by one and reads one list page of 25 people for each connection, so a first
import of 1,000 people takes about 40 hours. People named by webhooks wait in line, also when several
arrive within an hour. The line holds about 200 people with ids of nine digits, and fewer with longer ids; anybody beyond
that is found by the next complete list. When a complete list has not shown somebody, the application asks for that person
by id. It asks for at most 100 such people after each complete pass through the list, so very many deletions take several
passes. Only a "not found" answer counts as deleted, never the absence from a list. This also finds changes and deletions whose
webhook was lost. After an expired or replaced token, the synchronization goes on where it stopped once the new
secret is set. The new token must belong to the same Planning Center organization. Otherwise the
synchronization reads and deletes nobody, and the connection shows `sync_failed`. Subscribe the webhook to the person events (created, updated, destroyed) and, if offered, the person merger event.

**Last success** on the Planning Center page means that the last run ended without an error. It does not mean that
everybody has been processed: people can still wait in line or in review.

With one connection, a run sends up to about 24 requests to Planning Center. Workers Free allows 50 external requests per
run, and the synchronization shares them, and the limits on database queries and CPU time, with the other hourly jobs.
Workers Paid is the safer choice if you use this synchronization.

Planning Center person identifiers are namespaced by organization. If an identity merge
preview references either person's PCO mappings, the exact opaque mapping set is sealed
with the preview. The database requires high-risk two-person approval plus a bound
`external_identity` decision. Any later provider remap makes approval or execution stale,
and mappings cannot be inserted, transferred, updated, or deleted while that merge is
executing; the operator must review a fresh resolution case instead. Planning Center Person
Merger events are evidence only: synchronization never creates a local Person or performs a
local merge.

Repository tests do not call a live Planning Center tenant. Before production enablement,
use staging to verify the target organization's read-only credentials, Organization check,
pagination, rate-limit/`Retry-After` behavior, webhook HMAC and retries, and representative
People/Person Merger events. Do not enable the production connection until this check is
recorded. Local fixtures and database tests do not close this external verification gap.

## 10. (Optional, D1 only) Enable nightly backups

The nightly D1 → R2 backup is off until you configure it. To turn it on:

1. Uncomment and fill `vars.CF_ACCOUNT_ID` and `vars.D1_DATABASE_ID` in `wrangler.jsonc`.
2. Create a **scoped** Cloudflare API token with permission to export that one D1 database,
   and store it as a secret:

   ```bash
   npx wrangler secret put D1_EXPORT_TOKEN
   ```

3. `npm run deploy`. Each night the Worker writes `backups/YYYY-MM-DD.sql` into your R2
   bucket (reachable only by you — never through the public `/media` route). If any of the
   three values is missing, the backup logs a line and skips, so nothing breaks.

   Do not import the file directly: with an export of a made-up site, Wrangler stopped with "no such table".
   Use `npm run restore`, and [practice it](restore.md#d1) before you rely on the backup. We tested this with files
   from the local emulator, not from a live account.

The Worker waits up to about 4.5 minutes for Cloudflare to prepare the export, then streams it to
R2, so the dump can be larger than the Worker's memory. Cloudflare notes that D1 cannot answer
queries while it prepares an export.

**Check that backups are working** on the admin dashboard (`/admin`), signed in as a super
administrator. It shows:

- when the last backup succeeded;
- a warning when the latest run failed, with the reason (for example a refused export token);
- a warning when nothing has succeeded for more than two days, which also covers a job that has
  stopped running. One missed night with no recorded failure does not warn;
- that no backup has run yet, until the first night after you turn backups on or upgrade from a
  version that kept no record.

Only super administrators see this, and only while all three values are set: if one is removed,
backups stop and the notice disappears with them. From the checkout you deploy with
(`church.config.json` in `deploy` mode), `npm run doctor` reads the same record and warns on a
failed or old backup; a `local` checkout reads the local database, where no backup runs. A run
that fails stores no file for that night; the Worker log has only a short reason, and the HTTP
status if there was one, as `backup failed: …`. Nothing is emailed, so make looking at the dashboard part of someone's
routine.

The backup file contains **member data** (names, emails, phone numbers). Keep the export
token scoped to the minimum and treat the bucket as private — see [`SECURITY.md`](../SECURITY.md).
The dashboard confirms storage only. Download the matching `.sql.manifest.json`
beside the SQL if present. The Worker counts every application table on the
exported database and compares its current [Time Travel bookmark](https://developers.cloudflare.com/api/d1/time-travel/methods/get-bookmark/)
with the [export bookmark](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/export/).
If writes moved the bookmark, those counts are advisory. The Worker uses
[R2's stored checksum](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#checksums)
or the [multipart ETag](https://developers.cloudflare.com/r2/objects/upload-objects/)
without buffering another copy. A missing manifest does not fail the SQL backup.
The dashboard warns when matching counts are unavailable. A bounded check in
the same table scan flags possible D1 export changes to line breaks, NUL characters and large
integers. The dashboard names up to ten of these rows, or gives only
the total if there are more. If the inventory times out or cannot run, keep the SQL and treat the
snapshot as unchecked. [Practice restoring both files](restore.md)
before relying on them. Uploaded media and Worker secrets need separate recovery plans.

## 11. (Optional) Put Cloudflare Access in front of `/admin`

For an extra layer, you can require Cloudflare **Access** (Zero Trust) sign-in before anyone
can even reach `/admin`, on top of the app's own magic-link auth. This is defense in depth
and entirely optional; it does not replace application security, dependency maintenance,
backups, or monitoring. Configure it in the Cloudflare Zero Trust dashboard as a
self-hosted application covering the `/admin*` path.

Do not expand that optional policy to the whole site just to protect ministry tools. Group,
Sunday School, and ministry/team leaders use `/{locale}/manage` and the linked localized
management pages outside `/admin`; those routes enforce the normal magic-link session plus
resource-scoped application-level authorization on every read and write. This keeps delegated
leaders out of the site-wide admin console while allowing them to manage only the groups,
classes, ministries, and teams assigned to them without a Cloudflare Zero Trust account.

![Go-live proceeds from setup and doctor through deployment, domain and HTTPS, email and first-admin checks, then a backup restore drill and monitoring; each operator-managed step must be verified](./images/diagrams/go-live-readiness.png)

## Go-live checklist

Before announcing the site, collect evidence for every item that applies to the modules
you enabled:

- **Health:** request `https://your-domain/healthz` and confirm a `200` response with
  `{"ok":true}`.
- **First administrator:** request the first admin's magic link from the deployed sign-in
  page, receive it through the production email path, open it, and confirm the admin home
  loads.
- **Production email:** send a representative transactional message to an allowed real
  recipient and confirm delivery rather than relying on the local terminal email log.
- **Routes:** open the enabled public and admin routes that the launch depends on using the
  final domain; confirm disabled modules do not appear as enabled navigation.
- **Schedules:** confirm the deployed cron triggers match the selected database and
  enabled modules, then inspect a real invocation or controlled test in Worker logs.
- **Backup artifact:** record the location and timestamp of a recent D1 export or Supabase
  backup, plus the separate plan for uploaded R2 media.
- **Restore drill:** restore that artifact into a non-production environment and verify
  representative records and media references before depending on it for recovery. For a D1 export or a
  supported PostgreSQL custom archive, use `npm run restore` with a new, empty target, as in the
  [practice restore guide](restore.md), and read [what it proves](upgrade.md#what-the-commands-prove). For Supabase's own
  exports or managed backups, follow Supabase's restore procedure in a separate project and
  [compare the row counts](upgrade.md#2-back-up-before-staging-and-production). Never practice on the live site.
- **Monitoring:** configure a named owner and notifications for Worker, email, scheduled
  job, and backup failures, then confirm a test notification reaches that owner.

## Keeping it running

- **Redeploy reviewed application-only changes** with `npm run deploy`. For a source upgrade,
  use [`upgrade.md`](./upgrade.md): inspect operator impact, back up state, rehearse in staging,
  apply the selected backend's forward migrations, deploy, and verify.
- **Deployment is intentionally manual.** This public repo's CI builds and tests every
  change but never deploys — so no Cloudflare credentials ever live in a public repo. If
  you want push-to-deploy, keep a **private** copy of the repo and add a deploy step there
  with a scoped `CLOUDFLARE_API_TOKEN` secret; your keys stay off the public internet.
- **Update dependencies** periodically and run `npm audit` (see [`SECURITY.md`](../SECURITY.md)).
- **Monitor and recover:** review Worker and email failures, verify scheduled backups, keep
  an off-site copy where appropriate, and rehearse restores before an incident.
- **Never commit** `.dev.vars` or any secret — verify before every commit.

Before opening a new installation to the public, visit `/admin/onboarding` as a real
administrator and resolve the shared checklist. A super administrator acknowledges manual
checks only after verification. Run `npm run doctor -- --strict` from the reviewed deployment
checkout. It must list no errors and no warnings; it also ends with an error code when only manual checks are left.
Bindings alone do not prove routes, jobs, backups, or restores.
