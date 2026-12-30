import { DatabaseSync } from 'node:sqlite';
import { inspectSource } from '../../src/lib/backupManifest.mjs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { readD1Migrations } from '@cloudflare/vitest-plugin';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { runBackup } from '../../src/lib/backup';
import { buildSchemaSnapshot } from '../schemaSnapshot';
import { restore } from '../../scripts/db/restore.mjs';
import { prepareDump, checkRemoteSize } from '../../scripts/db/restore-d1.mjs';
import { checksum, reportRisks } from '../../scripts/db/manifest.mjs';

const directory = mkdtempSync(join(tmpdir(), 'restore-test-'));
const file = join(directory, 'backup.sql');
const args = ['d1', file, '--target', 'practice', '--local', directory];
const storage = new Miniflare(convertV4MiniflareOptions({
  modules: true, script: '', d1Databases: ['DB'], r2Buckets: ['MEDIA'],
}));
const source = await storage.getD1Database('DB');
let dump: string;
const migrationFiles = await readD1Migrations('./migrations');
afterAll(async () => {
  await storage.dispose();
  rmSync(directory, { recursive: true, force: true });
});

beforeAll(async () => {
  const schema = buildSchemaSnapshot(migrationFiles);
  await source.batch(schema.map(sql => source.prepare(sql)));
  const records = [
    "INSERT INTO settings(key,value) VALUES('restore.sample','test')",
    "INSERT INTO people(id,first_name,last_name,display_name,email,role) VALUES(71,'Zoé','林','Zoé 林','zoe@example.test','editor')",
    "INSERT INTO households(id,name) VALUES(72,'林家')",
    "INSERT INTO household_members(id,household_id,person_id,display_name,role) VALUES(73,72,71,'Zoé 林','child')",
    "INSERT INTO groups(id,name) VALUES(74,'لقاء الأحد')",
    "INSERT INTO group_members(id,group_id,person_id,display_name) VALUES(75,74,71,'Zoé 林')",
    "INSERT INTO checkin_events(id,name) VALUES(76,'Children''s day; 中文')",
    "INSERT INTO checkins(id,event_id,household_id,household_member_id,child_name,security_code,checkin_date) VALUES(77,76,72,73,'Zoé 林','1234','2030-01-01')",
    "INSERT INTO reg_events(id,starts_at) VALUES(78,'2030-01-01 10:00:00')",
    "INSERT INTO registrations(id,event_id,person_id,name,email,status,submission_key) VALUES(79,78,71,'Zoé 林','zoe@example.test','confirmed','restore-79')",
  ];
  await source.batch(records.map(sql => source.prepare(sql)));
  // Same export interface and newline framing as wrangler d1 export --local.
  const [statements] = await source.prepare('PRAGMA miniflare_d1_export(?,?,?);').bind(0, 0).raw<string[]>();
  dump = statements.join('\n');
  const media = await storage.getR2Bucket('MEDIA');
  const replies = [Response.json({ result: { at_bookmark: 'same', signed_url: 'https://storage.invalid/export' } }), new Response(dump)];
  const fetcher = async (url: string, init: RequestInit) => {
    if (replies.length) return replies.shift()!;
    if (url.endsWith('/bookmark')) return Response.json({ result: { bookmark: 'same' } });
    const { sql } = JSON.parse(String(init.body));
    return Response.json({ result: [await source.prepare(sql).all()] });
  };
  await runBackup({ DB: source, MEDIA: media as unknown as R2Bucket, CF_ACCOUNT_ID: 'local', D1_DATABASE_ID: 'local', D1_EXPORT_TOKEN: 'fake' },
    new Date('2030-01-01T00:00:00Z'), fetcher as unknown as typeof fetch);
  const stored = await media.get('backups/2030-01-01.sql');
  const sql = await stored!.text();
  expect(sql).toBe(dump);
  writeFileSync(file, sql);
  const manifest = await media.get('backups/2030-01-01.sql.manifest.json');
  const json = await manifest!.text();
  expect(JSON.parse(json)).toMatchObject({ snapshot: 'matched', review: { affected: 0 }, latestMigration: migrationFiles.at(-1)!.name, counts: { d1_migrations: migrationFiles.length } });
  writeFileSync(file + '.manifest.json', json);
});

