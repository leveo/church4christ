import { execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { inspectSource } from '../../src/lib/backupManifest.mjs';
import { saveManifest, validateInventory, reportRisks } from './manifest.mjs';
import { prepareDump } from './restore-d1.mjs';
import { ruleCounts } from './restore-postgres.mjs';

const usage = `Use npm run backup -- followed by one of:
  d1 FILE.sql --source DB --remote
  d1 FILE.sql --source ID --local DIRECTORY
  postgres FILE.dump --host HOST --user USER --source DATABASE [--port 5432]
See docs/restore.md. Choose a new file name each time.`;
// Nothing was read or written yet, so there is no partial output to discard.
const refuse = message => Object.assign(new Error(message), { refused: true });

async function d1(file, { source, local, remote }) {
  if (Boolean(local) === Boolean(remote)) throw refuse(usage);
  const cli = fileURLToPath(new URL('../../node_modules/wrangler/bin/wrangler.js', import.meta.url));
  const wrangler = (...args) => execFileSync(process.execPath, [cli, 'd1', ...args],
    { stdio: ['ignore','pipe','pipe'], encoding: 'utf8',
      env: { ...process.env, WRANGLER_WRITE_LOGS: 'false' } }); // Keep child process logs off.
  const bookmark = () => JSON.parse(wrangler('time-travel','info',source,'--json')).bookmark;
  const mf = local && new Miniflare(convertV4MiniflareOptions({
    modules: true, script: '', resourcePersistencePath: resolve(local, 'v3'), d1Databases: { DB: source },
  }));
  try {
    const db = mf && await mf.getD1Database('DB');
    const read = async sql => db ? (await db.prepare(sql).all()).results
      : JSON.parse(wrangler('execute',source,'--remote','--json','--command',sql))[0].results;
    // Miniflare uses one connection here. data_version changes when another
    // connection writes to the same local database during this stopped-site drill.
    const revision = async () => db ? (await db.prepare('PRAGMA data_version').first('data_version')) : bookmark();
    const before = await revision();
    const { counts, review } = await inspectSource(read, remote ? 24000 : 88000);
    const history = (await read('SELECT name FROM d1_migrations ORDER BY id')).map(row => row.name);
    validateInventory('d1', counts, history);
    if (db) {
      const [rows] = await db.prepare('PRAGMA miniflare_d1_export(?,?,?);').bind(0, 0).raw();
      writeFileSync(file, rows.join('\n'), { flag: 'wx', mode: 0o600 });
    } else {
      // Wrangler keeps the permissions of an existing file. Its own default is readable by others.
      writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
      wrangler('export',source,'--remote','--output',resolve(file),'--skip-confirmation');
    }
    return saveManifest(file, 'd1', counts, history.at(-1), (!before || await revision() !== before) ? 'unconfirmed' : 'matched', review);
  } finally { if (mf) await mf.dispose(); }
}

// Keep a read-only transaction open until pg_dump has used its exported snapshot.
// Both clients use the same libpq password file. No shell or connection URL.
async function postgres(file, { host, container, port = '5432', user, source }) {
  if (Boolean(host) === Boolean(container) || !user || !/^\d+$/.test(port)) throw refuse(usage);
  const client = ['-w', ...host ? ['-h',host] : [], '-U',user,'-p',port,'-d',source];
  const env = { ...process.env };
  for (const key of ['PGSERVICE','PGHOSTADDR','PGDATABASE','PGOPTIONS']) delete env[key];
  const command = name => container ? ['docker','exec','-i',container,name] : [name];
  const [program,...args] = command('psql');
  const child = spawn(program, [...args, '-XqAt','-v','ON_ERROR_STOP=1', ...client], { env, stdio: ['pipe','pipe','ignore'], windowsHide: true });
  const done = once(child, 'close').catch(() => [1]);
  child.stdin.on('error', () => {});
  child.stdin.write(`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT pg_export_snapshot();
SELECT format('SELECT %L, count(*) FROM %I.%I;', schemaname||'.'||tablename, schemaname, tablename)
FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema') AND left(schemaname,3)<>'pg_' ORDER BY 1
\\gexec
SELECT 'rules', row_to_json(r) FROM (${ruleCounts}) r;
SELECT 'migration', name FROM public._migrations ORDER BY name;
\\echo ready
`);
  const counts = {};
  const history = [];
  let snapshot, rules, complete = false;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (!snapshot) { snapshot = line; continue; }
      if (line === 'ready') {
        const [tool,...prefix] = command('pg_dump');
        validateInventory('postgres', counts, history);
        const fd = openSync(file, 'wx', 0o600);
        try {
          execFileSync(tool, [...prefix, ...client,'--format=custom','--encoding=UTF8','--snapshot',snapshot],
            { env, stdio: ['ignore',fd,'pipe'], windowsHide: true });
        } finally { closeSync(fd); }
        complete = true;
        break;
      }
      const [key,value] = line.split('|');
      if (key === 'migration') history.push(value);
      else if (key === 'rules') rules = JSON.parse(value);
      else counts[key] = Number(value);
    }
  } finally { child.stdin.end('ROLLBACK;\n'); }
  if (!complete || (await done)[0] !== 0) throw new Error('PostgreSQL backup failed.');
  return saveManifest(file, 'postgres', counts, history.at(-1), 'matched', undefined, rules);
}

/** Say now, and not on the day of a recovery, when a backup cannot be loaded again. */
function rehearse(file, manifest) {
  let oversized;
  try { ({ oversized } = prepareDump(readFileSync(file), manifest)); }
  catch {
    console.warn('WARNING: This backup did not pass a practice load in memory. Keep it, but do not rely on it. See docs/restore.md.');
    return;
  }
  if (oversized.length) {
    console.warn('WARNING: These rows are larger than 2,000,000 bytes. They can be restored on this computer, but not to Cloudflare: '
      + oversized.slice(0, 10).join(', ') + (oversized.length > 10 ? ` and ${oversized.length - 10} more` : ''));
  }
}

export async function backup(args) {
  if (args.length === 1 && args[0] === '--help') return console.log(usage);
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      ...Object.fromEntries(['source','local','host','port','user','container'].map(key => [key, { type: 'string' }])),
      remote: { type: 'boolean' },
    } });
  } catch { throw refuse(usage); }
  const { positionals, values } = parsed;
  const [kind, file] = positionals;
  if (positionals.length !== 2 || !['postgres','d1'].includes(kind) || !values.source
      || ![values.source,values.container].filter(Boolean).every(name => /^[\w][\w-]*$/.test(name))
      || (values.user && !/^\w[\w.-]*$/.test(values.user))) throw refuse(usage);
  const existing = [file, file + '.manifest.json'].find(name => existsSync(name));
  if (existing) throw refuse(`${existing} already exists and was not touched. No backup was made. Choose a new file name.`);
  console.log(`Reading ${kind} database ${values.source}. Keep this window open…`);
  const manifest = await (kind === 'd1' ? d1 : postgres)(file, values);
  console.log('Saved the backup and its .manifest.json file. Keep both private.');
  if (kind === 'd1') {
    reportRisks(manifest);
    rehearse(file, manifest);
  }
  if (manifest.snapshot !== 'matched') console.warn('The database may have changed during export. Counts are advisory only. Repeat during a quiet period.');
  return manifest;
}

if (import.meta.main) backup(process.argv.slice(2)).catch(error => {
  console.error(error.refused ? 'Backup not started. ' + error.message : 'Backup did not finish. Discard any partial output. Check the source, permissions and tools, then choose a new file name. See docs/restore.md.');
  process.exitCode = 1;
});
