// The real PostgreSQL client tools, from our backup command to our restore command.
// They come from PATH, or from a local container named in PG_TOOLS_CONTAINER that
// also runs the server in DATABASE_URL. CI has them and refuses skipped tests.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { backup } from '../../scripts/db/backup.mjs';
import { nestedRuleTables } from '../../scripts/db/restore-checks.mjs';
import { checksum } from '../../scripts/db/manifest.mjs';
import { restore } from '../../scripts/db/restore.mjs';
import { addNewcomerNote, scheduleNewcomerFollowUp } from '../../src/lib/newcomerDb';
import { PgAdapter } from '../../src/lib/pgAdapter';
import type { SessionUser } from '../../src/lib/types';
import { adminClient, DATABASE_URL, databaseUrl, hasPg, pgClient, quoteName, SCRATCH_PREFIX } from './helpers';

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});
const { spawnSync: runTool } = await vi.importActual<typeof import('node:child_process')>('node:child_process');

const container = process.env.PG_TOOLS_CONTAINER;
const hasTools = Boolean(container)
  || ['psql', 'pg_dump', 'pg_restore'].every((name) => runTool(name, ['--version']).status === 0);

const AFFECTED = nestedRuleTables;

const worker: SessionUser = {
  id: 9801, email: 'worker@example.test', displayName: 'Sample Worker', role: 'member',
  isAdmin: false, isEditor: false, finance: 0, memberTeamIds: [], leaderTeamIds: [],
  lang: 'en', isSuperAdmin: false, adminAreas: ['newcomers'],
};
const submissionId = '72000000-0000-4000-8000-000000000001';
const runtime = (id: string) => ({ now: () => '2030-01-02 18:00:00', randomUUID: () => id });

