import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AppDb } from '../src/lib/appDb';
import {
  createCampus,
  getCampusModules,
  getEffectiveCampusModules,
  listCampusMemberships,
  listCampusesForUser,
  narrowCampusModules,
  resolveCampusContext,
  setCampusModules,
  upsertCampusMembership,
} from '../src/lib/campusDb';

const db = env.DB;

beforeEach(async () => {
  await db.prepare('DELETE FROM campus_modules WHERE campus_id >= 78000').run();
  await db.prepare('DELETE FROM campus_memberships WHERE campus_id >= 78000 OR person_id >= 78000').run();
  await db.prepare('DELETE FROM campuses WHERE id >= 78000').run();
  await db.prepare('DELETE FROM people WHERE id >= 78000').run();
  await db.prepare(
    `INSERT INTO people (id, display_name, email, role, super_admin) VALUES
       (78001, 'Master Admin', 'master-campus@example.test', 'admin', 1),
       (78002, 'North Admin', 'north-admin@example.test', 'member', 0),
       (78003, 'Multi Campus', 'multi-campus@example.test', 'member', 0)`,
  ).run();
  await db.prepare(
    `INSERT INTO campuses (id, slug, name, active) VALUES
       (78001, 'north', 'North Campus', 1),
       (78002, 'south', 'South Campus', 1),
       (78003, 'closed', 'Closed Campus', 0)`,
  ).run();
});

describe('campus visibility', () => {
  it('lets a master admin list every campus without memberships', async () => {
    const rows = await listCampusesForUser(db, 78001, true);
    expect(rows.map(({ slug }) => slug)).toEqual(['main', 'north', 'south', 'closed']);
  });

  it('returns only active campus memberships to a non-master user', async () => {
    await upsertCampusMembership(db, {
      campusId: 78001,
      personId: 78003,
      role: 'admin',
      finance: false,
      adminAreas: ['groups'],
      active: true,
    });
    await upsertCampusMembership(db, {
      campusId: 78003,
      personId: 78003,
      role: 'admin',
      finance: false,
      adminAreas: ['people'],
      active: true,
    });

    const rows = await listCampusesForUser(db, 78003, false);
    expect(rows.map(({ slug }) => slug)).toEqual(['main', 'north']);
  });

  it('gives only a master admin an all-campus context', async () => {
    expect(await resolveCampusContext(db, 'all', { personId: 78001, isMasterAdmin: true }))
      .toEqual({ mode: 'all', campus: null, membership: null });
    expect(await resolveCampusContext(db, 'all', { personId: 78002, isMasterAdmin: false }))
      .toBeNull();
  });

  it('rejects a campus the user does not administer and resolves an allowed one', async () => {
    await upsertCampusMembership(db, {
      campusId: 78001,
      personId: 78002,
      role: 'admin',
      finance: true,
      adminAreas: ['groups', 'people'],
      active: true,
    });

    expect(await resolveCampusContext(db, 'south', { personId: 78002, isMasterAdmin: false }))
      .toBeNull();
    expect(await resolveCampusContext(db, 'north', { personId: 78002, isMasterAdmin: false }))
      .toMatchObject({
        mode: 'campus',
        campus: { id: 78001, slug: 'north', name: 'North Campus' },
        membership: { role: 'admin', finance: 1, adminAreas: ['groups', 'people'] },
      });
  });

  it('allows anonymous public requests to select any active campus but not an inactive one', async () => {
    expect(await resolveCampusContext(db, 'south', null)).toMatchObject({
      mode: 'campus',
      campus: { id: 78002, slug: 'south' },
      membership: null,
    });
    expect(await resolveCampusContext(db, 'closed', null)).toBeNull();
  });

  it('reads the campus, the membership and the module switches in one statement', async () => {
    await upsertCampusMembership(db, {
      campusId: 78001, personId: 78002, role: 'editor', finance: true, adminAreas: ['newcomers'], active: true,
    });
    await setCampusModules(db, 78001, new Set(['groups']));
    let statements = 0;
    const counted: AppDb = {
      prepare: (sql) => { statements += 1; return db.prepare(sql); },
      batch: (items) => db.batch(items as D1PreparedStatement[]),
    };
    const context = await resolveCampusContext(counted, 'north', { personId: 78002, isMasterAdmin: false });

    expect(statements).toBe(1);
    expect(context).toMatchObject({
      campus: { id: 78001, slug: 'north', name: 'North Campus', active: 1, isDefault: 0 },
      membership: { campusId: 78001, personId: 78002, role: 'editor', finance: 1, adminAreas: ['newcomers'], active: 1 },
    });
    // The switches are the ones getEffectiveCampusModules reads, and may only narrow.
    const globally = new Set(['groups', 'sermons']);
    expect(narrowCampusModules(context!.moduleSwitches!, globally)).toEqual(new Set(['groups']));
    expect(await getEffectiveCampusModules(db, 78001, globally)).toEqual(new Set(['groups']));
    expect(narrowCampusModules(context!.moduleSwitches!, new Set(['sermons']))).toEqual(new Set());

    // Another campus's switches never appear, and a campus without any follows the site.
    const south = await resolveCampusContext(counted, 'south', null);
    expect(south!.moduleSwitches).toEqual([]);
    expect(narrowCampusModules(south!.moduleSwitches!, globally)).toEqual(globally);
  });

  it('picks the default campus first and ignores an inactive membership', async () => {
    const person = { personId: 78003, isMasterAdmin: false };
    await upsertCampusMembership(db, {
      campusId: 78001, personId: 78003, role: 'admin', finance: false, adminAreas: ['groups'], active: true,
    });
    expect((await resolveCampusContext(db, null, person))?.campus?.slug).toBe('main');

    await db.prepare('UPDATE campus_memberships SET active = 0 WHERE campus_id = 1 AND person_id = 78003').run();
    expect((await resolveCampusContext(db, null, person))?.campus?.slug).toBe('north');
    expect(await resolveCampusContext(db, 'main', person)).toBeNull();

    await db.prepare('UPDATE campus_memberships SET active = 0 WHERE person_id = 78003').run();
    expect(await resolveCampusContext(db, null, person)).toBeNull();
    // A master admin needs no membership.
    expect(await resolveCampusContext(db, 'south', { personId: 78001, isMasterAdmin: true }))
      .toMatchObject({ campus: { slug: 'south' }, membership: null });
  });
});

