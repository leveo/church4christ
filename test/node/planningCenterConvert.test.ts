import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { csvCell } from '../../src/lib/csv';
import { buildCanonicalExportParts } from '../../src/lib/peopleExport';
import { parseUtf8Csv } from '../../src/lib/csvParse';
import { PEOPLE_IMPORT_HEADERS, PEOPLE_IMPORT_LIMITS, parsePeopleImport } from '../../src/lib/peopleImport';
import { MEMBERSHIP_STATUSES } from '../../src/lib/validate';
import { loadImportContract } from '../../scripts/planning-center/contract.mjs';
import { DEFAULT_MEMBERSHIP_MAP, convertExport, membershipMap } from '../../scripts/planning-center/convert.mjs';
import { readExport } from '../../scripts/planning-center/pages.mjs';

// Every record below is invented: example.com addresses and 555-01xx phone numbers.

type Json = Record<string, any>;
interface PersonSpec {
  id: number;
  first?: string | null;
  last?: string | null;
  emails?: (string | { address: string | null; primary?: boolean; blocked?: boolean })[];
  phones?: Json[];
  addresses?: Json[];
  attributes?: Json;
  /** Absent: the response does not mention a campus. Named: primary_campus was requested in include. */
  campus?: number | { id: number; name: string } | null;
}
interface HouseholdSpec {
  id: number;
  name?: string | null;
  primary?: number | null;
  people: number[];
  names?: Record<number, string>;
}

let contract: any;
beforeAll(async () => { contract = await loadImportContract(); });

function personRecord(spec: PersonSpec): { record: Json; included: Json[] } {
  const included: Json[] = [];
  const link = (type: string, base: number, items: Json[]) => ({
    data: items.map((attributes, index) => {
      const id = String(spec.id * 100 + base + index);
      included.push({ type, id, attributes });
      return { type, id };
    }),
  });
  const emails = (spec.emails ?? [`person${spec.id}@example.com`])
    .map((email) => (typeof email === 'string' ? { address: email, primary: false, blocked: false } : email));
  const campus = typeof spec.campus === 'number' ? { type: 'PrimaryCampus', id: String(spec.campus) }
    : spec.campus ? { type: 'Campus', id: String(spec.campus.id) } : null;
  if (spec.campus && typeof spec.campus === 'object') included.push({ ...campus, attributes: { name: spec.campus.name } });
  return {
    record: {
      type: 'Person',
      id: String(spec.id),
      attributes: {
        first_name: spec.first === undefined ? `Person${spec.id}` : spec.first,
        last_name: spec.last === undefined ? 'Example' : spec.last,
        nickname: null,
        birthdate: null,
        child: false,
        membership: 'Member',
        status: 'active',
        created_at: '2020-01-01T00:00:00Z',
        updated_at: '2026-06-01T00:00:00Z',
        ...spec.attributes,
      },
      relationships: {
        emails: link('Email', 10, emails),
        phone_numbers: link('PhoneNumber', 20, spec.phones ?? []),
        addresses: link('Address', 30, spec.addresses ?? []),
        ...(spec.campus === undefined ? {} : { primary_campus: { data: campus } }),
      },
    },
    included,
  };
}

const page = (data: Json[], included: Json[], total: number, more: boolean): Json => ({
  data,
  included,
  meta: { total_count: total, count: data.length },
  next_page_token: more ? 'opaque' : null,
  has_more: more,
});

function pagesOf(records: { record: Json; included: Json[] }[], size = 100): Json[] {
  if (records.length === 0) return [page([], [], 0, false)];
  const pages: Json[] = [];
  for (let start = 0; start < records.length; start += size) {
    const slice = records.slice(start, start + size);
    pages.push(page(slice.map((item) => item.record), slice.flatMap((item) => item.included), records.length, start + size < records.length));
  }
  return pages;
}

const peoplePages = (specs: PersonSpec[], size?: number) => pagesOf(specs.map(personRecord), size);
const householdPages = (specs: HouseholdSpec[], size?: number) => pagesOf(specs.map((spec) => ({
  record: {
    type: 'Household',
    id: String(spec.id),
    attributes: {
      name: spec.name === undefined ? `Household ${spec.id}` : spec.name,
      member_count: spec.people.length,
      primary_contact_id: spec.primary === null ? null : String(spec.primary ?? spec.people[0]),
      updated_at: '2026-06-01T00:00:00Z',
    },
    relationships: { people: { data: spec.people.map((id) => ({ type: 'Person', id: String(id) })) } },
  },
  included: spec.people.map((id) => ({ type: 'Person', id: String(id), attributes: { name: spec.names?.[id] ?? `Person${id} Example` } })),
})), size);

const asFiles = (pages: Json[]) => pages.map((value, index) => ({ name: `page-${index}.json`, text: JSON.stringify(value) }));
const read = (pages: Json[]) => readExport(asFiles(pages));

function convert(people: PersonSpec[], households: HouseholdSpec[] = [], options: Json = {}) {
  const result = convertExport(read([...peoplePages(people), ...householdPages(households)]), contract, options);
  const models = result.files.map((file: { text: string }) => {
    // The application's validator, imported directly, must accept every file without an error.
    const bytes = new TextEncoder().encode(file.text);
    const parsed = parsePeopleImport(bytes, { today: result.report.as_of });
    expect(parsed.errors).toEqual([]);
    expect(bytes.byteLength).toBeLessThanOrEqual(PEOPLE_IMPORT_LIMITS.maxBytes);
    return parsed.model!;
  });
  const skipped = csvRows(result.skippedCsv);
  return { ...result, models, skipped, people: models.flatMap((model) => model.people), dependents: models.flatMap((model) => model.dependents) };
}

