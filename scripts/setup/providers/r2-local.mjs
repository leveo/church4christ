import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../r2-local.mjs', import.meta.url));
// One process now does what had 120 seconds per object.
const TIMEOUT_MS = 600_000;

/**
 * The local R2 bucket, with one process per call however many objects it names.
 * @param {{ runner: any, bucket: string, persistTo: string }} options
 */
export function createLocalR2({ runner, bucket, persistTo }) {
  if (!runner || typeof runner.run !== 'function') throw new TypeError('runner.run is required');
  if (typeof bucket !== 'string' || !bucket) throw new TypeError('local R2 bucket is required');
  if (typeof persistTo !== 'string' || !persistTo) throw new TypeError('local R2 persistence path is required');
  const run = (operation, objects) => runner.run(process.execPath,
    [SCRIPT, operation, JSON.stringify({ bucket, persistTo, objects })], { timeoutMs: TIMEOUT_MS });
  return Object.freeze({
    /** @param {Array<{ key: string, filePath: string, contentType: string }>} objects */
    async put(objects) { if (objects.length) await run('put', objects); },
    /** Which of these keys hold an object that can be read. @param {string[]} keys */
    async check(keys) {
      if (!keys.length) return new Set();
      // The answer is the last line; Wrangler may print notices before it.
      const line = (await run('check', keys.map((key) => ({ key })))).stdout.trim().split('\n').at(-1);
      let found;
      try { ({ found } = JSON.parse(line)); } catch { throw new Error('local R2 check returned malformed JSON'); }
      if (!Array.isArray(found) || found.some((key) => !keys.includes(key))) throw new Error('local R2 check returned invalid keys');
      return new Set(found);
    },
  });
}
