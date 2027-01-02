import { describe, expect, it } from 'vitest';
import catalog from '../../../config/capabilities.json';
import { summarizeReadiness, doctorExitCode, result } from '../../../scripts/setup/readiness.mjs';
import { redact } from '../../../scripts/setup/redact.mjs';
import { checkManifest } from '../../../scripts/setup/checks/manifest.mjs';
import { checkConfig } from '../../../scripts/setup/checks/config.mjs';
import { ALWAYS_REQUIRED_TABLES, PRIVATE_TABLES_BY_CAPABILITY, SUPABASE_TABLES_BY_CAPABILITY, TABLES_BY_CAPABILITY, checkDatabase, missingRequiredTables, qualifiedBaseTableNames } from '../../../scripts/setup/checks/database.mjs';
import { createCommandRunner } from '../../../scripts/setup/commands.mjs';
import { checkServices } from '../../../scripts/setup/checks/services.mjs';
import { runDoctor } from '../../../scripts/setup/doctor.mjs';
import { preservedStripeMode, renderWrangler } from '../../../scripts/setup/render-wrangler.mjs';
import { verifyMigrationCompleteness } from '../../../scripts/setup/verification.mjs';
import { readFile, readdir } from 'node:fs/promises';

const baseManifest = {
  schemaVersion: 1,
  mode: 'local',
  site: { slug: 'grace-church', name: 'Grace Church', locale: 'en', appOrigin: 'http://localhost:4321', emailFrom: 'serve@grace-church.invalid' },
  preset: 'website',
  modules: [...catalog.presets.website.modules],
  database: 'd1',
  demoData: false,
  resources: { d1DatabaseName: 'grace-church-db', d1DatabaseId: 'local', r2BucketName: 'grace-church-media', hyperdriveId: null },
} as const;

const SUPABASE_MIGRATIONS = [
  '0001_init.sql',
  '0002_giving.sql',
  '0003_registration.sql',
  '0004_custom_pages.sql',
  '0005_groups.sql',
  '0006_children_checkin.sql',
  '0007_admin_permissions.sql',
  '0008_page_builder.sql',
  '0009_member_portal.sql',
  '0010_stripe_webhook_events.sql',
  '0011_people_exports.sql',
  '0012_people_import_mappings.sql',
  '0013_service_attendance.sql',
  '0014_newcomers.sql',
  '0015_onboarding.sql',
  '0016_activity_score.sql',
  '0017_learning.sql',
  '0018_learning_sync_leases.sql',
  '0019_learning_sync_policy_fingerprint.sql',
  '0020_learning_google.sql',
  '0021_learning_google_receipt_lifecycle.sql',
  '0022_learning_google_cleanup_saga.sql',
  '0023_learning_canvas.sql',
  '0024_learning_canvas_cleanup_saga.sql',
  '0025_learning_sync_schedule.sql',
  '0026_activity_score_learning.sql',
  '0027_multi_campus.sql',
  '0028_member_identity.sql',
  '0029_identity_account.sql',
  '0030_identity_security_cutover.sql',
  '0031_identity_source_records.sql',
  '0032_identity_recovery_approval.sql',
  '0033_identity_merge_operations.sql',
  '0034_identity_business_intents.sql',
  '0035_identity_business_continuations.sql',
  '0036_identity_merge_execution.sql',
  '0037_planning_center.sql',
  '0038_community_workflows.sql',
  '0039_giving_production.sql',
  '0040_service_planning.sql',
  '0041_supported_locales.sql',
  '0042_registration_v2.sql',
  '0043_registration_party.sql',
  '0044_registration_builder.sql',
  '0045_registration_back_office.sql',
  '0046_registration_logistics.sql',
  '0047_pledges.sql',
  '0048_missions.sql',
  '0049_sms.sql',
  '0050_rls_all_tables.sql',
  '0052_learning_unlink.sql',
  '0053_learning_sync_continue.sql',
  '0054_signup_email_guard.sql',
  '0055_pt_br_locale.sql',
  '0056_signin_invitations.sql',
];

const rowResult = (rows: Record<string, unknown>[]) => ({ results: rows, meta: { changes: 0 }, success: true });

const EXPECTED_PRIVATE_TABLES_BY_CAPABILITY = {
  giving: ['church_private.stripe_webhook_events'],
  registration: [
    'church_private.stripe_webhook_events',
    'church_private.stripe_checkout_requests',
  ],
} as const;

const GOOGLE_CLASSROOM_TABLES = Object.freeze([
  'learning_google_oauth_states',
  'learning_google_registrations',
  'learning_google_notification_receipts',
  'learning_google_cleanup_tasks',
]);

const CANVAS_TABLES = Object.freeze([
  'learning_canvas_oauth_states',
  'learning_canvas_webhook_configs',
  'learning_canvas_event_receipts',
  'learning_canvas_cleanup_tasks',
]);

function relationRows(relations: string[]) {
  return relations.map((relation) => {
    const [table_schema, table_name] = relation.includes('.') ? relation.split('.', 2) : ['public', relation];
    return { table_schema, table_name, table_type: 'BASE TABLE' };
  });
}

function fakeDb(manifest: any = baseManifest, overrides: Record<string, unknown> = {}) {
  const enabled = new Set(manifest.modules);
  const moduleRows = catalog.order.map((key) => ({ key: `module.${key}`, value: enabled.has(key) ? '1' : '0' }));
  const tables = [...new Set([
    ...ALWAYS_REQUIRED_TABLES,
    ...Object.values(TABLES_BY_CAPABILITY).flat(),
    ...(manifest.database === 'supabase' ? Object.values(SUPABASE_TABLES_BY_CAPABILITY).flat() : []),
  ])];
  const privateRelations = [...new Set<string>(
    manifest.modules.flatMap((key: string) => [
      ...(EXPECTED_PRIVATE_TABLES_BY_CAPABILITY[key as keyof typeof EXPECTED_PRIVATE_TABLES_BY_CAPABILITY] ?? []),
    ]),
  )];
  const catalogRows = (overrides.catalogRows as ReturnType<typeof relationRows> | undefined) ?? relationRows([
    ...tables.map((name) => `public.${name}`),
    ...privateRelations,
  ]);
  return {
    prepare(sql: string) {
      const statement = {
        bind: (..._values: unknown[]) => statement,
        async first() {
          if (sql === 'SELECT 1 AS ok') return overrides.connectivity ?? { ok: 1 };
          if (sql.includes("role=?")) return overrides.admin ?? { count: 1 };
          throw new Error(`unexpected first query: ${sql}`);
        },
        async all() {
          if (sql.includes("key LIKE 'module.%'")) return rowResult((overrides.moduleRows as any) ?? moduleRows);
          if (sql.includes('sqlite_master')) return rowResult((overrides.tables as any) ?? tables.map((name) => ({ name })));
          if (sql.includes('information_schema.tables')) {
            if (overrides.tables) return rowResult(overrides.tables as any);
            const visible = sql.includes('table_type=?')
              ? catalogRows.filter((row) => row.table_type === 'BASE TABLE')
              : catalogRows;
            return rowResult(sql.includes('table_type')
              ? visible
              : visible.map(({ table_schema, table_name }) => ({ table_schema, table_name })));
          }
          if (sql.includes('FROM settings WHERE key IN')) return rowResult((overrides.backupRows as any) ?? []);
          if (sql.includes('church_private.stripe_webhook_events')) return rowResult((overrides.apiVersions as any) ?? []);
          if (sql === 'SELECT name FROM _migrations ORDER BY name') return rowResult((overrides.migrations as any) ?? SUPABASE_MIGRATIONS.map((name) => ({ name })));
          throw new Error(`unexpected all query: ${sql}`);
        },
      };
      return statement;
    },
  };
}

