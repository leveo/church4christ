// The people search on both group pages and the attendance link, against the built worker.
// test/e2e-pg runs the same file on PostgreSQL.
import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { createAttendanceToken } from '../../src/lib/groupAttendance';
import { openDb } from '../../src/lib/dbProvider';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

async function session(id: number, email: string) {
  const secret = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
  return { cookie: `${SESSION_COOKIE}=${await mintSession(secret, { id, email, sessionEpoch: 0 })}` };
}

// Ben (8) leads group 1. Esther (9) and Faithful (6) are not in it.
it.each([
  ['manage page', '/en/groups/1/manage', 8, 'ben.wu@example.com', 'No matching people.'],
  ['admin page', '/admin/groups/1', 1, 'admin@example.com', 'No matching people found.'],
])('shows a shortened address in the search of the %s', async (_name, path, id, email, nobody) => {
  const who = await session(id, email);
  const page = async (q: string) => {
    const res = await get(`${path}?q=${encodeURIComponent(q)}`, who);
    expect(res.status).toBe(200);
    return res.text();
  };
  const byName = await page('esther');
  expect(byName).toContain('Esther Lin');
  expect(byName).toContain('es***in@example.com');
  expect(byName).not.toContain('esther.lin@example.com');
  expect(await page('esther.lin@example.com')).toContain('es***in@example.com');
  for (const q of ['esther.lin', 'example.com', 'e']) {
    const body = await page(q);
    expect(body, q).toContain(nobody);
    expect(body, q).not.toContain('***');
  }
});

it.each([
  ['the person no longer leads the group', "UPDATE group_members SET removed_at=datetime('now') WHERE id=1", 'UPDATE group_members SET removed_at=NULL WHERE id=1'],
  ['the group is deleted', "UPDATE groups SET deleted_at=datetime('now') WHERE id=1", 'UPDATE groups SET deleted_at=NULL WHERE id=1'],
  ['the account is off', 'UPDATE people SET active=0 WHERE id=8', 'UPDATE people SET active=1 WHERE id=8'],
])('closes an attendance link when %s', async (_name, change, undo) => {
  const { db, end } = openDb(env);
  try {
    const raw = await createAttendanceToken(db, 1, 8);
    const path = `/attendance/${raw}`;
    const save = (member: number) => post(path, `token=${raw}&member=${member}`);
    const rows = async () => (await db.prepare('SELECT member_id,present,recorded_at FROM group_attendance WHERE occurrence_id=1 ORDER BY member_id').all()).results;
    expect((await get(path)).status).toBe(200);
    expect((await save(1)).status).toBe(303);
    const before = await rows();
    await db.prepare(change).run();
    const closed = await get(path);
    expect(closed.status).toBe(404);
    const body = await closed.text();
    expect(body).toContain('Link expired or invalid');
    expect(body).not.toContain('Mark Liu');
    expect((await save(2)).status).toBe(404);
    expect(await rows()).toEqual(before);
    await db.prepare(undo).run();
    expect(await (await get(path)).text()).toContain('Mark Liu');
  } finally {
    await db.prepare(undo).run();
    await end();
  }
});
