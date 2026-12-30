// Expenses (#117) were on main from 27 to 30 December 2026 and never in a release. Their Postgres migration was
// taken out until the finance update, which brings it back unchanged under the same number, because some databases
// already ran it. Until then nothing else may use that number. This passes with the file absent and with it back.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HELD_SUPABASE_MIGRATIONS } from '../../scripts/setup/checks/database.mjs';

const HELD = '0051_giving_expenses.sql';
const SHA256 = 'edbf5140febc812b4c5200f36eee14c94b53631741f4df2d5f61cf14a02caf2a';

describe('held migration 0051', () => {
  it('is the one the doctor accepts without its file', () => {
    expect(HELD_SUPABASE_MIGRATIONS).toEqual([HELD]);
  });

  it('keeps its number and returns only with its original content', () => {
    const files = readdirSync('migrations-supabase').filter((name) => name.startsWith('0051'));
    expect(files.filter((name) => name !== HELD), '0051 is reserved; use the next free number').toEqual([]);
    for (const name of files) {
      const sql = readFileSync(`migrations-supabase/${name}`, 'utf8').replaceAll('\r\n', '\n');
      expect(createHash('sha256').update(sql).digest('hex'), `${name} differs from the version databases already ran`).toBe(SHA256);
    }
  });
});
