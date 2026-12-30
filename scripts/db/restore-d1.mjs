import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFileSync } from 'node:fs';
import { privateFolder } from './restore-temp.mjs';
import { d1Tables, countQueries } from '../../src/lib/backupManifest.mjs';
import { compareCounts, validateInventory } from './manifest.mjs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { unstable_splitSqlQuery as split } from 'wrangler';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { brokenLinks, interrupted, notEmpty } from './restore-checks.mjs';

export const inventory = "SELECT count(*) AS n FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'";
const verify = `SELECT CASE WHEN ${brokenLinks} THEN 1 ELSE 0 END AS broken`;
const invalid = 'Expected a complete Church4Christ D1 SQL export. The file is incomplete, invalid or has broken links.';

// Pack consecutive rows with identical column lists. Keep statements below D1's
// 100 KB limit and avoid a proxy round trip for every check-in.
function pack(rows) {
  const result = [];
  let prefix, size;
  for (const sql of rows) {
    const match = /^(INSERT INTO [^(]+\([^)]*\) VALUES\s*)(\([\s\S]+\))$/i.exec(sql);
    const bytes = Buffer.byteLength(sql);
    if (match && prefix === match[1] && size + bytes < 90_000) {
      result[result.length - 1] += ',' + match[2];
      size += bytes;
    } else {
      result.push(sql);
      prefix = match?.[1];
      size = bytes;
    }
  }
  return result;
}

const maxStatement = 100_000;
// D1 stores no larger value or row, so only a local database can hold one.
const maxRow = 2_000_000;

/** The expressions of each row in VALUES (...),(...). Every second piece between quotes is text. */
function valueRows(sql) {
  const rows = [];
  let depth = 0, value = '';
  sql.split("'").forEach((text, i) => {
    if (i % 2) { value += "'" + text + "'"; return; }
    for (const c of text) {
      if (c === '(' && !depth++) rows.push([]);
      else if (depth === 1 && (c === ',' || c === ')')) {
        rows.at(-1).push(value.trim());
        value = '';
        if (c === ')') depth = 0;
      } else if (depth) {
        if (c === ')') depth--;
        value += c;
      }
    }
  });
  return rows;
}

