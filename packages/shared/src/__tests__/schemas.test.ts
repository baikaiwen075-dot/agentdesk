import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  AgentDeskError, AgentEventKindSchema, AgentEventSchema, ApprovalRecordSchema, BillingModeSchema,
  DataPolicySchema, DEFAULT_DAEMON_PORT, DEFAULT_RELAY_PORT, DEFAULT_WORKTREE_ROOT_NAME,
  IntegrationTierSchema, McpServerConfigSchema, NodeDescriptorSchema, PermissionActionTypeSchema,
  PermissionDecisionSchema, PermissionDeniedError, PermissionRequestSchema, PlanSpecSchema,
  PrivacyPolicyViolationError, ProjectSchema, PROTOCOL_VERSION, ProviderManifestSchema,
  ProviderUnavailableError, RelayMessageSchema, RiskLevelSchema, RoleProfileSchema, RuleAssetSchema,
  ScopeConflictError, ScopeConflictSchema, SessionRecordSchema, SharedContractSchema, SkillAssetSchema,
  StoredTaskSchema, SubTaskSpecSchema, TaskRecordSchema, TaskStatusSchema, TokenUsageSchema, UsageRecordSchema,
  WorktreeError, WorktreeHookConfigSchema, assertDataPolicyCompatible,
  type AgentEvent, type AgentEventKind, type NodeDescriptor, type ProviderManifest, type RelayMessage,
} from '../index.js';

const now = '2026-12-11T12:00:00+08:00';
const provider = {
  id: 'another-agent', displayName: 'Another Agent', tier: 'L1',
  acp: { transport: 'stdio', command: 'another-agent', args: ['--acp'] },
  headless: null,
  configTargets: { rulesFile: 'AGENTS.md', skillsDir: '.agents/skills', mcpFormat: 'codex-toml' },
  defaults: { billingMode: 'api', dataPolicy: 'private', pricingPer1MTokens: { inputUsd: 0, outputUsd: 1.5 } },
} satisfies ProviderManifest;

const context = { taskId: 'task-1', sessionId: 'session-1', timestamp: now };
const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 10 };
const request = {
  ...context, id: 'req-1', action: 'write_file', risk: 'medium', description: '更新 README.md',
} as const;
const decision = { requestId: request.id, decision: 'allow', decidedBy: 'operator', decidedAt: now } as const;
const contract = { id: 'api', paths: ['src/api.ts'], description: 'Keep the exported signature stable' };
const conflict = { path: 'src/api.ts', subtaskIds: ['api', 'client'] };
const subtask = { id: 'api', title: 'Define API', prompt: 'Write the contract', writeScope: ['src/api.ts'] };
const plan = {
  id: 'plan-1', projectId: 'project-1', objective: 'Ship the client',
  subtasks: [{ ...subtask, id: 'client', dependsOn: ['api'] }, subtask],
  sharedContracts: [contract], scopeConflicts: [conflict],
};
const stdio = {
  id: 'formatter', transport: 'stdio', command: 'node', args: ['format files.mjs'],
  env: { API_KEY: '${secret:FORMAT_KEY}', LANG: 'en_US.UTF-8' },
};
const http = {
  id: 'docs', transport: 'streamable_http', url: 'https://example.org/mcp',
  headers: { Authorization: 'Bearer ${secret:DOCS_KEY}' },
};
const policy = { low: 'allow', medium: 'ask', high: 'deny' };
const role = { id: 'review', name: 'Reviewer', ruleIds: ['rules'], permissionPolicy: policy };
const hooks = { setup: [{ command: 'node', args: ['scripts/project setup.mjs'] }], cleanup: [] };
const project = {
  id: 'project-1', name: 'Sample', repoPath: 'D:\\work\\示例', defaultBranch: 'main',
  dataPolicy: 'private', worktreeRoot: 'D:\\ad-wt', hooks, createdAt: now,
};
const task = {
  id: context.taskId, projectId: project.id, title: 'Review', prompt: 'Review the changes',
  providerId: 'codex', status: 'queued', createdAt: now, updatedAt: now,
};
const session = {
  id: context.sessionId, taskId: task.id, providerId: 'codex', nodeId: 'local-win',
  worktreePath: 'D:\\ad-wt\\sample\\1', startedAt: now,
};
const usageRecord = {
  id: 'usage-1', taskId: task.id, sessionId: session.id, providerId: 'codex',
  billingMode: 'api', usage, estimatedCostUsd: 0.002, recordedAt: now,
};
const localNode = {
  id: 'local-win', os: 'win32', arch: 'x64', capabilities: ['daemon', 'worker'],
  status: 'online', lastHeartbeatAt: now,
} satisfies NodeDescriptor;

