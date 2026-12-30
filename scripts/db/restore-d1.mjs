import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { unstable_splitSqlQuery as split } from 'wrangler';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { brokenLinks, interrupted, notEmpty, tables } from './restore-checks.mjs';

const inventory = "SELECT count(*) AS n FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name <> '_cf_KV'";
const counts = tables.map(table => `(SELECT count(*) FROM ${table}) AS ${table}`).join(', ');
const verify = `SELECT ${counts}, CASE WHEN ${brokenLinks} THEN 1 ELSE 0 END AS broken`;
const invalid = 'Expected a complete Church4Christ D1 SQL export. The file is incomplete, invalid or has broken links.';

export function prepareDump(bytes) {
  const rehearsal = new DatabaseSync(':memory:');
  try {
    const sql = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
    if (!sql.endsWith(';') || !/^PRAGMA\s+defer_foreign_keys\s*=\s*(TRUE|ON|1)\s*;/i.test(sql)) throw new Error();
    // Use Wrangler's parser: values may contain semicolons and a trigger is one statement.
    const phases = [[], [], [], []];
    for (const statement of split(sql)) {
      if (/^PRAGMA\s+defer_foreign_keys/i.test(statement)) continue;
      if (/^CREATE TABLE\s/i.test(statement)) phases[0].push(statement);
      else if (/^CREATE UNIQUE INDEX\s/i.test(statement)) phases[1].push(statement);
      else if (/^(INSERT INTO\s|DELETE FROM sqlite_sequence$|ANALYZE sqlite_schema$)/i.test(statement)) phases[2].push(statement);
      else if (/^CREATE (INDEX|VIEW|TRIGGER)\s/i.test(statement)) phases[3].push(statement);
      else throw new Error();
    }
    const queries = ['PRAGMA defer_foreign_keys=ON', ...phases.flat()];
    rehearsal.exec('BEGIN');
    for (const statement of queries) rehearsal.exec(statement + ';');
    rehearsal.exec('COMMIT');
    // v1.9.0 exports end with schema objects. Catch cuts between complete statements too.
    const objects = Object.fromEntries(rehearsal.prepare('SELECT type,count(*) n FROM sqlite_schema GROUP BY type').all().map(r => [r.type, r.n]));
    if (!(objects.trigger >= 274 && objects.view >= 20) || rehearsal.prepare('PRAGMA foreign_key_check').get()) throw new Error();
    const expected = rehearsal.prepare(verify).get();
    if (expected.broken) throw new Error();
    return { queries, expected };
  } catch { throw new Error(invalid); }
  finally { rehearsal.close(); }
}

async function localTarget(id, directory) {
  // Match wrangler d1 execute --local --persist-to, including the v3 directory.
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: '', resourcePersistencePath: resolve(directory, 'v3'), d1Databases: { DATABASE: id },
  }));
  return {
    async read(sql) { return (await (await mf.getD1Database('DATABASE')).prepare(sql).all()).results; },
    async write(queries) {
      const db = await mf.getD1Database('DATABASE');
      await db.batch(queries.map(sql => db.prepare(sql)));
    },
    close: () => mf.dispose(),
  };
}

function remoteTarget(id) {
  const dir = mkdtempSync(join(tmpdir(), 'c4c-restore-'));
  const config = join(dir, 'wrangler.json');
  const cli = fileURLToPath(new URL('../../node_modules/wrangler/bin/wrangler.js', import.meta.url));
  function run(...args) {
    writeFileSync(config, JSON.stringify({ name: 'restore', d1_databases: [{ binding: 'DB', database_name: 'restore', database_id: id }] }));
    return execFileSync(process.execPath, [cli, 'd1', 'execute', 'DB', '--config', config, '--remote', '--yes', '--json', ...args],
      { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  }
  return {
    read: sql => JSON.parse(run('--command', sql))[0].results,
    write(queries) {
      const file = join(dir, 'restore.sql');
      writeFileSync(file, queries.join(';\n') + ';', { mode: 0o600 });
      run('--file', file);
    },
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export async function restoreD1(bytes, { local, target }) {
  const { queries, expected } = prepareDump(bytes);
  const db = local ? await localTarget(target, local) : remoteTarget(target);
  try {
    let rows;
    try { rows = await db.read(inventory); }
    catch { throw new Error('Cannot inspect the D1 target. Check its ID, permissions and connection.'); }
    if (rows[0]?.n !== 0) throw new Error(notEmpty);
    try {
      await db.write(queries);
      const actual = (await db.read(verify))[0];
      if (Object.keys(expected).some(key => actual[key] !== expected[key]) || (await db.read('PRAGMA foreign_key_check')).length) throw new Error();
      delete actual.broken;
      return actual;
    } catch { throw new Error(interrupted); }
  } finally { await db.close(); }
}
