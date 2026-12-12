import { describe, expect, expectTypeOf, it } from 'vitest';
import { csvCell } from '../src/lib/csv';
import {
  PEOPLE_IMPORT_HEADERS,
  PEOPLE_IMPORT_LIMITS,
  parsePeopleImport,
  type PeopleImportHeader,
} from '../src/lib/peopleImport';
import {
  buildCanonicalExportParts,
  canonicalPersonStableKeyOrder,
  PEOPLE_EXPORT_LIMITS,
  type CanonicalPeopleExportDependent,
  type CanonicalPeopleExportDependentHouseholdReference,
  type CanonicalPeopleExportHouseholdReference,
  type CanonicalPeopleExportPerson,
  type CanonicalPeopleExportSource,
  type CanonicalExportPart,
  type CanonicalExportRepairCounts,
  type CanonicalExportResult,
} from '../src/lib/peopleExport';

const TODAY = '2026-08-11';

const household = (
  stableKey: string,
  overrides: Partial<CanonicalPeopleExportHouseholdReference> = {},
): CanonicalPeopleExportHouseholdReference => ({
  stableKey,
  name: 'Fictional Household',
  address: null,
  phone: null,
  role: 'adult',
  primary: true,
  ...overrides,
});

const person = (
  stableKey: string,
  email: string,
  overrides: Partial<CanonicalPeopleExportPerson> = {},
): CanonicalPeopleExportPerson => ({
  stableKey,
  displayName: `Person ${stableKey}`,
  email,
  firstName: null,
  lastName: null,
  phone: null,
  language: null,
  membershipStatus: 'visitor',
  birthday: null,
  joinedOn: null,
  address: null,
  active: true,
  household: null,
  ...overrides,
});

const dependentHousehold = (
  stableKey: string,
  overrides: Partial<CanonicalPeopleExportDependentHouseholdReference> = {},
): CanonicalPeopleExportDependentHouseholdReference => ({
  stableKey,
  name: 'Fictional Household',
  address: null,
  phone: null,
  role: 'child',
  ...overrides,
});

const dependent = (
  stableKey: string,
  householdReference: CanonicalPeopleExportDependentHouseholdReference,
  overrides: Partial<CanonicalPeopleExportDependent> = {},
): CanonicalPeopleExportDependent => ({
  stableKey,
  displayName: `Dependent ${stableKey}`,
  household: householdReference,
  ...overrides,
});

const source = (
  people: readonly CanonicalPeopleExportPerson[],
  dependents: readonly CanonicalPeopleExportDependent[] = [],
  today = TODAY,
): CanonicalPeopleExportSource => ({ today, people, dependents });

const utf8Bytes = (value: string): number => new TextEncoder().encode(value).byteLength;

const standaloneCsv = (people: readonly CanonicalPeopleExportPerson[]): string => {
  const rows = people.map((entry) => {
    const record: Record<PeopleImportHeader, string> = {
      record_type: 'person',
      display_name: entry.displayName.trim().normalize('NFC'),
      email: entry.email.trim().normalize('NFC').toLowerCase(),
      first_name: entry.firstName?.trim().normalize('NFC') ?? '',
      last_name: entry.lastName?.trim().normalize('NFC') ?? '',
      phone: entry.phone?.trim().normalize('NFC') ?? '',
      language: entry.language ?? '',
      membership_status: entry.membershipStatus,
      birthday: entry.birthday ?? '',
      joined_on: entry.joinedOn ?? '',
      address: entry.address?.trim().normalize('NFC') ?? '',
      active: String(entry.active),
      household_key: '',
      household_name: '',
      household_address: '',
      household_phone: '',
      household_role: '',
      household_primary: '',
    };
    return PEOPLE_IMPORT_HEADERS.map((header) => csvCell(record[header])).join(',');
  });
  return `${PEOPLE_IMPORT_HEADERS.join(',')}\r\n${rows.map((row) => `${row}\r\n`).join('')}`;
};

const exactByteStandalonePeople = (targetBytes: number): CanonicalPeopleExportPerson[] => {
  const people = Array.from({ length: PEOPLE_IMPORT_LIMITS.maxDataRows }, (_, index) =>
    person(`byte-${index.toString().padStart(3, '0')}`, `byte-${index}@example.com`),
  );
  let remaining = targetBytes - utf8Bytes(standaloneCsv(people));
  if (remaining < 0) throw new Error('target too small for boundary fixture');

  const fields = [
    ['displayName', 80],
    ['firstName', 80],
    ['lastName', 80],
    ['phone', 40],
    ['address', 200],
  ] as const;
  for (const entry of people) {
    for (const [field, maximum] of fields) {
      const current = entry[field] ?? '';
      const capacity = maximum - Array.from(current).length;
      if (capacity <= 0 || remaining <= 0) continue;
      const emojiCount = Math.min(capacity, Math.floor(remaining / 4));
      let addition = '😀'.repeat(emojiCount);
      remaining -= emojiCount * 4;
      const asciiCount = Math.min(capacity - emojiCount, remaining);
      addition += 'x'.repeat(asciiCount);
      remaining -= asciiCount;
      (entry as unknown as Record<string, string>)[field] = `${current}${addition}`;
    }
  }
  if (remaining !== 0) throw new Error(`could not construct exact byte fixture: ${remaining}`);
  if (utf8Bytes(standaloneCsv(people)) !== targetBytes) throw new Error('fixture byte size mismatch');
  return people;
};