// D1 refuses long statements. Join a long value in a private table first, then
// insert the whole row at once: no constraint ever sees a part of a value.
// Hexadecimal pieces can cut anywhere, also between the bytes of one character.
function fitRows(statements, rehearsal) {
  const oversized = [];
  const seen = {};
  const queries = statements.flatMap(sql => {
    const [, prefix, table] = /^(INSERT INTO\s+["`[]?(\w+)["`\]]?\s*(?:\([^)]*\))?\s*VALUES\s*)\(/i.exec(sql) ?? [];
    if (!prefix) return [sql];
    seen[table] = (seen[table] ?? 0) + 1;
    // SQL text ends at a NUL character. Write such a value as bytes instead.
    if (sql.includes('\0')) {
      sql = sql.replace(/'(?:[^']+|'')*'/g, text => text.includes('\0')
        ? `CAST(X'${Buffer.from(text.slice(1, -1).replaceAll("''", "'")).toString('hex')}' AS TEXT)` : text);
    }
    if (Buffer.byteLength(sql) < maxStatement) return [sql];
    return valueRows(sql.slice(prefix.length)).flatMap(values => {
      const sizes = values.map(value => Buffer.byteLength(value));
      const before = [];
      let total = Buffer.byteLength(prefix) + sizes.reduce((sum, size) => sum + size + 1, 2);
      let bytesInRow = 0;
      for (const i of [...sizes.keys()].sort((a, b) => sizes[b] - sizes[a])) {
        if (total < 90_000) break;
        const { type, bytes } = rehearsal.prepare(`SELECT typeof(v) type, CAST(v AS BLOB) bytes FROM (SELECT ${values[i]} AS v)`).get();
        if (type !== 'text' && type !== 'blob') continue;
        const hex = Buffer.from(bytes).toString('hex');
        const id = i + 1;
        before.push(`INSERT INTO c4c_restore_parts VALUES (${id},X'')`);
        for (let at = 0; at < hex.length; at += 90_000) {
          before.push(`UPDATE c4c_restore_parts SET v=CAST(v||X'${hex.slice(at, at + 90_000)}' AS BLOB) WHERE id=${id}`);
        }
        values[i] = `(SELECT CAST(v AS ${type}) FROM c4c_restore_parts WHERE id=${id})`;
        total += values[i].length - sizes[i];
        bytesInRow += bytes.length;
      }
      if (bytesInRow > maxRow) oversized.push(`${table} row #${seen[table]}`);
      return [...before, `${prefix}(${values.join(',')})`, ...before.length ? ['DELETE FROM c4c_restore_parts'] : []];
    });
  });
  if (queries.includes('DELETE FROM c4c_restore_parts')) {
    queries.unshift('CREATE TABLE c4c_restore_parts (id INTEGER PRIMARY KEY, v BLOB)');
    queries.push('DROP TABLE c4c_restore_parts');
  }
  return { queries, oversized };
}

// Without this index every new person is compared with all others. It holds only
// merged people, so it adds almost nothing to the rows D1 counts as written.
const mergedIndex = 'CREATE INDEX c4c_restore_merged ON people(merged_into_person_id) WHERE merged_into_person_id IS NOT NULL';

export function prepareDump(bytes, manifest = null) {
  const rehearsal = new DatabaseSync(':memory:');
  try {
    const sql = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
    if (!sql.endsWith(';') || !/^PRAGMA\s+defer_foreign_keys\s*=\s*(TRUE|ON|1)\s*;/i.test(sql)) throw new Error();
    // Use Wrangler's parser: values may contain semicolons and a trigger is one statement.
    const phases = [[], [], [], []];
    for (const statement of split(sql)) {
      if (/^PRAGMA\s+defer_foreign_keys/i.test(statement)) continue;
      if (/^CREATE TABLE\s/i.test(statement)) phases[0].push(statement.replace(/^CREATE TABLE IF NOT EXISTS /i, 'CREATE TABLE '));
      else if (/^CREATE UNIQUE INDEX\s/i.test(statement)) phases[1].push(statement);
      else if (/^(INSERT INTO\s|DELETE FROM sqlite_sequence$|ANALYZE sqlite_schema$)/i.test(statement)) phases[2].push(statement);
      else if (/^CREATE (INDEX|VIEW|TRIGGER)\s/i.test(statement)) phases[3].push(statement);
      else throw new Error();
    }
    const { queries: rows, oversized } = fitRows(phases[2], rehearsal);
    phases[2] = [mergedIndex, ...pack(rows), 'DROP INDEX c4c_restore_merged'];
    const queries = ['PRAGMA defer_foreign_keys=ON',
      'CREATE TABLE c4c_restore_guard (n INTEGER CHECK (n=1))',
      `INSERT INTO c4c_restore_guard ${inventory}`,
      'DROP TABLE c4c_restore_guard', ...phases.flat()];
    rehearsal.exec('BEGIN');
    for (const statement of queries) rehearsal.exec(statement + ';');
    rehearsal.exec('COMMIT');
    // v1.9.0 exports end with schema objects. Catch cuts between complete statements too.
    const objects = Object.fromEntries(rehearsal.prepare('SELECT type,count(*) n FROM sqlite_schema GROUP BY type').all().map(r => [r.type, r.n]));
    if (!(objects.trigger >= 274 && objects.view >= 20) || rehearsal.prepare('PRAGMA foreign_key_check').get()) throw new Error();
    if (rehearsal.prepare(verify).get().broken) throw new Error();
    const names = rehearsal.prepare(d1Tables).all().map(row => row.name);
    const expected = Object.assign({}, ...countQueries(names).map(sql => rehearsal.prepare(sql).get()));
    const history = rehearsal.prepare('SELECT name FROM d1_migrations ORDER BY id').all().map(row => row.name);
    validateInventory('d1', expected, history, manifest);
    return { queries, expected, history, oversized };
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
  const { dir, close } = privateFolder();
  const config = join(dir, 'wrangler.json');
  const cli = fileURLToPath(new URL('../../node_modules/wrangler/bin/wrangler.js', import.meta.url));
  async function run(...args) {
    writeFileSync(config, JSON.stringify({ name: 'restore', d1_databases: [{ binding: 'DB', database_name: 'restore', database_id: id }] }));
    const { stdout } = await promisify(execFile)(process.execPath, [cli, 'd1', 'execute', 'DB', '--config', config, '--remote', '--yes', '--json', ...args],
      { cwd: dir, env: { ...process.env, WRANGLER_WRITE_LOGS: 'false' }, windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    return stdout;
  }
  return {
    read: async sql => JSON.parse(await run('--command', sql))[0].results,
    write(queries) {
      const file = join(dir, 'restore.sql');
      writeFileSync(file, queries.join(';\n') + ';', { mode: 0o600 });
      return run('--file', file);
    },
    close,
  };
}

export function checkSize(queries, oversized = []) {
  if (oversized.length) {
    throw new Error(`D1 stores at most 2,000,000 bytes in one row. No changes. Shorten these rows in the original and make a new backup: ${oversized.slice(0, 10).join(', ')}`);
  }
  if (queries.some(sql => Buffer.byteLength(sql) + 1 > maxStatement)) {
    throw new Error('A statement exceeds the D1 size limit. No changes. Ask an administrator for help.');
  }
}

export async function restoreD1(bytes, { local, target }, manifest) {
  const { queries, expected, history, oversized } = prepareDump(bytes, manifest);
  console.log(`Checked ${Object.keys(expected).length} tables. Latest migration: ${history.at(-1)}.`);
  // The local emulator has the same statement limit, but accepts larger rows.
  checkSize(queries, local ? [] : oversized);
  const db = local ? await localTarget(target, local) : remoteTarget(target);
  try {
    let rows;
    try { rows = await db.read(inventory); }
    catch { throw new Error('Cannot inspect the D1 target. Check its ID, permissions and connection.'); }
    if (rows[0]?.n !== 0) throw new Error(notEmpty);
    try {
      console.log(`Loading ${queries.length} statements. Keep this window open…`);
      const started = Date.now();
      const timer = setInterval(() => console.log(`Still loading (${Math.round((Date.now()-started)/1000)} seconds)…`), 10_000);
      try { await db.write(queries); } finally { clearInterval(timer); }
      console.log('Checking every table and foreign key…');
      const names = (await db.read(d1Tables)).map(row => row.name);
      const actual = {};
      for (const sql of countQueries(names)) Object.assign(actual, (await db.read(sql))[0]);
      compareCounts(expected, actual);
      const applied = (await db.read('SELECT name FROM d1_migrations ORDER BY id')).map(row => row.name);
      if (JSON.stringify(history) !== JSON.stringify(applied) || (await db.read(verify))[0].broken
          || (await db.read('PRAGMA foreign_key_check')).length) throw new Error();
      return actual;
    } catch { throw new Error(interrupted); }
  } finally { await db.close(); }
}