describe('campus administration', () => {
  it('creates normalized campus slugs and rejects invalid slugs', async () => {
    const campus = await createCampus(db, { name: '  Downtown  ', slug: '  Down-Town  ' });
    expect(campus).toMatchObject({ name: 'Downtown', slug: 'down-town', active: 1 });
    await expect(createCampus(db, { name: 'Bad', slug: '../bad' })).rejects.toThrow('invalid_campus_slug');
  });

  it('stores campus-local roles and filters grants against the resulting role', async () => {
    await upsertCampusMembership(db, {
      campusId: 78001,
      personId: 78002,
      role: 'member',
      finance: true,
      adminAreas: ['groups', 'newcomers', 'settings'],
      active: true,
    });
    const row = await db.prepare(
      `SELECT role, finance, admin_areas, active FROM campus_memberships
       WHERE campus_id = 78001 AND person_id = 78002`,
    ).first<{ role: string; finance: number; admin_areas: string; active: number }>();
    expect(row).toEqual({ role: 'member', finance: 1, admin_areas: 'newcomers', active: 1 });
  });

  it('stores feature enablement independently for each campus', async () => {
    await setCampusModules(db, 78001, new Set(['groups', 'people']));
    await setCampusModules(db, 78002, new Set(['sermons']));

    expect(await getCampusModules(db, 78001)).toEqual(new Set(['groups', 'people']));
    expect(await getCampusModules(db, 78002)).toEqual(new Set(['sermons']));
  });

  it('lists campus role assignments with their shared identity details', async () => {
    await upsertCampusMembership(db, {
      campusId: 78001,
      personId: 78002,
      role: 'admin',
      finance: true,
      adminAreas: ['groups'],
      active: true,
    });
    await upsertCampusMembership(db, {
      campusId: 78001,
      personId: 78003,
      role: 'editor',
      finance: false,
      adminAreas: ['newcomers'],
      active: false,
    });

    expect(await listCampusMemberships(db, 78001)).toEqual([
      expect.objectContaining({
        personId: 78003,
        displayName: 'Multi Campus',
        email: 'multi-campus@example.test',
        role: 'editor',
        active: 0,
      }),
      expect.objectContaining({
        personId: 78002,
        displayName: 'North Admin',
        email: 'north-admin@example.test',
        role: 'admin',
        finance: 1,
        adminAreas: ['groups'],
        active: 1,
      }),
    ]);
  });
});