function csvRows(text: string): Record<string, string>[] {
  const parsed = parseUtf8Csv(new TextEncoder().encode(text), { maxBytes: 1e8, maxRows: 1e6, maxColumns: 50, maxCellChars: 1e6 });
  if (!parsed.ok) throw new Error(parsed.code);
  const [headers, ...rows] = parsed.rows;
  return rows.map((row) => Object.fromEntries(headers.map((header, index) => [header, row[index]])));
}

const range = (from: number, count: number) => Array.from({ length: count }, (_, index) => from + index);

describe('Planning Center conversion: contract with the People import', () => {
  it('uses the application header, limits, and membership statuses', () => {
    expect(contract.PEOPLE_IMPORT_HEADERS).toEqual(PEOPLE_IMPORT_HEADERS);
    expect(contract.PEOPLE_IMPORT_LIMITS).toEqual(PEOPLE_IMPORT_LIMITS);
    expect(PEOPLE_IMPORT_LIMITS).toMatchObject({ maxBytes: 262_144, maxDataRows: 200, maxHouseholds: 100, maxCellChars: 5_000, maxColumns: 18 });
    const [file] = convert([{ id: 1 }]).files;
    expect(file.text.split('\r\n')[0]).toBe(PEOPLE_IMPORT_HEADERS.join(','));
    for (const status of Object.values(DEFAULT_MEMBERSHIP_MAP)) expect(MEMBERSHIP_STATUSES).toContain(status);
  });
});

describe('Planning Center conversion: field mapping', () => {
  it('carries every field the import can hold and leaves joined_on and language blank', () => {
    const { people } = convert([{
      id: 1001,
      first: 'Ada',
      last: 'Example 示例',
      emails: ['ADA@Example.com'],
      phones: [{ international: '+1 202-555-0100', e164: '+12025550100', national: '(202) 555-0100', primary: true }],
      addresses: [{ street_line_1: '1 Example St', street_line_2: 'Unit 2', city: 'Springfield', state: 'TX', zip: '75000', country_name: 'United States', primary: true }],
      attributes: { nickname: 'Addie', birthdate: '1990-01-31', membership: ' regular  ATTENDER ', status: 'inactive' },
    }]);
    expect(people).toEqual([expect.objectContaining({
      displayName: 'Ada Example 示例',
      firstName: 'Ada',
      lastName: 'Example 示例',
      email: 'ada@example.com',
      phone: '+1 202-555-0100',
      address: '1 Example St, Unit 2, Springfield, TX 75000, United States',
      birthday: '1990-01-31',
      membershipStatus: 'regular',
      active: false,
      joinedOn: null,
      language: null,
      household: null,
    })]);
  });

  it('uses the primary contact detail, else the first', () => {
    const { people, report } = convert([
      { id: 1, emails: ['old@example.com', { address: 'main@example.com', primary: true }], phones: [{ national: '(202) 555-0101' }, { national: '(202) 555-0102', primary: true }] },
      { id: 2, emails: ['first@example.com', 'second@example.com'], phones: [{ number: '555-0103' }, { number: '555-0104' }] },
    ]);
    expect(people.map((person) => [person.email, person.phone])).toEqual([
      ['main@example.com', '(202) 555-0102'],
      ['first@example.com', '555-0103'],
    ]);
    expect(report.notices.additional_contact_details_not_carried).toBe(2);
  });

  it('keeps non-Latin and mixed-script names, quotes, and line breaks safe', () => {
    const { people, dependents } = convert([
      { id: 1, first: '小明', last: '王' },
      { id: 2, first: 'José "Pepe", Jr.', last: 'Ejemplo\r\nUno' },
      { id: 3, first: '민준', last: null },
      { id: 4, first: 'Grace 恩典', last: '陳', attributes: { child: true } },
    ], [{ id: 9, name: '王 Family', people: [1, 4] }]);
    expect(people.map((person) => person.displayName)).toEqual(['小明 王', 'José "Pepe", Jr. Ejemplo Uno', '민준']);
    expect(people[0].household?.name).toBe('王 Family');
    expect(dependents[0].displayName).toBe('Grace 恩典 陳');
  });

  it('neutralizes spreadsheet formulas in the file, and the import stores the original text', () => {
    const { people, files, skippedCsv } = convert([
      { id: 1, first: '=HYPERLINK(1)', last: 'Example', phones: [{ international: '+1 202-555-0105' }] },
      { id: 2, first: '@Example', emails: [] },
      { id: 3, first: "'=Quoted" },
    ]);
    const [row, quoted] = csvRows(files[0].text);
    expect(row).toMatchObject({ display_name: "'=HYPERLINK(1) Example", first_name: "'=HYPERLINK(1)", phone: '+1 202-555-0105' });
    expect(quoted.display_name).toBe("''=Quoted Example");
    expect(people[0]).toMatchObject({ displayName: '=HYPERLINK(1) Example', firstName: '=HYPERLINK(1)', phone: '+1 202-555-0105' });
    expect(people[1].displayName).toBe("'=Quoted Example");
    expect(skippedCsv).toContain(csvCell('@Example Example'));
  });

  it('keeps every address the import accepts, and protects it in the file', () => {
    const addresses = ['+tag@example.test', '=1+1@example.test', '-dash@example.test', "'+quoted@example.test", "o'hara@example.test"];
    const { people, files, report } = convert(addresses.map((email, index) => ({ id: index + 1, emails: [email] })));
    expect(people.map((person) => person.email)).toEqual(addresses);
    expect(report.skipped.people).toEqual({});
    expect(csvRows(files[0].text).map((row) => row.email)).toEqual([
      "'+tag@example.test", "'=1+1@example.test", "'-dash@example.test", "''+quoted@example.test", "o'hara@example.test",
    ]);
    // A leading @ is no exception of the converter: the import refuses such an address too.
    const refused = files[0].text.replace("'+tag@example.test", "'@tag@example.test");
    expect(parsePeopleImport(new TextEncoder().encode(refused), { today: report.as_of }).errors)
      .toEqual([expect.objectContaining({ code: 'invalid_email', field: 'email' })]);
  });

  it('decides adult or child from the flag, and from the birthday only when the flag is blank', () => {
    const born = (birthdate: string | null, child: boolean | null) => ({ birthdate, child });
    const { people, dependents, report } = convert([
      { id: 1, attributes: born('2008-06-01', null) }, // 18 on the export date
      { id: 2, attributes: born('2008-06-02', null) }, // one day short of 18
      { id: 3, attributes: born(null, null) },
      { id: 4, attributes: born('2015-01-01', false) },
      { id: 5, attributes: born('1980-01-01', true) },
    ], [{ id: 9, people: [1, 2, 3, 4, 5] }]);
    expect(people.map((person) => person.email)).toEqual(['person1@example.com', 'person3@example.com', 'person4@example.com']);
    expect(dependents.map((dependent) => dependent.displayName)).toEqual(['Person2 Example', 'Person5 Example']);
    expect(report.as_of).toBe('2026-06-01');
    expect(report.notices).toMatchObject({
      child_flag_blank: 3, marked_adult_but_under_18: 1, marked_child_but_18_or_older: 1, child_details_not_carried: 2,
    });
  });
});

