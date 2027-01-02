# Practice restoring a church database

Use a **private computer and a separate working copy** of the site with this command.
Keep the live site and original backup untouched. A database file contains private
records and can run SQL. Use only backups you trust. Never put them in Git.

1. Install Node 26.14 or later. Open PowerShell on Windows or Terminal on macOS
   or Linux in the practice project's folder (the one containing `package.json`).
   Run `npm ci`. If PowerShell blocks `npm`, use **`npm.cmd` everywhere below**.
2. Put the backup and its matching `.manifest.json` file together one folder
   above the project. For example use `church.sql` and `church.sql.manifest.json`.
   A D1 backup from 1.8.0 or later, or a PostgreSQL custom dump from 1.9.0 or
   later, can be restored without this second file. Backups from
   [older versions](upgrade.md#backups-you-already-have) are refused. Never remove a
   mismatched manifest to get past an error.
3. Pick the section for your database. Use a new empty destination with no other
   writers. Don't run setup, migrations or a demo seed against it before restoring.
   Keep live credentials, email, payments and scheduled jobs disconnected.

## D1

**Get a backup.** In your private R2 bucket, download both
`backups/YYYY-MM-DD.sql` and `backups/YYYY-MM-DD.sql.manifest.json` for the
same day. Rename the pair as above. For a new manual export, choose one command.
The first uses your current checkout's Cloudflare binding after Wrangler sign-in.
The second is for a stopped local site. Replace `practice` with its database ID
from `wrangler.jsonc` and use its local storage directory.

```sh
npm run backup -- d1 ../church.sql --source DB --remote
npm run backup -- d1 ../church.sql --source practice --local .wrangler/state
```

**Practice locally.** Run this in the practice project. Check the printed target, then
repeat the command with `--confirm practice` added. It creates
the local database and puts tables and unique indexes before rows automatically.

```sh
npm run restore -- d1 ../church.sql --target practice --local .church/restore-drill
```

Open the practice copy's `wrangler.jsonc` with a text editor. In `d1_databases`
keep `binding` set to `DB`, change `database_id` to `practice` and remove any
`preview_database_id`. Set `DB_BACKEND` to `d1`. Check the migration count and
last filename against the backup's release (57 and `0057_sms.sql` for v1.9.0 and v1.9.1,
59 and `0059_learning_sync_continue.sql` for v1.9.2, 60 and `0060_signup_email_guard.sql` for v1.9.3,
61 and `0061_pt_br_locale.sql` for v1.9.4, 62 and `0062_signin_invitations.sql` for v1.9.5).

```sh
npm exec -- wrangler d1 execute DB --local --persist-to .church/restore-drill --command "SELECT COUNT(*),MAX(name) FROM d1_migrations" --json
```

Create the plain text file `.church/practice.env` with this line, then follow
**Open the practice site** below.

```text
WRANGLER_PERSIST_TO=.church/restore-drill
```

**For an actual remote recovery** have the account owner create a new D1 database
and sign in to Wrangler. Run `npm run restore -- d1 ../church.sql --target UUID --remote`
with the new database ID. Check the printed UUID against the dashboard, then
repeat with `--confirm UUID` added. Only after checking the result should the
owner update the deployment's DB binding and backup database ID and review
the [deployment steps](deploy.md). Never deploy the practice configuration.

Remote import writes a temporary **plaintext SQL** file in a private system
temporary folder outside the project. Normal exit and handled interruptions
remove it. A forced stop or power loss can leave it behind. Rerun
`npm run restore -- --help` as the same user to clean up abandoned files.
Check the cleanup message and protect the computer until cleanup succeeds.

The local D1 exporter can change a typed `\n` in text that also contains a real
line break, or a typed `\r` alongside a carriage return. Older backups cannot
flag this. We tested local export on Windows, not hosted Cloudflare export,
managed snapshots, media recovery, macOS or Linux.

