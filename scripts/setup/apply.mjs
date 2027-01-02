import { LEGACY_ENABLED_LOCALES, SITE_NAME_SQL, siteNameKeys } from './locales.mjs';
import { fingerprintPlan } from './state.mjs';
import { bootstrapFirstAdmin, isBootstrapAdminReady, moduleSettingsStatement } from '../../src/lib/setupDb.mjs';
import { ensureD1Database, ensureR2Bucket } from './providers/d1.mjs';
import { ensureHyperdrive } from './providers/postgres.mjs';
import { validateProviderResources } from './manifest.mjs';
import { SetupApplyError } from './failure.mjs';
import { groupReads, groupWrites } from './reads.mjs';
export { SetupApplyError } from './failure.mjs';

export const SETUP_ACTION_ORDER = Object.freeze(['verify-provider', 'ensure-resources', 'write-manifest', 'write-config', 'configure-secrets', 'migrate', 'seed', 'seed-media', 'initialize-branding', 'initialize-modules', 'bootstrap-admin', 'doctor']);

function validateResolvedResources(resources, plan) {
  validateProviderResources(resources, plan.backend, { requireBindingIds: true });
  const expectedR2 = plan.resources?.r2BucketName ?? `${plan.site?.slug}-media`;
  const expectedD1 = plan.resources?.d1DatabaseName ?? `${plan.site?.slug}-db`;
  if (typeof plan.site?.slug !== 'string' || resources.r2BucketName !== expectedR2) throw new Error('Resolved R2 resource name does not match the setup plan');
  if (plan.backend === 'd1' && resources.d1DatabaseName !== expectedD1) throw new Error('Resolved D1 resource name does not match the setup plan');
  return resources;
}

function providerStep(apply, verify, name) {
  if (typeof verify !== 'function') throw new TypeError(`verify.${name} is required`);
  return Object.freeze({ apply, verify });
}

function recoveryRerunCommand(error, rerunCommand) {
  if (error?.setupRecoveryFlag !== '--promote-existing-admin' || / --promote-existing-admin(?: |$)/.test(rerunCommand)) return rerunCommand;
  return rerunCommand.endsWith(' --yes')
    ? `${rerunCommand.slice(0, -6)} --promote-existing-admin --yes`
    : `${rerunCommand} --promote-existing-admin`;
}

