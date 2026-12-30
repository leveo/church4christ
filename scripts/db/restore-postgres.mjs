import { spawnSync } from 'node:child_process';
import { brokenLinks, interrupted, notEmpty, tables } from './restore-checks.mjs';

const invalid = 'Expected a complete Church4Christ pg_dump custom archive. Check the file and pg_restore version.';
const empty = `NOT EXISTS (
  SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_%'
) AND NOT EXISTS (
  SELECT FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_%'
)`;

// pg_dump's default COPY format escapes embedded newlines and backslashes.
// Count records from the archive, independently of the database receiving them.
export function copyCounts(data) {
  const counts = {};
  let table;
  for (const line of data.split(/\r?\n/)) {
    if (table) {
      if (line === '\\.') table = undefined;
      else if (tables.includes(table)) counts[table]++;
    } else if (line.startsWith('COPY ')) {
      table = /^COPY public\.(\w+) \(/.exec(line)?.[1] ?? '-';
      if (tables.includes(table)) counts[table] = 0;
    }
  }
  if (table || tables.some(name => counts[name] === undefined)) throw new Error(invalid);
  return counts;
}

export function restorePostgres(bytes, { host, port, user, target, container }) {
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
    return result.stdout.toString('utf8');
  }
  const psql = (sql, error) => tool('psql', [
    '-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-f', '-',
    ...host ? ['-h', host] : [], '-p', port, '-U', user, '-d', target,
  ], sql, error);
  const section = name => tool('pg_restore', ['--exit-on-error', '--no-owner', '--file=-', '--section=' + name], bytes, invalid);
  const pre = section('pre-data');
  const data = section('data');
  const post = section('post-data');
  const counts = copyCounts(data);
  if (psql(`SELECT ${empty};`, 'Cannot inspect PostgreSQL. Check the target, login and permissions.').trim() !== 't') throw new Error(notEmpty);

  // pg_restore clears search_path. During COPY, the compatibility date functions
  // in older dumps must be able to resolve their helpers in public. Keep the
  // change inside the transaction, after the dump header and before any COPY.
  const firstCopy = data.search(/^COPY /m);
  const checks = tables.map(name => `(SELECT count(*) FROM public.${name}) <> ${counts[name]}`).join(' OR ');
  // --single-transaction commits at clean EOF, even if the writer died
  // between statements. Only send COMMIT after the verification block.
  psql(`
    BEGIN;
    DO $$ BEGIN IF NOT (${empty}) THEN RAISE EXCEPTION 'not empty'; END IF; END $$;
    ${pre}
    ${data.slice(0, firstCopy)}
    SET LOCAL search_path = pg_catalog, public;
    ${data.slice(firstCopy)}
    ${post}
    SET LOCAL search_path = pg_catalog, public;
    DO $$ BEGIN IF ${checks} OR ${brokenLinks} THEN RAISE EXCEPTION 'verification failed'; END IF; END $$;
    COMMIT;
  `, interrupted);
  return counts;
}