it('recovers linked multilingual records from the scheduled D1 object and refuses a second restore', async () => {
  const output = vi.spyOn(console, 'log');
  try {
    await restore(args);
    expect(output).toHaveBeenCalledWith(expect.stringContaining('all table counts match'));
  } finally { output.mockRestore(); }
  await expect(restore(args)).rejects.toThrow(/not empty/);
  expect(readFileSync(file, 'utf8')).toBe(dump);
  const restored = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: '', resourcePersistencePath: join(directory, 'v3'), d1Databases: { DB: 'practice' },
  }));
  try {
    const target = await restored.getD1Database('DB');
    expect(await target.prepare('PRAGMA foreign_key_check').raw()).toEqual([]);
    const names = await target.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").all<{ name: string }>();
    const metadata = await target.batch<{ name: string; type: string; pk: number }>(names.results.map(({ name }) => target.prepare(`PRAGMA table_info("${name}")`)));
    const generated = names.results.filter((_, i) => {
      const keys = metadata[i].results.filter(c => c.pk);
      return keys.length === 1 && keys[0].type.toUpperCase() === 'INTEGER' && keys[0].name === 'id';
    });
    expect(generated.length).toBeGreaterThan(100);
    // Isolate automatic ROWID allocation from unrelated required business fields.
    const probes = await target.batch(generated.flatMap(({ name }) => [
      target.prepare('CREATE TABLE id_probe (id INTEGER PRIMARY KEY)'),
      target.prepare(`INSERT INTO id_probe SELECT id FROM "${name}"`),
      target.prepare('INSERT INTO id_probe DEFAULT VALUES RETURNING id'),
      target.prepare('DROP TABLE id_probe'),
    ]));
    for (let i = 2; i < probes.length; i += 4) expect(probes[i].results).toHaveLength(1);
    for (const table of ['people','campus_memberships','households','household_members','groups','group_members',
      'checkin_events','checkins','reg_events','registrations']) {
      const query = 'SELECT * FROM ' + table + ' ORDER BY rowid';
      expect(await target.prepare(query).raw(), table).toEqual(await source.prepare(query).raw());
    }
    const added = await target.prepare(`INSERT INTO people(first_name,last_name,display_name,email)
      VALUES('After','Restore','After Restore','after@example.test') RETURNING id`).first<number>('id');
    expect(added).toBeGreaterThan(71);
    expect(await target.prepare("SELECT display_name FROM people WHERE id=71").first('display_name')).toBe('Zoé 林');
  } finally { await restored.dispose(); }
});

