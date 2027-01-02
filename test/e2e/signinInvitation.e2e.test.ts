import { expect, it } from 'vitest';
import { get, post } from './helpers';
import { countQueries } from './queryCounter';
import { change, invite, link, person, signinInvitationCases } from './signinInvitationCases';
import { session } from './signupReviewCases';

signinInvitationCases();

it('stays within the statements that D1 Free allows for one request', async () => {
  const headers = await session(); const who = await person(); const counts: Record<string, number> = {};
  const count = async (name: string, run: () => Promise<Response>, status: number) => {
    counts[name] = await countQueries(async () => { const response = await run(); await response.text(); expect(response.status, name).toBe(status); });
  };
  await count('send', () => invite(who, { confirm: 'yes' }, headers), 303);
  await count('profile', () => get(`/admin/people/${who.id}`, headers), 200);
  await count('refused', () => invite(who, {}, headers), 200);
  await count('correct', () => change(who, 'address_correct', { new_address: 'counted@example.test' }, headers), 303);
  const path = await link({ id: who.id, email: 'counted@example.test' });
  await count('open', () => get(path), 200);
  await count('confirm', () => post(path, ''), 303);
  console.log(counts);
  // 50 is the limit, and an application adds one statement.
  expect(Object.entries(counts).filter(([, n]) => n > 45)).toEqual([]);
});
