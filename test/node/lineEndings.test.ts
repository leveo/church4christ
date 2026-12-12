// .gitattributes pins some files to LF: setup fingerprints them, or they reach the
// database as written. Git applies such a rule only when it writes a file, so a Windows
// checkout made before the rule existed keeps CRLF until the file is checked out again.
// Tests that read those files then fail in ways that do not name the cause; this one does.
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

interface Entry { index: string; workingTree: string; attributes: string; path: string }

function trackedFiles(): Entry[] {
  const listed = spawnSync('git', ['ls-files', '--eol'], { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 28 });
  return listed.stdout.split('\n').filter(Boolean).map((line) => {
    const [info, path] = line.split('\t');
    const [index, workingTree, ...attributes] = info.trim().split(/\s+/);
    return { index, workingTree, attributes: attributes.join(' '), path };
  });
}

describe('line endings', () => {
  const files = trackedFiles();

  it('lists the tracked files', () => {
    expect(files.length).toBeGreaterThan(1000);
    expect(files.filter(({ path }) => path.endsWith('.sql')).length).toBeGreaterThan(100);
  });

  it('stores no text file with CRLF in the repository', () => {
    expect(files.filter(({ index }) => index === 'i/crlf' || index === 'i/mixed').map(({ path }) => path)).toEqual([]);
  });

  it('pins migrations, seeds, scripts, documents and the Wrangler baseline to LF', () => {
    const pinned = (path: string) => files.find((file) => file.path === path)?.attributes;
    for (const path of ['migrations/0001_init.sql', 'migrations-supabase/0001_init.sql', 'scripts/setup/index.mjs', 'README.md', 'wrangler.jsonc']) {
      expect(pinned(path), path).toBe('attr/text eol=lf');
    }
  });

  it('has LF in the working copy of every file pinned to LF', () => {
    const stale = files
      .filter(({ attributes, workingTree }) => attributes === 'attr/text eol=lf' && workingTree !== 'w/lf' && workingTree !== 'w/none')
      .map(({ path }) => path);
    expect(
      stale,
      'These files have CRLF in the working copy, and .gitattributes pins them to LF. If an editor wrote them, save them with LF. '
        + 'Otherwise they were checked out before the rule existed: delete them and run `git checkout -- <paths>` '
        + '(for all SQL files: delete them, then `git checkout -- "*.sql"`).',
    ).toEqual([]);
  });
});
