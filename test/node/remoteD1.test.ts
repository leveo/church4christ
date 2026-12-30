// The remote D1 commands, behind a made-up Wrangler. Nothing here reaches Cloudflare.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { readD1Migrations } from '@cloudflare/vitest-plugin';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { buildSchemaSnapshot } from '../schemaSnapshot';
import { backup } from '../../scripts/db/backup.mjs';
import { restore } from '../../scripts/db/restore.mjs';

const fake = vi.hoisted(() => ({ wrangler: (_args: string[]): string => '', writesLogs: [] as (string | undefined)[] }));
vi.mock('node:child_process', async (original) => {
  const { promisify } = await import('node:util');
  return {
    ...await original<typeof import('node:child_process')>(),
    execFileSync: (_node: string, [, ...args]: string[], options: { env?: NodeJS.ProcessEnv }) => {
      fake.writesLogs.push(options.env?.WRANGLER_WRITE_LOGS);
      return fake.wrangler(args);
    },
    execFile: Object.assign(() => {}, {
      [promisify.custom]: async (_node: string, [, ...args]: string[], options: { env?: NodeJS.ProcessEnv }) => {
        fake.writesLogs.push(options.env?.WRANGLER_WRITE_LOGS);
        return { stdout: fake.wrangler(args), stderr: '' };
      },
    }),
  };
});

const directory = mkdtempSync(join(tmpdir(), 'remote-d1-'));
const file = join(directory, 'church.sql');
const uuid = '00000000-0000-4000-8000-000000000001';
const command = ['d1', file, '--remote', '--target', uuid, '--confirm', uuid];
const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
let dump: string;
let source: DatabaseSync;
let bookmarks: string[];
let atExport: { exists: boolean; mode: number };

/** Answers the read commands of `wrangler d1` from a database in memory. */
function answer(db: DatabaseSync, args: string[]) {
  return JSON.stringify([{ results: db.prepare(value(args, '--command')).all() }]);
}

beforeAll(async () => {
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: '', d1Databases: ['DB'] }));
  try {
    const db = await mf.getD1Database('DB');
    await db.batch(buildSchemaSnapshot(await readD1Migrations('./migrations')).map((sql) => db.prepare(sql)));
    await db.prepare("INSERT INTO people(id,display_name,email) VALUES(71,'Zoé; 林''s','zoe@example.test')").run();
    dump = (await db.prepare('PRAGMA miniflare_d1_export(?,?,?);').bind(0, 0).raw<string[]>())[0].join('\n');
  } finally { await mf.dispose(); }
  const { prepareDump } = await import('../../scripts/db/restore-d1.mjs');
  source = new DatabaseSync(':memory:');
  source.exec(prepareDump(Buffer.from(dump)).queries.join(';\n'));
});
afterAll(() => {
  source?.close();
  rmSync(directory, { recursive: true, force: true });
});
beforeEach(() => {
  for (const suffix of ['', '.manifest.json']) rmSync(file + suffix, { force: true });
  bookmarks = ['same', 'same'];
  fake.wrangler = (args) => {
    if (args[1] === 'time-travel') return JSON.stringify({ bookmark: bookmarks.shift() });
    if (args[1] === 'execute') return answer(source, args);
    const output = value(args, '--output');
    atExport = { exists: existsSync(output), mode: existsSync(output) ? statSync(output).mode & 0o777 : 0 };
    writeFileSync(output, dump);
    return 'https://storage.invalid/signed';
  };
});

async function quietly(work: () => Promise<unknown>) {
  const lines: string[] = [];
  const spies = (['log', 'warn', 'error'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...text) => { lines.push(text.join(' ')); }));
  try { await work(); } finally { spies.forEach((spy) => spy.mockRestore()); }
  return lines.join('\n');
}

it('saves a remote export privately, with counts that match only when nothing changed', async () => {
  const output = await quietly(() => backup(['d1', file, '--source', 'DB', '--remote']));
  expect(atExport.exists).toBe(true);
  if (process.platform !== 'win32') {
    expect(atExport.mode).toBe(0o600);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  }
  expect(output).not.toMatch(/signed|zoe@|Zoé/);
  expect(JSON.parse(readFileSync(file + '.manifest.json', 'utf8'))).toMatchObject({ snapshot: 'matched', counts: { people: 1 } });

  const moved = join(directory, 'moved.sql');
  bookmarks = ['before', 'after'];
  expect(await quietly(() => backup(['d1', moved, '--source', 'DB', '--remote']))).toContain('may have changed during export');
  expect(JSON.parse(readFileSync(moved + '.manifest.json', 'utf8')).snapshot).toBe('unconfirmed');
});

it('restores into a new remote database and removes its private SQL file, also after a failure', async () => {
  await quietly(() => backup(['d1', file, '--source', 'DB', '--remote']));
  for (const fails of [false, true]) {
    const target = new DatabaseSync(':memory:');
    let loaded = '';
    fake.wrangler = (args) => {
      expect(JSON.parse(readFileSync(value(args, '--config'), 'utf8')).d1_databases[0].database_id).toBe(uuid);
      expect(args).toContain('--remote');
      if (!args.includes('--file')) return answer(target, args);
      loaded = value(args, '--file');
      if (fails) throw new Error('zoe@example.test');
      target.exec(readFileSync(loaded, 'utf8'));
      return '';
    };
    try {
      let error: Error | undefined;
      const output = await quietly(() => restore(command).catch((reason) => { error = reason; }));
      expect(loaded).not.toBe('');
      expect(existsSync(loaded)).toBe(false);
      expect(existsSync(join(loaded, '..'))).toBe(false);
      if (fails) {
        expect(error?.message).toMatch(/may be incomplete/);
        expect(error?.message + output).not.toMatch(/zoe@|counts match/);
      } else {
        expect(error).toBeUndefined();
        expect(output).toContain('all table counts match');
        expect(target.prepare('SELECT display_name AS name FROM people WHERE id=71').get()).toEqual({ name: "Zoé; 林's" });
      }
    } finally { target.close(); }
  }
});

