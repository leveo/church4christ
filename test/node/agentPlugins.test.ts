// Enforces the agent plugin convention in CONTRIBUTING.md for every directory under plugins/.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const CLAUDE_MARKETPLACE = '.claude-plugin/marketplace.json';
const CODEX_MARKETPLACE = '.agents/plugins/marketplace.json';
const OFFICIAL_URL = 'https://mcp.planningcenteronline.com/mcp';
const PLUGIN_VERSION = JSON.parse(readFileSync('plugins/planning-center-import/.claude-plugin/plugin.json', 'utf8')).version as string;

const FORBIDDEN: [string, RegExp][] = [
  ['an email address', /[\w.+-]+@(?:[\w-]+\.)+[a-z]{2,}\b/i],
  ['a token-like string', /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|xox[a-z])[-_][\w-]{12,}|\bAKIA[0-9A-Z]{16}\b|-----BEGIN |\bBearer\s+[\w.~+/-]{12,}/],
  ['a token-like string', /\b(?=\w*\d)(?=\w*[a-z])\w{32,}\b/i],
  ['an absolute local path', /(?<![A-Za-z])[A-Za-z]:[\\/]|(?<![\w.:~/-])\/(?:Users|home|root|mnt|tmp|var|etc|opt)\/|\\\\\w/],
];

type Json = Record<string, any>;

const pluginNames = (root: string) =>
  readdirSync(join(root, 'plugins'), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);

const filesUnder = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });

