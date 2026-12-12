// The per-request reader behind the public layout, header, footer and home page.
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AppDb } from '../src/lib/appDb';
import { scopeDatabase } from '../src/lib/campusScope';
import { createSiteShellReader } from '../src/lib/siteShell';
import { setSettings } from '../src/lib/settings';

const db = env.DB;

function counting(source: AppDb): { db: AppDb; count: () => number; fail: (times: number) => void } {
  let statements = 0;
  let failures = 0;
  return {
    db: {
      prepare: (sql) => {
        statements += 1;
        if (failures > 0) {
          failures -= 1;
          throw new Error('D1_ERROR');
        }
        return source.prepare(sql);
      },
      batch: (items) => source.batch(items),
    },
    count: () => statements,
    fail: (times) => { failures = times; },
  };
}

beforeEach(async () => {
  await db.prepare('DELETE FROM settings').run();
  await db.prepare('DELETE FROM campuses WHERE id >= 83000').run();
  await db.prepare("INSERT INTO campuses (id, slug, name) VALUES (83001, 'north-shell', 'North'), (83002, 'south-shell', 'South')").run();
});

describe('createSiteShellReader', () => {
  it('reads identity, logo, hero and menu in one statement, once per language', async () => {
    await setSettings(db, {
      'site.name.en': 'Grace', 'site.name.zh': '恩典', 'site.phone': '555',
      'site.logo_image_key': 'uploads/logo.png', 'site.hero_image_key': 'uploads/hero.webp', 'nav.items': '[]',
    });
    const source = counting(db);
    const read = createSiteShellReader(source.db);
    const [first, second] = await Promise.all([read('en'), read('en')]);
    expect(second).toBe(first);
    expect(await read('en')).toBe(first);
    expect(source.count()).toBe(1);
    expect(first).toMatchObject({
      identity: { name: 'Grace', phone: '555', address: '' },
      logoImageKey: 'uploads/logo.png',
      heroImageKey: 'uploads/hero.webp',
      navSetting: '[]',
    });
    expect((await read('zh')).identity.name).toBe('恩典');
    expect(source.count()).toBe(2);
  });

  it('reads unset settings as empty', async () => {
    expect(await createSiteShellReader(db)('en')).toMatchObject({
      identity: { name: '', givingUrl: '' }, logoImageKey: '', heroImageKey: '', navSetting: '',
    });
  });

  it('does not keep a failed read, so the next component of the page tries again', async () => {
    await setSettings(db, { 'site.name.en': 'Grace' });
    const source = counting(db);
    const read = createSiteShellReader(source.db);
    source.fail(1);
    await expect(read('en')).rejects.toThrow('D1_ERROR');
    expect((await read('en')).identity.name).toBe('Grace');
  });

  it('never hands one campus or one request the values of another', async () => {
    const north = scopeDatabase(db, 83001);
    const south = scopeDatabase(db, 83002);
    await setSettings(db, { 'site.name.en': 'Main' });
    await setSettings(north, { 'site.name.en': 'North' });
    await setSettings(south, { 'site.name.en': 'South' });
    const readers = [north, south, db].map((source) => createSiteShellReader(source));
    for (let round = 0; round < 2; round++) {
      const names = await Promise.all(readers.map(async (read) => (await read('en')).identity.name));
      expect(names).toEqual(['North', 'South', 'Main']);
    }
    // A saved change reaches the next request, including in all-campus mode, where every
    // request of the isolate shares one database handle.
    for (const [source, saved] of [[north, 'North 2'], [db, 'Main 2']] as const) {
      await setSettings(source, { 'site.name.en': saved });
      expect((await createSiteShellReader(source)('en')).identity.name).toBe(saved);
    }
  });
});
