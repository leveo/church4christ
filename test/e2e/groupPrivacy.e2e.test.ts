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

/** The worker counts by the real clock. Close to the end of a ten-minute window, wait for the next one. */
async function insideOneWindow() {
  const left = 600_000 - (Date.now() % 600_000);
  if (left < 12_000) await new Promise((resolve) => setTimeout(resolve, left + 100));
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
  expect(byName).toContain('e***@example.com');
  expect(byName).not.toContain('esther.lin@example.com');
  expect(await page('esther.lin@example.com')).toContain('e***@example.com');
  for (const q of ['esther.lin', 'example.com', 'e', 'Esther '.repeat(30), '溪'.repeat(30)]) {
    const body = await page(q);
    expect(body, q).toContain(nobody);
    expect(body, q).not.toContain('***');
  }
});

// Esther's profile is changed for each case; the answer must stay the same.
it.each([
  ['manage page', '/en/groups/1/manage', 8, 'ben.wu@example.com', 'add-person', 0, 'Nobody was added.'],
  ['admin page', '/admin/groups/1', 1, 'admin@example.com', 'addAdmin', 1, 'That person could not be added.'],
])('adds only people the search can list on the %s', async (_name, path, id, email, action, isAdmin, refusal) => {
  const who = await session(id, email);
  const { db, end } = openDb(env);
  const add = async (person: string) => {
    const res = await post(path, `action=${action}&person_id=${person}`, who);
    return { status: res.status, body: await res.text(), location: res.headers.get('location') };
  };
  const rows = async () => (await db.prepare('SELECT is_admin FROM group_members WHERE group_id=1 AND person_id=9 AND removed_at IS NULL').all()).results;
  const clean = () => db.prepare('DELETE FROM group_members WHERE group_id=1 AND person_id=9').run();
  try {
    await clean();
    const nobody = await add('99999');
    expect(nobody.body).toContain(refusal);
    for (const [change, undo] of [
      ["birthday='2020-01-01'", 'birthday=NULL'], ['active=0', 'active=1'], ["deleted_at=datetime('now')", 'deleted_at=NULL'],
    ]) {
      await db.prepare(`UPDATE people SET ${change} WHERE id=9`).run();
      try {
        expect(await add('9'), change).toEqual(nobody);
        expect(await rows(), change).toEqual([]);
      } finally {
        await db.prepare(`UPDATE people SET ${undo} WHERE id=9`).run();
      }
    }
    await db.prepare('UPDATE campus_memberships SET active=0 WHERE person_id=9').run();
    try {
      expect(await add('9'), 'campus').toEqual(nobody);
    } finally {
      await db.prepare('UPDATE campus_memberships SET active=1 WHERE person_id=9').run();
    }
    for (const bad of ['', 'x', '3000000000']) expect(await add(bad), bad).toEqual(nobody);
    expect(await rows()).toEqual([]);
    const added = await add('9');
    expect(added.status).toBe(303);
    expect(added.location).toContain('saved=1');
    expect(await rows()).toEqual([{ is_admin: isAdmin }]);
  } finally {
    await clean();
    await end();
  }
}, 30_000);

it.each([
  ['manage page', '/en/groups/1/manage', 8, 'ben.wu@example.com', '/en/groups/2/manage', 6, 'faithful.wang@example.com'],
  ['admin page', '/admin/groups/1', 1, 'admin@example.com', '/admin/groups/1', 11, 'lydia.kwan@example.com'],
])('asks one person to wait after many searches on the %s', async (_name, path, id, email, otherPath, otherId, otherEmail) => {
  const who = await session(id, email);
  const { db, end } = openDb(env);
  const wait = 'You have searched many times.';
  const search = async () => (await get(`${path}?q=esther`, who)).text();
  await insideOneWindow();
  try {
    await db.prepare('DELETE FROM newcomer_rate_limits').run();
    expect(await search()).not.toContain(wait);
    // The one row is this person's counter; fill it instead of sending all the requests.
    expect((await db.prepare('UPDATE newcomer_rate_limits SET attempts=61 RETURNING attempts').all()).results).toHaveLength(1);
    const body = await search();
    expect(body).toContain(wait);
    expect(body).not.toContain('Esther Lin');
    // Somebody else still searches.
    expect(await (await get(`${otherPath}?q=esther`, await session(otherId, otherEmail))).text()).toContain('e***@example.com');
  } finally {
    await db.prepare('DELETE FROM newcomer_rate_limits').run();
    await end();
  }
}, 30_000);

