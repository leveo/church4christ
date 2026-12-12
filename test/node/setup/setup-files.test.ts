import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import raw from '../../../config/capabilities.json';
import {
  manifestFromPlan,
  renderManifest,
  manifestLocales,
  validateManifest,
} from '../../../scripts/setup/manifest.mjs';
import { renderWrangler } from '../../../scripts/setup/render-wrangler.mjs';
import {
  GENERATED_MARKER,
  _directorySyncUnsupported,
  _syncParentDirectory,
  classifyConfig,
  assertExpectedContent,
  acquireApprovedContentLease,
  writeAtomic,
} from '../../../scripts/setup/files.mjs';
import { importExistingInstallation } from '../../../scripts/setup/import-existing.mjs';
import { buildSetupPlan } from '../../../scripts/setup/plan.mjs';
import { DIRECTORY_LINK } from '../../shared/platformLimits';

const dirs: string[] = [];
const STALE_TOKEN = '00000000-0000-4000-8000-000000000001';
const OTHER_TOKEN = '00000000-0000-4000-8000-000000000002';
const temp = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'church-setup-'));
  dirs.push(dir);
  return dir;
};

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const plan = {
  planVersion: 1,
  mode: 'local',
  site: {
    slug: 'grace-church',
    name: 'Grace Church',
    locale: 'en',
    appOrigin: 'http://localhost:4321',
    emailFrom: 'serve@grace-church.invalid',
  },
  adminEmail: 'admin@example.com',
  adminName: 'Grace Admin',
  preset: null,
  modules: ['sermons'],
  backend: 'd1',
  demoData: true,
  resources: {
    d1DatabaseName: 'grace-church-db',
    d1DatabaseId: 'local',
    r2BucketName: 'grace-church-media',
    hyperdriveId: null,
  },
};

const manifest = () => manifestFromPlan(plan, raw);

describe('installation manifest schema versions', () => {
  const v1 = () => {
    const { locales: _ignored, ...site } = manifest().site as Record<string, unknown>;
    return { ...manifest(), schemaVersion: 1, site };
  };

  it('writes schemaVersion 2 with the enabled languages (en+zh unless --locales narrows them)', () => {
    expect(manifest()).toMatchObject({ schemaVersion: 2, site: { locale: plan.site.locale, locales: ['en', 'zh'] } });
    const explicit = manifestFromPlan({ ...plan, site: { ...plan.site, locale: 'en', locales: ['en', 'zh'] } }, raw);
    expect(explicit.site).toMatchObject({ locale: 'en', locales: ['en', 'zh'] });
  });

  it('still reads a v1 manifest and reports it as the legacy en+zh pair', () => {
    expect(validateManifest(v1(), raw)).toEqual(v1());
    expect(manifestLocales(v1())).toEqual({ locales: ['en', 'zh'], defaultLocale: plan.site.locale });
    expect(manifestLocales(manifest())).toEqual({ locales: ['en', 'zh'], defaultLocale: plan.site.locale });
  });
});

