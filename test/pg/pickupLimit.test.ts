import { afterAll, describe, expect, it } from 'vitest';
import { scopeDatabase } from '../../src/lib/campusScope';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { HOUSEHOLD_TRIES, PICKUP_TRIES, takePickupTry } from '../../src/lib/pickupLimit';
import { hasPg, pgClient } from './helpers';

describe.skipIf(!hasPg)('pickup code tries (PostgreSQL)', () => {
  const clients = hasPg ? Array.from({ length: 4 }, () => pgClient()) : [];
  const take = (i: number, householdId: number, now = '2027-04-11 15:04:00', address = '192.0.2.1') =>
    takePickupTry(scopeDatabase(new PgAdapter(clients[i % clients.length]), 1),
      { secret: 'fixture-token', householdId, address, now });
  const together = async (count: number, householdId: number, now?: string) =>
    (await Promise.all(Array.from({ length: count }, (_, i) => take(i, householdId, now)))).filter(giveBack => giveBack !== null);

  afterAll(async () => { await Promise.all(clients.map(client => client.end())); });

  it('stops at the limit when tries arrive together', async () => {
    expect(await together(PICKUP_TRIES + 10, 5)).toHaveLength(PICKUP_TRIES);
    expect(await together(1, 5, '2027-04-11 15:09:59')).toHaveLength(0);
    expect(await together(1, 5, '2027-04-11 15:10:00')).toHaveLength(1);
    expect(await together(1, 6)).toHaveLength(1);
  });

  it('counts only wrong codes when correct ones arrive together', async () => {
    const correct = await together(PICKUP_TRIES, 7);
    expect(correct).toHaveLength(PICKUP_TRIES);
    await Promise.all(correct.map(giveBack => giveBack()));
    expect(await together(PICKUP_TRIES + 5, 7)).toHaveLength(PICKUP_TRIES);
  });

  it('stops a household at its total when many connections arrive together', async () => {
    const tries = await Promise.all(Array.from({ length: HOUSEHOLD_TRIES + 20 },
      (_, i) => take(i, 8, undefined, `198.51.100.${i % 35}`)));
    expect(tries.filter(giveBack => giveBack !== null)).toHaveLength(HOUSEHOLD_TRIES);
  });
});
