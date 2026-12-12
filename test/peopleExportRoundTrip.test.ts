import { env } from 'cloudflare:test';
import { describe, it } from 'vitest';
import { expectRoundTrip } from './fixtures/peopleExportRoundTrip';

describe('People export imported back (D1)', () => {
  it('stores the same values, including the ones the export protects from spreadsheets', async () => {
    await expectRoundTrip(env.DB, 'd1', async () => {
      for (const table of ['household_members', 'households', 'people']) {
        await env.DB.prepare(`DELETE FROM ${table}`).run();
      }
    });
  });
});
