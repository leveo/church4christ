// The continuation cookie is client input. One that cannot be read gets the same "invalid" answer
// as a missing one, never a server error.
import { describe, expect, it } from 'vitest';
import { post } from './helpers';

const PATH = '/api/identity/continuation/complete';
const INVALID = '/en/identity/continue?error=invalid';

describe('identity continuation completion with an unreadable cookie', () => {
  it.each([
    ['no cookie', undefined],
    ['a well-encoded value that is not sealed', 'c4_identity_continuation=abc.def'],
    ['a truncated percent sequence', 'c4_identity_continuation=%E0%A4%A'],
    ['a lone percent sign', 'c4_identity_continuation=%'],
    ['bytes that are not UTF-8', 'c4_identity_continuation=%FF'],
    ['a bad encoding among other cookies', 'a=1; c4_identity_continuation=%zz; b=2'],
  ])('answers %s as invalid', async (_name, cookie) => {
    const res = await post(PATH, 'locale=en&code=123456', cookie ? { cookie } : {});
    expect({ status: res.status, location: res.headers.get('location') }).toEqual({ status: 303, location: INVALID });
    expect(res.headers.get('set-cookie')).toBeNull();
  });
});