function commonDatabaseSteps(options) {
  if (!options.db || typeof options.db.prepare !== 'function') throw new TypeError('provider AppDb is required');
  if (!Array.isArray(options.moduleKeys)) throw new TypeError('moduleKeys are required');
  return {
    'initialize-modules': providerStep(async ({ plan, recovering = false, managedInstallation = false } = {}) => {
      // This is an initial content choice, never a request to replace or remove
      // existing content. A changed plan resets its completion state, so neither
      // managed origin nor `recovering` proves that this database is new. Keep
      // legacy behavior when module settings already exist. Record the choice
      // before module writes, or in one transaction with them, so an interrupted
      // first initialization can resume.
      const nameKeys = siteNameKeys(plan?.site?.locale);
      const [modules, siteName] = groupReads(options.db, [
        options.db.prepare("SELECT key FROM settings WHERE key LIKE 'module.%' LIMIT 1"),
        options.db.prepare(SITE_NAME_SQL).bind(...nameKeys),
      ]);
      const writes = groupWrites(options.db);
      if (managedInstallation && !recovering) {
        const initialized = await modules.first();
        if (!initialized) {
          await writes.add(options.db.prepare(
            'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING',
          ).bind('site.demo_content', String(Boolean(plan?.demoData))));
          // First initialization also records the chosen languages (never overwrites
          // an existing choice, so an established installation keeps its settings).
          const languageRows = [
            ['locale.enabled', JSON.stringify(plan?.site?.locales ?? LEGACY_ENABLED_LOCALES)],
            ['locale.default', String(plan?.site?.locale)],
          ];
          for (const [languageKey, languageValue] of languageRows) {
            await writes.add(options.db.prepare(
              'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING',
            ).bind(languageKey, languageValue));
          }
        }
      }
      await writes.add(moduleSettingsStatement(options.db, options.moduleKeys, plan?.modules ?? []));
      const named = await siteName.first();
      const key = named?.key ?? nameKeys[0];
      const current = named?.value;
      const validCurrent = typeof current === 'string' && current.trim() === current && current.length > 0 && current.length <= 200 && !/[\0-\x1f\x7f]/.test(current);
      const preserveImported = !managedInstallation;
      if (!(recovering || preserveImported) || !validCurrent) {
        await writes.add(options.db.prepare(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        ).bind(key, plan?.site?.name));
      }
      await writes.flush();
      return { changed: true };
    }, options.verify?.['initialize-modules'], 'initialize-modules'),
    'bootstrap-admin': providerStep(async ({ plan } = {}) => {
      const outcome = await bootstrapFirstAdmin(options.db, {
        email: plan?.adminEmail,
        displayName: plan?.adminName,
        locale: plan?.site?.locale,
        promoteExisting: Boolean(options.promoteExistingAdmin),
      });
      if (outcome.status === 'promotion-required') {
        const error = new Error(`An active person already uses ${outcome.email}; rerun setup with --promote-existing-admin to promote that account explicitly`);
        Object.defineProperty(error, 'setupRecoveryFlag', { value: '--promote-existing-admin' });
        throw error;
      }
      if (outcome.status === 'sign-in-required') {
        throw new Error(`${outcome.email} belongs to somebody under People who cannot sign in with this address in their home campus yet, so nothing was changed for this person. Send an invitation from the profile under People (remove a role or rights there first), check that the person is an active member of their home campus and that the campus is open, and rerun setup after the person has confirmed; or use an address that nobody has yet`);
      }
      if (outcome.status === 'inactive') {
        throw new Error(`Reactivate ${outcome.email}, then rerun setup; setup will not reactivate an inactive person automatically`);
      }
      if (outcome.status === 'reactivation-required') {
        throw new Error(`Restore and reactivate ${outcome.email}, then rerun setup; setup will not restore a deleted person automatically`);
      }
      if (!await isBootstrapAdminReady(options.db, outcome.email)) {
        throw new Error(`Administrator ${outcome.email} has no eligible verified sign-in identity. Complete the trusted identity review or recovery workflow, then rerun setup; setup will not claim, transfer, or restore an existing account's contact ownership`);
      }
      return { changed: ['created', 'promoted'].includes(outcome.status) };
    }, options.verify?.['bootstrap-admin'], 'bootstrap-admin'),
  };
}

export function createD1Steps(options) {
  if (!options.runner || typeof options.runner.run !== 'function') throw new TypeError('runner.run is required');
  if (typeof options.wranglerBin !== 'string' || !options.wranglerBin) throw new TypeError('wranglerBin is required');
  if (typeof options.configPath !== 'string' || !options.configPath) throw new TypeError('configPath is required');
  if (!['local', 'deploy'].includes(options.mode)) throw new TypeError('D1 mode must be local or deploy');
  const location = options.mode === 'deploy' ? '--remote' : '--local';
  const localPersistence = options.mode === 'local' && options.persistTo ? ['--persist-to', options.persistTo] : [];
  const command = (args) => options.runner.run(options.wranglerBin, [...args, ...localPersistence], { cwd: options.root ?? process.cwd() });
  return Object.freeze({
    migrate: providerStep(async () => {
      await command(['d1', 'migrations', 'apply', 'DB', location, '--config', options.configPath]);
      return { changed: true };
    }, options.verify?.migrate, 'migrate'),
    seed: providerStep(async () => {
      await command(['d1', 'execute', 'DB', location, '--file', 'seed/dev-seed.sql', '--config', options.configPath, '--yes']);
      return { changed: true };
    }, options.verify?.seed, 'seed'),
    ...commonDatabaseSteps(options),
  });
}