const expectImporterSafeParts = (
  result: ReturnType<typeof buildCanonicalExportParts>,
  expectedRows: number,
  expectedHouseholds: number,
): void => {
  expect(result.status).toBe('success');
  if (result.status !== 'success') throw new Error('expected success');
  expect(result.parts.map((part) => part.number)).toEqual(
    Array.from({ length: result.parts.length }, (_, index) => index + 1),
  );
  expect(result.parts.reduce((total, part) => total + part.rowCount, 0)).toBe(expectedRows);
  expect(result.parts.reduce((total, part) => total + part.householdCount, 0)).toBe(expectedHouseholds);
  for (const part of result.parts) {
    expect(part.rowCount).toBeLessThanOrEqual(PEOPLE_IMPORT_LIMITS.maxDataRows);
    expect(part.householdCount).toBeLessThanOrEqual(PEOPLE_IMPORT_LIMITS.maxHouseholds);
    expect(utf8Bytes(part.csv)).toBeLessThanOrEqual(PEOPLE_IMPORT_LIMITS.maxBytes);
    expect(part.csv.startsWith(`${PEOPLE_IMPORT_HEADERS.join(',')}\r\n`)).toBe(true);
    expect(parsePeopleImport(new TextEncoder().encode(part.csv), { today: TODAY }).errors).toEqual([]);
  }
};

const buildFromUnknown = (value: unknown): CanonicalExportResult =>
  buildCanonicalExportParts(value as CanonicalPeopleExportSource);

const expectSafeRepair = (
  value: unknown,
  expectedCounts?: CanonicalExportRepairCounts,
): void => {
  let result: CanonicalExportResult | undefined;
  expect(() => {
    result = buildFromUnknown(value);
  }).not.toThrow();
  expect(result?.status).toBe('repair_required');
  if (result?.status !== 'repair_required') throw new Error('expected repair_required');
  if (expectedCounts) expect(result.counts).toEqual(expectedCounts);
  expect(Object.values(result.counts).every(Number.isSafeInteger)).toBe(true);
  expect(Object.values(result.counts).every((count) => count >= 0)).toBe(true);
  expect(JSON.stringify(result)).not.toContain('csv');
  expect(JSON.stringify(result)).not.toContain('private-invalid@example.com');
  expect(JSON.stringify(result)).not.toContain('Private Invalid Person');
};

const validHouseholdSource = (): CanonicalPeopleExportSource => source(
  [person('valid-primary', 'valid-primary@example.com', {
    household: household('valid-household', { name: 'Valid Household' }),
  })],
  [dependent('valid-dependent', dependentHousehold('valid-household', {
    name: 'Valid Household',
  }))],
);

describe('canonicalPersonStableKeyOrder', () => {
  it('uses the same household-first normalized People order as canonical CSV output', () => {
    const householdPerson = person('person-z', ' z@example.com ', {
      household: household('house-z', { name: ' A\u0301lpha Household ' }),
    });
    const standalonePerson = person('person-a', 'a@example.com');
    const people = [standalonePerson, householdPerson];

    const order = canonicalPersonStableKeyOrder(people);
    const canonical = buildCanonicalExportParts(source(people));

    expect(order).toEqual({ status: 'success', stableKeys: ['person-z', 'person-a'] });
    expect(canonical.status).toBe('success');
    if (canonical.status !== 'success') throw new Error('expected success');
    const parsed = parsePeopleImport(new TextEncoder().encode(canonical.parts[0].csv), { today: TODAY });
    expect(parsed.errors).toEqual([]);
    expect(parsed.model?.people.map((entry) => entry.email)).toEqual([
      'z@example.com',
      'a@example.com',
    ]);
  });

  it('sorts members inside one household and remains stable when the input is reversed', () => {
    const people = [
      person('person-z', 'z@example.com', {
        household: household('house-1', { name: 'One Household' }),
      }),
      person('person-a', 'a@example.com', {
        household: household('house-1', { name: 'One Household', primary: false }),
      }),
    ];

    expect(canonicalPersonStableKeyOrder(people)).toEqual({
      status: 'success',
      stableKeys: ['person-a', 'person-z'],
    });
    expect(canonicalPersonStableKeyOrder([...people].reverse())).toEqual({
      status: 'success',
      stableKeys: ['person-a', 'person-z'],
    });
  });

  it('fails closed when stable keys are duplicate or blank', () => {
    const duplicate = [
      person('person-1', 'a@example.com'),
      person('person-1', 'z@example.com'),
    ];

    expect(canonicalPersonStableKeyOrder(duplicate)).toEqual({
      status: 'repair_required',
      issues: 2,
    });
    expect(canonicalPersonStableKeyOrder([person(' ', 'private@example.com')])).toEqual({
      status: 'repair_required',
      issues: 1,
    });
  });
});

