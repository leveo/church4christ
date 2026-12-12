import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CAMPUS_SCOPED_TABLES, scopeCampusSql } from '../../src/lib/campusScope';
import { scopeCampusSql as referenceScopeCampusSql } from '../fixtures/campusScopeReference';
import { readSqlCorpus } from '../fixtures/campusSqlCorpus';

// scopeCampusSql is the tenant-isolation boundary. Its optimized form must return the
// same bytes, or throw the same error, as the original for every statement. The SQL text
// and the campus id are its only inputs; campus 1 takes a separate settings path.
const CAMPUS_IDS = [1, 2, 81001];

// The reference takes milliseconds per statement, so the default run samples where it can.
// Set CAMPUS_SCOPE_EXHAUSTIVE=1 to check everything after changing the rewrite (minutes).
const EXHAUSTIVE = process.env.CAMPUS_SCOPE_EXHAUSTIVE === '1';

type Scope = (sql: string, campusId: number) => string;

function outcome(scope: Scope, sql: string, campusId: number): string {
  try {
    return `ok:${scope(sql, campusId)}`;
  } catch (error) {
    return `throw:${(error as Error).message}`;
  }
}

/** Compares every pair and reports how much of the rewrite the inputs really reached. */
function compare(inputs: readonly string[], campusIds: readonly number[] = CAMPUS_IDS) {
  const reached = { rewritten: 0, unchanged: 0, threw: 0 };
  const differences: unknown[] = [];
  for (const sql of inputs) {
    for (const campusId of campusIds) {
      const expected = outcome(referenceScopeCampusSql, sql, campusId);
      const actual = outcome(scopeCampusSql, sql, campusId);
      if (actual !== expected) differences.push({ campusId, sql, expected, actual });
      if (expected.startsWith('throw:')) reached.threw++;
      else if (expected === `ok:${sql}`) reached.unchanged++;
      else reached.rewritten++;
    }
  }
  expect(differences.slice(0, 3)).toEqual([]);
  expect(differences).toHaveLength(0);
  return reached;
}

const FORMS: Array<(table: string) => string> = [
  (t) => `SELECT * FROM ${t}`,
  (t) => `SELECT x.id FROM ${t} x JOIN ${t} AS y ON y.id = x.id LEFT JOIN ${t} ON 1 = 1 WHERE x.id = ?1`,
  (t) => `INSERT INTO ${t} (id, name) VALUES (?1, lower(?2)), (?3, ?4) ON CONFLICT(id) DO UPDATE SET name = excluded.name`,
  (t) => `INSERT OR IGNORE INTO ${t} (id) SELECT DISTINCT id FROM ${t} WHERE id > 1`,
  (t) => `INSERT INTO ${t} DEFAULT VALUES RETURNING id`,
  (t) => `INSERT INTO ${t} VALUES (1)`,
  (t) => `UPDATE ${t} AS z SET name = ?1 WHERE id = ?2 OR id = ?3 RETURNING id`,
  (t) => `UPDATE ${t} SET name = (SELECT name FROM ${t} LIMIT 1)`,
  (t) => `DELETE FROM ${t} WHERE id IN (?1, ?2)`,
  (t) => `DELETE FROM ${t} q RETURNING id`,
  (t) => `SELECT '${t}', "${t}" FROM x${t} JOIN ${t}x ON 1 = 1 -- FROM ${t}\n/* JOIN ${t} */`,
];

const mixedCase = (value: string) => [...value]
  .map((char, index) => (index % 2 ? char.toUpperCase() : char.toLowerCase())).join('');
const CASES = [(s: string) => s, (s: string) => s.toUpperCase(), mixedCase];

