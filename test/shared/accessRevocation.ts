import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { get, post } from '../e2e/helpers';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import type { AppDb } from '../../src/lib/appDb';
import { setPersonFlags } from '../../src/lib/adminDb';
import { upsertCampusMembership, CAMPUS_COOKIE } from '../../src/lib/campusDb';
import { removeMember } from '../../src/lib/groupDb';
import { scopeDatabase } from '../../src/lib/campusScope';
import { listHouseholds } from '../../src/lib/householdDb';

// Dev seed: group 2 is private. Member row 5 leads it, row 6 belongs to person 9.
// People-area staff can export their campus. Group leadership alone grants neither notes nor exports.
const roster = '/en/groups/2';
const app = '/en/app/groups/2';
const manage = roster + '/manage';
const person = '/admin/people/9';
const csv = '/admin/people/export.csv?part=1';
const note = 'Esther visited for the first time';
const name = 'Esther Lin';

async function session(db: AppDb, id: number) {
  const { email } = (await db.prepare('SELECT email FROM people WHERE id=?').bind(id).first<{ email: string }>())!;
  const token = await mintSession((env as unknown as { SESSION_SECRET: string }).SESSION_SECRET,
    { id, email, sessionEpoch: 0 });
  return SESSION_COOKIE + '=' + token;
}

async function visible(cookie: string, path: string, marker: string) {
  const res = await get(path, { cookie });
  expect(res.status, path).toBe(200);
  expect((await res.text()).includes(marker), path).toBe(true);
}

async function refused(res: Response, status: number) {
  expect(res.status, res.url).toBe(status);
  const body = await res.text();
  for (const marker of [name, note, 'esther.lin@example.com', 'Prayer Partners']) {
    expect(body.includes(marker), marker).toBe(false);
  }
}

const remove = 'action=remove-member&member_id=6';
const add = 'action=addNote&body=Followup';

async function checkOldLinks(db: AppDb, cookie: string, personStatus = 403) {
  const rows = async () => ({
    members: (await db.prepare('SELECT * FROM group_members WHERE group_id=2 ORDER BY id').all()).results,
    notes: (await db.prepare('SELECT * FROM person_notes ORDER BY id').all()).results,
  });
  const before = await rows();
  for (const path of [roster, app, manage]) await refused(await get(path, { cookie }), 404);
  await refused(await get(person, { cookie }), personStatus);
  if (personStatus === 404) {
    const exportResponse = await get(csv, { cookie });
    expect(exportResponse.status).toBe(200);
    const data = await exportResponse.text();
    expect(data).toContain('51@example.test');
    expect(data).not.toContain('esther.lin@example.com');
  } else {
    await refused(await get(csv, { cookie }), 403);
  }
  await refused(await post(manage, remove, { cookie }), 404);
  await refused(await post(person, add, { cookie }), personStatus);
  expect(await rows()).toEqual(before);
}

