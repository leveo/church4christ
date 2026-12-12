import { isSupportedLocale } from './locales';
import { assertSnapshotBatchSupport, readSnapshotBatch, type AppDb } from './appDb';
import type { DbBackend } from './dbProvider';
import { PEOPLE_EXPORT_LIMITS } from './peopleExport';
import type {
  CanonicalPersonOrderPerson,
  CanonicalPeopleExportDependent,
  CanonicalPeopleExportHouseholdReference,
  CanonicalPeopleExportPerson,
  CanonicalPeopleExportSource,
} from './peopleExport';
import type {
  PastoralNotesExportSource,
  PastoralNotesExportSourceNote,
} from './pastoralNotesExport';
import { MEMBERSHIP_STATUSES, type MembershipStatus } from './validate';

export const PEOPLE_EXPORT_SNAPSHOT_LIMITS = {
  maxCanonicalBytes: 8 * 1024 * 1024,
  /** People, households, and memberships each. */
  maxCanonicalRowsPerKind: PEOPLE_EXPORT_LIMITS.maxDataRows,
  maxNotesBytes: 10 * 1024 * 1024,
  /** Notes, and the people and memberships that put them in order. */
  maxNotesRowsPerKind: 5_000,
} as const;

// One row over the limit proves that the directory is too large.
const CANONICAL_FETCH_LIMIT = PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxCanonicalRowsPerKind + 1;
const NOTES_FETCH_LIMIT = PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxNotesRowsPerKind + 1;

type DbRow = Record<string, unknown>;

const CANONICAL_PERSON_FIELDS = [
  'first_name',
  'last_name',
  'display_name',
  'email',
  'phone',
  'lang',
  'birthday',
  'address',
  'membership_status',
  'joined_on',
] as const;
const CANONICAL_PERSON_PROJECTED_FIELDS = CANONICAL_PERSON_FIELDS.filter(
  (field) => field !== 'lang' && field !== 'membership_status',
);
const CANONICAL_HOUSEHOLD_FIELDS = ['name', 'address', 'phone'] as const;
const CANONICAL_MEMBERSHIP_FIELDS = ['display_name'] as const;

function byteLengthSql(backend: DbBackend, expression: string): string {
  return backend === 'd1'
    ? `length(CAST(COALESCE(${expression}, '') AS BLOB))`
    : `octet_length(COALESCE(${expression}, ''))`;
}

function rowByteSumSql(
  backend: DbBackend,
  alias: string,
  fields: readonly string[],
): string {
  return fields.map((field) => byteLengthSql(backend, `${alias}.${field}`)).join(' + ');
}

function canonicalStatsCtesSql(backend: DbBackend): string {
  const peopleBytes = rowByteSumSql(backend, 'p', CANONICAL_PERSON_FIELDS);
  const householdBytes = rowByteSumSql(backend, 'h', CANONICAL_HOUSEHOLD_FIELDS);
  const membershipBytes = rowByteSumSql(backend, 'm', CANONICAL_MEMBERSHIP_FIELDS);
  return `
    export_people AS (
      SELECT p.id, p.first_name, p.last_name, p.display_name, p.email, p.phone,
             p.lang, p.birthday, p.address, p.membership_status, p.joined_on,
             p.active
      FROM people p
      WHERE p.deleted_at IS NULL
      ORDER BY p.id
      LIMIT ${CANONICAL_FETCH_LIMIT}
    ),
    export_households AS (
      SELECT h.id, h.name, h.address, h.phone
      FROM households h
      WHERE h.deleted_at IS NULL
      ORDER BY h.id
      LIMIT ${CANONICAL_FETCH_LIMIT}
    ),
    export_memberships AS (
      SELECT hm.id, hm.display_name
      FROM household_members hm
      LEFT JOIN households h ON h.id = hm.household_id
      LEFT JOIN people p ON p.id = hm.person_id
      WHERE (h.id IS NULL OR h.deleted_at IS NULL)
        AND (hm.person_id IS NULL OR p.id IS NULL OR p.deleted_at IS NULL)
      ORDER BY hm.id
      LIMIT ${CANONICAL_FETCH_LIMIT}
    ),
    people_stats AS (
      SELECT COUNT(*) AS people_count,
             COALESCE(SUM(${peopleBytes}), 0) AS people_bytes
      FROM export_people p
    ),
    household_stats AS (
      SELECT COUNT(*) AS households_count,
             COALESCE(SUM(${householdBytes}), 0) AS household_bytes
      FROM export_households h
    ),
    membership_stats AS (
      SELECT COUNT(*) AS memberships_count,
             COALESCE(SUM(${membershipBytes}), 0) + COUNT(*) * 5 AS membership_bytes
      FROM export_memberships m
    ),
    -- Computed once: on tables without planner statistics (a new or restored database), Postgres
    -- otherwise computes it again for every row of the query that joins it.
    export_stats AS MATERIALIZED (
      SELECT people_count, households_count, memberships_count,
             people_bytes + household_bytes + membership_bytes AS total_bytes
      FROM people_stats CROSS JOIN household_stats CROSS JOIN membership_stats
    )
  `;
}

