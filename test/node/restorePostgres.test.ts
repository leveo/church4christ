import { describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyCounts, leastRules, minimumRules, restorePostgres, supportOlderServer } from '../../scripts/db/restore-postgres.mjs';
import { checkHistory, heldTables } from '../../scripts/db/manifest.mjs';
import { HELD_SUPABASE_MIGRATIONS } from '../../scripts/setup/checks/database.mjs';
import baseline from '../../scripts/db/restore-v1.9-tables.json';
import { readdirSync } from 'node:fs';

vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));
const target = { host: 'localhost', user: 'tester', port: '5432', target: 'practice', container: undefined };
const archive = Buffer.from('PGDMP');
// Fixed v1.9.0 archive fixture, independent of the checkout's newest migration.
const migrations = readdirSync('migrations-supabase').filter(f => f.endsWith('.sql')).sort().slice(0, 50);
const data = baseline.postgres.map(name => `COPY ${name} (id) FROM stdin;\n${name === 'public._migrations' ? migrations.join('\n') : '1'}\n\\.\n`).join('');

function tools(...results: (string | Error)[]) {
  const run = vi.mocked(spawnSync).mockReset();
  for (const result of results) {
    run.mockReturnValueOnce({
      status: typeof result === 'string' ? 0 : 1, stdout: Buffer.from(String(result)), stderr: 'private row',
      pid: 1, output: [], signal: null,
    } as unknown as ReturnType<typeof spawnSync>);
  }
  return run;
}

describe('PostgreSQL restore tool boundaries', () => {
  it('explains the size limit before contacting PostgreSQL', () => {
    const run = tools('pre');
    run.mockReturnValueOnce({ status: null, error: Object.assign(new Error(), { code: 'ENOBUFS' }) } as unknown as ReturnType<typeof spawnSync>);
    expect(() => restorePostgres(archive, target)).toThrow(/512 MiB.*No database was contacted/);
    expect(run.mock.calls.map(call => call[0])).toEqual(['pg_restore', 'pg_restore']);
  });

  it('stops on a damaged archive before contacting a target', () => {
    const run = tools('pre', new Error('short read'));
    expect(() => restorePostgres(archive, target)).toThrow(/complete Church4Christ/);
    expect(run.mock.calls.map(call => call[0])).toEqual(['pg_restore', 'pg_restore']);
    expect(() => copyCounts(data.slice(0, -3))).toThrow(/complete Church4Christ/);
  });

  it('refuses an occupied target after only the inspection query', () => {
    const run = tools('pre', data, 'post', 'f\n');
    expect(() => restorePostgres(archive, target)).toThrow(/not empty/);
    expect(run).toHaveBeenCalledTimes(4);
    expect(run.mock.calls[3][2]).toMatchObject({ input: expect.stringMatching(/^SELECT NOT EXISTS/) });
  });

  it('uses one transaction and gives a safe restart message on a failed load', () => {
    const run = tools('pre', data, 'post', 't\n', new Error('private row'));
    expect(() => restorePostgres(archive, target)).toThrow(/may be incomplete.*new empty database/);
    expect(run.mock.calls[4][1]).toEqual(expect.arrayContaining(['ON_ERROR_STOP=1', '-d', 'practice']));
    expect(run.mock.calls[4][1]).not.toContain('--single-transaction');
    expect(run.mock.calls[4][2]?.input).toMatch(/^\s*BEGIN;[\s\S]*verification failed[\s\S]*COMMIT;\s*SELECT 'restore-checked';\s*$/);
    for (const name of ['service_attendance','service_type_checkin_events']) {
      expect(run.mock.calls[4][2]?.input).toContain('count(*) FROM public.' + name + ') <> 1');
    }
    expect(run.mock.calls[4][2]).toMatchObject({
      input: expect.stringMatching(/pre\s+SET LOCAL search_path = pg_catalog, public;\s+COPY[\s\S]*post[\s\S]*count\(\*\) FROM public.people/),
    });
  });
});

it('restores with newer tools into an older server without changing any record', () => {
  const setting = 'SET transaction_timeout = 0;\n';
  const rest = "SET client_encoding = 'UTF8';\nCOPY public.settings (id) FROM stdin;\n" + setting + '\\.\n';
  const result = supportOlderServer('SET lock_timeout = 0;\n' + setting + rest);
  expect(result.endsWith(rest)).toBe(true);
  expect(result.slice(0, -rest.length)).not.toContain(setting);
  expect(result).toContain("FROM pg_catalog.pg_settings WHERE name = 'transaction_timeout'");
  expect(supportOlderServer(rest)).toBe(rest);
  const run = tools('pre', setting + "SET client_encoding = 'UTF8';\n" + data, 'post', 't', 'restore-checked');
  restorePostgres(archive, target);
  expect(run.mock.calls[4][2]?.input).not.toContain(setting);
});

