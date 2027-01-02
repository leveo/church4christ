#!/usr/bin/env node
// Render the files of a single-feature edition repository from config/editions.json.
// An edition holds no application code: it describes one setup preset of the main repo
// and pins the released tag to install. Output is deterministic and needs no network.
//
//   node scripts/editions/render.mjs <edition-repo> <out-dir>
//   node scripts/editions/render.mjs --all <out-root>
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
// Every EquipWorks project takes its README banner from one place.
const BANNERS = 'https://raw.githubusercontent.com/EquipWorks/.github/main/banners';

export async function loadEditionInputs(root = ROOT) {
  const read = (path) => readFile(join(root, path), 'utf8');
  const [config, catalog, pkg, license] = await Promise.all([
    read('config/editions.json').then(JSON.parse),
    read('config/capabilities.json').then(JSON.parse),
    read('package.json').then(JSON.parse),
    read('LICENSE'),
  ]);
  return { config, catalog, version: `v${pkg.version}`, license };
}

function presetLabel(catalog, edition) {
  const preset = catalog.presets?.[edition.preset];
  if (!preset) throw new Error(`Edition ${edition.repo} uses unknown preset ${edition.preset}`);
  return preset.labels.en;
}

function readme(edition, { config, catalog, version }) {
  const main = `https://github.com/${config.mainRepo}`;
  const blob = (path) => `${main}/blob/${version}/${path}`;
  const raw = (path) => `https://raw.githubusercontent.com/${config.mainRepo}/${version}/${path}`;
  const label = presetLabel(catalog, edition);
  const modules = catalog.presets[edition.preset].modules
    .map((key) => catalog.capabilities[key].labels.en).join(', ');
  const shots = edition.screenshots.map((s) => `![${s.alt}](${raw(s.path)})`).join('\n\n');
  const docs = edition.docs.map((d) => `- [${d.label}](${blob(d.path)})`).join('\n');
  const list = (items) => items.map((item) => `- ${item}`).join('\n');
  return `<p align="center">
  <a href="https://equipworks.org">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="${BANNERS}/${edition.repo}-dark.webp">
      <img src="${BANNERS}/${edition.repo}-light.webp" width="100%" alt="${edition.title}, an EquipWorks project">
    </picture>
  </a>
</p>

# ${edition.title}

<p align="center">
  <a href="${config.demoUrl}"><b>Live demo</b></a> ·
  <a href="${main}">Church4Christ</a> ·
  <a href="${blob('docs/setup.md')}">Setup guide</a> ·
  <a href="#中文简介">中文简介</a> ·
  <a href="https://equipworks.org">EquipWorks</a>
</p>

[![Release](https://img.shields.io/badge/release-${version}-317c67?labelColor=143c35)](${main}/releases/tag/${version})
[![License: GPL v3](https://img.shields.io/badge/license-GPL--3.0-317c67?labelColor=143c35)](LICENSE)
[![13 languages](https://img.shields.io/badge/languages-13-317c67?labelColor=143c35)](${blob('docs/i18n.md')})
[![Runs on Cloudflare Workers](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-416889?labelColor=143c35)](https://workers.cloudflare.com/)

**${edition.tagline}**

This repository is the **${label}** edition of [Church4Christ](${main}), an open-source
church management system and website. It contains no separate code: the quick start below
installs Church4Christ ${version} with only the ${label} features switched on (${modules}).
Everything else stays off until you turn it on.

## What you get

${list(edition.features)}

## Screenshots

${shots}

## Try the live demo

Open the [public sandbox](${config.demoUrl}). ${edition.demo} All data is fictional and resets every night.

## Quick start

You need [Git](https://git-scm.com/) and [Node.js](https://nodejs.org/) 26.14.0 or newer.
These commands work in macOS and Linux terminals and in Windows PowerShell.

\`\`\`bash
git clone --depth 1 --branch ${version} ${main}.git my-church
cd my-church
npm ci
npm run onboard -- --preset ${edition.preset}
\`\`\`

\`npm run onboard\` opens a local form in your browser for your church's name, colors, logo,
and first administrator, with the ${label} features already checked. Save the form, press
Ctrl+C in the terminal, then apply it and start the site:

\`\`\`bash
node scripts/setup/index.mjs --preferences .church/preferences.json --yes --dry-run
node scripts/setup/index.mjs --preferences .church/preferences.json --yes
npm run dev
\`\`\`

Prefer the terminal only? Run \`npm run setup -- --mode local --preset ${edition.preset}\`
instead of the form and answer the prompts.

Open the address the installer prints (usually \`http://localhost:4321\`). On your own
computer, \`npm run dev\` signs you in automatically as the first administrator, because setup
writes that email as \`AUTH_DEV_BYPASS_EMAIL\` in \`.dev.vars\`. To test the real sign-in, remove
that line, restart, and request a link: it prints to the terminal instead of being emailed.

## Good to know

${list(edition.limits)}

## Grow into the full system

This is the complete Church4Christ codebase with a focused starting point. When you are
ready, a super administrator, such as the first administrator, can turn on more features
(sermons, events, volunteers, groups, check-in, and more) in **Settings → Modules**, without reinstalling. Upgrades follow the
main repository's [upgrade guide](${blob('docs/upgrade.md')}).

## Learn more

${docs}
- [Putting it online with Cloudflare](${blob('docs/setup.md')})

## 中文简介

### ${edition.zh.title}

${edition.zh.summary}

${list(edition.zh.features)}

#### 使用前请了解

${list(edition.zh.limits)}

本仓库是 [Church4Christ](${main}) 的单一功能版本，不包含另外的代码。按上面的快速开始安装后，
得到的是完整的 Church4Christ ${version}，只预先开启了这一组功能；以后超级管理员（例如首位管理员）可以在「设置 → 功能模块」里开启更多功能。

在自己的电脑上运行 \`npm run dev\` 时，网站会自动以首位管理员的身份登录，因为安装程序已把该邮箱写入 \`.dev.vars\` 的 \`AUTH_DEV_BYPASS_EMAIL\`。
要测试真正的登录，请删除这一行、重新启动并申请登录链接；链接会显示在终端里，不会寄出邮件。

Church4Christ 是 [EquipWorks](https://equipworks.org/cn) 的项目。EquipWorks 是一个以 AI 为原生开发方式的基督教技术事工，目前仍处于组织筹建阶段。

## Contributing

All the code lives in the main repository. Please open [issues and questions](${main}/issues)
there, and read its [contributing guide](${main}/blob/main/CONTRIBUTING.md) before you send a
pull request.

## Security

Please report a security problem privately, through
[GitHub's private report form](${main}/security/advisories/new), not in a public issue.

## License

[GNU GPL v3](LICENSE), the same license as Church4Christ.

## About EquipWorks

Church4Christ and its editions are a project of [EquipWorks](https://equipworks.org), an
AI-native Christian technology ministry that equips churches, Christian ministries, and
individuals with free and open-source technology to serve God’s Kingdom. EquipWorks is in its
organizational formation stage.

[All projects](https://equipworks.org/portfolio) · [How we work](https://equipworks.org/how-we-work) · [Get involved](https://equipworks.org/get-involved)
`;
}