function notesStatsCtesSql(backend: DbBackend): string {
  const notesBytes = rowByteSumSql(backend, 'n', ['author_email', 'body', 'created_at']);
  const emailBytes = byteLengthSql(backend, 'n.person_email');
  const orderPeopleBytes = byteLengthSql(backend, 'p.email');
  const orderMembershipBytes = rowByteSumSql(backend, 'm', [
    'household_name',
    'household_address',
    'household_phone',
  ]);
  return `
    export_notes AS (
      SELECT n.id, n.person_id, n.author_email, n.body, n.created_at,
             p.email AS person_email
      FROM person_notes n
      JOIN people p ON p.id = n.person_id
      WHERE n.deleted_at IS NULL AND p.deleted_at IS NULL
      ORDER BY n.id
      LIMIT ${NOTES_FETCH_LIMIT}
    ),
    export_order_people AS (
      SELECT p.id, p.email
      FROM people p
      WHERE p.deleted_at IS NULL
      ORDER BY p.id
      LIMIT ${NOTES_FETCH_LIMIT}
    ),
    export_order_memberships AS (
      SELECT hm.id, hm.person_id, hm.household_id, hm.role, hm.is_primary,
             h.name AS household_name, h.address AS household_address,
             h.phone AS household_phone,
             CASE WHEN h.id IS NULL THEN 0 ELSE 1 END AS household_exists
      FROM household_members hm
      JOIN people p ON p.id = hm.person_id AND p.deleted_at IS NULL
      LEFT JOIN households h ON h.id = hm.household_id
      WHERE h.id IS NULL OR h.deleted_at IS NULL
      ORDER BY hm.id
      LIMIT ${NOTES_FETCH_LIMIT}
    ),
    notes_stats AS (
      SELECT COUNT(*) AS notes_count,
             COALESCE(SUM(${notesBytes} + ${emailBytes}), 0) AS notes_bytes
      FROM export_notes n
    ),
    order_people_stats AS (
      SELECT COUNT(*) AS order_people_count,
             COALESCE(SUM(${orderPeopleBytes}), 0) AS order_people_bytes
      FROM export_order_people p
    ),
    order_membership_stats AS (
      SELECT COUNT(*) AS order_memberships_count,
             COALESCE(SUM(${orderMembershipBytes}), 0) + COUNT(*) * 12 AS order_membership_bytes
      FROM export_order_memberships m
    ),
    export_stats AS MATERIALIZED (
      SELECT notes_count, order_people_count, order_memberships_count,
             notes_bytes + order_people_bytes + order_membership_bytes AS total_bytes
      FROM notes_stats CROSS JOIN order_people_stats CROSS JOIN order_membership_stats
    )
  `;
}