/** Every way the plugins and marketplaces under `root` break the convention. */
function problems(root: string): string[] {
  const found: string[] = [];
  const read = (path: string): Json => {
    try {
      return JSON.parse(readFileSync(join(root, path), 'utf8'));
    } catch {
      found.push(`${path}: missing or not valid JSON`);
      return {};
    }
  };

  const names = pluginNames(root);
  const marketplaces = [CLAUDE_MARKETPLACE, CODEX_MARKETPLACE].map((path) => ({ path, body: read(path) }));
  for (const { path, body } of marketplaces) {
    if (body.name !== 'church4christ') found.push(`${path}: the marketplace name is not church4christ`);
    for (const entry of body.plugins ?? []) {
      const source = typeof entry.source === 'string' ? entry.source : entry.source?.path;
      if (source !== `./plugins/${entry.name}`) found.push(`${path}: ${entry.name} has an unexpected source`);
      else if (!existsSync(resolve(root, source))) found.push(`${path}: the source of ${entry.name} does not exist`);
    }
  }

  for (const name of names) {
    const base = `plugins/${name}`;
    const claude = read(`${base}/.claude-plugin/plugin.json`);
    const codex = read(`${base}/.codex-plugin/plugin.json`);
    const version = claude.version;
    if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) found.push(`${base}: the version is not a release number`);
    for (const [label, manifest] of [['Claude Code', claude], ['Codex', codex]] as const) {
      if (manifest.name !== name) found.push(`${base}: the ${label} manifest name differs from the directory`);
      if (manifest.version !== version) found.push(`${base}: the ${label} manifest version differs`);
      if (!manifest.description || !manifest.author?.name) found.push(`${base}: the ${label} manifest lacks a description or author`);
    }
    for (const { path, body } of marketplaces) {
      const entries = (body.plugins ?? []).filter((entry: Json) => entry.name === name);
      if (entries.length !== 1) found.push(`${path}: lists ${name} ${entries.length} times`);
      else if (entries[0].version !== version) found.push(`${path}: the version of ${name} differs`);
    }
    for (const component of [codex.skills, codex.mcpServers]) {
      if (component !== undefined && !(String(component).startsWith('./') && existsSync(join(root, base, component)))) {
        found.push(`${base}: the Codex manifest points at a missing component`);
      }
    }

    const skills = join(root, base, 'skills');
    if (existsSync(skills)) {
      if (codex.skills === undefined) found.push(`${base}: the Codex manifest does not load the skills`);
      for (const skill of readdirSync(skills)) {
        const file = join(skills, skill, 'SKILL.md');
        const text = existsSync(file) ? readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : '';
        const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? '';
        const fields = new Map(frontmatter.split('\n').map((line) => {
          const colon = line.indexOf(':');
          return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()] as const;
        }));
        if ([...fields.keys()].sort().join() !== 'description,name' || !fields.get('description')) {
          found.push(`${base}: skill ${skill} needs exactly name and description in its frontmatter`);
        } else if (fields.get('name') !== skill) {
          found.push(`${base}: skill ${skill} has another name in its frontmatter`);
        }
      }
    }

    // Servers may be declared in one place only, so that the checks below see every one of them.
    if (claude.mcpServers !== undefined) found.push(`${base}: the Claude Code manifest declares MCP servers outside .mcp.json`);
    if (codex.mcpServers !== undefined && codex.mcpServers !== './.mcp.json') {
      found.push(`${base}: the Codex manifest declares MCP servers outside .mcp.json`);
    }
    for (const file of filesUnder(join(root, base))) {
      const path = relative(join(root, base), file).replaceAll('\\', '/');
      if (path !== '.mcp.json' && /(?:^|[./])mcp\.json$/.test(path)) found.push(`${base}: ${path} is a second MCP file`);
    }
    if (existsSync(join(root, base, '.mcp.json'))) {
      if (codex.mcpServers !== './.mcp.json') found.push(`${base}: the Codex manifest does not load .mcp.json`);
      for (const [server, config] of Object.entries<Json>(read(`${base}/.mcp.json`).mcpServers ?? {})) {
        if (config.url === undefined) continue;
        if (!URL.canParse(config.url) || new URL(config.url).protocol !== 'https:') found.push(`${base}: the URL of ${server} is not https`);
        if (config.type !== 'http') found.push(`${base}: ${server} has no "type": "http"`);
        // Without these a sign-in asks for everything the server offers. Codex reads the list and
        // Claude Code the string, so both are needed and must say the same.
        const scopes: unknown = config.scopes;
        if (!Array.isArray(scopes) || scopes.length === 0 || scopes.some((scope) => typeof scope !== 'string' || !scope)) {
          found.push(`${base}: ${server} does not list the scopes to ask for`);
        } else {
          if (config.oauth?.scopes !== scopes.join(' ')) found.push(`${base}: ${server} names other scopes for Claude Code than for Codex`);
          if (scopes.some((scope) => /(?:^|[:.])write$/.test(scope))) found.push(`${base}: ${server} asks for write access`);
        }
      }
    }

    for (const file of filesUnder(join(root, base))) {
      const text = readFileSync(file, 'utf8');
      if (text.includes('\0')) continue;
      const path = relative(root, file).replaceAll('\\', '/');
      for (const [what, pattern] of FORBIDDEN) if (pattern.test(text)) found.push(`${path}: contains ${what}`);
    }
  }
  return found;
}

