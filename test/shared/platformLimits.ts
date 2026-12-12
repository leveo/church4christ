// What differs on a Windows workstation. A test that needs something the account
// cannot do is reported as skipped there. Every skip flag is false on Linux and
// macOS: a missing capability on those platforms (CI included) still fails the test.
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WINDOWS = process.platform === 'win32';

function canCreateSymlinks(): boolean {
  const directory = mkdtempSync(join(tmpdir(), 'c4c-symlink-probe-'));
  try {
    const target = join(directory, 'target');
    writeFileSync(target, '');
    symlinkSync(target, join(directory, 'link'));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * Windows lets only administrators, or accounts with Developer Mode on, create a
 * symbolic link to a file. Tests that need one are skipped for other accounts.
 */
export const WINDOWS_WITHOUT_SYMLINKS = WINDOWS && !canCreateSymlinks();

/**
 * The link type for `symlink(target, path, DIRECTORY_LINK)`. Any Windows account may
 * create a junction, and Node's lstat and realpath treat it as a symbolic link, so
 * tests that link a directory run everywhere.
 */
export const DIRECTORY_LINK = WINDOWS ? 'junction' : 'dir';

/** Windows has no permission bits; Node reports 0o666 for every writable file, whatever mode was asked for. */
export const HAS_PERMISSION_BITS = !WINDOWS;
