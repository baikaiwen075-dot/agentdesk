import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { describe, expect, it } from 'vitest';
import {
  AgentDeskError, PrivacyPolicyViolationError, ProviderManifestSchema, type McpServerConfig,
} from '@agentdesk/shared';
import { WorktreeManager } from '@agentdesk/git-worktree';
import { git, gitFixture, temporaryDirectory, write } from '../../../git-worktree/src/__tests__/git-fixture.js';
import {
  assertProviderDataPolicy, compileWorkspaceConfig, loadAssetLibrary, resolveSecretTemplates, SecretStore, serializeCodexToml,
} from '../index.js';

const providerIds = ['claude-code', 'codex', 'gemini-cli', 'deepseek-harness', 'muse-code', 'antigravity-cli'];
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
        expect(envOverrides).toEqual({ CODEX_CONFIG: path });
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
        const home = join(opts.runtimeDir, 'dsh-home');
        expect(envOverrides).toEqual({ DSH_HOME: home });
        expect(parseYaml(read(join(home, 'cordis.patch.yml')))).toEqual([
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
    expect(() => compileWorkspaceConfig(opts)).toThrow('user changes');
    expect(read(join(opts.worktreePath, 'CLAUDE.md'))).toBe('# Existing rules\n');
  });

  it('enforces private-project dispatch policy', () => {
    expect(() => assertProviderDataPolicy('private', 'training_allowed')).toThrow(PrivacyPolicyViolationError);
    expect(() => assertProviderDataPolicy('private', 'private')).not.toThrow();
    expect(() => assertProviderDataPolicy('training_allowed', 'training_allowed')).not.toThrow();
  });

  it('leaves previously generated rules intact if the project starts tracking them', () => {
    const { root, repoPath } = gitFixture();
    const opts = { ...assetFixture(root), provider: manifests[0]!, worktreePath: repoPath, runtimeDir: join(root, 'runtime'), resolveSecret };
    compileWorkspaceConfig(opts);
    git(repoPath, 'add', '--', 'CLAUDE.md');
    const before = read(join(repoPath, 'CLAUDE.md'));
    expect(() => compileWorkspaceConfig({ ...opts, projectRulesMarkdown: 'changed' })).toThrow('Git already tracks');
    expect(read(join(repoPath, 'CLAUDE.md'))).toBe(before);
    expect(git(repoPath, 'show', ':CLAUDE.md')).toBe(before);
  });
});

it('keeps all six real worktrees completely clean throughout provisioning and teardown', async () => {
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
    await manager.removeWorktree(worktree, { markerId: result.providerId, deleteBranch: true });
    expect(read(join(projectDir, 'skills', 'review', 'SKILL.md'))).toContain('Project skill');
  }
  expect(read(exclude)).toBe('# User entries\n/local-only.txt\n');
  expect(git(repoPath, 'status', '--porcelain')).toBe('');
  expect(await manager.listWorktrees(repoPath)).toHaveLength(1);
}, 60_000);