describe('doctor nightly backup record', () => {
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const success = (hours: number) => ({ key: 'backup.last_success', value: JSON.stringify({ at: ago(hours), key: 'backups/2026-07-01.sql', size: 7 }) });
  const failure = { key: 'backup.last_failure', value: JSON.stringify({ at: ago(1), reason: 'token', status: 401 }) };
  const run = async (backupRows: unknown[], manifest: any = baseManifest) => (await checkDatabase({
    db: fakeDb(manifest, { backupRows }), catalog, manifest, readDir: async () => SUPABASE_MIGRATIONS,
  })).filter((check: { code: string }) => check.code === 'database.ok' || check.code.startsWith('database.backup'));

  it('reports the last success, and warns when it is old or the last run failed', async () => {
    expect(await run([])).toMatchObject([{ code: 'database.ok' }]);
    expect(await run([success(7)])).toMatchObject([
      { code: 'database.ok' },
      { checkId: 'backups', code: 'database.backup-recent', severity: 'info', message: expect.stringContaining('backups/2026-07-01.sql, 7 bytes'),
        remediation: expect.stringContaining('npm run restore; see docs/restore.md') },
    ]);
    expect(await run([success(72)])).toMatchObject([{ code: 'database.ok' }, { code: 'database.backup-stale', severity: 'warning' }]);
    expect(await run([success(25), failure])).toMatchObject([
      { code: 'database.ok' },
      { code: 'database.backup-failed', severity: 'warning', message: expect.stringMatching(/token, HTTP 401.*Last successful backup/) },
    ]);
  });

  it('says nothing for Postgres, where the nightly D1 export does not run', async () => {
    expect(await run([failure], { ...baseManifest, database: 'supabase' })).toMatchObject([{ code: 'database.ok' }]);
  });
});

describe('doctor readiness model', () => {
  it('derives the approved readiness states and strict exit codes for stable single-segment codes', () => {
    const check = (code: string, severity: 'info' | 'warning' | 'error') => result(code, severity, code, `fix ${code}`);
    expect(summarizeReadiness([check('ok', 'info')]).status).toBe('ready');
    expect(summarizeReadiness([check('stripe', 'warning')]).status).toBe('ready-with-limitations');
    expect(summarizeReadiness([check('db', 'error')]).status).toBe('not-ready');
    expect(doctorExitCode([check('stripe', 'warning')], false)).toBe(0);
    expect(doctorExitCode([check('stripe', 'warning')], true)).toBe(1);
    expect(doctorExitCode([check('db', 'error')], false)).toBe(1);
    expect(() => result('Bad.Code', 'info', 'bad', 'fix')).toThrow(/code/i);
    expect(() => result('bad..code', 'info', 'bad', 'fix')).toThrow(/code/i);
  });

  it('derives stable states, validates strict booleans, and deep-freezes copied results', () => {
    const input = [result('all.ok', 'info', 'ready', 'none')];
    const ready = summarizeReadiness(input);
    expect(ready).toEqual({ schemaVersion: 2, status: 'ready', checks: input });
    expect(Object.isFrozen(ready)).toBe(true);
    expect(Object.isFrozen(ready.checks)).toBe(true);
    expect(ready.checks).not.toBe(input);
    expect(summarizeReadiness([result('stripe.absent', 'warning', 'limited', 'configure')]).status).toBe('ready-with-limitations');
    expect(summarizeReadiness([result('database.failed', 'error', 'failed', 'repair')]).status).toBe('not-ready');
    expect(doctorExitCode(input, false)).toBe(0);
    expect(doctorExitCode([result('stripe.absent', 'warning', 'limited', 'configure')], false)).toBe(0);
    expect(doctorExitCode([result('stripe.absent', 'warning', 'limited', 'configure')], true)).toBe(1);
    expect(() => doctorExitCode(input, 1 as any)).toThrow(/strict must be a boolean/i);
    expect(() => summarizeReadiness([result('same.code', 'info', 'one', 'none'), result('same.code', 'info', 'two', 'none')])).toThrow(/duplicate.*code/i);
    expect(() => result('bad.code', 'debug' as any, 'bad', 'fix')).toThrow(/severity/i);
  });

  it('redacts recursive values and keys using URL, encoded, and multiline variants', () => {
    const url = 'postgres://bob-user:p%40ssword@db.example/church?token=xYz12345';
    const value = {
      [url]: `failure for bob-user / p@ssword / ${encodeURIComponent('p@ssword')}`,
      nested: ['xYz12345', 'common', 'SESSION_SECRET=abcdefgh\nshort=xy'],
    };
    const safe = redact(value, [url, 'ordinary', 'SESSION_SECRET=abcdefgh\nshort=xy', 'tiny']);
    const json = JSON.stringify(safe);
    expect(json).not.toContain('bob-user');
    expect(json).not.toContain('p@ssword');
    expect(json).not.toContain('p%40ssword');
    expect(json).not.toContain('xYz12345');
    expect(json).not.toContain('abcdefgh');
    expect(json).not.toContain(url);
    expect(json).toContain('common');
    expect(Object.isFrozen(safe)).toBe(true);
    expect(Object.isFrozen(safe.nested)).toBe(true);
    const cyclic: any = {}; cyclic.self = cyclic;
    expect(() => redact(cyclic, [])).toThrow(/cyclic/i);
    expect(() => redact({ bad: new Date() }, [])).toThrow(/plain JSON/i);
  });

  it('does not derive unsafe short replacements from explicit, multiline, or URL secrets', () => {
    const shortUrl = 'postgres://a:b@db.example/x?q=c';
    const encodedShortUrl = 'postgres://%61%62%63:%64%65%66@db.example/x';
    const safe = redact({ message: `a abc def database schema remediation ${shortUrl} ${encodedShortUrl} A=a`, database: 'stable' }, [
      'A=a', 'X=xy\nY=short', shortUrl, encodedShortUrl,
    ]);
    expect(safe).toEqual({ message: 'a abc def database schema remediation [REDACTED] [REDACTED] A=a', database: 'stable' });
  });
});

describe('doctor manifest check', () => {
  it('reports missing, invalid, and canonical manifests without exposing raw data', async () => {
    expect(await checkManifest({ catalog, readManifest: async () => { const error: any = new Error('gone'); error.code = 'ENOENT'; throw error; } }))
      .toEqual([expect.objectContaining({ code: 'manifest.missing', severity: 'error' })]);
    const invalid: any = { ...baseManifest, modules: ['gifts'], site: { ...baseManifest.site, name: 'PRIVATE-VALUE' } };
    const bad = await checkManifest({ catalog, manifest: invalid, secrets: ['PRIVATE-VALUE'] });
    expect(bad).toEqual([expect.objectContaining({ code: 'manifest.invalid', severity: 'error' })]);
    expect(JSON.stringify(bad)).not.toContain('PRIVATE-VALUE');
    expect(await checkManifest({ catalog, manifest: { ...baseManifest, resources: { ...baseManifest.resources, d1DatabaseId: null } } })).toEqual([
      expect.objectContaining({ code: 'manifest.invalid', severity: 'error' }),
    ]);
    expect(await checkManifest({ catalog, manifest: baseManifest })).toEqual([
      expect.objectContaining({ code: 'manifest.ok', severity: 'info' }),
    ]);
  });
});

