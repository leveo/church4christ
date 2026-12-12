// How the newcomer and service-attendance modules classify every kind of constraint error the database can
// raise. The errors are real: each case makes the database refuse a write and hands that error object to the
// module through a database whose writes always fail with it. Run against D1
// (test/constraintErrors.d1.test.ts) and Postgres (test/pg/constraintErrors.pg.test.ts).
import { describe, expect, it } from 'vitest';
import type { AppDb, AppStatement } from '../../src/lib/appDb';
import { isCheckViolation, isForeignKeyViolation, isUniqueViolation } from '../../src/lib/dbErrors';
import { createNewcomerStatus } from '../../src/lib/newcomerDb';
import { getServiceCheckinLinkSnapshot } from '../../src/lib/serviceAttendanceDb';
import type { SessionUser } from '../../src/lib/types';

type Backend = 'd1' | 'postgres';
type Kind = 'unique' | 'foreign key' | 'check' | null;
type Both<T> = T | Record<Backend, T>;

interface ConstraintErrorCase {
  name: string;
  /** Runs as one batch, so everything before the refused statement rolls back. */
  statements: string[];
  /** Proves the statement failed for the intended reason. */
  raises: Both<RegExp>;
  code: string;
  kind: Both<Kind>;
  newcomer: Both<'NewcomerConflictError' | 'NewcomerPersistenceError'>;
  serviceAttendance: Both<'ServiceAttendanceConflictError' | 'ServiceAttendancePersistenceError'>;
}

const PERSON = `INSERT INTO people (id, display_name, email) VALUES (97001, 'Case Person', 'case-person@example.test')`;
const SERVICE = `INSERT INTO service_types (id, sort) VALUES (97001, 0)`;
const LINK = [
  PERSON,
  SERVICE,
  `INSERT INTO checkin_events (id, name) VALUES (97001, 'Case Event')`,
  `INSERT INTO service_type_checkin_events (service_type_id, checkin_event_id, starts_on, created_by_person_id)
   VALUES (97001, 97001, '2026-01-01', 97001)`,
];
const SUBMISSION = `INSERT INTO newcomer_submissions
  (id, name, email, phone, locale, visit_date, source, status_id, version, created_at, updated_at)
  VALUES ('97001000-0000-4000-8000-000000000001', 'Case Guest', 'case-guest@example.test', '+13125550199', 'en',
    '2026-08-10', 'staff', 50, 0, '2026-08-12 09:00:00', '2026-08-12 09:00:00')`;

export const CONSTRAINT_ERROR_CASES: ConstraintErrorCase[] = [
  {
    name: 'a UNIQUE constraint',
    statements: [PERSON, `INSERT INTO people (display_name, email) VALUES ('Other', 'case-person@example.test')`],
    raises: { d1: /UNIQUE constraint failed: people\.email/, postgres: /duplicate key value violates unique constraint/ },
    code: '23505',
    kind: 'unique',
    newcomer: 'NewcomerConflictError',
    serviceAttendance: 'ServiceAttendanceConflictError',
  },
  {
    name: 'a missing foreign-key parent',
    statements: [`INSERT INTO newcomer_status_i18n (status_id, locale, label) VALUES (97001, 'en', 'Label')`],
    raises: { d1: /FOREIGN KEY constraint failed/, postgres: /violates foreign key constraint/ },
    code: '23503',
    kind: 'foreign key',
    newcomer: 'NewcomerConflictError',
    serviceAttendance: 'ServiceAttendanceConflictError',
  },
  {
    name: 'an ON DELETE RESTRICT foreign key',
    statements: [
      `INSERT INTO newcomer_statuses (id, key, category, sort, active, is_initial) VALUES (50, 'case', 'open', 0, 1, 0)`,
      SUBMISSION,
      `DELETE FROM newcomer_statuses WHERE id = 50`,
    ],
    raises: { d1: /FOREIGN KEY constraint failed/, postgres: /violates foreign key constraint/ },
    code: '23503',
    kind: 'foreign key',
    newcomer: 'NewcomerConflictError',
    serviceAttendance: 'ServiceAttendanceConflictError',
  },
  {
    name: 'a CHECK constraint',
    statements: [SERVICE, `INSERT INTO service_checkin_link_state (service_type_id, revision) VALUES (97001, -1)`],
    raises: { d1: /CHECK constraint failed/, postgres: /violates check constraint/ },
    code: '23514',
    kind: 'check',
    newcomer: 'NewcomerConflictError',
    serviceAttendance: 'ServiceAttendancePersistenceError',
  },
  {
    // The backends disagree here: D1 marks every refused write SQLITE_CONSTRAINT, Postgres gives 23502 its own code.
    name: 'a NOT NULL constraint',
    statements: [`INSERT INTO people (display_name, email) VALUES (NULL, 'case-null@example.test')`],
    raises: { d1: /NOT NULL constraint failed/, postgres: /violates not-null constraint/ },
    code: '23502',
    kind: null,
    newcomer: { d1: 'NewcomerConflictError', postgres: 'NewcomerPersistenceError' },
    serviceAttendance: 'ServiceAttendancePersistenceError',
  },
  {
    // Postgres names the table in this message, and `newcomer_status_i18n` contains the trigger prefix the
    // newcomer module looks for, so the same kind of error is a conflict here.
    name: 'a NOT NULL constraint on a table named like a trigger',
    statements: [`INSERT INTO newcomer_status_i18n (status_id, locale, label) VALUES (1, 'en', NULL)`],
    raises: { d1: /NOT NULL constraint failed/, postgres: /relation "newcomer_status_i18n" violates not-null/ },
    code: '23502',
    kind: null,
    newcomer: 'NewcomerConflictError',
    serviceAttendance: 'ServiceAttendancePersistenceError',
  },
  {
    name: 'the newcomer status trigger',
    statements: ['DELETE FROM newcomer_statuses WHERE id = 1'],
    raises: /newcomer_status_immutable/,
    code: 'P0001',
    kind: null,
    newcomer: 'NewcomerConflictError',
    serviceAttendance: 'ServiceAttendancePersistenceError',
  },
  {
    name: 'the newcomer field trigger',
    statements: ['DELETE FROM newcomer_fields WHERE id = 1'],
    raises: /newcomer_field_immutable/,
    code: 'P0001',
    kind: null,
    newcomer: 'NewcomerConflictError',
    serviceAttendance: 'ServiceAttendancePersistenceError',
  },
  {
    // Its name matches neither trigger prefix the module lists, so only D1 (SQLITE_CONSTRAINT) calls it a conflict.
    name: 'the newcomer answers trigger',
    statements: [
      `INSERT INTO newcomer_answers (submission_id, field_id, value)
       VALUES ('97001000-0000-4000-8000-000000000001', 1, 'x')`,
    ],
    raises: /newcomer_answers_custom_only/,
    code: 'P0001',
    kind: null,
    newcomer: { d1: 'NewcomerConflictError', postgres: 'NewcomerPersistenceError' },
    serviceAttendance: 'ServiceAttendancePersistenceError',
  },
  {
    // Postgres raises this trigger with the unique-violation code; D1 can only give its name.
    name: 'the overlapping service link trigger',
    statements: [...LINK, LINK[3]],
    raises: /service_attendance_link_conflict/,
    code: '23505',
    kind: { d1: null, postgres: 'unique' },
    newcomer: 'NewcomerConflictError',
    serviceAttendance: 'ServiceAttendanceConflictError',
  },
  {
    // Postgres raises this trigger with the check-violation code.
    name: 'the immutable service link trigger',
    statements: [...LINK, 'DELETE FROM service_type_checkin_events WHERE service_type_id = 97001'],
    raises: /service_attendance_link_immutable/,
    code: '23514',
    kind: { d1: null, postgres: 'check' },
    newcomer: 'NewcomerConflictError',
    serviceAttendance: 'ServiceAttendancePersistenceError',
  },
  {
    name: 'a missing table (not a constraint)',
    statements: ['DELETE FROM case_table_that_does_not_exist'],
    raises: { d1: /no such table/, postgres: /does not exist/ },
    code: '42P01',
    kind: null,
    newcomer: 'NewcomerPersistenceError',
    serviceAttendance: 'ServiceAttendancePersistenceError',
  },
  {
    // Known flaw, kept as it is: for the same reason a schema error on such a table is a conflict on Postgres.
    name: 'a missing column on a table named like a trigger (not a constraint)',
    statements: ['UPDATE newcomer_status_i18n SET case_missing_column = 1'],
    raises: { d1: /no such column/, postgres: /relation "newcomer_status_i18n" does not exist/ },
    code: '42703',
    kind: null,
    newcomer: { d1: 'NewcomerPersistenceError', postgres: 'NewcomerConflictError' },
    serviceAttendance: 'ServiceAttendancePersistenceError',
  },
];