const rule = { id: 'rules', name: 'Review rules', content: '# Review\r\n保留换行。\r\n' };
const skill = { id: 'lint', name: 'Linting', sourceDir: '/opt/agentdesk/skills/lint' };

interface ObjectCase {
  name: string;
  schema: { parse(value: unknown): unknown; safeParse(value: unknown): { success: boolean } };
  valid: object;
  invalid: object;
}

const objects: ObjectCase[] = [
  { name: 'ProviderManifest', schema: ProviderManifestSchema, valid: provider, invalid: { ...provider, tier: 'ACP' } },
  { name: 'TokenUsage', schema: TokenUsageSchema, valid: usage, invalid: { ...usage, inputTokens: -1 } },
  { name: 'PermissionRequest', schema: PermissionRequestSchema, valid: request, invalid: { ...request, sessionId: '' } },
  { name: 'PermissionDecision', schema: PermissionDecisionSchema, valid: decision, invalid: { ...decision, decision: 'maybe' } },
  { name: 'SubTaskSpec', schema: SubTaskSpecSchema, valid: subtask, invalid: { ...subtask, writeScope: '../project' } },
  { name: 'SharedContract', schema: SharedContractSchema, valid: contract, invalid: { ...contract, paths: [] } },
  { name: 'ScopeConflict', schema: ScopeConflictSchema, valid: conflict, invalid: { ...conflict, subtaskIds: ['api', 'api'] } },
  { name: 'PlanSpec', schema: PlanSpecSchema, valid: plan, invalid: { ...plan, subtasks: [] } },
  { name: 'McpServerConfig/stdio', schema: McpServerConfigSchema, valid: stdio, invalid: { ...stdio, url: http.url } },
  { name: 'McpServerConfig/HTTP', schema: McpServerConfigSchema, valid: http, invalid: { ...http, command: 'node' } },
  { name: 'RuleAsset', schema: RuleAssetSchema, valid: rule, invalid: { ...rule, content: ' \n' } },
  { name: 'SkillAsset', schema: SkillAssetSchema, valid: skill, invalid: { ...skill, sourceDir: '' } },
  { name: 'RoleProfile', schema: RoleProfileSchema, valid: role, invalid: { ...role, permissionPolicy: { low: 'allow' } } },
  { name: 'WorktreeHookConfig', schema: WorktreeHookConfigSchema, valid: hooks, invalid: { setup: ['pnpm build'] } },
  { name: 'Project', schema: ProjectSchema, valid: project, invalid: { ...project, dataPolicy: 'unspecified' } },
  { name: 'TaskRecord', schema: TaskRecordSchema, valid: task, invalid: { ...task, status: 'unknown' } },
  { name: 'SessionRecord', schema: SessionRecordSchema, valid: session, invalid: { ...session, startedAt: 'tomorrow' } },
  { name: 'ApprovalRecord', schema: ApprovalRecordSchema, valid: { request, decision },
    invalid: { request, decision: { ...decision, requestId: 'req-2' } } },
  { name: 'UsageRecord', schema: UsageRecordSchema, valid: usageRecord, invalid: { ...usageRecord, estimatedCostUsd: -1 } },
  { name: 'NodeDescriptor', schema: NodeDescriptorSchema, valid: localNode, invalid: { ...localNode, os: 'linux' } },
];

