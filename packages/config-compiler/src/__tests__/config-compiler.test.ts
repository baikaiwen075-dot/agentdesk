import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { describe, expect, it } from 'vitest';
import {
  AgentDeskError, McpServerConfigSchema, PrivacyPolicyViolationError, ProviderManifestSchema, type McpServerConfig,
} from '@agentdesk/shared';
import { WorktreeManager } from '@agentdesk/git-worktree';
import { git, gitFixture, temporaryDirectory, write } from '../../../git-worktree/src/__tests__/git-fixture.js';
import {
  assertProviderDataPolicy, compileWorkspaceConfig, loadAssetLibrary, resolveSecretTemplates, revokeWorkspaceConfig,
  discoverLocalMcpServers, SecretStore, serializeCodexToml,
} from '../index.js';

const providerIds = ['claude-code', 'codex', 'gemini-cli', 'deepseek-harness', 'muse-code', 'antigravity-cli', 'codebuddy'];
const manifests = providerIds.map((id) => ProviderManifestSchema.parse(parseYaml(
  readFileSync(new URL(`../../../../providers/${id}.yaml`, import.meta.url), 'utf8'),
)));
const read = (path: string) => readFileSync(path, 'utf8');
const token = 'fixture-token-$&-with-unicode-值';
const command = 'C:\\Program Files\\nodejs\\node.exe';
const args = ['C:\\tools\\mcp server.js', '--label', '"团队"'];
const stdio: McpServerConfig = {
  id: 'github', transport: 'stdio', command, args, env: { GITHUB_TOKEN: '${secret:GITHUB_TOKEN}' },
};
const http: McpServerConfig = {
  id: 'docs', transport: 'streamable_http', url: 'https://example.invalid/mcp',
  headers: { Authorization: 'Bearer ${secret:GITHUB_TOKEN}' },
};
const resolveSecret = (name: string) => name === 'GITHUB_TOKEN' ? token : undefined;

function assetFixture(root: string) {
  const globalDir = join(root, 'global');
  const projectDir = join(root, 'project-assets');
  write(join(globalDir, 'rules', '00-global.md'), '# Global\nAlways run tests.\n');
  write(join(globalDir, 'rules', '01-style.md'), '---\r\nid: style\r\nname: Style\r\n---\r\nOld policy\r\n');
  write(join(projectDir, 'rules', 'local-style.md'), '---\nid: style\n---\nProject override.\n');
  write(join(projectDir, 'rules', 'review.md'), '# Review\nCheck the diff.\n');
  write(join(projectDir, 'rules', 'unused.md'), 'Unselected rule\n');
  for (const [dir, content] of [[globalDir, 'Global skill'], [projectDir, 'Project skill']] as const) {
    write(join(dir, 'skills', 'review', 'SKILL.md'), '---\nname: Review\ndescription: Code review\n---\n' + content + '\n');
  }
  write(join(globalDir, 'mcps', 'old.json'), JSON.stringify({ ...stdio, command: 'old' }));
  write(join(projectDir, 'mcps', 'local.json'), JSON.stringify(stdio));
  write(join(globalDir, 'mcps', 'docs.json'), JSON.stringify(http));
  const profile = {
    id: 'developer', name: 'Developer', ruleIds: ['style', 'review'], skillIds: ['review'], mcpServerIds: ['github', 'docs'],
    permissionPolicy: { low: 'allow', medium: 'ask', high: 'deny' },
  };
  write(join(globalDir, 'profiles', 'default.json'), JSON.stringify({ ...profile, name: 'Old role', ruleIds: [] }));
  write(join(projectDir, 'profiles', 'local.json'), JSON.stringify(profile));
  const library = loadAssetLibrary({ globalDir, projectDir });
  return { library, roleProfile: library.profiles.get('developer')!, globalDir, projectDir };
}

function workspaceFixture() {
  const root = temporaryDirectory();
  const worktreePath = join(root, 'worktree');
  mkdirSync(worktreePath);
  return {
    ...assetFixture(root), worktreePath, runtimeDir: join(root, 'runtime'), resolveSecret,
    projectRulesMarkdown: 'Project brief.', contractBriefMarkdown: 'Contract brief.',
  };
}