describe('doctor generated configuration check', () => {
  it('checks exact generated bytes, provider binding, placeholders, crons, and deprecation', async () => {
    const template = await readFile('config/wrangler.template.jsonc', 'utf8');
    const config = renderWrangler(template, baseManifest);
    expect(await checkConfig({ manifest: baseManifest, template, config, hostEnv: {} })).toEqual([
      expect.objectContaining({ code: 'config.ok', severity: 'info' }),
    ]);
    const drift = await checkConfig({ manifest: baseManifest, template, config: config.replace('"DB_BACKEND": "d1"', '"DB_BACKEND": "bogus"').replace('"binding": "DB"', '"binding": "WRONG"') + '\n// @@LEFT@@ YOUR_ID\n', hostEnv: { WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: 'secret-value' } });
    expect(drift.map((entry) => entry.code)).toEqual([
      'config.placeholder', 'config.backend', 'config.binding', 'config.drift', 'config.hyperdrive-env-deprecated',
    ]);
  });

  it('reports a deployed cron list that lacks a schedule, adds one, or reorders them, for both providers', async () => {
    const template = await readFile('config/wrangler.template.jsonc', 'utf8');
    const supabase: any = {
      ...baseManifest, database: 'supabase', preset: 'full-church', modules: [...catalog.presets['full-church'].modules],
      resources: { d1DatabaseName: null, d1DatabaseId: null, r2BucketName: 'grace-church-media', hyperdriveId: 'local' },
    };
    for (const manifest of [baseManifest, supabase]) {
      const config = renderWrangler(template, manifest);
      const crons: string[] = JSON.parse(/"crons": (\[.*?\])/.exec(config)![1]);
      const list = (values: string[]) => JSON.stringify(values).replaceAll('","', '", "');
      const variants = [
        ...crons.map((cron) => crons.filter((value) => value !== cron)),
        [...crons, '30 2 * * *'],
        [...crons].reverse(),
      ];
      for (const variant of variants) {
        const changed = config.replace(list(crons), () => list(variant));
        expect(changed).not.toBe(config);
        const found = await checkConfig({ manifest, template, config: changed, hostEnv: {} });
        expect(found.map((entry) => [entry.code, entry.severity]), list(variant))
          .toEqual([['config.drift', 'error'], ['config.worker-crons', 'error']]);
      }
    }
  });

  it('accepts the canonical Supabase configuration and requires its test-mode marker', async () => {
    const template = await readFile('config/wrangler.template.jsonc', 'utf8');
    const supabase: any = {
      ...baseManifest, database: 'supabase', preset: 'full-church', modules: [...catalog.presets['full-church'].modules],
      resources: { d1DatabaseName: null, d1DatabaseId: null, r2BucketName: 'grace-church-media', hyperdriveId: 'local' },
    };
    const config = renderWrangler(template, supabase);
    expect(await checkConfig({ manifest: supabase, template, config, hostEnv: {} })).toEqual([
      expect.objectContaining({ code: 'config.ok' }),
    ]);
    const withoutTestMode = config.replace(', "STRIPE_MODE": "test"', '');
    expect((await checkConfig({ manifest: supabase, template, config: withoutTestMode, hostEnv: {} })).map((entry) => entry.code))
      .toEqual(['config.stripe-mode', 'config.drift']);
  });

  it('accepts and preserves an explicit Stripe live opt-in, and rejects live without confirmation', async () => {
    const template = await readFile('config/wrangler.template.jsonc', 'utf8');
    const supabase: any = {
      ...baseManifest, database: 'supabase', preset: 'full-church', modules: [...catalog.presets['full-church'].modules],
      resources: { d1DatabaseName: null, d1DatabaseId: null, r2BucketName: 'grace-church-media', hyperdriveId: 'local' },
    };
    const testConfig = renderWrangler(template, supabase);
    const live = testConfig.replace(', "STRIPE_MODE": "test"', ', "STRIPE_MODE": "live", "STRIPE_LIVE_CONFIRMED": "1"');
    expect(preservedStripeMode(testConfig)).toBe('test');
    expect(preservedStripeMode(live)).toBe('live');
    expect(preservedStripeMode(null as any)).toBe('test');
    // Rerendering from an existing live config keeps live; the default is still test.
    expect(renderWrangler(template, supabase, { stripeMode: preservedStripeMode(live) })).toBe(live);
    expect(renderWrangler(template, supabase)).toBe(testConfig);
    expect(await checkConfig({ manifest: supabase, template, config: live, hostEnv: {} })).toEqual([
      expect.objectContaining({ code: 'config.ok' }),
    ]);
    // live without STRIPE_LIVE_CONFIRMED=1 is not an opt-in.
    const unconfirmed = testConfig.replace(', "STRIPE_MODE": "test"', ', "STRIPE_MODE": "live"');
    expect(preservedStripeMode(unconfirmed)).toBe('test');
    expect((await checkConfig({ manifest: supabase, template, config: unconfirmed, hostEnv: {} })).map((entry) => entry.code))
      .toEqual(['config.stripe-mode', 'config.drift']);
    // D1 never renders or accepts a Stripe mode.
    expect(renderWrangler(template, baseManifest as any, { stripeMode: 'live' })).not.toContain('STRIPE_');
  });

  it('accepts only the recorded baseline local D1 identifier as preserved legacy storage identity', async () => {
    const template = await readFile('config/wrangler.template.jsonc', 'utf8');
    const manifest = { ...baseManifest, resources: { ...baseManifest.resources, d1DatabaseId: 'YOUR_D1_DATABASE_ID' } };
    const config = renderWrangler(template, manifest);
    expect(await checkConfig({ manifest, template, config, hostEnv: {} })).toEqual([
      expect.objectContaining({ code: 'config.ok', severity: 'info' }),
    ]);
    expect((await checkConfig({ manifest, template, config: `${config}\n// YOUR_OTHER_ID`, hostEnv: {} })).map((entry) => entry.code))
      .toContain('config.placeholder');
  });

  it('finds the deprecated Hyperdrive variable in any injected additional file without exposing contents', async () => {
    const template = await readFile('config/wrangler.template.jsonc', 'utf8');
    const config = renderWrangler(template, baseManifest);
    const secret = 'PRIVATE-CONNECTION-CONTENT';
    const findings = await checkConfig({
      manifest: baseManifest,
      template,
      config,
      hostEnv: {},
      files: { '.dev.vars': `WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=${secret}`, '.env': 'SAFE=1' },
    });
    expect(findings.map((entry) => entry.code)).toEqual(['config.hyperdrive-env-deprecated']);
    expect(JSON.stringify(findings)).not.toContain(secret);
    await expect(checkConfig({ manifest: baseManifest, template, config, hostEnv: {}, files: { '.dev.vars': 1 } as any }))
      .rejects.toThrow(/files/i);
    await expect(checkConfig({ manifest: baseManifest, template, config, hostEnv: {}, files: [config, 1] as any }))
      .rejects.toThrow(/files/i);
  });
});