export function accessCases() {
  for (const change of ['staff demotion', 'campus switch', 'group leader removal']) {
    it('refreshes access after ' + change, async () => {
      const { db, end } = openDb(env as unknown as DbEnv);
      try {
        const leader = change === 'group leader removal';
        const id = leader ? 6 : change === 'staff demotion' ? 50 : 51;
        if (!leader) {
          await db.prepare(`INSERT INTO people (id, first_name, last_name, display_name, email, role)
            VALUES (?, 'Test', 'Staff', 'Test Staff', ?, 'admin')`).bind(id, id + '@example.test').run();
          await setPersonFlags(db, id, { role: 'admin', superAdmin: id === 50, adminAreas: ['groups', 'people'] });
        }
        const cookie = await session(db, id);
        for (const path of [roster, app, manage]) await visible(cookie, path, name);
        expect((await post(manage, remove, { cookie })).status).toBe(303);
        expect(await db.prepare('SELECT removed_at FROM group_members WHERE id=6').first())
          .toEqual({ removed_at: expect.any(String) });
        await db.prepare('UPDATE group_members SET removed_at=NULL WHERE id=6').run();
        await visible(cookie, manage, name);
        if (!leader) {
          await visible(cookie, person, note);
          await visible(cookie, csv, 'esther.lin@example.com');
          const count = () => db.prepare("SELECT COUNT(*) AS n FROM person_notes WHERE person_id=9 AND body='Followup'").first<number>('n');
          const before = await count();
          expect((await post(person, add, { cookie })).status).toBe(303);
          expect(await count()).toBe(Number(before) + 1);
        }
        if (change === 'staff demotion') {
          await setPersonFlags(db, id, { role: 'member', superAdmin: false });
        } else if (leader) {
          expect(await removeMember(db, 5)).toBe(true);
        } else {
          await db.prepare("INSERT INTO campuses (id, slug, name) VALUES (77, 'east', 'East')").run();
          await upsertCampusMembership(db, { campusId: 77, personId: id, role: 'member',
            active: true, finance: false, adminAreas: [] });
          const switched = cookie + '; ' + CAMPUS_COOKIE + '=east';
          await visible(switched, '/en/my/household', 'Test Staff');
          await checkOldLinks(db, switched);
          // Keep the same session and grant staff access in East as well.
          await upsertCampusMembership(db, { campusId: 77, personId: id, role: 'admin',
            active: true, finance: false, adminAreas: ['groups', 'people'] });
          await visible(switched, '/admin/people/' + id, 'Test Staff');
          await checkOldLinks(db, switched, 404);
          await db.prepare("INSERT INTO households (id, campus_id, name) VALUES (77,77,'East Household')").run();
          const main = await listHouseholds(scopeDatabase(db, 1));
          expect(main.map(h => h.id).sort()).toEqual([1, 2, 3]);
          expect(await listHouseholds(scopeDatabase(db, 77))).toMatchObject([
            { id: 77, name: 'East Household', member_count: 0, owner_count: 0 },
          ]);
          await visible(cookie, manage, name);
          return;
        }
        await visible(cookie, '/en/my/household', leader ? 'Faithful Wang' : 'Test Staff');
        await checkOldLinks(db, cookie);
      } finally {
        await end();
      }
    });
  }

  it('shows only authorized rosters when changing group IDs in the member app', async () => {
    const { db, end } = openDb(env as unknown as DbEnv);
    try {
      const cookie = await session(db, 5);
      await visible(cookie, '/en/app/groups/1', 'Joshua Zhao');
      const path = app + '?person_id=9';
      await visible(await session(db, 9), path, name);
      const join = 'action=join&person_id=9';
      expect((await post('/en/app/groups/3?person_id=9', join, { cookie })).status).toBe(303);
      expect((await db.prepare('SELECT person_id FROM group_join_requests WHERE group_id=3').all()).results)
        .toEqual([{ person_id: 5 }]);
      await refused(await get(path, { cookie }), 404);
      await refused(await post(path, join, { cookie }), 404);
      expect(await db.prepare('SELECT id FROM group_join_requests WHERE group_id=2 AND person_id IN (5,9)').first())
        .toBeNull();
    } finally {
      await end();
    }
  });

  it('keeps profile dependents in their own household', async () => {
    const { db, end } = openDb(env as unknown as DbEnv);
    try {
      const cookie = await session(db, 7);
      const path = '/en/profile?person_id=9&household_id=2';
      await visible(await session(db, 9), path, 'Noah Lin');
      const res = await get(path, { cookie });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('Mia Chen');
      expect(html).not.toContain('Noah Lin');
      expect(html).not.toContain('esther.lin@example.com');
      await refused(await get(person, { cookie }), 403);
      const edit = await post(path, '_action=removeDependent&member_id=8', { cookie });
      expect(edit.status).toBe(200);
      const body = await edit.text();
      expect(body).toContain('Only adult members of a household can change it.');
      expect(body).not.toContain('Noah Lin');
      expect(await db.prepare('SELECT display_name FROM household_members WHERE id=8 AND household_id=2').first())
        .toEqual({ display_name: 'Noah Lin' });
      // The seeded child has check-in history and cannot be deleted even by family.
      await db.prepare("INSERT INTO household_members (id, household_id, display_name, role) VALUES (88,2,'Test Child','child')").run();
      const form = '_action=removeDependent&member_id=88';
      expect((await post(path, form, { cookie })).status).toBe(200);
      expect(await db.prepare('SELECT id FROM household_members WHERE id=88').first()).toEqual({ id: 88 });
      expect((await post(path, form, { cookie: await session(db, 9) })).status).toBe(303);
      expect(await db.prepare('SELECT id FROM household_members WHERE id=88').first()).toBeNull();
    } finally {
      await end();
    }
  });

  it('scopes portal edits to the signed-in household owner', async () => {
    const { db, end } = openDb(env as unknown as DbEnv);
    try {
      const cookie = await session(db, 2);
      const household = '/en/my/household';
      const path = household + '?household_id=2&person_id=9&member_id=5';
      const res = await get(path, { cookie });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('Ethan Chen');
      expect(html).not.toContain(name);
      await visible(await session(db, 9), path, name);
      expect(html).not.toContain(note);
      await refused(await get(person, { cookie }), 403);

      const rows = async () => ({
        people: (await db.prepare('SELECT * FROM people WHERE id=9').all()).results,
        members: (await db.prepare('SELECT * FROM household_members WHERE household_id=2 ORDER BY id').all()).results,
      });
      await db.prepare('UPDATE household_members SET is_owner=1 WHERE id=4').run();
      const owner = await session(db, 4);
      const before = await rows();
      expect(before.members).toContainEqual(expect.objectContaining({ id: 5, person_id: 9, is_owner: 0 }));
      const forms = ['updateProfile', 'setOwner'].map(action => '_action=' + action +
        '&household_id=2&member_id=5&first_name=New&last_name=Name&display_name=New+Name');
      for (const form of forms) {
        const edit = await post(household, form, { cookie });
        expect(edit.status).toBe(303);
        expect(edit.headers.get('location')).toBe('/en/my/household?err=generic');
      }
      expect(await rows()).toEqual(before);
      for (const form of forms) expect((await post(household, form, { cookie: owner })).status).toBe(303);
      expect((await rows()).people).toMatchObject([{ display_name: 'New Name' }]);
      expect((await rows()).members).toContainEqual(expect.objectContaining({ id: 5, is_owner: 1 }));
    } finally {
      await end();
    }
  });
}
