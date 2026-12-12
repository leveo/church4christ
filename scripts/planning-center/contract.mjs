// Loads the application's own People import rules for the converter.
// The sources are TypeScript with bundler-style imports, so they are bundled in memory with
// esbuild (already installed through Vite/Astro, as in scripts/i18n/load.mjs). Nothing is
// written to disk, and the header list, limits, and validator are never copied here.
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

export async function loadImportContract() {
  const result = await build({
    stdin: {
      contents: [
        "export { PEOPLE_IMPORT_HEADERS, PEOPLE_IMPORT_LIMITS, parsePeopleImport } from './src/lib/peopleImport.ts';",
        "export { normalizeEmail } from './src/lib/identityNormalize.ts';",
        "export { isValidDateStr } from './src/lib/dates.ts';",
        "export { MEMBERSHIP_STATUSES } from './src/lib/validate.ts';",
      ].join('\n'),
      resolveDir: ROOT,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
  });
  const code = Buffer.from(result.outputFiles[0].text).toString('base64');
  return import(`data:text/javascript;base64,${code}`);
}