const ADVERSARIAL = [
  '',
  ' ',
  ';',
  'SELECT 1',
  'SELECT * FROM campuses c JOIN campus_memberships m ON m.campus_id = c.id',
  // Names that only occur in literals, comments and quoted identifiers.
  `SELECT 'FROM groups', "events", [teams], \`plans\` FROM events -- JOIN groups\n/* FROM sermons */`,
  `SELECT * FROM "events" JOIN [groups] ON 1 = 1 JOIN \`teams\` ON 1 = 1`,
  `SELECT 'it''s FROM groups' FROM teams WHERE name = 'DELETE FROM groups'`,
  `SELECT "a""b FROM groups" FROM teams /*/ FROM groups /**/ JOIN events`,
  `SELECT * FROM teams WHERE note = 'unterminated FROM groups`,
  'SELECT * FROM teams /* unterminated FROM groups',
  'SELECT * FROM teams -- last line FROM groups',
  'SELECT * FROM/**/groups JOIN -- why\n events ON 1 = 1',
  'SELECT * FROM gro/**/ups',
  // Names contained in other names, and names next to punctuation.
  'SELECT * FROM groups g JOIN group_events ge ON ge.group_id = g.id JOIN fellowship_groups fg ON fg.group_id = g.id',
  'SELECT * FROM events, reg_events JOIN event_i18n i ON i.event_id = events.id',
  'SELECT * FROM events2 JOIN my_events ON 1 = 1 JOIN events_archive ON 1 = 1 JOIN events$x ON 1 = 1',
  'SELECT * FROM main.events JOIN public.groups ON 1 = 1 JOIN events.groups ON 1 = 1',
  'SELECT * FROM people p JOIN people_import_mappings m ON m.person_id = p.id JOIN person_notes n ON n.person_id = p.id',
  'SELECT (SELECT COUNT(*) FROM groups) FROM(SELECT * FROM events)JOIN teams',
  // Aliases and clause words after the table.
  'SELECT * FROM groups g, events AS e, teams WHERE 1 = 1',
  'SELECT * FROM groups WINDOW w AS (PARTITION BY id) ORDER BY id LIMIT 1 OFFSET 2',
  'SELECT * FROM groups NATURAL JOIN teams USING (id) FOR UPDATE',
  'SELECT groups.id FROM events groups JOIN groups events ON groups.id = events.id',
  // Subqueries, CTEs and set operations.
  'WITH events AS (SELECT * FROM events), g AS (SELECT * FROM groups) SELECT * FROM events JOIN g ON 1 = 1',
  'WITH gone AS (DELETE FROM groups WHERE id = 1 RETURNING id) SELECT * FROM gone',
  'WITH s AS (SELECT id FROM teams) INSERT INTO groups (id) SELECT id FROM s',
  'SELECT id FROM groups UNION ALL SELECT id FROM teams EXCEPT SELECT id FROM events INTERSECT SELECT id FROM plans',
  // Writes whose own text names several scoped tables.
  'INSERT INTO group_events (group_id) SELECT id FROM groups WHERE id IN (SELECT group_id FROM group_members)',
  'INSERT INTO groups (campus_id, name) VALUES (?1, ?2)',
  'INSERT INTO groups ( Campus_Id , name) SELECT campus_id, name FROM groups',
  `INSERT INTO groups (a, b) VALUES ('), (', f(1, (2))), (3, 4) ON CONFLICT DO NOTHING`,
  'INSERT INTO groups SELECT * FROM teams',
  'INSERT OR REPLACE INTO groups (id) VALUES (1) RETURNING id',
  'REPLACE INTO groups (id) VALUES (1)',
  'UPDATE groups SET leader = (SELECT id FROM people WHERE id = 1) WHERE id IN (SELECT group_id FROM group_members)',
  'UPDATE groups g SET name = t.name FROM teams t WHERE t.id = g.id RETURNING g.id',
  'UPDATE OR IGNORE groups SET id = 1',
  'DELETE FROM groups WHERE EXISTS (SELECT 1 FROM events WHERE events.id = groups.id)',
  'delete  from\n groups\twhere id = 1 ;',
  'TRUNCATE groups',
  'SELECT * FROM ONLY groups',
  // Several statements in one text.
  'DELETE FROM groups; DELETE FROM events; INSERT INTO teams (id) VALUES (1); UPDATE plans SET id = 2; SELECT * FROM media',
  'UPDATE groups SET a = 1; UPDATE groups SET a = 2',
  // Shared identities and the settings store have their own rules.
  'INSERT INTO people (email) VALUES (?1) RETURNING id',
  'INSERT INTO people (home_campus_id, email) VALUES (?1, ?2)',
  'UPDATE people p SET email = ?1 WHERE id = ?2',
  'DELETE FROM people',
  'INSERT INTO people DEFAULT VALUES',
  'INSERT INTO people SELECT * FROM people',
  'INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
  `INSERT INTO campus_settings (key, value) VALUES ('a', 'b') ON CONFLICT(key) DO NOTHING`,
  'INSERT INTO settings SELECT key, value FROM settings',
  'UPDATE settings SET value = ?1 WHERE key = ?2',
  'DELETE FROM settings WHERE key = ?1',
  'SELECT value FROM settings s JOIN campus_settings c ON c.key = s.key',
  // The key-conflict rewrite does not depend on any table name being present.
  'INSERT INTO other_store (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO NOTHING',
  'INSERT INTO groups (key) VALUES (?1) on\nconflict ( KEY ) DO NOTHING',
  'ON CONFLICT (key)',
  // Private-schema names contain a dot.
  'SELECT * FROM church_private.stripe_webhook_events JOIN church_private.stripe_checkout_requests r ON 1 = 1',
  'SELECT * FROM stripe_webhook_events JOIN church_privateXstripe_webhook_events ON 1 = 1',
  'UPDATE church_private.stripe_webhook_events SET id = 1',
  // Characters whose case mapping crosses the ASCII boundary or changes the length.
  'SELECT * FROM BLOCKOUT_DATES JOIN Key ON 1 = 1',
  'SELECT * FROM eventſ JOIN groupſ ON 1 = 1',
  `SELECT 'İİİ' FROM GROUPS JOIN EDİTİONS ON 1 = 1 JOIN MEDİA ON 1 = 1`,
  'İ ẞ ﬁ INSERT INTO İ (id) VALUES (1); SELECT * FROM Media',
  `SELECT '\u{1F64F}' AS e, '教会 FROM groups' FROM groups JOIN　events ON 1 = 1`,
];

