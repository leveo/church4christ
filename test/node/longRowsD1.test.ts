// The longest content the application can save, from the backup command to both kinds
// of D1 restore. The "remote" target is a second local D1 behind a made-up Wrangler:
// it enforces the same statement limit, and nothing here reaches Cloudflare.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readD1Migrations } from '@cloudflare/vitest-plugin';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { unstable_splitSqlQuery as split } from 'wrangler';
import { backup } from '../../scripts/db/backup.mjs';
import { prepareDump } from '../../scripts/db/restore-d1.mjs';
import { restore } from '../../scripts/db/restore.mjs';
import { LOCALES } from '../../src/lib/locales';
import { LAYOUT_LIMITS, validateLayout } from '../../src/lib/pageLayout';
import { saveCustomPage, savePageLayout } from '../../src/lib/pagesDb';
import { parseCustomPageForm } from '../../src/lib/validate';
import { buildSchemaSnapshot } from '../schemaSnapshot';

const fake = vi.hoisted(() => ({ wrangler: async (_args: string[]): Promise<string> => '' }));
vi.mock('node:child_process', async (original) => {
  const { promisify } = await import('node:util');
  return {
    ...await original<typeof import('node:child_process')>(),
    execFile: Object.assign(() => {}, {
      [promisify.custom]: async (_node: string, [, ...args]: string[]) => ({ stdout: await fake.wrangler(args), stderr: '' }),
    }),
  };
});

const directory = mkdtempSync(join(tmpdir(), 'long-rows-'));
const file = join(directory, 'church.sql');
const uuid = '00000000-0000-4000-8000-000000000002';
const open = (...ids: string[]) => new Miniflare(convertV4MiniflareOptions({
  modules: true, script: '', resourcePersistencePath: join(directory, 'v3'), d1Databases: Object.fromEntries(ids.map((id) => [id, id])),
}));
const tables = ['custom_pages', 'custom_page_i18n', 'revisions', 'settings', 'proof'];
type Copy = Record<string, unknown[]>;
let source: Copy;

/** Every value with its type and exact bytes. */
async function contents(db: D1Database): Promise<Copy> {
  const copy: Copy = {};
  for (const table of tables) {
    const columns = (await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>()).results.map(({ name }) => name);
    copy[table] = await db.prepare(`SELECT ${columns.map((name) => `typeof(${name}),hex(${name})`).join(',')} FROM ${table} ORDER BY 2,4`).raw();
  }
  copy.schema = await db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*' ORDER BY type,name").raw();
  return copy;
}
async function inDatabase<T>(id: string, work: (db: D1Database) => Promise<T>) {
  const mf = open(id);
  try { return await work(await mf.getD1Database(id) as unknown as D1Database); } finally { await mf.dispose(); }
}
async function quietly(work: () => Promise<unknown>) {
  const lines: string[] = [];
  const spies = (['log', 'warn', 'error'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...text) => { lines.push(text.join(' ')); }));
  try { await work(); } finally { spies.forEach((spy) => spy.mockRestore()); }
  return lines.join('\n');
}

/** A page form with the longest text the form accepts, in as many languages as asked. */
function longestPage(languages: number) {
  const form = new FormData();
  form.set('slug', 'long-' + languages);
  LOCALES.slice(0, languages).forEach((locale, i) => {
    form.set('title_' + locale, "Zoé's 林 😀");
    // Shifted by a byte each time, so that pieces of any length also cut inside characters.
    form.set('body_' + locale, ('a'.repeat(i) + "'; 😀\r\n\"--" + '林'.repeat(100_000)).slice(0, 100_000));
  });
  const parsed = parseCustomPageForm(form);
  if (!parsed.ok) throw new Error('The form refused the text.');
  return parsed.data;
}

/** The largest layout that the page builder accepts, to the last byte. */
function longestLayout() {
  const block = (i: number, md: string) => ({
    id: 's' + i, type: 'section', props: { bg: 'none', width: 'content', padY: 'md' },
    children: [{ id: 't' + i, type: 'text', props: { align: 'left', md: { en: md, zh: '' } } }],
  });
  const layout = { v: 1, blocks: Array.from({ length: 4 }, (_, i) => block(i, "it's 林😀\n" + '林'.repeat(15_000))) };
  const missing = LAYOUT_LIMITS.maxJsonBytes - Buffer.byteLength(JSON.stringify(layout));
  layout.blocks.push(block(4, ''));
  const used = Buffer.byteLength(JSON.stringify(layout));
  layout.blocks[4].children[0].props.md.en = 'x'.repeat(LAYOUT_LIMITS.maxJsonBytes - used);
  expect(missing).toBeGreaterThan(0);
  const checked = validateLayout(JSON.stringify(layout));
  if (!checked.ok) throw new Error(checked.error);
  const json = JSON.stringify(checked.layout);
  expect(Buffer.byteLength(json)).toBe(LAYOUT_LIMITS.maxJsonBytes);
  return json;
}

