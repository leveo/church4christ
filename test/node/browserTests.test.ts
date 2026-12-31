// The browser tests are part of the end-to-end script, which CI runs. They may be skipped only
// on a computer without Chrome, never in CI.
import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const resolveChrome = vi.hoisted(() => vi.fn());
vi.mock('../../scripts/lib/chrome.mjs', () => ({ resolveChrome }));
const config = async () => (await import('../../vitest.browser.config')).default.test!;
const INCLUDE = ['test/browser/**/*.test.ts'];

beforeEach(() => vi.resetModules());
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('runs the browser tests after the end-to-end tests, from one build', () => {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
  expect(scripts['test:e2e'].split(' && ')).toEqual([
    'npm run build:e2e', 'vitest run --config vitest.e2e.config.ts', 'vitest run --config vitest.browser.config.ts',
  ]);
  const files = readdirSync('test/browser').filter((name) => name.endsWith('.test.ts'));
  expect(files.length).toBeGreaterThan(0);
  for (const name of files) expect(readFileSync(`test/browser/${name}`, 'utf8'), name).not.toMatch(/\.(?:skip|skipIf|runIf|todo|only)\b/);
});

it.each(['true', ''])('runs them when Chrome is there (CI=%s)', async (ci) => {
  vi.stubEnv('CI', ci);
  resolveChrome.mockReturnValue('chrome');
  expect(await config()).toMatchObject({ include: INCLUDE, passWithNoTests: false });
});

it('fails in CI without Chrome', async () => {
  vi.stubEnv('CI', 'true');
  resolveChrome.mockImplementation(() => { throw new Error('Chrome not found.'); });
  await expect(config()).rejects.toThrow('Chrome not found.');
});

it('says elsewhere that they were skipped', async () => {
  vi.stubEnv('CI', '');
  resolveChrome.mockImplementation(() => { throw new Error('Chrome not found.'); });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(await config()).toMatchObject({ include: [], passWithNoTests: true });
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('SKIPPED: the browser tests did not run'));
});
