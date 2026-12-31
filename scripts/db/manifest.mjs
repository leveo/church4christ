import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { compareSupabaseHistory, HELD_SUPABASE_MIGRATIONS } from '../setup/checks/database.mjs';
import baseline from './restore-v1.9-tables.json' with { type: 'json' };
import pkg from '../../package.json' with { type: 'json' };

const hash = (bytes, algorithm) => createHash(algorithm).update(bytes).digest();
export function checksum(bytes, algorithm = 'sha256') {
  if (algorithm === 'sha256' || algorithm === 'md5') return hash(bytes, algorithm).toString('hex');
  if (algorithm !== 'r2-multipart') throw new Error('Unknown backup checksum.');
  const parts = [];
  const size = 16 * 1024 * 1024;
  for (let i = 0; i < bytes.length; i += size) parts.push(hash(bytes.subarray(i, i + size), 'md5'));
  return hash(Buffer.concat(parts), 'md5').toString('hex') + '-' + parts.length;
}

export function readManifest(file, backend, bytes) {
  let raw;
  try { raw = readFileSync(file + '.manifest.json', 'utf8'); }
  catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error('Cannot read the backup manifest.');
  }
  let manifest;
  try { manifest = JSON.parse(raw); } catch { throw new Error('Invalid backup manifest.'); }
  const { metadataHash, ...metadata } = manifest ?? {};
  const review = manifest?.review;
  if (metadataHash !== checksum(JSON.stringify(metadata))
      || (review != null && (!Number.isSafeInteger(review.affected) || review.affected < 0 ||
        !Array.isArray(review.examples) || review.examples.length !== (review.affected > 10 ? 0 : review.affected) ||
        review.examples.some(item => !/^\w+:#?-?\d+:\w+(,\w+)*$/.test(item))))
      || manifest?.format !== 1 || manifest.backend !== backend || !manifest.appVersion || !manifest.latestMigration
      || !manifest.counts || !['matched', 'unconfirmed'].includes(manifest.snapshot)
      || checksum(bytes, manifest.checksum?.algorithm) !== manifest.checksum?.value) {
    throw new Error('Backup file and manifest do not match. Retrieve the matching pair.');
  }
  return manifest;
}

export function compareCounts(expected, actual) {
  if (Object.keys(expected).length !== Object.keys(actual).length
    || Object.entries(expected).some(([name, n]) => !Number.isSafeInteger(n) || n < 0 || actual[name] !== n)) {
    throw new Error('Backup table counts do not match.');
  }
}

// Recovery inventory only. These tables existed on main for three days.
// A missing history row must not make their presence look like an older backup.
export const heldTables = [
  'expense_budget_lines', 'expense_approvers', 'expense_requests', 'expense_items',
  'expense_files', 'expense_approvals', 'expense_events', 'expense_quickbooks',
  'expense_quickbooks_states', 'expense_quickbooks_accounts', 'expense_quickbooks_entries',
].map(name => 'public.' + name);

// A restore may precede the next upgrade, so compare only the installed prefix
// through the backup's last recorded file. Keep the v1.9.0 minimum independent
// of the latest migration, including when a later number skips a reserved one.
export function checkHistory(backend, history, migrations) {
  const d1 = backend === 'd1';
  const prefix = migrations.filter(file => file <= history.at(-1));
  const valid = d1
    ? history.length === prefix.length && history.every((name, i) => name === prefix[i])
    : compareSupabaseHistory(history, prefix).complete;
  if (!valid || prefix.length < (d1 ? 57 : 50)) {
    throw new Error('Missing, partial or unfamiliar migration history. Use a complete backup and its matching checkout.');
  }
  return prefix.length;
}

export function validateInventory(backend, counts, history, manifest) {
  const d1 = backend === 'd1';
  const dir = new URL(d1 ? '../../migrations/' : '../../migrations-supabase/', import.meta.url);
  const migrations = readdirSync(dir).filter(file => file.endsWith('.sql')).sort();
  const applied = checkHistory(backend, history, migrations);
  if (baseline[backend].some(name => !Object.hasOwn(counts, name))) throw new Error('Missing application tables.');
  if (!d1) {
    const held = HELD_SUPABASE_MIGRATIONS[0];
    if (!migrations.includes(held)) {
      const recorded = history.includes(held);
      if (heldTables.some(name => Object.hasOwn(counts, name) !== recorded)) {
        throw new Error('Incomplete migration history or missing tables for held migration 0051.');
      }
      if (recorded) console.warn('This backup includes held migration 0051. Its tables and rows are included in the counts. This app version cannot use them. Keep them intact.');
    }
    for (const file of migrations.slice(applied)) {
      for (const [, name] of readFileSync(new URL(file, dir), 'utf8').matchAll(/^CREATE TABLE (\w+)\s*\(/gmi)) {
        if (Object.hasOwn(counts, 'public.' + name)) throw new Error('Incomplete migration history.');
      }
    }
  }
  if (manifest?.snapshot === 'matched') {
    if (manifest.latestMigration !== history.at(-1)) throw new Error('Backup migration does not match the manifest.');
    compareCounts(manifest.counts, counts);
  }
}

export function saveManifest(file, backend, counts, latestMigration, snapshot = 'matched', review, rules) {
  const manifest = { format: 1, backend, appVersion: pkg.version, latestMigration, counts, snapshot, review, rules,
    checksum: { algorithm: 'sha256', value: checksum(readFileSync(file)) } };
  manifest.metadataHash = checksum(JSON.stringify(manifest));
  writeFileSync(file + '.manifest.json', JSON.stringify(manifest) + '\n', { mode: 0o600, flag: 'wx' });
  return manifest;
}

export function reportRisks(manifest) {
  const review = manifest?.review;
  if (!review || manifest.snapshot !== 'matched') {
    console.warn('D1 export risks were not checked for this snapshot. Check line breaks and large numbers against the original.');
  }
  if (review?.affected > 0) {
    console.warn('WARNING: Check line breaks, NUL characters and large integers against the original before use. Rows at risk: ' + review.affected);
    for (const item of review.examples) console.warn(item);
  }
}
