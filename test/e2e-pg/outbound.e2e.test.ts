// The page tests on PostgreSQL have payment settings, so nothing in them may reach another server.
// The made-up host does not exist: without the block the request fails, and never goes anywhere.
import { expect, it } from 'vitest';

it('blocks outside connections', async () => {
  const response = await fetch('https://payments.example.invalid/');
  expect([response.status, await response.text()]).toEqual([503, 'outside connections are blocked in tests']);
});
