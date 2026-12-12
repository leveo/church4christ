import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertNoScreenshotSessionInBundle,
  assertNoTestOnlyEmailSinkInBundle,
  assertStartupBudget,
  STARTUP_DICTIONARIES,
} from '../../../scripts/check-production-bundle.mjs';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function bundle(contents: string): string {
  const root = mkdtempSync(join(tmpdir(), 'c4c-learning-bundle-'));
  roots.push(root);
  const server = join(root, 'server');
  mkdirSync(server, { recursive: true });
  writeFileSync(join(server, 'entry.mjs'), contents);
  return root;
}

describe('production bundle screenshot-session exclusion', () => {
  it('fails a built bundle containing any dev-session marker and accepts ordinary output', () => {
    expect(() => assertNoScreenshotSessionInBundle(bundle('const marker="c4c-learning-screenshot-session-dev-only"')))
      .toThrow(/screenshot-only session code.*entry\.mjs/i);
    expect(() => assertNoScreenshotSessionInBundle(bundle('export const worker = "production"')))
      .not.toThrow();
  });

  it('runs the assertion after every production build and uses a tree-shaken dev import', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: { build: string } };
    const middleware = readFileSync('src/middleware.ts', 'utf8');
    expect(pkg.scripts.build).toContain('scripts/check-production-bundle.mjs');
    expect(middleware).toMatch(/if \([^\n]*import\.meta\.env\.DEV[^\n]*\)[\s\S]*await import\('\.\/lib\/screenshotSessionDev'\)/);
    expect(readFileSync('src/lib/session.ts', 'utf8')).not.toContain('verifySessionWithScreenshotFallback');
  });

  it('rejects any production bundle containing the built-worker email test sink', () => {
    expect(() => assertNoTestOnlyEmailSinkInBundle(bundle('const binding="EMAIL_E2E_SINK"')))
      .toThrow(/test-only email sink.*entry\.mjs/i);
    expect(() => assertNoTestOnlyEmailSinkInBundle(bundle('export const worker = "production"')))
      .not.toThrow();
  });
});

describe('production bundle startup budget', () => {
  const dictionary = (language: string) => `const ${language} = { "admin.nav.people": "${language}" };\nexport { ${language} as default };\n`;

  /** A server bundle: an entry, one shared chunk with the startup dictionaries, and lazy language chunks. */
  function server(options: { resident: string[]; lazy: string[]; padding?: number }): string {
    const root = mkdtempSync(join(tmpdir(), 'c4c-startup-bundle-'));
    roots.push(root);
    const chunks = join(root, 'server', 'chunks');
    mkdirSync(chunks, { recursive: true });
    writeFileSync(join(root, 'server', 'entry.mjs'), [
      'import { t } from "./chunks/shared_abc.mjs";',
      'import"./chunks/side_effect.mjs";',
      'const page = () => import("./chunks/page_abc.mjs");',
      'export { t, page };',
    ].join('\n'));
    writeFileSync(join(chunks, 'shared_abc.mjs'), [
      ...options.resident.map((language) => `const ${language} = { "admin.nav.people": "${language}" };`),
      ...options.lazy.map((language) => `const load_${language} = () => import("./${language}_abc.mjs");`),
      `const padding = "${'x'.repeat(options.padding ?? 0)}";`,
      'export const t = (key) => key;',
    ].join('\n'));
    writeFileSync(join(chunks, 'side_effect.mjs'), 'globalThis.started = true;\n');
    // A page uses the key; it does not define it.
    writeFileSync(join(chunks, 'page_abc.mjs'), 'import { t } from "./shared_abc.mjs";\nexport const title = t("admin.nav.people");\n');
    for (const language of options.lazy) writeFileSync(join(chunks, `${language}_abc.mjs`), dictionary(language));
    return root;
  }

  it('accepts two startup dictionaries with every other language in its own lazy chunk', () => {
    const result = assertStartupBudget(server({ resident: ['en', 'zh'], lazy: ['es', 'fr'] }), { locales: 4 });
    // The entry, the shared chunk and the side-effect import; not the page or the lazy languages.
    expect(result.modules).toBe(3);
    expect(STARTUP_DICTIONARIES).toBe(2);
  });

  it('rejects a language that should load on demand but is bundled into the startup code', () => {
    expect(() => assertStartupBudget(server({ resident: ['en', 'zh', 'es'], lazy: ['fr'] }), { locales: 4 }))
      .toThrow(/3 dictionaries load at startup; expected 2/);
  });

  it('rejects a bundle in which it can no longer recognise the dictionaries', () => {
    expect(() => assertStartupBudget(server({ resident: ['en', 'zh'], lazy: ['es'] }), { locales: 4 }))
      .toThrow(/Expected 4 dictionaries in the production bundle and found 3/);
  });

  it('rejects startup code over the budget and names the largest modules', () => {
    const root = server({ resident: ['en', 'zh'], lazy: ['es', 'fr'], padding: 5_000 });
    expect(() => assertStartupBudget(root, { locales: 4, budget: 4_000 })).toThrow(/over the budget of 4000\. Largest: chunks[\\/]shared_abc\.mjs/);
    expect(() => assertStartupBudget(root, { locales: 4, budget: 50_000 })).not.toThrow();
  });
});