describe('read-only MCP discovery', () => {
  it('bounds malformed TOML and refuses to traverse a link above the configured home', () => {
    const root = temporaryDirectory();
    const outside = temporaryDirectory();
    const homeDir = join(outside, 'home');
    write(join(homeDir, '.codex/config.toml'), [
      '[mcp_servers.broken]', 'command = "' + '\\"'.repeat(50_000),
      '[mcp_servers.ok]', 'command = "node"',
    ].join('\n'));
    expect(discoverLocalMcpServers({ homeDir })).toMatchObject([{ config: { id: 'ok' } }]);
    symlinkSync(outside, join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(discoverLocalMcpServers({ homeDir: join(root, 'alias', 'home') })).toEqual([]);
  });

  it('rejects linked directories, reserved keys and nested credentials without echoing vendor headers', () => {
    const homeDir = temporaryDirectory();
    const outside = temporaryDirectory();
    write(join(outside, 'config.toml'), '[mcp_servers.linked]\ncommand = "node"');
    symlinkSync(outside, join(homeDir, '.codex'), process.platform === 'win32' ? 'junction' : 'dir');
    write(join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: {
      ['__proto__']: { command }, constructor: { command }, bad: { command, env: { ['__proto__']: token } },
      encoded: { url: http.url + '?%2574oken=' + token }, malformed: { url: http.url + '?%74oken=' + token + '%' },
      flagged: { command, args: ['--http-headers', token] },
      docs: { url: http.url, headers: { 'X-Vendor': token } },
    } }));
    const found = discoverLocalMcpServers({ homeDir });
    expect(found).toMatchObject([{ config: { id: 'docs', headers: { 'X-Vendor': '${secret:DOCS_X_VENDOR}' } } }]);
    expect(JSON.stringify(found)).not.toContain(token);
    expect(discoverLocalMcpServers({ homeDir: join(homeDir, '.codex') })).toEqual([]);
  });

  it('isolates four CLI sources, strips unrelated fields and redacts before returning entries', () => {
    const homeDir = temporaryDirectory();
    const json = (path: string, mcpServers: object) => write(join(homeDir, path), JSON.stringify({ mcpServers, token }));
    json('.claude.json', {
      docs: { type: 'http', url: http.url, headers: {
        Authorization: 'Bearer ' + token, 'x-api-key': token, 'X-PASSWORD': token, 'X-Secret-Id': token,
        'Service-Token': token, Accept: 'application/json', 'X-Key': '${secret:EXISTING}',
      }, extra: token },
      malformed: { command, args: [123] }, mixed: { command, url: http.url },
      unsafe: { url: 'https://user:password@host.test/mcp' }, query: { url: http.url + '?api_key=' + token },
      flags: { command, args: ['--token', token] },
      auth: { command, args: ['--authorization', token] },
      key: { command, args: ['--key', token] },
      encoded: { url: http.url + '?api%5Fkey=' + token },
    });
    const toml = [
      'model = "unrelated"', '[mcp_servers."工具"]', "command = 'C:\\Program Files\\MCP.exe'",
      'args = ["run", # comment', '  "a,#b", "中文", ]', '[mcp_servers."工具".env]',
      "NODE_ENV = 'production'", "USER_TOKEN = '" + token + "'", '[mcp_servers.docs]',
      'url = "https://example.com/mcp"', 'http_headers = { "x-api-key" = "' + token + '", Accept = "a,b" }',
      '[mcp_servers.broken]', 'command = 123', '[other]', 'url = "https://other.test"',
    ].join('\r\n');
    write(join(homeDir, '.codex/config.toml'), toml);
    json('.gemini/settings.json', { gem: { httpUrl: http.url, headers: { authorization: 'Bearer ${secret:GEM}' } } });
    json('.agents/mcp_config.json', {
      ag: { serverUrl: http.url, headers: { authorization: token + '${secret:REF}' } },
      mem: { command: 'npx', env: { PLAIN: token, REF: '${secret:KEEP}' } },
    });
    const result = discoverLocalMcpServers({ homeDir });
    expect(result.map(r => [r.source, r.config.id])).toEqual([
      ['claude-code', 'docs'], ['codex', '工具'], ['codex', 'docs'], ['gemini-cli', 'gem'],
      ['antigravity-cli', 'ag'], ['antigravity-cli', 'mem'],
    ]);
    for (const { config } of result) expect(McpServerConfigSchema.parse(config)).toEqual(config);
    expect(JSON.stringify(result)).not.toContain(token);
    expect(result[0]).toMatchObject({ config: { headers: {
      Authorization: 'Bearer ${secret:DOCS_AUTHORIZATION}', 'x-api-key': '${secret:DOCS_X_API_KEY}',
      Accept: 'application/json', 'X-Key': '${secret:EXISTING}',
    } } });
    expect(result[0]?.redactedSecrets).toHaveLength(5);
    expect(result[1]).toMatchObject({ config: { command: 'C:\\Program Files\\MCP.exe', args: ['run', 'a,#b', '中文'],
      env: { NODE_ENV: '${secret:NODE_ENV}', USER_TOKEN: '${secret:USER_TOKEN}' } }, redactedSecrets: ['NODE_ENV', 'USER_TOKEN'] });
    expect(result[2]?.config).toMatchObject({ headers: { 'x-api-key': '${secret:DOCS_X_API_KEY}', Accept: 'a,b' } });
    expect(result[3]).toMatchObject({ config: { headers: { authorization: 'Bearer ${secret:GEM}' } }, redactedSecrets: [] });
    expect(result[5]?.config).toMatchObject({ args: [], env: { PLAIN: '${secret:PLAIN}', REF: '${secret:KEEP}' } });
    expect(read(join(homeDir, '.codex/config.toml'))).toBe(toml);
  });

  it('round trips generated TOML, recognizes environment references and tolerates missing or invalid files', () => {
    const homeDir = temporaryDirectory();
    expect(discoverLocalMcpServers({ homeDir })).toEqual([]);
    write(join(homeDir, '.claude.json'), '{bad');
    mkdirSync(join(homeDir, '.agents/mcp_config.json'), { recursive: true });
    write(join(homeDir, '.gemini/settings.json'), '{"mcpServers":{"../invalid":{"command":"node"}}}');
    write(join(homeDir, '.codex/config.toml'), serializeCodexToml([stdio, http]) + [
      '', '[mcp_servers.extra]', 'url = "https://example.com/mcp"', 'bearer_token_env_var = "API_TOKEN"',
      '[mcp_servers.extra.env_http_headers]', 'X-Key = "KEY"', '[mcp_servers.local]', 'command = "uvx"',
      'env_vars = ["MY_VAR"]', '[mcp_servers.bad]', "args = ['oops'", '[mcp_servers.bad2]', 'url = "file:///root"',
    ].join('\n'));
    const entries = discoverLocalMcpServers({ homeDir });
    expect(entries.map(e => e.config)).toEqual([stdio, http, {
      id: 'extra', transport: 'streamable_http', url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer ${secret:API_TOKEN}', 'X-Key': '${secret:KEY}' },
    }, { id: 'local', transport: 'stdio', command: 'uvx', args: [], env: { MY_VAR: '${secret:MY_VAR}' } }]);
    expect(entries.flatMap(e => e.redactedSecrets)).toEqual([]);
  });
});

