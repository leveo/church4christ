import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Only remove our own files in a private, same-user directory whose owner
// process is gone. Never follow a link or recursively sweep a shared temp root.
function remove(dir) {
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) return false;
  const entries = readdirSync(dir);
  if (!entries.includes('.owner')) return false;
  for (const name of ['restore.sql','wrangler.json','.owner']) rmSync(join(dir, name), { force: true });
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
  writeFileSync(join(dir, '.owner'), '', { mode: 0o600 });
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