it('keeps automation optional, validates limits and preserves ordered fallbacks across relay frames', () => {
  const base = { ...task, writeScope: [], nodeId: 'local-win' };
  const settings = { autoReviewLoop: false, autoReviewMaxRounds: 5, fallbackProviderIds: ['codex', 'claude-code'] };
  expect(ProjectSchema.parse(project)).not.toHaveProperty('autoReviewLoop');
  expect(ProjectSchema.parse({ ...project, ...settings })).toMatchObject(settings);
  const stored = StoredTaskSchema.parse({ ...base, ...settings, raceId: 'race', autoReviewRound: 0 });
  expect(RelayMessageSchema.parse({ type: 'task_updated', version: PROTOCOL_VERSION, task: stored }))
    .toMatchObject({ task: { ...settings, raceId: 'race', autoReviewRound: 0 } });
  expect(StoredTaskSchema.parse({ ...base, fallbackProviderIds: [] }).fallbackProviderIds).toEqual([]);
  for (const invalid of [{ autoReviewLoop: 1 }, { autoReviewMaxRounds: 6 }, { autoReviewMaxRounds: 0 },
    { autoReviewMaxRounds: 1.5 }, { fallbackProviderIds: ['same', 'same'] }, { fallbackProviderIds: ['Bad ID'] }]) {
    expect(ProjectSchema.safeParse({ ...project, ...invalid }).success).toBe(false);
    expect(StoredTaskSchema.safeParse({ ...base, ...invalid }).success).toBe(false);
  }
  expect(StoredTaskSchema.safeParse({ ...base, raceId: ' ' }).success).toBe(false);
  expect(StoredTaskSchema.safeParse({ ...base, autoReviewRound: -1 }).success).toBe(false);
});

describe.each(objects)('$name', ({ schema, valid, invalid }) => {
  it('parses a valid record', () => { expect(schema.parse(valid)).toMatchObject(valid); });
  it('rejects invalid fields', () => { expect(schema.safeParse(invalid).success).toBe(false); });
  it('rejects unknown fields', () => {
    expect(schema.safeParse({ ...valid, unexpected: true }).success).toBe(false);
  });
});

describe('vocabulary', () => {
  it.each([
    ['integration tier', IntegrationTierSchema, 'L1'],
    ['billing mode', BillingModeSchema, 'api'],
    ['data policy', DataPolicySchema, 'training_allowed'],
    ['task status', TaskStatusSchema, 'awaiting_approval'],
    ['risk', RiskLevelSchema, 'high'],
    ['action', PermissionActionTypeSchema, 'run_command'],
    ['event kind', AgentEventKindSchema, 'diagnostic'],
  ] as const)('validates %s', (_name, schema, valid) => {
    expect(schema.parse(valid)).toBe(valid);
    expect(schema.safeParse('unknown').success).toBe(false);
  });
  it('exports the daemon, relay, worktree, and protocol defaults', () => {
    expect([DEFAULT_DAEMON_PORT, DEFAULT_RELAY_PORT, DEFAULT_WORKTREE_ROOT_NAME, PROTOCOL_VERSION])
      .toEqual([4789, 4790, 'ad-wt', '0.1.0']);
  });
});

describe('provider contracts', () => {
  it.each([
    '../AGENTS.md', '/opt/rules', 'C:/rules', 'C:rules', '\\\\host\\share',
    'x/../rules', '.. /rules', '.GiT/config', 'rules/*.md',
  ])(
    'rejects a non-worktree config target %s', (path) => {
      for (const key of ['rulesFile', 'skillsDir']) {
        const configTargets = { ...provider.configTargets, [key]: path };
        expect(ProviderManifestSchema.safeParse({ ...provider, configTargets }).success).toBe(false);
      }
    },
  );
  it.each([
    { id: 'not a slug' },
    { acp: { ...provider.acp, transport: 'http' } },
    { acp: { ...provider.acp, shell: true } },
    { headless: 'another-agent --print' },
    { probe: { command: 'probe', args: [1] } },
    { configTargets: { ...provider.configTargets, mcpFormat: 'unknown' } },
    { defaults: { ...provider.defaults, pricingPer1MTokens: { inputUsd: -1, outputUsd: 1 } } },
    { defaults: { ...provider.defaults, pricingPer1MTokens: { inputUsd: 0 } } },
    { defaults: { ...provider.defaults, dataPolicy: 'public' } },
  ])('rejects malformed provider settings %#', (changes) => {
    expect(ProviderManifestSchema.safeParse({ ...provider, ...changes }).success).toBe(false);
  });
});

