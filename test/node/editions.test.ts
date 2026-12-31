import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import catalog from '../../config/capabilities.json';
import config from '../../config/editions.json';
import { loadEditionInputs, renderEdition } from '../../scripts/editions/render.mjs';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const version = `v${pkg.version}`;

describe('single-feature edition config', () => {
  it('maps each edition to a distinct D1-only preset with valid GitHub metadata', () => {
    const repos = config.editions.map((e) => e.repo);
    expect(new Set(repos).size).toBe(repos.length);
    for (const edition of config.editions) {
      const preset = catalog.presets[edition.preset as keyof typeof catalog.presets];
      expect(preset, edition.repo).toBeDefined();
      for (const key of preset.modules) {
        const capability = catalog.capabilities[key as keyof typeof catalog.capabilities] as { requiresBackend?: string };
        expect(capability.requiresBackend, `${edition.repo}:${key}`).toBeUndefined();
      }
      expect(edition.repo).toMatch(/^[a-z0-9-]+$/);
      expect(edition.description.length).toBeLessThanOrEqual(350);
      expect(edition.topics.length).toBeLessThanOrEqual(20);
      expect(new Set(edition.topics).size).toBe(edition.topics.length);
      for (const topic of edition.topics) expect(topic).toMatch(/^[a-z0-9][a-z0-9-]{0,49}$/);
    }
  });

  it('only references screenshots and docs that exist in this repository', () => {
    for (const edition of config.editions) {
      for (const { path } of [...edition.screenshots, ...edition.docs]) {
        expect(existsSync(path), `${edition.repo}: ${path}`).toBe(true);
      }
    }
  });
});

describe('product texts', () => {
  it('promise no sermon search in any language: the archive only lists sermons by year', () => {
    const search = /search|durchsuch|búsqueda|recherche|consultable|खोज|dicari|検索|검색|busca|pesquis|tìm kiếm|搜索/i;
    const translated = readdirSync('src/i18n/catalog').filter((file) => file.endsWith('.json'));
    expect(translated).toHaveLength(11);
    const { en, zh } = catalog.capabilities.sermons.descriptions;
    for (const text of [en, zh, ...translated.map((file) =>
      JSON.parse(readFileSync(`src/i18n/catalog/${file}`, 'utf8')).capabilities.sermons.description)]) expect(text).not.toMatch(search);
    const readmes = readdirSync('.').filter((file) => /^README(\.[\w-]+)?\.md$/.test(file));
    expect(readmes).toHaveLength(13);
    for (const file of readmes) {
      const row = readFileSync(file, 'utf8').split('\n').find((line) => line.includes('](docs/features/sermons.md)**'));
      expect(row, file).toBeDefined();
      expect(row, file).not.toMatch(search);
    }
  });
});

describe('feature guides', () => {
  it('do not bring back corrected statements', () => {
    const guide = (name: string) => readFileSync(`docs/features/${name}.md`, 'utf8');
    expect(guide('children-checkin')).not.toMatch(/live[\s-]+roster/i);
    expect(guide('public-site-and-themes')).not.toMatch(/events? calendar/i);
    expect(guide('groups')).not.toMatch(/magic[\s-]+link/i);
    expect(guide('member-portal')).not.toMatch(/`registration` \| Supabase-only/);
    expect(catalog.presets.checkin.descriptions.zh).not.toContain('报到机');
  });
});