const CANONICAL_GATE = `
  export_stats.total_bytes <= ?
  AND export_stats.people_count <= ${PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxCanonicalRowsPerKind}
  AND export_stats.households_count <= ${PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxCanonicalRowsPerKind}
  AND export_stats.memberships_count <= ${PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxCanonicalRowsPerKind}
`;

const NOTES_GATE = `
  export_stats.total_bytes <= ?
  AND export_stats.notes_count <= ${PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxNotesRowsPerKind}
  AND export_stats.order_people_count <= ${PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxNotesRowsPerKind}
  AND export_stats.order_memberships_count <= ${PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxNotesRowsPerKind}
`;

function safeText(expression: string, alias: string, maxCharacters: number): string {
  return `CASE WHEN length(${expression}) <= ${maxCharacters} THEN ${expression} ELSE NULL END AS ${alias},
             CASE WHEN ${expression} IS NULL OR length(${expression}) <= ${maxCharacters} THEN 1 ELSE 0 END AS ${alias}_valid`;
}

interface CanonicalSnapshotStats {
  people_count: number;
  households_count: number;
  memberships_count: number;
  total_bytes: number;
}

interface NotesSnapshotStats {
  notes_count: number;
  order_people_count: number;
  order_memberships_count: number;
  total_bytes: number;
}

function parseBoundedDbInteger(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (
    typeof value !== 'string'
    || value.length > String(Number.MAX_SAFE_INTEGER).length
    || !/^(?:0|[1-9]\d*)$/.test(value)
  ) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function canonicalStats(value: unknown): CanonicalSnapshotStats | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as DbRow;
  const peopleCount = parseBoundedDbInteger(row.people_count);
  const householdsCount = parseBoundedDbInteger(row.households_count);
  const membershipsCount = parseBoundedDbInteger(row.memberships_count);
  const totalBytes = parseBoundedDbInteger(row.total_bytes);
  if (peopleCount === null || householdsCount === null || membershipsCount === null || totalBytes === null) {
    return null;
  }
  return {
    people_count: peopleCount,
    households_count: householdsCount,
    memberships_count: membershipsCount,
    total_bytes: totalBytes,
  };
}

function notesStats(value: unknown): NotesSnapshotStats | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as DbRow;
  const notesCount = parseBoundedDbInteger(row.notes_count);
  const orderPeopleCount = parseBoundedDbInteger(row.order_people_count);
  const orderMembershipsCount = parseBoundedDbInteger(row.order_memberships_count);
  const totalBytes = parseBoundedDbInteger(row.total_bytes);
  if (
    notesCount === null
    || orderPeopleCount === null
    || orderMembershipsCount === null
    || totalBytes === null
  ) return null;
  return {
    notes_count: notesCount,
    order_people_count: orderPeopleCount,
    order_memberships_count: orderMembershipsCount,
    total_bytes: totalBytes,
  };
}

function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function zeroOrOne(value: unknown): value is 0 | 1 {
  return value === 0 || value === 1;
}

function membershipStatus(value: unknown): value is MembershipStatus {
  return (MEMBERSHIP_STATUSES as readonly unknown[]).includes(value);
}

function projectionsValid(row: DbRow, fields: readonly string[]): boolean {
  return fields.every((field) => row[`${field}_valid`] === 1);
}

interface SafePerson {
  id: number;
  export: Omit<CanonicalPeopleExportPerson, 'household'>;
}

interface SafeHousehold {
  id: number;
  stableKey: string;
  name: string;
  address: string | null;
  phone: string | null;
}

interface SafeMembership {
  id: number;
  householdId: number;
  personId: number | null;
  displayName: string;
  role: 'adult' | 'child';
  primary: boolean;
  householdExists: boolean;
  householdLive: boolean;
  personExists: boolean;
  personLive: boolean;
}

