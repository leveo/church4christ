import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { scopeDatabase } from '../src/lib/campusScope';
import { PICKUP_TRIES, takePickupTry } from '../src/lib/pickupLimit';

const db = scopeDatabase(env.DB, 1);
const now = '2027-04-11 15:04:00';
const input = { secret: 'fixture-token', householdId: 5, address: '192.0.2.1', now };
const use = async (count: number, change = {}) => {
  let taken = 0;
  for (let i = 0; i < count; i++) if (await takePickupTry(db, { ...input, ...change })) taken++;
  return taken;
};

it('stops after the limit until the next ten minutes', async () => {
  expect(await use(PICKUP_TRIES + 5)).toBe(PICKUP_TRIES);
  expect(await use(1, { now: '2027-04-11 15:09:59' })).toBe(0);
  expect(await use(1, { now: '2027-04-11 15:10:00' })).toBe(1);
  // Neither another household, connection, campus nor kiosk link is affected.
  expect(await use(1, { householdId: 6 })).toBe(1);
  expect(await use(1, { address: '192.0.2.2' })).toBe(1);
  expect(await use(1, { secret: 'other-token' })).toBe(1);
  expect(await takePickupTry(scopeDatabase(env.DB, 2), input)).not.toBeNull();
  const { results } = await env.DB.prepare('SELECT bucket_hash, attempts FROM newcomer_rate_limits').all();
  // Rows hold one more than the tries in use.
  expect(Math.max(...results.map(row => Number(row.attempts)))).toBe(PICKUP_TRIES + 1);
  expect(JSON.stringify(results)).not.toContain('192.0.2');
});

it('leaves every try for wrong codes when a correct code came first', async () => {
  const change = { householdId: 9, now: '2027-04-11 17:00:00' };
  const giveBack = await takePickupTry(db, { ...input, ...change });
  await giveBack!();
  expect(await use(PICKUP_TRIES + 1, change)).toBe(PICKUP_TRIES);
});

it('gives a try back after a correct code and clears old counts', async () => {
  const change = { householdId: 7, now: '2027-04-11 16:00:00' };
  for (let i = 0; i < PICKUP_TRIES * 2; i++) {
    const giveBack = await takePickupTry(db, { ...input, ...change });
    expect(giveBack).not.toBeNull();
    await giveBack!();
  }
  await use(1, { householdId: 8, now: '2027-04-14 16:00:00' });
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM newcomer_rate_limits WHERE campus_id = 1 AND window_start < '2027-04-12'").first('n')).toBe(0);
});

it.each([
  ['one network of a device', '2001:db8:1:2::1', '2001:0DB8:1:2:aaaa:bbbb:cccc:dddd', 0],
  ['another network', '2001:db8:1:2::1', '2001:db8:1:3::1', 1],
  ['a shortened network', '2001:db8::1', '2001:db8:0:0:5::9', 0],
  ['no usable address', null, 'made up', 0],
])('groups connections by %s', async (_label, first, second, left) => {
  const now = '2027-05-01 10:00:00';
  const householdId = 100 + (first ?? '').length * 10 + left;
  await use(PICKUP_TRIES, { householdId, address: first, now });
  expect(await use(1, { householdId, address: second, now })).toBe(left);
});
