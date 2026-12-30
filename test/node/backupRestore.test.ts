import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { readD1Migrations } from '@cloudflare/vitest-plugin';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { runBackup } from '../../src/lib/backup';
import { buildSchemaSnapshot } from '../schemaSnapshot';
import { restore } from '../../scripts/db/restore.mjs';

const directory = mkdtempSync(join(tmpdir(), 'restore-test-'));
const file = join(directory, 'backup.sql');
const args = ['d1', file, '--target', 'practice', '--local', directory];
const storage = new Miniflare(convertV4MiniflareOptions({
  modules: true, script: '', d1Databases: ['DB'], r2Buckets: ['MEDIA'],
}));
const source = await storage.getD1Database('DB');
let dump: string;
afterAll(async () => {
  await storage.dispose();
  rmSync(directory, { recursive: true, force: true });
});

beforeAll(async () => {
  const schema = buildSchemaSnapshot(await readD1Migrations('./migrations'));
  await source.batch(schema.map(sql => source.prepare(sql)));
  const records = [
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
  const replies = [Response.json({ result: { signed_url: 'https://storage.invalid/export' } }), new Response(dump)];
  await runBackup({ DB: source, MEDIA: media as unknown as R2Bucket, CF_ACCOUNT_ID: 'local', D1_DATABASE_ID: 'local', D1_EXPORT_TOKEN: 'fake' },
    new Date('2030-01-01T00:00:00Z'), (async () => replies.shift()!) as typeof fetch);
  const stored = await media.get('backups/2030-01-01.sql');
  const sql = await stored!.text();
  expect(sql).toBe(dump);
  writeFileSync(file, sql);
});

it('recovers linked multilingual records from the scheduled D1 object and refuses a second restore', async () => {
  await restore(args);
  await expect(restore(args)).rejects.toThrow(/not empty/);
  expect(readFileSync(file, 'utf8')).toBe(dump);
  const restored = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: '', resourcePersistencePath: join(directory, 'v3'), d1Databases: { DB: 'practice' },
  }));
  try {
    const target = await restored.getD1Database('DB');
    expect(await target.prepare('PRAGMA foreign_key_check').raw()).toEqual([]);
    for (const table of ['people','campus_memberships','households','household_members','groups','group_members',
      'checkin_events','checkins','reg_events','registrations']) {
      const query = 'SELECT * FROM ' + table + ' ORDER BY rowid';
      expect(await target.prepare(query).raw(), table).toEqual(await source.prepare(query).raw());
    }
  } finally { await restored.dispose(); }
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
