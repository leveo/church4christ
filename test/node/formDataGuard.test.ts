// `request.formData()` throws on a body that is not a readable form, which answers the
// client's mistake with a 500. Pages read posts with readFormData() from src/lib/http.ts;
// this scan keeps a bare call from coming back under src/pages/.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** Calls left bare because a `try` around the whole action already answers for them. */
const INSIDE_A_TRY: Record<string, number> = {
  '[locale]/my/events/[id].astro': 1,
  '[locale]/my/workflows.astro': 1,
  '[locale]/register/[id].astro': 1,
  'admin/activity-score/index.astro': 1,
  'admin/community/index.astro': 1,
  'admin/people/identity/merge/[operationId].astro': 1,
  'admin/people/identity/merge/index.astro': 1,
  'admin/workflows/index.astro': 1,
  'api/giving/portal.ts': 1,
};

const bareCalls = Object.fromEntries(
  readdirSync('src/pages', { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.(astro|ts)$/.test(file))
    .map((file) => file.replaceAll('\\', '/'))
    .map((file) => [file, readFileSync(`src/pages/${file}`, 'utf8').match(/\bformData\s*\(\s*\)/g)?.length ?? 0] as const)
    .filter(([, count]) => count > 0),
);

describe('form posts under src/pages', () => {
  it('are read with readFormData()', () => {
    expect(
      bareCalls,
      'Read the post with readFormData() from src/lib/http.ts and answer null with badForm() or the '
        + 'page\'s own error. Only if a try around the call already answers a bad body, list the file '
        + 'and its number of calls in INSIDE_A_TRY in this test.',
    ).toEqual(INSIDE_A_TRY);
  });
});