function safePerson(row: DbRow): SafePerson | null {
  if (
    !positiveInteger(row.id)
    || typeof row.first_name !== 'string'
    || typeof row.last_name !== 'string'
    || typeof row.display_name !== 'string'
    || typeof row.email !== 'string'
    || !nullableString(row.phone)
    || !zeroOrOne(row.active)
    || (row.lang !== null && !isSupportedLocale(row.lang))
    || !nullableString(row.birthday)
    || !nullableString(row.address)
    || !membershipStatus(row.membership_status)
    || !nullableString(row.joined_on)
  ) return null;
  return {
    id: row.id,
    export: {
      stableKey: `person-${row.id}`,
      displayName: row.display_name,
      email: row.email,
      firstName: row.first_name,
      lastName: row.last_name,
      phone: row.phone,
      language: row.lang,
      membershipStatus: row.membership_status,
      birthday: row.birthday,
      joinedOn: row.joined_on,
      address: row.address,
      active: row.active === 1,
    },
  };
}

function safeHousehold(row: DbRow): SafeHousehold | null {
  if (
    !positiveInteger(row.id)
    || typeof row.name !== 'string'
    || !nullableString(row.address)
    || !nullableString(row.phone)
  ) return null;
  return {
    id: row.id,
    stableKey: `household-${row.id}`,
    name: row.name,
    address: row.address,
    phone: row.phone,
  };
}

function safeMembership(row: DbRow): SafeMembership | null {
  if (
    !positiveInteger(row.id)
    || !positiveInteger(row.household_id)
    || (row.person_id !== null && !positiveInteger(row.person_id))
    || typeof row.display_name !== 'string'
    || (row.role !== 'adult' && row.role !== 'child')
    || !zeroOrOne(row.is_primary)
    || !zeroOrOne(row.household_exists)
    || !zeroOrOne(row.household_live)
    || !zeroOrOne(row.person_exists)
    || !zeroOrOne(row.person_live)
  ) return null;
  return {
    id: row.id,
    householdId: row.household_id,
    personId: row.person_id,
    displayName: row.display_name,
    role: row.role,
    primary: row.is_primary === 1,
    householdExists: row.household_exists === 1,
    householdLive: row.household_live === 1,
    personExists: row.person_exists === 1,
    personLive: row.person_live === 1,
  };
}

