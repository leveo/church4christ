import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import {
  getEffectiveCampusModules,
  narrowCampusModules,
  resolveCampusContext,
  setCampusModules,
  upsertCampusMembership,
} from '../../src/lib/campusDb';
import { PgAdapter } from '../../src/lib/pgAdapter';
import { DATABASE_URL, hasPg, pgClient, resetSchema } from './helpers';

// resolveCampusContext decides which campus a request sees and with what rights. Its one
// statement has four shapes (with or without a signed-in member, with or without a requested
// campus); each must give the same answer on PostgreSQL as test/campusDb.test.ts expects on D1.
describe.skipIf(!hasPg)('campus of a request (Postgres)', () => {
  const sql = hasPg ? pgClient() : (null as never);
  const db = new PgAdapter(sql);
  const member = { personId: 78002, isMasterAdmin: false };

  beforeAll(async () => {
    await resetSchema(sql);
    execFileSync(process.execPath, ['scripts/db/migrate-supabase.mjs'], {
      env: { ...process.env, SUPABASE_DB_URL: DATABASE_URL },
      encoding: 'utf8',
    });
  });

  beforeEach(async () => {
    await sql.unsafe(`
      DELETE FROM campus_modules WHERE campus_id >= 78000;
      DELETE FROM campus_memberships WHERE campus_id >= 78000 OR person_id >= 78000;
      DELETE FROM campuses WHERE id >= 78000;
      DELETE FROM people WHERE id >= 78000;
      INSERT INTO people (id, display_name, email, role, super_admin) VALUES
        (78001, 'Master Admin', 'master-campus@example.test', 'admin', 1),
        (78002, 'North Admin', 'north-admin@example.test', 'member', 0),
        (78003, 'Multi Campus', 'multi-campus@example.test', 'member', 0);
      INSERT INTO campuses (id, slug, name, active) VALUES
        (78001, 'north', 'North Campus', 1),
        (78002, 'south', 'South Campus', 1),
        (78003, 'closed', 'Closed Campus', 0);
    `);
  });

  afterAll(async () => {
    await sql?.end();
  });

  it('reads the campus, the membership and the module switches in one statement', async () => {
    await upsertCampusMembership(db, {
      campusId: 78001, personId: 78002, role: 'editor', finance: true, adminAreas: ['newcomers'], active: true,
    });
    await setCampusModules(db, 78001, new Set(['groups']));
    let statements = 0;
    const counted: AppDb = {
      prepare: (text) => { statements += 1; return db.prepare(text); },
      batch: (items) => db.batch(items),
    };

    // A signed-in member asking for a campus.
    const context = await resolveCampusContext(counted, 'north', member);
    expect(statements).toBe(1);
    expect(context).toMatchObject({
      mode: 'campus',
      campus: { id: 78001, slug: 'north', name: 'North Campus', active: 1, isDefault: 0 },
      membership: { campusId: 78001, personId: 78002, role: 'editor', finance: 1, adminAreas: ['newcomers'], active: 1 },
    });
    const globally = new Set(['groups', 'sermons']);
    expect(narrowCampusModules(context!.moduleSwitches!, globally)).toEqual(new Set(['groups']));
    expect(await getEffectiveCampusModules(db, 78001, globally)).toEqual(new Set(['groups']));

    // Nobody signed in, asking for a campus: no membership, and no other campus's switches.
    const south = await resolveCampusContext(db, 'south', null);
    expect(south).toMatchObject({ campus: { slug: 'south' }, membership: null });
    expect(south!.moduleSwitches).toEqual([]);

    // Nobody signed in, no campus asked for: the default campus.
    expect(await resolveCampusContext(db, null, null)).toMatchObject({ campus: { isDefault: 1 }, membership: null });
  });

  it('gives a member only a campus they actively belong to', async () => {
    const person = { personId: 78003, isMasterAdmin: false };
    await upsertCampusMembership(db, {
      campusId: 78001, personId: 78003, role: 'admin', finance: false, adminAreas: ['groups'], active: true,
    });
    // A signed-in member, no campus asked for: the default campus first.
    const first = await resolveCampusContext(db, null, person);
    expect(first).toMatchObject({ campus: { isDefault: 1 }, membership: { personId: 78003, active: 1 } });

    await sql.unsafe('UPDATE campus_memberships SET active = 0 WHERE person_id = 78003 AND campus_id <> 78001');
    expect(await resolveCampusContext(db, null, person)).toMatchObject({
      campus: { slug: 'north' },
      membership: { campusId: 78001, role: 'admin', adminAreas: ['groups'] },
    });
    // Not a member of these, not active in that one, and a closed campus is nobody's.
    expect(await resolveCampusContext(db, 'south', person)).toBeNull();
    expect(await resolveCampusContext(db, first!.campus!.slug, person)).toBeNull();
    expect(await resolveCampusContext(db, 'closed', person)).toBeNull();
    expect(await resolveCampusContext(db, 'closed', null)).toBeNull();

    await sql.unsafe('UPDATE campus_memberships SET active = 0 WHERE person_id = 78003');
    expect(await resolveCampusContext(db, null, person)).toBeNull();

    // A master admin needs no membership, and sees every campus without asking for one.
    expect(await resolveCampusContext(db, 'south', { personId: 78001, isMasterAdmin: true }))
      .toMatchObject({ campus: { slug: 'south' }, membership: null });
    expect(await resolveCampusContext(db, null, { personId: 78001, isMasterAdmin: true }))
      .toMatchObject({ mode: 'all', campus: null });
  });
});
