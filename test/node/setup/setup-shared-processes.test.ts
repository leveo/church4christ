import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import catalog from '../../../config/capabilities.json';
import { createD1Steps } from '../../../scripts/setup/apply.mjs';
import { checkDatabase } from '../../../scripts/setup/checks/database.mjs';
import { createCommandRunner } from '../../../scripts/setup/commands.mjs';
import { applyMediaPlan, loadMediaPlan, verifyMediaPlan } from '../../../scripts/setup/media.mjs';
import { D1CliDb } from '../../../scripts/setup/providers/d1.mjs';
import { createLocalR2 } from '../../../scripts/setup/providers/r2-local.mjs';
import { verifyMigrationCompleteness } from '../../../scripts/setup/verification.mjs';

// Local setup answers several statements with one Wrangler process. These tests run the
// real D1 adapter against a stand-in for `wrangler d1 execute` that, like Wrangler, runs
// every statement of a command in one transaction, and compare local with deploy mode,
// which keeps one command per statement.
const SEPARATOR = '\n;\n';
const databases: DatabaseSync[] = [];
const directories: string[] = [];
afterEach(async () => {
  for (const db of databases.splice(0)) db.close();
  for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true, maxRetries: 3 });
});

function emptyDatabase(mode: 'local' | 'deploy') {
  const sqlite = new DatabaseSync(':memory:');
  databases.push(sqlite);
  const commands: string[][] = [];
  const lengths: number[] = [];
  const runner = { run: async (_file: string, args: string[]) => {
    const statements = args[args.indexOf('--command') + 1].split(SEPARATOR);
    commands.push(statements.filter((sql) => !sql.includes('__c4c_total_changes')));
    lengths.push(args.join(' ').length);
    sqlite.exec('BEGIN');
    try {
      const output = statements.map((sql) => ({ success: true, results: sqlite.prepare(sql).all(), meta: {} }));
      sqlite.exec('COMMIT');
      return { stdout: JSON.stringify(output), stderr: '', exitCode: 0 };
    } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  } };
  return { sqlite, commands, lengths, db: new D1CliDb({ runner, wranglerBin: 'wrangler', configPath: 'wrangler.jsonc', mode }) };
}

function migratedDatabase(mode: 'local' | 'deploy', { seeded = false } = {}) {
  const opened = emptyDatabase(mode);
  const files = readdirSync('migrations').filter((name) => name.endsWith('.sql')).sort();
  for (const file of files) opened.sqlite.exec(readFileSync(join('migrations', file), 'utf8'));
  opened.sqlite.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT)');
  for (const file of files) opened.sqlite.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(file);
  if (seeded) opened.sqlite.exec(readFileSync('seed/dev-seed.sql', 'utf8'));
  return opened;
}

const modules = [...catalog.presets.website.modules];
const plan = { demoData: false, modules, site: { name: 'Our Church', locale: 'en', locales: ['en', 'zh'] }, adminEmail: 'owner@example.test', adminName: 'Owner' };
const ok = async () => true;
const initialize = (opened: ReturnType<typeof emptyDatabase>, mode: 'local' | 'deploy') => createD1Steps({
  db: opened.db, moduleKeys: catalog.order, runner: { run: ok }, wranglerBin: 'wrangler', configPath: 'wrangler.jsonc', mode,
  verify: { migrate: ok, seed: ok, 'initialize-modules': ok, 'bootstrap-admin': ok },
})['initialize-modules'].apply;
const settings = (sqlite: DatabaseSync) => sqlite.prepare('SELECT key, value FROM settings ORDER BY key').all();
const manifest = (mode: 'local' | 'deploy') => ({ mode, database: 'd1', modules });
const doctor = (opened: ReturnType<typeof emptyDatabase>, mode: 'local' | 'deploy') =>
  checkDatabase({ db: opened.db, catalog, manifest: manifest(mode), readDir: async () => [] });