it('rejects missing migration rows or tables even without a manifest', () => {
  const all = dump.split('\n');
  const migrations = all.filter(line => line.startsWith('INSERT INTO "d1_migrations"'));
  expect(migrations).toHaveLength(migrationFiles.length);
  for (const sql of [dump.replace(migrations[14], ''), all.filter(line => !migrations.includes(line)).join('\n'),
    dump.replace(/CREATE TABLE [^;]*?member_message_outbox\s*\([^;]*?;/, '')]) {
    expect(sql !== dump).toBe(true);
    expect(() => prepareDump(Buffer.from(sql))).toThrow();
  }
});

it('checks both checksum and independent counts, and qualifies legacy results', async () => {
  const changed = dump.split('\n').filter(line => !line.includes('restore.sample')).join('\n');
  const legacy = join(directory, 'legacy.sql');
  writeFileSync(legacy, changed);
  const command = ['d1', legacy, '--target', 'legacy', '--local', directory];
  const sidecar = legacy + '.manifest.json';
  const manifest = JSON.parse(readFileSync(file + '.manifest.json', 'utf8'));
  writeFileSync(sidecar, JSON.stringify(manifest));
  await expect(restore(command)).rejects.toThrow(/do not match/);
  delete manifest.metadataHash;
  manifest.checksum = { algorithm: 'sha256', value: checksum(Buffer.from(changed)) };
  manifest.metadataHash = checksum(JSON.stringify(manifest));
  writeFileSync(sidecar, JSON.stringify(manifest));
  await expect(restore(command)).rejects.toThrow(/complete Church4Christ/);
  rmSync(sidecar);
  const output = vi.spyOn(console, 'log');
  try {
    await restore(command);
    expect(output).toHaveBeenCalledWith(expect.stringContaining('restored, completeness cannot be confirmed'));
    expect(output).toHaveBeenCalledWith(expect.stringContaining('settings: ' + (manifest.counts.settings - 1)));
  } finally { output.mockRestore(); }
});

it('rejects a same-count edit, another export and an edited manifest before writing', async () => {
  const target = join(directory,'different.sql');
  const original = JSON.parse(readFileSync(file + '.manifest.json','utf8'));
  const command = ['d1',target,'--target','different','--local',directory];
  for (const [contents,sidecar] of [
    [dump.replace('restore.sample','restore.edited'),original],
    [dump + '\n',original],
    [dump,{ ...original, appVersion: 'other' }],
    [dump,{ ...original, review: null }],
  ] as const) {
    writeFileSync(target,contents);
    writeFileSync(target + '.manifest.json',JSON.stringify(sidecar));
    await expect(restore(command)).rejects.toThrow(/do not match/);
  }
});

it('refuses a new unrelated table created after the preflight', async () => {
  const open = Miniflare.prototype.getD1Database;
  let calls = 0;
  const hook = vi.spyOn(Miniflare.prototype, 'getD1Database').mockImplementation(async function (this: Miniflare, name) {
    const db = await open.call(this, name);
    if (++calls === 2) await db.prepare('CREATE TABLE concurrent_writer (id INTEGER)').run();
    return db;
  });
  try {
    await expect(restore(['d1', file, '--target', 'race', '--local', directory])).rejects.toThrow(/incomplete/);
  } finally { hook.mockRestore(); }
  const check = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: '', resourcePersistencePath: join(directory, 'v3'), d1Databases: { DB: 'race' },
  }));
  try {
    const db = await check.getD1Database('DB');
    expect(await db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").raw())
      .toEqual([['concurrent_writer']]);
  } finally { await check.dispose(); }
});

it('rejects a truncated file even at a statement boundary and rejects other formats', async () => {
  const bad = join(directory, 'bad.sql');
  for (const content of [dump.slice(0, -9), dump.slice(0, dump.lastIndexOf('CREATE VIEW')), 'PGDMP', 'SELECT 1;']) {
    writeFileSync(bad, content);
    await expect(restore(['d1', bad, '--target', 'bad', '--local', directory])).rejects.toThrow(/complete Church4Christ/);
  }
  await expect(restore(['postgres', file, '--host', 'localhost', '--user', 'tester', '--target', 'test', '--confirm', 'test']))
    .rejects.toThrow(/custom archive/);
});

it('requires confirmation of the exact destination before opening either remote target', async () => {
  const missing = join(directory, 'never-opened');
  for (const command of [
    ['d1', missing, '--remote', '--target', '00000000-0000-0000-0000-000000000001'],
    ['postgres', missing, '--host', 'localhost', '--user', 'tester', '--target', 'practice'],
  ]) await expect(restore([...command, '--confirm', 'other'])).rejects.toThrow(/No changes/);
});

