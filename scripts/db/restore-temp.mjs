import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const files = ['restore.sql','wrangler.json','.owner'];
function identity(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) return null;
  return [stat.dev, stat.ino, stat.birthtimeNs].join('-');
}

// Only remove our own files in a private, same-user directory whose owner
// process is gone. Never follow a link or recursively sweep a shared temp root.
function remove(dir) {
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) return false;
  const marker = join(dir, '.owner');
  let record;
  try {
    if (!identity(marker)) return false;
    record = JSON.parse(readFileSync(marker, 'utf8'));
  } catch { return false; }
  if (record?.dir !== dir || !record.ids || record.ids[2] !== identity(marker)) return false;
  for (const [i,name] of files.entries()) {
    const path = join(dir, name);
    try {
      const id = identity(path);
      if (id && id === record.ids[i]) rmSync(path);
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  if (!readdirSync(dir).length) rmdirSync(dir);
  return true;
}

export function cleanInterrupted() {
  for (const name of readdirSync(tmpdir())) {
    const match = /^c4c-private-restore-(\d+)-[\w-]{6}$/.exec(name);
    if (!match) continue;
    try { process.kill(Number(match[1]), 0); }
    catch (error) {
      if (error.code !== 'ESRCH') continue;
      if (remove(join(tmpdir(), name))) console.log('Removed private files from an interrupted restore.');
    }
  }
}

export function privateFolder() {
  const dir = mkdtempSync(join(tmpdir(), `c4c-private-restore-${process.pid}-`));
  chmodSync(dir, 0o700);
  // Record identities before writing any private content. A similarly named
  // directory, symlink or replacement file does not belong to this run.
  for (const name of files) writeFileSync(join(dir, name), '', { mode: 0o600, flag: 'wx' });
  const ids = files.map(name => identity(join(dir, name)));
  writeFileSync(join(dir, '.owner'), JSON.stringify({ dir, ids }));
  const stop = () => { close(); process.exit(1); };
  function close() {
    for (const signal of ['SIGINT','SIGTERM','SIGHUP']) process.off(signal, stop);
    process.off('exit', close);
    remove(dir);
  }
  for (const signal of ['SIGINT','SIGTERM','SIGHUP']) process.once(signal, stop);
  process.once('exit', close);
  return { dir, close };
}
