// Reads the migrated D1 schema, so a new table with a campus_id column fails here until
// someone decides whether request databases must be scoped to the campus.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { CAMPUS_SCOPED_TABLES, POSTGRES_ONLY_CAMPUS_SCOPED_TABLES } from '../src/lib/campusScope';

/** Tables that have a campus_id but are read across campuses on purpose. */
const GLOBAL_TABLES: Record<string, string> = {
  campus_memberships: 'Decides which campuses a person may enter, so it is read before a campus is chosen.',
  campus_modules: 'Per-campus module switches, read and written by explicit campus id.',
  campus_settings: 'Reached only through the settings rewrite in campusScope.ts, which adds the campus itself.',
  newcomer_field_i18n: 'Labels of the shared newcomer fields.',
  newcomer_field_option_i18n: 'Labels of the shared newcomer field options.',
  newcomer_field_options: 'Options of the shared newcomer fields.',
  newcomer_fields: 'Every campus uses the same newcomer form; only super admins change it.',
  newcomer_status_i18n: 'Labels of the shared newcomer statuses.',
  newcomer_statuses: 'Every campus uses the same statuses, and the database allows one first status; only super admins change them.',
  person_merge_operations: 'A merge can be global (campus_id is null then) and is run by super admins on the raw database.',
  person_merge_mutation_receipts: 'Evidence for merge operations, global or per campus like the operation.',
  planning_center_connections: 'Super admins and the sync job manage every campus connection on the raw database.',
};

describe('campus scope completeness', () => {
  it('classifies every D1 table that has a campus_id column', async () => {
    const tables = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
    ).all<{ name: string }>();
    const withCampus: string[] = [];
    for (const { name } of tables.results) {
      expect(name).toMatch(/^[a-z_][a-z0-9_]*$/i);
      const columns = await env.DB.prepare(`PRAGMA table_info(${name})`).all<{ name: string }>();
      if (columns.results.some((column) => column.name === 'campus_id')) withCampus.push(name);
    }
    expect(withCampus.length).toBeGreaterThan(100);

    const scoped = new Set<string>(CAMPUS_SCOPED_TABLES);
    // Equality, so an entry that becomes scoped or disappears has to leave GLOBAL_TABLES too.
    expect(withCampus.filter((name) => !scoped.has(name)))
      .toEqual(Object.keys(GLOBAL_TABLES).sort());

    // A table that D1 gains later has to move to D1_CAMPUS_SCOPED_TABLES.
    const onD1 = new Set(tables.results.map(({ name }) => name));
    expect(POSTGRES_ONLY_CAMPUS_SCOPED_TABLES.filter((name) => onD1.has(name))).toEqual([]);
  });
});