const events = {
  status: { ...context, kind: 'status', status: 'running' },
  message: { ...context, kind: 'message', text: 'first line\r\n第二行' },
  tool_call: { ...context, kind: 'tool_call', callId: 'call-1', name: 'format', input: { paths: ['src/a.ts'] } },
  tool_result: { ...context, kind: 'tool_result', callId: 'call-1', output: null, isError: false },
  usage: { ...context, kind: 'usage', usage },
  permission_request: { ...request, kind: 'permission_request' },
  diagnostic: { ...context, kind: 'diagnostic', level: 'warning', message: 'plain stderr\r\n第二行' },
} satisfies Record<AgentEventKind, AgentEvent>;
describe('agent events', () => {
  it.each(Object.entries(events))('validates the %s payload and its context', (kind, event) => {
    expect(AgentEventSchema.parse(event)).toEqual(event);
    expect(AgentEventSchema.safeParse({ ...context, kind }).success).toBe(false);
    expect(AgentEventSchema.safeParse({ ...event, unexpected: true }).success).toBe(false);
    expect(AgentEventSchema.safeParse({ ...event, taskId: '' }).success).toBe(false);
  });
  it('rejects unknown kinds and mismatched payloads', () => {
    expect(AgentEventSchema.safeParse({ ...events.message, kind: 'stderr' }).success).toBe(false);
    expect(AgentEventSchema.safeParse({ ...events.message, kind: 'status' }).success).toBe(false);
    expect(AgentEventSchema.safeParse({ ...events.tool_call, input: { value: undefined } }).success).toBe(false);
  });
  it.each([-1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])('rejects token count %s', (n) => {
    expect(TokenUsageSchema.safeParse({ ...usage, outputTokens: n }).success).toBe(false);
  });
});

describe('plans', () => {
  it('resolves dependencies in any order and accepts read-only subtasks', () => {
    const result = PlanSpecSchema.parse({
      ...plan, subtasks: [
        { ...subtask, id: 'review', dependsOn: ['api', 'client'], writeScope: [] },
        ...plan.subtasks,
      ],
    });
    expect(result.subtasks.map((item) => item.dependsOn)).toEqual([['api', 'client'], ['api'], []]);
  });
  it.each([
    { subtasks: [subtask, subtask] },
    { subtasks: [{ ...subtask, dependsOn: ['missing'] }] },
    { subtasks: [{ ...subtask, dependsOn: ['api'] }] },
    { subtasks: [{ ...subtask, dependsOn: ['client'] }, { ...subtask, id: 'client', dependsOn: ['api'] }] },
    { subtasks: [subtask, { ...subtask, id: 'client', dependsOn: ['api', 'api'] }] },
    { sharedContracts: [contract, contract] },
    { scopeConflicts: [{ ...conflict, subtaskIds: ['api', 'missing'] }] },
  ])('rejects an inconsistent plan %#', (changes) => {
    expect(PlanSpecSchema.safeParse({ ...plan, scopeConflicts: [], ...changes }).success).toBe(false);
  });
});

describe('asset and permission boundaries', () => {
  it('preserves secret references, Unicode rules, and arguments containing spaces', () => {
    expect(McpServerConfigSchema.parse(stdio)).toEqual(stdio);
    expect(McpServerConfigSchema.parse(http)).toEqual(http);
    expect(RuleAssetSchema.parse(rule).content).toBe(rule.content);
    expect(WorktreeHookConfigSchema.parse(hooks)).toEqual(hooks);
  });
  it.each([
    { ...stdio, env: undefined },
    { ...stdio, env: { 'BAD KEY': 'ok' } },
    { ...stdio, env: { KEY: '${secret:}' } },
    { ...stdio, env: { KEY: '${secret:KEY' } },
    { ...stdio, env: { KEY: '${HOME}' } },
    { ...stdio, env: { KEY: 123 } },
    { ...stdio, transport: 'sse' },
    { ...http, url: 'file:///etc/config' },
    { ...http, headers: { Authorization: 'Bearer ${KEY}' } },
  ])('rejects malformed MCP configuration %#', (value) => {
    expect(McpServerConfigSchema.safeParse(value).success).toBe(false);
  });
  it('requires an explicit policy for each risk level and unique asset references', () => {
    expect(RoleProfileSchema.parse(role).permissionPolicy).toEqual(policy);
    for (const permissionPolicy of [undefined, { ...policy, high: 'sometimes' }, { ...policy, emergency: 'allow' }]) {
      expect(RoleProfileSchema.safeParse({ ...role, permissionPolicy }).success).toBe(false);
    }
    expect(RoleProfileSchema.safeParse({ ...role, ruleIds: ['rules', 'rules'] }).success).toBe(false);
  });
  it('checks the action, risk, description, and time on a permission request', () => {
    for (const changes of [{ action: 'unknown' }, { risk: 'critical' }, { description: '' }, { timestamp: 'yesterday' }]) {
      expect(PermissionRequestSchema.safeParse({ ...request, ...changes }).success).toBe(false);
    }
    expect(ApprovalRecordSchema.parse({ request })).toEqual({ request });
    expect(ApprovalRecordSchema.parse({ request, decision: { ...decision, decision: 'deny' } }).decision?.decision)
      .toBe('deny');
  });
});

