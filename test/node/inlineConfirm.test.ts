// A form that needs a confirmation carries data-confirm="message"; src/lib/confirm-client.ts,
// loaded by the Admin and Base layouts, asks before the post. This scan keeps an inline
// onsubmit handler from coming back: it repeats the logic on every form and no
// script-src policy without 'unsafe-inline' would run it.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const templates = readdirSync('src', { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.astro'))
  .map((file) => file.replaceAll('\\', '/'));

describe('confirmations before a post', () => {
  it('use data-confirm, never an inline onsubmit handler', () => {
    expect(templates.length).toBeGreaterThan(200);
    const inline = templates.filter((file) => /\bonsubmit\s*=/.test(readFileSync(`src/${file}`, 'utf8')));
    expect(inline, 'Put the message in data-confirm on the form or on its submit button.').toEqual([]);
  });

  it('are asked by a layout that every page with data-confirm uses', () => {
    for (const layout of ['Admin', 'Base']) {
      expect(readFileSync(`src/layouts/${layout}.astro`, 'utf8'), layout).toContain('initConfirm();');
    }
    // Member wraps Base; the kiosk, app-shell and print layouts have no confirmation.
    const layoutOf = (source: string) => /layouts\/(\w+)\.astro'/.exec(source)?.[1];
    const pages = templates.filter((file) => file.startsWith('pages/'));
    const unasked = pages.filter((file) => {
      const source = readFileSync(`src/${file}`, 'utf8');
      return /\bdata-confirm=/.test(source) && !['Admin', 'Base', 'Member'].includes(layoutOf(source) ?? '');
    });
    expect(unasked).toEqual([]);
  });
});