describe('installation manifest', () => {
  it('renders deterministic, secret-free versioned JSON', () => {
    const one = renderManifest(plan, raw);

    expect(one).toBe(renderManifest(plan, raw));
    expect(one.endsWith('\n')).toBe(true);
    expect(validateManifest(JSON.parse(one), raw)).toMatchObject({
      schemaVersion: 2,
      database: 'd1',
    });
    expect(one).not.toMatch(/password|secret|connection/i);
  });

  it('copies plan data instead of retaining mutable module and resource references', () => {
    const mutable = structuredClone(plan);
    const result = manifestFromPlan(mutable, raw);
    mutable.modules.push('events');
    mutable.resources.d1DatabaseName = 'changed';

    expect(result.modules).toEqual(['sermons']);
    expect(result.resources.d1DatabaseName).toBe('grace-church-db');
  });

  it.each([
    ['unknown top-level field', { ...manifest(), token: 'credential' }],
    ['unknown site field', { ...manifest(), site: { ...manifest().site, password: 'x' } }],
    ['unknown resource field', { ...manifest(), resources: { ...manifest().resources, apiKey: 'x' } }],
    ['wrong schema', { ...manifest(), schemaVersion: 3 }],
    ['v2 without locales', { ...manifest(), site: (({ locales, ...rest }) => rest)(manifest().site) }],
    ['unsupported locale in set', { ...manifest(), site: { ...manifest().site, locales: ['en', 'xx'] } }],
    ['default outside enabled set', { ...manifest(), site: { ...manifest().site, locale: 'en', locales: ['zh'] } }],
    ['duplicate locales', { ...manifest(), site: { ...manifest().site, locales: ['en', 'en'] } }],
    ['v1 with locales', { ...manifest(), schemaVersion: 1 }],
    ['unknown module', { ...manifest(), modules: ['not-a-module'] }],
    ['module incompatible with D1', { ...manifest(), modules: ['giving'] }],
    ['duplicate module', { ...manifest(), modules: ['sermons', 'sermons'] }],
    ['preset/module mismatch', { ...manifest(), preset: 'website', modules: ['sermons'] }],
    ['unsafe slug', { ...manifest(), site: { ...manifest().site, slug: '../church' } }],
    ['URL with credentials', { ...manifest(), site: { ...manifest().site, appOrigin: 'https://user:pass@example.com' } }],
    ['URL with a path', { ...manifest(), site: { ...manifest().site, appOrigin: 'https://example.com/path' } }],
    ['non-local HTTP URL', { ...manifest(), site: { ...manifest().site, appOrigin: 'http://example.com' } }],
    ['unsafe resource name', { ...manifest(), resources: { ...manifest().resources, r2BucketName: '../media' } }],
    ['D1 manifest with Hyperdrive', { ...manifest(), resources: { ...manifest().resources, hyperdriveId: 'hd-id' } }],
    ['malformed sender', { ...manifest(), site: { ...manifest().site, emailFrom: 'serve..team@example.com' } }],
    ['noncanonical sender casing', { ...manifest(), site: { ...manifest().site, emailFrom: 'Serve@Example.com' } }],
    ['sender whitespace', { ...manifest(), site: { ...manifest().site, emailFrom: ' serve@example.com ' } }],
    ['noncanonical origin casing', { ...manifest(), site: { ...manifest().site, appOrigin: 'https://Example.com' } }],
    ['origin trailing slash', { ...manifest(), site: { ...manifest().site, appOrigin: 'https://example.com/' } }],
    ['origin whitespace', { ...manifest(), site: { ...manifest().site, appOrigin: ' https://example.com ' } }],
  ])('rejects %s', (_label, value) => {
    expect(() => validateManifest(value, raw)).toThrow(/manifest|schema|unknown|duplicate|invalid|must/i);
  });

  it('accepts a strictly shaped Supabase manifest', () => {
    const value = {
      ...manifest(),
      mode: 'deploy',
      database: 'supabase',
      site: { ...manifest().site, appOrigin: 'https://grace.example' },
      resources: {
        d1DatabaseName: null,
        d1DatabaseId: null,
        r2BucketName: 'grace-church-media',
        hyperdriveId: '0123456789abcdef0123456789abcdef',
      },
    };

    expect(validateManifest(value, raw)).toEqual(value);
  });

  it('accepts preset modules only when membership exactly matches the preset', () => {
    const value = {
      ...manifest(),
      preset: 'website',
      modules: [...raw.presets.website.modules],
    };

    expect(validateManifest(value, raw)).toEqual(value);
  });
});

