// Shape of the migration that closes the app schema to Supabase's browser roles.
// test/pg/browserRoleAccess.test.ts proves the result against a real database.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const migration = readFileSync('migrations-supabase/0050_rls_all_tables.sql', 'utf8');
const statements = migration.replace(/^\s*--.*$/gm, '');

describe('Supabase server-only boundary migration', () => {
  it('enables RLS without browser policies or FORCE, so only the owner connection has access', () => {
    expect(statements).toMatch(/ALTER TABLE %I ENABLE ROW LEVEL SECURITY/);
    expect(statements).not.toMatch(/\bCREATE\s+POLICY\b/i);
    expect(statements).not.toMatch(/\bFORCE\b/i);
  });

  it('revokes only from the browser roles, and only when they exist', () => {
    expect(statements).toMatch(/FROM pg_roles WHERE rolname IN \('anon', 'authenticated'\)/);
    expect(statements).toMatch(/REVOKE ALL ON TABLE %I FROM %I/);
    expect(statements).toMatch(/REVOKE ALL ON SEQUENCE %s FROM %I/);
    expect(statements).not.toMatch(/service_role|\bPUBLIC\b|DEFAULT PRIVILEGES/i);
  });

  it('names its tables one by one, each once, instead of sweeping the whole schema', () => {
    const list = statements.match(/app_tables text\[\] := ARRAY\[([\s\S]*?)\];/)?.[1] ?? '';
    const tables = [...list.matchAll(/'([a-z0-9_]+)'/g)].map((match) => match[1]);
    expect(tables.length).toBeGreaterThan(200);
    expect(new Set(tables).size).toBe(tables.length);
    expect(tables).toEqual(expect.arrayContaining(['people', 'gifts', 'registrations', 'tokens', 'pledges']));
    expect(statements).not.toMatch(/pg_tables|information_schema/i);
  });
});
