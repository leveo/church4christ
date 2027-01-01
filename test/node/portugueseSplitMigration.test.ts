import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe } from 'vitest';
import { portugueseSplitSuite, type SplitDb } from '../helpers/portugueseSplit';

const SPLIT = '0061_pt_br_locale.sql';
const EARLIER = readdirSync('migrations').filter((f) => f.endsWith('.sql') && f < SPLIT).sort();

// D1 applies one file as one transaction.
function apply(db: DatabaseSync, file: string) {
  db.exec('BEGIN');
  try {
    db.exec(readFileSync(`migrations/${file}`, 'utf8'));
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

async function open(seeds: string[]): Promise<SplitDb> {
  const db = new DatabaseSync(':memory:');
  for (const file of EARLIER) apply(db, file);
  for (const seed of seeds) db.exec(readFileSync(`seed/${seed}.sql`, 'utf8'));
  const rows = async (sql: string) => db.prepare(sql).all().map((row) => ({ ...row }));
  return {
    backend: 'd1',
    exec: async (sql) => db.exec(sql),
    seed: async (sql) => {
      db.exec('PRAGMA foreign_keys = OFF');
      db.exec(sql);
      db.exec('PRAGMA foreign_keys = ON');
    },
    rows,
    columns: async (table) => (await rows(`PRAGMA table_info(${table})`)).map((c) => String(c.name)),
    languageColumns: async () => (await rows(`SELECT m.name || '.' || f."from" AS path
      FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f ON f."table" = 'supported_locales' WHERE m.type = 'table'`))
      .map((r) => String(r.path)),
    migrate: async () => apply(db, SPLIT),
  };
}

describe('Portuguese split on D1 (0061)', () => {
  portugueseSplitSuite({ seeded: () => open(['dev-seed', 'registration-seed', 'portal-seed']), empty: () => open([]) });
});