describe('doctor database check', () => {
  it('accepts complete D1 and Supabase installs and reports D1 CLI limitation', async () => {
    const runner = { run: async () => ({ stdout: 'OPTIONS\n  --local\n  --remote\n', stderr: '', exitCode: 0 }) };
    const d1 = await checkDatabase({ db: fakeDb(), catalog, manifest: baseManifest, readDir: async () => [], runner, wranglerBin: 'wrangler', configPath: 'wrangler.jsonc' });
    expect(d1.map((entry) => [entry.code, entry.severity])).toEqual([
      ['database.d1-migrations-unavailable', 'info'], ['database.ok', 'info'],
    ]);
    const supabase = { ...baseManifest, preset: 'full-church', modules: [...catalog.presets['full-church'].modules], database: 'supabase', resources: { d1DatabaseName: null, d1DatabaseId: null, r2BucketName: 'grace-church-media', hyperdriveId: 'local' } } as const;
    const pg = await checkDatabase({ db: fakeDb(supabase), catalog, manifest: supabase, readDir: async () => [SUPABASE_MIGRATIONS.at(-1)!, SUPABASE_MIGRATIONS.at(-2)!, SUPABASE_MIGRATIONS[0], 'ignore.example', ...SUPABASE_MIGRATIONS.slice(1, -2)] });
    expect(pg).toEqual([expect.objectContaining({ code: 'database.ok', severity: 'info' })]);
  });

  it('warns when stored Stripe webhook events used a different API version than the pinned one', async () => {
    const supabase = { ...baseManifest, preset: 'full-church', modules: [...catalog.presets['full-church'].modules], database: 'supabase', resources: { d1DatabaseName: null, d1DatabaseId: null, r2BucketName: 'grace-church-media', hyperdriveId: 'local' } } as const;
    const readDir = async () => SUPABASE_MIGRATIONS;
    const stale = await checkDatabase({ db: fakeDb(supabase, { apiVersions: [{ api_version: '2024-06-20' }] }), catalog, manifest: supabase, readDir });
    expect(stale).toContainEqual(expect.objectContaining({ code: 'database.stripe-api-version', severity: 'warning', remediation: expect.stringContaining('2025-03-31.basil') }));
    expect(stale.some((entry) => entry.severity === 'error')).toBe(false);
    // The doctor's pinned version equals the runtime constant.
    const { STRIPE_API_VERSION } = await import('../../../src/lib/stripe');
    expect(STRIPE_API_VERSION).toBe('2025-03-31.basil');
    expect(stale[0].message).toContain(STRIPE_API_VERSION);
  });

  // The doctor reports a fixed answer instead of asking on every run. When this fails,
  // Wrangler can list pending migrations as JSON: make checkDatabase use it.
  it('matches the installed Wrangler, which has no machine-readable D1 migration list', async () => {
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, WRANGLER_SEND_METRICS: 'false', CLOUDFLARE_API_BASE_URL: 'http://127.0.0.1:9' };
    const help = await createCommandRunner().run('node_modules/.bin/wrangler', ['d1', 'migrations', 'list', '--help'], { env });
    expect(help.stdout).toMatch(/^\s*--local\b/m);
    expect(help.stdout).not.toMatch(/^\s*--json\b/m);
  }, 60_000);

  it('fails closed on connectivity, malformed rows, module drift, missing admin/tables, and migration drift', async () => {
    const malformed = fakeDb(baseManifest, { moduleRows: [{ key: 'module.sermons', value: '2' }], admin: { count: 0 }, tables: [{ name: 'people' }] });
    const issues = await checkDatabase({ db: malformed, catalog, manifest: baseManifest, readDir: async () => [] });
    expect(issues.map((entry) => entry.code)).toEqual([
      'database.modules', 'database.admin', 'database.tables', 'database.d1-migrations-unavailable',
    ]);
    const broken = fakeDb(baseManifest, { connectivity: { nope: 1 } });
    expect(await checkDatabase({ db: broken, catalog, manifest: baseManifest, readDir: async () => [] })).toEqual([
      expect.objectContaining({ code: 'database.connectivity', severity: 'error' }),
    ]);
    const supabase = { ...baseManifest, preset: 'full-church', modules: [...catalog.presets['full-church'].modules], database: 'supabase', resources: { d1DatabaseName: null, d1DatabaseId: null, r2BucketName: 'grace-church-media', hyperdriveId: 'local' } } as const;
    const pg = await checkDatabase({ db: fakeDb(supabase, { migrations: [{ name: 'wrong.sql' }] }), catalog, manifest: supabase, readDir: async () => ['0001_init.sql'] });
    expect(pg.map((entry) => entry.code)).toContain('database.migrations');
    const throwing = { prepare() { throw new Error('postgres://secret-value'); } };
    const safe = await checkDatabase({ db: throwing, catalog, manifest: baseManifest, readDir: async () => [], secrets: ['postgres://secret-value'] });
    expect(safe).toEqual([expect.objectContaining({ code: 'database.exception', severity: 'error' })]);
    expect(JSON.stringify(safe)).not.toContain('secret-value');
  });

  it('accepts a held migration that is recorded without its file, and nothing else', async () => {
    const supabase = { ...baseManifest, preset: 'full-church', modules: [...catalog.presets['full-church'].modules], database: 'supabase', resources: { d1DatabaseName: null, d1DatabaseId: null, r2BucketName: 'grace-church-media', hyperdriveId: 'local' } } as const;
    const files = SUPABASE_MIGRATIONS.filter((name) => name !== '0051_giving_expenses.sql');
    // Sorted like the query and the directory, so that later migrations can join the list.
    const run = async (recorded: string[], readDir = files) => (await checkDatabase({
      db: fakeDb(supabase, { migrations: [...recorded].sort().map((name) => ({ name })) }), catalog, manifest: supabase, readDir: async () => [...readDir].sort(),
    })).map((entry: { code: string; severity: string }) => [entry.code, entry.severity]);
    const held = [...files, '0051_giving_expenses.sql'];
    const note = [['database.held-migration', 'info'], ['database.ok', 'info']];
    const drift = [['database.migrations', 'error']];
    expect(await run(held)).toEqual(note);
    // A later migration can be applied before or after the held one returns.
    expect(await run([...held, '0099_later.sql'], [...files, '0099_later.sql'])).toEqual(note);
    expect(await run(held, held)).toEqual([['database.ok', 'info']]);
    // With the file back, a database without it has to migrate.
    expect(await run(files, held)).toEqual(drift);
    expect(await run([...files, '0051_other.sql'])).toEqual(drift);
    expect(await run(held.slice(1))).toEqual(drift);
    expect(await run([...held, '0051_giving_expenses.sql'])).toEqual(drift);
  });

  it('probes every operational table owned by every capability plus always-required core tables', async () => {
    expect(PRIVATE_TABLES_BY_CAPABILITY).toEqual(EXPECTED_PRIVATE_TABLES_BY_CAPABILITY);
    expect(Object.keys(TABLES_BY_CAPABILITY).sort()).toEqual([...catalog.order].sort());
    expect(ALWAYS_REQUIRED_TABLES).toEqual(expect.arrayContaining(['people', 'settings', 'media', 'tokens']));
    expect(TABLES_BY_CAPABILITY.registration).toEqual(expect.arrayContaining([
      'reg_events', 'reg_event_i18n', 'reg_questions', 'reg_question_i18n', 'registrations', 'reg_answers', 'reg_attendees', 'reg_attendee_answers', 'reg_ticket_types', 'reg_ticket_type_i18n', 'reg_checkins', 'reg_activity', 'reg_event_access', 'reg_outbox',
    ]));
    expect(TABLES_BY_CAPABILITY['event-logistics']).toEqual([
      'reg_tags', 'reg_attendee_tags', 'reg_venues', 'reg_room_types', 'reg_rooms', 'reg_room_assignments',
      'reg_tables', 'reg_table_seats', 'reg_groups', 'reg_group_members',
    ]);
    expect(TABLES_BY_CAPABILITY.portal).toEqual(expect.arrayContaining([
      'group_members', 'group_files', 'prayer_items', 'households', 'household_members',
    ]));
    expect(TABLES_BY_CAPABILITY.portal).toEqual(expect.arrayContaining(['reg_events', 'reg_event_i18n', 'registrations', 'event_admins']));
    expect(SUPABASE_TABLES_BY_CAPABILITY.portal).toBeUndefined();
    expect(TABLES_BY_CAPABILITY.giving).toEqual(expect.arrayContaining(['funds', 'fund_i18n', 'gifts', 'recurring_gifts', 'households', 'household_members']));
    expect(TABLES_BY_CAPABILITY.children).toEqual(expect.arrayContaining(['checkin_events', 'checkins', 'households', 'household_members']));
    expect(TABLES_BY_CAPABILITY.attendance).toEqual([
      'service_attendance', 'service_type_checkin_events', 'service_checkin_link_state',
    ]);
    expect(TABLES_BY_CAPABILITY.newcomers).toEqual(expect.arrayContaining([
      'newcomer_submissions', 'newcomer_activity', 'newcomer_rate_limits',
    ]));
    expect(TABLES_BY_CAPABILITY.people).toEqual([
      'households', 'household_members', 'person_notes', 'audit_events', 'people_import_mappings',
      'planning_center_connections', 'planning_center_sync_cursors', 'planning_center_sync_jobs',
      'planning_center_sync_receipts', 'planning_center_person_mappings', 'planning_center_webhook_receipts',
      'planning_center_external_evidence',
    ]);
    expect(TABLES_BY_CAPABILITY.learning).toEqual(expect.arrayContaining([
      ...GOOGLE_CLASSROOM_TABLES,
      ...CANVAS_TABLES,
    ]));
    expect(TABLES_BY_CAPABILITY.groups).toContain('group_reg_events');
    expect(SUPABASE_TABLES_BY_CAPABILITY.groups).toBeUndefined();
    const full = { ...baseManifest, preset: 'full-church', modules: [...catalog.order], database: 'supabase', resources: { d1DatabaseName: null, d1DatabaseId: null, r2BucketName: 'grace-church-media', hyperdriveId: 'local' } } as const;
    const allTables = [...new Set([...ALWAYS_REQUIRED_TABLES, ...Object.values(TABLES_BY_CAPABILITY).flat(), ...Object.values(SUPABASE_TABLES_BY_CAPABILITY).flat()])];
    const allRelations = [
      ...allTables.map((table) => `public.${table}`),
      ...new Set(Object.values(EXPECTED_PRIVATE_TABLES_BY_CAPABILITY).flat()),
    ];
    const migrationFiles = [...SUPABASE_MIGRATIONS];
    expect(await checkDatabase({ db: fakeDb(full, { tables: relationRows(allRelations) }), catalog, manifest: full, readDir: async () => migrationFiles }))
      .toEqual([expect.objectContaining({ code: 'database.ok' })]);
    for (const [capability, owned] of Object.entries(TABLES_BY_CAPABILITY)) {
      for (const missing of owned) {
        const tables = relationRows(allRelations.filter((name) => name !== `public.${missing}`));
        const findings = await checkDatabase({ db: fakeDb(full, { tables }), catalog, manifest: full, readDir: async () => migrationFiles });
        expect(findings.map((entry) => entry.code), `${capability} must require ${missing}`).toContain('database.tables');
      }
    }
    for (const missing of ALWAYS_REQUIRED_TABLES) {
      const tables = relationRows(allRelations.filter((name) => name !== `public.${missing}`));
      const findings = await checkDatabase({ db: fakeDb(full, { tables }), catalog, manifest: full, readDir: async () => migrationFiles });
      expect(findings.map((entry) => entry.code), `core must require ${missing}`).toContain('database.tables');
    }
    for (const [capability, owned] of Object.entries(EXPECTED_PRIVATE_TABLES_BY_CAPABILITY)) {
      for (const missing of owned) {
        const tables = relationRows(allRelations.filter((name) => name !== missing));
        const findings = await checkDatabase({ db: fakeDb(full, { tables }), catalog, manifest: full, readDir: async () => migrationFiles });
        expect(findings.map((entry) => entry.code), `${capability} must require ${missing}`).toContain('database.tables');
      }
    }
  });

  it('requires private relations only for the corresponding Supabase capabilities', async () => {
    const supabaseWebsite = { ...baseManifest, database: 'supabase', resources: { d1DatabaseName: null, d1DatabaseId: null, r2BucketName: 'grace-church-media', hyperdriveId: 'local' } } as const;
    const migrationFiles = [...SUPABASE_MIGRATIONS];
    expect(await checkDatabase({ db: fakeDb(supabaseWebsite), catalog, manifest: supabaseWebsite, readDir: async () => migrationFiles }))
      .toEqual([expect.objectContaining({ code: 'database.ok' })]);

    const giving = { ...supabaseWebsite, modules: [...supabaseWebsite.modules, 'giving'] } as const;
    const publicOnly = relationRows([
      ...new Set([...ALWAYS_REQUIRED_TABLES, ...Object.values(TABLES_BY_CAPABILITY).flat(), ...Object.values(SUPABASE_TABLES_BY_CAPABILITY).flat()]),
    ].map((table) => `public.${table}`));
    const findings = await checkDatabase({ db: fakeDb(giving, { tables: publicOnly }), catalog, manifest: giving, readDir: async () => migrationFiles });
    expect(findings.map((entry) => entry.code)).toContain('database.tables');
  });

  it('checks migration-created tables independently for each compatible provider', async () => {
    const createdByProvider: Record<'d1' | 'supabase', Set<string>> = { d1: new Set(), supabase: new Set() };
    for (const [provider, directory] of [['d1', 'migrations'], ['supabase', 'migrations-supabase']] as const) {
      for (const file of (await readdir(directory)).filter((name) => name.endsWith('.sql'))) {
        const sql = await readFile(`${directory}/${file}`, 'utf8');
        for (const match of sql.matchAll(/\bCREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+(?:"?([a-z][a-z0-9_]*)"?\s*\.\s*)?"?([a-z][a-z0-9_]*)"?/gi)) {
          createdByProvider[provider].add(provider === 'supabase' ? `${match[1] ?? 'public'}.${match[2]}` : match[2]);
        }
      }
    }
    expect(missingRequiredTables(catalog, 'd1', createdByProvider.d1)).toEqual([]);
    expect(missingRequiredTables(catalog, 'supabase', createdByProvider.supabase)).toEqual([]);
    expect(createdByProvider.d1.has('stripe_webhook_events')).toBe(false);
    expect(createdByProvider.d1.has('stripe_checkout_requests')).toBe(false);
    expect(createdByProvider.d1.has('church_private.stripe_webhook_events')).toBe(false);
    expect(createdByProvider.d1.has('church_private.stripe_checkout_requests')).toBe(false);
    expect(createdByProvider.supabase.has('church_private.stripe_webhook_events')).toBe(true);
    expect(createdByProvider.supabase.has('church_private.stripe_checkout_requests')).toBe(true);

    const d1MissingSermons = new Set(createdByProvider.d1); d1MissingSermons.delete('sermons');
    const pgMissingSermons = new Set(createdByProvider.supabase); pgMissingSermons.delete('public.sermons');
    expect(createdByProvider.supabase.has('public.sermons')).toBe(true);
    expect(createdByProvider.d1.has('sermons')).toBe(true);
    expect(missingRequiredTables(catalog, 'd1', d1MissingSermons)).toContain('sermons');
    expect(missingRequiredTables(catalog, 'supabase', pgMissingSermons)).toContain('public.sermons');

    for (const missing of GOOGLE_CLASSROOM_TABLES) {
      const d1MissingGoogleTable = new Set(createdByProvider.d1);
      d1MissingGoogleTable.delete(missing);
      const pgMissingGoogleTable = new Set(createdByProvider.supabase);
      pgMissingGoogleTable.delete(`public.${missing}`);
      expect(
        missingRequiredTables(catalog, 'd1', d1MissingGoogleTable),
        `D1 doctor must require ${missing}`,
      ).toContain(missing);
      expect(
        missingRequiredTables(catalog, 'supabase', pgMissingGoogleTable),
        `PostgreSQL doctor must require public.${missing}`,
      ).toContain(`public.${missing}`);
    }
    for (const missing of CANVAS_TABLES) {
      const d1MissingCanvasTable = new Set(createdByProvider.d1);
      d1MissingCanvasTable.delete(missing);
      const pgMissingCanvasTable = new Set(createdByProvider.supabase);
      pgMissingCanvasTable.delete(`public.${missing}`);
      expect(
        missingRequiredTables(catalog, 'd1', d1MissingCanvasTable),
        `D1 doctor must require ${missing}`,
      ).toContain(missing);
      expect(
        missingRequiredTables(catalog, 'supabase', pgMissingCanvasTable),
        `PostgreSQL doctor must require public.${missing}`,
      ).toContain(`public.${missing}`);
    }
  });

  it('verifies Supabase migration completeness against qualified public and private relations', async () => {
    const full = { ...baseManifest, preset: 'full-church', modules: [...catalog.order], database: 'supabase', resources: { d1DatabaseName: null, d1DatabaseId: null, r2BucketName: 'grace-church-media', hyperdriveId: 'local' } } as const;
    await expect(verifyMigrationCompleteness({ db: fakeDb(full), backend: 'supabase', catalog, root: process.cwd() }))
      .resolves.toBe(true);

    const publicTables = [...new Set([...ALWAYS_REQUIRED_TABLES, ...Object.values(TABLES_BY_CAPABILITY).flat(), ...Object.values(SUPABASE_TABLES_BY_CAPABILITY).flat()])];
    const missingPrivate = relationRows([
      ...publicTables.map((table) => `public.${table}`),
      'church_private.stripe_webhook_events',
    ]);
    await expect(verifyMigrationCompleteness({ db: fakeDb(full, { tables: missingPrivate }), backend: 'supabase', catalog, root: process.cwd() }))
      .resolves.toBe(false);
  });

  it('rejects a required Supabase relation implemented as a view in both readiness seams', async () => {
    const full = { ...baseManifest, preset: 'full-church', modules: [...catalog.order], database: 'supabase', resources: { d1DatabaseName: null, d1DatabaseId: null, r2BucketName: 'grace-church-media', hyperdriveId: 'local' } } as const;
    const publicTables = [...new Set([...ALWAYS_REQUIRED_TABLES, ...Object.values(TABLES_BY_CAPABILITY).flat(), ...Object.values(SUPABASE_TABLES_BY_CAPABILITY).flat()])];
    const relations = [
      ...publicTables.map((table) => `public.${table}`),
      ...new Set(Object.values(EXPECTED_PRIVATE_TABLES_BY_CAPABILITY).flat()),
    ];
    const impostor = relationRows(relations).map((row) =>
      row.table_schema === 'church_private' && row.table_name === 'stripe_webhook_events'
        ? { ...row, table_type: 'VIEW' }
        : row,
    );
    const db = fakeDb(full, { catalogRows: impostor });
    const migrationFiles = [...SUPABASE_MIGRATIONS];

    const findings = await checkDatabase({ db, catalog, manifest: full, readDir: async () => migrationFiles });
    const migrationComplete = await verifyMigrationCompleteness({ db, backend: 'supabase', catalog, root: process.cwd() });
    expect({
      tableFinding: findings.some((entry) => entry.code === 'database.tables'),
      migrationComplete,
    }).toEqual({ tableFinding: true, migrationComplete: false });
  });

  it('fails closed on malformed or duplicated qualified base-table rows', () => {
    const row = { table_schema: 'public', table_name: 'people', table_type: 'BASE TABLE' };
    expect(() => qualifiedBaseTableNames([row, { ...row }])).toThrow(/duplicated/i);
    expect(() => qualifiedBaseTableNames([{ ...row, table_type: 'VIEW' }])).toThrow(/invalid/i);
    expect(() => qualifiedBaseTableNames([{ table_schema: 'public', table_name: 'people' }])).toThrow(/invalid/i);
  });
});