describe('Planning Center conversion: membership', () => {
  const source: PersonSpec[] = [
    { id: 1, attributes: { membership: 'Member' } },
    { id: 2, attributes: { membership: 'Example Church Member' } },
    { id: 3, attributes: { membership: 'Example Church Member' } },
    { id: 4, attributes: { membership: '__proto__' } },
    { id: 5, attributes: { membership: null } },
  ];

  it('leaves unknown wording blank and lists it with its count', () => {
    const { people, report, files } = convert(source);
    expect(report.membership).toEqual({
      mapped: { member: 1 },
      blank: 1,
      unmapped: [{ value: 'Example Church Member', count: 2 }, { value: '__proto__', count: 1 }],
    });
    expect(csvRows(files[0].text).map((row) => row.membership_status)).toEqual(['member', '', '', '', '']);
    expect(people[1].membershipStatus).toBe('visitor');
  });

  it('maps the standard wordings, in any case, without an operator map', () => {
    const { people, report } = convert(['Member', 'attender', 'Regular Attender', 'Visitor', 'Inactive']
      .map((membership, index) => ({ id: index + 1, attributes: { membership } })));
    expect(people.map((person) => person.membershipStatus)).toEqual(['member', 'regular', 'regular', 'visitor', 'inactive']);
    expect(report.membership.unmapped).toEqual([]);
  });

  it('applies an operator map and refuses an unusable one', () => {
    const { people, report } = convert(source, [], { membership: membershipMap({ 'example church  member': 'member' }, MEMBERSHIP_STATUSES) });
    expect(people.map((person) => person.membershipStatus).slice(0, 3)).toEqual(['member', 'member', 'member']);
    expect(report.membership.unmapped).toEqual([{ value: '__proto__', count: 1 }]);
    expect(() => membershipMap({ Elder: 'elder' }, MEMBERSHIP_STATUSES)).toThrow(/one of: visitor/);
    expect(() => membershipMap({ ' ': 'member' }, MEMBERSHIP_STATUSES)).toThrow(/source value/);
    expect(() => membershipMap({ Elder: 'member', elder: 'regular' }, MEMBERSHIP_STATUSES)).toThrow(/two different/);
    expect(() => membershipMap(['Elder'], MEMBERSHIP_STATUSES)).toThrow(/JSON object/);
  });
});