describe('asset library', () => {
  it('loads both layers by declared ID, validates records, and permits absent optional collections', () => {
    const { library, roleProfile, globalDir, projectDir } = workspaceFixture();
    expect(library.rules.get('style')?.content.trim()).toBe('Project override.');
    expect(library.globalRuleIds).toEqual(['00-global', 'style']);
    expect(library.skills.get('review')).toMatchObject({ name: 'Review', sourceDir: join(projectDir, 'skills', 'review') });
    expect(library.mcpServers.get('github')).toEqual(stdio);
    expect(roleProfile.name).toBe('Developer');
    expect(loadAssetLibrary({ globalDir: join(globalDir, 'empty') }).rules.size).toBe(0);
    write(join(projectDir, 'mcps', 'bad.json'), JSON.stringify({ ...stdio, env: { 'bad key': token } }));
    expect(() => loadAssetLibrary({ globalDir, projectDir })).toThrow('bad.json');
    expect(() => loadAssetLibrary({ globalDir, projectDir })).not.toThrow(token);
  });

  it('rejects blank rules, duplicate IDs in a layer, and incomplete profiles', () => {
    const globalDir = temporaryDirectory();
    const load = () => loadAssetLibrary({ globalDir });
    write(join(globalDir, 'rules', 'one.md'), ' \n');
    expect(load).toThrow();
    write(join(globalDir, 'rules', 'one.md'), '# First\n');
    write(join(globalDir, 'rules', 'two.md'), '---\nid: one\n---\n# Duplicate\n');
    expect(load).toThrow('Duplicate asset ID');
    write(join(globalDir, 'rules', 'two.md'), '# Second\n');
    write(join(globalDir, 'profiles', 'role.json'), '{"id":"role","name":"Role"}');
    expect(load).toThrow('role.json');
  });
});