it('rejects a check-in assigned to a different household even when both foreign keys exist', async () => {
  const bad = join(directory, 'mismatch.sql');
  const extra = "INSERT INTO households(id,name) VALUES(82,'Other');\n";
  const mismatched = dump.replace(/(INSERT INTO ["`]?checkins["`]? .*?VALUES\(77,76,)72,/, (_, prefix) => extra + prefix + '82,');
  expect(mismatched).not.toBe(dump);
  writeFileSync(bad, mismatched);
  await expect(restore(['d1', bad, '--target', 'bad-links', '--local', directory])).rejects.toThrow(/broken links/);
});

it('reports interruption after writing starts and gives safe restart instructions', async () => {
  const open = Miniflare.prototype.getD1Database;
  const hook = vi.spyOn(Miniflare.prototype, 'getD1Database').mockImplementation(async function (this: Miniflare, name) {
    const db = await open.call(this, name);
    return new Proxy(db, { get(target, key) {
      if (key === 'batch') return async (queries: D1PreparedStatement[]) => {
        await queries[1].run();
        throw new Error('interrupted');
      };
      return Reflect.get(target, key);
    } });
  });
  const partial = ['d1', file, '--target', 'interrupted', '--local', directory];
  try { await expect(restore(partial)).rejects.toThrow(/may be incomplete.*new empty database/); }
  finally { hook.mockRestore(); }
  await expect(restore(partial)).rejects.toThrow(/not empty/);
});

it('flags lossy local exports by row and column without copying values', async () => {
  const db = await storage.getD1Database('DB');
  const read = async (sql: string) => (await db.prepare(sql).all()).results;
  await db.prepare('CREATE TABLE awkward(id INTEGER PRIMARY KEY, sample, extra)').run();
  try {
    await db.prepare(String.raw`INSERT INTO awkward VALUES
      (1,'private\n'||char(10),'private\r'||char(13)),
      (2,9007199254740993,NULL),(3,1.2345678901234567,X'00FF'),
      (4,'literal\n','real'||char(10)),(5,'nul'||char(0)||'end',1e300)`).run();
    const { review } = await inspectSource(read);
    expect(review).toEqual({ affected: 3, examples: ['awkward:1:sample,extra','awkward:2:sample','awkward:5:sample'] });
    const [sql] = await db.prepare('PRAGMA miniflare_d1_export(?,?,?);').bind(0,0).raw<string[]>();
    const replay = new DatabaseSync(':memory:');
    try {
      const rows = sql.filter(s => s.includes('"awkward"') || s.startsWith('CREATE TABLE awkward'));
      for (const row of rows.slice(0,-1)) replay.exec(row);
      expect(replay.prepare('SELECT hex(sample) AS n,hex(extra) AS r FROM awkward WHERE id=1').get())
        .toEqual({ n: '707269766174650A0A', r: '707269766174650D0D' });
      expect(replay.prepare('SELECT CAST(sample AS TEXT) AS n FROM awkward WHERE id=2').get()?.n).toBe('9007199254740992');
      expect(replay.prepare('SELECT sample,hex(extra) AS blob FROM awkward WHERE id=3').get())
        .toEqual({ sample: 1.2345678901234567, blob: '00FF' });
      expect(rows.at(-1)).toContain('\0');
    } finally { replay.close(); }
    await db.prepare("INSERT INTO awkward(sample) SELECT sample FROM awkward WHERE id=1").run();
    for (let i=0; i<3; i++) await db.prepare('INSERT INTO awkward(sample) SELECT sample FROM awkward').run();
    expect((await inspectSource(read)).review).toEqual({ affected: 32, examples: [] });
    const warn = vi.spyOn(console,'warn').mockImplementation(() => {});
    try {
      reportRisks({ snapshot: 'matched', review });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Check line breaks'));
      expect(warn).toHaveBeenCalledWith('awkward:1:sample,extra');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
    } finally { warn.mockRestore(); }
  } finally { await db.prepare('DROP TABLE awkward').run(); }
});

it('checks remote statement limits in UTF-8 bytes after packing', () => {
  const large = dump.replace('restore.sample', '\u6797'.repeat(20_000));
  expect(() => checkRemoteSize(prepareDump(Buffer.from(large)).queries)).not.toThrow();
  const oversized = dump.replace('restore.sample', '\u6797'.repeat(34_000));
  expect(() => checkRemoteSize(prepareDump(Buffer.from(oversized)).queries)).toThrow(/size limit/);
});
