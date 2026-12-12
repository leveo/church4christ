// The default currency is written once, as CHURCH_CURRENCY in src/lib/money.ts. This fails when a new
// quoted 'usd' appears anywhere else in application code, comments included.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const HOME = 'src/lib/money.ts';
const sources = readdirSync('src', { recursive: true, encoding: 'utf8' })
  .map((path) => `src/${path.replaceAll('\\', '/')}`)
  .filter((path) => /\.(astro|[cm]?[jt]sx?)$/.test(path));

describe('the default currency literal', () => {
  it('appears only in money.ts', () => {
    expect(sources).toContain(HOME);
    const elsewhere = sources.filter((path) => path !== HOME && /['"`]usd['"`]/.test(readFileSync(path, 'utf8')));
    expect(elsewhere, `use CHURCH_CURRENCY from ${HOME}`).toEqual([]);
  });
});