describe('secret resolution and storage', () => {
  it('substitutes multiple references literally and reports only the missing name', () => {
    const store = new SecretStore();
    store.set('GITHUB_TOKEN', token);
    store.set('EMPTY', '');
    const resolveName = store.get;
    expect(resolveSecretTemplates('${secret:EMPTY}a${secret:GITHUB_TOKEN}b${secret:GITHUB_TOKEN}', resolveName)).toBe('a' + token + 'b' + token);
    const missing = () => resolveSecretTemplates(token + '${secret:GITHUB_TOKEN}${secret:MISSING}', resolveName);
    expect(missing).toThrow(AgentDeskError);
    expect(missing).toThrow(expect.objectContaining({ code: 'SECRET_NOT_FOUND', message: 'Missing secret: MISSING' }));
    expect(missing).not.toThrow(token);
  });

  it('authenticates encrypted files, uses fresh salt and IV, and rejects tampering and wrong keys', () => {
    const path = join(temporaryDirectory(), 'nested', 'secrets.enc');
    const store = new SecretStore();
    store.set('GITHUB_TOKEN', token);
    store.set('__proto__', 'another fixture');
    const password = 'test passphrase';
    store.save(path, password);
    const first = read(path);
    for (const value of [token, password, 'GITHUB_TOKEN', 'another fixture']) expect(first).not.toContain(value);
    const restored = SecretStore.load(path, password);
    expect(restored.get('GITHUB_TOKEN')).toBe(token);
    expect(restored.get('__proto__')).toBe('another fixture');
    expect(() => SecretStore.load(path, 'wrong')).toThrow('authenticate');
    store.save(path, password);
    const second: { salt: string; iv: string; tag: string; data: string } = JSON.parse(read(path));
    const previous: { salt: string; iv: string } = JSON.parse(first);
    expect(second.salt).not.toBe(previous.salt);
    expect(second.iv).not.toBe(previous.iv);
    const bytes = Buffer.from(second.data, 'base64');
    bytes[0] = bytes[0]! ^ 1;
    write(path, JSON.stringify({ ...second, data: bytes.toString('base64') }));
    expect(() => SecretStore.load(path, password)).toThrow('authenticate');
    expect(() => SecretStore.load(path, password)).not.toThrow(token);
  });
});

describe('Codex TOML', () => {
  it('passes a JSON object to codex-acp even without MCP servers and retains the reference TOML', () => {
    const opts = workspaceFixture();
    const result = compileWorkspaceConfig({
      ...opts, provider: manifests[1]!, roleProfile: { ...opts.roleProfile, mcpServerIds: [] },
    });
    expect(JSON.parse(result.envOverrides.CODEX_CONFIG!)).toEqual({ mcp_servers: {} });
    expect(read(join(result.runtimeDir, 'codex', 'config.toml'))).toBe(serializeCodexToml([]));
  });

  it('escapes literal keys, control characters, Windows paths, and nested array/table values', () => {
    const toml = serializeCodexToml([{ ...stdio, id: 'build.x "dev"' }, http], {
      model: 'test', 'x.y': [true, 2, { 'two words': ['tab\tline\n', '\x7f'] }],
    });
    expect(toml).toContain('"x.y" = [true, 2, { "two words" = ["tab\\tline\\n", "\\u007F"] }]');
    expect(toml).toContain('[mcp_servers."build.x \\"dev\\""]');
    expect(toml).toContain('command = "C:\\\\Program Files\\\\nodejs\\\\node.exe"');
    expect(toml).toContain('args = ["C:\\\\tools\\\\mcp server.js", "--label", "\\"团队\\""]');
    expect(toml).toContain('[mcp_servers.docs]');
    expect(toml).toContain('http_headers = { Authorization = "Bearer ${secret:GITHUB_TOKEN}" }');
    expect(() => serializeCodexToml([http, http])).toThrow('Duplicate');
    for (const value of [null, undefined, Infinity, '\ud800']) expect(() => serializeCodexToml([], { value })).toThrow(TypeError);
  });
});