export function createSupabaseSteps(options) {
  if (!options.runner || typeof options.runner.run !== 'function') throw new TypeError('runner.run is required');
  if (typeof options.root !== 'string' || !options.root) throw new TypeError('root is required');
  if (typeof options.dbUrl !== 'string' || !/^postgres(?:ql)?:\/\//.test(options.dbUrl)) throw new TypeError('Supabase database URL is required');
  const command = (script) => options.runner.run(process.execPath, [script], {
    cwd: options.root,
    env: { ...process.env, SUPABASE_DB_URL: options.dbUrl },
    secretEnvKeys: ['SUPABASE_DB_URL'],
  });
  return Object.freeze({
    migrate: providerStep(async () => { await command('scripts/db/migrate-supabase.mjs'); return { changed: true }; }, options.verify?.migrate, 'migrate'),
    seed: providerStep(async () => { await command('scripts/db/seed-supabase.mjs'); return { changed: true }; }, options.verify?.seed, 'seed'),
    ...commonDatabaseSteps(options),
  });
}

export function createResourceStep(options) {
  if (!options?.plan || !['d1', 'supabase'].includes(options.plan.backend)) throw new TypeError('resource plan backend is required');
  if (!options.runner || typeof options.runner.run !== 'function') throw new TypeError('runner.run is required');
  if (typeof options.verify !== 'function') throw new TypeError('resource verify is required');
  return providerStep(async (context = {}) => {
    const { plan } = options;
    const names = {
      d1DatabaseName: plan.resources?.d1DatabaseName ?? `${plan.site.slug}-db`,
      r2BucketName: plan.resources?.r2BucketName ?? `${plan.site.slug}-media`,
    };
    if (plan.resources) validateProviderResources(plan.resources, plan.backend);
    if (plan.mode === 'local') {
      const resolvedResources = Object.freeze({
        d1DatabaseName: plan.backend === 'd1' ? names.d1DatabaseName : null,
        d1DatabaseId: plan.backend === 'd1' ? (plan.resources?.d1DatabaseId ?? 'local') : null,
        r2BucketName: names.r2BucketName,
        hyperdriveId: plan.backend === 'supabase' ? (plan.resources?.hyperdriveId ?? 'local') : null,
      });
      if (plan.resources && JSON.stringify(plan.resources) !== JSON.stringify(resolvedResources)) throw new Error('Local resource placeholders do not match the canonical setup resources');
      return { changed: false, resolvedResources };
    }
    const shared = { runner: options.runner, wranglerBin: options.wranglerBin, configPath: options.configPath };
    if (plan.backend === 'd1') {
      const database = await ensureD1Database({ ...shared, name: names.d1DatabaseName });
      const bucket = await ensureR2Bucket({ ...shared, name: names.r2BucketName });
      return { changed: bucket.created || database.created, resolvedResources: Object.freeze({ d1DatabaseName: database.name, d1DatabaseId: database.id, r2BucketName: bucket.name, hyperdriveId: null }) };
    }
    let parsed;
    try { parsed = new URL(options.dbUrl); } catch { throw new Error('Supabase database URL is invalid'); }
    if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.hostname || parsed.pathname === '/' || !parsed.username || !parsed.password) throw new Error('Supabase database URL is invalid');
    for (const component of [parsed.username, parsed.password, parsed.pathname]) {
      try { if (/[\0-\x1f\x7f]/.test(decodeURIComponent(component))) throw new Error(); }
      catch { throw new Error('Supabase database URL is invalid'); }
    }
    let hyperdrive;
    if (plan.resources?.hyperdriveId && !context.recovering) {
      try {
        hyperdrive = await ensureHyperdrive({ ...shared, name: `${plan.site.slug}-db` });
      } catch (error) {
        if (/connection string is required/i.test(String(error))) throw new Error('Imported Hyperdrive ID cannot be reconciled by name; refusing to create a replacement');
        throw error;
      }
    } else {
      try {
        hyperdrive = await ensureHyperdrive({ ...shared, name: `${plan.site.slug}-db`, connectionString: options.dbUrl, allowSecretInArgv: options.allowHyperdriveSecretInArgv });
      } catch (error) {
        if (context.recovering && /explicitly confirm|process-list argv/i.test(String(error))) {
          throw new Error('Deleted setup-owned Hyperdrive recovery requires --allow-hyperdrive-secret-in-argv; no resource mutation was performed');
        }
        throw error;
      }
    }
    if (plan.resources?.hyperdriveId && !context.recovering && hyperdrive.id !== plan.resources.hyperdriveId) {
      throw new Error('Imported Hyperdrive name is ambiguous: resolved ID mismatches the recorded Hyperdrive ID');
    }
    const bucket = await ensureR2Bucket({ ...shared, name: names.r2BucketName });
    return { changed: bucket.created || hyperdrive.created, resolvedResources: Object.freeze({ d1DatabaseName: null, d1DatabaseId: null, r2BucketName: bucket.name, hyperdriveId: hyperdrive.id }) };
  }, options.verify, 'ensure-resources');
}