/** Read one cross-backend snapshot and convert internal IDs only to file-local-safe stable keys. */
export async function loadCanonicalPeopleExport(
  db: AppDb,
  today: string,
  backend: DbBackend,
): Promise<CanonicalPeopleExportSource> {
  assertSnapshotBatchSupport(db, backend);
  const statsCtes = canonicalStatsCtesSql(backend);
  const [statsResult, peopleResult, householdsResult, membershipsResult] = await readSnapshotBatch<DbRow>(db, backend, [
    db.prepare(`WITH ${statsCtes}
      SELECT people_count, households_count, memberships_count, total_bytes
      FROM export_stats
    `),
    db.prepare(`WITH ${statsCtes}
      SELECT p.id,
             ${safeText('p.first_name', 'first_name', 80)},
             ${safeText('p.last_name', 'last_name', 80)},
             ${safeText('p.display_name', 'display_name', 80)},
             ${safeText('p.email', 'email', 320)},
             ${safeText('p.phone', 'phone', 40)},
             p.active, p.lang,
             ${safeText('p.birthday', 'birthday', 10)},
             ${safeText('p.address', 'address', 200)},
             p.membership_status,
             ${safeText('p.joined_on', 'joined_on', 10)}
      FROM export_people p CROSS JOIN export_stats
      WHERE ${CANONICAL_GATE}
      ORDER BY p.id
      LIMIT ${CANONICAL_FETCH_LIMIT}
    `).bind(PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxCanonicalBytes),
    db.prepare(`WITH ${statsCtes}
      SELECT h.id,
             ${safeText('h.name', 'name', 80)},
             ${safeText('h.address', 'address', 200)},
             ${safeText('h.phone', 'phone', 40)}
      FROM export_households h CROSS JOIN export_stats
      WHERE ${CANONICAL_GATE}
      ORDER BY h.id
      LIMIT ${CANONICAL_FETCH_LIMIT}
    `).bind(PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxCanonicalBytes),
    db.prepare(`WITH ${statsCtes}
      SELECT hm.id, hm.household_id, hm.person_id,
             ${safeText('m.display_name', 'display_name', 80)},
             hm.role, hm.is_primary,
             CASE WHEN h.id IS NULL THEN 0 ELSE 1 END AS household_exists,
             CASE WHEN h.id IS NOT NULL AND h.deleted_at IS NULL THEN 1 ELSE 0 END AS household_live,
             CASE WHEN hm.person_id IS NULL OR p.id IS NOT NULL THEN 1 ELSE 0 END AS person_exists,
             CASE WHEN hm.person_id IS NULL OR (p.id IS NOT NULL AND p.deleted_at IS NULL) THEN 1 ELSE 0 END AS person_live
      FROM export_memberships m
      JOIN household_members hm ON hm.id = m.id
      LEFT JOIN households h ON h.id = hm.household_id
      LEFT JOIN people p ON p.id = hm.person_id
      CROSS JOIN export_stats
      WHERE ${CANONICAL_GATE}
      ORDER BY hm.id
      LIMIT ${CANONICAL_FETCH_LIMIT}
    `).bind(PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxCanonicalBytes),
  ]);

  const stats = canonicalStats(statsResult.results[0]);
  let integrityIssues = stats === null ? 1 : 0;
  if (stats !== null && (
    stats.people_count > PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxCanonicalRowsPerKind
    || stats.households_count > PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxCanonicalRowsPerKind
    || stats.memberships_count > PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxCanonicalRowsPerKind
    || stats.total_bytes > PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxCanonicalBytes
  )) integrityIssues += 1;
  if (
    peopleResult.results.length >= CANONICAL_FETCH_LIMIT
    || householdsResult.results.length >= CANONICAL_FETCH_LIMIT
    || membershipsResult.results.length >= CANONICAL_FETCH_LIMIT
  ) integrityIssues += 1;

  const peopleById = new Map<number, SafePerson>();
  for (const row of peopleResult.results) {
    const projectionIssue = !projectionsValid(row, CANONICAL_PERSON_PROJECTED_FIELDS);
    if (projectionIssue) integrityIssues += 1;
    const person = safePerson(row);
    if (!person) {
      if (!projectionIssue) integrityIssues += 1;
      continue;
    }
    if (peopleById.has(person.id)) {
      integrityIssues += 1;
      continue;
    }
    peopleById.set(person.id, person);
  }

  const householdsById = new Map<number, SafeHousehold>();
  for (const row of householdsResult.results) {
    const projectionIssue = !projectionsValid(row, CANONICAL_HOUSEHOLD_FIELDS);
    if (projectionIssue) integrityIssues += 1;
    const household = safeHousehold(row);
    if (!household) {
      if (!projectionIssue) integrityIssues += 1;
      continue;
    }
    if (householdsById.has(household.id)) {
      integrityIssues += 1;
      continue;
    }
    householdsById.set(household.id, household);
  }

  const membershipByPerson = new Map<number, SafeMembership>();
  const dependents: CanonicalPeopleExportDependent[] = [];
  const liveHouseholdsWithExportableMembership = new Set<number>();
  for (const row of membershipsResult.results) {
    const projectionIssue = !projectionsValid(row, CANONICAL_MEMBERSHIP_FIELDS);
    if (projectionIssue) integrityIssues += 1;
    const membership = safeMembership(row);
    if (!membership) {
      if (!projectionIssue) integrityIssues += 1;
      continue;
    }
    if (!membership.householdExists) {
      integrityIssues += 1;
      continue;
    }
    if (!membership.householdLive) {
      continue;
    }
    const household = householdsById.get(membership.householdId);
    if (!household) {
      integrityIssues += 1;
      continue;
    }
    if (membership.personId === null) {
      dependents.push({
        stableKey: `dependent-${membership.id}`,
        displayName: membership.displayName,
        household: {
          stableKey: household.stableKey,
          name: household.name,
          address: household.address,
          phone: household.phone,
          role: membership.role,
        },
      });
      liveHouseholdsWithExportableMembership.add(household.id);
      continue;
    }
    if (!membership.personExists) {
      integrityIssues += 1;
      continue;
    }
    if (!membership.personLive) continue;
    if (!peopleById.has(membership.personId)) {
      integrityIssues += 1;
      continue;
    }
    if (membershipByPerson.has(membership.personId)) {
      integrityIssues += 1;
      continue;
    }
    membershipByPerson.set(membership.personId, membership);
    liveHouseholdsWithExportableMembership.add(household.id);
  }

  for (const householdId of householdsById.keys()) {
    if (!liveHouseholdsWithExportableMembership.has(householdId)) integrityIssues += 1;
  }

  const people: CanonicalPeopleExportPerson[] = [];
  for (const person of peopleById.values()) {
    const membership = membershipByPerson.get(person.id);
    let household: CanonicalPeopleExportHouseholdReference | null = null;
    if (membership) {
      const source = householdsById.get(membership.householdId);
      if (!source) {
        integrityIssues += 1;
      } else {
        household = {
          stableKey: source.stableKey,
          name: source.name,
          address: source.address,
          phone: source.phone,
          role: membership.role,
          primary: membership.primary,
        };
      }
    }
    people.push({ ...person.export, household });
  }

  return {
    today,
    people,
    dependents,
    ...(integrityIssues > 0 ? { integrityIssues } : {}),
  };
}