describe('Wrangler rendering', () => {
  it('renders D1 config with every controlled token consumed', async () => {
    const template = await readFile('config/wrangler.template.jsonc', 'utf8');
    const output = renderWrangler(template, manifest());

    expect(output).toContain(GENERATED_MARKER);
    expect(output).toContain('"binding": "DB"');
    expect(output).toContain('"database_name": "grace-church-db"');
    expect(output).not.toContain('"hyperdrive"');
    expect(output).toContain('"crons": ["0 13 * * *", "0 14 * * 4", "0 9 * * *", "0 * * * *", "15,45 * * * *"]');
    expect(output).not.toContain('*/5 * * * *');
    expect(output).not.toContain('"STRIPE_MODE"');
    expect(output).not.toMatch(/@@[A-Z_]+@@/);
  });

  it('renders only the Hyperdrive provider block for Supabase', async () => {
    const template = await readFile('config/wrangler.template.jsonc', 'utf8');
    const supabase = {
      ...manifest(),
      mode: 'deploy',
      database: 'supabase',
      site: { ...manifest().site, appOrigin: 'https://grace.example' },
      resources: {
        d1DatabaseName: null,
        d1DatabaseId: null,
        r2BucketName: 'grace-church-media',
        hyperdriveId: '0123456789abcdef0123456789abcdef',
      },
    };
    const output = renderWrangler(template, supabase);

    expect(output).toContain('"binding": "HYPERDRIVE"');
    expect(output).not.toContain('"d1_databases"');
    expect(output).toContain('"crons": ["0 13 * * *", "0 14 * * 4", "0 * * * *", "15,45 * * * *", "*/5 * * * *"]');
    expect(output).toContain('"STRIPE_MODE": "test"');
    expect(output).not.toMatch(/STRIPE_MODE[^\n]*live/);
  });

  it('renders local Supabase with a non-secret placeholder id and no connection string', async () => {
    const template = await readFile('config/wrangler.template.jsonc', 'utf8');
    const localPlan = { ...plan, backend: 'supabase', resources: undefined };
    const localManifest = manifestFromPlan(localPlan, raw);
    const output = renderWrangler(template, localManifest);

    expect(localManifest.resources.hyperdriveId).toBe('local');
    expect(output).toContain('"binding": "HYPERDRIVE"');
    expect(output).toContain('"id": "local"');
    expect(output).not.toContain('"null"');
    expect(output).not.toMatch(/connection/i);
  });

  it.each([
    ['D1 database id', { ...manifest(), mode: 'deploy', resources: { ...manifest().resources, d1DatabaseId: null } }],
    ['Hyperdrive id', {
      ...manifest(),
      mode: 'deploy',
      database: 'supabase',
      site: { ...manifest().site, appOrigin: 'https://grace.example' },
      resources: { d1DatabaseName: null, d1DatabaseId: null, r2BucketName: 'grace-media', hyperdriveId: null },
    }],
  ])('requires a deploy %s', async (_label, value) => {
    const template = await readFile('config/wrangler.template.jsonc', 'utf8');
    expect(() => renderWrangler(template, value)).toThrow(/requires/i);
  });

  it.each([
    ['unknown database', { ...manifest(), database: 'neon' }],
    ['missing D1 name', { ...manifest(), resources: { ...manifest().resources, d1DatabaseName: null } }],
    ['missing local D1 id', { ...manifest(), resources: { ...manifest().resources, d1DatabaseId: null } }],
    ['missing local Hyperdrive id', {
      ...manifest(),
      database: 'supabase',
      resources: { d1DatabaseName: null, d1DatabaseId: null, r2BucketName: 'grace-media', hyperdriveId: null },
    }],
    ['missing R2 bucket', { ...manifest(), resources: { ...manifest().resources, r2BucketName: null } }],
    ['unsafe R2 bucket', { ...manifest(), resources: { ...manifest().resources, r2BucketName: '../media' } }],
  ])('rejects direct rendering with %s', async (_label, value) => {
    const template = await readFile('config/wrangler.template.jsonc', 'utf8');
    expect(() => renderWrangler(template, value)).toThrow(/database|requires|resource/i);
  });

  it('requires every controlled token exactly once', async () => {
    const template = await readFile('config/wrangler.template.jsonc', 'utf8');

    expect(() => renderWrangler(template.replace('@@WORKER_NAME@@', 'fixed'), manifest())).toThrow(/exactly once/i);
    expect(() => renderWrangler(`${template}@@WORKER_NAME@@`, manifest())).toThrow(/exactly once/i);
  });

  it('rejects unknown unresolved tokens', async () => {
    const template = await readFile('config/wrangler.template.jsonc', 'utf8');
    expect(() => renderWrangler(`${template}@@UNRECOGNIZED@@`, manifest())).toThrow(/unresolved/i);
  });

  it('JSON-escapes substitutions', async () => {
    const template = await readFile('config/wrangler.template.jsonc', 'utf8');
    const unsafe = { ...manifest(), site: { ...manifest().site, name: 'A', appOrigin: 'https://example.com/"quoted"' } };
    const output = renderWrangler(template, unsafe);

    expect(output).toContain('https://example.com/\\"quoted\\"');
  });
});

