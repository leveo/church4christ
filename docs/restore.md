# Practice restoring a church database

Use a private machine with this checkout, Node 26.14 or later and `npm ci` completed.
Work from a **trusted, full backup**. A dump can run SQL and contains member data.
Keep it outside the repository. Compare its size and checksum with your saved copy
when available. Older SQL files have no built-in checksum, so a missing row in an
otherwise complete file can go undetected.

Start with a **new empty database**. Keep the site, other writers, email, payments
and scheduled jobs disconnected. Leave the original database and backup alone.
The command prints the destination and refuses a populated database. Replace the
example names and paths below with yours.

## D1

Download the private `backups/YYYY-MM-DD.sql` object from your R2 dashboard, or use
the full [manual D1 export](upgrade.md#2-back-up-before-staging-and-production). Keep the file as SQL.
A direct import can fail if an insert refers to a table or unique index created later.

For a practice run, choose a new folder and a local database ID. This example uses
`practice`. To inspect it with your existing Wrangler binding, use the binding's
`database_id` (or `preview_database_id` if set) instead of `practice` and keep
the separate folder.

```sh
npm run restore -- d1 ../church.sql --target practice --local .church/restore-drill
```

For a remote recovery, create an empty D1 database in the correct account and
sign in to Wrangler. Replace UUID with that new database's ID. Run once without
confirmation, check the printed ID against the dashboard, then append
`--confirm UUID` with the same ID.

```sh
npm run restore -- d1 ../church.sql --target UUID --remote
```

The command rehearses the SQL in memory, creates tables and unique indexes before
loading rows, and adds the remaining indexes, triggers and views afterward. Use a
machine with enough free memory for the uncompressed database and SQL.

## PostgreSQL

Use the [custom pg_dump archive](upgrade.md) and PostgreSQL client tools
(`pg_restore` and `psql`) at least as new as the dump. A plain SQL export or
managed snapshot needs its provider's restore procedure. For practice, ask the
database owner for a new empty PostgreSQL database named `practice` on a local
server. Use a login that owns it. Configure the password in a private libpq
passfile outside the repository. Never put it in the command.

```sh
npm run restore -- postgres ../church.dump --host localhost --user postgres --target practice
```

Check the printed host, port and database. Repeat with `--confirm practice`.
Use `--port NUMBER` for a different port. With a local Docker PostgreSQL server,
replace `--host localhost` with `--container NAME` to run the client tools there.
For a remote host, require verified TLS through your libpq settings. A managed
project with existing tables or functions will be refused. Use its snapshot
workflow or ask the provider for an isolated empty database.

The command loads schema, rows and constraints in one transaction. It lets older
date functions find their helpers while loading attendance records. It leaves
the functions unchanged. The restoring login owns restored objects. Check roles,
grants and access policies with the database owner before connecting the site.
The expanded SQL for each section must fit in memory and be under 512 MiB.

## Check before reconnecting

- Look for **Restore verified** and compare the reported counts with your backup
  records. The command checks ten core tables and links between people, campus
  roles, households, groups, check-ins and registrations. Spot-check a family,
  permissions, multilingual names and a recent event in an isolated site.
- Restore uploaded files separately from your R2 media copy, preserving object keys.
  Recover the matching application revision, configuration, bindings and Worker
  secrets from your private records. Review pending messages and payments before
  enabling jobs. Account for changes made since the backup.
- If the command stops or counts look wrong, keep the site disconnected. Save
  the error, check the file, available space and permissions, and start again
  with a **new empty database**. Never clear the original to retry.
- Record the date, backup and result. Remove the private practice copy when done.
