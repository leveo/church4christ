import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import catalog from '../../../config/capabilities.json';
import { applySetup, createD1Steps, createSupabaseSteps } from '../../../scripts/setup/apply.mjs';
import { assertDemoSeedTarget } from '../../../scripts/setup/provider-verification.mjs';
import { buildSetupPlan } from '../../../scripts/setup/plan.mjs';
import { createStateStore, fingerprintPlan } from '../../../scripts/setup/state.mjs';
import { renderAnonymousBinds } from '../../../scripts/setup/sql.mjs';
import { isBootstrapAdminReady } from '../../../src/lib/setupDb.mjs';
import type { AppDb, AppDbResult, AppStatement } from '../../../src/lib/appDb';
import { buildSchemaSnapshot } from '../../schemaSnapshot';
import { revokeVerifiedContactOwner } from '../../../src/lib/identityDb';

const databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

// Replaying the migration history costs about half a second, and most cases here need a
// migrated database of their own. The history is replayed once; each case then gets the
// finished schema and the rows the migrations seeded, which takes a few milliseconds.
let finishedSchema: string[] | undefined;

function migratedDatabase() {
  finishedSchema ??= buildSchemaSnapshot(readdirSync('migrations').filter((name) => name.endsWith('.sql')).sort()
    .map((name) => ({ name, queries: [readFileSync(resolve('migrations', name), 'utf8')] })));
  const sqlite = new DatabaseSync(':memory:');
  databases.push(sqlite);
  // One transaction, because the snapshot defers foreign keys until its rows are all in.
  sqlite.exec('BEGIN');
  for (const statement of finishedSchema) sqlite.exec(statement);
  sqlite.exec('COMMIT');
  const db: AppDb = {
    prepare(sql: string): AppStatement {
      let values: unknown[] = [];
      const statement: AppStatement = {
        bind(...bound: unknown[]) { values = bound; return statement; },
        async first<T>(column?: string) {
          const row = sqlite.prepare(renderAnonymousBinds(sql, values)).get();
          return ((column ? row?.[column] : row) ?? null) as T | null;
        },
        async all<T>() {
          const before = Number(sqlite.prepare('SELECT total_changes() n').get()?.n);
          const results = sqlite.prepare(renderAnonymousBinds(sql, values)).all();
          const after = Number(sqlite.prepare('SELECT total_changes() n').get()?.n);
          return { results: results as T[], success: true, meta: { changes: after - before } };
        },
        async run<T>() { return statement.all<T>(); },
      };
      return statement;
    },
    async batch<T>(statements: AppStatement[]) {
      sqlite.exec('BEGIN');
      try {
        const results: AppDbResult<T>[] = [];
        for (const statement of statements) results.push(await statement.run<T>());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    },
  };
  return { sqlite, db };
}

function setupSteps(backend: 'd1' | 'supabase', db: ReturnType<typeof migratedDatabase>['db']) {
  const shared = { db, moduleKeys: catalog.order, runner: { run: vi.fn() }, verify: {
    migrate: async () => true, seed: async () => true,
    'initialize-modules': async () => true, 'bootstrap-admin': async () => true,
  } };
  return backend === 'd1'
    ? createD1Steps({ ...shared, wranglerBin: 'wrangler', configPath: 'wrangler.jsonc', mode: 'local' })
    : createSupabaseSteps({ ...shared, root: process.cwd(), dbUrl: 'postgres://local:local@localhost/test' });
}

function plan(demoData: boolean, preset = 'website-community') {
  return buildSetupPlan({ mode: 'local', preset, siteSlug: 'content-choice',
    churchName: 'Our Church', locale: 'en', adminEmail: 'owner@example.test', adminName: 'Owner', demoData }, catalog);
}

describe('content setup database boundary', () => {
  it.each([false, true])('recovers a failed administrator checkpoint without regranting ownership (demo=%s)', async (demoData) => {
    const { sqlite, db } = migratedDatabase();
    const directory = await mkdtemp(resolve(tmpdir(), 'c4c-identity-checkpoint-'));
    const statePath = resolve(directory, 'setup-state.json');
    const resources = { d1DatabaseName: 'content-choice-db', d1DatabaseId: 'local', r2BucketName: 'content-choice-media', hyperdriveId: null };
    const desired = { ...plan(demoData), resources };
    const provider = createD1Steps({ db, moduleKeys: catalog.order, runner: { run: vi.fn() },
      wranglerBin: 'wrangler', configPath: 'wrangler.jsonc', mode: 'local', verify: {
        migrate: async () => true, seed: async () => false,
        'initialize-modules': async ({ plan: activePlan }: any) => catalog.order.every((key) =>
          sqlite.prepare('SELECT value FROM settings WHERE key=?').get(`module.${key}`)?.value === activePlan.moduleSettings[`module.${key}`]),
        'bootstrap-admin': ({ plan: activePlan }: any) => isBootstrapAdminReady(db, activePlan.adminEmail),
      } });
    const applyAdmin = vi.fn(provider['bootstrap-admin'].apply);
    const steps = { ...Object.fromEntries(desired.actions.map((action: string) => [action, { apply: vi.fn(), verify: async () => true }])),
      ...provider,
      seed: { apply: async () => { sqlite.exec(readFileSync('seed/dev-seed.sql', 'utf8')); return { changed: true }; },
        verify: async () => Boolean(sqlite.prepare("SELECT id FROM people WHERE email='admin@example.com'").get()) },
      'bootstrap-admin': { ...provider['bootstrap-admin'], apply: applyAdmin },
    };
    const store = createStateStore(statePath);
    const failedCheckpoint = { ...store, async mark(name: string, evidence: unknown) {
      if (name === 'bootstrap-admin') throw new Error('simulated checkpoint write failure');
      return store.mark(name, evidence);
    } };
    try {
      await expect(applySetup(desired, { steps, stateStore: failedCheckpoint })).rejects.toMatchObject({ step: 'bootstrap-admin', phase: 'mark' });
      expect(await isBootstrapAdminReady(db, desired.adminEmail)).toBe(true);
      expect(sqlite.prepare('SELECT count(*) n FROM people').get()?.n).toBe(demoData ? 12 : 1);
      expect(sqlite.prepare("SELECT value FROM settings WHERE key='site.demo_content'").get()?.value).toBe(String(demoData));
      await applySetup(desired, { steps, stateStore: createStateStore(statePath) });
      expect(applyAdmin).toHaveBeenCalledTimes(1);
      const changed = { ...plan(demoData, 'website'), resources };
      expect(fingerprintPlan(changed)).not.toBe(fingerprintPlan(desired));
      await applySetup(changed, { steps, stateStore: createStateStore(statePath) });
      expect(applyAdmin).toHaveBeenCalledTimes(1);
      const owner = sqlite.prepare(`SELECT o.person_id,c.id FROM contact_points c JOIN verified_contact_owners o ON o.contact_point_id=c.id
        WHERE c.kind='email' AND c.normalized_value=?`).get(desired.adminEmail)!;
      expect(sqlite.prepare("SELECT count(*) n FROM identity_audit_events WHERE event_type='setup_admin_bootstrapped'").get()?.n).toBe(1);
      await revokeVerifiedContactOwner(db, { campusId: 1, contactPointId: Number(owner.id),
        proof: { kind: 'admin', actorPersonId: Number(owner.person_id), reasonCode: 'admin_review' } });
      await expect(applySetup(changed, { steps, stateStore: createStateStore(statePath) })).rejects.toThrow(/trusted identity review or recovery/i);
      expect(await isBootstrapAdminReady(db, desired.adminEmail)).toBe(false);
      expect(sqlite.prepare('SELECT person_id FROM verified_contact_owners WHERE contact_point_id=?').get(owner.id!)).toBeUndefined();
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it.each([null, 'true', 'false'])('preserves managed content choice %s when a real plan change resets completion state', async (savedMarker) => {
    const { sqlite, db } = migratedDatabase();
    const directory = await mkdtemp(resolve(tmpdir(), 'c4c-content-history-'));
    const statePath = resolve(directory, 'setup-state.json');
    const resources = { d1DatabaseName: 'content-choice-db', d1DatabaseId: 'local', r2BucketName: 'content-choice-media', hyperdriveId: null };
    const initializeContexts: Array<{ recovering: boolean; managedInstallation: boolean }> = [];
    const provider = createD1Steps({
      db, moduleKeys: catalog.order, runner: { run: vi.fn() }, wranglerBin: 'wrangler', configPath: 'wrangler.jsonc', mode: 'local',
      verify: {
        migrate: async () => true, seed: async () => true,
        'initialize-modules': async ({ plan: activePlan }: any) => catalog.order.every((key) =>
          sqlite.prepare('SELECT value FROM settings WHERE key=?').get(`module.${key}`)?.value === activePlan.moduleSettings[`module.${key}`]),
        'bootstrap-admin': async () => Boolean(sqlite.prepare("SELECT id FROM people WHERE email='owner@example.test' AND super_admin=1").get()),
      },
    });
    const run = async (desired: ReturnType<typeof plan>) => {
      const steps = Object.fromEntries(desired.actions.map((action: string) => [action, { apply: vi.fn(), verify: async () => true }]));
      Object.assign(steps, provider, {
        'initialize-modules': {
          verify: provider['initialize-modules'].verify,
          apply: async (context: any) => { initializeContexts.push(context); return provider['initialize-modules'].apply(context); },
        },
      });
      return applySetup({ ...desired, resources }, { steps, stateStore: createStateStore(statePath) });
    };
    try {
      const website = plan(false, 'website');
      await run(website);
      // A null marker simulates the completed database of the previous release.
      if (savedMarker === null) sqlite.exec("DELETE FROM settings WHERE key='site.demo_content'");
      else sqlite.prepare("UPDATE settings SET value=? WHERE key='site.demo_content'").run(savedMarker);
      const community = plan(false, 'website-community');
      expect(fingerprintPlan(community)).not.toBe(fingerprintPlan(website));
      await run(community);
      expect(initializeContexts.at(-1)).toMatchObject({ recovering: false, managedInstallation: true });
      expect(sqlite.prepare("SELECT value FROM settings WHERE key='module.learning'").get()?.value).toBe('1');
      expect(sqlite.prepare("SELECT value FROM settings WHERE key='site.demo_content'").get()?.value).toBe(savedMarker ?? undefined);
      // Repeat with another fingerprint to prove this does not depend on transient history.
      await run(website);
      expect(sqlite.prepare("SELECT value FROM settings WHERE key='site.demo_content'").get()?.value).toBe(savedMarker ?? undefined);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it('includes the affirmative content marker in fictional seed data before module initialization', async () => {
    const { sqlite, db } = migratedDatabase();
    sqlite.exec(readFileSync('seed/dev-seed.sql', 'utf8'));
    expect(sqlite.prepare("SELECT value FROM settings WHERE key='site.demo_content'").get()?.value).toBe('true');
    await setupSteps('d1', db)['initialize-modules'].apply({ plan: plan(true), managedInstallation: true });
    expect(sqlite.prepare("SELECT value FROM settings WHERE key='site.demo_content'").get()?.value).toBe('true');
  });

  it('records the first choice before module initialization so an interrupted install can resume safely', async () => {
    const { sqlite, db } = migratedDatabase();
    const failingDb = { ...db, prepare(sql: string) {
      if (sql.includes('ON CONFLICT(key) DO UPDATE SET value = excluded.value')) throw new Error('interrupted module initialization');
      return db.prepare(sql);
    } };
    await expect(setupSteps('d1', failingDb)['initialize-modules'].apply({ plan: plan(false), managedInstallation: true }))
      .rejects.toThrow('interrupted module initialization');
    expect(sqlite.prepare("SELECT value FROM settings WHERE key='site.demo_content'").get()?.value).toBe('false');
    await setupSteps('d1', db)['initialize-modules'].apply({ plan: plan(false), managedInstallation: true });
    expect(sqlite.prepare("SELECT value FROM settings WHERE key='site.demo_content'").get()?.value).toBe('false');
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM settings WHERE key LIKE 'module.%'").get()?.count).toBe(26);
  });

  it.each(['d1', 'supabase'] as const)('persists both initial choices through the shared %s setup steps', async (backend) => {
    for (const demoData of [true, false]) {
      const { sqlite, db } = migratedDatabase();
      const steps = setupSteps(backend, db);
      const context = { plan: plan(demoData), managedInstallation: true };
      await steps['initialize-modules'].apply(context);
      await steps['bootstrap-admin'].apply(context);
      expect(sqlite.prepare("SELECT value FROM settings WHERE key='site.demo_content'").get()?.value).toBe(String(demoData));
      expect(sqlite.prepare("SELECT value FROM settings WHERE key='site.name.en'").get()?.value).toBe('Our Church');
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM settings WHERE key LIKE 'module.%'").get()?.count).toBe(26);
      expect(sqlite.prepare('SELECT email, role, super_admin FROM people').all()).toEqual([{ email: 'owner@example.test', role: 'admin', super_admin: 1 }]);
    }
  });

  it('keeps no-demo business tables empty while retaining operational defaults and admin campus access', async () => {
    const { sqlite, db } = migratedDatabase();
    const steps = setupSteps('d1', db);
    const context = { plan: plan(false), managedInstallation: true };
    await steps['initialize-modules'].apply(context);
    await steps['bootstrap-admin'].apply(context);
    for (const table of ['sermons', 'events', 'ministries', 'groups', 'households', 'testimonies', 'bulletins', 'plans',
      'prayer_requests', 'checkins', 'learning_courses', 'learning_provider_connections', 'newcomer_submissions', 'media']) {
      expect(sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count, table).toBe(0);
    }
    for (const table of ['email_rules', 'email_templates', 'newcomer_statuses', 'newcomer_fields', 'activity_score_config', 'activity_score_dimensions']) {
      expect(Number(sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count), table).toBeGreaterThan(0);
    }
    expect(sqlite.prepare('SELECT name, is_default FROM campuses').all()).toEqual([{ name: 'Main Campus', is_default: 1 }]);
    expect(sqlite.prepare('SELECT role, active FROM campus_memberships').all()).toEqual([{ role: 'admin', active: 1 }]);
  });

  it('preserves the chosen marker and edited records on rerun, and refuses adding demo data after admin creation', async () => {
    const { sqlite, db } = migratedDatabase();
    const steps = setupSteps('d1', db);
    const first = { plan: plan(false), managedInstallation: true };
    await steps['initialize-modules'].apply(first);
    await steps['bootstrap-admin'].apply(first);
    sqlite.exec("UPDATE settings SET value='Custom Church' WHERE key='site.name.en'; INSERT INTO events (id, active) VALUES (500, 1);");
    await steps['initialize-modules'].apply({ ...first, plan: plan(true), recovering: true });
    await steps['bootstrap-admin'].apply(first);
    expect(sqlite.prepare("SELECT value FROM settings WHERE key='site.demo_content'").get()?.value).toBe('false');
    expect(sqlite.prepare("SELECT value FROM settings WHERE key='site.name.en'").get()?.value).toBe('Custom Church');
    expect(sqlite.prepare('SELECT id FROM events').all()).toEqual([{ id: 500 }]);
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM people').get()?.count).toBe(1);
    await expect(assertDemoSeedTarget({ backend: 'd1', db, canonicalDemoReady: async () => false })).rejects.toThrow(/fresh database/);
  });

  it.each([false, true])('leaves the absent marker untouched for a legacy install (managed: %s)', async (managedInstallation) => {
    const { sqlite, db } = migratedDatabase();
    const steps = setupSteps('d1', db);
    await steps['initialize-modules'].apply({ plan: plan(false), managedInstallation, recovering: managedInstallation });
    expect(sqlite.prepare("SELECT value FROM settings WHERE key='site.demo_content'").get()).toBeUndefined();
  });
});
