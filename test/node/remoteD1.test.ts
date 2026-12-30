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

const fake = vi.hoisted(() => ({ wrangler: (_args: string[]): string => '' }));
vi.mock('node:child_process', async (original) => {
  const { promisify } = await import('node:util');
  return {
    ...await original<typeof import('node:child_process')>(),
    execFileSync: (_node: string, [, ...args]: string[]) => fake.wrangler(args),
    execFile: Object.assign(() => {}, {
      [promisify.custom]: async (_node: string, [, ...args]: string[]) => ({ stdout: fake.wrangler(args), stderr: '' }),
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
  expect(await quietly(() => backup(['d1', moved, '--source', 'DB', '--remote']))).toContain('changed during export');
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
