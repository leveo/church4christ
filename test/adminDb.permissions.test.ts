import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { getPerson, listPeople, savePerson, setPersonFlags, softDeletePerson } from '../src/lib/adminDb';
import { GRANTABLE_AREAS } from '../src/lib/adminAreas';

const db = env.DB;
beforeEach(async () => {
  await db.prepare(`DELETE FROM people`).run();
  await db.prepare(
    `INSERT INTO people (id, first_name, last_name, display_name, email, role, super_admin, admin_areas)
     VALUES (1, 'S', 'One', 'S One', 's1@example.com', 'admin', 1, ''),
            (2, 'L', 'Two', 'L Two', 'l2@example.com', 'admin', 0, ''),
            (3, 'M', 'Three', 'M Three', 'm3@example.com', 'member', 0, '')`,
  ).run();
});

const superCount = async () =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM people WHERE role='admin' AND super_admin=1 AND active=1 AND deleted_at IS NULL`).first<{ n: number }>())!.n;

describe('setPersonFlags: permission writes', () => {
  it('keeps legacy permission edits synchronized with the default-campus role', async () => {
    await setPersonFlags(db, 2, {
      role: 'editor',
      active: false,
      finance: true,
      adminAreas: ['groups', 'newcomers'],
    });
    const membership = await db.prepare(
      `SELECT role, active, finance, admin_areas
       FROM campus_memberships WHERE campus_id = 1 AND person_id = 2`,
    ).first();
    expect(membership).toEqual({
      role: 'editor',
      active: 0,
      finance: 1,
      admin_areas: 'newcomers',
    });
  });

  it('writes superAdmin and filters grants against the target member role', async () => {
    await setPersonFlags(db, 2, { superAdmin: true });
    await setPersonFlags(db, 3, { adminAreas: ['groups', 'newcomers', 'junk', 'settings', 'events'] });
    const two = await db.prepare(`SELECT super_admin FROM people WHERE id=2`).first<{ super_admin: number }>();
    expect(two!.super_admin).toBe(1);
    const three = await db.prepare(`SELECT admin_areas FROM people WHERE id=3`).first<{ admin_areas: string }>();
    expect(three!.admin_areas).toBe('newcomers');
  });
  it('an admin target can persist every legal admin and scoped grant', async () => {
    await setPersonFlags(db, 2, { adminAreas: [...GRANTABLE_AREAS, 'junk', 'settings'] });
    const row = await db.prepare(`SELECT admin_areas FROM people WHERE id=2`).first<{ admin_areas: string }>();
    expect(row?.admin_areas).toBe(GRANTABLE_AREAS.join(','));
  });
  it('leaves untouched fields alone (partial update)', async () => {
    await setPersonFlags(db, 2, { adminAreas: ['bulletins', 'newcomers'] });
    const row = await db.prepare(`SELECT role, super_admin FROM people WHERE id=2`).first<{ role: string; super_admin: number }>();
    expect(row).toEqual({ role: 'admin', super_admin: 0 });
  });
  it('adminAreas: [] clears existing grants', async () => {
    await setPersonFlags(db, 3, { adminAreas: ['newcomers'] });
    await setPersonFlags(db, 3, { adminAreas: [] });
    const three = await db.prepare(`SELECT admin_areas FROM people WHERE id=3`).first<{ admin_areas: string }>();
    expect(three!.admin_areas).toBe('');
  });
  it('same-request demotion keeps newcomers and clears every admin-only grant', async () => {
    await db.prepare("UPDATE people SET admin_areas = 'bulletins,newcomers,groups' WHERE id = 2").run();
    await setPersonFlags(db, 2, {
      role: 'member',
      adminAreas: ['bulletins', 'newcomers', 'groups'],
    });
    const row = await db.prepare(`SELECT role, admin_areas FROM people WHERE id=2`).first<{
      role: string;
      admin_areas: string;
    }>();
    expect(row).toEqual({ role: 'member', admin_areas: 'newcomers' });
  });
  it('role-only demotion also sanitizes pre-existing grants without dropping newcomers', async () => {
    await db.prepare("UPDATE people SET admin_areas = 'bulletins,newcomers,groups' WHERE id = 2").run();
    await setPersonFlags(db, 2, { role: 'editor' });
    const row = await db.prepare(`SELECT role, admin_areas FROM people WHERE id=2`).first<{
      role: string;
      admin_areas: string;
    }>();
    expect(row).toEqual({ role: 'editor', admin_areas: 'newcomers' });
  });
});

describe('last super admin guard', () => {
  it('rejects unsetting the flag / demoting / deactivating the last super admin', async () => {
    await expect(setPersonFlags(db, 1, { superAdmin: false })).rejects.toThrow(/last_super_admin/);
    await expect(setPersonFlags(db, 1, { role: 'member' })).rejects.toThrow(/last_super_admin/);
    await expect(setPersonFlags(db, 1, { active: false })).rejects.toThrow(/last_super_admin/);
    await expect(softDeletePerson(db, 1)).rejects.toThrow(/last_super_admin/);
    expect(await superCount()).toBe(1);
  });
  it('allows all of those once another super admin exists', async () => {
    await setPersonFlags(db, 2, { superAdmin: true });
    await setPersonFlags(db, 1, { superAdmin: false });
    expect(await superCount()).toBe(1);
  });
  it('non-super rows are unaffected by the guard', async () => {
    await setPersonFlags(db, 2, { active: false });
    expect(await getPerson(db, 2)).toMatchObject({ active: 0, super_admin: 0, role: 'admin' });
    expect(await superCount()).toBe(1);
    expect(await getPerson(db, 3)).toMatchObject({ active: 1, super_admin: 0 });
    await softDeletePerson(db, 3);
    expect(await db.prepare('SELECT deleted_at, super_admin FROM people WHERE id=3').first())
      .toEqual({ deleted_at: expect.any(String), super_admin: 0 });
    expect(await getPerson(db, 3)).toBeNull();
    expect((await listPeople(db)).map(p => p.id)).not.toContain(3);
    expect(await superCount()).toBe(1);
  });
  it('rejects a combined multi-flag call on the last super admin, throwing once and leaving the row unchanged', async () => {
    await expect(setPersonFlags(db, 1, { role: 'member', active: false })).rejects.toThrow(/last_super_admin/);
    const one = await db.prepare(`SELECT role, active FROM people WHERE id=1`).first<{ role: string; active: number }>();
    expect(one).toEqual({ role: 'admin', active: 1 });
  });
  it('the atomic WHERE backstop still lets a legitimate demote through when another super admin exists', async () => {
    await setPersonFlags(db, 2, { superAdmin: true });
    await setPersonFlags(db, 1, { superAdmin: false });
    const one = await db.prepare(`SELECT super_admin FROM people WHERE id=1`).first<{ super_admin: number }>();
    expect(one!.super_admin).toBe(0);
  });
});

describe('savePerson: soft-deleted identity collision', () => {
  it('routes the collision to identity review without reviving or mutating privilege', async () => {
    // A soft-deleted row that used to be an active super admin with grants.
    await db.prepare(
      `INSERT INTO people (id, first_name, last_name, display_name, email, role, active, super_admin, admin_areas, deleted_at)
       VALUES (4, 'R', 'Four', 'R Four', 'revive@example.com', 'admin', 1, 1, 'groups', datetime('now'))`,
    ).run();

    // A new-person submission that collides with historical identity must stop.
    const r = await savePerson(
      db,
      {
        id: null,
        firstName: 'R',
        lastName: 'Four',
        displayName: 'R Four',
        email: 'revive@example.com',
        phone: null,
        role: 'admin',
        active: true,
        lang: null,
        birthday: null,
        address: null,
      },
      'actor@example.com',
    );

    expect(r).toEqual({
      ok: false,
      code: 'identity_review_required',
      errors: { email: 'errors.identityReviewRequired' },
    });
    const row = await db
      .prepare(`SELECT deleted_at, active, super_admin, admin_areas FROM people WHERE id = 4`)
      .first<{ deleted_at: string | null; active: number; super_admin: number; admin_areas: string }>();
    expect(row).toMatchObject({ active: 1, super_admin: 1, admin_areas: 'groups' });
    expect(row?.deleted_at).not.toBeNull();
  });
});
