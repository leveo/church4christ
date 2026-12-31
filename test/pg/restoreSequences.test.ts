import { afterAll, describe, expect, it } from 'vitest';
import { repairSequences } from '../../scripts/db/restore-postgres.mjs';
import { hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('restored generated identifiers', () => {
  const sql = hasPg ? pgClient() : null as never;
  afterAll(async () => { await sql?.end(); });

  it('can allocate an unused value from every owned sequence, including lagging and advanced counters', async () => {
    await sql.unsafe(`
      INSERT INTO people(id,first_name,last_name,display_name,email) VALUES (71,'Sample','One','Sample One','one@example.test');
      SELECT setval(pg_get_serial_sequence('people','id'),71,false);
      SELECT setval(pg_get_serial_sequence('groups','id'),900,true);
      ${repairSequences}
    `);
    const created = await sql`INSERT INTO people(first_name,last_name,display_name,email)
      VALUES ('Sample','Two','Sample Two','two@example.test') RETURNING id`;
    expect(created[0].id).toBe(72);
    expect((await sql`INSERT INTO groups(name) VALUES ('Second group') RETURNING id`)[0].id).toBe(901);

    const owners = await sql`SELECT table_schema,table_name,column_name FROM information_schema.columns
      WHERE is_identity='YES' OR column_default LIKE 'nextval(%'`;
    expect(owners.length).toBeGreaterThan(100);
    for (const row of owners) {
      const name = row.table_schema + '.' + row.table_name;
      const column = row.column_name;
      const [probe] = await sql`SELECT nextval(pg_get_serial_sequence(${name},${column})) AS available,
        (SELECT max(${sql(column)}) FROM ${sql(name)}) AS highest`;
      expect(Number(probe.available), name).toBeGreaterThan(Number(probe.highest ?? 0));
    }
  });
});
