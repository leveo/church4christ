import { describe, expect, it } from 'vitest';
import { isUniqueViolation } from '../src/lib/dbErrors';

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