describe('first module initialization', () => {
  it('writes the same settings in one transaction locally as one by one in deploy mode', async () => {
    const local = migratedDatabase('local'); const deploy = migratedDatabase('deploy');
    for (const [opened, mode] of [[local, 'local'], [deploy, 'deploy']] as const) await initialize(opened, mode)({ plan, managedInstallation: true });
    expect(settings(local.sqlite)).toEqual(settings(deploy.sqlite));
    expect(local.sqlite.prepare("SELECT value FROM settings WHERE key='site.demo_content'").get()).toEqual({ value: 'false' });
    expect(local.commands.map((statements) => statements.length)).toEqual([2, 5]);
    expect(deploy.commands.map((statements) => statements.length)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    // The same writes in the same order: the content choice before the modules.
    const writes = (commands: string[][]) => commands.flat().filter((sql) => sql.startsWith('INSERT'));
    expect(writes(local.commands)).toEqual(writes(deploy.commands));
    expect(writes(local.commands)[0]).toContain('site.demo_content');
  });

  it('leaves nothing behind when it fails, so a rerun still records the content choice', async () => {
    const opened = migratedDatabase('local');
    const before = settings(opened.sqlite);
    opened.sqlite.exec("CREATE TRIGGER stop BEFORE INSERT ON settings WHEN NEW.key='site.name.en' BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
    await expect(initialize(opened, 'local')({ plan, managedInstallation: true })).rejects.toThrow('interrupted');
    expect(settings(opened.sqlite)).toEqual(before);
    opened.sqlite.exec('DROP TRIGGER stop');
    await initialize(opened, 'local')({ plan, managedInstallation: true });
    expect(opened.sqlite.prepare("SELECT value FROM settings WHERE key='site.demo_content'").get()).toEqual({ value: 'false' });
  });

  it('keeps an administrator\'s site name and an earlier content choice on recovery', async () => {
    for (const mode of ['local', 'deploy'] as const) {
      const opened = migratedDatabase(mode);
      await initialize(opened, mode)({ plan, managedInstallation: true });
      opened.sqlite.exec("UPDATE settings SET value='Renamed' WHERE key='site.name.en'");
      await initialize(opened, mode)({ plan: { ...plan, demoData: true }, managedInstallation: true, recovering: true });
      expect(opened.sqlite.prepare("SELECT key, value FROM settings WHERE key IN ('site.demo_content','site.name.en') ORDER BY key").all())
        .toEqual([{ key: 'site.demo_content', value: 'false' }, { key: 'site.name.en', value: 'Renamed' }]);
    }
  });

  it('finds the name of a church whose plan still says `pt` for Brazilian Portuguese', async () => {
    const opened = migratedDatabase('local');
    opened.sqlite.exec("INSERT INTO settings (key, value) VALUES ('site.name.pt-BR', 'Igreja da Ponte')");
    const portuguese = { ...plan, site: { ...plan.site, locale: 'pt' } };
    await initialize(opened, 'local')({ plan: portuguese, managedInstallation: true, recovering: true });
    expect(opened.sqlite.prepare("SELECT key, value FROM settings WHERE key LIKE 'site.name.pt%'").all())
      .toEqual([{ key: 'site.name.pt-BR', value: 'Igreja da Ponte' }]);
  });
});

describe('migration completeness', () => {
  it('checks tables and history in one local process, also before the first migration', async () => {
    const verify = (opened: ReturnType<typeof emptyDatabase>) => verifyMigrationCompleteness({ db: opened.db, backend: 'd1', catalog, root: process.cwd() });
    const empty = emptyDatabase('local');
    expect(await verify(empty)).toBe(false);
    expect(empty.commands).toHaveLength(1);
    const complete = migratedDatabase('local');
    expect(await verify(complete)).toBe(true);
    expect(complete.commands).toHaveLength(1);
    complete.sqlite.exec('DELETE FROM d1_migrations WHERE id=(SELECT max(id) FROM d1_migrations)');
    expect(await verify(complete)).toBe(false);
    const table = migratedDatabase('local');
    table.sqlite.exec('DROP TABLE gift_results');
    expect(await verify(table)).toBe(false);
  });
});

describe('doctor database check', () => {
  it('gives the same findings from one local process as from one command per read', async () => {
    const failedAt = new Date().toISOString();
    const local = migratedDatabase('local', { seeded: true }); const deploy = migratedDatabase('deploy', { seeded: true });
    for (const [opened, mode] of [[local, 'local'], [deploy, 'deploy']] as const) {
      await initialize(opened, mode)({ plan, managedInstallation: true });
      opened.sqlite.prepare("INSERT INTO settings (key, value) VALUES ('backup.last_failure', ?)").run(JSON.stringify({ at: failedAt, reason: 'token', status: 401 }));
      opened.commands.length = 0;
    }
    const findings = await doctor(local, 'local');
    expect(findings.map((entry) => entry.code)).toEqual(['database.d1-migrations-unavailable', 'database.ok', 'database.backup-failed']);
    expect(findings).toEqual(await doctor(deploy, 'deploy'));
    expect(local.commands).toHaveLength(1);
    expect(deploy.commands.map((statements) => statements.length)).toEqual([1, 1, 1, 1, 1]);
  });

  it('still reports only the checks whose own table is broken', async () => {
    for (const broken of ['people', 'settings']) {
      const findings = await Promise.all((['local', 'deploy'] as const).map(async (mode) => {
        const opened = migratedDatabase(mode, { seeded: true });
        await initialize(opened, mode)({ plan, managedInstallation: true });
        opened.sqlite.exec(`PRAGMA foreign_keys=OFF; ALTER TABLE ${broken} RENAME TO ${broken}_gone`);
        return doctor(opened, mode);
      }));
      expect(findings[0]).toEqual(findings[1]);
      const codes = findings[0].map((entry) => entry.code);
      expect(codes).toContain('database.tables');
      expect(codes.includes('database.admin')).toBe(broken === 'people');
      expect(codes.includes('database.modules')).toBe(broken === 'settings');
    }
  });

  it('reports an unreachable database as such', async () => {
    const db = new D1CliDb({ runner: { run: async () => { throw new Error('down'); } }, wranglerBin: 'w', configPath: 'c', mode: 'local' });
    expect(await checkDatabase({ db, catalog, manifest: manifest('local'), readDir: async () => [] }))
      .toEqual([expect.objectContaining({ code: 'database.exception', severity: 'error' })]);
  });
});

describe('demo media', () => {
  const mediaPlan = loadMediaPlan({ root: process.cwd(), includePortalFiles: true });

  it('uploads every file in one call and verifies every record in one local process', async () => {
    const opened = migratedDatabase('local', { seeded: true });
    const uploads: any[][] = [];
    await applyMediaPlan({ mediaPlan, db: opened.db, uploadObjects: async (objects) => { uploads.push(objects); } });
    expect(uploads).toHaveLength(1);
    expect(uploads[0].map(({ key, contentType }) => ({ key, contentType })))
      .toEqual([...mediaPlan.assets, ...mediaPlan.objects].map(({ key, contentType }) => ({ key, contentType })));

    const verify = (missing?: string) => verifyMediaPlan({ mediaPlan, db: opened.db, objectExists: async (key: string) => key !== missing });
    opened.commands.length = 0; opened.lengths.length = 0;
    expect(await verify()).toBe(true);
    expect(opened.commands).toHaveLength(1);
    // Windows refuses a command line of 32,767 characters.
    expect(opened.lengths[0]).toBeLessThan(32_767);

    for (const object of [...mediaPlan.assets, ...mediaPlan.objects]) expect(await verify(object.key), object.key).toBe(false);
    for (const { key, target } of mediaPlan.assets) {
      // Each record on its own, then each place that points to it.
      opened.sqlite.prepare('UPDATE media SET size=size+1 WHERE r2_key=?').run(key);
      expect(await verify(), key).toBe(false);
      opened.sqlite.prepare('UPDATE media SET size=size-1 WHERE r2_key=?').run(key);
      const [sql, id] = target.type === 'setting' ? ["UPDATE settings SET value=? WHERE key=?", target.key]
        : target.type === 'event' ? ['UPDATE events SET image_key=? WHERE id=?', target.id]
          : target.type === 'ministry' ? ['UPDATE ministries SET cover_key=? WHERE id=?', target.id]
            : ['UPDATE people SET avatar_url=? WHERE id=?', target.id];
      opened.sqlite.prepare(sql).run('other', id);
      expect(await verify(), JSON.stringify(target)).toBe(false);
      opened.sqlite.prepare(sql).run(target.type === 'person' ? `/media/${key}` : key, id);
      expect(await verify()).toBe(true);
    }
  });

  it('stores and finds objects in the local bucket that Wrangler itself reads', async () => {
    const root = await mkdtemp(join(tmpdir(), 'c4c-r2-'));
    directories.push(root);
    const persistTo = join(root, 'state');
    const runner = createCommandRunner();
    const bucket = createLocalR2({ runner, bucket: 'test-media', persistTo });
    const filePath = join(root, 'a file.txt');
    await writeFile(filePath, 'stored bytes');
    const key = "group-files/1/it's 100% ok.txt";
    await bucket.put([{ key, filePath, contentType: 'text/plain' }]);
    expect(await bucket.check([key, 'uploads/missing.webp'])).toEqual(new Set([key]));
    expect(await createLocalR2({ runner, bucket: 'other-media', persistTo }).check([key])).toEqual(new Set());
    const config = join(root, 'wrangler.json');
    await writeFile(config, JSON.stringify({ name: 'reader', compatibility_date: '2026-06-01' }));
    const read = await runner.run('node_modules/.bin/wrangler', ['r2', 'object', 'get', `test-media/${key}`, '--pipe', '--local', '--persist-to', persistTo, '--config', config]);
    expect(read.stdout).toBe('stored bytes');

    await expect(bucket.put([{ key: 'uploads/x', filePath: join(root, 'absent'), contentType: 'text/plain' }])).rejects.toThrow(/absent/);
    // A record whose content is gone does not count as a stored object.
    const blobs = join(persistTo, 'v3/r2/test-media/blobs');
    for (const blob of await readdir(blobs)) await rm(join(blobs, blob));
    expect(await bucket.check([key])).toEqual(new Set());
  }, 120_000);

  it('rejects an answer that does not come from the requested keys', async () => {
    for (const stdout of ['', 'not json', '{"found":["uploads/other"]}', '{}']) {
      const bucket = createLocalR2({ runner: { run: async () => ({ stdout, stderr: '', exitCode: 0 }) }, bucket: 'test-media', persistTo: 'state' });
      await expect(bucket.check(['uploads/a'])).rejects.toThrow(/local R2 check/);
    }
  });
});
