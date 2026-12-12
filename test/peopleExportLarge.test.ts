import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { buildCanonicalExportParts } from '../src/lib/peopleExport';
import { loadCanonicalPeopleExport } from '../src/lib/peopleExportDb';
import { EXPORT_TODAY } from './fixtures/peopleExportDb';

// In a file of its own because D1 needs about a minute to delete this many people again. The
// second case adds to the directory of the first.
describe('People export at the size it is designed for', () => {
  it('exports every person and child of a church of 20,000 people', async () => {
    const sequence = (count: number) =>
      `WITH RECURSIVE sequence(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < ${count})`;
    await env.DB.batch([
      env.DB.prepare(`${sequence(20_000)} INSERT INTO people (id, display_name, email, address)
        SELECT n, 'Sample Person ' || n, 'sample-' || n || '@example.com', n || ' Example Street, Springfield' FROM sequence`),
      env.DB.prepare(`${sequence(8_000)} INSERT INTO households (id, name) SELECT n, 'Sample Household ' || n FROM sequence`),
      env.DB.prepare(`${sequence(16_000)} INSERT INTO household_members (household_id, person_id, display_name, role, is_primary)
        SELECT (n + 1) / 2, n, 'Sample Person ' || n, 'adult', n % 2 FROM sequence`),
      env.DB.prepare(`${sequence(6_000)} INSERT INTO household_members (household_id, person_id, display_name, role, is_primary)
        SELECT n, NULL, 'Sample Child ' || n, 'child', 0 FROM sequence`),
    ]);

    const result = buildCanonicalExportParts(await loadCanonicalPeopleExport(env.DB, EXPORT_TODAY, 'd1'));

    if (result.status !== 'success') throw new Error(JSON.stringify(result));
    expect(result.parts.reduce((total, part) => total + part.rowCount, 0)).toBe(26_000);
    expect(result.parts.reduce((total, part) => total + part.householdCount, 0)).toBe(8_000);
  }, 60_000);

  it('fails closed without partial CSV when one person more than the limit is stored', async () => {
    await env.DB.prepare(`
      WITH RECURSIVE sequence(n) AS (
        SELECT 20001
        UNION ALL
        SELECT n + 1 FROM sequence WHERE n < 30001
      )
      INSERT INTO people (id, display_name, email)
      SELECT n, 'Bounded Person ' || n, 'bounded-' || n || '@example.com'
      FROM sequence
    `).run();
    const privateTail = `PRIVATE-CANONICAL-TAIL-${'x'.repeat(900_000)}`;
    for (let index = 31001; index <= 31010; index += 1) {
      await env.DB.prepare(`
        INSERT INTO people (id, display_name, email, address)
        VALUES (?, ?, ?, ?)
      `).bind(index, `Tail ${index}`, `tail-${index}@example.com`, privateTail).run();
    }

    const source = await loadCanonicalPeopleExport(env.DB, EXPORT_TODAY, 'd1');
    const result = buildCanonicalExportParts(source);

    expect(source.people).toEqual([]);
    expect(source.integrityIssues).toBeGreaterThan(0);
    expect(result).toEqual({
      status: 'repair_required',
      counts: { people: 0, dependents: 0, households: 0, issues: 1 },
    });
    expect(JSON.stringify(result)).not.toContain('csv');
  }, 60_000);
});
