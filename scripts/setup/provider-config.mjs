import { mkdir, mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/**
 * Write the not-yet-approved Wrangler config that provider checks and resource
 * creation use before wrangler.jsonc exists.
 *
 * It must live inside the project: Wrangler picks a directory-bound auth profile
 * (`wrangler auth activate`) from the --config file's directory, so a config in
 * the system temp directory would create D1/R2 in the default login's account
 * while secrets and deploys go to the project's account.
 */
export async function createProviderConfig(root, content) {
  const parent = resolve(root, '.wrangler');
  const createdParent = await mkdir(parent, { recursive: true }) !== undefined;
  const directory = await mkdtemp(join(parent, 'setup-provider-config-'));
  const cleanup = async () => {
    await rm(directory, { recursive: true, force: true });
    // Leave a failed first run as clean as it started; keep .wrangler once it holds state.
    if (createdParent) await rmdir(parent).catch(() => {});
  };
  const configPath = join(directory, 'wrangler.jsonc');
  try {
    await writeFile(configPath, content, { encoding: 'utf8', mode: 0o600 });
  } catch (error) {
    await cleanup();
    throw error;
  }
  return Object.freeze({ directory, configPath, cleanup });
}