function agents(edition, { config, version }) {
  const main = `https://github.com/${config.mainRepo}`;
  return `# Instructions for AI coding agents

This repository holds no application code. It is the \`${edition.preset}\` edition of
Church4Christ (${main}).

To install it for a person:

1. Clone the pinned release: \`git clone --depth 1 --branch ${version} ${main}.git <dir>\`.
2. In that checkout, follow its own \`AGENTS.md\` (or \`CLAUDE.md\`) and \`docs/setup.md\`.
3. When the person runs onboarding, start it with \`npm run onboard -- --preset ${edition.preset}\`
   so the form pre-checks this edition's features. Let the person complete and save the form;
   never invent their preferences or submit it for them.
4. Apply with \`node scripts/setup/index.mjs --preferences .church/preferences.json --yes\`,
   after reviewing the \`--dry-run\` plan.

Make code changes in the main repository, not here.
`;
}

function issueConfig(_edition, { config }) {
  const main = `https://github.com/${config.mainRepo}`;
  return `blank_issues_enabled: false
contact_links:
  - name: Open an issue in the main Church4Christ repository
    url: ${main}/issues/new/choose
    about: All code lives in the main repository, so issues and questions are tracked there.
  - name: Try the live demo
    url: ${config.demoUrl}
    about: Explore the public sandbox with fictional data.
  - name: Report a security vulnerability
    url: ${main}/security/advisories/new
    about: Please report vulnerabilities privately, not in a public issue.
`;
}

function manifest(edition, { config, version }) {
  return `${JSON.stringify({
    mainRepo: config.mainRepo,
    version,
    preset: edition.preset,
    homepage: config.demoUrl,
    description: edition.description,
    topics: edition.topics,
  }, null, 2)}\n`;
}

/** Returns { relativePath: contents } for one edition repository. */
export function renderEdition(edition, inputs) {
  presetLabel(inputs.catalog, edition);
  return {
    'README.md': readme(edition, inputs),
    'AGENTS.md': agents(edition, inputs),
    'LICENSE': inputs.license,
    'edition.json': manifest(edition, inputs),
    '.github/ISSUE_TEMPLATE/config.yml': issueConfig(edition, inputs),
  };
}

async function writeEdition(files, outDir) {
  for (const [path, contents] of Object.entries(files)) {
    const target = join(outDir, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, contents);
  }
}

async function main(argv) {
  const inputs = await loadEditionInputs();
  if (argv[0] === '--all' && argv[1]) {
    for (const edition of inputs.config.editions) {
      await writeEdition(renderEdition(edition, inputs), join(argv[1], edition.repo));
    }
    return;
  }
  const [repo, outDir] = argv;
  const edition = inputs.config.editions.find((e) => e.repo === repo);
  if (!edition || !outDir) {
    throw new Error('usage: render.mjs <edition-repo> <out-dir> | --all <out-root>');
  }
  await writeEdition(renderEdition(edition, inputs), outDir);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
