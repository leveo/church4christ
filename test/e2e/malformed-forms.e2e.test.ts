// A POST whose body is not a readable form is the client's mistake, so a page
// answers 400, not 500. A sample of pages across areas, against the BUILT worker;
// test/node/formDataGuard.test.ts covers the rest of src/pages by source scan.
import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { post } from './helpers';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { createIdentityMergeOperation } from '../../src/lib/identityMergeExecution';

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
  // Pages that read the post inside a broad try.
  ['admin engagement', '/admin/activity-score', 'admin'],
  ['admin people', '/admin/people/identity/merge', 'admin'],
  ['member', '/en/my/workflows', 'member'],
  ['member', '/en/my/events/9700', 'member'],
  ['public', '/en/register/920', 'anonymous'],
];

let mergeOperationPath = '';

beforeAll(async () => {
  // A registration of member 3's own, for /my/events/9700.
  await env.DB.prepare(
    `INSERT INTO registrations (id, event_id, person_id, name, email, submission_key, party_size, status)
     VALUES (9700, 930, 3, 'Sarah Johnson', 'sarah.johnson@example.com', 'malformed-forms', 1, 'confirmed')`,
  ).run();
  // A confirmed duplicate pair, so a merge operation page exists.
  await env.DB.batch([
    env.DB.prepare("INSERT INTO people (id, display_name, email) VALUES (9701, 'Merge Loser', 'merge-loser@example.test')"),
    env.DB.prepare("INSERT INTO people (id, display_name, email) VALUES (9702, 'Merge Keeper', 'merge-keeper@example.test')"),
    env.DB.prepare('DELETE FROM campus_memberships WHERE person_id IN (9701, 9702)'),
    env.DB.prepare(
      `INSERT INTO identity_resolution_cases (id, campus_id, person_a_id, person_b_id, score, risk, state, version)
       VALUES (9703, 1, 9701, 9702, 99, 'normal', 'same_person', 1)`,
    ),
  ]);
  const { operationId } = await createIdentityMergeOperation(env.DB, {
    backend: 'd1',
    caseId: 9703,
    loserPersonId: 9701,
    canonicalPersonId: 9702,
    requestedByPersonId: 1,
    scope: { kind: 'global' },
    now: new Date().toISOString(),
  });
  mergeOperationPath = `/admin/people/identity/merge/${operationId}`;
});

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

async function malformedStatuses(path: string, who: Who): Promise<Record<string, number>> {
  const headers = await headersFor(who);
  const statuses: Record<string, number> = {};
  for (const [name, contentType, body] of MALFORMED) {
    const res = await post(path, body, { ...headers, 'content-type': contentType });
    statuses[name] = res.status;
  }
  return statuses;
}

const ALL_400 = Object.fromEntries(MALFORMED.map(([name]) => [name, 400]));

describe('a POST body that is not a form, on a merge operation', () => {
  it('answers 400 and still handles a readable form', async () => {
    expect(await malformedStatuses(mergeOperationPath, 'admin')).toEqual(ALL_400);
    expect((await post(mergeOperationPath, 'unused=1', await headersFor('admin'))).status).toBe(200);
  });
});

// Community and Workflows keep their own answer, the page with "Save failed" (community.e2e pins it).
// They refuse any post until a campus is chosen, so these name one.
describe('a POST body that is not a form is not logged as a server error', () => {
  it.each(['/admin/community?campus=main', '/admin/workflows?campus=main'])('%s', async (path) => {
    const headers = await headersFor('admin');
    const log = vi.spyOn(console, 'error');
    try {
      for (const [, contentType, body] of MALFORMED) {
        const res = await post(path, body, { ...headers, 'content-type': contentType });
        expect(res.status).toBe(200);
        expect(await res.text()).toContain('Save failed');
      }
      expect(log.mock.calls.map(([message]) => message)).not.toContain('community admin action failed');
    } finally {
      log.mockRestore();
    }
    // Control: a readable form naming no action is still read.
    expect(await (await post(path, 'unused=1', headers)).text()).toContain('Choose a valid action.');
  });
});