describe('doctor capability services check', () => {
  it('reports required R2, email by mode, exact Stripe states, and optional backup', async () => {
    const full = { ...baseManifest, mode: 'deploy', preset: 'full-church', modules: [...catalog.presets['full-church'].modules], database: 'supabase', resources: { d1DatabaseName: null, d1DatabaseId: null, r2BucketName: 'grace-church-media', hyperdriveId: 'hd' } } as const;
    const absent = await checkServices({ catalog, manifest: full, presence: { worker: false, r2: false, hyperdrive: false, email: false, emailDevLog: false, stripeSecretKey: false, stripeWebhookSecret: false, backup: false } });
    expect(absent.map((entry) => entry.code)).toEqual(['services.worker', 'services.r2', 'services.hyperdrive', 'services.email', 'services.stripe-absent', 'services.newcomer-rate-limit-secret', 'services.identity-verification-secret', 'services.identity-source-key', 'services.identity-recovery-key', 'services.backup-absent']);
    expect(absent.find((entry) => entry.code === 'services.stripe-absent')?.message).toMatch(/free registration.*offline giving/i);
    const partial = await checkServices({ catalog, manifest: full, presence: { worker: true, r2: true, hyperdrive: true, email: true, emailDevLog: false, stripeSecretKey: true, stripeWebhookSecret: false, backup: true } });
    expect(partial.map((entry) => [entry.code, entry.severity])).toEqual([
      ['services.worker-ok', 'info'], ['services.r2-ok', 'info'], ['services.hyperdrive-ok', 'info'], ['services.email-ok', 'info'], ['services.stripe-partial', 'error'], ['services.newcomer-rate-limit-secret', 'error'], ['services.identity-verification-secret', 'error'], ['services.identity-source-key', 'error'], ['services.identity-recovery-key', 'error'], ['services.backup-ok', 'info'],
    ]);
    const complete = await checkServices({ catalog, manifest: full, presence: { worker: true, r2: true, hyperdrive: true, email: true, emailDevLog: false, identityVerificationSecretStatus: 'valid', identitySourceKeyStatus: 'valid', identityRecoveryKeyStatus: 'valid', stripeSecretKey: true, stripeWebhookSecret: true, backup: false } });
    expect(complete.find((entry) => entry.code === 'services.stripe-unverifiable')?.severity).toBe('warning');
    expect(complete.find((entry) => entry.code === 'services.backup-absent')?.severity).toBe('info');
    // Neither credentials nor a recent export is a tested backup.
    // Supabase churches follow Supabase's own procedure; the command refuses those exports.
    for (const text of [partial.find((entry) => entry.code === 'services.backup-ok')?.remediation,
      complete.find((entry) => entry.code === 'services.backup-absent')?.remediation]) {
      expect(text).toContain("Supabase's restore procedure in a separate project, and compare the row counts");
      expect(text).toContain('npm run restore only for a supported PostgreSQL custom archive and a new, empty database');
      expect(text).toContain('On another PostgreSQL server, use npm run backup.');
      expect(text).not.toContain('Practice with npm run restore');
    }
    const local = await checkServices({ catalog, manifest: baseManifest, presence: { worker: true, r2: true, hyperdrive: false, email: false, emailDevLog: true, identityVerificationSecretStatus: 'valid', identitySourceKeyStatus: 'valid', identityRecoveryKeyStatus: 'valid', stripeSecretKey: false, stripeWebhookSecret: false, backup: false } });
    expect(local.map((entry) => entry.code)).toEqual(['services.worker-ok', 'services.r2-ok', 'services.email-dev', 'services.identity-verification-secret-ok', 'services.identity-source-key-ok', 'services.identity-recovery-key-ok', 'services.backup-absent']);
    expect(local.at(-1)?.remediation).toContain('npm run backup; see docs/restore.md');
    const nightly = await checkServices({ catalog, manifest: baseManifest, presence: { worker: true, r2: true, hyperdrive: false, email: false, emailDevLog: true, stripeSecretKey: false, stripeWebhookSecret: false, backup: true } });
    expect(nightly.at(-1)).toMatchObject({ code: 'services.backup-ok', remediation: expect.stringContaining('npm run restore; see docs/restore.md') });
    for (const entry of [local.at(-1), nightly.at(-1)]) expect(entry?.remediation).not.toContain('Supabase');
  });

  it('fails local live or unknown Stripe values and reports deploy value classification as unverifiable', async () => {
    const full: any = { ...baseManifest, database: 'supabase', modules: [...catalog.presets['full-church'].modules], resources: { d1DatabaseName: null, d1DatabaseId: null, r2BucketName: 'grace-church-media', hyperdriveId: 'hd' } };
    const basePresence = { worker: true, r2: true, hyperdrive: true, email: true, emailDevLog: false, identityVerificationSecretStatus: 'valid' as const, identitySourceKeyStatus: 'valid' as const, identityRecoveryKeyStatus: 'valid' as const, stripeSecretKey: true, stripeWebhookSecret: true, backup: false };
    for (const classification of ['live', 'unknown']) {
      const findings = await checkServices({ catalog, manifest: full, presence: { ...basePresence, stripeClassification: classification, stripeModeTest: true, stripeClassificationVerifiable: true } });
      expect(findings).toContainEqual(expect.objectContaining({ code: `services.stripe-${classification}`, severity: 'error' }));
      expect(findings).not.toContainEqual(expect.objectContaining({ code: 'services.stripe-ok' }));
    }
    const deploy = await checkServices({ catalog, manifest: { ...full, mode: 'deploy' }, presence: { ...basePresence, stripeClassification: 'unverifiable', stripeModeTest: true, stripeClassificationVerifiable: false } });
    expect(deploy).toContainEqual(expect.objectContaining({ code: 'services.stripe-unverifiable', severity: 'warning', message: expect.stringMatching(/test mode.*value.*unverifiable/i) }));
  });

  it('reports an explicit live mode honestly: live keys pass, test keys or partial pairs fail', async () => {
    const full: any = { ...baseManifest, database: 'supabase', modules: [...catalog.presets['full-church'].modules], resources: { d1DatabaseName: null, d1DatabaseId: null, r2BucketName: 'grace-church-media', hyperdriveId: 'hd' } };
    const basePresence = { worker: true, r2: true, hyperdrive: true, email: true, emailDevLog: false, identityVerificationSecretStatus: 'valid' as const, identitySourceKeyStatus: 'valid' as const, identityRecoveryKeyStatus: 'valid' as const, stripeSecretKey: true, stripeWebhookSecret: true, backup: false };
    const live = (classification: string, verifiable = true) => checkServices({ catalog, manifest: full, presence: { ...basePresence, stripeClassification: classification, stripeModeTest: false, stripeModeLive: true, stripeClassificationVerifiable: verifiable } });
    expect(await live('live')).toContainEqual(expect.objectContaining({ code: 'services.stripe-live-ok', severity: 'info' }));
    expect(await live('test')).toContainEqual(expect.objectContaining({ code: 'services.stripe-unknown', severity: 'error' }));
    expect(await live('unknown')).toContainEqual(expect.objectContaining({ code: 'services.stripe-unknown', severity: 'error' }));
    expect(await live('unverifiable', false)).toContainEqual(expect.objectContaining({ code: 'services.stripe-unverifiable', severity: 'warning' }));
    // A live key while the runtime is still in test mode remains an error.
    const mismatch = await checkServices({ catalog, manifest: full, presence: { ...basePresence, stripeClassification: 'live', stripeModeTest: true, stripeClassificationVerifiable: true } });
    expect(mismatch).toContainEqual(expect.objectContaining({ code: 'services.stripe-live', severity: 'error' }));
  });

  it('fails missing mandatory email/Stripe and unknown required services instead of silently ignoring them', async () => {
    const future: any = structuredClone(catalog);
    future.providers.d1.requiredServices = ['worker', 'r2', 'email', 'stripe', 'mystery'];
    const findings = await checkServices({ catalog: future, manifest: baseManifest, presence: { worker: true, r2: true, hyperdrive: false, email: false, emailDevLog: false, identityVerificationSecretStatus: 'valid', identitySourceKeyStatus: 'valid', identityRecoveryKeyStatus: 'valid', stripeSecretKey: false, stripeWebhookSecret: false, backup: false } });
    expect(findings.map((entry) => [entry.code, entry.severity])).toEqual([
      ['services.required-unsupported', 'error'], ['services.worker-ok', 'info'], ['services.r2-ok', 'info'],
      ['services.email', 'error'], ['services.stripe-absent', 'error'], ['services.identity-verification-secret-ok', 'info'], ['services.identity-source-key-ok', 'info'], ['services.identity-recovery-key-ok', 'info'], ['services.backup-absent', 'info'],
    ]);
    const optional: any = structuredClone(catalog);
    optional.capabilities.bulletins.optionalServices = ['stripe'];
    const optionalPresence = { worker: true, r2: true, hyperdrive: true, email: false, emailDevLog: true, identityVerificationSecretStatus: 'valid', identitySourceKeyStatus: 'valid', identityRecoveryKeyStatus: 'valid', stripeSecretKey: false, stripeWebhookSecret: false, backup: false } as const;
    const optionalFindings = await checkServices({ catalog: optional, manifest: { ...baseManifest, database: 'supabase' }, presence: optionalPresence });
    expect(optionalFindings.map((entry) => [entry.code, entry.severity])).toContainEqual(['services.stripe-absent', 'warning']);
  });

  it('does not ask a D1 registration-only site to configure Stripe it cannot use', async () => {
    const manifest = { ...baseManifest, preset: 'event-registration', modules: [...catalog.presets['event-registration'].modules] };
    const presence = { worker: true, r2: true, hyperdrive: false, email: false, emailDevLog: true, newcomerRateLimitSecret: true, identityVerificationSecretStatus: 'valid', identitySourceKeyStatus: 'valid', identityRecoveryKeyStatus: 'valid', stripeSecretKey: false, stripeWebhookSecret: false, backup: false } as const;
    const findings = await checkServices({ catalog, manifest, presence });
    expect(findings).toContainEqual(expect.objectContaining({ code: 'services.stripe-not-used', severity: 'info' }));
    expect(findings.map((entry) => entry.code)).not.toContain('services.stripe-absent');
    expect(findings.filter((entry) => entry.severity !== 'info').map((entry) => entry.code)).toEqual([]);
    // The same modules on Supabase can take paid sign-ups, so missing Stripe stays a warning there.
    const supabase = await checkServices({ catalog, manifest: { ...manifest, database: 'supabase' }, presence: { ...presence, hyperdrive: true } });
    expect(supabase).toContainEqual(expect.objectContaining({ code: 'services.stripe-absent', severity: 'warning' }));
  });

  it('fails closed when deploy metadata reports the identity secret but cannot prove its value', async () => {
    const findings = await checkServices({ catalog, manifest: { ...baseManifest, mode: 'deploy' }, presence: {
      worker: true, r2: true, hyperdrive: false, email: false, emailDevLog: false,
      identityVerificationSecretStatus: 'unverifiable', stripeSecretKey: false, stripeWebhookSecret: false, backup: false,
    } });
    expect(findings).toContainEqual(expect.objectContaining({ code: 'services.identity-verification-secret-unverifiable', severity: 'error' }));
    expect(findings.find((entry) => entry.code === 'services.identity-verification-secret-unverifiable')?.remediation)
      .toMatch(/do not rotate IDENTITY_VERIFICATION_SECRET/i);
    expect(findings).not.toContainEqual(expect.objectContaining({ code: 'services.identity-verification-secret-ok' }));
    const sourceMismatch = await checkServices({ catalog, manifest: { ...baseManifest, mode: 'deploy' }, presence: {
      worker: true, r2: true, hyperdrive: false, email: false, emailDevLog: false,
      identityVerificationSecretStatus: 'valid', identitySourceKeyStatus: 'invalid',
      stripeSecretKey: false, stripeWebhookSecret: false, backup: false,
    } });
    expect(sourceMismatch).toContainEqual(expect.objectContaining({ code: 'services.identity-source-key-invalid', severity: 'error',
      remediation: expect.stringMatching(/original.*rewrap/i) }));
    const recoveryMismatch = await checkServices({ catalog, manifest: { ...baseManifest, mode: 'deploy' }, presence: {
      worker: true, r2: true, hyperdrive: false, email: false, emailDevLog: false,
      identityVerificationSecretStatus: 'valid', identitySourceKeyStatus: 'valid', identityRecoveryKeyStatus: 'invalid',
      stripeSecretKey: false, stripeWebhookSecret: false, backup: false,
    } });
    expect(recoveryMismatch).toContainEqual(expect.objectContaining({ code: 'services.identity-recovery-key-invalid', severity: 'error',
      remediation: expect.stringMatching(/pinned.*rewrap/i) }));
  });
});

