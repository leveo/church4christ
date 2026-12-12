// The CHECK comparison of test/pg/schema.test.ts without a database: which texts are one rule and which are not.
import { describe, expect, it } from 'vitest';
import { checkRules } from '../../pg/checkConstraints';
import { checkProblems, fingerprintOfRules } from '../../pg/checkDifferences';
import { parseFinalD1Schema } from '../../pg/schemaParity';

describe('CHECK rules', () => {
  // Each pair is the migration text and what pg_get_expr prints for the Postgres twin.
  it.each([
    ['a list', `status IN ('b','a')`, `(status = ANY (ARRAY['a'::text, 'b'::text]))`],
    ['a list of one', `status IN ('a')`, `(status = 'a'::text)`],
    ['a negated list', `status NOT IN ('a','b')`, `(status <> ALL (ARRAY['a'::text, 'b'::text]))`],
    ['BETWEEN', 'n BETWEEN 1 AND 5', '((n >= 1) AND (n <= 5))'],
    ['a bound on the other side', '0 <= n', '(n >= 0)'],
    ['quoted names, case and white space', `"Status"  =\n'a' and N>0`, `((status = 'a'::text) AND (n > 0))`],
    ['a null case that a CHECK passes anyway', 'n IS NULL OR n > 0', '(n > 0)'],
    ['the order of rules and of OR', `a = 1 AND (b = 2 OR c = 3)`, `(((c = 3) OR (b = 2)) AND (a = 1))`],
    ['bytes', 'length(CAST(v AS BLOB)) <= 9', '(octet_length(v) <= 9)'],
    ['hex text', `length(h) = 64 AND h NOT GLOB '*[^0-9a-f]*'`, `((length(h) = 64) AND (h ~ '^[0-9a-f]{64}$'::text))`],
    ['a calendar date', `length(CAST(d AS BLOB)) = 10 AND substr(d,1,4) >= '0001' AND (date(d,'+0 days') = d) IS TRUE`, 'newcomer_valid_date(d)'],
  ])('reads %s as the same rule', (_name, d1, postgres) => {
    expect(checkRules([d1])).toEqual(checkRules([postgres]));
  });

  it.each([
    ['a changed value', `status IN ('a','b')`, `(status = ANY (ARRAY['a'::text, 'c'::text]))`],
    ['a missing value', `status IN ('a','b')`, `(status = 'a'::text)`],
    ['the case of a value', `status = 'a'`, `(status = 'A'::text)`],
    ['a space inside a value', `status = 'a b'`, `(status = 'a  b'::text)`],
    ['a changed limit', 'n BETWEEN 1 AND 5', '((n >= 1) AND (n <= 6))'],
    ['an open limit', 'n > 0', '(n >= 0)'],
    ['another column', 'a > 0', '(b > 0)'],
    ['other grouping', 'a = 1 AND (b = 2 OR c = 3)', '(((a = 1) AND (b = 2)) OR (c = 3))'],
    ['a negation', 'a = 1 OR b = 2', '(NOT ((a = 1) OR (b = 2)))'],
    ['characters and bytes', 'length(v) <= 9', '(octet_length(v) <= 9)'],
    ['a wider character set', `length(h) = 64 AND h NOT GLOB '*[^0-9a-f]*'`, `((length(h) = 64) AND (h ~ '^[0-9a-z]{64}$'::text))`],
    ['an unanchored pattern', `h NOT GLOB '*[^0-9]*'`, `(h ~ '[0-9]+'::text)`],
    ['a null test that matters', 'n IS NOT NULL AND n > 0', '(n > 0)'],
    ['a null case of another column', 'm IS NULL OR n > 0', '(n > 0)'],
    ['a missing rule', 'a = 1 AND b = 2', '(a = 1)'],
  ])('tells %s apart', (_name, d1, postgres) => {
    expect(checkRules([d1])).not.toEqual(checkRules([postgres]));
  });

  it('refuses text it cannot read', () => {
    expect(() => checkRules(['a = 1 ~~~ 2'])).toThrow();
    expect(() => checkRules(['a = 1 COLLATE NOCASE'])).toThrow();
  });
});

describe('CHECKs in the D1 migrations', () => {
  const checksOf = (sql: string) => parseFinalD1Schema([sql]).tables.get('things')!.checks;

  it('reads them from columns, tables and added columns', () => {
    expect(checksOf(`
      CREATE TABLE things (
        id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('a)','b')) CHECK (length(kind) > 0),
        note TEXT DEFAULT 'CHECK (x)',
        CHECK (id > 0 OR kind = 'b'),
        CONSTRAINT named CHECK (id < 9)
      );
      ALTER TABLE things ADD COLUMN extra INTEGER CHECK (extra IN (0, 1));
    `)).toEqual([
      { column: 'kind', expression: `kind IN ('a)','b')` },
      { column: 'kind', expression: 'length(kind) > 0' },
      { column: null, expression: `id > 0 OR kind = 'b'` },
      { column: null, expression: 'id < 9' },
      { column: 'extra', expression: 'extra IN (0, 1)' },
    ]);
  });

  it('drops them with their column, as SQLite does', () => {
    const table = (check: string) => `
      CREATE TABLE things (id INTEGER PRIMARY KEY, kind TEXT CHECK (kind <> ''), CHECK (${check}));
      ALTER TABLE things DROP COLUMN kind;`;
    expect(checksOf(table('id > 0'))).toEqual([{ column: null, expression: 'id > 0' }]);
    expect(() => checksOf(table(`id > 0 OR kind = 'b'`))).toThrow(/cannot drop column things\.kind used in CHECK/);
  });
});

describe('reviewed CHECK differences', () => {
  const d1 = new Map([['things', ['length(v) <= 9', 'n > 0']], ['plain', []]]);
  const postgres = new Map([['things', ['(octet_length(v) <= 9)', '(n > 0)']], ['payments', ['(cents > 0)']]]);
  const entry = { table: 'things', d1: ['length(v) <= 9'], postgres: ['octet_length(v) <= 9'] };
  const problems = (reviewed: Parameters<typeof checkProblems>[3], other = postgres) => checkProblems(d1, other, checkRules, reviewed);

  it('reports both sides of a difference until it is listed, and leaves out tables of one backend', () => {
    expect(problems([])).toEqual([
      'things: only D1 has the rule: length(v) <= 9',
      'things: only Postgres has the rule: octet_length(v) <= 9',
    ]);
    expect(problems([entry])).toEqual([]);
  });

  it('reports a CHECK on a table that has none on D1', () => {
    expect(problems([entry], new Map([...postgres, ['plain', ['(a = 1)']]]))).toEqual(['plain: only Postgres has the rule: a = 1']);
  });

  it('reports a listed difference that is gone, has changed or names no shared table', () => {
    const agreed = new Map([['things', ['(length(v) <= 9)', '(n > 0)']]]);
    expect(problems([entry], agreed)).toHaveLength(2);
    expect(problems([{ ...entry, postgres: ['octet_length(v) <= 8'] }])).toHaveLength(2);
    expect(problems([entry, entry])).toHaveLength(2);
    expect(problems([entry, { table: 'payments', d1: [], postgres: ['cents > 0'] }]))
      .toEqual(['payments: listed as different, but it is not a shared table']);
  });

  it('reports long rules that no longer match their fingerprint', () => {
    const listed = (fingerprint: string) => [{ ...entry, d1: { mentioning: 'length(v)', fingerprint } }];
    expect(problems(listed(fingerprintOfRules(['length(v) <= 9'])))).toEqual([]);
    expect(problems(listed(fingerprintOfRules(['length(v) <= 8'])))).toHaveLength(1);
  });
});