const superAdmin: SessionUser = {
  id: 97002, email: 'case-admin@example.test', displayName: 'Case Admin', role: 'admin', isAdmin: true, isEditor: false,
  finance: 0, memberTeamIds: [], leaderTeamIds: [], lang: 'en', isSuperAdmin: true, adminAreas: [],
};

/** The error the database itself raises for the statements, never a constructed one. */
export async function raiseRealError(db: AppDb, statements: string[]): Promise<unknown> {
  let raised: { error: unknown } | null = null;
  try {
    await db.batch(statements.map((statement) => db.prepare(statement)));
  } catch (error) {
    raised = { error };
  }
  if (!raised) throw new Error('the database accepted a statement this case expects it to refuse');
  return raised.error;
}

/** A database whose every write fails with `error`. */
function refusingDb(error: unknown): AppDb {
  const refuse = () => Promise.reject(error);
  const statement: AppStatement = { bind: () => statement, first: refuse, all: refuse, run: refuse };
  return { prepare: () => statement, batch: refuse };
}

const nameOf = (work: Promise<unknown>) => work.then(
  () => 'no error',
  (error: unknown) => (error as Error).constructor.name,
);

export function defineConstraintErrorCases(backend: Backend, getDb: () => AppDb): void {
  const pick = <T,>(value: Both<T>): T =>
    value !== null && typeof value === 'object' && backend in value
      ? (value as Record<Backend, T>)[backend]
      : value as T;

  describe(`constraint errors raised by ${backend}`, () => {
    it.each(CONSTRAINT_ERROR_CASES)('classifies $name', async (example) => {
      const error = await raiseRealError(getDb(), example.statements);
      expect((error as Error).message).toMatch(pick(example.raises));
      if (backend === 'postgres') expect((error as { code?: unknown }).code).toBe(example.code);

      const kind = pick(example.kind);
      expect({
        unique: isUniqueViolation(error),
        foreignKey: isForeignKeyViolation(error),
        check: isCheckViolation(error),
      }).toEqual({ unique: kind === 'unique', foreignKey: kind === 'foreign key', check: kind === 'check' });

      expect(await nameOf(createNewcomerStatus(refusingDb(error), superAdmin, {
        key: 'case_status', category: 'open', sort: 0, active: true, labelEn: 'Case', labelZh: 'Case',
      }))).toBe(pick(example.newcomer));
      expect(await nameOf(getServiceCheckinLinkSnapshot(refusingDb(error), 97001)))
        .toBe(pick(example.serviceAttendance));
    });
  });
}
