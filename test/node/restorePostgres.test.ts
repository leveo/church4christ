import { describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyCounts, restorePostgres } from '../../scripts/db/restore-postgres.mjs';
import { tables } from '../../scripts/db/restore-checks.mjs';

vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));
const target = { host: 'localhost', user: 'tester', port: '5432', target: 'practice', container: undefined };
const archive = Buffer.from('PGDMP');
const data = tables.map(name => `COPY public.${name} (id) FROM stdin;\n1\n\\.\n`).join('');

function tools(...results: (string | Error)[]) {
  const run = vi.mocked(spawnSync).mockReset();
  for (const result of results) {
    run.mockReturnValueOnce({
      status: typeof result === 'string' ? 0 : 1, stdout: String(result), stderr: 'private row',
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
    expect(run.mock.calls[4][2]?.input).toMatch(/^\s*BEGIN;[\s\S]*verification failed[\s\S]*COMMIT;\s*$/);
    expect(run.mock.calls[4][2]).toMatchObject({
      input: expect.stringMatching(/pre\s+SET LOCAL search_path = pg_catalog, public;\s+COPY[\s\S]*post[\s\S]*count\(\*\) FROM public.people/),
    });
  });
});
