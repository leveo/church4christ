// Squashes migrations/ into the statements that create the finished schema.
//
// Every workers test file starts with an empty D1 database. Replaying the whole
// migration history into it is slow, and most of that time goes into its ALTER TABLE
// statements, which cost more the larger the schema already is.
// vitest.config.ts therefore replays the history once per test run, in an in-memory
// SQLite, and hands each file only what the history ends up with: the final CREATE
// statements and the rows the migrations seeded (test/setup.ts applies them).
//
// Nothing is checked in, so the snapshot cannot go stale. Node's SQLite is not
// workerd's, so test/schemaSnapshot.test.ts still replays the real migrations
// through D1 and fails unless the snapshot produces exactly the same database.
import { DatabaseSync } from 'node:sqlite';

interface Migration {
  name: string;
  queries: string[];
}

// Same table and bookkeeping as applyD1Migrations() in @cloudflare/vitest-plugin.
const MIGRATIONS_TABLE = `CREATE TABLE IF NOT EXISTS "d1_migrations" (
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		name       TEXT UNIQUE,
		applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
	);`;

const id = (name: string) => `"${name.replaceAll('"', '""')}"`;

export function buildSchemaSnapshot(migrations: Migration[]): string[] {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(MIGRATIONS_TABLE);
    const record = db.prepare('INSERT INTO d1_migrations (name) VALUES (?)');
    for (const migration of migrations) {
      try {
        db.exec('BEGIN');
        for (const query of migration.queries) db.exec(query);
        record.run(migration.name);
        db.exec('COMMIT');
      } catch (cause) {
        throw new Error(`Migration ${migration.name} failed: ${String(cause)}`, { cause });
      }
    }

    // Automatic indexes have no SQL, and SQLite creates sqlite_* tables itself.
    const definitions = (type: string) =>
      db
        .prepare(
          `SELECT name, sql FROM sqlite_master
           WHERE type = ? AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid`,
        )
        .all(type) as { name: string; sql: string }[];

    const rows = (table: string): string[] => {
      // table_xinfo marks generated columns with hidden 2 or 3; they cannot be inserted.
      const columns = (
        db.prepare(`PRAGMA table_xinfo(${id(table)})`).all() as { name: string; hidden: number }[]
      )
        .filter((column) => column.hidden === 0)
        .map((column) => id(column.name));
      const values = columns.map((column) => `quote(${column})`).join(` || ',' || `);
      return (
        db.prepare(`SELECT ${values} AS v FROM ${id(table)}`).all() as { v: string }[]
      ).map(({ v }) => `INSERT INTO ${id(table)} (${columns.join(',')}) VALUES (${v})`);
    };

    const tables = definitions('table');
    return [
      // Rows are inserted table by table, so a child may precede its parent.
      'PRAGMA defer_foreign_keys = ON',
      ...tables.map(({ sql }) => sql),
      ...tables.flatMap(({ name }) => rows(name)),
      ...definitions('index').map(({ sql }) => sql),
      ...definitions('view').map(({ sql }) => sql),
      // Last, so that no trigger fires for the seeded rows above.
      ...definitions('trigger').map(({ sql }) => sql),
    ];
  } finally {
    db.close();
  }
}