describe('buildCanonicalExportParts canonical CSV', () => {
  it('exposes an exact discriminated result shape without CSV on repair results', () => {
    expectTypeOf<CanonicalExportPart>().toEqualTypeOf<{
      number: number;
      rowCount: number;
      householdCount: number;
      csv: string;
    }>();
    expectTypeOf<CanonicalExportRepairCounts>().toEqualTypeOf<{
      people: number;
      dependents: number;
      households: number;
      issues: number;
    }>();
    expectTypeOf<Extract<CanonicalExportResult, { status: 'success' }>>().toEqualTypeOf<{
      status: 'success';
      parts: CanonicalExportPart[];
    }>();
    expectTypeOf<Extract<CanonicalExportResult, { status: 'repair_required' }>>().toEqualTypeOf<{
      status: 'repair_required';
      counts: CanonicalExportRepairCounts;
    }>();
  });

  it('emits only the 18 importer fields with the exact header, CRLF, quoting, and formula safety', () => {
    const source = {
      today: TODAY,
      people: [
        {
          stableKey: 'person-primary',
          displayName: 'Alex Example',
          email: 'alex@example.com',
          firstName: 'Alex',
          lastName: 'Example',
          phone: '555-0100',
          language: 'en',
          membershipStatus: 'member',
          birthday: '1990-01-02',
          joinedOn: '2020-03-04',
          address: '1 Fictional Way, Suite 2\nExample City',
          active: true,
          household: {
            stableKey: 'house-source-key',
            name: 'Example Household',
            address: '1 Fictional Way, Suite 2',
            phone: '555-0100',
            role: 'adult',
            primary: true,
          },
          internalId: 42,
          role: 'owner',
          adminAreas: ['people'],
          sessionToken: 'SECRET_SESSION_TOKEN',
          stripeCustomerId: 'STRIPE_SECRET_VALUE',
          pastoralNotes: 'PRIVATE_PASTORAL_NOTE',
        },
        {
          stableKey: 'standalone',
          displayName: '=NOT_A_FORMULA',
          email: 'zeta@example.com',
          firstName: null,
          lastName: null,
          phone: null,
          language: null,
          membershipStatus: 'visitor',
          birthday: null,
          joinedOn: null,
          address: null,
          active: false,
          household: null,
        },
      ],
      dependents: [
        {
          stableKey: 'dependent',
          displayName: 'Casey Example',
          household: {
            stableKey: 'house-source-key',
            name: 'Example Household',
            address: '1 Fictional Way, Suite 2',
            phone: '555-0100',
            role: 'child',
          },
          securityToken: 'DEPENDENT_SECRET_VALUE',
          notes: 'DEPENDENT_PRIVATE_NOTE',
        },
      ],
    } as unknown as CanonicalPeopleExportSource;
    const before = structuredClone(source);

    const result = buildCanonicalExportParts(source);

    expect(result.status).toBe('success');
    if (result.status !== 'success') throw new Error('expected success');
    expect(result.parts).toHaveLength(1);
    expect(result.parts[0]).toMatchObject({ number: 1, rowCount: 3, householdCount: 1 });
    expect(result.parts[0].csv.startsWith(`${PEOPLE_IMPORT_HEADERS.join(',')}\r\n`)).toBe(true);
    expect(result.parts[0].csv.endsWith('\r\n')).toBe(true);
    expect(result.parts[0].csv).toContain('"1 Fictional Way, Suite 2\nExample City"');
    expect(result.parts[0].csv).toContain("person,'=NOT_A_FORMULA,zeta@example.com");
    expect(result.parts[0].csv).toContain('household-1,Example Household');
    for (const forbidden of [
      'person-primary',
      'house-source-key',
      'SECRET_SESSION_TOKEN',
      'STRIPE_SECRET_VALUE',
      'PRIVATE_PASTORAL_NOTE',
      'DEPENDENT_SECRET_VALUE',
      'DEPENDENT_PRIVATE_NOTE',
      'owner',
    ]) {
      expect(result.parts[0].csv).not.toContain(forbidden);
    }

    const parsed = parsePeopleImport(new TextEncoder().encode(result.parts[0].csv), { today: TODAY });
    expect(parsed.errors).toEqual([]);
    expect(parsed.model?.summary).toEqual({
      dataRows: 3,
      people: 2,
      dependents: 1,
      households: 1,
      inactivePeople: 1,
    });
    expect(source).toEqual(before);
  });

  it('keeps an empty source importer-safe as one header-only part', () => {
    const result = buildCanonicalExportParts(source([]));

    expect(result).toEqual({
      status: 'success',
      parts: [{
        number: 1,
        rowCount: 0,
        householdCount: 0,
        csv: `${PEOPLE_IMPORT_HEADERS.join(',')}\r\n`,
      }],
    });
  });

  it('orders normalized households and every member deterministically before assigning file-local keys', () => {
    const firstHouse = 'house-first';
    const secondHouse = 'house-second';
    const people = [
      person('standalone-z', 'standalone-z@example.com'),
      person('second-primary', 'zoe@example.com', {
        household: household(secondHouse, { name: ' E\u0301xample Household ' }),
      }),
      person('first-primary', 'amy@example.com', {
        household: household(firstHouse, { name: 'éxample household' }),
      }),
      person('second-member', 'member-a@example.com', {
        household: household(secondHouse, {
          name: 'Éxample Household',
          primary: false,
        }),
      }),
      person('standalone-a', 'standalone-a@example.com'),
      person('beta-primary', 'beta@example.com', {
        household: household('house-beta', { name: 'Beta Household' }),
      }),
    ];
    const dependents = [
      dependent('zoe-child', dependentHousehold(secondHouse, { name: 'Éxample Household' }), {
        displayName: 'Zoë Example',
      }),
      dependent('anne-child', dependentHousehold(secondHouse, { name: 'Éxample Household' }), {
        displayName: ' Anne Example ',
      }),
      dependent('anne-adult', dependentHousehold(secondHouse, {
        name: 'Éxample Household',
        role: 'adult',
      }), { displayName: 'anne example' }),
    ];

    const forward = buildCanonicalExportParts(source(people, dependents));
    const reversed = buildCanonicalExportParts(source([...people].reverse(), [...dependents].reverse()));

    expect(forward).toEqual(reversed);
    expect(forward.status).toBe('success');
    if (forward.status !== 'success') throw new Error('expected success');
    const parsed = parsePeopleImport(new TextEncoder().encode(forward.parts[0].csv), { today: TODAY });
    expect(parsed.errors).toEqual([]);
    expect(parsed.model?.people.map((entry) => [entry.email, entry.household?.key ?? null])).toEqual([
      ['beta@example.com', 'household-1'],
      ['amy@example.com', 'household-2'],
      ['member-a@example.com', 'household-3'],
      ['zoe@example.com', 'household-3'],
      ['standalone-a@example.com', null],
      ['standalone-z@example.com', null],
    ]);
    expect(parsed.model?.dependents.map((entry) => [
      entry.displayName,
      entry.household.role,
      entry.household.key,
    ])).toEqual([
      ['anne example', 'adult', 'household-3'],
      ['Anne Example', 'child', 'household-3'],
      ['Zoë Example', 'child', 'household-3'],
    ]);
  });

  it('resolves sparse household metadata canonically without treating absence as a conflict', () => {
    const people = [
      person('sparse-primary', 'sparse-primary@example.com', {
        household: household('sparse-house', {
          name: 'Sparse Household',
          address: null,
          phone: null,
        }),
      }),
      person('sparse-member', 'sparse-member@example.com', {
        household: household('sparse-house', {
          name: '',
          address: '9 Fictional Lane',
          phone: '555-0199',
          primary: false,
        }),
      }),
    ];
    const dependents = [
      dependent('sparse-dependent', dependentHousehold('sparse-house', {
        name: '',
        address: null,
        phone: null,
      })),
    ];

    const forward = buildCanonicalExportParts(source(people, dependents));
    const reversed = buildCanonicalExportParts(source([...people].reverse(), [...dependents].reverse()));

    expect(forward).toEqual(reversed);
    expect(forward.status).toBe('success');
    if (forward.status !== 'success') throw new Error('expected success');
    const parsed = parsePeopleImport(new TextEncoder().encode(forward.parts[0].csv), { today: TODAY });
    expect(parsed.errors).toEqual([]);
    expect(parsed.model?.people.map((entry) => entry.household)).toEqual([
      expect.objectContaining({
        name: 'Sparse Household',
        address: '9 Fictional Lane',
        phone: '555-0199',
      }),
      expect.objectContaining({
        name: 'Sparse Household',
        address: '9 Fictional Lane',
        phone: '555-0199',
      }),
    ]);
    expect(parsed.model?.dependents[0].household).toEqual(expect.objectContaining({
      name: 'Sparse Household',
      address: '9 Fictional Lane',
      phone: '555-0199',
    }));
  });
});