it('keeps child process logs off for every command', async () => {
  fake.writesLogs.length = 0;
  await quietly(() => backup(['d1', file, '--source', 'DB', '--remote']));
  const commands = fake.writesLogs.length;
  expect(commands).toBeGreaterThan(4);
  const target = new DatabaseSync(':memory:');
  fake.wrangler = (args) => {
    if (!args.includes('--file')) return answer(target, args);
    target.exec(readFileSync(value(args, '--file'), 'utf8'));
    return '';
  };
  try { await quietly(() => restore(command)); } finally { target.close(); }
  expect(fake.writesLogs.length).toBeGreaterThan(commands);
  expect(new Set(fake.writesLogs)).toEqual(new Set(['false']));
});

// The row counts stay the same in each case, so only the check after loading can notice.
it.each([
  ['the migration history', "UPDATE d1_migrations SET name='0001_other.sql' WHERE id=1"],
  ['a link between a check-in and its household', 'UPDATE checkins SET household_id=82 WHERE id=77'],
  ['any other foreign key', 'UPDATE people SET merged_into_person_id=999 WHERE id=71'],
])('never reports success when %s differs after loading', async (_name, change) => {
  source.exec(`INSERT INTO households(id,name) VALUES(72,'One'),(82,'Two');
    INSERT INTO household_members(id,household_id,person_id,display_name,role) VALUES(73,72,71,'Zoé','child');
    INSERT INTO checkin_events(id,name) VALUES(76,'Sunday');
    INSERT INTO checkins(id,event_id,household_id,household_member_id,child_name,security_code,checkin_date) VALUES(77,76,72,73,'Zoé','1234','2030-01-01')`);
  const saved = dump;
  dump = saved.replace(/^(INSERT INTO "people".*)$/m, `$1
INSERT INTO households(id,name) VALUES(72,'One'),(82,'Two');
INSERT INTO household_members(id,household_id,person_id,display_name,role) VALUES(73,72,71,'Zoé','child');
INSERT INTO checkin_events(id,name) VALUES(76,'Sunday');
INSERT INTO checkins(id,event_id,household_id,household_member_id,child_name,security_code,checkin_date) VALUES(77,76,72,73,'Zoé','1234','2030-01-01');`);
  const target = new DatabaseSync(':memory:');
  try {
    expect(dump).not.toBe(saved);
    await quietly(() => backup(['d1', file, '--source', 'DB', '--remote']));
    fake.wrangler = (args) => {
      if (!args.includes('--file')) return answer(target, args);
      target.exec(readFileSync(value(args, '--file'), 'utf8'));
      target.exec('PRAGMA foreign_keys=OFF');
      expect(target.prepare(change).run().changes).toBe(1);
      return '';
    };
    let error: Error | undefined;
    const output = await quietly(() => restore(command).catch((reason) => { error = reason; }));
    expect(error?.message).toMatch(/could not be verified/);
    expect(output).not.toMatch(/counts match|Database restored/);
  } finally {
    target.close();
    dump = saved;
    source.exec('DELETE FROM checkins; DELETE FROM checkin_events; DELETE FROM household_members; DELETE FROM households');
  }
});

it('leaves an existing file alone and says so, and explains mistyped options', async () => {
  const remote = ['d1', file, '--source', 'DB', '--remote'];
  for (const existing of [file, file + '.manifest.json']) {
    writeFileSync(existing, 'good backup');
    await expect(backup(remote)).rejects.toMatchObject({ refused: true, message: expect.stringMatching(/already exists and was not touched/) });
    expect(readFileSync(existing, 'utf8')).toBe('good backup');
    rmSync(existing);
  }
  for (const args of [[...remote, '--sorce', 'DB'], remote.slice(0, 4), [...remote, '--local', directory],
    ['postgres', file, '--source', 'church', '--user', 'postgres'], ['postgres', file, '--source', 'church', '--host', 'localhost', '--user', '-x']]) {
    await expect(backup(args)).rejects.toMatchObject({ refused: true, message: expect.stringContaining('npm run backup -- followed by') });
  }
  expect(existsSync(file)).toBe(false);
  expect(await quietly(() => backup(['--help']))).toContain('npm run backup -- followed by');
  // Supabase's pooler has a dot in its user name. Getting as far as the next check shows it is accepted.
  writeFileSync(file, 'good backup');
  const pooled = ['postgres', file, '--host', 'localhost', '--user', 'postgres.example'];
  await expect(backup([...pooled, '--source', 'church'])).rejects.toThrow(/already exists/);
  await quietly(() => expect(restore([...pooled, '--target', 'practice'])).rejects.toThrow(/No changes/));
});

it('warns when a new backup does not pass a practice load', async () => {
  dump = dump.replace(/^CREATE VIEW[\s\S]*?;$/m, '');
  const output = await quietly(() => backup(['d1', file, '--source', 'DB', '--remote']));
  expect(output).toContain('did not pass a practice load');
});
