// D1 and Postgres have separate migration trees whose numbers diverged at 0039, so a file name no longer says
// which file in the other tree changes the same thing. Each new migration names it in its opening comment:
//
//   -- Pledges (the optional `pledges` module). Postgres twin: migrations-supabase/0047_pledges.sql.
//   -- Pledges (the optional `pledges` module). D1 twin: migrations/0055_pledges.sql.
//
// The convention starts with D1 0051 and Postgres 0043. Older files are frozen and have no header (they only
// mention related files in prose), so the rule starts there.
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface Migration {
  name: string;
  sql: string;
}

interface Tree {
  directory: string;
  /** How this tree is named in the other tree's headers. */
  label: string;
  /** The first migration number that must declare its twin. */
  firstNumber: number;
  migrations: Migration[];
}

/** Migrations that change one backend only, as "<directory>/<file>" with the reason. */
const NO_TWIN: Record<string, string> = {
  'migrations-supabase/0050_rls_all_tables.sql': 'Row-level security and database roles exist only in Postgres.',
  'migrations-supabase/0051_giving_expenses.sql': 'Expenses belong to Giving, whose tables exist on PostgreSQL only.',
};

const numberOf = (name: string) => Number(name.slice(0, 4));

/** The comment lines before the first statement, as one line: a header may wrap. */
function openingComment(sql: string): string {
  const lines: string[] = [];
  for (const line of sql.split(/\r?\n/)) {
    if (!line.startsWith('--')) break;
    lines.push(line.slice(2).trim());
  }
  return lines.join(' ');
}

function twinProblems(d1: Tree, postgres: Tree, noTwin: Record<string, string>): string[] {
  const problems: string[] = [];
  const unused = new Set(Object.keys(noTwin));
  const twinOf = (migration: Migration, other: Tree): string[] =>
    [...openingComment(migration.sql).matchAll(new RegExp(`\\b${other.label} twin:\\s*(\\S+?)\\.?(?=\\s|$)`, 'g'))]
      .map((match) => match[1]);

  for (const [tree, other] of [[d1, postgres], [postgres, d1]]) {
    const claimedBy = new Map<string, string>();
    for (const migration of tree.migrations) {
      const path = `${tree.directory}/${migration.name}`;
      const twins = twinOf(migration, other);
      const exempt = unused.delete(path);
      if (exempt && twins.length > 0) problems.push(`${path} names a twin but is listed as having none`);
      if (exempt && !noTwin[path].trim()) problems.push(`${path} is listed as having no twin without a reason`);
      if (twins.length === 0) {
        if (!exempt && numberOf(migration.name) >= tree.firstNumber) {
          problems.push(`${path} has no "${other.label} twin: ${other.directory}/<file>" in its opening comment`);
        }
        continue;
      }
      if (twins.length > 1) problems.push(`${path} names more than one twin`);
      const [twin] = twins;
      const target = other.migrations.find((candidate) => `${other.directory}/${candidate.name}` === twin);
      if (!target) {
        problems.push(`${path} names ${twin}, which does not exist`);
        continue;
      }
      const earlier = claimedBy.get(twin);
      if (earlier) problems.push(`${path} and ${earlier} both name ${twin}`);
      claimedBy.set(twin, path);
      if (!twinOf(target, tree).includes(path)) problems.push(`${path} names ${twin}, which does not name it back`);
    }
  }
  for (const path of unused) problems.push(`${path} is listed as having no twin but does not exist`);
  return problems;
}

const readTree = (directory: string, label: string, firstNumber: number): Tree => ({
  directory,
  label,
  firstNumber,
  migrations: readdirSync(directory)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => ({ name, sql: readFileSync(`${directory}/${name}`, 'utf8') })),
});

describe('migration twins', () => {
  it('pairs every migration since the convention began', () => {
    const d1 = readTree('migrations', 'D1', 51);
    const postgres = readTree('migrations-supabase', 'Postgres', 43);
    expect(twinProblems(d1, postgres, NO_TWIN)).toEqual([]);
    // The first files under the rule really are the first with a header, so the starting points are not stale.
    for (const [tree, other] of [[d1, postgres], [postgres, d1]]) {
      const declaring = tree.migrations.filter(({ sql }) => openingComment(sql).includes(`${other.label} twin:`));
      expect(numberOf(declaring[0].name)).toBe(tree.firstNumber);
    }
  });

  describe('rejects', () => {
    const d1 = (files: Record<string, string>): Tree =>
      ({ directory: 'migrations', label: 'D1', firstNumber: 51, migrations: toMigrations(files) });
    const postgres = (files: Record<string, string>): Tree =>
      ({ directory: 'migrations-supabase', label: 'Postgres', firstNumber: 43, migrations: toMigrations(files) });
    const toMigrations = (files: Record<string, string>) =>
      Object.entries(files).map(([name, comment]) => ({ name, sql: `-- ${comment}\nCREATE TABLE a (id INTEGER);` }));

    const pair = {
      d1: { '0051_a.sql': 'A. Postgres twin: migrations-supabase/0043_a.sql.' },
      postgres: { '0043_a.sql': 'A. D1 twin:\n-- migrations/0051_a.sql.\n-- More.' },
    };

    it('nothing in a valid pair, also when the header wraps, or in an older file without a header', () => {
      expect(twinProblems(d1({ '0050_old.sql': 'Old.', ...pair.d1 }), postgres(pair.postgres), {})).toEqual([]);
    });

    it('a twin that does not exist', () => {
      expect(twinProblems(d1({ '0051_a.sql': 'Postgres twin: migrations-supabase/0044_a.sql.' }), postgres({}), {}))
        .toEqual(['migrations/0051_a.sql names migrations-supabase/0044_a.sql, which does not exist']);
    });

    it('two migrations that name the same twin', () => {
      expect(twinProblems(d1({ ...pair.d1, '0052_b.sql': pair.d1['0051_a.sql'] }), postgres(pair.postgres), {}))
        .toContain('migrations/0052_b.sql and migrations/0051_a.sql both name migrations-supabase/0043_a.sql');
    });

    it('a twin that names another file', () => {
      expect(twinProblems(
        d1({ ...pair.d1, '0052_b.sql': 'Postgres twin: migrations-supabase/0044_b.sql.' }),
        postgres({ ...pair.postgres, '0044_b.sql': 'D1 twin: migrations/0051_a.sql.' }),
        {},
      )).toContain('migrations/0052_b.sql names migrations-supabase/0044_b.sql, which does not name it back');
    });

    it('a new migration without a twin, unless the reason is listed', () => {
      const files = [d1({ '0058_only.sql': 'D1 only.' }), postgres({})] as const;
      expect(twinProblems(...files, {}))
        .toEqual(['migrations/0058_only.sql has no "Postgres twin: migrations-supabase/<file>" in its opening comment']);
      expect(twinProblems(...files, { 'migrations/0058_only.sql': 'Rebuilds a SQLite table.' })).toEqual([]);
      expect(twinProblems(...files, { 'migrations/0058_only.sql': ' ' })).toHaveLength(1);
    });

    it('a listed exception that no longer applies', () => {
      expect(twinProblems(d1(pair.d1), postgres(pair.postgres), { 'migrations/0051_a.sql': 'Reason.', 'migrations/0060_gone.sql': 'Reason.' }))
        .toEqual([
          'migrations/0051_a.sql names a twin but is listed as having none',
          'migrations/0060_gone.sql is listed as having no twin but does not exist',
        ]);
    });
  });
});
