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

/** Household forms name a member by id and creation time. */
async function memberFields(db: AppDb, id: number): Promise<string> {
  const row = await db.prepare('SELECT created_at FROM household_members WHERE id=?').bind(id).first<{ created_at: string }>();
  return `&member_id=${id}&member_created=${encodeURIComponent(row!.created_at)}`;
}

// A worker file shares its seed. Undo writes even when an assertion fails.
async function cleanup(db: AppDb, end: () => Promise<void>, ...sql: string[]) {
  try {
    await db.batch(sql.map(statement => db.prepare(statement)));
  } finally {
    await end();
  }
}

async function saveProfile(db: AppDb) {
  const fields = 'first_name, last_name, display_name, phone, birthday, address, avatar_url, updated_at';
  const row = await db.prepare('SELECT ' + fields + ' FROM people WHERE id=9').first<Record<string, unknown>>();
  if (!row) throw new Error('Missing profile fixture');
  const columns = fields.split(', ');
  return () => db.prepare('UPDATE people SET ' + columns.map(key => key + '=?').join(', ') + ' WHERE id=9')
    .bind(...columns.map(key => row[key])).run();
}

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
  for (const loss of ['serve grant', 'campus membership']) {
    it('scopes serving CSV and refreshes access after losing ' + loss, async () => {
      const { db, end } = openDb(env as unknown as DbEnv);
      try {
        await db.prepare("INSERT INTO campuses (id, slug, name) VALUES (77, 'east', 'East')").run();
        // Both campuses grant staff access. Only East has this person's assignment.
        await db.prepare(`INSERT INTO people (id, first_name, last_name, display_name, email, role)
          VALUES (52, 'Report', 'Staff', 'Report Staff', 'report@example.test', 'admin')`).run();
        await setPersonFlags(db, 52, { role: 'admin', adminAreas: ['serve', 'people'] });
        const membership = { campusId: 77, personId: 52, role: 'admin' as const, finance: false };
        await upsertCampusMembership(db, { ...membership, active: true, adminAreas: ['serve', 'people'] });
        // The seeded plans of this service type are all on Sundays, so a Wednesday is always free.
        await db.prepare(`INSERT INTO plans (id, campus_id, service_type_id, plan_date, title)
          VALUES (77,77,1,date('now','weekday 3','+7 days'),'East Plan')`).run();
        await db.prepare(`INSERT INTO roster_assignments (campus_id, plan_id, position_id, person_id, status, assigned_by)
          VALUES (77,77,1,52,'C','report@example.test')`).run();
        const cookie = await session(db, 52);
        const east = cookie + '; ' + CAMPUS_COOKIE + '=east';
        const path = '/admin/reports.csv';
        const report = async (cookie: string) => {
          const res = await get(path, { cookie });
          expect(res.status).toBe(200);
          expect(res.headers.get('content-type')).toContain('text/csv');
          return (await res.text()).trim().split(/\r?\n/);
        };
        const main = await report(cookie);
        expect(main.join('\n')).toContain('sarah.johnson@example.com');
        expect(main.join('\n')).not.toContain('report@example.test');
        expect(await report(east)).toEqual([
          'Name,Email,Confirmed,Upcoming,Declines,LastServed',
          'Report Staff,report@example.test,0,1,0,',
        ]);
        const own = '/admin/people/52';
        await visible(east, own, 'Report Staff');
        const stillStaff = loss === 'serve grant';
        await upsertCampusMembership(db, { ...membership, active: stillStaff,
          adminAreas: stillStaff ? ['people'] : ['serve', 'people'] });
        const denied = await get(path, { cookie: east });
        expect(denied.status).toBe(403);
        expect(await denied.text()).not.toContain('report@example.test');
        if (stillStaff) await visible(east, own, 'Report Staff');
        else expect((await get(own, { cookie: east })).status).toBe(403);
        expect(await report(cookie)).toEqual(main);
      } finally {
        await cleanup(db, end,
          'DELETE FROM roster_assignments WHERE plan_id=77',
          'DELETE FROM plans WHERE id=77',
          'DELETE FROM campus_memberships WHERE person_id=52',
          'DELETE FROM people WHERE id=52',
          'DELETE FROM campuses WHERE id=77');
      }
    });
  }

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
        await cleanup(db, end,
          'UPDATE group_members SET removed_at=NULL WHERE id IN (5,6)',
          "DELETE FROM person_notes WHERE person_id=9 AND body='Followup'",
          'DELETE FROM households WHERE id=77',
          'DELETE FROM campus_memberships WHERE person_id IN (50,51)',
          'DELETE FROM people WHERE id IN (50,51)',
          'DELETE FROM campuses WHERE id=77');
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
      await cleanup(db, end, 'DELETE FROM group_join_requests WHERE group_id IN (2,3) AND person_id IN (5,9)');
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
      const edit = await post(path, '_action=removeDependent' + await memberFields(db, 8), { cookie });
      expect(edit.status).toBe(200);
      const body = await edit.text();
      expect(body).toContain('Nothing was saved because this household has changed');
      expect(body).not.toContain('Noah Lin');
      // The answer is the same for a child or adult of another household and for nobody.
      for (const other of ['&member_id=99999&member_created=', await memberFields(db, 4)]) {
        const same = await post(path, '_action=removeDependent' + other, { cookie });
        expect(same.status).toBe(200);
        expect(await same.text()).toBe(body);
      }
      expect(await db.prepare('SELECT display_name FROM household_members WHERE id=8 AND household_id=2').first())
        .toEqual({ display_name: 'Noah Lin' });
      // The seeded child has check-in history and cannot be deleted even by family.
      await db.prepare("INSERT INTO household_members (id, household_id, display_name, role) VALUES (88,2,'Test Child','child')").run();
      const form = '_action=removeDependent' + await memberFields(db, 88);
      expect((await post(path, form, { cookie })).status).toBe(200);
      expect(await db.prepare('SELECT id FROM household_members WHERE id=88').first()).toEqual({ id: 88 });
      expect((await post(path, form, { cookie: await session(db, 9) })).status).toBe(303);
      expect(await db.prepare('SELECT id FROM household_members WHERE id=88').first()).toBeNull();
    } finally {
      await cleanup(db, end, 'DELETE FROM household_members WHERE id=88');
    }
  });

  it('scopes portal edits to the signed-in household owner', async () => {
    const { db, end } = openDb(env as unknown as DbEnv);
    const restore = await saveProfile(db);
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
      const member = await memberFields(db, 5);
      const forms = ['updateProfile', 'setOwner'].map(action => '_action=' + action +
        '&household_id=2' + member + '&first_name=New&last_name=Name&display_name=New+Name');
      // The answer is the same for a member of another household and for nobody.
      const nobody = forms.map(form => form.replace('member_id=5', 'member_id=99999'));
      for (const form of [...forms, ...nobody]) {
        const edit = await post(household, form, { cookie });
        expect(edit.status).toBe(303);
        expect(edit.headers.get('location')).toBe('/en/my/household?err=changed');
      }
      expect(await rows()).toEqual(before);
      // A page that showed the previous holder of this id changes nothing.
      for (const form of forms) {
        const old = form.replace(/member_created=[^&]*/, 'member_created=2001-01-01+00:00:00');
        expect((await post(household, old, { cookie: owner })).headers.get('location')).toBe('/en/my/household?err=changed');
      }
      expect(await rows()).toEqual(before);
      for (const form of forms) expect((await post(household, form, { cookie: owner })).status).toBe(303);
      expect((await rows()).people).toMatchObject([{ display_name: 'New Name' }]);
      expect((await rows()).members).toContainEqual(expect.objectContaining({ id: 5, is_owner: 1 }));
    } finally {
      try { await restore(); } finally {
        await cleanup(db, end, 'UPDATE household_members SET is_owner=0 WHERE id IN (4,5)');
      }
    }
  });

  it('allows only self or a household owner to remove a saved avatar', async () => {
    const { db, end } = openDb(env as unknown as DbEnv);
    const restore = await saveProfile(db);
    try {
      const photo = '/media/profile-fixture.png';
      const saved = () => db.prepare('SELECT avatar_url FROM people WHERE id=9').first<string>('avatar_url');
      const removeAvatar = async (actor: number, shown = '') => {
        const cookie = await session(db, actor);
        const res = await post('/en/my/household', '_action=avatar&remove_avatar=1' + (shown || await memberFields(db, 5)), { cookie });
        expect(res.status).toBe(303);
        return res.headers.get('location');
      };
      await db.prepare('UPDATE people SET avatar_url=? WHERE id=9').bind(photo).run();
      // An owner elsewhere and a non-owner in this household must both be refused.
      for (const actor of [2, 4]) {
        expect(await removeAvatar(actor)).toBe('/en/my/household?err=' + (actor === 2 ? 'changed' : 'generic'));
        expect(await saved()).toBe(photo);
      }
      await db.prepare('UPDATE household_members SET is_owner=1 WHERE id=4').run();
      expect(await removeAvatar(4, '&member_id=5&member_created=2001-01-01+00:00:00')).toBe('/en/my/household?err=changed');
      expect(await saved()).toBe(photo);
      expect(await removeAvatar(4)).toBe('/en/my/household?ok=avatar');
      expect(await saved()).toBeNull();
      await db.prepare('UPDATE people SET avatar_url=? WHERE id=9').bind(photo).run();
      expect(await removeAvatar(9)).toBe('/en/my/household?ok=avatar');
      expect(await saved()).toBeNull();
    } finally {
      try { await restore(); } finally {
        await cleanup(db, end, 'UPDATE household_members SET is_owner=0 WHERE id=4');
      }
    }
  });
}
