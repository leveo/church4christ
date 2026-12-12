// What the middleware itself pays on a cold isolate, when the language, theme and module
// memos are empty. test/e2e/queryCounts.e2e.test.ts covers whole pages on a warm one.
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('astro:middleware', () => ({
  defineMiddleware: <T>(handler: T): T => handler,
}));

import { clearLocaleSettingsCache } from '../src/lib/localeSettings';
import { clearModuleCache, clearModuleWindowCache } from '../src/lib/modules';
import { mintSession, SESSION_COOKIE } from '../src/lib/session';
import { clearThemeCache } from '../src/lib/theme';
import { onRequest } from '../src/middleware';

async function statements(path: string, session?: string): Promise<string[]> {
  const url = new URL(`http://localhost${path}`);
  const ctx = {
    request: new Request(url),
    url,
    locals: {},
    cookies: { get: (name: string) => (name === SESSION_COOKIE && session ? { value: session } : undefined) },
  };
  const prepare = vi.spyOn(Object.getPrototypeOf(env.DB) as D1Database, 'prepare');
  try {
    const response = await onRequest(ctx as never, async () => new Response('page'));
    expect(response?.status).toBe(200);
    return prepare.mock.calls.map(([sql]) => sql.replace(/\s+/gu, ' ').trim());
  } finally {
    prepare.mockRestore();
  }
}

beforeEach(async () => {
  clearLocaleSettingsCache();
  clearThemeCache();
  clearModuleCache();
  clearModuleWindowCache();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO people (id, display_name, email) VALUES (84001, 'Cold Member', 'cold-member@example.test')",
  ).run();
});

describe('middleware queries on a cold isolate', () => {
  it('anonymous', async () => {
    const ran = await statements('/en/events');
    // languages, modules, campus with its module switches, theme, module windows
    expect(ran.length, ran.join('\n')).toBeLessThanOrEqual(5);
  });

  it('signed-in member', async () => {
    const secret = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;
    const token = await mintSession(secret, { id: 84001, email: 'cold-member@example.test', sessionEpoch: 0 });
    const ran = await statements('/en/events', token);
    // the five above, plus the person and their teams in the campus
    expect(ran.length, ran.join('\n')).toBeLessThanOrEqual(7);
    expect(ran.filter((sql) => sql.includes('FROM team_members'))).toHaveLength(1);
  });

  it('a media download runs none, cold or signed in', async () => {
    expect(await statements('/media/uploads/a.png')).toEqual([]);
  });
});