describe.skipIf(!hasPg || !hasTools)('PostgreSQL backup and restore with the real tools', () => {
  const sql = hasPg ? pgClient() : (null as never);
  const url = new URL(hasPg ? DATABASE_URL : 'postgres://localhost');
  const source = url.pathname.slice(1);
  const user = decodeURIComponent(url.username);
  const server = container ? ['--container', container]
    : ['--host', url.hostname, '--port', url.port || '5432'];
  const directory = mkdtempSync(join(tmpdir(), 'pg-round-trip-'));
  const file = join(directory, 'church.dump');

  /** An empty database that test/pg/globalSetup.ts drops with the others. */
  async function emptyDatabase() {
    const name = SCRATCH_PREFIX + randomBytes(4).toString('hex');
    const admin = adminClient();
    try { await admin.unsafe(`CREATE DATABASE ${quoteName(name)} TEMPLATE template0`); }
    finally { await admin.end(); }
    return name;
  }
  async function inDatabase<T>(name: string, read: (db: typeof sql) => Promise<T>) {
    const db = pgClient(databaseUrl(name));
    try { return await read(db); } finally { await db.end(); }
  }
  const rows = (db: typeof sql, table: string) =>
    db.unsafe(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`).then((all) => all.map((r) => r.row));
  const publicObjects = (name: string) => inDatabase(name, async (db) =>
    (await db`SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'`)[0].n);

  /** Run our command and collect what the operator would read. */
  async function drill(dump: string, target: string) {
    const lines: string[] = [];
    const spies = (['log', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...text) => { lines.push(text.join(' ')); }));
    let error: Error | undefined;
    try { await restore(['postgres', dump, ...server, '--user', user, '--target', target, '--confirm', target]); }
    catch (reason) { error = reason as Error; }
    finally { spies.forEach((spy) => spy.mockRestore()); }
    return { error, output: lines.join('\n') };
  }
  const claimsSuccess = /counts match|Database restored/;

  /** Change what psql receives in the loading step only. */
  function changeLoad(edit: (input: string) => string) {
    let changed = false;
    vi.mocked(spawnSync).mockImplementation(((command: string, args: string[], options: { input: string }) => {
      const loading = typeof options?.input === 'string' && options.input.includes("SELECT 'restore-checked'");
      if (!loading) return runTool(command, args, options);
      const input = edit(options.input);
      changed = input !== options.input;
      return runTool(command, args, { ...options, input });
    }) as unknown as typeof spawnSync);
    return () => { vi.mocked(spawnSync).mockImplementation(runTool); return changed; };
  }

  beforeAll(async () => {
    if (!container) process.env.PGPASSWORD = decodeURIComponent(url.password);
    await sql.unsafe(`
      INSERT INTO people (id,display_name,email,role,active,admin_areas) VALUES
        (9801,'Sample Worker','worker@example.test','member',1,'newcomers');
      INSERT INTO service_types (id,sort) VALUES (9802,1);
      INSERT INTO checkin_events (id,name) VALUES (9803,'儿童聚会');
      INSERT INTO service_attendance (service_type_id,attendance_date,adult_count,recorded_by_person_id,updated_by_person_id)
        VALUES (9802,'2030-01-06',120,9801,9801),(9802,'2030-01-13',131,9801,9801);
      INSERT INTO service_type_checkin_events (service_type_id,checkin_event_id,starts_on,created_by_person_id)
        VALUES (9802,9803,'2030-01-06',9801);
      INSERT INTO newcomer_submissions (id,name,locale,visit_date,source) VALUES
        ('${submissionId}','林 Zoé','zh','2030-01-01','staff');
      -- Stored in this order, both stay: a restore must not close the open invitation when it brings back the owner of the address.
      INSERT INTO contact_points (id,kind,normalized_value,display_value) VALUES (9804,'email','worker@example.test','worker@example.test');
      INSERT INTO person_contact_links (person_id,contact_point_id,kind,source) VALUES (9801,9804,'email','sample');
      INSERT INTO verified_contact_owners (contact_point_id,person_id,verification_method) VALUES (9804,9801,'email_link');
      INSERT INTO identity_invitations (public_id,person_id,contact_point_id,invited_by_person_id,token_hash,household_ids,sent_at,expires_at)
        VALUES ('${submissionId}',9801,9804,9801,'${'a'.repeat(64)}',',72,','2030-01-01 10:00:00','2030-01-08 10:00:00');
    `);
    const db = new PgAdapter(sql);
    await scheduleNewcomerFollowUp(db, worker, {
      submissionId, expectedVersion: 0, followUpDate: '2030-01-09', operationId: '72000000-0000-4000-8000-000000000002',
    }, runtime('72000000-0000-4000-8000-000000000003'));
    await addNewcomerNote(db, worker, {
      submissionId, expectedVersion: 1, body: '第一行\nsecond\tline \\n typed', operationId: '72000000-0000-4000-8000-000000000004',
    }, runtime('72000000-0000-4000-8000-000000000005'));
    const quiet = vi.spyOn(console, 'log').mockImplementation(() => {});
    try { await backup(['postgres', file, ...server, '--user', user, '--source', source]); }
    finally { quiet.mockRestore(); }
  }, 120_000);
  afterAll(async () => {
    rmSync(directory, { recursive: true, force: true });
    await sql?.end();
  });

  it('knows every table whose rules depend on nested calls of our own functions', async () => {
    // Generated columns and index expressions count too. Defaults do not: a dump
    // carries the value. Neither do triggers: pg_restore creates them after the rows.
    const found = await sql<{ name: string }[]>`
      WITH ours AS (
        SELECT p.oid, p.proname, p.prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname IN ('public','church_private')
      ), nested AS (
        SELECT DISTINCT a.oid FROM ours a JOIN ours b ON b.oid<>a.oid
          AND a.prosrc ~ ('(^|[^.[:alnum:]_])' || b.proname || '[[:space:]]*[(]')
      ), used AS (
        SELECT c.conrelid AS relation FROM pg_constraint c JOIN pg_depend d ON d.objid=c.oid
          AND d.classid='pg_constraint'::regclass AND d.refclassid='pg_proc'::regclass
          JOIN nested f ON f.oid=d.refobjid WHERE c.contype='c'
        UNION SELECT a.adrelid FROM pg_attrdef a JOIN pg_depend d ON d.objid=a.oid
          AND d.classid='pg_attrdef'::regclass AND d.refclassid='pg_proc'::regclass
          JOIN nested f ON f.oid=d.refobjid
          JOIN pg_attribute t ON t.attrelid=a.adrelid AND t.attnum=a.adnum AND t.attgenerated<>''
        UNION SELECT i.indrelid FROM pg_index i JOIN pg_depend d ON d.objid=i.indexrelid
          AND d.classid='pg_class'::regclass AND d.refclassid='pg_proc'::regclass
          JOIN nested f ON f.oid=d.refobjid
      ) SELECT relation::regclass::text AS name FROM used ORDER BY 1`;
    expect(found.map((row) => row.name)).toEqual(AFFECTED);
    for (const name of AFFECTED) expect((await rows(sql, name)).length, name).toBeGreaterThan(0);
  });

  it('brings back every row, including the three tables that a plain pg_restore leaves empty', async () => {
    const { counts } = JSON.parse(readFileSync(file + '.manifest.json', 'utf8')) as { counts: Record<string, number> };
    const plain = await emptyDatabase();
    const program = container ? ['docker', 'exec', '-i', container, 'pg_restore'] : ['pg_restore', ...server];
    const result = runTool(program[0], [...program.slice(1), '-U', user, '--no-owner', '-d', plain], { input: readFileSync(file) });
    expect(result.status).not.toBe(0);
    const short = await inDatabase(plain, async (db) => {
      const tables = await db.unsafe(Object.keys(counts).map((name) => `SELECT '${name}' AS name, count(*)::int AS found FROM ${name}`).join(' UNION ALL '));
      const missing = tables.filter((row) => row.found !== counts[row.name]);
      for (const row of missing) expect(row.found, row.name).toBe(0);
      return missing.map((row) => row.name).sort();
    });
    expect(short).toEqual(AFFECTED.map((name) => 'public.' + name));

    const target = await emptyDatabase();
    const { error, output } = await drill(file, target);
    expect(error).toBeUndefined();
    expect(output).toContain('all table counts match the backup manifest');
    expect(output).not.toContain('WARNING');
    await inDatabase(target, async (db) => {
      for (const name of [...AFFECTED, 'newcomer_submissions', 'newcomer_notes', 'verified_contact_owners', 'identity_invitations']) {
        expect(await rows(db, name), name).toEqual(await rows(sql, name));
      }
      expect((await rows(db, 'identity_invitations')).map((row) => row.state)).toEqual(['open']);
      expect((await rows(db, 'newcomer_activity')).map((row) => JSON.parse(row.metadata_json))).toEqual(expect.arrayContaining([
        { follow_up_date: '2030-01-09' }, { note_id: '72000000-0000-4000-8000-000000000004' },
      ]));
    });
  }, 120_000);

  it.each(AFFECTED)('never reports success when %s comes back empty', async (table) => {
    const target = await emptyDatabase();
    // Take the rows out of the load itself: a later DELETE would meet a trigger.
    const block = new RegExp(`^(COPY public\\.${table} .*\\r?\\n)[\\s\\S]*?^(\\\\\\.\\r?)$`, 'm');
    const finish = changeLoad((input) => input.replace(block, '$1$2'));
    let changed: boolean;
    let outcome: Awaited<ReturnType<typeof drill>>;
    try { outcome = await drill(file, target); } finally { changed = finish(); }
    expect(changed).toBe(true);
    expect(outcome.error?.message).toMatch(/did not finish or could not be verified.*Do not use it/);
    expect(outcome.output).not.toMatch(claimsSuccess);
    expect(await publicObjects(target)).toBe(0);
  }, 120_000);

  it('stops and keeps nothing when the function lookup is missing', async () => {
    const target = await emptyDatabase();
    const finish = changeLoad((input) => input.replace('SET LOCAL search_path = pg_catalog, public;', ''));
    let changed: boolean;
    let outcome: Awaited<ReturnType<typeof drill>>;
    try { outcome = await drill(file, target); } finally { changed = finish(); }
    expect(changed).toBe(true);
    expect(outcome.error?.message).toMatch(/did not finish or could not be verified/);
    expect(outcome.output).not.toMatch(claimsSuccess);
    expect(await publicObjects(target)).toBe(0);
  }, 120_000);

  it('refuses archives that would commit early or damage names, and keeps nothing', async () => {
    const odd = join(directory, 'odd.dump');
    const save = (...extra: string[]) => {
      const program = container ? ['docker', 'exec', '-i', container, 'pg_dump'] : ['pg_dump', ...server];
      const result = runTool(program[0], [...program.slice(1), '-U', user, '-Fc', ...extra, source], { maxBuffer: 64 * 1024 * 1024 });
      expect(result.status).toBe(0);
      writeFileSync(odd, result.stdout);
    };
    const [{ id }] = await sql`SELECT lo_from_bytea(0, 'sample') AS id`;
    try { save(); } finally { await sql`SELECT lo_unlink(${id})`; }
    const target = await emptyDatabase();
    let outcome = await drill(odd, target);
    expect(outcome.error?.message).toMatch(/large objects/);
    expect(outcome.output).not.toMatch(claimsSuccess);

    save('--encoding=GB18030');
    outcome = await drill(odd, target);
    expect(outcome.error?.message).toMatch(/not store its text as UTF-8/);
    expect(outcome.output).not.toMatch(claimsSuccess);
    expect(await publicObjects(target)).toBe(0);
  }, 120_000);

  it('refuses an archive without the rows of a table and warns when nothing can prove completeness', async () => {
    const partial = join(directory, 'partial.dump');
    const dump = (...extra: string[]) => {
      const program = container ? ['docker', 'exec', '-i', container, 'pg_dump'] : ['pg_dump', ...server];
      const result = runTool(program[0], [...program.slice(1), '-U', user, '-Fc', ...extra, source], { maxBuffer: 64 * 1024 * 1024 });
      expect(result.status).toBe(0);
      writeFileSync(partial, result.stdout);
    };
    dump('--exclude-table-data=newcomer_activity');
    let outcome = await drill(partial, await emptyDatabase());
    expect(outcome.error?.message).toMatch(/Missing application tables/);
    expect(outcome.output).not.toMatch(claimsSuccess);

    // An already incomplete source: the table is in the archive, with no rows.
    const saved = await sql`SELECT * FROM newcomer_activity`;
    await sql`DELETE FROM newcomer_activity`;
    try { dump(); } finally { await sql`INSERT INTO newcomer_activity ${sql(saved)}`; }
    const manifest = JSON.parse(readFileSync(file + '.manifest.json', 'utf8'));
    delete manifest.metadataHash;
    manifest.checksum.value = checksum(readFileSync(partial));
    manifest.metadataHash = checksum(JSON.stringify(manifest));
    writeFileSync(partial + '.manifest.json', JSON.stringify(manifest));
    outcome = await drill(partial, await emptyDatabase());
    expect(outcome.error?.message).toMatch(/counts do not match/);
    expect(outcome.output).not.toMatch(claimsSuccess);

    rmSync(partial + '.manifest.json');
    outcome = await drill(partial, await emptyDatabase());
    expect(outcome.error).toBeUndefined();
    expect(outcome.output).toContain('completeness cannot be confirmed');
    expect(outcome.output).toContain('public.newcomer_activity: 0');
    expect(outcome.output).toMatch(/WARNING: Check these empty tables first.*: newcomer_activity$/m);
    expect(outcome.output).not.toContain('counts match');
  }, 120_000);

  /** A plain archive of the source as it is now, without a manifest. */
  function archive(name: string) {
    const program = container ? ['docker', 'exec', '-i', container, 'pg_dump'] : ['pg_dump', ...server];
    const result = runTool(program[0], [...program.slice(1), '-U', user, '-Fc', source], { maxBuffer: 64 * 1024 * 1024 });
    expect(result.status).toBe(0);
    writeFileSync(join(directory, name), result.stdout);
    return join(directory, name);
  }

  it('can add a person and a group after a restore, also when the counters were behind', async () => {
    // Imported rows bring their own numbers and do not move the counter.
    await sql`SELECT setval(pg_get_serial_sequence('people','id'), 9801, false)`;
    const target = await emptyDatabase();
    expect((await drill(archive('counters.dump'), target)).error).toBeUndefined();
    await inDatabase(target, async (db) => {
      const [person] = await db`INSERT INTO people (display_name,email) VALUES ('After Restore','after@example.test') RETURNING id`;
      const [group] = await db`INSERT INTO groups (name) VALUES ('New group') RETURNING id`;
      expect(person.id).toBe(9802);
      await db`INSERT INTO group_members (group_id,person_id,display_name) VALUES (${group.id},${person.id},'After Restore')`;
    });
  }, 120_000);

  it.each([
    ['constraint', /^ALTER TABLE ONLY public\.group_members\r?\n\s+ADD CONSTRAINT \w+ FOREIGN KEY[^;]*;/m],
    ['trigger', /^CREATE TRIGGER [^;]*;/m],
    ['row security setting', /^ALTER TABLE public\.people ENABLE ROW LEVEL SECURITY;/m],
    ['policy', /^CREATE POLICY [^;]*;/m],
  ])('never reports success when a %s is missing', async (kind, statement) => {
    const dump = join(directory, kind + '.dump');
    if (kind === 'policy') {
      // The application has none, so only the manifest can tell that this one belongs here.
      await sql`CREATE POLICY sample ON people FOR SELECT USING (true)`;
      const quiet = vi.spyOn(console, 'log').mockImplementation(() => {});
      try { await backup(['postgres', dump, ...server, '--user', user, '--source', source]); }
      finally { quiet.mockRestore(); await sql`DROP POLICY sample ON people`; }
      const complete = await drill(dump, await emptyDatabase());
      expect(complete.error).toBeUndefined();
    } else writeFileSync(dump, readFileSync(file)); // No manifest: the fixed minimum must notice.
    const target = await emptyDatabase();
    const finish = changeLoad((input) => input.replace(statement, ''));
    let changed: boolean;
    let outcome: Awaited<ReturnType<typeof drill>>;
    try { outcome = await drill(dump, target); } finally { changed = finish(); }
    expect(changed).toBe(true);
    expect(outcome.error?.message).toMatch(/could not be verified/);
    expect(outcome.output).not.toMatch(claimsSuccess);
    expect(await publicObjects(target)).toBe(0);
  }, 120_000);

  it('looks at the target again together with the load', async () => {
    const target = await emptyDatabase();
    // A function does not change the number of tables that the last check compares.
    const program = container ? ['docker', 'exec', '-i', container, 'psql'] : ['psql', ...server];
    vi.mocked(spawnSync).mockImplementation(((command: string, args: string[], options: { input: string }) => {
      if (typeof options?.input === 'string' && options.input.includes("SELECT 'restore-checked'")) {
        const other = runTool(program[0], [...program.slice(1), '-U', user, '-d', target, '-c', 'CREATE FUNCTION other_writer() RETURNS int LANGUAGE sql AS $$SELECT 1$$']);
        expect(other.status).toBe(0);
      }
      return runTool(command, args, options);
    }) as unknown as typeof spawnSync);
    let outcome: Awaited<ReturnType<typeof drill>>;
    try { outcome = await drill(file, target); } finally { vi.mocked(spawnSync).mockImplementation(runTool); }
    expect(outcome.error?.message).toMatch(/could not be verified/);
    expect(await publicObjects(target)).toBe(0);
  }, 120_000);

  it('refuses a check-in that belongs to another household, although every foreign key exists', async () => {
    await sql.unsafe(`
      INSERT INTO households (id,name) VALUES (9810,'One'),(9811,'Two');
      INSERT INTO household_members (id,household_id,person_id,display_name,role) VALUES (9812,9810,9801,'Sample','child');
      INSERT INTO checkins (id,event_id,household_id,household_member_id,child_name,security_code,checkin_date)
        VALUES (9813,9803,9811,9812,'Sample','1234','2030-01-06');`);
    let dump: string;
    try { dump = archive('links.dump'); }
    finally {
      await sql.unsafe(`DELETE FROM checkins WHERE id=9813; DELETE FROM household_members WHERE id=9812;
        DELETE FROM households WHERE id IN (9810,9811);`);
    }
    const target = await emptyDatabase();
    const { error, output } = await drill(dump, target);
    expect(error?.message).toMatch(/could not be verified/);
    expect(output).not.toMatch(claimsSuccess);
    expect(await publicObjects(target)).toBe(0);
  }, 120_000);
});
