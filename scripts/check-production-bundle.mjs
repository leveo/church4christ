#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.json', '.map']);
const SCREENSHOT_DEV_MARKERS = Object.freeze([
  'screenshotSessionDev',
  'loadScreenshotSessionUser',
  'SCREENSHOT_SESSION_SECRET',
  'c4c-learning-screenshot-session-dev-only',
]);
const TEST_ONLY_EMAIL_MARKERS = Object.freeze([
  'EMAIL_E2E_SINK',
]);

function filesUnder(root) {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

/** Fail the production build if any screenshot-only authentication path leaks. */
export function assertNoScreenshotSessionInBundle(root = 'dist') {
  const absoluteRoot = resolve(root);
  if (!existsSync(absoluteRoot)) throw new Error(`Production bundle is missing: ${absoluteRoot}`);
  for (const path of filesUnder(absoluteRoot)) {
    const name = relative(absoluteRoot, path);
    const markerInName = SCREENSHOT_DEV_MARKERS.some((marker) => name.includes(marker));
    const contents = TEXT_EXTENSIONS.has(extname(path)) ? readFileSync(path, 'utf8') : '';
    const markerInContents = SCREENSHOT_DEV_MARKERS.some((marker) => contents.includes(marker));
    if (markerInName || markerInContents) {
      throw new Error(`Screenshot-only session code found in production bundle: ${name}`);
    }
  }
}

/** Fail the production build if the built-worker-only email sink leaks. */
export function assertNoTestOnlyEmailSinkInBundle(root = 'dist') {
  const absoluteRoot = resolve(root);
  if (!existsSync(absoluteRoot)) throw new Error(`Production bundle is missing: ${absoluteRoot}`);
  for (const path of filesUnder(absoluteRoot)) {
    if (!TEXT_EXTENSIONS.has(extname(path))) continue;
    const contents = readFileSync(path, 'utf8');
    if (TEST_ONLY_EMAIL_MARKERS.some((marker) => contents.includes(marker))) {
      throw new Error(`Test-only email sink found in production bundle: ${relative(absoluteRoot, path)}`);
    }
  }
}

/**
 * Uncompressed bytes the Worker may load before it serves a request: the entry module and
 * everything it imports statically. Measured at 3.75 MB when this was added. Raise it on purpose,
 * in the same change that needs the room, and say why in that change.
 */
export const STARTUP_BUDGET_BYTES = 4_200_000;

/**
 * Dictionaries that load with the Worker: English and Chinese (src/lib/i18n.ts). Every other
 * language loads on demand. This is a number to change on purpose, not one to derive from the
 * source: a derived number would agree with whatever the source happens to bundle.
 */
export const STARTUP_DICTIONARIES = 2;

/** A dictionary defines this key; a page only passes it to t(). */
const DICTIONARY_DEFINITION = /["']admin\.nav\.people["']\s*:/g;
const STATIC_IMPORT = /(?:^|[;\n}])\s*(?:import|export)\b\s*(?:[^'"()]*?\bfrom\s*)?["'](\.{1,2}\/[^'"]+)["']/g;

/** Sizes of the entry module and of every module it reaches through static imports. */
export function startupModules(root = 'dist') {
  const entry = resolve(root, 'server', 'entry.mjs');
  if (!existsSync(entry)) throw new Error(`Production bundle is missing: ${entry}`);
  const sizes = new Map();
  const pending = [entry];
  while (pending.length > 0) {
    const path = pending.pop();
    if (sizes.has(path) || !existsSync(path)) continue;
    const contents = readFileSync(path, 'utf8');
    sizes.set(path, Buffer.byteLength(contents));
    for (const match of contents.matchAll(STATIC_IMPORT)) pending.push(resolve(path, '..', match[1]));
  }
  return sizes;
}

const definitionsIn = (path) => readFileSync(path, 'utf8').match(DICTIONARY_DEFINITION)?.length ?? 0;

/**
 * Fail the production build when the startup code outgrows its budget, or when a language that
 * should load on demand is bundled into it: every request would pay for that dictionary.
 * `locales` is how many languages exist, so that a build in which dictionaries can no longer be
 * recognised fails instead of passing.
 */
export function assertStartupBudget(root = 'dist', { budget = STARTUP_BUDGET_BYTES, locales = supportedLocaleCount(), startupDictionaries = STARTUP_DICTIONARIES } = {}) {
  const startup = startupModules(root);
  const server = resolve(root, 'server');
  const everywhere = filesUnder(server).filter((path) => extname(path) === '.mjs').reduce((sum, path) => sum + definitionsIn(path), 0);
  if (everywhere !== locales) {
    throw new Error(`Expected ${locales} dictionaries in the production bundle and found ${everywhere}; the startup check can no longer recognise them`);
  }
  const resident = [...startup.keys()].reduce((sum, path) => sum + definitionsIn(path), 0);
  if (resident !== startupDictionaries) {
    throw new Error(`${resident} dictionaries load at startup; expected ${startupDictionaries}. Load other languages on demand (see src/lib/i18n.ts)`);
  }
  const bytes = [...startup.values()].reduce((sum, size) => sum + size, 0);
  if (bytes > budget) {
    const largest = [...startup].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([path, size]) => `${relative(server, path)} (${size})`).join(', ');
    throw new Error(`Startup code is ${bytes} bytes, over the budget of ${budget}. Largest: ${largest}`);
  }
  return { bytes, modules: startup.size };
}

/** How many languages the registry lists. */
export function supportedLocaleCount(repo = '.') {
  return JSON.parse(readFileSync(join(repo, 'config', 'locales.json'), 'utf8')).supported.length;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  assertNoScreenshotSessionInBundle(process.argv[2] ?? 'dist');
  assertNoTestOnlyEmailSinkInBundle(process.argv[2] ?? 'dist');
  console.log('production bundle excludes screenshot-session and email-test-only code');
  const { bytes, modules } = assertStartupBudget(process.argv[2] ?? 'dist');
  console.log(`startup code: ${bytes} bytes in ${modules} modules (budget ${STARTUP_BUDGET_BYTES})`);
}