describe('file ownership and atomic writes', () => {
  it('holds approved ownership across mutations and permits replacement through the same lease', async () => {
    const dir = await temp();
    const path = join(dir, 'wrangler.jsonc');
    await writeFile(path, 'approved');
    const lease = await acquireApprovedContentLease(path, 'approved');
    await expect(writeAtomic(path, 'competing writer', { allowReplace: true })).rejects.toThrow(/already in progress/i);
    await expect(lease.assertUnchanged()).resolves.toBeUndefined();
    await expect(lease.writeAtomic('replacement', { allowReplace: true, expectedContent: 'approved' }))
      .resolves.toMatchObject({ changed: true });
    await lease.release();
    expect(await readFile(path, 'utf8')).toBe('replacement');
  });

  it('detects an editor that bypasses the ownership lock without overwriting their bytes', async () => {
    const dir = await temp();
    const path = join(dir, 'wrangler.jsonc');
    await writeFile(path, 'approved');
    const lease = await acquireApprovedContentLease(path, 'approved');
    await writeFile(path, 'external edit');
    await expect(lease.assertUnchanged()).rejects.toThrow(/changed.*approval/i);
    await expect(lease.writeAtomic('replacement', { allowReplace: true, expectedContent: 'approved' })).rejects.toThrow(/changed|expected/i);
    await lease.release();
    expect(await readFile(path, 'utf8')).toBe('external edit');
  });

  it('atomically checks approved config bytes without mutating the target', async () => {
    const dir = await temp();
    const path = join(dir, 'wrangler.jsonc');
    await writeFile(path, 'changed after approval');
    await expect(assertExpectedContent(path, 'approved bytes')).rejects.toThrow(/changed|expected|concurrent/i);
    expect(await readFile(path, 'utf8')).toBe('changed after approval');
    const absent = join(dir, 'absent.jsonc');
    await expect(assertExpectedContent(absent, null)).resolves.toBeUndefined();
    await expect(readFile(absent, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('classifies generated, known baseline, and unrecognized config separately', async () => {
    const baseline = await readFile('wrangler.jsonc', 'utf8');

    expect(classifyConfig(baseline, baseline)).toBe('baseline');
    expect(classifyConfig(`${GENERATED_MARKER}\n{}` , baseline)).toBe('modified-generated');
    expect(classifyConfig(`${GENERATED_MARKER}\n{}` , baseline, `${GENERATED_MARKER}\n{}`)).toBe('canonical-generated');
    expect(classifyConfig('{ "name": "hand-edited" }', baseline)).toBe('unrecognized');
  });

  it('creates nested paths atomically and is idempotent', async () => {
    const dir = await temp();
    const path = join(dir, 'nested', 'church.config.json');

    expect(await writeAtomic(path, 'generated', { allowReplace: false })).toEqual({ changed: true, backupPath: null });
    expect(await writeAtomic(path, 'generated', { allowReplace: false })).toEqual({ changed: false, backupPath: null });
    expect(await readFile(path, 'utf8')).toBe('generated');
  });

  it('preserves an existing file when replacement is refused', async () => {
    const dir = await temp();
    const path = join(dir, 'wrangler.jsonc');
    await writeFile(path, 'user config');

    await expect(writeAtomic(path, 'generated', { allowReplace: false })).rejects.toThrow(/refusing to overwrite/i);
    expect(await readFile(path, 'utf8')).toBe('user config');
  });

  it('optionally creates a timestamped backup before replacement', async () => {
    const dir = await temp();
    const path = join(dir, 'wrangler.jsonc');
    await writeFile(path, 'old config');

    const result = await writeAtomic(path, 'new config', { allowReplace: true, backup: true });

    expect(result.changed).toBe(true);
    expect(result.backupPath).toMatch(/wrangler\.jsonc\.bak-\d{4}-\d{2}-\d{2}T/);
    expect(await readFile(result.backupPath!, 'utf8')).toBe('old config');
    expect(await readFile(path, 'utf8')).toBe('new config');
  });

  it('creates a new exclusive backup name when the timestamped name already exists', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-12T12:34:56.789Z'));
    const dir = await temp();
    const path = join(dir, 'wrangler.jsonc');
    const collision = `${path}.bak-2026-07-12T12-34-56-789Z`;
    await writeFile(path, 'approved config');
    await writeFile(collision, 'other backup');

    const result = await writeAtomic(path, 'new config', { allowReplace: true, backup: true });

    expect(result.backupPath).toBe(`${collision}-1`);
    expect(await readFile(collision, 'utf8')).toBe('other backup');
    expect(await readFile(result.backupPath!, 'utf8')).toBe('approved config');
  });

  it('refuses replacement when the approved target changes before rename', async () => {
    const dir = await temp();
    const path = join(dir, 'wrangler.jsonc');
    await writeFile(path, 'approved config');

    await expect(writeAtomic(path, 'new config', {
      allowReplace: true,
      beforeReplace: () => writeFile(path, 'changed by another writer'),
    })).rejects.toThrow(/changed.*refusing/i);
    expect(await readFile(path, 'utf8')).toBe('changed by another writer');
    expect((await readdir(dir)).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('compares expected content while holding the setup lock', async () => {
    const dir = await temp();
    const path = join(dir, 'state.json');
    await writeFile(path, 'newer');
    await expect(writeAtomic(path, 'mine', { allowReplace: true, expectedContent: 'older' }))
      .rejects.toThrow(/expected content|concurrent/i);
    expect(await readFile(path, 'utf8')).toBe('newer');
  });

  it('distinguishes an expected absent file from an expected empty file', async () => {
    const dir = await temp();
    const path = join(dir, 'state.json');
    await writeFile(path, '');
    await expect(writeAtomic(path, 'mine', { allowReplace: true, expectedContent: null }))
      .rejects.toThrow(/expected content|concurrent/i);
    await expect(writeAtomic(path, 'mine', { allowReplace: true, expectedContent: '' }))
      .resolves.toMatchObject({ changed: true });
  });

  it('serializes approval so concurrent writers cannot both replace the same snapshot', async () => {
    const dir = await temp();
    const path = join(dir, 'wrangler.jsonc');
    await writeFile(path, 'approved config');
    let releaseFirst!: () => void;
    let announceBarrier!: () => void;
    const atBarrier = new Promise<void>((resolve) => { announceBarrier = resolve; });
    const barrier = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const first = writeAtomic(path, 'first config', {
      allowReplace: true,
      beforeReplace: async () => {
        announceBarrier();
        await barrier;
      },
    });
    await atBarrier;

    await expect(writeAtomic(path, 'second config', { allowReplace: true })).rejects.toThrow(
      /configuration write already in progress/i,
    );
    releaseFirst();
    await expect(first).resolves.toMatchObject({ changed: true });
    expect(await readFile(path, 'utf8')).toBe('first config');
  });

  it('reclaims a demonstrably stale dead-owner ticket and preserves the target', async () => {
    const dir = await temp();
    const path = join(dir, 'wrangler.jsonc');
    const lockDir = `${path}.setup-lock`;
    await writeFile(path, 'approved config');
    await mkdir(lockDir);
    const ticket = join(lockDir, `ticket-${STALE_TOKEN}`);
    await writeFile(ticket, JSON.stringify({
      version: 1,
      pid: 2_147_483_647,
      createdAt: 0,
      token: STALE_TOKEN,
    }));
    await link(ticket, join(lockDir, 'owner'));

    await expect(writeAtomic(path, 'new config', { allowReplace: true })).resolves.toMatchObject({ changed: true });
    expect(await readFile(path, 'utf8')).toBe('new config');
    await expect(readdir(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('cleans a stale ticket-only crash before removing the lock directory', async () => {
    const dir = await temp();
    const path = join(dir, 'wrangler.jsonc');
    const lockDir = `${path}.setup-lock`;
    await writeFile(path, 'approved config');
    await mkdir(lockDir);
    await writeFile(join(lockDir, `ticket-${STALE_TOKEN}`), JSON.stringify({
      version: 1,
      pid: 2_147_483_647,
      createdAt: 0,
      token: STALE_TOKEN,
    }));

    await expect(writeAtomic(path, 'new config', { allowReplace: true })).resolves.toMatchObject({ changed: true });
    await expect(readdir(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves unrelated active, recent, malformed, and unknown-owner tickets', async () => {
    const dir = await temp();
    const path = join(dir, 'wrangler.jsonc');
    const lockDir = `${path}.setup-lock`;
    const activeToken = '00000000-0000-4000-8000-000000000003';
    const recentToken = '00000000-0000-4000-8000-000000000004';
    const unknownToken = '00000000-0000-4000-8000-000000000005';
    const malformedToken = '00000000-0000-4000-8000-000000000006';
    await writeFile(path, 'approved config');
    await mkdir(lockDir);
    const tickets = {
      [`ticket-${activeToken}`]: JSON.stringify({ version: 1, pid: process.pid, createdAt: 0, token: activeToken }),
      [`ticket-${recentToken}`]: JSON.stringify({ version: 1, pid: 2_147_483_647, createdAt: Date.now(), token: recentToken }),
      [`ticket-${unknownToken}`]: JSON.stringify({ version: 1, pid: 2_147_483_646, createdAt: 0, token: unknownToken }),
      [`ticket-${malformedToken}`]: 'malformed',
    };
    await Promise.all(Object.entries(tickets).map(([name, value]) => writeFile(join(lockDir, name), value)));

    await expect(writeAtomic(path, 'new config', {
      allowReplace: true,
      _processState: (pid: number) => pid === process.pid ? 'active' : pid === 2_147_483_646 ? 'unknown' : 'dead',
    })).resolves.toMatchObject({ changed: true });
    for (const [name, value] of Object.entries(tickets)) {
      expect(await readFile(join(lockDir, name), 'utf8')).toBe(value);
    }
  });

  it('recovers when both the owner and stale-reclamation guard are demonstrably dead', async () => {
    const dir = await temp();
    const path = join(dir, 'wrangler.jsonc');
    const lockDir = `${path}.setup-lock`;
    const stale = JSON.stringify({ version: 1, pid: 2_147_483_647, createdAt: 0, token: STALE_TOKEN });
    const ticket = join(lockDir, `ticket-${STALE_TOKEN}`);
    await writeFile(path, 'approved config');
    await mkdir(lockDir);
    await writeFile(ticket, stale);
    await link(ticket, join(lockDir, 'owner'));
    await writeFile(join(lockDir, 'reclaim'), JSON.stringify({
      version: 1,
      pid: 2_147_483_647,
      createdAt: 0,
      token: OTHER_TOKEN,
    }));

    await expect(writeAtomic(path, 'new config', { allowReplace: true })).resolves.toMatchObject({ changed: true });
    expect(await readFile(path, 'utf8')).toBe('new config');
  });

  it.each([
    ['malformed', 'not json'],
    ['recent unknown', JSON.stringify({ version: 1, pid: 2_147_483_647, createdAt: Date.now(), token: STALE_TOKEN })],
    ['unsafe token', JSON.stringify({ version: 1, pid: 2_147_483_647, createdAt: 0, token: '../../ticket' })],
  ])('refuses a %s lock instead of guessing ownership', async (_label, owner) => {
    const dir = await temp();
    const path = join(dir, 'wrangler.jsonc');
    const lockDir = `${path}.setup-lock`;
    await writeFile(path, 'approved config');
    await mkdir(lockDir);
    await writeFile(join(lockDir, 'owner'), owner);

    await expect(writeAtomic(path, 'new config', { allowReplace: true })).rejects.toThrow(
      /cannot safely reclaim|already in progress/i,
    );
    expect(await readFile(path, 'utf8')).toBe('approved config');
  });

  it('refuses a symbolic-link lock directory', async () => {
    const dir = await temp();
    const path = join(dir, 'wrangler.jsonc');
    const redirected = join(dir, 'redirected');
    await writeFile(path, 'approved config');
    await mkdir(redirected);
    await symlink(redirected, `${path}.setup-lock`, DIRECTORY_LINK);

    await expect(writeAtomic(path, 'new config', { allowReplace: true })).rejects.toThrow(/lock.*symbolic|refus/i);
    expect(await readdir(redirected)).toEqual([]);
  });

  it('clearly refuses a non-directory lock path', async () => {
    const dir = await temp();
    const path = join(dir, 'wrangler.jsonc');
    await writeFile(path, 'approved config');
    await writeFile(`${path}.setup-lock`, 'unknown lock');

    await expect(writeAtomic(path, 'new config', { allowReplace: true })).rejects.toThrow(/refusing.*lock/i);
    expect(await readFile(path, 'utf8')).toBe('approved config');
  });

  it('ignores only documented unsupported directory-sync errors', async () => {
    const unsupported = {
      sync: () => Promise.reject(Object.assign(new Error('unsupported'), { code: 'EINVAL' })),
      close: () => Promise.resolve(),
    };
    await expect(_syncParentDirectory('/tmp/file', async () => unsupported)).resolves.toBeUndefined();
    await expect(_syncParentDirectory('/tmp/file', async () => {
      throw Object.assign(new Error('unsupported open'), { code: 'ENOTSUP' });
    })).resolves.toBeUndefined();

    const failed = {
      sync: () => Promise.reject(Object.assign(new Error('disk failure'), { code: 'EIO' })),
      close: () => Promise.resolve(),
    };
    await expect(_syncParentDirectory('/tmp/file', async () => failed)).rejects.toThrow(/disk failure/i);
  });

  it('accepts a refused directory sync on Windows and nowhere else', async () => {
    // What Node reports on Windows, where a directory cannot be flushed.
    const refused = {
      sync: () => Promise.reject(Object.assign(new Error('EPERM: operation not permitted, fsync'), { code: 'EPERM' })),
      close: () => Promise.resolve(),
    };
    await expect(_syncParentDirectory('/tmp/file', async () => refused, 'win32')).resolves.toBeUndefined();
    for (const platform of ['linux', 'darwin']) {
      await expect(_syncParentDirectory('/tmp/file', async () => refused, platform)).rejects.toThrow(/not permitted/);
    }

    expect(_directorySyncUnsupported('EPERM', 'win32')).toBe(true);
    expect(_directorySyncUnsupported('EPERM', 'linux')).toBe(false);
    // A real failure stays a failure on Windows too.
    expect(_directorySyncUnsupported('EIO', 'win32')).toBe(false);
    expect(_directorySyncUnsupported('EACCES', 'win32')).toBe(false);
    for (const platform of ['win32', 'linux']) expect(_directorySyncUnsupported('ENOTSUP', platform)).toBe(true);
  });

  it('cleans its exclusive temporary file when writing fails', async () => {
    const dir = await temp();
    const path = join(dir, 'wrangler.jsonc');

    await expect(writeAtomic(path, Symbol('invalid') as unknown as string, { allowReplace: true })).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });

  it('does not delete another writer\'s colliding exclusive temporary file', async () => {
    const dir = await temp();
    const path = join(dir, 'wrangler.jsonc');
    vi.spyOn(Date, 'now').mockReturnValue(123);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const collision = `${path}.tmp-${process.pid}-123-8`;
    await writeFile(collision, 'other writer');

    await expect(writeAtomic(path, 'generated', { allowReplace: true })).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(collision, 'utf8')).toBe('other writer');
  });
});

describe('existing installation import', () => {
  it('returns a normalized, read-only legacy proposal', () => {
    const proposal = importExistingInstallation({
      catalog: raw,
      config: {
        backend: 'd1',
        siteSlug: ' Existing ',
        appOrigin: 'https://existing.example/',
        emailFrom: 'SERVE@EXISTING.EXAMPLE',
        resources: {
          d1DatabaseName: 'existing-db',
          d1DatabaseId: 'abc',
          r2BucketName: 'existing-media',
          hyperdriveId: null,
        },
      },
      settings: {
        'module.sermons': '0',
        'module.events': 'false',
        'site.name.en': 'Existing Church',
        'locale.default': 'en',
      },
      admins: [{ email: 'OWNER@EXAMPLE.COM', display_name: ' Owner ' }],
    });

    expect(proposal).toMatchObject({
      existingBackend: 'd1',
      mode: 'deploy',
      siteSlug: 'existing',
      churchName: 'Existing Church',
      locale: 'en',
      appOrigin: 'https://existing.example',
      emailFrom: 'serve@existing.example',
      adminEmail: 'owner@example.com',
      adminName: 'Owner',
      resources: {
        d1DatabaseName: 'existing-db',
        d1DatabaseId: 'abc',
        r2BucketName: 'existing-media',
        hyperdriveId: null,
      },
      mutations: [],
    });
    expect(proposal.modules).not.toContain('sermons');
    expect(proposal.modules).toContain('events');
    expect(proposal.modules).toContain('bulletins');
  });

  it('defaults a missing legacy backend to D1 and round-trips deployed resources through planning', () => {
    const settings = Object.fromEntries(raw.order.map((key) => [
      `module.${key}`,
      ['giving', 'registration'].includes(key) ? '0' : '1',
    ]));
    const proposal = importExistingInstallation({
      catalog: raw,
      config: {
        siteSlug: 'existing',
        appOrigin: 'https://existing.example',
        emailFrom: 'serve@existing.example',
        resources: {
          d1DatabaseName: 'existing-db',
          d1DatabaseId: 'existing-id',
          r2BucketName: 'existing-media',
          hyperdriveId: null,
        },
      },
      settings: {
        ...settings,
        'site.name.en': 'Existing Church',
        'locale.default': 'en',
      },
      admins: [{ email: 'owner@example.com', display_name: 'Owner' }],
    });

    const importedPlan = buildSetupPlan(proposal, raw, proposal.currentState);
    const importedManifest = manifestFromPlan(importedPlan, raw);
    expect(proposal.existingBackend).toBe('d1');
    expect(proposal.currentState).toEqual({
      existingBackend: 'd1',
      resources: {
        d1DatabaseName: 'existing-db',
        d1DatabaseId: 'existing-id',
        r2BucketName: 'existing-media',
        hyperdriveId: null,
      },
    });
    expect(importedPlan.resources).toEqual(proposal.currentState.resources);
    expect(importedManifest.resources).toEqual(proposal.currentState.resources);
    expect(() => buildSetupPlan({ ...proposal, modules: ['giving'], backendOverride: undefined }, raw, proposal.currentState)).toThrow(
      /D1-to-Supabase content migration is not implemented/i,
    );
  });

  it.each([
    [{ backend: 'neon', resources: {} }, /backend/i],
    [{ backend: 'd1', resources: { d1DatabaseName: '../unsafe', d1DatabaseId: 'id', r2BucketName: 'media', hyperdriveId: null } }, /d1DatabaseName/i],
    [{ backend: 'd1', resources: { d1DatabaseName: 'db', d1DatabaseId: 'id', r2BucketName: 'media', hyperdriveId: null, password: 'unsafe' } }, /unknown fields/i],
  ])('rejects unsafe imported provider state', (config, error) => {
    expect(() => importExistingInstallation({ catalog: raw, config, settings: {}, admins: [] })).toThrow(error);
  });

  it.each([
    ['http://localhost:4321', 'local'],
    ['http://127.0.0.1:4321', 'local'],
    ['http://[::1]:4321', 'local'],
    ['https://localhost.evil', 'deploy'],
  ])('infers %s as %s mode using parsed hostnames', (appOrigin, mode) => {
    const proposal = importExistingInstallation({
      catalog: raw,
      config: {
        siteSlug: 'existing',
        appOrigin,
        resources: {
          d1DatabaseName: 'existing-db',
          d1DatabaseId: 'existing-id',
          r2BucketName: 'existing-media',
          hyperdriveId: null,
        },
      },
      settings: {},
      admins: [],
    });

    expect(proposal.mode).toBe(mode);
    expect(proposal.appOrigin).toBe(appOrigin);
  });

  it.each([
    { admins: [] },
    { admins: [{ email: 'one@example.com', display_name: 'One' }, { email: 'two@example.com', display_name: 'Two' }] },
  ])(
    'does not guess admin identity unless exactly one active admin exists',
    ({ admins }) => {
      const proposal = importExistingInstallation({
        catalog: raw,
        config: {
          backend: 'supabase',
          siteSlug: 'existing',
          resources: {
            d1DatabaseName: null,
            d1DatabaseId: null,
            r2BucketName: 'existing-media',
            hyperdriveId: 'existing-hyperdrive',
          },
        },
        settings: {},
        admins,
      });

      expect(proposal.adminEmail).toBeUndefined();
      expect(proposal.adminName).toBeUndefined();
      expect(proposal.resources).toEqual({
        d1DatabaseName: null,
        d1DatabaseId: null,
        r2BucketName: 'existing-media',
        hyperdriveId: 'existing-hyperdrive',
      });
      expect(proposal.mutations).toEqual([]);
    },
  );
});