const version = PROTOCOL_VERSION;
const relay = {
  auth: { version, type: 'auth', nodeId: 'local-win', token: 'test-token' },
  heartbeat: { version, type: 'heartbeat', node: localNode },
  rpc_request: { version, type: 'rpc_request', requestId: 'rpc-1', method: 'task.list', params: { limit: 10 } },
  rpc_response: { version, type: 'rpc_response', requestId: 'rpc-1', response: { result: [true, null, 'ok'] } },
  event_push: { version, type: 'event_push', event: events.usage },
  task_updated: { version, type: 'task_updated', task: {
    id: 't', projectId: 'p', title: 'Task', prompt: 'Work', status: 'running', nodeId: 'local-win',
    writeScope: [], dependsOnTaskIds: [], createdAt: now, updatedAt: now,
  } },
  approval_request: { version, type: 'approval_request', request },
  approval_decision: { version, type: 'approval_decision', decision },
} satisfies Record<RelayMessage['type'], RelayMessage>;

describe('relay protocol', () => {
  it.each(Object.entries(relay))('round-trips %s and requires its version and payload', (type, message) => {
    expect(RelayMessageSchema.parse(JSON.parse(JSON.stringify(message)))).toEqual(message);
    expect(RelayMessageSchema.safeParse({ version, type }).success).toBe(false);
    expect(RelayMessageSchema.safeParse({ ...message, version: '0.2.0' }).success).toBe(false);
    expect(RelayMessageSchema.safeParse({ ...message, extra: true }).success).toBe(false);
  });
  it('supports the Ubuntu worker, PWA authentication, and RPC errors', () => {
    const node = { ...localNode, id: 'oci-phoenix', os: 'linux', arch: 'arm64', capabilities: ['relay', 'worker'] };
    const response = { error: { code: -32601, message: 'Unknown method' } };
    expect(NodeDescriptorSchema.parse(node)).toEqual(node);
    expect(RelayMessageSchema.parse({ ...relay.heartbeat, node })).toMatchObject({ node });
    expect(RelayMessageSchema.parse({ type: 'auth', version, token: 'mobile-test-token' })).toMatchObject({ type: 'auth' });
    expect(RelayMessageSchema.parse({ ...relay.rpc_response, response })).toMatchObject({ response });
    expect(RelayMessageSchema.parse({ ...relay.rpc_response, response: { result: null } })).toMatchObject({ response: { result: null } });
  });
  it.each([
    { ...relay.auth, type: 'unknown' },
    { ...relay.auth, token: ' ' },
    { ...relay.heartbeat, node: { ...localNode, lastHeartbeatAt: '12:00' } },
    { ...relay.rpc_request, params: 'unexpected' },
    { ...relay.rpc_request, params: [Infinity] },
    { ...relay.rpc_response, response: {} },
    { ...relay.rpc_response, response: { result: undefined } },
    { ...relay.rpc_response, response: { result: 'ok', error: { code: 1, message: 'failed' } } },
    { ...relay.event_push, event: { ...events.usage, usage: { inputTokens: -5 } } },
    { ...relay.approval_request, request: decision },
    { ...relay.approval_decision, decision: request },
  ])('rejects an invalid relay envelope %#', (message) => {
    expect(RelayMessageSchema.safeParse(message).success).toBe(false);
  });
});