beforeAll(async () => {
  const schema = buildSchemaSnapshot(await readD1Migrations('./migrations'));
  await inDatabase('source', async (db) => {
    await db.batch(schema.map((sql) => db.prepare(sql)));
    // Six languages keep the revision below the two million bytes that D1 stores in one row.
    const saved = await saveCustomPage(db as never, { ...longestPage(6), updatedBy: 'editor@example.test' });
    const built = await savePageLayout(db as never, { id: null, slug: 'built', published: true, title_en: 'Built', title_zh: '林',
      layoutJson: longestLayout(), updatedBy: 'editor@example.test' });
    expect([saved.ok, built.ok]).toEqual([true, true]);
    const put = (key: string, value: string | Uint8Array) => db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').bind(key, value).run();
    for (let i = 0; i < 4; i++) await put('sample.cut' + i, 'x'.repeat(i) + '😀'.repeat(30_000));
    await put('sample.quotes', "'".repeat(120_000));
    await put('sample.lines', 'line\n'.repeat(30_000));
    await put('sample.blob', Uint8Array.from({ length: 150_000 }, (_, i) => (i * 31 + (i >> 8)) % 256));
    await put('sample.nul', "a\0'b");
    await put('sample.longnul', '林\0'.repeat(40_000));
    // Rules that a value in pieces would break: a length, a format, a duplicate and triggers.
    await db.batch([
      db.prepare(`CREATE TABLE proof (id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE,
        note TEXT NOT NULL CHECK (length(note)=120002 AND json_valid(note)), extra TEXT CHECK (length(extra)=60000)) STRICT`),
      ...['7', '8'].map((n) => db.prepare('INSERT INTO proof(code,note,extra) VALUES(?,?,?)')
        .bind('c'.repeat(110_000) + n, JSON.stringify(n.repeat(120_000)), '林'.repeat(60_000))),
      ...['INSERT', 'UPDATE', 'DELETE'].map((event) => db.prepare(
        `CREATE TRIGGER proof_${event} BEFORE ${event} ON proof BEGIN SELECT RAISE(ABORT,'no changes'); END`)),
    ]);
    source = await contents(db);
  });
  expect(source.revisions).toHaveLength(2);
  const output = await quietly(() => backup(['d1', file, '--source', 'source', '--local', directory]));
  expect(output).not.toMatch(/did not pass|larger than/);
  expect(output).toContain('Rows at risk: 2');
}, 120_000);
afterAll(() => rmSync(directory, { recursive: true, force: true }));

it('brings back the longest text, layout and revisions byte for byte on a local D1', async () => {
  const output = await quietly(() => restore(['d1', file, '--target', 'copy', '--local', directory, '--confirm', 'copy']));
  expect(output).toContain('all table counts match the backup manifest');
  expect(await inDatabase('copy', contents)).toEqual(source);
}, 60_000);

it('does the same through the remote import, with no statement above the limit', async () => {
  const mf = open('hosted');
  try {
    const db = await mf.getD1Database('hosted') as unknown as D1Database;
    fake.wrangler = async (args) => {
      const value = (flag: string) => args[args.indexOf(flag) + 1];
      if (!args.includes('--file')) return JSON.stringify([{ results: (await db.prepare(value('--command')).all()).results }]);
      const statements = split(readFileSync(value('--file'), 'utf8'));
      for (const sql of statements) expect(Buffer.byteLength(sql)).toBeLessThan(100_000);
      await db.batch(statements.map((sql) => db.prepare(sql)));
      return '';
    };
    const output = await quietly(() => restore(['d1', file, '--remote', '--target', uuid, '--confirm', uuid]));
    expect(output).toContain('all table counts match the backup manifest');
    expect(await contents(db)).toEqual(source);
  } finally { await mf.dispose(); }
}, 60_000);

it('joins the pieces outside the real tables and inserts every row whole, before any trigger', () => {
  const { queries } = prepareDump(readFileSync(file));
  const pieces = queries.filter((sql) => /^UPDATE/.test(sql));
  expect(pieces.length).toBeGreaterThan(20);
  expect(pieces.every((sql) => sql.startsWith('UPDATE c4c_restore_parts SET v='))).toBe(true);
  // Some pieces start with the second, third or fourth byte of a character.
  expect(pieces.some((sql) => /X'[89ab]/.test(sql))).toBe(true);
  const lastRow = queries.findLastIndex((sql) => sql.startsWith('INSERT INTO'));
  expect(queries.findIndex((sql) => sql.startsWith('CREATE TRIGGER'))).toBeGreaterThan(lastRow);
  expect(queries.findIndex((sql) => sql.startsWith('DROP TABLE c4c_restore_parts'))).toBeGreaterThan(lastRow);
});

it('names a row that Cloudflare cannot store when the backup is made, and refuses it before a remote restore', async () => {
  // Only a local database accepts this: the same text in every language.
  await inDatabase('source', (db) => saveCustomPage(db as never, { ...longestPage(LOCALES.length), updatedBy: 'editor@example.test' }));
  const large = join(directory, 'large.sql');
  const output = await quietly(() => backup(['d1', large, '--source', 'source', '--local', directory]));
  expect(output).toMatch(/WARNING: These rows are larger than 2,000,000 bytes.*: revisions row #3$/m);
  fake.wrangler = async () => { throw new Error('contacted'); };
  await quietly(async () => {
    await expect(restore(['d1', large, '--remote', '--target', uuid, '--confirm', uuid])).rejects.toThrow(/No changes.*revisions row #3/);
    await restore(['d1', large, '--target', 'large', '--local', directory, '--confirm', 'large']);
  });
  expect(await inDatabase('large', contents)).toEqual(await inDatabase('source', contents));
}, 60_000);