describe('agent plugin convention', () => {
  it('holds for every plugin in the repository', () => {
    expect(pluginNames('.').sort()).toEqual(['planning-center-import', 'quickbooks-expenses']);
    expect(problems('.')).toEqual([]);
  });

  describe('reports a plugin that breaks it', () => {
    const roots: string[] = [];
    afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

    const plugin = 'plugins/planning-center-import';
    const skill = `${plugin}/skills/import-people/SKILL.md`;
    const broken = (change: (edit: (path: string, from: string | RegExp, to: string) => void, root: string) => void) => {
      const root = mkdtempSync(join(tmpdir(), 'c4c-plugins-'));
      roots.push(root);
      for (const path of ['plugins', CLAUDE_MARKETPLACE, CODEX_MARKETPLACE]) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        cpSync(path, join(root, path), { recursive: true });
      }
      change((path, from, to) => {
        const before = readFileSync(join(root, path), 'utf8');
        const after = before.replace(from, () => to);
        expect(after, path).not.toBe(before);
        writeFileSync(join(root, path), after);
      }, root);
      return problems(root).join('\n');
    };
    const append = (text: string) => broken((edit) => edit(skill, /$/, `\n${text}\n`));

    it.each([
      ['a manifest that is not JSON', `${plugin}/.codex-plugin/plugin.json`, '{', '', /not valid JSON/],
      ['a manifest with another name', `${plugin}/.codex-plugin/plugin.json`, '"planning-center-import"', '"other"', /Codex manifest name differs/],
      ['a manifest with another version', `${plugin}/.claude-plugin/plugin.json`, PLUGIN_VERSION, '9.9.9', /Codex manifest version differs/],
      ['a Claude Code entry with another version', CLAUDE_MARKETPLACE, PLUGIN_VERSION, '9.9.9', /\.claude-plugin.*version of/],
      ['a Codex entry with another version', CODEX_MARKETPLACE, PLUGIN_VERSION, '9.9.9', /\.agents.*version of/],
      ['a Claude Code entry with another source', CLAUDE_MARKETPLACE, './plugins/planning', './plugin/planning', /unexpected source/],
      ['a Codex entry with another source', CODEX_MARKETPLACE, './plugins/planning', './plugin/planning', /unexpected source/],
      ['a skill without a description', skill, /^description:.*\n/m, '', /needs exactly name and description/],
      ['a skill with a field one tool does not document', skill, 'name: import-people', 'name: import-people\nmodel: any', /needs exactly name and description/],
      ['a server without https', `${plugin}/.mcp.json`, 'https://', 'http://', /is not https/],
      ['a server without a type', `${plugin}/.mcp.json`, /"type": "http",/, '', /has no "type"/],
      ['a server without scopes for Codex', `${plugin}/.mcp.json`, /"scopes": \[[^\]]*\],/, '', /does not list the scopes/],
      ['a server without scopes for Claude Code', `${plugin}/.mcp.json`, /,\s*"oauth": \{[^}]*\}/, '', /other scopes for Claude Code/],
      ['a server whose two scope settings differ', `${plugin}/.mcp.json`, '"scopes": "mcp:people:read"', '"scopes": "mcp:read"', /other scopes for Claude Code/],
      ['a server that asks for write access', `${plugin}/.mcp.json`, /"mcp:people:read"\]/, '"mcp:people:read", "mcp:people:write"]', /asks for write access/],
    ] as const)('%s', (_label, path, from, to, expected) => {
      expect(broken((edit) => edit(path, from, to))).toMatch(expected);
    });

    it('a server declared outside .mcp.json', () => {
      const inline = '"mcpServers": { "other": { "type": "http", "url": "http://example.invalid" } }';
      expect(broken((edit) => edit(`${plugin}/.claude-plugin/plugin.json`, '{', `{ ${inline},`))).toMatch(/Claude Code manifest declares MCP servers outside/);
      expect(broken((edit) => edit(`${plugin}/.codex-plugin/plugin.json`, '"mcpServers": "./.mcp.json"', inline))).toMatch(/Codex manifest declares MCP servers outside/);
      expect(broken((_edit, root) => writeFileSync(join(root, plugin, 'mcp.json'), '{}'))).toMatch(/second MCP file/);
    });

    it('a plugin missing from both marketplaces, and an entry without a plugin', () => {
      expect(broken((_edit, root) => cpSync(join(root, plugin), join(root, 'plugins/second'), { recursive: true })))
        .toMatch(/\.claude-plugin.*lists second 0 times[\s\S]*\.agents.*lists second 0 times/);
      expect(broken((_edit, root) => rmSync(join(root, plugin), { recursive: true }))).toMatch(/does not exist/);
    });

    it('a file with personal data, a token, or a local path', () => {
      // Assembled here so that this public file holds no such value itself.
      expect(append(['someone', 'example.org'].join('@'))).toMatch(/SKILL\.md: contains an email address/);
      expect(append(['ghp', 'a1'.repeat(10)].join('_'))).toMatch(/contains a token-like string/);
      expect(append('a1'.repeat(16))).toMatch(/contains a token-like string/);
      expect(append(['C:', 'Users', 'someone'].join('\\'))).toMatch(/contains an absolute local path/);
      expect(append(`see ${['', 'home', 'someone', 'x'].join('/')}`)).toMatch(/contains an absolute local path/);
    });
  });
});