it('asks one leader to wait after many new people with contact details, over all groups', async () => {
  const ben = await session(8, 'ben.wu@example.com');
  const { db, end } = openDb(env);
  const limited = 'data-add-limit';
  const add = async (who: Record<string, string>, email: string, phone = '', group = 1, locale = 'en') => {
    const res = await post(`/${locale}/groups/${group}/manage`, new URLSearchParams({
      action: 'add-inline', first_name: 'Limit', last_name: 'Example', email, phone,
    }).toString(), who);
    return { status: res.status, body: await res.text() };
  };
  const counts = async () => (await db.prepare('SELECT attempts FROM newcomer_rate_limits').all<{ attempts: number }>()).results.map((row) => Number(row.attempts));
  const members = async () => Number(await db.prepare("SELECT COUNT(*) AS n FROM group_members WHERE lower(display_name)='limit example'").first('n'));
  const fill = (attempts: number) => db.prepare('UPDATE newcomer_rate_limits SET attempts=?1').bind(attempts).run();
  await insideOneWindow();
  try {
    await db.prepare('DELETE FROM newcomer_rate_limits').run();
    await db.prepare("INSERT INTO group_members (id,group_id,person_id,display_name,is_admin) VALUES (9902,2,8,'Ben Wu',1)").run();
    // By name only, and a form with a mistake, are not counted. An email, a phone and a refused add are.
    expect((await add(ben, '')).status).toBe(303);
    expect((await add(ben, 'no-address')).status).toBe(200);
    expect(await counts()).toEqual([]);
    expect((await add(ben, 'limit.one@example.test')).status).toBe(303);
    expect((await add(ben, '', '+12025550161', 2)).status).toBe(303);
    expect((await add(ben, 'limit.one@example.test')).body).toContain('data-not-added');
    expect(await counts()).toEqual([4]); // a row holds one more than it counts

    await fill(30);
    expect((await add(ben, 'limit.two@example.test')).status).toBe(303);
    const before = await members();
    // The same page for an address that is in use and for one that is not, in every group.
    for (const [email, phone, group] of [['limit.one@example.test', '', 1], ['limit.three@example.test', '', 2], ['', '+12025550162', 1]] as const) {
      const { status, body } = await add(ben, email, phone, group);
      expect(status).toBe(200);
      expect(body).toContain(limited);
      expect(body).toContain('This person was not added to the group.');
      expect(body).toContain('“Add an existing person” still works.');
      expect(body).toContain('add them by name only');
      expect(body).not.toContain('data-not-added');
      for (const [name, value] of [['first_name', 'Limit'], ['last_name', 'Example'], ['email', email], ['phone', phone]]) {
        if (value) expect(body).toContain(`name="${name}" value="${value}"`);
      }
    }
    expect((await add(ben, 'limit.three@example.test', '', 1, 'zh')).body).toContain('请等待一小时后再试');
    expect(await members()).toBe(before);

    // What the page says still works, does; and another leader is not affected.
    expect((await add(ben, '')).status).toBe(303);
    expect(await (await get('/en/groups/1/manage?q=esther', ben)).text()).toContain('Esther Lin');
    expect((await add(await session(6, 'faithful.wang@example.com'), 'limit.four@example.test', '', 2)).status).toBe(303);

    // Staff who manage groups go on far beyond the number of a leader.
    await db.prepare('DELETE FROM newcomer_rate_limits').run();
    const staff = await session(11, 'lydia.kwan@example.com');
    expect((await add(staff, 'limit.five@example.test')).status).toBe(303);
    await fill(300);
    expect((await add(staff, 'limit.six@example.test')).status).toBe(303);
    expect((await add(staff, 'limit.seven@example.test')).body).toContain(limited);
  } finally {
    await db.prepare('DELETE FROM newcomer_rate_limits').run();
    await db.prepare('DELETE FROM group_members WHERE id=9902').run();
    await end();
  }
}, 30_000);

it('closes the signed-in attendance sheet of a deleted group', async () => {
  const who = await session(8, 'ben.wu@example.com');
  const { db, end } = openDb(env);
  const path = '/attendance/o/1';
  const count = async () => (await db.prepare('SELECT member_id,present,recorded_at FROM group_attendance WHERE occurrence_id=1 ORDER BY member_id').all()).results;
  try {
    expect(await (await get(path, who)).text()).toContain('Mark Liu');
    await db.prepare("UPDATE groups SET deleted_at=datetime('now') WHERE id=1").run();
    const before = await count();
    const closed = await get(path, who);
    expect(closed.status).toBe(404);
    expect(await closed.text()).not.toContain('Mark Liu');
    expect((await post(path, 'member=2', who)).status).toBe(404);
    expect(await count()).toEqual(before);
  } finally {
    await db.prepare('UPDATE groups SET deleted_at=NULL WHERE id=1').run();
    await end();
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
