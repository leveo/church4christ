import { describe, expect, it } from 'vitest';
import {
  databaseErrorMentions,
  isCheckViolation,
  isForeignKeyViolation,
  isUniqueViolation,
} from '../src/lib/dbErrors';

const D1 = 'D1_ERROR: UNIQUE constraint failed: people.email: SQLITE_CONSTRAINT';
const PG = 'duplicate key value violates unique constraint "people_email_key"';

const shapes: [string, unknown][] = [
  ['a D1 Error', new Error(D1)],
  ['D1 text in another case', new Error('unique constraint FAILED: people.email')],
  ['a thrown string', D1],
  ['a plain object with a D1 message', { message: D1 }],
  ['a Postgres code on an Error', Object.assign(new Error('insert failed'), { code: '23505' })],
  ['a Postgres code on a plain object', { code: '23505' }],
  ['a Postgres message without a code', new Error(PG)],
  ['a plain object with a Postgres message', { message: PG }],
  ['an object whose only text is toString()', { toString: () => D1 }],
  ['a null-prototype object with the code', Object.assign(Object.create(null), { code: '23505' })],
];

describe('isUniqueViolation', () => {
  it.each(shapes)('accepts %s', (_name, error) => {
    expect(isUniqueViolation(error)).toBe(true);
  });

  it.each(shapes)('accepts %s as the cause, at any depth', (_name, error) => {
    expect(isUniqueViolation(new Error('batch failed', { cause: error }))).toBe(true);
    expect(isUniqueViolation({ cause: { cause: error } })).toBe(true);
  });

  it('reads the cause of an object that cannot be turned into a string', () => {
    expect(isUniqueViolation(Object.assign(Object.create(null), { cause: new Error(D1) }))).toBe(true);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an unrelated error', new Error('boom')],
    ['a foreign-key violation', Object.assign(new Error('FOREIGN KEY constraint failed'), { code: '23503' })],
    ['a check violation', { code: '23514', message: 'violates check constraint' }],
    ['a null-prototype object', Object.create(null)],
  ])('rejects %s', (_name, error) => {
    expect(isUniqueViolation(error)).toBe(false);
  });

  it('rejects a cyclic cause chain without looping', () => {
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    Object.assign(a, { cause: b });
    expect(isUniqueViolation(a)).toBe(false);
  });

  const unreadable = () => {
    throw new Error('nope');
  };

  it('still matches when a different property cannot be read', () => {
    expect(isUniqueViolation(Object.defineProperty({ toString: () => D1 }, 'code', { get: unreadable }))).toBe(true);
    expect(isUniqueViolation(Object.defineProperty({ code: '23505' }, 'cause', { get: unreadable }))).toBe(true);
    expect(isUniqueViolation(Object.defineProperty({ code: '23505' }, 'message', { get: unreadable }))).toBe(true);
  });

  it('returns false instead of throwing when a property cannot be read', () => {
    const hostile = Object.defineProperty({}, 'code', {
      get() {
        throw new Error('nope');
      },
    });
    expect(isUniqueViolation(hostile)).toBe(false);
  });
});

describe('isForeignKeyViolation and isCheckViolation', () => {
  const FOREIGN_KEY: unknown[] = [
    new Error('D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT'),
    { code: '23503' },
    new Error('insert or update on table "a" violates foreign key constraint "a_b_fkey"'),
    // PostgreSQL 18 reports a RESTRICT violation with its own code and wording.
    { code: '23001' },
    new Error('update or delete on table "b" violates RESTRICT setting of foreign key constraint "a_b_fkey" on table "a"'),
  ];
  const CHECK: unknown[] = [
    new Error('D1_ERROR: CHECK constraint failed: revision >= 0: SQLITE_CONSTRAINT'),
    { code: '23514' },
    new Error('new row for relation "a" violates check constraint "a_check"'),
  ];

  it('each accept their own kind, also as a cause, and no other kind', () => {
    for (const error of FOREIGN_KEY) {
      expect([isForeignKeyViolation(error), isCheckViolation(error), isUniqueViolation(error)]).toEqual([true, false, false]);
      expect(isForeignKeyViolation(new Error('batch failed', { cause: error }))).toBe(true);
    }
    for (const error of CHECK) {
      expect([isForeignKeyViolation(error), isCheckViolation(error), isUniqueViolation(error)]).toEqual([false, true, false]);
      expect(isCheckViolation(new Error('batch failed', { cause: error }))).toBe(true);
    }
    expect(isForeignKeyViolation(new Error(D1)) || isCheckViolation(new Error(D1))).toBe(false);
  });

  it.each([
    ['null', null],
    ['an unrelated error', new Error('boom')],
    ['a NOT NULL violation', { code: '23502', message: 'violates not-null constraint' }],
    ['a D1 NOT NULL violation', new Error('NOT NULL constraint failed: a.b: SQLITE_CONSTRAINT')],
  ])('reject %s', (_name, error) => {
    expect(isForeignKeyViolation(error)).toBe(false);
    expect(isCheckViolation(error)).toBe(false);
  });
});

describe('databaseErrorMentions', () => {
  it('finds any of the texts in the error or its causes, and is exact about case', () => {
    const error = new Error('batch failed', { cause: new Error('D1_ERROR: link_conflict: SQLITE_CONSTRAINT') });
    expect(databaseErrorMentions(error, 'other', 'link_conflict')).toBe(true);
    expect(databaseErrorMentions(error, 'LINK_CONFLICT')).toBe(false);
    expect(databaseErrorMentions(error)).toBe(false);
    expect(databaseErrorMentions(null, 'link_conflict')).toBe(false);
    expect(databaseErrorMentions(Object.create(null), 'link_conflict')).toBe(false);
  });
});
