import { describe, expect, it } from 'vitest';
import { access, copyFile, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { createCleanWorkspace } from './fixtures';
import { DIRECTORY_LINK } from '../shared/platformLimits';

// Stands in for Wrangler: records every call and replays the output a brand-new
// Cloudflare account gives. `secret put` fails, which ends the run before any
// step that needs a real database.
const FAKE_WRANGLER = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const log = path.join(process.cwd(), 'wrangler-calls.jsonl');
const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
fs.appendFileSync(log, JSON.stringify(args) + '\\n');
const command = args.join(' ');
const created = (kind) => calls.includes(JSON.stringify(kind.split(' ')).slice(1, -1));
const fail = (stdout, stderr) => { process.stdout.write(stdout); process.stderr.write(stderr); process.exit(1); };
if (process.env.TEST_WRANGLER_DENIED) fail('', 'Authentication error [code: 10000]');
if (command.startsWith('d1 list')) process.stdout.write(JSON.stringify(created('d1 create') ? [{ name: 'new-site-db', uuid: 'fake-d1-id' }] : []));
else if (command.startsWith('r2 bucket info')) created('r2 bucket create') ? process.stdout.write(JSON.stringify({ name: 'new-site-media' })) : fail('', 'The specified bucket does not exist. [code: 10006]');
else if (command.startsWith('secret list')) fail('\\n', '\\u001b[31m✘ \\u001b[41;31m[\\u001b[41;97mERROR\\u001b[41;31m]\\u001b[0m \\u001b[1mWorker "new-site" not found.\\u001b[0m\\n\\n  \\n  If this is a new Worker, run \`wrangler deploy\` first to create it.\\n  Otherwise, check that the Worker name is correct and you\\'re logged into the right account.\\n\\n\\n🪵  Logs were written to "/tmp/wrangler.log"\\n');
else if (command.startsWith('secret put')) fail('', 'stop here');
`;

// A second guard: should a real Wrangler ever run, it finds no login and no Cloudflare API.
// The directories do not exist, and the port is the closed discard port.
const OFFLINE = {
  USERPROFILE: join(tmpdir(), 'church-no-home'), APPDATA: join(tmpdir(), 'church-no-home/appdata'),
  XDG_CONFIG_HOME: join(tmpdir(), 'church-no-home/config'),
  CLOUDFLARE_API_BASE_URL: 'http://127.0.0.1:9', CI: '1',
};

async function deployWorkspace() {
  const workspace = await createCleanWorkspace();
  const modules = join(workspace.root, 'node_modules');
  const source = await realpath(modules);
  await rm(modules);
  await mkdir(join(modules, '.bin'), { recursive: true });
  // The real Wrangler is left out, so nothing here can start it by mistake.
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.name === '.bin' || entry.name === 'wrangler') continue;
    // Windows lets any account link a directory, but not a file.
    if (process.platform === 'win32' && entry.isFile()) await copyFile(join(source, entry.name), join(modules, entry.name));
    else await symlink(join(source, entry.name), join(modules, entry.name), DIRECTORY_LINK);
  }
  await writeFile(join(modules, '.bin/wrangler'), FAKE_WRANGLER, { mode: 0o755 });
  const install = (env = {}) => workspace.execNode([
    '--mode', 'deploy', '--preset', 'website-community', '--backend', 'd1', '--site-slug', 'new-site',
    '--church-name', 'New Site', '--locale', 'en', '--admin-email', 'admin@new.invalid', '--admin-name', 'Admin',
    '--app-origin', 'https://new.invalid', '--email-from', 'hello@new.invalid', '--yes',
  ], { ...OFFLINE, ...env }).then(() => { throw new Error('the fake install should stop'); }, () => undefined);
  const calls = async () => (await readFile(join(workspace.root, 'wrangler-calls.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as string[]);
  return { root: workspace.root, install, calls };
}

describe('first deploy-mode setup', () => {
  // Wrangler chooses a directory-bound login from the --config file's directory.
  it('keeps every Wrangler config inside the project and reaches a fresh Worker\'s secrets', async () => {
    const { root, install, calls } = await deployWorkspace();
    await install();
    const recorded = await calls();
    const names = recorded.map((args) => args.slice(0, 3).join(' '));
    expect(names).toContain('d1 create new-site-db');
    expect(names).toContain('r2 bucket create');
    expect(names.some((name) => name.startsWith('secret put'))).toBe(true);
    const projectRoot = await realpath(root);
    for (const args of recorded) {
      const config = args[args.indexOf('--config') + 1];
      expect(args).toContain('--config');
      // The provider config is already cleaned up, so compare paths, not files.
      const inside = [root, projectRoot].some((base) => !relative(base, dirname(config)).startsWith('..'));
      expect(inside, args.join(' ')).toBe(true);
    }
    await expect(access(join(root, '.wrangler'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 120_000);

  it('leaves nothing behind when the account check fails', async () => {
    const { root, install, calls } = await deployWorkspace();
    await install({ TEST_WRANGLER_DENIED: '1' });
    expect((await calls()).map((args) => args.slice(0, 2).join(' '))).toEqual(['d1 list']);
    for (const path of ['.wrangler', '.church', 'church.config.json']) {
      await expect(access(join(root, path))).rejects.toMatchObject({ code: 'ENOENT' });
    }
  }, 120_000);
});