describe('buildCanonicalExportParts structural preflight', () => {
  const privateName = 'Private Repair Name';
  const privateEmail = 'private-repair@example.com';

  it.each([
    [
      'a dependent-only household',
      source([], [dependent('only-dependent', dependentHousehold('orphan'), { displayName: privateName })]),
    ],
    [
      'a household without a primary',
      source([person('no-primary', privateEmail, {
        displayName: privateName,
        household: household('no-primary-house', { primary: false }),
      })]),
    ],
    [
      'a household with multiple primaries',
      source([
        person('primary-one', privateEmail, {
          displayName: privateName,
          household: household('many-primary-house'),
        }),
        person('primary-two', 'second-private@example.com', {
          household: household('many-primary-house'),
        }),
      ]),
    ],
    [
      'a child primary',
      source([person('child-primary', privateEmail, {
        displayName: privateName,
        household: household('child-primary-house', { role: 'child' }),
      })]),
    ],
    [
      'conflicting household metadata',
      source(
        [person('conflict-primary', privateEmail, {
          displayName: privateName,
          household: household('conflict-house', { name: 'First Private Household' }),
        })],
        [dependent('conflict-dependent', dependentHousehold('conflict-house', {
          name: 'Second Private Household',
        }))],
      ),
    ],
    [
      'records that cannot satisfy the importer contract',
      source([
        person('duplicate-one', privateEmail, { displayName: privateName }),
        person('duplicate-two', privateEmail),
      ]),
    ],
  ])('fails closed for %s without returning CSV or PII', (_label, invalidSource) => {
    const result = buildCanonicalExportParts(invalidSource);

    expect(result.status).toBe('repair_required');
    if (result.status !== 'repair_required') throw new Error('expected repair_required');
    expect(Object.keys(result).sort()).toEqual(['counts', 'status']);
    expect(Object.keys(result.counts).sort()).toEqual(['dependents', 'households', 'issues', 'people']);
    expect(result.counts.issues).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toContain(privateName);
    expect(JSON.stringify(result)).not.toContain(privateEmail);
    expect(JSON.stringify(result)).not.toContain('csv');
  });

  it('bounds every structural count when a source has more invalid rows than importer-safe reporting allows', () => {
    const result = buildCanonicalExportParts(source(Array.from({ length: 250 }, (_, index) =>
      person(`invalid-${index}`, privateEmail),
    )));

    expect(result).toEqual({
      status: 'repair_required',
      counts: { people: 201, dependents: 0, households: 0, issues: 100 },
    });
  });

  it.each([
    [
      'missing primary',
      source([person('missing-primary', 'missing-primary@example.com', {
        household: household('missing-primary-house', { primary: false }),
      })]),
      1,
    ],
    [
      'multiple adult primaries',
      source([
        person('adult-primary-one', 'adult-primary-one@example.com', {
          household: household('adult-primary-house'),
        }),
        person('adult-primary-two', 'adult-primary-two@example.com', {
          household: household('adult-primary-house'),
        }),
      ]),
      1,
    ],
    [
      'one child primary',
      source([person('child-only-primary', 'child-only-primary@example.com', {
        household: household('child-only-primary-house', { role: 'child' }),
      })]),
      1,
    ],
    [
      'multiple primaries including a child',
      source([
        person('mixed-adult-primary', 'mixed-adult-primary@example.com', {
          household: household('mixed-primary-house'),
        }),
        person('mixed-child-primary', 'mixed-child-primary@example.com', {
          household: household('mixed-primary-house', { role: 'child' }),
        }),
      ]),
      2,
    ],
  ])('counts %s as non-overlapping actionable issues', (_label, invalidSource, issues) => {
    expect(buildCanonicalExportParts(invalidSource)).toEqual({
      status: 'repair_required',
      counts: {
        people: invalidSource.people.length,
        dependents: 0,
        households: 1,
        issues,
      },
    });
  });
});