const providerDir = new URL('../../../../providers/', import.meta.url);
const files = readdirSync(providerDir, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.yaml')).map((entry) => entry.name).sort();

function readManifest(filename: string): ProviderManifest {
  const data: unknown = parseYaml(readFileSync(new URL(filename, providerDir), 'utf8'));
  return ProviderManifestSchema.parse(data);
}

describe('shipped YAML manifests', () => {
  it.each(files)('validates %s and matches its filename to the provider ID', (file) => {
    expect(readManifest(file).id + '.yaml').toBe(file);
  });
  it('assigns a unique ID to every manifest', () => {
    const ids = files.map((file) => readManifest(file).id);
    expect(new Set(ids).size).toBe(ids.length);
  });
  it.each([
    ['antigravity-cli', 'agy', ['acp'], undefined, 'AGENTS.md', '.agents/skills', 'antigravity-json'],
    ['claude-code', 'claude-agent-acp', [], '@agentclientprotocol/claude-agent-acp', 'CLAUDE.md', '.claude/skills', 'claude-json'],
    ['codex', 'codex-acp', [], '@agentclientprotocol/codex-acp', 'AGENTS.md', '.agents/skills', 'codex-toml'],
    ['gemini-cli', 'gemini', ['--acp'], undefined, 'GEMINI.md', '.agents/skills', 'gemini-json'],
    ['deepseek-harness', 'dsh', ['--profile', 'acp'], undefined, 'AGENTS.md', '.agents/skills', 'dsh-cordis-yaml'],
    ['muse-code', 'muse-code-acp', [], '@bex-co/muse-code-acp', 'AGENTS.md', '.agents/skills', 'muse-json'],
    ['codebuddy', 'codebuddy', ['--acp'], '@tencent-ai/codebuddy-code', 'AGENTS.md', '.agents/skills', 'claude-json'],
  ] as const)('ships the L1 adapter and configuration targets for %s', (id, command, args, npmPackage, rulesFile, skillsDir, mcpFormat) => {
    const manifest = readManifest(id + '.yaml');
    expect(manifest.tier).toBe('L1');
    expect(manifest.acp).toMatchObject({ command, args, transport: 'stdio' });
    expect(manifest.acp.npmPackage).toBe(npmPackage);
    expect(manifest.configTargets).toEqual({ rulesFile, skillsDir, mcpFormat });
  });
  it('applies the Muse account override before checking a private project', () => {
    const { dataPolicy } = readManifest('muse-code.yaml').defaults;
    expect(dataPolicy).toBe('private');
    expect(() => assertDataPolicyCompatible('private', dataPolicy)).not.toThrow();
    expect(() => assertDataPolicyCompatible('private', dataPolicy, 'training_allowed')).toThrow(PrivacyPolicyViolationError);
    expect(() => assertDataPolicyCompatible('private', 'training_allowed', 'private')).toThrow(PrivacyPolicyViolationError);
    for (const accountPolicy of DataPolicySchema.options) {
      expect(() => assertDataPolicyCompatible('training_allowed', accountPolicy)).not.toThrow();
    }
  });
});

describe('domain errors', () => {
  const cause = new Error('Directory is in use');
  const worktreeError = new WorktreeError('D:\\ad-wt\\repo\\task', 'Could not remove worktree', { cause });
  it.each([
    [new PrivacyPolicyViolationError('private', 'training_allowed'), 'PRIVACY_POLICY_VIOLATION'],
    [new ScopeConflictError(conflict), 'SCOPE_CONFLICT'],
    [new PermissionDeniedError(request.id, 'Operator denied the write'), 'PERMISSION_DENIED'],
    [new ProviderUnavailableError('codex', 'Executable missing'), 'PROVIDER_UNAVAILABLE'],
    [worktreeError, 'WORKTREE_ERROR'],
  ] as const)('exposes a stable code for %s', (error, code) => {
    expect(error).toBeInstanceOf(AgentDeskError);
    expect(error.name).toBe(error.constructor.name);
    expect(error.code).toBe(code);
  });
  it('preserves the underlying worktree error', () => { expect(worktreeError.cause).toBe(cause); });
});
