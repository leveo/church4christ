#!/usr/bin/env node
// Local R2 only: stores or looks up many objects in one process, where `wrangler r2 object`
// starts one per object. Wrangler's own platform proxy opens the bucket, so the objects land
// in and come from the same files as with the command. Deploy mode never uses this.
//
// Started by providers/r2-local.mjs through the setup command runner, as
// `node r2-local.mjs put|check <request JSON>`.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getPlatformProxy } from 'wrangler';

const [operation, request] = process.argv.slice(2);
if (!['put', 'check'].includes(operation)) throw new Error('local R2 operation must be put or check');
const { bucket, persistTo, objects } = JSON.parse(request);

// The proxy otherwise downloads sample request metadata that nothing here reads.
process.env.CLOUDFLARE_CF_FETCH_ENABLED = 'false';
// Only the bucket: the project's own configuration would also load .dev.vars and the database.
const directory = await mkdtemp(join(tmpdir(), 'church4christ-r2-'));
try {
  const configPath = join(directory, 'wrangler.json');
  await writeFile(configPath, JSON.stringify({
    name: 'local-r2', compatibility_date: '2026-06-01', r2_buckets: [{ binding: 'MEDIA', bucket_name: bucket }],
  }));
  const { env, dispose } = await getPlatformProxy({
    configPath, persist: { path: join(persistTo, 'v3') }, remoteBindings: false, envFiles: [],
  });
  try {
    const found = [];
    for (const { key, filePath, contentType } of objects) {
      if (operation === 'put') {
        await env.MEDIA.put(key, await readFile(filePath), { httpMetadata: { contentType } });
        continue;
      }
      const object = await env.MEDIA.get(key);
      if (object === null) continue;
      // Read it to the end: a record whose content is gone is not a stored object.
      await object.arrayBuffer();
      found.push(key);
    }
    if (operation === 'check') process.stdout.write(`${JSON.stringify({ found })}\n`);
  } finally {
    await dispose();
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