describe('Planning Center conversion: skipped records', () => {
  it('gives each person who cannot be imported one reason and loses nobody', () => {
    const { report, skipped, people, dependents } = convert([
      { id: 1 },
      { id: 2, emails: [] },
      { id: 3, emails: [{ address: ' ' }] },
      { id: 4, emails: ['not-an-email'] },
      { id: 5, emails: ['dot@example.com.'] }, // accepted by the file check, refused at commit
      { id: 6, emails: ['@person6@example.com'] }, // no email rule accepts a leading @
      { id: 7, emails: ['PERSON1@example.com'] },
      { id: 8, first: null, last: ' ' },
      { id: 9, first: 'x'.repeat(81) },
      { id: 10, phones: [{ number: '5'.repeat(41) }] },
      { id: 11, attributes: { birthdate: '1990-02-30' } },
      { id: 12, attributes: { birthdate: '2026-06-02' } },
      { id: 13, emails: ['known@example.com'] },
      { id: 20, attributes: { child: true } },
      { id: 21, attributes: { child: true } },
      { id: 22, first: 'Kid', attributes: { child: true } },
      { id: 23, first: 'KID', attributes: { child: true } },
      { id: 24, first: null, last: null, attributes: { child: true } },
      { id: 25, first: 'y'.repeat(81), attributes: { child: true } },
      { id: 26, first: 'z'.repeat(300_000) },
    ], [
      { id: 100, people: [1, 22, 23, 24, 25] },
      { id: 101, people: [2, 21] },
    ], { existingEmails: new Set(['known@example.com']) });

    expect(Object.fromEntries(skipped.filter((row) => row.record_type === 'person').map((row) => [row.planning_center_id, row.reason]))).toEqual({
      2: 'email_missing', 3: 'email_missing', 4: 'email_invalid', 5: 'email_invalid', 6: 'email_invalid',
      7: 'duplicate_email', 8: 'name_missing', 9: 'value_too_long', 10: 'value_too_long',
      11: 'birthday_invalid', 12: 'birthday_in_future', 13: 'already_in_church4christ',
      20: 'child_without_household', 21: 'household_without_eligible_adult',
      23: 'duplicate_child_name', 24: 'name_missing', 25: 'value_too_long', 26: 'value_too_long',
    });
    expect(report.skipped.people).toEqual({
      already_in_church4christ: 1, birthday_in_future: 1, birthday_invalid: 1, child_without_household: 1,
      duplicate_child_name: 1, duplicate_email: 1, email_invalid: 3, email_missing: 2,
      household_without_eligible_adult: 1, name_missing: 2, value_too_long: 4,
    });
    expect(report.skipped.households).toEqual({ household_without_eligible_adult: 1 });
    expect(skipped.find((row) => row.planning_center_id === '10')?.field).toBe('phone');
    expect(people.length + dependents.length + Object.values(report.skipped.people as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(20);
  });

  it('accepts values exactly at the import limits', () => {
    const { people } = convert([{
      id: 1,
      first: '名'.repeat(80),
      last: null,
      phones: [{ number: '5'.repeat(40) }],
      addresses: [{ street_line_1: 'a'.repeat(200), city: null, state: null, zip: null }],
    }]);
    expect(people[0].displayName).toHaveLength(80);
  });

  it('keeps the active record, then the primary contact, when people share an email', () => {
    const shared = ['family@example.com'];
    const { people } = convert([
      { id: 1, emails: shared, attributes: { status: 'inactive' } },
      { id: 2, emails: shared },
      { id: 3, emails: shared },
    ], [{ id: 9, primary: 3, people: [2, 3] }]);
    expect(people.map((person) => person.displayName)).toEqual(['Person3 Example']);
  });
});

describe('Planning Center conversion: households', () => {
  it('replaces an ineligible primary contact with an eligible adult and says so', () => {
    const { models, report } = convert([
      { id: 1, emails: [] },
      { id: 2, attributes: { status: 'inactive' } },
      { id: 3 },
    ], [{ id: 9, primary: 1, people: [1, 2, 3] }]);
    expect(models[0].households[0].primaryEmail).toBe('person3@example.com');
    expect(report.notices.primary_contact_replaced).toBe(1);
  });

  it('puts a person in one household and records the other link', () => {
    const { people, dependents, report, skipped } = convert([
      { id: 1 }, { id: 2 }, { id: 3 }, { id: 4, attributes: { child: true } },
    ], [
      { id: 10, primary: 1, people: [1, 2, 4] },
      { id: 11, primary: 2, people: [2, 4] },
      { id: 12, primary: 3, people: [3] },
    ]);
    const keys = Object.fromEntries(people.map((person) => [person.email, person.household?.key]));
    expect(keys).toEqual({ 'person1@example.com': 'pc-10', 'person2@example.com': 'pc-11', 'person3@example.com': 'pc-12' });
    expect(dependents.map((dependent) => dependent.household.key)).toEqual(['pc-10']);
    expect(report.skipped.household_links).toEqual({ additional_household: 2 });
    expect(skipped.map((row) => [row.planning_center_id, row.planning_center_household_id])).toEqual([['2', '10'], ['4', '11']]);
  });

  it('moves a child to another household when the first has no eligible adult', () => {
    const { dependents } = convert([
      { id: 1, emails: [] }, { id: 2 }, { id: 3, attributes: { child: true } },
    ], [{ id: 10, people: [1, 3] }, { id: 11, people: [2, 3] }]);
    expect(dependents.map((dependent) => dependent.household.key)).toEqual(['pc-11']);
  });

  it('imports adults alone when their household cannot be created', () => {
    const { people, report } = convert([
      { id: 1 }, { id: 2 }, { id: 3, attributes: { child: true } }, { id: 4 },
    ], [
      { id: 10, name: 'x'.repeat(81), people: [1] },
      { id: 11, name: null, people: [2, 3] },
      { id: 12, primary: null, people: [] },
      { id: 13, people: [4, 999] },
    ]);
    expect(people.map((person) => person.household?.key ?? null)).toEqual(['pc-13', null, null]);
    expect(report.skipped).toEqual({
      people: { household_name_missing: 1 },
      households: { household_empty: 1, household_name_missing: 1, value_too_long: 1 },
      household_links: { household_not_imported: 2, person_not_in_export: 1 },
    });
  });

  it('never recreates the household of someone who is already in Church4Christ', () => {
    const { people, report } = convert([
      { id: 1 }, { id: 2 }, { id: 3, attributes: { child: true } },
    ], [{ id: 10, people: [1, 2, 3] }], { existingEmails: new Set(['person1@example.com']) });
    expect(people.map((person) => [person.email, person.household])).toEqual([['person2@example.com', null]]);
    expect(report.skipped.people).toEqual({ already_in_church4christ: 1, household_member_already_exists: 1 });
  });

  it('does not split a household that is larger than one file', () => {
    const { report, people } = convert([
      { id: 1 }, ...range(2, 200).map((id) => ({ id, attributes: { child: true } })),
    ], [{ id: 10, people: range(1, 201) }]);
    expect(report.skipped.people).toEqual({ household_too_large: 200 });
    expect(report.skipped.households).toEqual({ household_too_large: 1 });
    expect(people).toHaveLength(1);
  });
});

describe('Planning Center conversion: campuses', () => {
  const north = { id: 501, name: 'North 北' };
  const south = { id: 502, name: 'South' };
  const people: PersonSpec[] = [
    { id: 1, campus: north },
    { id: 2, campus: south },
    { id: 3, campus: null, attributes: { child: true } },
    { id: 4, campus: south },
    { id: 5, campus: null },
    { id: 6, campus: north },
    { id: 7, campus: null },
    { id: 8, campus: south, attributes: { child: true } },
    { id: 9, campus: null, emails: [] },
  ];
  const households: HouseholdSpec[] = [
    { id: 10, primary: 1, people: [1, 2, 3] },
    { id: 11, primary: 7, people: [7, 8] },
  ];
  const emails = (result: { people: { email: string }[] }) => result.people.map((person) => person.email.split('@')[0]);

  it('reports every campus, and says when one import would merge several', () => {
    const { report, people: all } = convert(people, households);
    expect(all).toHaveLength(6);
    expect(report.campuses).toEqual({
      selected: null,
      left_out: { people: 0, dependents: 0, households: 0 },
      read: [
        { id: '501', name: 'North 北', people: 2 },
        { id: '502', name: 'South', people: 3 },
        { id: 'none', name: null, people: 4 },
      ],
    });
    expect(report.notices.campus_not_carried).toBe(5);
    const single = convert([{ id: 1, campus: 501 }, { id: 2, campus: null }]).report;
    expect(single.notices).not.toHaveProperty('campus_not_carried');
    expect(single.campuses.read).toEqual([{ id: '501', name: null, people: 1 }, { id: 'none', name: null, people: 1 }]);
  });

  it('keeps a household together in the campus of its primary contact, else of a member who has one', () => {
    const inNorth = convert(people, households, { campuses: ['501'] });
    expect(emails(inNorth)).toEqual(['person1', 'person2', 'person6']);
    expect(inNorth.dependents.map((child) => child.displayName)).toEqual(['Person3 Example']);
    expect(inNorth.report.notices).toMatchObject({ household_campus_used: 1 });
    expect(inNorth.report.ready).toMatchObject({ people: 3, dependents: 1, households: 1 });
    expect(inNorth.report.campuses).toMatchObject({ selected: ['501'], left_out: { people: 3, dependents: 1, households: 1 } });
    const inSouth = convert(people, households, { campuses: ['502'] });
    expect(emails(inSouth)).toEqual(['person7', 'person4']);
    expect(inSouth.dependents.map((child) => child.displayName)).toEqual(['Person8 Example']);
  });

  it('puts everyone in exactly one campus run', () => {
    const everyone = convert(people, households);
    const runs = ['501', '502', 'none'].map((campus) => convert(people, households, { campuses: [campus] }));
    expect(runs.flatMap(emails).sort()).toEqual(emails(everyone).sort());
    expect(runs.flatMap((run) => run.dependents).length).toBe(everyone.dependents.length);
    for (const run of runs) expect(run.report.skipped).toEqual(everyone.report.skipped);
    expect(emails(convert(people, households, { campuses: ['502', 'none'] }))).toEqual(['person7', 'person4', 'person5']);
  });

  it('refuses a campus nobody has, pages without campuses, and a link to something else', () => {
    expect(() => convert(people, households, { campuses: ['999'] })).toThrow(/primary campus 999/);
    expect(() => convert([{ id: 1 }], [], { campuses: ['none'] })).toThrow(/do not say which campus/);
    const [body] = peoplePages([{ id: 1, campus: 501 }]);
    body.data[0].relationships.primary_campus.data.type = 'School';
    expect(() => read([body, ...householdPages([])])).toThrow(/does not point to a campus/);
  });
});

describe('Planning Center conversion: file boundaries', () => {
  it('starts a new file at the 201st row', () => {
    expect(convert(range(1, 200).map((id) => ({ id }))).models.map((model) => model.summary.dataRows)).toEqual([200]);
    const { files, models } = convert(range(1, 201).map((id) => ({ id })));
    expect(models.map((model) => model.summary.dataRows)).toEqual([200, 1]);
    expect(files.map((file: { name: string }) => file.name)).toEqual(['people-001.csv', 'people-002.csv']);
  });

  it('starts a new file at the 101st household', () => {
    const { models } = convert(range(1, 101).map((id) => ({ id })), range(1, 101).map((id) => ({ id, people: [id] })));
    expect(models.map((model) => model.summary.households)).toEqual([100, 1]);
  });

  it('moves a household that would straddle the row limit into the next file whole', () => {
    const households = range(0, 67).map((index) => ({ id: index + 1, people: [index * 3 + 1, index * 3 + 2, index * 3 + 3] }));
    const { models } = convert(range(1, 201).map((id) => ({ id })), households);
    expect(models.map((model) => model.summary.dataRows)).toEqual([198, 3]);
    expect(models.flatMap((model) => model.households.map((household) => household.people.length))).toEqual(Array(67).fill(3));
  });

  it('starts a new file before the byte limit', () => {
    const wide = '名'.repeat(80);
    const specs = range(1, 200).map((id) => ({
      id, first: wide, last: null, emails: [`${'a'.repeat(200)}${id}@example.com`],
      addresses: [{ street_line_1: '街'.repeat(200), city: null, state: null, zip: null }],
    }));
    const { files, models } = convert(specs);
    expect(models).toHaveLength(2);
    expect(files[0].bytes + files[1].bytes / files[1].rows).toBeGreaterThan(PEOPLE_IMPORT_LIMITS.maxBytes);
    expect(files.every((file: any) => file.bytes === Buffer.byteLength(file.text))).toBe(true);
  });

  it('honours a smaller row target without splitting a household', () => {
    const { models } = convert(range(1, 8).map((id) => ({ id })), [{ id: 1, people: [1, 2, 3, 4] }], { maxRows: 3 });
    expect(models.map((model) => model.summary.dataRows)).toEqual([4, 3, 1]);
  });

  it('gives the same bytes for any page order, page size, record order, or key order', () => {
    const people = range(1, 30).map((id) => ({ id, attributes: { child: id % 5 === 0, membership: `Level ${id % 3}` } }));
    const households = range(1, 6).map((id) => ({ id, people: [id * 5 - 1, id * 5, 1] }));
    const reference = convertExport(read([...peoplePages(people), ...householdPages(households)]), contract);
    const reverseKeys = (value: any): any => (Array.isArray(value) ? value.map(reverseKeys)
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverseKeys(item)])) : value);
    const shuffled = [...householdPages([...households].reverse(), 4), ...peoplePages([...people].reverse(), 7)].reverse().map(reverseKeys);
    const other = convertExport(read(shuffled), contract);
    expect(other.files).toEqual(reference.files);
    expect(other.skippedCsv).toBe(reference.skippedCsv);
    const withoutPages = ({ read: { people_pages: _people, household_pages: _households, ...rest }, ...report }: any) => ({ ...report, rest });
    expect(withoutPages(other.report)).toEqual(withoutPages(reference.report));
  });

  it('converts a large directory in linear passes', () => {
    const people = range(1, 6_000).map((id) => ({ id, attributes: { child: id % 4 === 0 } }));
    const households = range(0, 1_500).map((index) => ({ id: index + 1, people: range(index * 4 + 1, 4) }));
    const { models, report } = convert(people, households);
    expect(report.ready).toMatchObject({ people: 4_500, dependents: 1_500, households: 1_500 });
    expect(models.reduce((total, model) => total + model.summary.dataRows, 0)).toBe(6_000);
  }, 60_000);
});