describe('provider configuration', () => {
  it('recovers a dead compile lock immediately but leaves a live owner or new partial write alone', () => {
    const opts = { ...workspaceFixture(), provider: manifests[1]! };
    const file = join(opts.runtimeDir, '.agentdesk-compile.lock');
    const dead = 2147483647;
    expect(() => process.kill(dead, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    write(file, JSON.stringify({ pid: dead, createdAt: Date.now(), nonce: 'crashed' }));
    const start = Date.now();
    expect(compileWorkspaceConfig(opts).providerId).toBe('codex');
    expect(Date.now() - start).toBeLessThan(1000);
    expect(existsSync(file)).toBe(false);
    for (const value of ['', JSON.stringify({ pid: process.pid, createdAt: 1, nonce: 'live' })]) {
      write(file, value);
      expect(() => compileWorkspaceConfig(opts)).toThrow(/lock is busy/);
      expect(() => revokeWorkspaceConfig(opts.worktreePath, opts.runtimeDir)).toThrow(/lock is busy/);
      expect(read(file)).toBe(value);
    }
  });

  it.each(manifests)('compiles $id with its shipped manifest and a readable directory link', (provider) => {
    const opts = { ...workspaceFixture(), provider };
    const result = compileWorkspaceConfig(opts);
    const { rulesFile, skillsDir, mcpFormat } = provider.configTargets;
    const relativeSkill = skillsDir + '/review';
    const mount = join(opts.worktreePath, relativeSkill);
    expect(result).toMatchObject({ providerId: provider.id, runtimeDir: opts.runtimeDir, mountedSkillDirs: [relativeSkill] });
    expect(lstatSync(mount).isSymbolicLink()).toBe(true);
    expect(realpathSync(mount)).toBe(realpathSync(join(opts.projectDir, 'skills', 'review')));
    expect(read(join(mount, 'SKILL.md'))).toContain('Project skill');
    const rules = read(join(opts.worktreePath, rulesFile));
    expect(rules).toBe('<!-- Generated by AgentDesk -->\n\n# Global\nAlways run tests.\n\nProject override.\n\n# Review\nCheck the diff.\n\nProject brief.\n\nContract brief.\n');
    const local = { command, args, env: { GITHUB_TOKEN: token } };
    const remote = { url: http.url, headers: { Authorization: 'Bearer ' + token } };
    const { envOverrides } = result;
    switch (mcpFormat) {
      case 'antigravity-json':
        expect(result.generatedFiles).toEqual([rulesFile, '.agents/mcp_config.json']);
        expect(JSON.parse(read(join(opts.worktreePath, '.agents', 'mcp_config.json')))).toEqual({
          mcpServers: { github: local, docs: remote },
        });
        expect(envOverrides).toEqual({});
        break;
      case 'claude-json':
        expect(result.generatedFiles).toEqual([rulesFile, '.mcp.json']);
        expect(JSON.parse(read(join(opts.worktreePath, '.mcp.json')))).toEqual({
          mcpServers: { github: { type: 'stdio', ...local }, docs: { type: 'http', ...remote } },
        });
        expect(envOverrides).toEqual({});
        break;
      case 'codex-toml': {
        expect(result.generatedFiles).toEqual([rulesFile]);
        const path = join(opts.runtimeDir, 'codex', 'config.toml');
        expect(JSON.parse(envOverrides.CODEX_CONFIG!)).toEqual({
          mcp_servers: { github: local, docs: { url: remote.url, http_headers: remote.headers } },
        });
        const toml = read(path);
        expect(toml).toContain('[mcp_servers.github]\ncommand = "C:\\\\Program Files\\\\nodejs\\\\node.exe"');
        expect(toml).toContain('env = { GITHUB_TOKEN = "' + token + '" }');
        expect(toml).toContain('http_headers = { Authorization = "Bearer ' + token + '" }');
        break;
      }
      case 'gemini-json':
        expect(result.generatedFiles).toEqual([rulesFile, '.gemini/settings.json']);
        expect(JSON.parse(read(join(opts.worktreePath, '.gemini', 'settings.json')))).toEqual({
          mcpServers: { github: local, docs: { httpUrl: remote.url, headers: remote.headers } },
        });
        expect(envOverrides).toEqual({});
        break;
      case 'dsh-cordis-yaml': {
        expect(result.generatedFiles).toEqual([rulesFile]);
        const patch = join(opts.runtimeDir, 'dsh', 'cordis.patch.yml');
        expect(envOverrides).not.toHaveProperty('DSH_HOME');
        expect(result.extraArgs).toEqual(['--patch', patch]);
        expect(parseYaml(read(patch))).toEqual([
          { id: 'mcp-github', name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'github', transport: 'stdio', ...local } },
          { id: 'mcp-docs', name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'docs', transport: 'streamable-http', ...remote } },
        ]);
        break;
      }
      case 'muse-json': {
        expect(result.generatedFiles).toEqual([rulesFile]);
        const home = join(opts.runtimeDir, 'muse-config');
        const path = join(home, 'muse', 'settings.json');
        expect(envOverrides).toEqual({ XDG_CONFIG_HOME: home, MUSE_CONFIG_PATH: path });
        expect(JSON.parse(read(path))).toEqual({
          schema_version: 1, mcp_servers: { github: { transport: 'stdio', ...local }, docs: { transport: 'streamable_http', ...remote } },
        });
        break;
      }
    }
    expect(compileWorkspaceConfig(opts)).toEqual(result);
    expect(opts.library.mcpServers.get('github')).toEqual(stdio);
  });

  it('replaces stale links, removes deselected mounts, and protects existing files on recompile', () => {
    const opts = { ...workspaceFixture(), provider: manifests[0]! };
    const mount = join(opts.worktreePath, '.claude', 'skills', 'review');
    mkdirSync(join(opts.worktreePath, '.claude', 'skills'), { recursive: true });
    const stale = join(opts.globalDir, 'skills', 'review');
    symlinkSync(stale, mount, process.platform === 'win32' ? 'junction' : 'dir');
    compileWorkspaceConfig(opts);
    expect(read(join(stale, 'SKILL.md'))).toContain('Global skill');
    expect(read(join(mount, 'SKILL.md'))).toContain('Project skill');
    const roleProfile = { ...opts.roleProfile, skillIds: [] };
    expect(compileWorkspaceConfig({ ...opts, roleProfile }).mountedSkillDirs).toEqual([]);
    expect(existsSync(mount)).toBe(false);
    const mcp = join(opts.worktreePath, '.mcp.json');
    write(mcp, 'user settings');
    const rules = read(join(opts.worktreePath, 'CLAUDE.md'));
    expect(() => compileWorkspaceConfig({ ...opts, projectRulesMarkdown: 'updated' })).toThrow('user changes');
    expect(read(mcp)).toBe('user settings');
    expect(read(join(opts.worktreePath, 'CLAUDE.md'))).toBe(rules);
    expect(existsSync(mount)).toBe(false);
  });

  it('fails before projection on missing inputs, nested runtime directories, or unsafe link parents', () => {
    const opts = { ...workspaceFixture(), provider: manifests[1]! };
    expect(() => compileWorkspaceConfig({ ...opts, resolveSecret: () => undefined })).toThrow(AgentDeskError);
    expect(() => compileWorkspaceConfig({ ...opts, roleProfile: { ...opts.roleProfile, ruleIds: ['missing'] } })).toThrow('Unknown rule');
    expect(() => compileWorkspaceConfig({ ...opts, roleProfile: { ...opts.roleProfile, skillIds: ['../outside'] } })).toThrow('path component');
    expect(() => compileWorkspaceConfig({ ...opts, runtimeDir: join(opts.worktreePath, 'runtime') })).toThrow('outside the worktree');
    const kind = process.platform === 'win32' ? 'junction' : 'dir';
    const outside = join(opts.globalDir, 'other');
    mkdirSync(outside);
    symlinkSync(outside, join(opts.worktreePath, '.agents'), kind);
    expect(() => compileWorkspaceConfig(opts)).toThrow('parent');
    expect(existsSync(join(outside, 'skills'))).toBe(false);
    expect(existsSync(join(opts.worktreePath, 'AGENTS.md'))).toBe(false);
    const alias = join(opts.globalDir, 'alias');
    symlinkSync(opts.worktreePath, alias, kind);
    expect(() => compileWorkspaceConfig({ ...opts, runtimeDir: join(alias, 'runtime') })).toThrow('outside the worktree');
  });

  it('refuses to overwrite project-owned rules or replace an actual skill directory', () => {
    const opts = { ...workspaceFixture(), provider: manifests[0]! };
    write(join(opts.worktreePath, '.claude', 'skills', 'review', 'notes.txt'), 'local notes');
    expect(() => compileWorkspaceConfig(opts)).toThrow('occupied');
    expect(existsSync(join(opts.worktreePath, 'CLAUDE.md'))).toBe(false);
    write(join(opts.worktreePath, 'CLAUDE.md'), '# Existing rules\n');
    expect(() => compileWorkspaceConfig(opts)).toThrow('occupied');
    expect(read(join(opts.worktreePath, 'CLAUDE.md'))).toBe('# Existing rules\n');
  });

  it.each(manifests.slice(0, 3))('uses a prompt prefix for existing and index-only $id rules', (provider) => {
    const { root, repoPath } = gitFixture();
    const opts = {
      ...assetFixture(root), provider, worktreePath: repoPath, runtimeDir: join(root, 'runtime'), resolveSecret,
      projectRulesMarkdown: 'Project brief.', contractBriefMarkdown: 'Contract brief.',
    };
    const rules = provider.configTargets.rulesFile;
    const path = join(repoPath, rules);
    const original = '# Project rules\n';
    write(path, original);
    for (const mode of ['untracked', 'tracked', 'index-only']) {
      if (mode === 'tracked') git(repoPath, 'add', '--', rules);
      if (mode === 'index-only') unlinkSync(path);
      const result = compileWorkspaceConfig(opts);
      expect(result.generatedFiles).not.toContain(rules);
      expect(result.promptPrefix).toContain('Always run tests.');
      expect(result.promptPrefix).toContain('Project override.');
      expect(result.promptPrefix).toContain('Project brief.\n\nContract brief.');
      expect(read(join(opts.runtimeDir, 'agentdesk-instructions.md'))).toBe(result.promptPrefix);
      revokeWorkspaceConfig(repoPath, opts.runtimeDir);
      if (mode === 'index-only') expect(existsSync(path)).toBe(false);
      else expect(read(path)).toBe(original);
      if (mode !== 'untracked') expect(git(repoPath, 'show', ':' + rules)).toBe(original);
    }
  }, 15_000);

  it('revokes only receipt-owned, unchanged files and mounts, including on repeated cleanup', () => {
    const opts = { ...workspaceFixture(), provider: manifests[0]! };
    const { worktreePath, runtimeDir } = opts;
    const result = compileWorkspaceConfig(opts);
    const rules = join(worktreePath, 'CLAUDE.md');
    const mcp = join(worktreePath, '.mcp.json');
    const mount = join(worktreePath, result.mountedSkillDirs[0]!);
    write(rules, 'edited by user');
    write(join(worktreePath, 'source.ts'), 'untracked edits');
    revokeWorkspaceConfig(worktreePath, join(runtimeDir, 'missing'));
    expect(read(mcp)).toContain(token);
    expect(revokeWorkspaceConfig(worktreePath, runtimeDir)).toEqual(['CLAUDE.md']);
    expect(existsSync(mcp)).toBe(false);
    expect(lstatSync(mount, { throwIfNoEntry: false })).toBeUndefined();
    expect(read(join(opts.projectDir, 'skills', 'review', 'SKILL.md'))).toContain('Project skill');
    write(mcp, 'user settings');
    revokeWorkspaceConfig(worktreePath, runtimeDir);
    expect(read(mcp)).toBe('user settings');
    expect(read(rules)).toBe('edited by user');
    expect(read(join(worktreePath, 'source.ts'))).toBe('untracked edits');
  });

  it('retains a replaced skill link and edited MCP file without following or deleting them', () => {
    const opts = { ...workspaceFixture(), provider: manifests[0]! };
    const result = compileWorkspaceConfig(opts);
    const mount = join(opts.worktreePath, result.mountedSkillDirs[0]!);
    const mcp = join(opts.worktreePath, '.mcp.json');
    const other = join(opts.globalDir, 'skills', 'review');
    unlinkSync(mount);
    symlinkSync(other, mount, process.platform === 'win32' ? 'junction' : 'dir');
    write(mcp, 'changed settings');
    revokeWorkspaceConfig(opts.worktreePath, opts.runtimeDir);
    expect(read(mcp)).toBe('changed settings');
    expect(read(join(mount, 'SKILL.md'))).toContain('Global skill');
    expect(existsSync(join(opts.worktreePath, 'CLAUDE.md'))).toBe(false);
  });

  it('enforces private-project dispatch policy', () => {
    expect(() => assertProviderDataPolicy('private', 'training_allowed')).toThrow(PrivacyPolicyViolationError);
    expect(() => assertProviderDataPolicy('private', 'private')).not.toThrow();
    expect(() => assertProviderDataPolicy('training_allowed', 'training_allowed')).not.toThrow();
  });

  it('never follows a substituted parent during cleanup, even when the target has the original signature', () => {
    const { root, repoPath } = gitFixture();
    const opts = { ...assetFixture(root), provider: manifests[2]!, worktreePath: repoPath, runtimeDir: join(root, 'runtime'), resolveSecret };
    compileWorkspaceConfig(opts);
    const original = join(repoPath, '.gemini');
    const outside = join(root, 'moved');
    renameSync(original, outside);
    symlinkSync(outside, original, process.platform === 'win32' ? 'junction' : 'dir');
    revokeWorkspaceConfig(repoPath, opts.runtimeDir);
    expect(existsSync(join(outside, 'settings.json'))).toBe(true);
    expect(existsSync(join(repoPath, 'GEMINI.md'))).toBe(false);
  });

  it('still protects tracked MCP targets even when repository rules are present', () => {
    const { root, repoPath } = gitFixture();
    const opts = { ...assetFixture(root), provider: manifests[0]!, worktreePath: repoPath, runtimeDir: join(root, 'runtime'), resolveSecret };
    write(join(repoPath, 'CLAUDE.md'), 'repository rules');
    write(join(repoPath, '.mcp.json'), 'repository settings');
    git(repoPath, 'add', '--', 'CLAUDE.md', '.mcp.json');
    unlinkSync(join(repoPath, '.mcp.json'));
    expect(() => compileWorkspaceConfig(opts)).toThrow('Git already tracks');
    expect(git(repoPath, 'show', ':.mcp.json')).toBe('repository settings');
    expect(existsSync(join(repoPath, '.mcp.json'))).toBe(false);
  });

  it('leaves previously generated rules intact if the project starts tracking them', () => {
    const { root, repoPath } = gitFixture();
    const opts = { ...assetFixture(root), provider: manifests[0]!, worktreePath: repoPath, runtimeDir: join(root, 'runtime'), resolveSecret };
    compileWorkspaceConfig(opts);
    git(repoPath, 'add', '--', 'CLAUDE.md');
    const before = read(join(repoPath, 'CLAUDE.md'));
    expect(compileWorkspaceConfig({ ...opts, projectRulesMarkdown: 'changed' }).promptPrefix).toContain('changed');
    revokeWorkspaceConfig(repoPath, opts.runtimeDir);
    expect(read(join(repoPath, 'CLAUDE.md'))).toBe(before);
    expect(git(repoPath, 'show', ':CLAUDE.md')).toBe(before);
  });
});