describe('buildCanonicalExportParts runtime source validation', () => {
  it.each([
    ['undefined source', undefined, { people: 0, dependents: 0, households: 0, issues: 1 }],
    ['null source', null, { people: 0, dependents: 0, households: 0, issues: 1 }],
    ['array source', [], { people: 0, dependents: 0, households: 0, issues: 1 }],
    ['empty object source', {}, { people: 0, dependents: 0, households: 0, issues: 3 }],
    [
      'invalid people container',
      { today: TODAY, people: null, dependents: [] },
      { people: 0, dependents: 0, households: 0, issues: 1 },
    ],
    [
      'invalid dependents container',
      { today: TODAY, people: [], dependents: {} },
      { people: 0, dependents: 0, households: 0, issues: 1 },
    ],
    [
      'invalid today scalar',
      { today: null, people: [], dependents: [] },
      { people: 0, dependents: 0, households: 0, issues: 1 },
    ],
  ] as const)('fails closed without throwing for %s', (_label, invalidSource, counts) => {
    expectSafeRepair(invalidSource, counts);
  });

  it.each([
    ['person membership status', (candidate: any) => { candidate.people[0].membershipStatus = null; }],
    ['person language', (candidate: any) => { candidate.people[0].language = 'xx'; }],
    ['person active flag', (candidate: any) => { candidate.people[0].active = 'true'; }],
    ['person stable key', (candidate: any) => { candidate.people[0].stableKey = []; }],
    ['person display name', (candidate: any) => { candidate.people[0].displayName = undefined; }],
    ['person email', (candidate: any) => { candidate.people[0].email = null; }],
    ['person nullable field', (candidate: any) => { candidate.people[0].phone = []; }],
    ['person household object', (candidate: any) => { candidate.people[0].household = []; }],
    ['person household stable key', (candidate: any) => { candidate.people[0].household.stableKey = null; }],
    ['person household name', (candidate: any) => { candidate.people[0].household.name = undefined; }],
    ['person household nullable field', (candidate: any) => { candidate.people[0].household.address = {}; }],
    ['person household role', (candidate: any) => { candidate.people[0].household.role = null; }],
    ['person household primary', (candidate: any) => { candidate.people[0].household.primary = 1; }],
    ['dependent stable key', (candidate: any) => { candidate.dependents[0].stableKey = undefined; }],
    ['dependent display name', (candidate: any) => { candidate.dependents[0].displayName = null; }],
    ['dependent household object', (candidate: any) => { candidate.dependents[0].household = []; }],
    ['dependent household stable key', (candidate: any) => { candidate.dependents[0].household.stableKey = {}; }],
    ['dependent household name', (candidate: any) => { candidate.dependents[0].household.name = null; }],
    ['dependent household nullable field', (candidate: any) => { candidate.dependents[0].household.phone = []; }],
    ['dependent household role', (candidate: any) => { candidate.dependents[0].household.role = null; }],
  ])('fails closed before serialization for an invalid %s', (_label, mutate) => {
    const candidate: any = structuredClone(validHouseholdSource());
    candidate.people[0].displayName = 'Private Invalid Person';
    candidate.people[0].email = 'private-invalid@example.com';
    mutate(candidate);

    expectSafeRepair(candidate, { people: 1, dependents: 1, households: 1, issues: 1 });
  });

  it('does not throw while validating multiple malformed rows', () => {
    const candidate: any = validHouseholdSource();
    candidate.people.push({ ...candidate.people[0], stableKey: null, email: null });
    candidate.dependents.push({ ...candidate.dependents[0], stableKey: [] });

    expectSafeRepair(candidate, { people: 2, dependents: 2, households: 1, issues: 3 });
  });

  it('rejects oversized input from safe lengths without reading any row value', () => {
    const people: unknown[] = new Array(PEOPLE_EXPORT_LIMITS.maxDataRows + 1);
    Object.defineProperty(people, 0, {
      configurable: true,
      get: () => {
        throw new Error('row value must not be read');
      },
    });

    expectSafeRepair(
      { today: TODAY, people, dependents: [] },
      { people: 201, dependents: 0, households: 0, issues: 1 },
    );
  });

  it('returns a constant PII-free repair result when a root getter throws', () => {
    const privateText = 'PRIVATE_ROOT_GETTER_TEXT';
    const candidate = {
      today: TODAY,
      get people(): never {
        throw new Error(privateText);
      },
      dependents: [],
    };

    let repair: CanonicalExportResult | undefined;
    expect(() => {
      repair = buildFromUnknown(candidate);
    }).not.toThrow();
    expect(repair).toEqual({
      status: 'repair_required',
      counts: { people: 0, dependents: 0, households: 0, issues: 1 },
    });
    expect(JSON.stringify(repair)).not.toContain(privateText);
    expect(JSON.stringify(repair)).not.toContain('csv');
  });

  it('returns a constant PII-free repair result when a nested getter throws', () => {
    const privateText = 'PRIVATE_NESTED_GETTER_TEXT';
    const candidate: any = person('unused', 'nested-getter@example.com');
    Object.defineProperty(candidate, 'stableKey', {
      enumerable: true,
      get: () => {
        throw new Error(privateText);
      },
    });

    const repair = buildFromUnknown(source([candidate]));

    expect(repair).toEqual({
      status: 'repair_required',
      counts: { people: 0, dependents: 0, households: 0, issues: 1 },
    });
    expect(JSON.stringify(repair)).not.toContain(privateText);
    expect(JSON.stringify(repair)).not.toContain('csv');
  });

  it('returns a constant repair result for a revoked Proxy', () => {
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();

    expect(buildFromUnknown(revocable.proxy)).toEqual({
      status: 'repair_required',
      counts: { people: 0, dependents: 0, households: 0, issues: 1 },
    });
  });

  it('reads a changing membership status once and serializes the validated snapshot', () => {
    let membershipReads = 0;
    const candidate: any = person('changing-membership', 'changing-membership@example.com');
    Object.defineProperty(candidate, 'membershipStatus', {
      enumerable: true,
      get: () => {
        membershipReads += 1;
        return membershipReads === 1 ? 'visitor' : null;
      },
    });

    const result = buildFromUnknown(source([candidate]));

    expect(result.status).toBe('success');
    if (result.status !== 'success') throw new Error('expected success');
    expect(membershipReads).toBe(1);
    const parsed = parsePeopleImport(new TextEncoder().encode(result.parts[0].csv), { today: TODAY });
    expect(parsed.errors).toEqual([]);
    expect(parsed.model?.people[0].membershipStatus).toBe('visitor');
  });

  it('reads every root, array element, record, and household property exactly once', () => {
    const reads = new Map<string, number>();
    const once = <T>(label: string, value: T): (() => T) => () => {
      reads.set(label, (reads.get(label) ?? 0) + 1);
      return value;
    };
    const record = (prefix: string, entries: Array<[string, unknown]>): Record<string, unknown> => {
      const value: Record<string, unknown> = {};
      for (const [property, propertyValue] of entries) {
        Object.defineProperty(value, property, {
          enumerable: true,
          get: once(`${prefix}.${property}`, propertyValue),
        });
      }
      return value;
    };

    const personHousehold = record('person.household', [
      ['stableKey', 'single-read-house'],
      ['name', 'Single Read Household'],
      ['address', null],
      ['phone', null],
      ['role', 'adult'],
      ['primary', true],
    ]);
    const dependentReference = record('dependent.household', [
      ['stableKey', 'single-read-house'],
      ['name', 'Single Read Household'],
      ['address', null],
      ['phone', null],
      ['role', 'child'],
    ]);
    const sourcePerson = record('person', [
      ['stableKey', 'single-read-person'],
      ['displayName', 'Single Read Person'],
      ['email', 'single-read@example.com'],
      ['firstName', null],
      ['lastName', null],
      ['phone', null],
      ['language', null],
      ['membershipStatus', 'visitor'],
      ['birthday', null],
      ['joinedOn', null],
      ['address', null],
      ['active', true],
      ['household', personHousehold],
    ]);
    const sourceDependent = record('dependent', [
      ['stableKey', 'single-read-dependent'],
      ['displayName', 'Single Read Dependent'],
      ['household', dependentReference],
    ]);
    const people: unknown[] = [sourcePerson];
    const dependents: unknown[] = [sourceDependent];
    Object.defineProperty(people, 0, { get: once('people[0]', sourcePerson) });
    Object.defineProperty(dependents, 0, { get: once('dependents[0]', sourceDependent) });
    const candidate = record('source', [
      ['today', TODAY],
      ['people', people],
      ['dependents', dependents],
    ]);

    const result = buildFromUnknown(candidate);

    expect(result.status).toBe('success');
    expect([...reads.values()]).toEqual([...reads.values()].map(() => 1));
    expect([...reads.keys()]).toHaveLength(32);
  });
});

