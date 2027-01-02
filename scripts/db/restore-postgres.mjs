import { spawnSync } from 'node:child_process';
import { validateInventory } from './manifest.mjs';
import { brokenLinks, interrupted, notEmpty } from './restore-checks.mjs';

const invalid = 'Expected a complete Church4Christ pg_dump custom archive. Check the file and pg_restore version.';
const notUtf8 = 'This archive does not store its text as UTF-8. No database was contacted. Make a new backup with npm run backup, or use pg_dump with --encoding=UTF8.';
const empty = `NOT EXISTS (
  SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_%'
) AND NOT EXISTS (
  SELECT FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_%'
)`;

// pg_dump's default COPY format escapes embedded newlines and backslashes.
// Count records from the archive, independently of the database receiving them.
export function copyCounts(data, history = []) {
  /** @type {Record<string, number>} */
  const counts = {};
  let table;
  for (const line of data.split(/\r?\n/)) {
    if (table) {
      if (line === '\\.') table = undefined;
      else {
        counts[table]++;
        if (table === 'public._migrations') history.push(line.split('\t')[0]);
      }
    } else if (line === 'COMMIT;') {
      // pg_restore wraps large objects in their own transaction. Its COMMIT would end
      // ours before the checks. This application does not use large objects.
      throw new Error('This archive contains PostgreSQL large objects, which this command cannot restore safely. No database was contacted. Ask your database administrator.');
    } else if (line.startsWith('COPY ')) {
      table = /^COPY ([a-zA-Z_]\w*\.[a-zA-Z_]\w*) \(/.exec(line)?.[1];
      if (!table || Object.hasOwn(counts, table)) throw new Error(invalid);
      counts[table] = 0;
    }
  }
  if (table || !counts["public._migrations"]) throw new Error(invalid);
  return counts;
}

// Identity and serial columns own their sequence. Preserve a higher high-water
// mark and advance any sequence whose next value could collide with a loaded ID.
export const repairSequences = `
DO $repair$
DECLARE col record; top_id bigint; last_id bigint; used boolean;
BEGIN
  FOR col IN
    SELECT n.nspname, t.relname, a.attname, s.oid AS seq, q.seqmax
      FROM pg_class s JOIN pg_sequence q ON q.seqrelid=s.oid
      JOIN pg_depend d ON d.objid=s.oid AND d.classid='pg_class'::regclass AND d.deptype IN ('a','i')
      JOIN pg_class t ON t.oid=d.refobjid JOIN pg_namespace n ON n.oid=t.relnamespace
      JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=d.refobjsubid
     WHERE s.relkind='S'
  LOOP
    EXECUTE format('SELECT max(%I) FROM %I.%I',col.attname,col.nspname,col.relname) INTO top_id;
    EXECUTE format('SELECT last_value,is_called FROM %s',col.seq::regclass) INTO last_id,used;
    IF top_id >= col.seqmax OR (last_id >= col.seqmax AND used) THEN RAISE EXCEPTION 'sequence exhausted'; END IF;
    IF top_id > last_id OR (top_id = last_id AND NOT used) THEN
      PERFORM setval(col.seq::regclass, top_id, true);
    END IF;
  END LOOP;
END $repair$;`;

// pg_restore 17 and later always writes this setting. Older servers do not have it
// and would stop. Touch only the header: a later line can be part of a church record.
export function supportOlderServer(script) {
  const end = script.search(/^SET client_encoding\b/m);
  if (end < 0) return script;
  return script.slice(0, end).replace(/^SET transaction_timeout = 0;/m,
    "SELECT pg_catalog.set_config(name, '0', false) FROM pg_catalog.pg_settings WHERE name = 'transaction_timeout';") + script.slice(end);
}

// A backup records these counts in its manifest, and the restore must reach the same.
// NOT NULL is left out: PostgreSQL 18 also lists it as a constraint.
const own = "n.nspname IN ('public','church_private')";
export const ruleCounts = `SELECT
  (SELECT count(*) FROM pg_constraint x JOIN pg_namespace n ON n.oid=x.connamespace WHERE ${own} AND x.contype IN ('c','f','p','u','x'))::int AS constraints,
  (SELECT count(*) FROM pg_trigger x JOIN pg_class c ON c.oid=x.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE ${own} AND NOT x.tgisinternal)::int AS triggers,
  (SELECT count(*) FROM pg_policy x JOIN pg_class c ON c.oid=x.polrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE ${own})::int AS policies,
  (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE ${own} AND c.relrowsecurity)::int AS row_security`;
// Without a manifest, expect at least what v1.9.0 has. The application defines no
// policies: row security without one keeps other roles out.
export const minimumRules = { constraints: 1562, triggers: 274, policies: 0, row_security: 223 };
// What later migrations add. It counts only for a backup whose history names the migration, so an
// older backup still restores. A migration that adds rules belongs here.
const addedRules = {
  '0052_learning_unlink.sql': { constraints: 2 },
  '0053_learning_sync_continue.sql': { constraints: 3 },
  '0056_signin_invitations.sql': { constraints: 13, triggers: 6, row_security: 1 },
};
export function leastRules(history) {
  const least = { ...minimumRules };
  for (const [migration, added] of Object.entries(addedRules)) {
    if (history.includes(migration)) for (const [name, n] of Object.entries(added)) least[name] += n;
  }
  return least;
}
function wrongRules(manifest, history) {
  const exact = manifest?.snapshot === 'matched' ? manifest.rules ?? {} : {};
  if (Object.values(exact).some(n => !Number.isSafeInteger(n))) throw new Error(invalid);
  return `EXISTS (SELECT FROM (${ruleCounts}) r WHERE ${Object.entries(leastRules(history)).map(([name, least]) =>
    `r.${name} < ${least}` + (Object.hasOwn(exact, name) ? ` OR r.${name} <> ${exact[name]}` : '')).join(' OR ')})`;
}

export function restorePostgres(bytes, { host, port, user, target, container }, manifest) {
  if (bytes.subarray(0, 5).toString() !== 'PGDMP') throw new Error(invalid);
  function tool(name, args, input, error) {
    const command = container ? ['docker', 'exec', '-i', container, name] : [name];
    // Never print child output on failure: diagnostics can include a whole COPY row.
    const env = { ...process.env };
    for (const key of ['PGSERVICE', 'PGHOSTADDR', 'PGDATABASE', 'PGOPTIONS']) delete env[key];
    const result = spawnSync(command[0], [...command.slice(1), ...args], {
      input, env, maxBuffer: 512 * 1024 * 1024, windowsHide: true,
    });
    if (result.error?.code === 'ENOENT') throw new Error(`Install ${command[0]} and check your PATH before restoring.`);
    if (name === 'pg_restore' && result.error?.code === 'ENOBUFS') {
      throw new Error('Expanded archive output exceeded the 512 MiB limit. No database was contacted. Ask your database administrator for a larger restore workflow.');
    }
    if (result.status !== 0) throw new Error(error);
    // Valid UTF-8 passes through unchanged. Anything else would silently damage names.
    try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(result.stdout); }
    catch { throw new Error(name === 'pg_restore' ? notUtf8 : error); }
  }
  const psql = (sql, error) => tool('psql', [
    '-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-f', '-',
    ...host ? ['-h', host] : [], '-p', port, '-U', user, '-d', target,
  ], sql, error);
  const section = name => supportOlderServer(tool('pg_restore', ['--exit-on-error', '--no-owner', '--file=-', '--section=' + name], bytes, invalid));
  const pre = section('pre-data');
  const data = section('data');
  const post = section('post-data');
  const history = [];
  const counts = copyCounts(data, history);
  validateInventory('postgres', counts, history.sort(), manifest);
  console.log(`Checked ${Object.keys(counts).length} tables. Latest migration: ${history.at(-1)}.`);
  if (psql(`SELECT ${empty};`, 'Cannot inspect PostgreSQL. Check the target, login and permissions.').trim() !== 't') throw new Error(notEmpty);

  // pg_restore clears search_path. During COPY, the compatibility date functions
  // in older dumps must be able to resolve their helpers in public. Keep the
  // change inside the transaction, after the dump header and before any COPY.
  const firstCopy = data.search(/^COPY /m);
  const checks = Object.keys(counts).map(name => `(SELECT count(*) FROM ${name}) <> ${counts[name]}`).join(' OR ');
  console.log('Loading tables, advancing ID sequences and checking links. Keep this window open…');
  // --single-transaction commits at clean EOF, even if the writer died
  // between statements. Only send COMMIT after the verification block.
  const receipt = psql(`
    BEGIN;
    DO $$ BEGIN IF NOT (${empty}) THEN RAISE EXCEPTION 'not empty'; END IF; END $$;
    ${pre}
    ${data.slice(0, firstCopy)}
    SET LOCAL search_path = pg_catalog, public;
    ${data.slice(firstCopy)}
    ${post}
    SET LOCAL search_path = pg_catalog, public;
    ${repairSequences}
    DO $$ BEGIN IF (SELECT count(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')
      AND schemaname NOT LIKE 'pg\\_%') <> ${Object.keys(counts).length} OR ${checks} OR ${brokenLinks} OR ${wrongRules(manifest, history)} THEN RAISE EXCEPTION 'verification failed'; END IF; END $$;
    COMMIT;
    SELECT 'restore-checked';
  `, interrupted);
  if (!receipt.trim().endsWith('restore-checked')) throw new Error(interrupted);
  return counts;
}
