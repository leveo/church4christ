import { expect, it } from 'vitest';
import { countQueries } from './queryCounter';
import { decide, LIST, samePerson, session, shown, signupReviewCases, waiting } from './signupReviewCases';
import { get } from './helpers';

signupReviewCases();

it('decides within the statements that D1 Free allows for one request', async () => {
  const headers = await session();
  const { id, caseId } = await waiting({ profile: '' });
  const counts: Record<string, number> = {};
  const count = async (name: string, run: () => Promise<Response>, status: number) => {
    counts[name] = await countQueries(async () => { const response = await run(); await response.text(); expect(response.status, name).toBe(status); });
  };
  await count('list', () => get(LIST, headers), 200);
  await count('page', () => get(`${LIST}/${caseId}`, headers), 200);
  await count('new account', () => decide(caseId, 'new_account', [id], headers), 303);
  await count('page with put back', () => get(`${LIST}/${caseId}`, headers), 200);
  await count('put back', () => decide(caseId, 'put_back', [], headers), 303);
  const other = await waiting({ profile: '' }); const state = await shown(other.caseId);
  await count('same person', () => samePerson(other.caseId, other.id, state), 303);
  // 50 is the limit, and an application adds one statement.
  expect(Object.entries(counts).filter(([, n]) => n > 45)).toEqual([]);
});
