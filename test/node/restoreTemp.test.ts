import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect } from 'vitest';

it('removes private SQL left by a killed restore without touching an active one', async () => {
  const root = mkdtempSync(join(tmpdir(), 'recovery-stop-'));
  const env = { ...process.env, TMP: root, TEMP: root, TMPDIR: root };
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { privateFolder } from './scripts/db/restore-temp.mjs';
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const { dir } = privateFolder();
    const path = join(dir, 'restore.sql');
    writeFileSync(path, 'incomplete', { mode: 0o600 });
    console.log(path);
    setInterval(() => {}, 5000);
  `], { env });
  const retry = () => execFileSync(process.execPath, ['scripts/db/restore.mjs','--help'], { env, encoding: 'utf8' });
  try {
    const file = (await once(child.stdout, 'data'))[0].toString().trim();
    retry();
    expect(existsSync(file)).toBe(true);
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
    expect(existsSync(file)).toBe(true);
    const unrelated = join(root,'c4c-private-restore-' + child.pid + '-abcdef');
    mkdirSync(unrelated);
    writeFileSync(join(unrelated,'.owner'),'');
    writeFileSync(join(unrelated,'restore.sql'),'unrelated');
    const config = join(file,'..','wrangler.json');
    renameSync(config, config + '.old');
    writeFileSync(config,'replacement');
    expect(retry()).toContain('Removed private files');
    expect(existsSync(file)).toBe(false);
    expect(existsSync(config)).toBe(true);
    expect(existsSync(join(unrelated,'restore.sql'))).toBe(true);
  } finally {
    if (!child.killed) child.kill();
    rmSync(root, { recursive: true, force: true });
  }
});