it('refuses large objects and text that is not UTF-8 before contacting a target', () => {
  const large = "BEGIN;\n\nSELECT pg_catalog.lo_open('1', 131072);\nCOMMIT;\n";
  let run = tools('pre', data + large, 'post');
  expect(() => restorePostgres(archive, target)).toThrow(/large objects.*No database was contacted/);
  expect(run).toHaveBeenCalledTimes(3);
  // The same words inside a church record are data, not a statement.
  expect(copyCounts(data.replace('COPY public.settings (id) FROM stdin;\n1\n', 'COPY public.settings (id) FROM stdin;\nCOMMIT;\n'))['public.settings']).toBe(1);

  run = tools('pre');
  run.mockReturnValueOnce({ status: 0, stdout: Buffer.concat([Buffer.from(data), Buffer.from([0x5a, 0x6f, 0xe9, 0x0a])]) } as unknown as ReturnType<typeof spawnSync>);
  expect(() => restorePostgres(archive, target)).toThrow(/not store its text as UTF-8.*No database was contacted/);
  expect(run).toHaveBeenCalledTimes(2);
});

it('checks all PostgreSQL tables and refuses incomplete histories before the target opens', () => {
  const history: string[] = [];
  const counts = copyCounts(data, history);
  expect(counts['church_private.stripe_webhook_events']).toBe(1);
  const changed = data.replace('COPY public.settings (id) FROM stdin;\n1\n', 'COPY public.settings (id) FROM stdin;\n');
  expect(copyCounts(changed)['public.settings']).toBe(0);
  const manifest = { counts, latestMigration: history.at(-1), snapshot: 'matched' };
  for (const [input, sidecar] of [[changed, manifest], [data.replace(migrations[3] + '\n', ''), null],
    [data.replace('public.settings', 'public.unrelated'), null]] as const) {
    const run = tools('pre', input, 'post');
    expect(() => restorePostgres(archive, target, sidecar)).toThrow(/counts|migration|tables/i);
    expect(run).toHaveBeenCalledTimes(3);
  }
  tools('pre', changed, 'post', 't', 'restore-checked');
  expect(restorePostgres(archive, target)['public.settings']).toBe(0);
});

it('accepts the optional held history, requires all its tables and counts their rows', () => {
  const [held] = HELD_SUPABASE_MIGRATIONS;
  const history = [...migrations, held];
  const withRecord = data.replace(migrations.join('\n'), history.join('\n'));
  const extra = heldTables.map(name => 'COPY ' + name + ' (id) FROM stdin;\n1\n2\n\\.\n').join('');
  const complete = withRecord + extra;
  const manifest = { counts: copyCounts(complete), latestMigration: held, snapshot: 'matched' };
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(heldTables).toHaveLength(11);
    for (const sidecar of [manifest, null]) {
      const run = tools('pre', complete, 'post', 't', 'restore-checked');
      const counts = restorePostgres(archive, target, sidecar);
      for (const name of heldTables) {
        expect(counts[name]).toBe(2);
        expect(run.mock.calls[4][2]?.input).toContain('count(*) FROM ' + name + ') <> 2');
      }
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('held migration 0051'));
      warning.mockClear();
    }
    for (const broken of [data + extra, withRecord, complete.replace(heldTables[3], 'public.unrelated')]) {
      const run = tools('pre', broken, 'post');
      expect(() => restorePostgres(archive, target)).toThrow(/history|missing tables/);
      expect(run).toHaveBeenCalledTimes(3);
    }
    tools('pre', withRecord + extra.replace('1\n2\n', '1\n'), 'post');
    expect(() => restorePostgres(archive, target, manifest)).toThrow(/counts/);
  } finally { warning.mockRestore(); }
});

it('allows later migrations on either history without accepting missing or unknown files', () => {
  const [held] = HELD_SUPABASE_MIGRATIONS;
  const later = '0052_fixture.sql';
  const files = [...migrations, later];
  for (const prefix of [migrations, [...migrations, held]]) {
    expect(checkHistory('postgres', prefix, files)).toBe(migrations.length);
    expect(checkHistory('postgres', [...prefix, later], files)).toBe(files.length);
    for (const bad of [[...prefix, '0051_other.sql', later], [...prefix.slice(1), later], [...prefix, held, held]]) {
      expect(() => checkHistory('postgres', bad, files)).toThrow(/history/);
    }
  }
  const d1 = readdirSync('migrations').filter(f => f.endsWith('.sql')).sort();
  const next = [...d1, '9999_fixture.sql'];
  expect(checkHistory('d1', d1, next)).toBe(d1.length);
  expect(checkHistory('d1', next, next)).toBe(next.length);
});

it('does not trust a load that ends without the final receipt', () => {
  for (const answer of ['', 'restore-checked-not\n']) {
    tools('pre', data, 'post', 't', answer);
    expect(() => restorePostgres(archive, target)).toThrow(/could not be verified/);
  }
});

it('expects the rules of a later migration only from a backup that has it', () => {
  const all = readdirSync('migrations-supabase').filter(file => file.endsWith('.sql')).sort();
  expect(leastRules(all.filter(file => file < '0052'))).toEqual(minimumRules);
  expect(leastRules(all)).toEqual({ ...minimumRules, constraints: minimumRules.constraints + 18, triggers: minimumRules.triggers + 6, row_security: minimumRules.row_security + 1 });
  expect(leastRules(all.filter(file => file < '0056'))).toEqual({ ...minimumRules, constraints: minimumRules.constraints + 5 });
  expect(leastRules(all.filter(file => file < '0053'))).toEqual({ ...minimumRules, constraints: minimumRules.constraints + 2 });
});
