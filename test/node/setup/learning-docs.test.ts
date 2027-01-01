import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LOCALES } from '../../../src/lib/locales';

const read = (path: string) => existsSync(path) ? readFileSync(path, 'utf8') : '';
const feature = read('docs/features/learning.md');
const modules = read('docs/features/modules.md');
const readme = read('README.md');

function png(path: string): { readonly width: number; readonly height: number; readonly bytes: number; readonly sha256: string } {
  const bytes = readFileSync(path);
  expect(bytes.subarray(1, 4).toString('ascii')).toBe('PNG');
  expect(bytes.subarray(12, 16).toString('ascii')).toBe('IHDR');
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    bytes: statSync(path).size,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

describe('Learning module introduction documentation', () => {
  it('preserves and embeds the workflow diagram with descriptive alt text', () => {
    expect(png('docs/images/learning/learning-flow.png')).toEqual({
      width: 2048,
      height: 1152,
      bytes: 2_037_983,
      sha256: '876a2adf737721297383ceaf8d15c223e9c937814d4fbb543b502c55ea377356',
    });
    expect(feature).toContain('../images/learning/learning-flow.png');
    expect(feature).toMatch(
      /!\[Bilingual workflow diagram showing Google Classroom[^\]]*Church4Christ Canvas[^\]]*\]\(\.\.\/images\/learning\/learning-flow\.png\)/i,
    );
  });

  it('embeds complete real Genesis learner and admin screenshots at the release viewport', () => {
    for (const path of [
      'docs/images/learning/genesis-1-en.png',
      'docs/images/learning/genesis-1-zh.png',
      'docs/images/learning/admin-overview.png',
    ]) {
      const image = png(path);
      expect(image.width, path).toBe(1280);
      expect(image.height, path).toBe(800);
      expect(image.bytes, path).toBeGreaterThan(20 * 1024);
    }
    expect(feature).toContain('../images/learning/genesis-1-en.png');
    expect(feature).toContain('../images/learning/genesis-1-zh.png');
    expect(feature).toContain('../images/learning/admin-overview.png');
    expect(feature).toMatch(/Sarah Johnson[^\n]*English/i);
    expect(feature).toMatch(/Grace Lin[^\n]*(Chinese|中文)/i);
    expect(feature).toMatch(/fictional local Canvas snapshot/i);
    expect(feature).toContain('.example.test');
  });

  it('explains the provider-authoritative workflow, privacy boundary, and Canvas credit', () => {
    expect(feature).toMatch(/Sunday school/i);
    expect(feature).toMatch(/discipleship/i);
    expect(feature).toMatch(/YouTube[^\n]*(unlisted|privacy-enhanced)/i);
    expect(feature).toMatch(/provider[^\n]*authoritative/i);
    expect(feature).toMatch(/assignments?[^\n]*quizzes?[^\n]*(provider|Google Classroom|Canvas)/i);
    expect(feature).toMatch(/grades[^\n]*(not|never|excluded)/i);
    expect(feature).toMatch(/answers[^\n]*(not|never|excluded)/i);
    expect(feature).toMatch(/manual sync/i);
    expect(feature).toMatch(/scheduled/i);
    expect(feature).toMatch(/Activity Score[^\n]*(optional|disabled)/i);
    expect(feature).toContain('https://github.com/instructure/canvas-lms');
    expect(feature).toContain('1c9f0bb8013ed69c4f2efe11fd483025469b7e6c');
    expect(feature).toMatch(/Instructure, Inc\./);
    expect(feature).toMatch(/AGPL v3/i);
    expect(feature).toMatch(/not affiliated[^\n]*(sponsored|endorsed)/i);
    expect(feature).toMatch(/separate (repository|checkout|deployment)/i);
  });

  it('links the canonical introduction from README and the module index', () => {
    expect(readme).toMatch(/Learning[^\n]*docs\/features\/learning\.md/i);
    expect(readme).toContain('docs/images/learning/genesis-1-en.png');
    expect(modules).toMatch(/`learning`[^\n]*\[Learning\]\(learning\.md\)/);
  });

  it('requires one ephemeral screenshot secret in both local processes without persisting it', () => {
    const harness = read('scripts/screenshots.mjs');
    expect(feature).toMatch(/dev-server shell[\s\S]*SCREENSHOT_SESSION_SECRET[\s\S]*npm run dev/i);
    expect(feature).toMatch(/capture shell[\s\S]*same SCREENSHOT_SESSION_SECRET[\s\S]*npm run screenshots/i);
    expect(feature).toMatch(/distinct from[^\n]*SESSION_SECRET/i);
    expect(harness).toMatch(/same ephemeral SCREENSHOT_SESSION_SECRET[^\n]*both[^\n]*processes/i);
    expect(harness).not.toMatch(/SCREENSHOT_SESSION_SECRET[^\n]*match[^\n]*SESSION_SECRET/i);
    expect(harness).not.toContain("SCREENSHOT_SESSION_SECRET='<same local SESSION_SECRET>'");
  });

  it('distinguishes setup demo gating from the direct local screenshot seed command', () => {
    expect(feature).toMatch(/setup[^\n]*--demo-data/i);
    expect(feature).toMatch(/screenshot runbook[^\n]*(directly|deliberately)[^\n]*(dev-seed|same seed)/i);
    expect(feature).not.toMatch(/Genesis fixture is loaded only by[^\n]*--demo-data/i);
  });

  it('does not promise in any language that stored content always stays, and warns about continued access', () => {
    // [usually, may keep access]: the page about a class says both, the page about its members the second.
    const wording: Record<string, readonly [string, string]> = {
      en: ['usually stays', 'may keep access'], de: ['in der Regel', 'möglicherweise den Zugriff'],
      es: ['normalmente', "puede conservar el acceso"], fr: ['en général', "peut garder l'accès"],
      hi: ['आम तौर पर', 'पहुँच'], id: ['biasanya', 'mungkin tetap punya akses'], ja: ['通常', '引き続き閲覧できる'],
      ko: ['보통', '계속 볼 수도'], ms: ['biasanya', 'mungkin masih mempunyai akses'],
      pt: ['normalmente', 'pode manter o acesso'], 'pt-BR': ['normalmente', 'pode manter o acesso'], vi: ['thường', 'vẫn còn quyền truy cập'], zh: ['通常', '仍可访问'],
    };
    expect(Object.keys(wording).sort()).toEqual([...LOCALES].sort());
    for (const [locale, [usually, access]] of Object.entries(wording)) {
      const text = (key: string) => read(`src/i18n/${locale}.ts`).split(/\r?\n/u).find((line) => line.includes(key));
      expect(text('admin.learning.page.skipped'), locale).toContain(usually);
      expect(text('admin.learning.page.skipped'), locale).toContain(access);
      expect(text('admin.learning.participants.skipped'), locale).toContain(access);
    }
    const guide = feature.replace(/\s+/gu, ' ');
    expect(guide).not.toContain('whatever was stored for it earlier stays as it was');
    expect(guide).toContain('unreadable items of that list are hidden until a synchronization can read them again');
    expect(guide).toContain('a student who left may keep access until that entry can be read');
  });

  it('says what happens to returned work after going back to the previous version', () => {
    const upgrade = read('docs/upgrade.md').replace(/\s+/gu, ' ');
    expect(upgrade).toMatch(/Going back to v1\.9\.1\.[^#]*returned or graded without an online hand-in[^#]*error instead of \*\*all\*\* their Learning courses[^#]*authorize them again[^#]*more than 50 linked participants/u);
  });
});
