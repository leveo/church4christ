import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { restoreD1 } from './restore-d1.mjs';
import { restorePostgres } from './restore-postgres.mjs';

const usage = `Use npm run restore -- followed by one of:
  d1 FILE.sql --target ID --local DIRECTORY
  d1 FILE.sql --target UUID --remote --confirm UUID
  postgres FILE.dump --host HOST --user USER --target DATABASE --confirm DATABASE [--port 5432]
See docs/restore.md. Use only trusted backups and a new, empty database.`;

function options(args) {
  try {
    return parseArgs({ args, allowPositionals: true, options: {
      ...Object.fromEntries(['target','local','confirm','host','port','user','container'].map(key => [key, { type: 'string' }])),
      remote: { type: 'boolean' },
    } });
  } catch { throw new Error(usage); }
}

export async function restore(args) {
  if (args.length === 1 && args[0] === '--help') return console.log(usage);
  const { positionals, values } = options(args);
  const [kind, file] = positionals;
  const { target, local, remote, confirm, host, user, port = '5432', container } = values;
  const name = /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/;
  if (positionals.length !== 2 || !target || !name.test(target)) throw new Error(usage);
  if (kind === 'd1') {
    if (Boolean(local) === Boolean(remote) || host || user || container || values.port) throw new Error(usage);
    if (remote && !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(target)) throw new Error('Use the new D1 database UUID as the target.');
    console.log(`Target: ${local ? 'local D1 in ' + resolve(local) : 'REMOTE D1'} database ${target}`);
  } else if (kind === 'postgres') {
    if (local || remote || !user || !name.test(user) || Boolean(container) === Boolean(host)
      || (container && !name.test(container)) || (host && !/^[a-zA-Z0-9][a-zA-Z0-9.:-]*$/.test(host))
      || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error(usage);
    console.log(`Target: PostgreSQL database ${target} on ${container ? 'Docker container ' + container : host} port ${port}`);
  } else throw new Error(usage);
  if (!local && confirm !== target) throw new Error(`No changes. Check the target, then repeat with --confirm ${target}.`);
  let bytes;
  try { bytes = readFileSync(file); } catch { throw new Error('Could not read the backup file. Check its path and permissions.'); }
  const counts = kind === 'd1' ? await restoreD1(bytes, values) : restorePostgres(bytes, { target, user, port, host, container });
  console.log('Restore verified. Row counts match and linked records passed checks.');
  console.log(Object.entries(counts).map(([table, count]) => `${table}: ${count}`).join(', '));
  console.log('Media and Worker secrets are separate. Recover uploads from your R2 copy and configure secrets and bindings before reconnecting the site.');
}

if (import.meta.main) {
  restore(process.argv.slice(2)).catch(error => {
    console.error('Restore stopped. ' + error.message);
    process.exitCode = 1;
  });
}