describe('Planning Center conversion: input checks', () => {
  const none = householdPages([]);
  const valid = () => peoplePages([{ id: 1, first: 'Secretname' }, { id: 2 }]);
  const broken = (change: (body: Json) => void) => {
    const [body] = valid();
    change(body);
    return () => read([body, ...none]);
  };

  it.each<[string, (body: Json) => void, RegExp]>([
    ['missing data', (body) => { delete body.data; }, /"data" is missing/],
    ['missing total', (body) => { delete body.meta.total_count; }, /total_count/],
    ['missing has_more', (body) => { delete body.has_more; }, /has_more/],
    ['a short page', (body) => { body.data.pop(); }, /record count does not match/],
    ['another record type', (body) => { body.data[0].type = 'Donation'; }, /neither a Person nor a Household/],
    ['mixed record types', (body) => { body.data[1].type = 'Household'; }, /mixes people and households/],
    ['a missing attribute', (body) => { delete body.data[0].attributes.membership; }, /record 1: attribute "membership" is missing/],
    ['a missing child flag', (body) => { delete body.data[0].attributes.child; }, /attribute "child" is missing/],
    ['a changed attribute type', (body) => { body.data[0].attributes.first_name = { text: 'Secretname' }; }, /"first_name" is not text/],
    ['an unknown status', (body) => { body.data[0].attributes.status = 'Secretname'; }, /neither active nor inactive/],
    ['a missing include', (body) => { delete body.data[0].relationships.emails; }, /relationship "emails" is missing/],
    ['a dangling include', (body) => { body.included = []; }, /missing from "included"/],
    ['a bad id', (body) => { body.data[0].id = 'Secretname'; }, /not a decimal string/],
  ])('stops on %s without quoting personal data', (_label, change, message) => {
    expect(broken(change)).toThrow(message);
    try { broken(change)(); } catch (error) { expect(String(error)).not.toContain('Secretname'); }
  });

  it('stops on invalid JSON without echoing the engine message', () => {
    expect(() => readExport([{ name: 'page.json', text: '{"data": Secretname' }])).toThrow(/^page\.json: the file is not valid JSON\. Save the complete tool response again\.$/);
  });

  it('stops when a page is missing at the start, middle, or end of a run', () => {
    const pages = peoplePages(range(1, 5).map((id) => ({ id })), 2);
    for (const missing of [0, 1, 2]) {
      expect(() => read([...pages.filter((_, index) => index !== missing), ...none])).toThrow(missing === 2 ? /last page is missing/ : /reported 5 records but 3 are present/);
    }
    expect(() => read(pages)).toThrow(/No household pages/);
    expect(() => read(none)).toThrow(/No people pages/);
    const households = householdPages(range(1, 3).map((id) => ({ id, people: [id] })), 2);
    expect(() => read([...pages, households[1]])).toThrow(/households: Planning Center reported 3 records but 1 are present/);
  });

  it('accepts separate active and inactive runs and checks each one', () => {
    const active = peoplePages(range(1, 4).map((id) => ({ id })), 2);
    const inactive = peoplePages(range(11, 4).map((id) => ({ id, attributes: { status: 'inactive' } })), 2);
    expect(read([...active, ...inactive, ...none]).people).toHaveLength(8);
    expect(() => read([...active, inactive[1], ...none])).toThrow(/inactive people: Planning Center reported 4 records but 2/);
    // Equal totals with one last page look like a single run, which then holds too many people.
    expect(() => read([...active, inactive[0], ...none])).toThrow(/reported 4 records but 6 are present/);
  });

  it('tolerates a repeated page, a trailing empty page, and an MCP envelope', () => {
    const pages = peoplePages(range(1, 4).map((id) => ({ id })), 2);
    pages[1].has_more = true;
    const trailing = page([], [], 4, false);
    const wrapped = [{ type: 'text', text: JSON.stringify(pages[1]) }] as unknown as Json;
    const source = read([pages[0], pages[0], wrapped, trailing, ...none]);
    expect(convertExport(source, contract).report.notices).toMatchObject({ no_households_read: 1, repeated_pages_ignored: 1 });
    expect(source.people).toHaveLength(4);
    expect(source.repeatedPages).toBe(1);
  });

  it('keeps the newest copy of a record that moved between pages, and stops when it cannot tell', () => {
    const moved = (updated: string, first: string) => personRecord({ id: 1, first, attributes: { updated_at: updated } });
    const pages = (updated: string) => [
      page([moved('2026-06-01T00:00:00Z', 'Old').record, personRecord({ id: 2 }).record],
        [...moved('2026-06-01T00:00:00Z', 'Old').included, ...personRecord({ id: 2 }).included], 2, true),
      page([moved(updated, 'New').record], moved(updated, 'New').included, 2, false),
      ...none,
    ];
    expect(read(pages('2026-06-02T00:00:00Z')).people[0].firstName).toBe('New');
    expect(() => read(pages('2026-06-01T00:00:00Z'))).toThrow(/twice with different content/);
  });

  it('needs a date from the export or from the operator', () => {
    const source = read([...peoplePages([{ id: 1, attributes: { created_at: null, updated_at: null } }]), ...none]);
    expect(() => convertExport(source, contract)).toThrow(/--as-of/);
    expect(convertExport(source, contract, { asOf: '2026-06-01' }).report.as_of).toBe('2026-06-01');
  });
});