function validate(plan, steps) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.actions)) throw new TypeError('setup plan actions are required');
  const seen = new Set(); let previous = -1;
  for (const name of plan.actions) {
    const index = SETUP_ACTION_ORDER.indexOf(name);
    if (index < 0) throw new Error(`Unknown setup action: ${String(name)}`);
    if (seen.has(name)) throw new Error(`Duplicate setup action: ${name}`);
    if (index <= previous) throw new Error('Setup actions are not in canonical order');
    seen.add(name); previous = index;
  }
  for (const name of plan.actions) {
    const step = steps?.[name];
    if (!step || typeof step.apply !== 'function' || typeof step.verify !== 'function') throw new Error(`Setup step ${name} must provide apply and verify`);
  }
  return [...plan.actions];
}

/** @param {any} plan @param {{ steps: any, stateStore: any, dryRun?: boolean, rerunCommand?: string, secretValues?: string[], beforeMutation?: (boundary: string) => Promise<void> | void }} options */
export async function applySetup(plan, { steps, stateStore, dryRun = false, rerunCommand = 'npm run setup -- --yes', secretValues = [], beforeMutation = async () => {} }) {
  if (typeof dryRun !== 'boolean') throw new TypeError('dryRun must be a boolean');
  if (!Array.isArray(secretValues) || secretValues.some((value) => typeof value !== 'string')) throw new TypeError('secretValues must be a string array');
  if (typeof beforeMutation !== 'function') throw new TypeError('beforeMutation must be a function');
  const actions = validate(plan, steps);
  if (dryRun) return { status: 'dry-run', actions, results: [] };
  if (!stateStore || typeof stateStore.load !== 'function' || typeof stateStore.has !== 'function' || typeof stateStore.mark !== 'function') throw new TypeError('stateStore load/has/mark are required');
  if (actions.includes('ensure-resources') && typeof stateStore.getEvidence !== 'function') throw new TypeError('stateStore getEvidence is required for ensure-resources recovery');
  if (actions.includes('ensure-resources') && !['d1', 'supabase'].includes(plan.backend)) throw new TypeError('setup plan backend is required for resource recovery');
  await beforeMutation('state-load');
  const installationOrigin = await stateStore.load(fingerprintPlan(plan), plan.existingInstallation === true ? 'imported' : 'managed');
  if (!['managed', 'imported'].includes(installationOrigin)) throw new Error('stateStore load must return the installation origin');
  const initialCompletion = new Map();
  for (const action of actions) initialCompletion.set(action, await stateStore.has(action));
  const managedInstallation = installationOrigin === 'managed';
  const results = []; let resolvedResources = plan.resources;
  for (const [actionIndex, name] of actions.entries()) {
    const completed = initialCompletion.get(name) === true;
    if (completed && name === 'ensure-resources' && typeof stateStore.getEvidence === 'function') {
      try {
        const evidence = await stateStore.getEvidence(name);
        if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) throw new Error('Completed ensure-resources state has invalid evidence');
        validateResolvedResources(evidence, plan);
        resolvedResources = Object.freeze({ ...evidence });
      } catch (error) {
        throw new SetupApplyError({ step: name, phase: 'preverify', completed: results, unchanged: actions.slice(actionIndex + 1), cause: { error, secretValues }, rerunCommand });
      }
    }
    const evidence = typeof stateStore.getEvidence === 'function' ? await stateStore.getEvidence(name) : null;
    const contextPlan = Object.freeze({ ...plan, ...(resolvedResources ? { resources: resolvedResources } : {}) });
    const context = Object.freeze({ plan: contextPlan, resources: resolvedResources, evidence, recovering: completed, managedInstallation });
    let preverified;
    try { preverified = await steps[name].verify(context); }
    catch (error) { throw new SetupApplyError({ step: name, phase: 'preverify', completed: results, unchanged: actions.slice(actionIndex + 1), cause: { error, secretValues }, rerunCommand }); }
    if (preverified === true) {
      if (!completed) {
        try {
          await beforeMutation(`state-mark:${name}`);
          await stateStore.mark(name, name === 'ensure-resources' ? resolvedResources : null);
        }
        catch (error) { throw new SetupApplyError({ step: name, phase: 'mark', completed: results, unchanged: actions.slice(actionIndex + 1), cause: { error, secretValues }, rerunCommand }); }
      }
      results.push({ step: name, status: completed ? 'already-complete' : 'verified' });
      continue;
    }
    let raw;
    try {
      await beforeMutation(`step-apply:${name}`);
      raw = await steps[name].apply(context);
    }
    catch (error) { throw new SetupApplyError({ step: name, phase: 'apply', completed: results, unchanged: actions.slice(actionIndex + 1), cause: { error, secretValues }, rerunCommand: recoveryRerunCommand(error, rerunCommand) }); }
    let result;
    try {
      result = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      if (name === 'ensure-resources') {
        if (!result.resolvedResources || typeof result.resolvedResources !== 'object' || Array.isArray(result.resolvedResources)) throw new Error('Setup step ensure-resources did not return resolvedResources');
        validateResolvedResources(result.resolvedResources, plan);
        resolvedResources = Object.freeze({ ...result.resolvedResources });
      }
    } catch (error) {
      throw new SetupApplyError({ step: name, phase: 'apply', completed: results, unchanged: actions.slice(actionIndex + 1), cause: { error, secretValues }, rerunCommand });
    }
    let verified;
    try {
      verified = await steps[name].verify(Object.freeze({ plan: Object.freeze({ ...plan, ...(resolvedResources ? { resources: resolvedResources } : {}) }), resources: resolvedResources, evidence: null, recovering: completed, managedInstallation }));
      if (verified !== true) throw new Error(`Setup step ${name} did not verify after apply`);
    } catch (error) { throw new SetupApplyError({ step: name, phase: 'postverify', completed: results, unchanged: actions.slice(actionIndex + 1), cause: { error, secretValues }, rerunCommand }); }
    try {
      await beforeMutation(`state-mark:${name}`);
      await stateStore.mark(name, result.evidence ?? (name === 'ensure-resources' ? resolvedResources : null));
    }
    catch (error) { throw new SetupApplyError({ step: name, phase: 'mark', completed: results, unchanged: actions.slice(actionIndex + 1), cause: { error, secretValues }, rerunCommand }); }
    results.push({ step: name, status: result.changed ? 'changed' : 'verified' });
  }
  return { status: 'applied', actions, results };
}