function notesSourceRow(row: DbRow): { note: PastoralNotesExportSourceNote; valid: boolean } {
  const valid = projectionsValid(row, ['person_email', 'author_attribution', 'body', 'created_at'])
    && positiveInteger(row.note_id)
    && positiveInteger(row.person_id)
    && typeof row.person_email === 'string'
    && typeof row.author_attribution === 'string'
    && typeof row.body === 'string'
    && typeof row.created_at === 'string';
  return {
    note: {
      stableKey: positiveInteger(row.note_id) ? `note-${row.note_id}` : '',
      personStableKey: positiveInteger(row.person_id) ? `person-${row.person_id}` : '',
      personEmail: typeof row.person_email === 'string' ? row.person_email : '',
      authorAttribution: typeof row.author_attribution === 'string' ? row.author_attribution : '',
      body: typeof row.body === 'string' ? row.body : '',
      createdAt: typeof row.created_at === 'string' ? row.created_at : '',
    },
    valid,
  };
}

function notesOrderPersonRow(row: DbRow): {
  personId: number | null;
  person: CanonicalPersonOrderPerson | null;
  valid: boolean;
} {
  const personId = positiveInteger(row.person_id) ? row.person_id : null;
  const membershipAbsent = row.membership_id === null;
  const baseValid = personId !== null
    && projectionsValid(row, ['person_email'])
    && typeof row.person_email === 'string';
  if (membershipAbsent) {
    return {
      personId,
      person: baseValid ? {
        stableKey: `person-${personId}`,
        email: row.person_email as string,
        household: null,
      } : null,
      valid: baseValid,
    };
  }

  const membershipValid = positiveInteger(row.membership_id)
    && positiveInteger(row.household_id)
    && row.household_exists === 1
    && projectionsValid(row, ['household_name', 'household_address', 'household_phone'])
    && typeof row.household_name === 'string'
    && nullableString(row.household_address)
    && nullableString(row.household_phone)
    && (row.role === 'adult' || row.role === 'child')
    && zeroOrOne(row.is_primary);
  const valid = baseValid && membershipValid;
  return {
    personId,
    person: valid ? {
      stableKey: `person-${personId}`,
      email: row.person_email as string,
      household: {
        stableKey: `household-${row.household_id as number}`,
        name: row.household_name as string,
        address: row.household_address as string | null,
        phone: row.household_phone as string | null,
        role: row.role as 'adult' | 'child',
        primary: row.is_primary === 1,
      },
    } : null,
    valid,
  };
}