describe('Planning Center conversion: command', () => {
  const script = join(process.cwd(), 'scripts/planning-center/index.mjs');
  const roots: string[] = [];
  afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

  function workspace(pages: Json[]) {
    const root = mkdtempSync(join(tmpdir(), 'c4c-pc-'));
    roots.push(root);
    const raw = join(root, 'raw');
    mkdirSync(raw);
    for (const file of asFiles(pages)) writeFileSync(join(raw, file.name), file.text);
    return { root, raw, out: join(root, 'out') };
  }
  const command = (cwd: string, ...args: string[]) => {
    const result = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const contents = (directory: string) => Object.fromEntries(readdirSync(directory).sort().map((name) => [name, readFileSync(join(directory, name), 'utf8')]));

  const people: PersonSpec[] = [
    { id: 1, first: 'Zelda', last: 'Placeholder', emails: ['+zelda@example.com'], phones: [{ international: '+1 202-555-0111' }], addresses: [{ street_line_1: '9 Nowhere Rd', city: 'Springfield', state: 'TX', zip: '75000' }], attributes: { membership: 'Friend' } },
    { id: 2, first: 'Yorick', last: 'Placeholder', emails: [] },
    { id: 3, first: '小美', last: 'Placeholder', attributes: { child: true } },
  ];
  const pages = () => [...peoplePages(people), ...householdPages([{ id: 5, name: 'Placeholder Household', people: [1, 2, 3], names: { 1: 'Zelda', 2: 'Yorick', 3: '小美' } }])];

  it('writes the files, is repeatable, and keeps personal data out of stdout and the report', () => {
    const { root, out } = workspace(pages());
    const first = command(root, '--input', 'raw', '--output', 'out');
    expect(first).toMatchObject({ status: 0, stderr: '' });
    const before = contents(out);
    expect(Object.keys(before)).toEqual(['people-001.csv', 'report.json', 'skipped-records.csv']);
    expect(parsePeopleImport(readFileSync(join(out, 'people-001.csv')), { today: '2026-06-01' }).errors).toEqual([]);
    for (const text of [first.stdout, before['report.json']]) {
      expect(text).not.toMatch(/Zelda|Yorick|小美|Placeholder|@example|555-01|Nowhere|Springfield/);
    }
    expect(first.stdout).not.toContain('Friend');
    expect(JSON.parse(before['report.json']).membership.unmapped).toEqual([{ value: 'Friend', count: 1 }]);

    writeFileSync(join(out, 'people-002.csv'), 'left over from a longer run');
    expect(command(root, '--input', 'raw', '--output', 'out').stdout).toBe(first.stdout);
    expect(contents(out)).toEqual(before);
  });

  it('writes one campus and names the campuses only in the report', () => {
    const { root, out } = workspace([
      ...peoplePages([{ id: 1, campus: { id: 501, name: 'Northside' } }, { id: 2, campus: { id: 502, name: 'Southside' } }]),
      ...householdPages([]),
    ]);
    const merged = command(root, '--input', 'raw', '--output', 'out');
    expect(merged.stdout).toMatch(/campus_not_carried: 2[\s\S]*--campus/);
    const one = command(root, '--input', 'raw', '--output', 'out', '--campus', '502');
    expect(one.stdout).toMatch(/Wrote 1 import file\(s\): 1 people[\s\S]*Left out for other campuses: 1 people/);
    expect(merged.stdout + one.stdout).not.toMatch(/Northside|Southside/);
    expect(readFileSync(join(out, 'people-001.csv'), 'utf8')).toContain('person2@example.com');
    expect(command(root, '--input', 'raw', '--output', 'out', '--campus', 'Southside').stderr).toMatch(/must be a campus id/);
  });

  it('applies a membership map and leaves out people found in a People export', () => {
    const { root, out } = workspace(pages());
    writeFileSync(join(root, 'map.json'), JSON.stringify({ Friend: 'regular' }));
    expect(command(root, '--input', 'raw', '--output', 'out', '--membership-map', 'map.json').status).toBe(0);
    expect(readFileSync(join(out, 'people-001.csv'), 'utf8')).toContain(',regular,');

    // The application's own export of what was imported makes a repeated run empty.
    const { model } = parsePeopleImport(readFileSync(join(out, 'people-001.csv')), { today: '2026-06-01' });
    const exported = buildCanonicalExportParts({
      today: '2026-06-01',
      people: model!.people.map((person) => ({
        ...person,
        stableKey: person.email,
        household: person.household && { ...person.household, name: person.household.name!, stableKey: person.household.key },
      })),
      dependents: model!.dependents.map((dependent) => ({
        stableKey: dependent.displayName,
        displayName: dependent.displayName,
        household: { ...dependent.household, name: dependent.household.name!, stableKey: dependent.household.key },
      })),
    });
    if (exported.status !== 'success') throw new Error(exported.status);
    // A ZIP export opens into a directory of its own on most systems.
    mkdirSync(join(root, 'existing', 'people-2026-06-01'), { recursive: true });
    expect(command(root, '--input', 'raw', '--output', 'out', '--existing', 'existing').stderr).toMatch(/no CSV files/);
    writeFileSync(join(root, 'existing', 'people-2026-06-01', 'export.csv'), exported.parts[0].csv);
    expect(command(root, '--input', 'raw', '--output', 'out', '--existing', 'existing').status).toBe(0);
    expect(exported.parts[0].csv).toContain("'+zelda@example.com");
    expect(Object.keys(contents(out))).toEqual(['report.json', 'skipped-records.csv']);
    writeFileSync(join(root, 'existing', 'export.csv'), 'email\nzelda@example.com\n');
    expect(command(root, '--input', 'raw', '--output', 'out', '--existing', 'existing').stderr).toMatch(/not an unchanged file/);
  });

  it('refuses directories Git could commit, and foreign files in the output', () => {
    const { root, out } = workspace(pages());
    expect(spawnSync('git', ['init', '-q'], { cwd: root }).status).toBe(0);
    const refused = command(root, '--input', 'raw', '--output', 'out');
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/input directory could be committed to Git/);
    writeFileSync(join(root, '.gitignore'), 'raw/\n');
    expect(command(root, '--input', 'raw', '--output', 'out').stderr).toMatch(/output directory could be committed to Git/);
    expect(existsSync(out)).toBe(false);
    writeFileSync(join(root, '.gitignore'), 'raw/\nout/\n');
    expect(command(root, '--input', 'raw', '--output', 'out').status).toBe(0);
    writeFileSync(join(out, 'notes.txt'), 'mine');
    expect(command(root, '--input', 'raw', '--output', 'out').stderr).toMatch(/did not write/);
    expect(spawnSync('git', ['add', '-f', 'out/notes.txt'], { cwd: root }).status).toBe(0);
    expect(command(root, '--input', 'raw', '--output', 'out').stderr).toMatch(/could be committed/);
  });

  it('refuses nested directories, unexpected files, and bad options', () => {
    const { root, raw } = workspace(pages());
    expect(command(root, '--input', 'raw', '--output', 'raw/out').stderr).toMatch(/two separate directories/);
    expect(command(root, '--input', 'raw', '--output', 'out', '--max-rows', '201').stderr).toMatch(/1 to 200/);
    expect(command(root, '--input', 'raw', '--output', 'out', '--as-of', '2026-02-30').stderr).toMatch(/real date/);
    expect(command(root, '--input', 'absent', '--output', 'out').stderr).toMatch(/does not exist/);
    writeFileSync(join(raw, 'notes.txt'), 'x');
    expect(command(root, '--input', 'raw', '--output', 'out').stderr).toMatch(/only saved \.json/);
  });
});

describe('Planning Center guide', () => {
  it('documents every reason code and is linked from the entry points', () => {
    const guide = readFileSync('docs/planning-center-mcp.md', 'utf8');
    const source = readFileSync('scripts/planning-center/convert.mjs', 'utf8');
    const codes = new Set([
      ...[...source.matchAll(/(?:reason: |reason = block \? |: )'([a-z0-9_]+_[a-z0-9_]+)'/g)].map((match) => match[1]),
      ...[...source.matchAll(/notice\('([a-z0-9_]+)'\)/g)].map((match) => match[1]),
    ]);
    codes.delete('household_link');
    expect(codes.size).toBeGreaterThan(20);
    for (const code of codes) expect(guide, code).toContain(`\`${code}\``);
    for (const file of ['README.md', 'AGENTS.md', 'CLAUDE.md', 'docs/deploy.md', 'docs/features/people-households.md']) {
      expect(readFileSync(file, 'utf8'), file).toContain('planning-center-mcp.md');
    }
  });
});
