import { describe, expect, it } from 'vitest';
import { isInvitationLink, signedOutCampus, withCampus } from '../src/lib/linkCampus';

describe('links in emails and their campus', () => {
  it('adds the campus to an address', () => {
    expect(withCampus('https://x.test/en/a', null)).toBe('https://x.test/en/a');
    expect(withCampus('/en/a', 'north')).toBe('/en/a?campus=north');
    expect(withCampus('/en/a?team=1', 'north')).toBe('/en/a?team=1&campus=north');
    expect(withCampus('/en/a?b=1#c', 'a&b')).toBe('/en/a?b=1&campus=a%26b#c');
  });

  it('knows the link of an invitation', () => {
    for (const path of ['/auth/invite/abc', '/auth/invite/abc/']) expect(isInvitationLink(path)).toBe(true);
    for (const path of ['/auth/abc', '/auth/invite', '/auth/invite/', '/auth/invite/a/b', '/x/auth/invite/abc', '/admin']) expect(isInvitationLink(path)).toBe(false);
  });

  it('opens only links that need no session as for somebody signed out', () => {
    for (const path of ['/respond/abc', '/respond/abc/', '/attendance/abc', '/recovery-veto/abc']) {
      expect(signedOutCampus(path, null)).toEqual({ slug: null, always: true });
      expect(signedOutCampus(path, 'north')).toEqual({ slug: null, always: true });
    }
    for (const path of ['/auth/abc', '/auth/invite/abc', '/cal/abc.ics', '/register/qr/1/A.png', '/register/manage', '/api/register/manage', '/signin', '/signup', '/recover', '/recover/', '/serve/apply', '/pledge/roof']) {
      expect(signedOutCampus(path, 'north')).toEqual({ slug: 'north', always: false });
      expect(signedOutCampus(path, null)).toBeNull();
    }
    for (const path of ['/', '/my', '/admin', '/respond', '/attendance/o/1', '/serve/plans/1', '/serve/apply/x', '/register/1', '/api/register/submit', '/kiosk/abc', '/give', '/auth/x/y', '/auth/invite/x/y', '/recover/x', '/recovery', '/recover-veto', '/x/recover']) {
      expect(signedOutCampus(path, 'north')).toBeNull();
      expect(signedOutCampus(path, null)).toBeNull();
    }
  });
});
