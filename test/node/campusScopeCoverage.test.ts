import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scopeCampusSql } from '../../src/lib/campusScope';
import { CLAUSE_FILLERS, readSqlCorpus } from '../fixtures/campusSqlCorpus';

// Requests from anonymous visitors and campus members run on a campus-scoped database,
// which rewrites every statement and throws on a form it cannot scope. A statement that
// throws works in tests that use the raw database and fails for real requests, so no
// SQL written in src/ may be rejected.
describe('campus scoping accepts the SQL in src/', () => {
  // Parses every statement in src/ twice: about 1.5 s on a workstation, over the default 5 s on a
  // busy CI runner.
  it('rejects no statement', () => {
    const corpus = readSqlCorpus(join(process.cwd(), 'src'));
    expect(corpus.texts.length).toBeGreaterThan(3000);
    const rejected: string[] = [];
    for (const sql of corpus.texts) {
      // A clause filler inside a column list is not SQL any caller writes.
      if (CLAUSE_FILLERS.some((filler) => sql.includes(filler))) continue;
      for (const campusId of [1, 2]) {
        try {
          scopeCampusSql(sql, campusId);
        } catch (error) {
          rejected.push(`${(error as Error).message}: ${sql.replace(/\s+/g, ' ').slice(0, 100)}`);
        }
      }
    }
    expect(rejected).toEqual([]);
  }, 60_000);

  it('still rejects an insert it cannot scope', () => {
    // The guard above depends on unsupported forms throwing instead of passing unscoped.
    expect(() => scopeCampusSql('INSERT INTO groups AS g (name) VALUES (?1)', 2))
      .toThrow('campus_scope_unsupported_insert:groups');
  });
});