/** Load live notes plus a minimal all-live-People ordering projection in one bounded snapshot. */
export async function loadPastoralNotesExport(
  db: AppDb,
  backend: DbBackend,
): Promise<PastoralNotesExportSource> {
  assertSnapshotBatchSupport(db, backend);
  const statsCtes = notesStatsCtesSql(backend);
  const [statsResult, result, orderResult] = await readSnapshotBatch<DbRow>(db, backend, [
    db.prepare(`WITH ${statsCtes}
      SELECT notes_count, order_people_count, order_memberships_count, total_bytes
      FROM export_stats
    `),
    db.prepare(`WITH ${statsCtes}
      SELECT n.id AS note_id, n.person_id,
             ${safeText('n.person_email', 'person_email', 320)},
             ${safeText('n.author_email', 'author_attribution', 320)},
             ${safeText('n.body', 'body', 4000)},
             ${safeText('n.created_at', 'created_at', 19)}
      FROM export_notes n
      CROSS JOIN export_stats
      WHERE ${NOTES_GATE}
      ORDER BY n.id
      LIMIT ${NOTES_FETCH_LIMIT}
    `).bind(PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxNotesBytes),
    db.prepare(`WITH ${statsCtes}
      SELECT p.id AS person_id,
             ${safeText('p.email', 'person_email', 320)},
             m.id AS membership_id, m.household_id, m.role, m.is_primary,
             m.household_exists,
             ${safeText('m.household_name', 'household_name', 80)},
             ${safeText('m.household_address', 'household_address', 200)},
             ${safeText('m.household_phone', 'household_phone', 40)}
      FROM export_order_people p
      LEFT JOIN export_order_memberships m ON m.person_id = p.id
      CROSS JOIN export_stats
      WHERE ${NOTES_GATE}
      ORDER BY p.id, m.id
      LIMIT ${NOTES_FETCH_LIMIT}
    `).bind(PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxNotesBytes),
  ]);
  const mapped = result.results.map(notesSourceRow);
  const mappedOrder = orderResult.results.map(notesOrderPersonRow);
  const stats = notesStats(statsResult.results[0]);
  let integrityIssues = mapped.filter((row) => !row.valid).length
    + mappedOrder.filter((row) => !row.valid).length;
  if (stats === null) integrityIssues += 1;
  else if (
    stats.notes_count > PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxNotesRowsPerKind
    || stats.order_people_count > PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxNotesRowsPerKind
    || stats.order_memberships_count > PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxNotesRowsPerKind
    || stats.total_bytes > PEOPLE_EXPORT_SNAPSHOT_LIMITS.maxNotesBytes
  ) integrityIssues += 1;
  if (
    result.results.length >= NOTES_FETCH_LIMIT
    || orderResult.results.length >= NOTES_FETCH_LIMIT
  ) integrityIssues += 1;

  const peopleOrderById = new Map<number, CanonicalPersonOrderPerson>();
  for (const row of mappedOrder) {
    if (!row.valid || row.personId === null || row.person === null) continue;
    if (peopleOrderById.has(row.personId)) {
      integrityIssues += 1;
      continue;
    }
    peopleOrderById.set(row.personId, row.person);
  }
  return {
    notes: mapped.map((row) => row.note),
    peopleOrder: [...peopleOrderById.values()],
    ...(integrityIssues > 0 ? { integrityIssues } : {}),
  };
}