describe('buildCanonicalExportParts importer-safe partitioning', () => {
  const onePersonHouseholds = (count: number): CanonicalPeopleExportPerson[] =>
    Array.from({ length: count }, (_, index) => {
      const suffix = index.toString().padStart(4, '0');
      return person(`bounded-person-${suffix}`, `bounded-${suffix}@example.com`, {
        household: household(`bounded-house-${suffix}`, { name: `Bounded Household ${suffix}` }),
      });
    });

  it('publishes the conservative aggregate Worker limits', () => {
    expect(PEOPLE_EXPORT_LIMITS).toEqual({
      maxParts: 300,
      maxDataRows: 30_000,
      maxCsvBytes: 16_777_216,
    });
  });

  it('exports a church of 20,000 people with everyone in exactly one importable part', () => {
    const people = Array.from({ length: 20_000 }, (_, index) => {
      const suffix = index.toString().padStart(5, '0');
      const family = Math.floor(index / 2);
      return person(`large-person-${suffix}`, `large-${suffix}@example.com`, {
        household: household(`large-house-${family}`, {
          name: `Large Household ${family}`,
          primary: index % 2 === 0,
        }),
      });
    });
    const result = buildCanonicalExportParts(source(people));

    if (result.status !== 'success') throw new Error('expected success');
    expect(result.parts).toHaveLength(100);
    const emails = new Set<string>();
    for (const part of result.parts) {
      const parsed = parsePeopleImport(new TextEncoder().encode(part.csv), { today: TODAY });
      expect(parsed.errors).toEqual([]);
      for (const entry of parsed.model!.people) emails.add(entry.email);
    }
    expect(emails.size).toBe(20_000);
  }, 60_000);

  it('fits the largest directory when every person is their own household', () => {
    const result = buildCanonicalExportParts(source(onePersonHouseholds(PEOPLE_EXPORT_LIMITS.maxDataRows)));
    if (result.status !== 'success') throw new Error('expected success');
    expect(result.parts).toHaveLength(PEOPLE_EXPORT_LIMITS.maxParts);
  }, 60_000);

  it('fails closed when household details repeated on every row pass the total CSV size', () => {
    // 90 people share one long household, so few stored bytes become a large file.
    const long = { name: '名'.repeat(80), address: '址'.repeat(200), phone: null };
    const people = Array.from({ length: 18_000 }, (_, index) => {
      const suffix = index.toString().padStart(5, '0');
      return person(`wide-person-${suffix}`, `wide-${suffix}@example.com`, {
        household: household(`wide-house-${Math.floor(index / 90)}`, { ...long, primary: index % 90 === 0 }),
      });
    });
    expect(buildCanonicalExportParts(source(people))).toEqual({
      status: 'repair_required',
      counts: { people: 201, dependents: 0, households: 101, issues: 1 },
    });
    expect(buildCanonicalExportParts(source(people.slice(0, 9_000))).status).toBe('success');
  }, 60_000);

  it('rejects total input above 30,000 rows before validating or accumulating rows', () => {
    const repeated = person('bounded-standalone', 'bounded-standalone@example.com');
    const result = buildCanonicalExportParts(source(new Array(30_001).fill(repeated)));

    expect(result).toEqual({
      status: 'repair_required',
      counts: { people: 201, dependents: 0, households: 0, issues: 1 },
    });
  });

  it('keeps 200 rows in one part and deterministically moves row 201 to part two', () => {
    const firstTwoHundred = Array.from({ length: 200 }, (_, index) =>
      person(`row-${index.toString().padStart(3, '0')}`, `row-${index}@example.com`),
    );
    const atLimit = buildCanonicalExportParts(source(firstTwoHundred));
    const overLimit = buildCanonicalExportParts(source([
      ...firstTwoHundred,
      person('row-200', 'row-200@example.com'),
    ]));

    expectImporterSafeParts(atLimit, 200, 0);
    expectImporterSafeParts(overLimit, 201, 0);
    if (atLimit.status !== 'success' || overLimit.status !== 'success') {
      throw new Error('expected success');
    }
    expect(atLimit.parts.map((part) => part.rowCount)).toEqual([200]);
    expect(overLimit.parts.map((part) => part.rowCount)).toEqual([200, 1]);
    const exportedEmails = overLimit.parts.flatMap((part) =>
      parsePeopleImport(new TextEncoder().encode(part.csv), { today: TODAY }).model?.people.map(
        (entry) => entry.email,
      ) ?? [],
    );
    expect(exportedEmails).toEqual(
      firstTwoHundred.map((entry) => entry.email).concat('row-200@example.com').sort(),
    );
    expect(new Set(exportedEmails).size).toBe(201);
  });

  it('keeps 100 households in one part and deterministically moves household 101 to part two', () => {
    const householdPeople = Array.from({ length: 101 }, (_, index) => {
      const suffix = index.toString().padStart(3, '0');
      return person(`household-person-${suffix}`, `household-${suffix}@example.com`, {
        household: household(`house-${suffix}`, { name: `Household ${suffix}` }),
      });
    });

    const atLimit = buildCanonicalExportParts(source(householdPeople.slice(0, 100)));
    const overLimit = buildCanonicalExportParts(source(householdPeople));

    expectImporterSafeParts(atLimit, 100, 100);
    expectImporterSafeParts(overLimit, 101, 101);
    if (atLimit.status !== 'success' || overLimit.status !== 'success') {
      throw new Error('expected success');
    }
    expect(atLimit.parts.map((part) => [part.rowCount, part.householdCount])).toEqual([[100, 100]]);
    expect(overLimit.parts.map((part) => [part.rowCount, part.householdCount])).toEqual([
      [100, 100],
      [1, 1],
    ]);
    expect(
      parsePeopleImport(new TextEncoder().encode(overLimit.parts[1].csv), { today: TODAY })
        .model?.households[0].key,
    ).toBe('household-1');
  });

  it('allows the exact UTF-8 byte boundary and starts a new part at one byte over', () => {
    const exactPeople = exactByteStandalonePeople(PEOPLE_IMPORT_LIMITS.maxBytes);
    const plusOnePeople = exactByteStandalonePeople(PEOPLE_IMPORT_LIMITS.maxBytes + 1);

    const exact = buildCanonicalExportParts(source(exactPeople));
    const plusOne = buildCanonicalExportParts(source(plusOnePeople));

    expectImporterSafeParts(exact, 200, 0);
    expectImporterSafeParts(plusOne, 200, 0);
    if (exact.status !== 'success' || plusOne.status !== 'success') throw new Error('expected success');
    expect(exact.parts).toHaveLength(1);
    expect(utf8Bytes(exact.parts[0].csv)).toBe(PEOPLE_IMPORT_LIMITS.maxBytes);
    expect(exact.parts[0].csv.length).toBeLessThan(PEOPLE_IMPORT_LIMITS.maxBytes);
    expect(plusOne.parts).toHaveLength(2);
  });

  it('never splits a household when adding its whole bundle would cross a part boundary', () => {
    const householdPeople = [
      person('bundle-primary', 'bundle-primary@example.com', {
        household: household('bundle-house', { name: 'Atomic Household' }),
      }),
      person('bundle-member', 'bundle-member@example.com', {
        household: household('bundle-house', { name: 'Atomic Household', primary: false }),
      }),
    ];
    const standalonePeople = Array.from({ length: 199 }, (_, index) =>
      person(`standalone-${index.toString().padStart(3, '0')}`, `standalone-${index}@example.com`),
    );
    const result = buildCanonicalExportParts(source([...standalonePeople, ...householdPeople]));

    expectImporterSafeParts(result, 201, 1);
    if (result.status !== 'success') throw new Error('expected success');
    expect(result.parts.map((part) => [part.rowCount, part.householdCount])).toEqual([
      [200, 1],
      [1, 0],
    ]);
    const householdKeysByPart = result.parts.map((part) =>
      parsePeopleImport(new TextEncoder().encode(part.csv), { today: TODAY }).model?.people
        .map((entry) => entry.household?.key)
        .filter(Boolean) ?? [],
    );
    expect(householdKeysByPart).toEqual([['household-1', 'household-1'], []]);
  });

  it('fails closed without partial CSV when one household cannot fit one importer file', () => {
    const hugeHouseholdPeople = Array.from({ length: 150 }, (_, index) => {
      const suffix = index.toString().padStart(3, '0');
      return person(`huge-${suffix}`, `huge-${suffix}@example.com`, {
        displayName: '😀'.repeat(80),
        firstName: '😀'.repeat(80),
        lastName: '😀'.repeat(80),
        phone: '😀'.repeat(40),
        address: '😀'.repeat(200),
        household: household('huge-household', {
          name: '😀'.repeat(80),
          address: '😀'.repeat(200),
          phone: '😀'.repeat(40),
          primary: index === 0,
        }),
      });
    });

    const result = buildCanonicalExportParts(source(hugeHouseholdPeople));

    expect(result).toEqual({
      status: 'repair_required',
      counts: { people: 150, dependents: 0, households: 1, issues: 1 },
    });
    expect(JSON.stringify(result)).not.toContain('csv');
  });
});
