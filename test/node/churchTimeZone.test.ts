import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The church time zone has one definition, CHURCH_TZ in src/lib/dates.ts. This
// scan keeps a second copy of the literal from creeping back into src/. Comments
// that name the zone without quotes are fine.
const SRC = fileURLToPath(new URL('../../src', import.meta.url));
const HOME = 'lib/dates.ts';
const LITERAL = /(['"`])America\/Chicago\1/;

const sourceFiles = readdirSync(SRC, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.(ts|tsx|astro|js|mjs)$/.test(entry.name))
  .map((entry) => relative(SRC, join(entry.parentPath, entry.name)).split(sep).join('/'));

describe('church time zone', () => {
  it('is written as a literal only in src/lib/dates.ts', () => {
    const offenders = sourceFiles.filter((file) => file !== HOME && LITERAL.test(readFileSync(join(SRC, file), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('is still defined in src/lib/dates.ts', () => {
    expect(sourceFiles).toContain(HOME);
    expect(readFileSync(join(SRC, HOME), 'utf8')).toMatch(LITERAL);
  });
});