describe('doctor composition', () => {
  it('keeps deterministic group order, converts check exceptions, redacts, and computes strict exit code', async () => {
    const doctor = await runDoctor({
      secrets: ['postgres://bob:secret-value@db.example/church'],
      checkManifest: async () => [result('manifest.ok', 'info', 'ok', 'none')],
      checkConfig: async () => { throw new Error('failed postgres://bob:secret-value@db.example/church'); },
      checkDatabase: async () => [result('database.warn', 'warning', 'limited', 'repair')],
      checkServices: async () => [result('services.ok', 'info', 'ok', 'none')],
    }, { strict: true });
    expect(doctor.checks.map((entry) => entry.code)).toEqual(['manifest.ok', 'config.exception', 'database.warn', 'services.ok']);
    expect(doctor.status).toBe('not-ready');
    expect(doctor.exitCode).toBe(1);
    expect(JSON.stringify(doctor)).not.toContain('secret-value');
    expect(Object.isFrozen(doctor)).toBe(true);
    await expect(runDoctor({} as any)).rejects.toThrow(/checkManifest/i);
    await expect(runDoctor({ checkManifest() {}, checkConfig() {}, checkDatabase() {}, checkServices() {} } as any, { strict: 'yes' as any })).rejects.toThrow(/strict must be a boolean/i);
    const duplicate = await runDoctor({
      checkManifest: () => [result('shared.code', 'info', 'ok', 'none')],
      checkConfig: () => [result('shared.code', 'info', 'ok', 'none')],
      checkDatabase: () => [],
      checkServices: () => [],
    });
    expect(duplicate.checks.map((entry) => entry.code)).toEqual(['shared.code', 'config.exception']);
  });

  it('reserves scoped exception codes and preserves structural output under adversarial secret names', async () => {
    const context = {
      secrets: ['A=a', 'database', 'remediation'],
      checkManifest: () => [result('config.exception', 'info', 'database remediation A=a', 'database remediation')],
      checkConfig: () => [result('config.exception', 'info', 'database remediation A=a', 'database remediation')],
      checkDatabase: () => { throw new Error('database remediation A=a'); },
      checkServices: () => [],
    };
    const doctor = await runDoctor(context);
    expect(doctor.schemaVersion).toBe(2);
    expect(doctor.status).toBe('not-ready');
    expect(doctor.checks.map((entry) => entry.code)).toEqual(['manifest.exception', 'config.exception', 'database.exception']);
    expect(Object.keys(doctor)).toEqual(['schemaVersion', 'status', 'checks', 'exitCode']);
    expect(doctor.checks.every((entry) => Object.keys(entry).sort().join('|') === 'checkId|code|message|remediation|severity|status')).toBe(true);
    expect(doctor.checks.some((entry) => entry.message.includes('database') || entry.remediation.includes('database'))).toBe(false);
  });
});
