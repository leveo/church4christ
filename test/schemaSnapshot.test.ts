// Guards the shortcut in test/setup.ts. env.DB was built from the squashed schema
// snapshot; here the real migrations are replayed through D1 into a second, empty
// database, the way an installation applies them. Both must end up identical, or
// every other workers test would be running against a schema nobody deploys.
import { applyD1Migrations, env } from 'cloudflare:test';
import { expect, it } from 'vitest';

// Seeded rows carry the time they were written, which differs between the two.
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?Z?$/;

async function contents(db: D1Database) {
  // SQLite breaks ties between a table's indexes, and between its triggers, by
  // creation order, so that order has to match too.
  const { results: objects } = await db
    .prepare(
      `SELECT type, name, tbl_name, sql FROM sqlite_master
       WHERE name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY type, tbl_name, rowid`,
    )
    .all<{ type: string; name: string; tbl_name: string; sql: string | null }>();
  const tables = objects.filter(({ type }) => type === 'table').map(({ name }) => name);
  const results = await db.batch<Record<string, unknown>>(
    tables.map((name) => db.prepare(`SELECT * FROM "${name}"`)),
  );
  const rows = Object.fromEntries(
    tables.map((name, index) => [
      name,
      results[index].results.map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([column, value]) => [
            column,
            typeof value === 'string' && TIMESTAMP.test(value) ? '<timestamp>' : value,
          ]),
        ),
      ),
    ]),
  );
  return { objects, rows };
}

it('gives every workers test the same database as replaying the migrations', async () => {
  await applyD1Migrations(env.REPLAYED_DB, env.TEST_MIGRATIONS);
  const replayed = await contents(env.REPLAYED_DB);

  expect(replayed.rows.d1_migrations).toHaveLength(env.TEST_MIGRATIONS.length);
  expect(await contents(env.DB)).toEqual(replayed);
});