describe('Chinese edition texts', () => {
  // Limits are matched by position. Names, commands and paths must appear on both sides.
  it('give every English limit a Chinese counterpart', () => {
    const shared = /`[^`]+`|Cloudflare|D1|Supabase|PostgreSQL|Stripe|Markdown/g;
    for (const { repo, limits, zh } of config.editions) {
      expect(zh.limits, repo).toHaveLength(limits.length);
      limits.forEach((limit, index) => {
        const chinese = zh.limits[index];
        expect(chinese, `${repo} limit ${index + 1}`).toMatch(/[\u4e00-\u9fff]/);
        for (const word of limit.match(shared) ?? []) expect(chinese, `${repo} limit ${index + 1}`).toContain(word);
        if (limit.includes('**Settings → Modules**')) expect(chinese).toContain('「设置 → 功能模块」');
      });
    }
  });
});

describe('edition renderer', () => {
  it('renders a pinned, self-describing repository for every edition', async () => {
    const inputs = await loadEditionInputs();
    expect(inputs.version).toBe(version);
    for (const edition of config.editions) {
      const files = renderEdition(edition, inputs);
      expect(Object.keys(files).sort()).toEqual(
        ['.github/ISSUE_TEMPLATE/config.yml', 'AGENTS.md', 'LICENSE', 'README.md', 'edition.json'],
      );
      const readme = files['README.md'];
      expect(readme.match(/^# .+$/m)?.[0]).toBe(`# ${edition.title}`);
      expect(readme).toContain(`https://raw.githubusercontent.com/EquipWorks/.github/main/banners/${edition.repo}-light.webp`);
      expect(readme).toContain('https://github.com/EquipWorks/church4christ/security/advisories/new');
      expect(readme).toContain(`--branch ${version} https://github.com/EquipWorks/church4christ.git`);
      expect(readme).toContain(`npm run onboard -- --preset ${edition.preset}`);
      expect(readme).toContain(`https://raw.githubusercontent.com/EquipWorks/church4christ/${version}/docs/images/`);
      expect(readme).toContain(config.demoUrl);
      expect(files['AGENTS.md']).toContain(`--preset ${edition.preset}`);
      expect(files.LICENSE).toBe(readFileSync('LICENSE', 'utf8'));
      expect(JSON.parse(files['edition.json'])).toMatchObject({ version, preset: edition.preset, topics: edition.topics });
      for (const contents of Object.values(files)) {
        expect(contents).not.toMatch(/b1app|churchapps/i);
        expect(contents).not.toContain('docs/superpowers');
      }
    }
  });

  it('describes local sign-in, check-in, group events and the website as they work', async () => {
    const inputs = await loadEditionInputs();
    const readmes = Object.fromEntries(config.editions.map((e) => [e.repo, renderEdition(e, inputs)['README.md']]));
    for (const [repo, readme] of Object.entries(readmes)) {
      const [english, chinese] = readme.split('## 中文简介');
      // Setup writes AUTH_DEV_BYPASS_EMAIL, so nobody needs a sign-in link right after a local install.
      for (const text of [english, chinese]) expect(text, repo).toContain('AUTH_DEV_BYPASS_EMAIL');
      expect(english, repo).toMatch(/signs you in automatically/);
      for (const limit of config.editions.find((e) => e.repo === repo)!.zh.limits) expect(chinese, repo).toContain(limit);
      expect(readme, repo).not.toMatch(/sign-in links print to the terminal instead|today's live/i);
    }
    const checkin = readmes['church-checkin'];
    expect(checkin).toMatch(/several open campuses, only a super administrator/);
    expect(checkin).toMatch(/no checkout is recorded/);
    expect(checkin).toContain('只有超级管理员可以选择');
    expect(checkin).toContain('儿童事工 → 签到台 → 接送登记');
    expect(checkin).toContain('名单还会显示接送码和签退时间；家长遗失接送码时，同工可以直接办理签退');
    expect(checkin).not.toContain('报到机');
    expect(checkin).toContain('近四周平均');
    expect(checkin).toContain('只有登记在家庭里的孩子才能签到');
    expect(checkin).toContain('「崇拜出席」');
    const groups = readmes['church-small-groups'];
    expect(groups).toContain('only paid events need Supabase and Stripe');
    expect(groups).toContain('只有付费活动才需要 Supabase 和 Stripe');
    expect(groups).not.toMatch(/needs the optional Supabase database/);
    // email.ts keeps codes and private links out of the terminal log.
    expect(groups).toContain('The code for a new account is not shown in the terminal');
    expect(readmes['church-event-registration']).toContain('guest codes and private registration links are left out there');
    for (const repo of ['church-volunteer-scheduling', 'church-small-groups', 'church-event-registration']) {
      expect(readmes[repo], repo).toMatch(/schedule, only (on|by) a deployed site/);
    }
    const website = readmes['church-website-cms'];
    expect(website).not.toMatch(/archive\*\* with search|public calendar|prayer request notices|可搜索|活动日历/);
    // Neither module has an admin page, so staff cannot edit them without the project files.
    for (const key of ['articles', 'fellowships'] as const) expect(catalog.capabilities[key].adminPrefixes).toEqual([]);
    expect(website).toMatch(/Articles and the fellowship directory are Markdown files/);
  });

  it('rejects an edition whose preset is missing from the catalog', async () => {
    const inputs = await loadEditionInputs();
    expect(() => renderEdition({ ...config.editions[0], preset: 'missing' }, inputs)).toThrow(/unknown preset/);
  });
});
