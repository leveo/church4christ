// Everything the migrations create in `public` is server-only on Supabase: row-level
// security on every table, and no privileges for the browser roles on any table, view
// or sequence, while the owner connection the app uses keeps reading and writing.
// A migration that adds a table, view or sequence without closing it fails here.
// Simulates Supabase's default grants to anon and authenticated, and a table the
// church created for itself, which the migrations must leave alone.
// Self-skips without DATABASE_URL.
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DATABASE_URL, hasPg, pgClient, resetSchema } from './helpers';

const ROLES = ['anon', 'authenticated'];
const OWN_TABLE = 'church_own_notes';
const OWN_SEQUENCE = 'church_own_notes_id_seq';

describe.skipIf(!hasPg)('Supabase browser roles are shut out of the app schema (real Postgres)', () => {
  const sql = hasPg ? pgClient() : (null as never);

  beforeAll(async () => {
    await resetSchema(sql);
    // test/pg/globalSetup.ts creates the roles. Supabase grants them schema usage
    // and every new public object by default.
    await sql.unsafe(`
      GRANT USAGE ON SCHEMA public TO anon, authenticated;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated;
      CREATE TABLE ${OWN_TABLE} (id serial PRIMARY KEY, note text);
    `);
    execFileSync('node', ['scripts/db/migrate-supabase.mjs'], {
      env: { ...process.env, SUPABASE_DB_URL: DATABASE_URL },
      encoding: 'utf8',
    });
  });

  afterAll(async () => {
    await sql?.end();
  });

  async function relations(kinds: string): Promise<string[]> {
    const rows = await sql.unsafe<{ relname: string }[]>(`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN (${kinds}) ORDER BY c.relname
    `);
    return rows.map((row) => row.relname);
  }

  it('enables (not forces) RLS on every app table', async () => {
    const open = await sql.unsafe<{ relname: string }[]>(`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','p') AND NOT c.relrowsecurity ORDER BY c.relname
    `);
    // The church's own table shows the query finds unprotected tables.
    expect(open.map((row) => row.relname)).toEqual([OWN_TABLE]);

    const forced = await sql.unsafe(`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relforcerowsecurity
    `);
    expect(forced).toEqual([]);
  });

  it('leaves the browser roles no privilege on any app table, view or sequence', async () => {
    const granted = await sql.unsafe<{ relname: string }[]>(`
      SELECT DISTINCT c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid=c.relnamespace
      CROSS JOIN LATERAL aclexplode(c.relacl) AS acl
      JOIN pg_roles r ON r.oid=acl.grantee
      WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f','S') AND r.rolname IN ('anon','authenticated')
      ORDER BY c.relname
    `);
    expect(granted.map((row) => row.relname)).toEqual([OWN_TABLE, OWN_SEQUENCE]);
  });

  it('has no function that runs with the owner\'s rights', async () => {
    // Such a function would be callable through the Data API and would skip RLS.
    const definers = await sql.unsafe(`
      SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND p.prosecdef
    `);
    expect(definers).toEqual([]);
  });

  it('denies the browser roles every app table and view, and leaves the church\'s own table readable', async () => {
    const closed = (await relations("'r','p','v','m','f'")).filter((name) => name !== OWN_TABLE);
    expect(closed).toEqual(expect.arrayContaining(['_migrations', 'gifts', 'people', 'person_merge_live_risk_set']));
    for (const role of ROLES) {
      await sql.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL ROLE ${role}`);
        // Control: the simulated default grant works, so the denials below come from the migrations.
        await tx.unsafe(`SELECT 1 FROM ${OWN_TABLE} LIMIT 1`);
      });
      for (const relation of closed) {
        await expect(sql.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL ROLE ${role}`);
          await tx.unsafe(`SELECT 1 FROM "${relation}" LIMIT 1`);
        }), `${role} on ${relation}`).rejects.toMatchObject({ code: '42501' });
      }
    }
  });

  it('keeps owner reads and writes working', async () => {
    const [campaign] = await sql.unsafe<{ id: number }[]>(`
      INSERT INTO pledge_campaigns (slug,giving_start,giving_end) VALUES ('rls-check','2027-01-01','2027-12-31')
      RETURNING id
    `);
    await sql.unsafe(`
      INSERT INTO pledge_campaign_i18n (campaign_id,locale,title) VALUES ($1,'en','RLS check')
    `, [campaign.id]);
    const [trip] = await sql.unsafe<{ id: number }[]>(`
      INSERT INTO mission_trips (slug,year) VALUES ('rls-check',2027) RETURNING id
    `);
    const rows = await sql.unsafe<{ title: string; trip_slug: string }[]>(`
      SELECT i.title, t.slug AS trip_slug
      FROM pledge_campaign_i18n i, mission_trips t
      WHERE i.campaign_id=$1 AND t.id=$2
    `, [campaign.id, trip.id]);
    expect(rows).toEqual([{ title: 'RLS check', trip_slug: 'rls-check' }]);
  });
});