it('keeps every shipped provider worktree completely clean throughout provisioning and teardown', async () => {
  const { root, repoPath, worktreeRoot } = gitFixture();
  const { library, roleProfile, projectDir } = assetFixture(root);
  const exclude = resolve(repoPath, git(repoPath, 'rev-parse', '--git-path', 'info/exclude').trimEnd());
  write(exclude, '# User entries\n/local-only.txt\n');
  const manager = new WorktreeManager();
  const worktrees = await Promise.all(manifests.map(async (provider) => {
    const { worktree } = await manager.createWorktree({ repoPath, worktreeRoot, taskId: provider.id });
    const result = compileWorkspaceConfig({
      provider, worktreePath: worktree.path, runtimeDir: join(root, 'runtime', provider.id), roleProfile, library, resolveSecret,
    });
    await manager.registerPrivateExcludes(worktree.path, [...result.generatedFiles, ...result.mountedSkillDirs], provider.id);
    return { worktree, result };
  }));
  for (const { worktree, result } of worktrees) {
    expect(git(worktree.path, 'status', '--porcelain')).toBe('');
    expect(await manager.getDiff(worktree.path)).toEqual({ files: [], patch: '', isClean: true });
    for (const path of [...result.generatedFiles, ...result.mountedSkillDirs]) {
      expect(git(worktree.path, 'check-ignore', '--', path).trimEnd()).toBe(path);
    }
    expect(read(join(worktree.path, '.gitignore'))).toBe('# Project excludes\n');
    expect(revokeWorkspaceConfig(worktree.path, result.runtimeDir)).toEqual([]);
    await manager.unregisterPrivateExcludes(worktree.path, result.providerId);
    for (const path of [...result.generatedFiles, ...result.mountedSkillDirs]) {
      expect(lstatSync(join(worktree.path, path), { throwIfNoEntry: false })).toBeUndefined();
    }
    expect(git(worktree.path, 'status', '--porcelain')).toBe('');
    await manager.removeWorktree(worktree, { markerId: result.providerId, deleteBranch: true });
    expect(read(join(projectDir, 'skills', 'review', 'SKILL.md'))).toContain('Project skill');
  }
  expect(read(exclude)).toBe('# User entries\n/local-only.txt\n');
  expect(git(repoPath, 'status', '--porcelain')).toBe('');
  expect(await manager.listWorktrees(repoPath)).toHaveLength(1);
}, 60_000);