const TOKENS = [
  'SELECT', 'DISTINCT', '*', 'id', 'FROM', 'FROM', 'JOIN', 'LEFT JOIN', 'INSERT INTO', 'INSERT OR IGNORE INTO',
  'DEFAULT VALUES', 'VALUES', '(id, name)', '(campus_id, id)', '(1, (2))', ',', '(', ')', 'UPDATE', 'SET', 'id = 1',
  'DELETE FROM', 'WHERE', 'AS', 'g', 'AND', 'RETURNING', 'ON CONFLICT(key)', 'ON CONFLICT(id) DO UPDATE SET', 'UNION',
  'WITH', ';', '--', '\n', '/*', '*/', "'", '"', '`', '[', ']', '.', '_', 'key',
  'groups', 'groups', 'group_events', 'events', 'reg_events', 'fellowship_groups', 'teams', 'media', 'people',
  'people', 'person_notes', 'settings', 'settings', 'campus_settings', 'church_private.stripe_webhook_events',
  'stripe_webhook_events', 'other', 'K', 'İ',
];

/** Deterministic token soup, so that a failure can be reproduced. */
function fuzz(count: number): string[] {
  let state = 0x2f6e2b1;
  const next = (limit: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
  return Array.from({ length: count }, () => Array.from(
    { length: 3 + next(22) },
    () => CASES[next(6) % CASES.length](TOKENS[next(TOKENS.length)]) + (next(8) ? ' ' : ''),
  ).join(''));
}

describe('campus SQL rewrite equivalence', () => {
  it('matches the reference for every SQL literal in src/', { timeout: 600_000 }, () => {
    const { texts, statements } = readSqlCorpus(join(process.cwd(), 'src'));
    // Campus 2 reaches every rewrite, including the settings one that campus 1 skips.
    const reached = compare(texts, [2]);
    compare(EXHAUSTIVE ? texts : texts.filter((_, index) => index % 4 === 0), [1, 81001]);
    console.info(`campus SQL corpus: ${texts.length} texts, ${statements.length} statements`, reached);
    // Floors, so that a broken extractor cannot make this test pass on nothing.
    expect(statements.length).toBeGreaterThan(2000);
    expect(reached.rewritten).toBeGreaterThan(2500);
  });

  it('matches the reference for every scoped table in every statement form', { timeout: 600_000 }, () => {
    const tables = [...CAMPUS_SCOPED_TABLES, 'people', 'settings', 'campus_settings', 'campuses'];
    const inputs = tables.flatMap((table, index) => FORMS.map(
      (form, position) => CASES[(index + position) % CASES.length](form(table)),
    ));
    const reached = compare(inputs, [2]);
    expect(reached.rewritten).toBeGreaterThan(CAMPUS_SCOPED_TABLES.length * 9);
    expect(reached.threw).toBeGreaterThanOrEqual(CAMPUS_SCOPED_TABLES.length);
  });

  it('matches the reference for adversarial statements', { timeout: 600_000 }, () => {
    const reached = compare(ADVERSARIAL.flatMap((sql) => CASES.map((change) => change(sql))));
    expect(reached.rewritten).toBeGreaterThan(0);
    expect(reached.unchanged).toBeGreaterThan(0);
    expect(reached.threw).toBeGreaterThan(0);
  });

  it('matches the reference for generated token sequences', { timeout: 600_000 }, () => {
    const reached = compare(fuzz(EXHAUSTIVE ? 20_000 : 500), [1, 7]);
    expect(reached.rewritten).toBeGreaterThan(0);
    expect(reached.threw).toBeGreaterThan(0);
  });

  it('rejects the same campus ids as the reference', () => {
    const ids = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER, 2 ** 53];
    const reached = compare(['SELECT 1', 'SELECT * FROM groups'], ids);
    expect(reached.threw).toBe(12);
  });

  it('keeps no state between calls for different campuses', () => {
    const sql = 'SELECT * FROM groups g JOIN groups h ON h.id = g.id JOIN people p ON p.id = g.leader_id';
    const expected = new Map([7, 8].map((id) => [id, referenceScopeCampusSql(sql, id)]));
    for (const id of [7, 8, 7, 7, 8]) {
      const scoped = scopeCampusSql(sql, id);
      expect(scoped).toBe(expected.get(id));
      expect(scoped).not.toContain(`campus_id = ${id === 7 ? 8 : 7}`);
    }
  });
});
