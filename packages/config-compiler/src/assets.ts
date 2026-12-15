import { lstatSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  AgentDeskError, DEPARTMENT_PACKS, parseMcpImport, McpAssetSchema, McpServerConfigSchema, RoleProfileSchema, RuleAssetSchema, SkillAssetSchema,
  type McpServerConfig, type RoleProfile, type RuleAsset, type SkillAsset,
} from '@agentdesk/shared';
import { isMissing, writePrivateFile } from './files.js';
import { validateComponent } from './projection.js';

export interface AssetLibrary {
  readonly rules: ReadonlyMap<string, RuleAsset>;
  readonly skills: ReadonlyMap<string, SkillAsset>;
  readonly mcpServers: ReadonlyMap<string, McpServerConfig>;
  readonly profiles: ReadonlyMap<string, RoleProfile>;
  readonly globalRuleIds: readonly string[];
}

export type WritableAssetGroup = 'rules' | 'mcps' | 'profiles';

// Front matter and JSON can name an asset independently of the filename.
function assetPath(root: string, group: WritableAssetGroup, id: string, create: boolean, createOnly = false) {
  try { validateComponent(id); }
  catch { throw new AgentDeskError('INVALID_INPUT', 'Invalid asset ID'); }
  const dir = resolve(root, group);
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new AgentDeskError('INVALID_STATE', 'Invalid asset directory');
  const extension = group === 'rules' ? '.md' : '.json';
  for (const entry of entries(dir)) {
    if (!entry.isFile() || !entry.name.endsWith(extension)) continue;
    const path = join(dir, entry.name);
    const asset = group === 'rules' ? markdown(path, basename(path, extension))
      : group === 'mcps' ? jsonAsset(path, McpServerConfigSchema) : jsonAsset(path, RoleProfileSchema);
    if (createOnly && typeof asset.id === 'string' && asset.id.toLowerCase() === id.toLowerCase()) {
      throw new AgentDeskError('INVALID_STATE', '资产 ID 已存在，请使用编辑功能');
    }
    if (asset.id === id) return path;
  }
  if (!create) throw new AgentDeskError('NOT_FOUND', 'Asset not found');
  const path = join(dir, id + extension);
  if (lstatSync(path, { throwIfNoEntry: false })) throw new AgentDeskError('INVALID_STATE', 'Asset path occupied');
  return path;
}

export function saveAsset(root: string, group: WritableAssetGroup, id: string, input: unknown, createOnly = false) {
  const schema = { rules: RuleAssetSchema, mcps: McpAssetSchema, profiles: RoleProfileSchema }[group];
  const asset = schema.parse(input);
  if (asset.id !== id) throw new AgentDeskError('INVALID_INPUT', 'Asset ID mismatch');
  const content = 'content' in asset
    ? '---\n' + JSON.stringify({ id, name: asset.name }) + '\n---\n' + asset.content
    : JSON.stringify(asset, null, 2) + '\n';
  writePrivateFile(assetPath(root, group, id, true, createOnly), content);
  return asset;
}

export function installDepartment(globalDir: string, departmentId: string) {
  const pack = DEPARTMENT_PACKS.find(item => item.id === departmentId);
  if (!pack) throw new AgentDeskError('NOT_FOUND', '未知部门包');
  const library = loadAssetLibrary({ globalDir });
  const rule = library.rules.get(pack.rule.id) ?? pack.rule;
  if (!library.rules.has(rule.id)) saveAsset(globalDir, 'rules', rule.id, rule, true);
  const servers = pack.mcps.map(config => {
    const existing = library.mcpServers.get(config.id)
      ?? [...library.mcpServers.values()].find(server => server.id.toLowerCase() === config.id);
    if (existing) return existing;
    saveAsset(globalDir, 'mcps', config.id, config, true);
    return config;
  });
  const profile = library.profiles.get(pack.profile.id) ?? { ...pack.profile, mcpServerIds: servers.map(server => server.id) };
  if (!library.profiles.has(profile.id)) saveAsset(globalDir, 'profiles', profile.id, profile, true);
  // Legacy configurations may contain actual credentials. Return only portable, redacted values.
  const mcps = servers.flatMap(server => {
    try { return [parseMcpImport(server.id, server).config]; }
    catch { return []; }
  });
  return { departmentId, rule, mcps, profile };
}

export function deleteAsset(root: string, group: WritableAssetGroup, id: string) {
  unlinkSync(assetPath(root, group, id, false));
}

function entries(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'));
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

function markdown(path: string, defaultId: string) {
  const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  let content = text;
  let meta: Record<string, unknown> = {};
  if (/^---\r?\n/.test(text)) {
    const match = /^---\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(text);
    if (!match) throw new Error('Unclosed Markdown front matter in ' + path);
    const value: unknown = parseYaml(match[1]!);
    if (value !== null && (typeof value !== 'object' || Array.isArray(value))) throw new Error('Invalid front matter in ' + path);
    meta = (value ?? {}) as Record<string, unknown>;
    content = text.slice(match[0].length);
  }
  return { id: meta.id ?? defaultId, name: meta.name ?? /^#\s+(.+)$/m.exec(content)?.[1]?.trim() ?? defaultId, content };
}

function jsonAsset<T>(path: string, schema: { parse(value: unknown): T }): T {
  const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  try {
    return schema.parse(JSON.parse(raw));
  } catch {
    // JSON parser diagnostics may quote credentials from malformed input.
    throw new Error('Invalid JSON asset: ' + path);
  }
}

function loadGroup<T extends { id: string }>(
  target: Map<string, T>, dir: string, extension: string | undefined, load: (path: string) => T,
) {
  const local = new Set<string>();
  for (const entry of entries(dir)) {
    if (extension ? !entry.isFile() || !entry.name.endsWith(extension) : !entry.isDirectory()) continue;
    const asset = load(join(dir, entry.name));
    if (local.has(asset.id)) throw new Error(`Duplicate asset ID ${asset.id} in ${dir}`);
    local.add(asset.id);
    target.set(asset.id, asset);
  }
  return [...local];
}

export function loadAssetLibrary(opts: { globalDir: string; projectDir?: string }): AssetLibrary {
  const rules = new Map<string, RuleAsset>();
  const skills = new Map<string, SkillAsset>();
  const mcpServers = new Map<string, McpServerConfig>();
  const profiles = new Map<string, RoleProfile>();
  const globalRuleIds: string[] = [];
  for (const [layer, directory] of [opts.globalDir, opts.projectDir].entries()) {
    if (directory === undefined) continue;
    const dir = resolve(directory);
    const ids = loadGroup(rules, join(dir, 'rules'), '.md', (path) => RuleAssetSchema.parse(markdown(path, basename(path, '.md'))));
    // Department instructions only apply when the task selects their profile.
    if (layer === 0) globalRuleIds.push(...ids.filter(id => !DEPARTMENT_PACKS.some(pack => pack.rule.id === id)));
    loadGroup(skills, join(dir, 'skills'), undefined, (sourceDir) => {
      const { id, name } = markdown(join(sourceDir, 'SKILL.md'), basename(sourceDir));
      return SkillAssetSchema.parse({ id, name, sourceDir });
    });
    loadGroup(mcpServers, join(dir, 'mcps'), '.json', (path) => jsonAsset(path, McpServerConfigSchema));
    loadGroup(profiles, join(dir, 'profiles'), '.json', (path) => jsonAsset(path, RoleProfileSchema));
  }
  return { rules, skills, mcpServers, profiles, globalRuleIds };
}