Check any listed fields against the original before use. The warning also covers
embedded NUL characters (which can prevent import) and integers outside the safe
range of JavaScript. Each location gives the table, source row ID and columns.
A number starting with # means the row position in primary key order, starting
at 1. Above ten affected rows only the total is shown. If the check was unavailable,
review these risks manually. Large files must also fit in memory during local verification.

**Long pages.** D1 refuses a single statement over 100,000 bytes, and one long page can
need more. The restore sends such a value in pieces and inserts the complete row at
the end, so you don't have to shorten anything. We tested the longest page text, layout and
page history that the site can save. D1 stores at most 2,000,000 bytes in one row.
Only a local practice site can hold more: the backup command then names the table and
the row, counted in the order of the file. Such a row can be restored locally, but a remote restore stops before
it changes anything. Shorten that page or remove that old version in the original, then make a new backup.

After saving a D1 file the backup command also loads it once in memory. **This backup did not
pass a practice load** means the file is saved but could not be restored as it is. Keep it,
check that the source is a complete Church4Christ database from 1.8.0 or later, and try again.

**The daily limit of Cloudflare's free plan.** The free plan allows
[100,000 written rows per day](https://developers.cloudflare.com/d1/platform/pricing/) for the whole account, and each
index counts as another row. In a local measurement a backup of 26,020 rows caused
101,895 written rows, about four times as many. Cloudflare doesn't say clearly whether an
import counts. If the limit is reached, no D1 query runs until 00:00 UTC, also
for a live site in the same account. Before a remote recovery of more than about 20,000 rows,
consider the paid Workers plan for that account.

## PostgreSQL

For these commands install the PostgreSQL client tools (including `psql`,
`pg_dump` and `pg_restore`) at least as new as the backup. They may be newer than
the server: we tested version 18 tools with a version 16 server. Ask the database
owner to create an empty local database named `drill` with an owner login.
Replace `postgres`, `localhost` and port 5432 as needed. For a local PostgreSQL
Docker container with socket authentication, replace `--host localhost` by
`--container NAME`; run the migration check using `docker exec NAME psql -U postgres -d drill -c "SELECT COUNT(*),MAX(name) FROM _migrations"`.

**Password.** Use a private password file. Never type a password into the command.
On Windows open `%APPDATA%\postgresql` in File Explorer (create the folder if
needed) and save `pgpass.conf` there. On macOS and Linux save `.pgpass` in your
home folder and run `chmod 600 ~/.pgpass`. In a text editor add one line for
each database, for example `localhost:5432:drill:postgres:YOUR_PASSWORD`.
Replace the last field privately. Escape a colon or backslash with a backslash.
Don't share the file. Use verified TLS for a remote server.

**Get a backup.** Use a custom archive from [the upgrade guide](upgrade.md)
or run the following on the source with a new output filename. The command
counts rows and runs pg_dump in the same snapshot. For a managed snapshot
or plain SQL file, use the provider's own procedure. This command refuses plain
SQL, and restoring it by hand can leave [three tables](upgrade.md#backups) empty.

```sh
npm run backup -- postgres ../church.dump --host localhost --user postgres --source ORIGINAL_DATABASE
```

**Practice locally.** Check the printed destination, then repeat the command
with `--confirm drill` appended. Check that the last migration matches the
source release (50 and `0050_rls_all_tables.sql` for v1.9.0 and v1.9.1, 52 and
`0053_learning_sync_continue.sql` for v1.9.2, 53 and `0054_signup_email_guard.sql` for v1.9.3, 54 and
`0055_pt_br_locale.sql` for v1.9.4, 55 and `0056_signin_invitations.sql` for v1.9.5; one more if your database ran
[0051](upgrade.md#expenses-are-held-back-main-from-27-to-30-december-2026)).

```sh
npm run restore -- postgres ../church.dump --host localhost --user postgres --target drill
psql -h localhost -U postgres -d drill -c "SELECT COUNT(*),MAX(name) FROM _migrations"
```

The restore loads schema, rows and constraints in one transaction, checks that no
constraint, trigger, access policy or row security setting is missing, repairs
generated IDs and sets function lookup only for that transaction. The restoring
login owns the objects. The expanded SQL of each section must be below 512 MiB.
A managed database with existing tables or functions will be refused. That
includes a new Supabase project.

**From a live Supabase database.** We did not test this, and you should expect the
practice restore to stop. Such a backup also holds Supabase's own tables, extensions
and access rules for roles that an ordinary PostgreSQL server does not have. In a
local imitation with one such missing role, the restore stopped and kept nothing.
`npm run backup` itself has not been tried on a live Supabase project either. Make
[Supabase's own three exports](supabase-setup.md#10-what-stays-on-cloudflare) first, and
ask your database administrator about recovery.

Two more kinds of archive are refused before the target is contacted: one that does
not store text as UTF-8 (our backup command always does), and one with PostgreSQL
large objects, which this application never creates.

If your database ran migration 0051 while it was on main from 27 to 30 December
2026, keep those tables. Even when this checkout lacks the migration, the command
warns you, restores all eleven tables and their rows, checks their counts and
keeps the migration record. The current app cannot use those records. A missing
table or missing migration record stops the restore. A database that never ran
0051 requires no extra step.

In the practice `wrangler.jsonc`, set `DB_BACKEND` to `supabase`. Uncomment
the `hyperdrive` line (remove its leading `//`), keep binding `HYPERDRIVE`
and use 32 zeros for its local ID. Create the `.church` folder if necessary.
In `.church/practice.env` save this single line with the **local practice**
connection details from your database owner. The local app needs its own
connection string even when the command-line tools use a password file.
Keep it private and URL-encode special characters in the password.

```text
CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=postgres://USER:PASSWORD@127.0.0.1:5432/drill
```

For actual recovery have the owner verify grants and policies and connect the
deployment's Hyperdrive binding to the restored database using the
[Supabase guide](supabase-setup.md) before switching over.

## Read the result and open the practice site

- **File checksum and all table counts match** means the file and restored rows
  agree with the independently recorded backup counts. Individual values were
  not compared. A checksum doesn't
  authenticate the sender or prove the original data was correct.
- **Database restored, completeness cannot be confirmed** means the manifest
  was missing or the database may have changed during export. Compare the printed table
  counts with independent records before use. A complete-looking SQL file can
  still lack rows. For a new backup, repeat during a quiet period.
  For PostgreSQL the command names `newcomer_activity`, `service_attendance` and
  `service_type_checkin_events` when they are empty. A plain `pg_restore` or `psql`
  import loses their rows, so a copy made after one may already lack them.
- **Restore stopped** means do not use this destination. Check the filename,
  matching manifest, permissions, available memory and disk space. If the command closed unexpectedly or loading
  started, try again with a **new empty database**. Never clear the original.

For a local check only, on a computer others cannot access, set `APP_ORIGIN`
in `wrangler.jsonc` to `http://127.0.0.1:44173`. In a fresh `.dev.vars` in the
project folder save the following, replacing the email with an existing
administrator in the backup and using a new random secret from a password
manager. This signs local visitors in as that person without sending mail.
Never share the server or put these values in production.

```text
SESSION_SECRET=YOUR_NEW_RANDOM_SECRET
AUTH_DEV_BYPASS_EMAIL=admin@example.com
EMAIL_DEV_LOG=1
```

```sh
node --env-file=.church/practice.env node_modules/astro/bin/astro.mjs dev --host 127.0.0.1 --port 44173
```

Open [the local dashboard](http://127.0.0.1:44173/admin). Confirm the administrator,
a household, a group, a recent check-in, a registration and multilingual text.
Stop with Ctrl+C and remove the private practice files and database when done.

Restore uploads separately from the R2 media copy, preserving object keys.
Recover the matching application version, configuration, bindings and Worker
secrets from private records. Review pending messages, payments and changes
since the backup before allowing traffic or scheduled work. Record the drill date
and result.