describe('QuickBooks plugin', () => {
  it('registers no server: the operator installs Intuit\'s own', () => {
    expect(existsSync('plugins/quickbooks-expenses/.mcp.json')).toBe(false);
  });

  it('names no changing tool except creating a purchase', () => {
    const skills = ['prepare-budget', 'reconcile-expenses'].map((skill) => readFileSync(`plugins/quickbooks-expenses/skills/${skill}/SKILL.md`, 'utf8'));
    expect(skills[0]).not.toMatch(/\b(?:create|update|delete|send)_[a-z]+/);
    expect(new Set(skills[1].match(/\b(?:create|update|delete|send)_[a-z]+/g))).toEqual(new Set(['create_purchase']));
  });
});

describe('Planning Center server registration', () => {
  it('is in the plugin only, with the official address, read access to People, and no credentials', () => {
    expect(existsSync('.mcp.json')).toBe(false);
    expect(JSON.parse(readFileSync('plugins/planning-center-import/.mcp.json', 'utf8'))).toEqual({
      mcpServers: {
        'planning-center': {
          type: 'http', url: OFFICIAL_URL, scopes: ['mcp:people:read'], enabled_tools: ['people_search', 'people_households'], oauth: { scopes: 'mcp:people:read' },
        },
      },
    });
  });

  it('refuses every other tool of the server in Claude Code, whatever the sign-in granted', () => {
    const { hooks } = JSON.parse(readFileSync('plugins/planning-center-import/.claude-plugin/plugin.json', 'utf8'));
    expect(hooks.PreToolUse).toHaveLength(1);
    const [{ matcher, hooks: [guard] }] = hooks.PreToolUse;
    // Claude Code tests a matcher like this one as an unanchored JavaScript expression.
    const blocked = (tool: string) => new RegExp(matcher).test(tool);
    const own = 'mcp__plugin_planning-center-import_planning-center__';
    for (const tool of ['people_search', 'people_households']) expect(blocked(own + tool), tool).toBe(false);
    for (const tool of ['people_notes', 'people_notes_create', 'people_form_submissions_create', 'people_search_create', 'people_households2',
      'giving_donations', 'services_service_types', 'services_plans_update', 'a_people_search']) expect(blocked(own + tool), tool).toBe(true);
    // It must not touch the operator's other tools.
    for (const tool of ['Bash', 'mcp__planning-center__giving_donations', 'mcp__plugin_other_planning-center__giving_donations']) expect(blocked(tool), tool).toBe(false);

    expect(guard).toMatchObject({ type: 'command', command: 'node', onFailure: 'block' });
    const result = spawnSync(process.execPath, guard.args, { encoding: 'utf8', input: '{}' });
    expect(result).toMatchObject({ status: 0, stderr: '' });
    expect(JSON.parse(result.stdout).hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
  });

  it('uses the official address in every file that mentions it', () => {
    const listed = spawnSync('git', ['grep', '-lIF', '--untracked', new URL(OFFICIAL_URL).hostname], { encoding: 'utf8', windowsHide: true });
    const files = listed.stdout.split('\n').filter(Boolean);
    expect(files).toEqual(expect.arrayContaining(['docs/planning-center-mcp.md', 'plugins/planning-center-import/.mcp.json']));
    for (const file of files) {
      const addresses = readFileSync(file, 'utf8').match(/[^\s"'`(<]*mcp\.planningcenteronline\.com[^\s"'`)>]*/g) ?? [];
      for (const address of addresses) expect(address, file).toBe(OFFICIAL_URL);
    }
  });
});
