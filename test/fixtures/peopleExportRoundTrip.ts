// One directory, exported and imported back through the real code, for D1 and Postgres.
import { expect } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import type { DbBackend } from '../../src/lib/dbProvider';
import { buildCanonicalExportParts } from '../../src/lib/peopleExport';
import { loadCanonicalPeopleExport } from '../../src/lib/peopleExportDb';
import { parsePeopleImport } from '../../src/lib/peopleImport';
import { commitPeopleImport } from '../../src/lib/peopleImportDb';
import { EXPORT_TODAY } from './peopleExportDb';

const LONGEST_PHONE = `+1 555 010 0199 ${'9'.repeat(24)}`; // 40 characters, the most the import accepts
const LONGEST_NAME = `-${'n'.repeat(79)}`; // 80 characters

/** Invented people whose values start with a character the export protects, or look as if it already had. */
async function seed(db: AppDb): Promise<void> {
  const person = `INSERT INTO people (id, first_name, last_name, display_name, email, phone, active, birthday,
    address, membership_status, joined_on) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 'member', ?)`;
  const member = 'INSERT INTO household_members (household_id, person_id, display_name, role, is_primary) VALUES (?, ?, ?, ?, ?)';
  await db.batch([
    db.prepare(person).bind(901, '@Ada', '-Sample', '=Ada Sample', '+ada@example.test', '+15551234567', '1990-01-02', '-1 Sample Road', '2020-03-04'),
    db.prepare(person).bind(902, 'Ben', 'Sample', "'=Ben", 'ben@example.test', '+1 (555) 010-0102', null, "''+2 Sample Road", null),
    db.prepare(person).bind(903, 'Cora', "'Example", "'Cora Example", 'cora@example.test', LONGEST_PHONE, null, "O'Sample Road", null),
    db.prepare(person).bind(904, 'Dan', 'Example', LONGEST_NAME, 'dan@example.test', '555-0104', null, null, null),
    db.prepare('INSERT INTO households (id, name, address, phone) VALUES (?, ?, ?, ?)')
      .bind(910, '+Sample Household', '=1 Sample Road', '+44 20 7946 0100'),
    db.prepare(member).bind(910, 901, '=Ada Sample', 'adult', 1),
    db.prepare(member).bind(910, 902, "'=Ben", 'adult', 0),
    db.prepare(member).bind(910, null, '@Dependent Sample', 'child', 0),
  ]);
}

async function stored(db: AppDb): Promise<unknown[]> {
  const queries = [
    `SELECT first_name, last_name, display_name, email, phone, active, birthday, address, membership_status, joined_on
      FROM people ORDER BY email`,
    'SELECT name, address, phone FROM households ORDER BY name',
    `SELECT h.name, p.email, CASE WHEN m.person_id IS NULL THEN m.display_name END dependent, m.role, m.is_primary
      FROM household_members m JOIN households h ON h.id = m.household_id LEFT JOIN people p ON p.id = m.person_id
      ORDER BY m.role, p.email, m.display_name`,
  ];
  return Promise.all(queries.map(async (sql) => (await db.prepare(sql).all()).results));
}

/** The parts as downloaded, plus what is stored before the export and after importing them into an empty site. */
export async function exportAndImportBack(db: AppDb, backend: DbBackend, empty: () => Promise<void>) {
  await empty();
  await seed(db);
  const before = await stored(db);
  const exported = buildCanonicalExportParts(await loadCanonicalPeopleExport(db, EXPORT_TODAY, backend));
  if (exported.status !== 'success') throw new Error(`export failed: ${JSON.stringify(exported)}`);
  await empty();
  for (const part of exported.parts) {
    const parsed = parsePeopleImport(new TextEncoder().encode(part.csv), { today: EXPORT_TODAY });
    expect(parsed.errors).toEqual([]);
    await commitPeopleImport(db, backend, parsed);
  }
  const again = buildCanonicalExportParts(await loadCanonicalPeopleExport(db, EXPORT_TODAY, backend));
  return { before, after: await stored(db), parts: exported.parts, again };
}

export async function expectRoundTrip(db: AppDb, backend: DbBackend, empty: () => Promise<void>): Promise<void> {
  const { before, after, parts, again } = await exportAndImportBack(db, backend, empty);
  expect(before).toHaveLength(3);
  expect(before[0]).toHaveLength(4);
  expect(after).toEqual(before);
  expect(again).toEqual({ status: 'success', parts });
  // The protection itself stays: no cell of the file starts with a formula character.
  for (const part of parts) {
    expect(part.csv).not.toMatch(/(?:^|[,\n])"?[=+\-@\t]/);
    expect(part.csv).toContain("'=Ada Sample");
  }
}
