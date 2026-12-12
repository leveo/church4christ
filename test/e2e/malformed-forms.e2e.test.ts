// A POST whose body is not a readable form is the client's mistake, so a page
// answers 400, not 500. A sample of pages across areas, against the BUILT worker;
// test/node/formDataGuard.test.ts covers the rest of src/pages by source scan.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { post } from './helpers';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';

const SECRET = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;

/** A `cookie:` header carrying a freshly minted session JWT for a seeded person. */
async function sessionCookie(id: number, email: string): Promise<string> {
  const jwt = await mintSession(SECRET, { id, email, sessionEpoch: 0 });
  return `${SESSION_COOKIE}=${jwt}`;
}

const MALFORMED: [name: string, contentType: string, body: string][] = [
  ['a JSON body', 'application/json', '{}'],
  ['multipart without a boundary', 'multipart/form-data', 'x'],
  ['multipart whose boundary never appears', 'multipart/form-data; boundary=nope', 'x'],
];

// Seed people: 1 is an admin, 3 is a member.
type Who = 'admin' | 'member' | 'anonymous';
const PAGES: [area: string, path: string, who: Who][] = [
  ['admin content', '/admin/bulletins/1', 'admin'],
  ['admin content', '/admin/sermons/1', 'admin'],
  ['admin people', '/admin/people/3', 'admin'],
  ['admin serving', '/admin/ministries', 'admin'],
  ['admin serving', '/admin/teams', 'admin'],
  ['public', '/en/signin', 'anonymous'],
  ['public', '/en/serve/testimonies', 'anonymous'],
  ['emailed link', '/respond/not-a-token', 'anonymous'],
  ['member', '/en/my/blockouts', 'member'],
  ['member', '/en/profile', 'member'],
];

async function headersFor(who: Who): Promise<Record<string, string>> {
  if (who === 'admin') return { cookie: await sessionCookie(1, 'admin@example.com') };
  if (who === 'member') return { cookie: await sessionCookie(3, 'sarah.johnson@example.com') };
  return {};
}

describe('a POST body that is not a form', () => {
  it.each(PAGES)('%s: %s answers 400', async (_area, path, who) => {
    const headers = await headersFor(who);
    const statuses: Record<string, number> = {};
    for (const [name, contentType, body] of MALFORMED) {
      const res = await post(path, body, { ...headers, 'content-type': contentType });
      statuses[name] = res.status;
    }
    expect(statuses).toEqual(Object.fromEntries(MALFORMED.map(([name]) => [name, 400])));
  });

  // Control: the same pages still accept a readable form (one naming no action).
  it.each(PAGES)('%s: %s still handles a readable form', async (_area, path, who) => {
    const res = await post(path, 'unused=1', await headersFor(who));
    expect(res.status).toBeLessThan(400);
  });
});
