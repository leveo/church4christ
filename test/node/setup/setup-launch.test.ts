import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCommandRunner } from '../../../scripts/setup/commands.mjs';
import { resolveLaunch } from '../../../scripts/setup/launch.mjs';
import { assertLocalD1PathFits } from '../../../scripts/setup/persistence.mjs';
import { _errorHeadline } from '../../../scripts/setup/secrets.mjs';

// What npm 11 and older npm versions write to node_modules/.bin/wrangler on Windows.
const NPM_SHIM = `#!/bin/sh
basedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")
basedir_win="$basedir"
exec "$PROG_EXE"  "$basedir_win/../wrangler/bin/wrangler.js" "$@"
`;
const OLD_NPM_SHIM = `#!/bin/sh
basedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")
if [ -x "$basedir/node" ]; then
  exec "$basedir/node"  "$basedir/../wrangler/bin/wrangler.js" "$@"
else 
  exec node  "$basedir/../wrangler/bin/wrangler.js" "$@"
fi
`;
const NODE = '/opt/node';
const ARGS = ['d1', 'execute', 'DB', '--command', `SELECT 'a "b" & %PATH% ^ | c'`];
const BIN = resolve('/site/node_modules/.bin/wrangler');

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

/** A project whose .bin/wrangler is `bin`, beside a real-looking wrangler package that must not run. */
async function project(bin: string) {
  const root = await mkdtemp(join(tmpdir(), 'church-launch-'));
  roots.push(root);
  const file = join(root, 'node_modules/.bin/wrangler');
  const decoy = join(root, 'node_modules/wrangler/bin/wrangler.js');
  await mkdir(dirname(file), { recursive: true });
  await mkdir(dirname(decoy), { recursive: true });
  await writeFile(file, bin, { mode: 0o755 });
  await writeFile(decoy, `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify(['package', ...process.argv.slice(2)]));\n`);
  return { root, file, decoy };
}

describe('resolveLaunch', () => {
  it.each(['linux', 'darwin'])('spawns exactly the given command on %s and reads nothing', (platform) => {
    const read = () => { throw new Error('must not read'); };
    for (const file of [BIN, 'npx', './tool.js', 'git']) {
      const launch = resolveLaunch(file, ARGS, { platform, execPath: NODE, read });
      expect(launch.file).toBe(file);
      expect(launch.args).toBe(ARGS);
    }
  });

  it.each([['current', NPM_SHIM], ['older', OLD_NPM_SHIM], ['CRLF', NPM_SHIM.replaceAll('\n', '\r\n')]])(
    'starts the script an npm shim names on Windows (%s)', (_name, shim) => {
      expect(resolveLaunch(BIN, ARGS, { platform: 'win32', execPath: NODE, read: () => shim })).toEqual({
        file: NODE, args: [resolve('/site/node_modules/wrangler/bin/wrangler.js'), ...ARGS],
      });
    });

  it.each(['#!/usr/bin/env node', '#!/usr/bin/env -S node --no-warnings', '#!/usr/local/bin/node'])(
    'starts a Node script with this Node on Windows (%s)', (line) => {
      expect(resolveLaunch(BIN, ARGS, { platform: 'win32', execPath: NODE, read: () => `${line}\n` }))
        .toEqual({ file: NODE, args: [BIN, ...ARGS] });
    });

  it('leaves everything else unchanged on Windows', () => {
    for (const content of [null, '', '#!/bin/sh\nexec true\n', '#!/usr/bin/env nodejs-like\n', '#!/usr/bin/env bash\n', 'MZ']) {
      expect(resolveLaunch(BIN, ARGS, { platform: 'win32', execPath: NODE, read: () => content })).toEqual({ file: BIN, args: ARGS });
    }
    const read = () => { throw new Error('must not read'); };
    for (const file of ['git', 'C:\\Program Files\\nodejs\\node.exe']) {
      expect(resolveLaunch(file, ARGS, { platform: 'win32', read })).toEqual({ file, args: ARGS });
    }
  });

  // The deploy-mode proof depends on this: its fake Wrangler must never be replaced by the package.
  it.each(['win32', 'linux'])('never swaps a fake .bin/wrangler for the installed package on %s', async (platform) => {
    const { root, file, decoy } = await project('#!/usr/bin/env node\n');
    const launch = resolveLaunch(file, ['d1', 'list'], { platform, execPath: NODE, cwd: root });
    expect([launch.file, ...launch.args]).toContain(file);
    expect([launch.file, ...launch.args]).not.toContain(decoy);
  });
});

describe('command runner on this machine', () => {
  it('runs the fake file at .bin/wrangler, with arguments, input and redaction intact', async () => {
    const { file, root } = await project(`#!/usr/bin/env node
let input = '';
process.stdin.on('data', (chunk) => { input += chunk; }).on('end', () => {
  process.stdout.write(JSON.stringify({ ran: 'fake', args: process.argv.slice(2), bytes: input.length }));
});
`);
    const args = [...ARGS, '--secret', 'private-value'];
    const result = await createCommandRunner().run(file, args, { cwd: root, input: 'abc\n', secretArgIndexes: [args.length - 1] });
    expect(JSON.parse(result.stdout)).toEqual({ ran: 'fake', args: [...ARGS, '--secret', '[REDACTED]'], bytes: 4 });
    expect(result.displayCommand).toContain(JSON.stringify(file));
    expect(result.displayCommand).not.toContain('private-value');
  });

  it('starts the project\'s own Wrangler shim', async () => {
    const { version } = JSON.parse(await readFile('node_modules/wrangler/package.json', 'utf8'));
    // An empty configuration folder and no Cloudflare variables: this run can never find a login.
    const config = await mkdtemp(join(tmpdir(), 'church-launch-'));
    roots.push(config);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:CLOUDFLARE|WRANGLER|CF)_/i.test(key)));
    const result = await createCommandRunner().run(resolve('node_modules/.bin/wrangler'), ['--version'], { env: { ...env, XDG_CONFIG_HOME: config } });
    expect(result.stdout).toContain(version);
  }, 60_000);
});

describe('local D1 path length', () => {
  // Measured with Wrangler 4.172.1: a 146-character persistence folder works, 147 does not.
  it('stops on Windows exactly where the database can no longer be opened', () => {
    const folder = (length: number) => `C:\\${'p'.repeat(length - 3)}`;
    expect(() => assertLocalD1PathFits(folder(146), 'win32')).not.toThrow();
    expect(() => assertLocalD1PathFits(folder(147), 'win32')).toThrow(/1 characters too long.*shorter folder/);
    for (const platform of ['linux', 'darwin']) expect(() => assertLocalD1PathFits(folder(400), platform)).not.toThrow();
  });
});

describe('Wrangler error marks', () => {
  it('accepts the plain Windows mark on Windows only', () => {
    for (const platform of ['win32', 'linux']) expect(_errorHeadline('✘ [ERROR] Worker', platform)).toBe('Worker');
    expect(_errorHeadline('X [ERROR] Worker', 'win32')).toBe('Worker');
    expect(_errorHeadline('X [ERROR] Worker', 'linux')).toBeNull();
    expect(_errorHeadline('Worker', 'win32')).toBeNull();
  });
});
