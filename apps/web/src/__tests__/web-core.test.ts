import { Children, createElement, createRef, isValidElement, useState, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEPARTMENT_PACKS, McpServerConfigSchema, ScheduleSchema, type McpServerConfig,
  PROTOCOL_VERSION as version, type AgentEvent, type NodeDescriptor, type PermissionRequest, type Project, type ProviderManifest,
} from '@agentdesk/shared';
import { ScheduleModal, cronPreview } from '../components/ScheduleModal';
import { CockpitView, departmentProgress } from '../views/CockpitView';
import { AutomationBriefingView, templates } from '../views/AutomationBriefingView';
import { App } from '../App';
import { CommandModal, commandShortcut } from '../components/CommandModal';
import { Sidebar } from '../components/Sidebar';
import { ThemeButton, views } from '../components/Header';
import { readTheme, storeTheme, useTheme } from '../lib/theme';
import { ArtifactBody } from '../components/ArtifactPreview';
import { DiffViewer } from '../components/DiffViewer';
import { McpModal } from '../components/McpModal';
import { AssetHubView } from '../views/AssetHubView';
import { MemoryVaultView } from '../views/MemoryVaultView';
import {
  deriveMcpIdFromCommand, deriveMcpIdFromUrl, formatCommandLine, MCP_PRESETS, parseMcpJsonSnippet,
  planMcpImports, recordToRows, rowsToRecord, splitCommandLine, validateMcp,
} from '../lib/mcp';
import { AutoReviewSelect, PermissionModeBar, ProviderSelect, emptyExecution, executionOptions } from '../components/TaskFields';
import { BriefingWebhookModal } from '../components/BriefingWebhookModal';
import { ApprovalCard } from '../components/ApprovalCard';
import { TelemetryNodesView } from '../views/TelemetryNodesView';
import { ProjectModal, projectSlug, RepositoryHint, windowsGitRegistration } from '../components/ProjectModal';
import { QuickTaskForm, QuickTaskModal } from '../components/QuickTaskModal';
import { RaceComparePanel } from '../components/RaceComparePanel';
import { MobileShell } from '../views/MobileShell';
import { PlanStudioView } from '../views/PlanStudioView';
import { ReviewMergeView } from '../views/ReviewMergeView';
import { ReviewFixModal } from '../components/ReviewFixModal';
import { TaskBadges } from '../components/TaskBadges';
import { TaskInspector } from '../components/TaskInspector';
import { TaskQueue } from '../components/TaskQueue';
import { dualMoney, GuideCallout, rmb, Tabs } from '../components/ui';
import { DeskContext, loadEvents, syncSnapshot, useDeskModel } from '../lib/desk';
import * as deskHooks from '../lib/desk';
import { createApi, type Task } from '../lib/api';
import { readToken } from '../lib/auth';
import {
  dispatchReviewFix, needsChineseTranslation, parseReviewVerdictTag, reviewFixDraft, reviewFixScope,
  reviseFromReview, summarizeReviewFindings,
} from '../lib/reviewFix';
import {
  blocked, detectScopeConflicts, groupTasks, initialState, joinEvents, parseDiff, pendingCount, projectTasks,
  reducer, selectedProject, selectedTask, type State,
} from '../lib/state';
import { connectSocket, parseFrame, type Push } from '../lib/ws';

const timestamp = '2026-12-12T00:00:00Z';
const project: Project = {
  id: 'p', dataPolicy: 'private', name: 'Web', repoPath: 'D:\\web', createdAt: timestamp, defaultBranch: 'main',
};
const task: Task = {
  id: 't', title: 'Test', prompt: 'Test', nodeId: 'local-win', projectId: project.id, status: 'running',
  createdAt: timestamp, updatedAt: timestamp, writeScope: ['src'], providerId: 'codex', budgetLimitUsd: 1,
};
const context = { taskId: task.id, timestamp, sessionId: 's' };
const request: PermissionRequest = {
  ...context, id: 'r', action: 'write_file', description: 'Edit', risk: 'medium', targetPath: 'a.ts',
};
const node: NodeDescriptor = {
  id: 'local-win', os: 'win32', arch: 'x64', capabilities: ['acp'], status: 'online', lastHeartbeatAt: timestamp,
};
const decision = { requestId: 'r', decidedBy: 'test', decidedAt: timestamp, decision: 'allow' } as const;
const event: AgentEvent = { ...context, kind: 'message', text: '你好' };
const push = (frame: Push) => parseFrame(JSON.stringify(frame));

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('renders telemetry and merged timeline chunks consistently without warnings or input mutation', async () => {
  const errors = vi.spyOn(console, 'error');
  const warnings = vi.spyOn(console, 'warn');
  const resources = vi.spyOn(deskHooks, 'useResource').mockReturnValue({ loading: true, reload: vi.fn() });
  const events: AgentEvent[] = [event, { ...event, text: '世界' }, { ...event, channel: 'thought', text: '思考' }];
  const api = createApi();
  const usage = vi.spyOn(api, 'usage').mockResolvedValue([]);
  vi.spyOn(api, 'insights').mockImplementation(vi.fn());
  function View() {
    const base = useDeskModel('');
    const state = { ...base.state, tasks: [task], projects: [project], events: { [task.id]: events } };
    return createElement(DeskContext.Provider, { value: { ...base, api, state } },
      createElement(TelemetryNodesView), createElement(TaskInspector, { task }));
  }
  try {
    const html = renderToStaticMarkup(createElement(View));
    expect(html).toContain('你好世界');
    expect(html).toContain('思考过程');
    expect(html).toContain('上下文与产线洞察');
    expect(renderToStaticMarkup(createElement(View))).toBe(html);
    expect(events[0]).toMatchObject({ text: '你好' });
    const resource = resources.mock.calls.find(([key]) => key.startsWith('telemetry:'))!;
    await resource[1]();
    expect(usage).toHaveBeenCalledWith(expect.objectContaining({ limit: 200, since: expect.stringMatching(/T.*Z$/) }));
    expect(errors).not.toHaveBeenCalled();
    expect(warnings).not.toHaveBeenCalled();
  } finally { resources.mockRestore(); errors.mockRestore(); warnings.mockRestore(); }
});

describe('MCP connection and import', () => {
  it('round-trips long Windows argv and rejects reserved keys and embedded credentials', () => {
    const config = { command: 'C:\\Program Files\\node.exe', args: ['x ' + '\\'.repeat(32_000), 'a\\"b', '', '中文'] };
    expect(splitCommandLine(formatCommandLine(config))).toEqual(config);
    expect(deriveMcpIdFromCommand('npx', ['@scope/mcp@latest'])).toBe('scope');
    expect(deriveMcpIdFromCommand('npx --token opaque')).toBe('npx');
    expect(() => parseMcpJsonSnippet('{"url":"https:////user:opaque@example.com"}')).toThrow(/^(?!.*opaque).+/);
    for (const key of ['constructor', '__proto__', 'prototype']) {
      expect(() => rowsToRecord([{ key, value: 'unsafe' }], 'headers')).toThrow('无效');
      expect(() => parseMcpJsonSnippet(JSON.stringify({ command: 'node', env: { [key]: 'unsafe' } }))).toThrow();
    }
    for (const arg of ['--http_headers', '-HAuthorization:opaque', '{"token":"opaque"}', 'https://test/?token%5B%5D=opaque']) {
      expect(() => parseMcpJsonSnippet(JSON.stringify({ command: 'node', args: [arg] }))).toThrow(/^(?!.*opaque).+/);
    }
  });

  const preset = (id: string) => MCP_PRESETS.find(item => item.id === id)!;
  const close = () => undefined;
  function render(child: ReactNode, mcps: McpServerConfig[] = []) {
    function Workspace() {
      const desk = useDeskModel('');
      const value = { ...desk, assets: { ...desk.assets, mcps }, library: { ...desk.library, loading: false } };
      return createElement(DeskContext.Provider, { value }, child);
    }
    return renderToStaticMarkup(createElement(Workspace));
  }

  it('ships 11 distinct, schema-valid presets and reserves tokens and directory grants for review', () => {
    expect(new Set(MCP_PRESETS.map(item => item.id)).size).toBe(11);
    expect(MCP_PRESETS.filter(item => item.requiresSetup).map(item => item.id)).toEqual(['github', 'filesystem']);
    for (const item of MCP_PRESETS) {
      expect(item.config.id).toBe(item.id);
      expect(McpServerConfigSchema.parse(item.config)).toEqual(item.config);
      if (!item.requiresSetup) expect(validateMcp(item.config)).toEqual(item.config);
    }
    expect(preset('github').config).toMatchObject({ headers: { Authorization: 'Bearer ${secret:GITHUB_TOKEN}' } });
    expect(() => validateMcp(preset('filesystem').config)).toThrow('允许访问的目录');
  });

  it.each([
    ['https://mcp.context7.com/mcp', 'context7'], ['https://docs.mcp.cloudflare.com/mcp', 'cloudflare'],
    ['https://api.example.com/v1/mcp', 'example'], ['http://localhost:8123', 'localhost'],
    ['https://internal.EXAMPLE.co.uk/mcp', 'example'], ['javascript:void(0)', ''], ['invalid', ''],
  ])('derives a portable server ID from %s', (input, id) => {
    expect(deriveMcpIdFromUrl(input)).toBe(id);
  });

  it.each([
    ['npx -y @playwright/mcp@latest', 'playwright'], ['npx -y @modelcontextprotocol/server-memory', 'memory'],
    ['uvx mcp-server-fetch', 'fetch'], ['"C:\\Program Files\\nodejs\\npx.cmd" -y my-mcp', 'my-mcp'],
    ['node "./my server.js"', 'my-server'], ['npm exec @example/mcp@1.2.3', 'example'],
  ])('derives a portable server ID from %s', (input, id) => {
    expect(deriveMcpIdFromCommand(input)).toBe(id);
  });

  it('parses quoted Windows paths and empty arguments without expanding shell syntax', () => {
    expect(splitCommandLine('"C:\\Program Files\\nodejs\\npx.cmd" -y my-mcp --dir "D:\\My Docs"')).toEqual({
      command: 'C:\\Program Files\\nodejs\\npx.cmd', args: ['-y', 'my-mcp', '--dir', 'D:\\My Docs'],
    });
    expect(splitCommandLine("  uvx \t'my tool' --flag='有 空格' '' && $HOME  ")).toEqual({
      command: 'uvx', args: ['my tool', '--flag=有 空格', '', '&&', '$HOME'],
    });
    const command = { command: 'D:\\my tools\\node.exe', args: ['a "quoted" word', '', '\\\\host\\my path\\', "it's", 'a\\"b'] };
    expect(splitCommandLine(formatCommandLine(command))).toEqual(command);
    expect(() => splitCommandLine("'broken")).toThrow('引号未闭合');
    expect(() => splitCommandLine('npx "abc')).toThrow('引号未闭合');
    expect(() => splitCommandLine(' ')).toThrow('启动命令');
    expect(() => splitCommandLine('a\nb')).toThrow('一行');
    for (const input of ['x'.repeat(100), '工具', '@unknown/pkg@2', 'con.exe']) {
      expect(deriveMcpIdFromCommand(input)).toMatch(/^[a-z0-9_-]{1,32}$/);
    }
  });

  it('normalizes Claude, Cursor, Gemini, Antigravity, bare maps and single snippets before preview', () => {
    const url = 'https://mcp.example.com/mcp';
    const imported = parseMcpJsonSnippet(JSON.stringify({ mcpServers: {
      alpha: { url, type: 'http', headers: {
        Authorization: 'Bearer raw-demo', 'x-API-Key': 'raw-demo', 'x-access-token': 'raw-demo',
        'Secret-Field': 'raw-demo', 'X-password': 'raw-demo', Accept: 'text/plain',
      } },
      ag: { serverUrl: url, type: 'streamable-http' },
      gem: { httpUrl: url, type: 'streamable_http' },
      local: { type: 'stdio', command: 'node', env: { TEST: 'raw-demo', GOOD: '${secret:KEEP}', NODE_ENV: 'production' } },
    } }));
    expect(JSON.stringify(imported)).not.toContain('raw-demo');
    expect(imported[0]?.config).toMatchObject({ transport: 'streamable_http', headers: {
      Authorization: 'Bearer ${secret:ALPHA_AUTHORIZATION}', 'x-API-Key': '${secret:ALPHA_X_API_KEY}', Accept: 'text/plain',
    } });
    expect(imported[0]?.redactedSecrets).toHaveLength(5);
    for (const item of imported.slice(1, 3)) expect(item.config).toMatchObject({ url, transport: 'streamable_http' });
    expect(imported[3]).toEqual({ config: { id: 'local', transport: 'stdio', command: 'node', args: [],
      env: { TEST: '${secret:TEST}', GOOD: '${secret:KEEP}', NODE_ENV: '${secret:NODE_ENV}' } }, redactedSecrets: ['TEST', 'NODE_ENV'] });
    expect(parseMcpJsonSnippet('{"abc":{"command":"node"}}')[0]?.config.id).toBe('abc');
    expect(parseMcpJsonSnippet(JSON.stringify({ url }))[0]?.config.id).toBe('example');
    expect(parseMcpJsonSnippet('{"command":"uvx","args":["mcp-server-fetch"]}')[0]?.config.id).toBe('fetch');
    expect(parseMcpJsonSnippet('{"id":"one","command":"tool"}')[0]?.config.id).toBe('one');
  });

  it('rejects malformed input, plaintext credentials and conflicting transports without echoing the input', () => {
    for (const input of ['{"raw-demo":', '{}', '[]', '{"command":"node","args":[1]}', '{"url":"file:///root"}',
      '{"command":"node","type":"http"}', '{"command":"tool","url":"https://test.invalid"}',
      '{"command":"node","args":["--token","raw-demo"]}', '{"url":"https://test.invalid/?key=raw-demo"}']) {
      expect(() => parseMcpJsonSnippet(input)).toThrow(/^(?!.*raw-demo).+/);
    }
    expect(() => validateMcp({ id: 'x', transport: 'streamable_http', url: 'https://example.org',
      headers: { Authorization: 'Bearer raw-demo' } })).toThrow('密钥引用');
    const env = { FOO: '${secret:FOO}', LANG: 'zh-CN' };
    expect(rowsToRecord(recordToRows(env), 'env')).toEqual(env);
    expect(() => rowsToRecord([{ key: 'bad key', value: '1' }], 'env')).toThrow('环境变量名');
    expect(() => rowsToRecord([{ key: 'token', value: '${secret:2}' }], 'headers')).toThrow('密钥引用格式');
    expect(() => rowsToRecord(recordToRows({ Foo: '', foo: '' }), 'headers')).toThrow('重复');
  });

  it('skips installed and repeated IDs, allowing a different local source to be selected', () => {
    const items = parseMcpJsonSnippet('{"ABC":{"command":"one"},"abc":{"command":"two"},"memory":{"command":"three"}}');
    const installed = [preset('memory').config];
    expect(planMcpImports(items, installed).map(e => e.duplicate)).toEqual([false, true, true]);
    expect(planMcpImports(items, installed, new Set([0])).map(e => e.selected)).toEqual([false, true, false]);
  });

  it('keeps distinct references after normalization and shows existing secret dependencies', () => {
    const items = parseMcpJsonSnippet(JSON.stringify({ id: 'one', url: 'https://example.org', headers: {
      'X-Key': 'demo1', X_Key: 'demo2', 'X-Other': '${secret:ONE_X_KEY}', Authorization: 'Bearer ${secret:MY_TOKEN}',
    } }));
    expect(items[0]?.redactedSecrets).toEqual(['ONE_X_KEY_2', 'ONE_X_KEY_3']);
    expect(planMcpImports(items, [])[0]?.references).toEqual(['ONE_X_KEY_2', 'ONE_X_KEY_3', 'ONE_X_KEY', 'MY_TOKEN']);
    const html = render(createElement(McpModal, { close, discovered: [{ ...items[0]!, source: 'codex' }] }));
    expect(html).toContain('MY_TOKEN');
    expect(html).not.toContain('demo1');
  });

  it('renders one URL input by default, native collapsed settings, stdio, JSON and setup modes', () => {
    const html = render(createElement(McpModal, { close }));
    for (const label of ['远程网址', '本地命令', '粘贴 JSON', '其他设置', 'MCP 服务器网址', '连接并保存']) expect(html).toContain(label);
    expect(html).toContain('type="url"');
    expect(html).not.toMatch(/<details[^>]*open|<textarea/);
    const local = render(createElement(McpModal, { close, initialMode: 'stdio' }));
    expect(local).toContain('启动命令');
    expect(local).toContain('添加环境变量');
    expect(local).not.toContain('<textarea');
    const json = render(createElement(McpModal, { close, initialMode: 'json' }));
    expect(json).toMatch(/<textarea/);
    expect(json).toMatch(/type="checkbox"[^>]*checked/);
    expect(json).toContain('自动将疑似明文密钥转换为 ${secret:NAME} 占位符');
    expect(json).toContain('导入 0 个 MCP');
    const github = render(createElement(McpModal, { close, preset: preset('github') }));
    expect(github).toMatch(/<details[^>]*open/);
    expect(github).toContain('AGENTDESK_SECRET_GITHUB_TOKEN');
    expect(render(createElement(McpModal, { close, preset: preset('filesystem') }))).toContain('允许访问的目录');
  });

  it('renders read-only IDs and visual rows in both editing modes and a safe discovery review', () => {
    const config: McpServerConfig = { id: 'local', transport: 'stdio', command: 'uvx', args: ['fetch'], env: { A: '${secret:A}' } };
    for (const value of [config, preset('github').config]) {
      const html = render(createElement(McpModal, { close, value }));
      expect(html).toMatch(/<details[^>]*open/);
      expect(html).toMatch(/readOnly/i);
      expect(html).toContain('插入密钥引用');
      expect(html).toContain(value.transport === 'stdio' ? 'uvx fetch' : 'Authorization');
      expect(html).not.toMatch(/粘贴 JSON|<textarea/);
    }
    const review = render(createElement(McpModal, { close, discovered: [
      { source: 'codex', config, redactedSecrets: ['A'] }, { source: 'claude-code', config, redactedSecrets: [] },
    ] }));
    for (const text of ['codex', 'claude-code', '需要注入 A', '重复 ID', '导入 1 个 MCP']) expect(review).toContain(text);
  });

  it('renders connected status, search, filters and the full catalog in the MCP tab', () => {
    const html = render(createElement(AssetHubView, { initialGroup: 'mcps' }), [preset('context7').config, preset('memory').config]);
    for (const label of ['搜索已添加或精选 MCP…', '从本机导入', '连接自定义 MCP', '已连接的 MCP', '远程 HTTP',
      '本地命令', '精选常用 MCP', '一键连接 DeepWiki', '编辑 Context7', '需配置密钥', '需指定目录', '文档与搜索', '协作与云服务']) {
      expect(html).toContain(label);
    }
    expect(html.match(/class="mcp-card"/g)).toHaveLength(11);
    expect(html.match(/已连接<\/span>/g)).toHaveLength(2);
    for (const item of MCP_PRESETS) expect(html).toContain(item.name);
    expect(render(createElement(AssetHubView))).toContain('新建资产');
  });

  it('uses authenticated discovery and create-only writes for imports', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ discovered: [] }));
    vi.stubGlobal('fetch', fetchMock);
    const api = createApi('test-token');
    expect(await api.discoverMcps()).toEqual({ discovered: [] });
    await api.saveAsset('mcps', preset('context7').config, true);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/v1/assets/mcps/discover', '/api/v1/assets/mcps/context7?createOnly=1',
    ]);
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe('Bearer test-token');
  });
});

describe('review findings', () => {
  it('recognizes English headings, findings and prose without mistaking code or verdicts for English', () => {
    for (const summary of [
      '### Findings', '### **Security Review**\r\n未发现问题', '### 发现的问题\n- **Medium**: Wheel position drifts',
      '- 【中危】Missing input validation', 'No issues found.', 'The handler returns before the save completes.',
    ]) expect(needsChineseTranslation(summary), summary).toBe(true);
    for (const summary of [
      undefined, '', '[VERDICT: NEEDS_FIX]', '### 发现的问题\n- 【中危】修复 `useTaskDiff` 参数\n[VERDICT: PASS]',
      '### 安全审查\n> ### Findings\n```text\n### Security Review\n- High: Bad input\n```',
      '#### 1. **[Medium (Visual Bug)]** 翅膀位置偏移\n- 文件：`pelican-bike.html`',
      '### 发现的问题\n- 低危：`.pelican .wing [data-side=left]` 闪烁\n- src/lib/reviewFix.ts:25',
    ]) expect(needsChineseTranslation(summary), summary).toBe(false);
  });

  it('counts each finding once across both sections, preserving titles in priority order', () => {
    const report = summarizeReviewFindings([
      '### 发现的问题', '1. 【低危】提示不清晰', '#### 2. **高** · 缺少校验', '- 根因：高风险输入',
      '* **中危**：重复请求', '- 中–高：令牌泄漏', '### 潜在风险与兼容性', '- 高危：未来可能不兼容',
      '### 安全审查', '- 高危：权限绕过', '> - 高危：引用', '```diff', '- 高危：示例', '```',
      '### 审阅结论', '- 高危和中危问题必须修复', '[VERDICT: NEEDS_FIX]',
    ].join('\r\n'));
    expect(report).toMatchObject({ high: 3, medium: 1, low: 1, label: '发现 3 高 1 中 · 点击查看' });
    expect(report.items).toEqual([
      { level: 'high', title: '缺少校验' }, { level: 'high', title: '令牌泄漏' }, { level: 'high', title: '权限绕过' },
      { level: 'medium', title: '重复请求' }, { level: 'low', title: '提示不清晰' },
    ]);
  });

  it('handles mixed and parenthesized Antigravity labels without inferring high severity from prose', () => {
    const report = summarizeReviewFindings([
      '### 发现的问题', '#### 1. **[Medium (Visual Bug)]** 翅膀位置偏移', '- 文件：`pelican-bike.html`',
      '#### 2. **车轮错位**（Low–Medium）', '#### 3. 脚踏板闪烁', '- **Severity**: Low-Medium',
      '### 安全审查', '- 未发现高危或中危问题', '- No High or Critical findings', '[VERDICT: NEEDS_FIX]',
    ].join('\n'));
    expect(report).toMatchObject({ high: 0, medium: 3, low: 0, label: '发现 3 项中危 · 点击查看' });
    expect(report.items.map(item => item.title)).toEqual(['翅膀位置偏移', '车轮错位', '脚踏板闪烁']);
  });

  it('supports English headings, older unsectioned lists and explicit verdicts', () => {
    expect(summarizeReviewFindings('### Findings\n- High: incorrect result\n### Security Review\n* Critical: bad key\n1. Low: typo'))
      .toMatchObject({ high: 2, medium: 0, low: 1, label: '发现 2 项高危 · 点击查看' });
    expect(summarizeReviewFindings('- **Medium**: layout')).toMatchObject({ medium: 1, verdict: 'NEEDS_FIX' });
    expect(summarizeReviewFindings('### 发现的问题\n- 未发现高危问题\n- High: none\n### 安全审查\n无中高危\n[VERDICT: PASS]', 'high_or_medium'))
      .toMatchObject({ high: 0, medium: 0, low: 0, items: [], label: '绿灯 · 无中高危' });
    expect(summarizeReviewFindings('[VERDICT: NEEDS_FIX]', 'pass').label).toBe('发现中高危 · 点击查看');
    expect(summarizeReviewFindings('参见附件', 'high_or_medium').label).toBe('发现中高危 · 点击查看');
    expect(summarizeReviewFindings('未发现问题', 'pass').label).toBe('绿灯 · 无中高危');
    expect(summarizeReviewFindings().label).toBe('结论待确认 · 点击查看');
  });

  it('keeps spaced ranges together, and does not count severity headings with zero findings', () => {
    const report = summarizeReviewFindings([
      '### 发现的问题', '#### 1. Medium (Visual Bug)', '- Low - Medium: jitter', '- **严重程度**：【中危】边界错误',
      '### 安全审查', '- 高危（High）：未发现', '- Critical: 0', '- 未发现【高危】漏洞',
    ].join('\n'));
    expect(report).toMatchObject({ high: 0, medium: 3, low: 0 });
    expect(report.items.map(item => item.title)).toEqual(['Visual Bug', 'jitter', '边界错误']);
  });
});

describe('review and project workflows', () => {
  function provider(id: string, dataPolicy: Project['dataPolicy'] = 'private'): ProviderManifest {
    return {
      id, displayName: 'CLI ' + id, tier: 'L1', headless: null,
      acp: { command: id, transport: 'stdio', args: [] }, defaults: { billingMode: 'api', dataPolicy },
      configTargets: { rulesFile: 'AGENTS.md', skillsDir: 'skills', mcpFormat: 'codex-toml' },
    };
  }
  const providers = [provider('codex'), provider('review'), provider('other'), provider('training', 'training_allowed')];
  const configured = { ...project, autoReviewProviderId: 'review' };
  const reviewed: Task = {
    ...task, status: 'reviewing', autoReviewProviderId: 'review', reviewProviderId: 'other',
    reviewSummary: '### 发现的问题\n高 · src/a.ts 第 3 行\n修复空值处理。',
  };
  const done = () => undefined;
  const flagged: Task = {
    ...reviewed, autoReviewLoop: true, autoReviewRound: 2, reviewSeverity: 'high_or_medium',
    reviewSummary: '### 发现的问题\n- 低危：提示不清晰\n- 中危：重复请求\n- Medium: stale state\n- Low: typo\n### 安全审查\n未发现问题',
  };
  function render(child: ReactNode, tasks: Task[] = [reviewed], current: Project = configured, health?: State['health']) {
    function Workspace() {
      const desk = useDeskModel('');
      const value = {
        ...desk, task: tasks[0], tasks, project: current,
        state: { ...desk.state, projects: [current], providers, projectId: current.id, health },
      };
      return createElement(DeskContext.Provider, { value }, child);
    }
    return renderToStaticMarkup(createElement(Workspace));
  }

  it('offers an interactive verdict only with a handler and uses historical labels on completed rows', () => {
    const badge = render(createElement(TaskBadges, { task: flagged, onInspectReview: done }));
    expect(badge).toMatch(/<button type="button" class="pill badge-btn rose"[^>]*>发现 2 项中危 · 点击查看<\/button>/);
    const queue = render(createElement(TaskQueue), [flagged, { ...flagged, id: 'done', status: 'completed' }]);
    expect(queue).toContain('待修复');
    expect(queue).toContain('有中危项');
    expect(queue).not.toMatch(/badge-btn|点击查看/);
    const withInspector = render(createElement(TaskQueue, { open: done }), [flagged]);
    expect(withInspector).toMatch(/class="task-select".*<\/button><span class="task-badges .*<button type="button" class="pill badge-btn rose"/);
    const opaque = { ...flagged, status: 'completed', reviewSummary: '[VERDICT: NEEDS_FIX]' } satisfies Task;
    expect(render(createElement(TaskBadges, { task: opaque, compact: true }))).toContain('审阅有问题');
  });

  describe('task reading', () => {
    const completed: Task = { ...reviewed, status: 'completed', worktreePath: 'worktree', canPrompt: false };
    const file = { path: 'pelican-bike.html', status: 'M', additions: 1, deletions: 0 };
    const patch = 'diff --git a/pelican-bike.html b/pelican-bike.html\n@@ -0,0 +1 @@\n+' + 'x'.repeat(400);
    const resource = { loading: false, reload: done, data: { files: [file], patch, isClean: false } };

    // The suite runs in Node. Invoke one control per server render so React applies its
    // state update before producing the final markup, without mocking useState.
    type Control = {
      children?: ReactNode; className?: string; onClick?: () => void;
      open?: (task: Task, report?: boolean) => void; onChange?: (tab: string) => void; onInspectReview?: () => void;
    };
    type Find = (selector: string | typeof TaskQueue | typeof TaskBadges | typeof Tabs) => Control;
    function interact(view: () => ReactNode, ...steps: ((find: Find) => void)[]) {
      function Step() {
        const tree = view();
        const step = steps.shift();
        if (!step) return tree;
        const controls = new Map<unknown, Control>();
        function collect(children: ReactNode) {
          Children.forEach(children, child => {
            if (!isValidElement<Control>(child)) return;
            controls.set(child.props.className ?? child.type, child.props);
            collect(child.props.children);
          });
        }
        collect(tree);
        step(selector => controls.get(selector)!);
        return tree;
      }
      const html = render(createElement(Step), [completed]);
      expect(steps).toHaveLength(0);
      return html;
    }

    it('asks for explicit confirmation before deleting a worker Git branch without a terminal', () => {
      const item: Task = { ...reviewed, nodeId: 'oci-phoenix', canOpenTerminal: false, worktreePath: '/wt', branchName: 'agent/test' };
      const remove = (task: Task) => interact(() => TaskInspector({ task }), find => find('danger ml-auto').onClick!());
      const html = remove(item);
      expect(html).toContain('清理 oci-phoenix 上的 Worktree 与任务分支');
      expect(html).toMatch(/<input type="checkbox" required="" name="cleanup"/);
      expect(remove({ ...item, worktreePath: undefined })).not.toContain('name="cleanup"');
    });

    it('offers translation in progress, report and merge only for English, including completed and green reports', () => {
      const english = { ...reviewed, reviewSummary: '### Findings\n- Medium: Wheel misaligned\n[VERDICT: NEEDS_FIX]' };
      const chinese = { ...reviewed, reviewSummary: '### 发现的问题\n- 【中危】车轮位置偏移\n[VERDICT: NEEDS_FIX]' };
      const health: State['health'] = { ok: true, version, nodeId: 'local-win' };
      const views = (item: Task) => [
        createElement(TaskInspector, { task: item }),
        createElement(TaskInspector, { task: item, reviewRequest: { id: item.id } }),
        createElement(ReviewMergeView),
      ];
      for (const view of views(english)) {
        const html = render(view, [english], configured, health);
        expect(html).toContain('检测到该审阅报告为英文 · 点击一键翻译为中文');
        expect(html).toMatch(/<button type="button" class="primary"><svg[^>]*lucide-languages.*翻译为中文<\/button>/);
        expect(render(view, [english])).toMatch(/<button [^>]*disabled=""[^>]*><svg[^>]*lucide-languages/);
      }
      for (const view of views(chinese)) expect(render(view, [chinese])).not.toContain('翻译为中文');
      const history = { ...completed, reviewSummary: '### Security Review\nNo issues found\n[VERDICT: PASS]' };
      for (const view of views(history).slice(0, 2)) expect(render(view, [history])).toContain('翻译为中文');
      const report = render(views(chinese)[1], [chinese]);
      expect(report).toContain('问题速览');
      expect(report).toContain('审阅原文');
      expect(report.match(/车轮位置偏移/g)).toHaveLength(2);
    });

    it('posts translation requests with background polling and an optional provider', async () => {
      const fetchMock = vi.fn<typeof fetch>(async () => Response.json(reviewed));
      vi.stubGlobal('fetch', fetchMock);
      const api = createApi();
      await api.translateReview('a/b');
      await api.translateReview('t', 'other');
      expect(fetchMock.mock.calls.map(([url, init]) =>
        [url, init?.method, JSON.parse(String(init?.body)), new Headers(init?.headers).get('Prefer')])).toEqual([
        ['/api/v1/tasks/a%2Fb/review/translate', 'POST', {}, 'respond-async'],
        ['/api/v1/tasks/t/review/translate', 'POST', { providerId: 'other' }, 'respond-async'],
      ]);
    });

    it('previews three findings and opens the full report via the verdict, callout or tab', () => {
      const view = () => TaskInspector({ task: flagged, review: done });
      const progress = interact(view);
      expect(progress).toMatch(/进度流.*实时 Diff.*审阅报告.*契约与信息/);
      expect(progress).toContain('class="review-callout"');
      expect(progress).toContain('审阅方 other 发现 2 项中危问题');
      expect(progress).toContain('查看全部审阅意见 →');
      expect(progress).toContain('重复请求');
      expect(progress).not.toContain('typo');
      for (const report of [
        interact(view, find => find(TaskBadges).onInspectReview!()),
        interact(view, find => find('button').onClick!()),
        interact(view, find => find(Tabs).onChange!('审阅报告')),
      ]) {
        expect(report).toContain('aria-pressed="true">审阅报告');
        expect(report).toContain('class="finding-list"');
        expect(report).toContain('class="pill medium">中危</span>');
        for (const text of ['高危 0', '中危 2', '低危 2', 'Auto-Loop 第 2 轮', '复制审阅意见', '去审阅与合并修复', flagged.reviewSummary!]) {
          expect(report).toContain(text);
        }
        expect(report).not.toMatch(/review-callout|按审阅意见新建修复任务/);
      }
    });

    it('keeps three tabs before review, omits the warning for PASS and offers a new task after completion', () => {
      expect(interact(() => TaskInspector({ task }))).not.toMatch(/审阅报告|review-callout|badge-btn/);
      const pass = interact(() => TaskInspector({ task: { ...flagged, reviewSummary: '[VERDICT: PASS]' } }));
      expect(pass).toContain('绿灯 · 无中高危');
      expect(pass).not.toContain('review-callout');
      for (const mobileScroll of [undefined, createRef<HTMLElement>()]) {
        const html = interact(() => TaskInspector({ task: completed, mobileScroll }), find => find(TaskBadges).onInspectReview!());
        expect(html).toContain('按审阅意见新建修复任务');
        expect(html).toContain('复制审阅意见');
        expect(html).not.toContain('去审阅与合并修复');
      }
      for (const mergedTargetCommit of [undefined, 'merged']) {
        const source = { ...completed, mergedTargetCommit, writeScope: [], canOpenTerminal: false };
        const modal = render(createElement(ReviewFixModal, { task: source, project, close: done, done }), [source]);
        expect(modal).toContain('确认派发修复');
        expect(modal).toContain('原工作树已清理');
        expect(modal).not.toMatch(/任务已更新|确认合并|Squash|确认原地修复|class="primary" disabled/);
      }
    });

    it('toggles wrap and its pressed state together without changing the patch or desktop default', () => {
      const view = () => DiffViewer({ task: completed, resource, mobile: true });
      const toggle = (find: Find) => find('wrap-toggle').onClick!();
      for (const html of [interact(view), interact(view, toggle, toggle)]) {
        expect(html).toContain('自动换行');
        expect(html).toContain('class="wrap-toggle" aria-pressed="true"');
        expect(html).toContain('class="patch mono wrap"');
        expect(html).toContain('x'.repeat(400));
      }
      const off = interact(view, toggle);
      expect(off).toContain('class="wrap-toggle" aria-pressed="false"');
      expect(off).toContain('class="patch mono"');
      expect(off).toContain('x'.repeat(400));
      const desktop = render(createElement(DiffViewer, { task: completed, resource }));
      expect(desktop).toContain('class="patch mono"');
      expect(desktop).not.toContain('自动换行');
    });

    it('opens the mobile inspector from the queue, shows all tabs and returns via the header', () => {
      const shell = () => MobileShell({ settings: done, register: done });
      const tasks = (find: Find) => {
        const button = Children.toArray(find('bottom-nav').children)[2];
        if (isValidElement<Control>(button)) button.props.onClick!();
      };
      const open = (find: Find) => find(TaskQueue).open!(completed);
      const html = interact(shell, tasks, open);
      expect(html).toMatch(/<header[^>]*>.*返回队列.*<\/header><main class="mobile-main"><section class="panel inspector">/);
      for (const text of ['进度流', '实时 Diff', '契约与信息', '任务指令', 'timeline']) expect(html).toContain(text);
      expect(html).not.toContain('composer');
      const report = interact(shell, tasks, find => find(TaskQueue).open!(completed, true));
      expect(report).toContain('aria-pressed="true">审阅报告');
      expect(report).toContain('按审阅意见新建修复任务');
      const back = interact(shell, tasks, open, find => find('ghost back').onClick!());
      expect(back).toContain('任务队列');
      expect(back).not.toContain('返回队列');
    });

    it('switches from progress to the mobile diff and full contract and only offers live prompts', () => {
      const mobileScroll = createRef<HTMLElement>();
      const view = () => TaskInspector({ task: completed, mobileScroll });
      const diff = interact(view, find => find(Tabs).onChange!('实时 Diff'));
      expect(diff).toContain('class="diff-view"');
      expect(diff).toContain('class="wrap-toggle" aria-pressed="true"');
      const contract = interact(view, find => find(Tabs).onChange!('契约与信息'));
      expect(contract).toContain('<dl class="info">');
      expect(contract).toContain('<dt>任务指令</dt><dd>' + completed.prompt);
      expect(contract).toContain('<dt>交叉审阅</dt><dd>' + completed.reviewSummary);
      for (const page of [diff, contract]) expect(page).not.toMatch(/timeline|composer/);
      const live = render(createElement(TaskInspector, { task: { ...task, canPrompt: true }, mobileScroll }));
      expect(live).toContain('发送追加指令');
    });
  });

  it('uses the final standalone verdict tag, with no green default', () => {
    expect(parseReviewVerdictTag()).toBeUndefined();
    expect(parseReviewVerdictTag('> [VERDICT: PASS]')).toBeUndefined();
    expect(parseReviewVerdictTag('[VERDICT: PASS]\r\n [verdict: needs_fix] ')).toBe('NEEDS_FIX');
    expect(parseReviewVerdictTag('[VERDICT: NEEDS_FIX]\n[VERDICT: PASS]')).toBe('PASS');
  });

  it('previews Markdown as text and executes interactive documents only in an opaque sandbox', () => {
    const file = { path: 'x.md', truncated: false, updatedAt: timestamp, sizeBytes: 100,
      content: '# 标题\n|a|b|\n|---|---|\n|**A**|*B*|\n- [x] 示例\n1. 有序\n> 引用\n---\n~~~js\n<script>bad()</script>\n~~~\n<script>bad()</script>' };
    const md = render(createElement(ArtifactBody, { file: { ...file, kind: 'markdown' } }));
    for (const tag of ['h1', 'table', 'strong', 'em', 'ol', 'ul', 'blockquote', 'pre', 'hr']) expect(md).toContain('<' + tag);
    expect(md).toContain('type="checkbox"');
    expect(md).toContain('&lt;script&gt;');
    expect(md).not.toContain('<script>');
    for (const kind of ['html', 'svg'] as const) {
      const html = render(createElement(ArtifactBody, { file: { ...file, kind } }));
      expect(html).toContain('sandbox="allow-scripts"');
      expect(html).not.toContain('allow-same-origin');
      expect(html.toLowerCase()).toContain('referrerpolicy="no-referrer"');
      expect(render(createElement(ArtifactBody, { file: { ...file, kind }, source: true }))).not.toContain('<iframe');
    }
  });

  it('features packs, selects folder registration and uses archive controls for folder tasks', () => {
    const hub = render(createElement(AssetHubView));
    expect(hub).toContain('按需可选 MCP');
    expect(hub).toContain('sequential-thinking');
    expect(hub.indexOf('数字部门包')).toBeLessThan(hub.indexOf('MCP Servers'));
    for (const pack of DEPARTMENT_PACKS) expect(hub).toContain(pack.name);
    expect(hub).toContain('一键装备部门');
    const modal = render(createElement(ProjectModal, { initialDepartment: 'learning', close: done }));
    expect(modal).toContain('知识库 / 产出物文件夹模式');
    expect(modal).not.toMatch(/自动初始化|默认分支|检测目录/);
    const folder = { ...project, workspaceMode: 'folder_artifacts' as const };
    const inspector = render(createElement(TaskInspector, { task: reviewed }), [reviewed], folder);
    expect(inspector).toContain('aria-pressed="true">产出物预览');
    const review = render(createElement(ReviewMergeView), [reviewed], folder);
    expect(review).toContain('归档产出物到项目目录');
    expect(review).not.toContain('squash');
  });

  it('switches repository hints, cloud folder defaults and transfer notices with the control node', () => {
    const cloud = { ok: true, version, nodeId: 'oci-phoenix' } as const;
    const modal = createElement(ProjectModal, { close: done });
    const windows = render(modal, [], project, cloud);
    for (const text of ['Windows 本地仓库绝对路径 · local-win', 'D:\\Code\\my-project', '检测本地仓库', '仓库绝对路径 · oci-phoenix']) {
      expect(windows).toContain(text);
    }
    expect(windows).not.toContain('检测云端仓库');
    const local = render(modal);
    for (const text of ['云端仓库绝对路径 · oci-phoenix', '/home/ubuntu/repo', '检测云端仓库']) expect(local).toContain(text);
    const folder = createElement(ProjectModal, { initialDepartment: 'learning', close: done });
    expect(render(folder, [], project, cloud)).toContain('填入默认云端目录');
    expect(render(folder)).not.toContain('填入默认云端目录');
    expect(projectSlug(' ../我的 课程/Week 1 ')).toBe('我的-课程-week-1');
    expect(projectSlug('..//')).toBe('workspace');
    const form = createElement(QuickTaskForm, { done, mobile: true });
    expect(render(form, [], { ...project, defaultNodeId: 'local-win' }, cloud)).toContain('local-win 会接收任务');
    expect(render(form, [], project, cloud)).not.toContain('会接收任务');
  });

  it('registers Windows-only Git without initializing a Linux checkout and validates online repositories', async () => {
    const path = 'D:\\Code\\my-project';
    const info = { exists: true, isDirectory: true, isRepo: true, hasCommits: true, currentBranch: 'dev' };
    const inspect = vi.fn(async () => info);
    const expected = { repoPath: '/var/lib/agentdesk/remote-repos/my-project', cloudRepoPath: path, initGit: false };
    expect(await windowsGitRegistration('My Project', path, undefined, inspect)).toEqual({ ...expected, defaultBranch: 'dev' });
    expect(inspect).toHaveBeenCalledWith(path, 'local-win');
    expect(await windowsGitRegistration('My Project', path, 'stable')).toEqual({ ...expected, defaultBranch: 'stable' });
    await expect(windowsGitRegistration('test', '/wrong')).rejects.toThrow('Windows');
    await expect(windowsGitRegistration('test', path, undefined, async () => ({ ...info, hasCommits: false }))).rejects.toThrow('已有提交');
  });

  it('keeps Windows worker diffs accessible without a control-host terminal', () => {
    const cloud = { ok: true, version, nodeId: 'oci-phoenix' } as const;
    const item = { ...reviewed, canOpenTerminal: false, worktreePath: 'D:\\ad-wt\\test' };
    const view = createElement(DiffViewer, { task: item });
    expect(render(view, [item], project, cloud)).toContain('Worktree Diff');
    expect(render(view, [item])).toContain('暂无 Worktree');
    const linux = createElement(DiffViewer, { task: { ...item, nodeId: 'oci-phoenix' } });
    expect(render(linux)).toContain('Worktree Diff');
    expect(render(linux, [], project, cloud)).toContain('暂无 Worktree');
  });

  it('applies a scenario in one click including the installed role', () => {
    const pack = DEPARTMENT_PACKS.find(item => item.id === 'learning')!;
    let clicked = false;
    function ChooseTemplate() {
      const form = QuickTaskForm({ done });
      function visit(children: ReactNode) {
        Children.forEach(children, child => {
          if (clicked || !isValidElement<{ children?: ReactNode; onClick?: () => void }>(child)) return;
          if (child.type === 'button' && child.props.children === pack.taskTemplates[0]!.title) {
            clicked = true;
            child.props.onClick!();
          } else visit(child.props.children);
        });
      }
      visit(form);
      return form;
    }
    function Workspace() {
      const desk = useDeskModel('');
      const value = { ...desk, project: { ...project, department: pack.id }, assets: { ...desk.assets, profiles: [pack.profile] } };
      return createElement(DeskContext.Provider, { value }, createElement(ChooseTemplate));
    }
    const html = renderToStaticMarkup(createElement(Workspace));
    expect(clicked).toBe(true);
    expect(html).toContain('value="' + pack.taskTemplates[0]!.title + '"');
    expect(html).toContain('study-guide.md');
    expect(html).toContain('value="learning" selected=""');
    expect(html).toContain('value="dept-learning-profile" selected=""');
  });

  it('renders single and parallel dispatch with compatible defaults and ordered automation controls', () => {
    const current = { ...configured, autoReviewLoop: true, autoReviewMaxRounds: 4, fallbackProviderIds: ['other', 'review'] };
    const single = render(createElement(QuickTaskModal, { done, close: done }), [reviewed], current);
    expect(single).toContain('单模型派单');
    expect(single).toContain('多模型赛马');
    expect(single).not.toContain('参赛模型');
    const race = render(createElement(QuickTaskModal, { done, close: done, initialMode: '多模型赛马' }), [reviewed], current);
    expect(race).toContain('参赛模型 · 已选 3 个');
    expect(race).toMatch(/type="checkbox"[^>]*disabled[^>]*value="training"/);
    expect(race).toContain('发起多模型赛马');
    expect(race).toContain('单任务预算');
    expect(race).toContain('验证命令');
    for (const html of [single, race, render(createElement(ProjectModal, { close: done }), [reviewed], current),
      render(createElement(PlanStudioView, { register: done, done }), [reviewed], current)]) {
      for (const text of ['Auto-Loop', '最多 4 轮', '限额自动续跑', '顺位 1', '顺位 2', '隐私限制']) expect(html).toContain(text);
    }
  });

  it('keeps project opt-out separate from registration and shares dispatch preferences across forms', () => {
    const disabled = { ...configured, memoryEnabled: false };
    const label = '启用长期记忆自动沉淀与派单召回（SQLite FTS5）';
    const settings = render(createElement(ProjectModal, { close: done }), [], disabled);
    expect(settings.split(label)).toHaveLength(3);
    expect(settings).toContain('<input type="checkbox"/>' + label);
    expect(settings.match(/<input [^>]*name="memoryEnabled"[^>]*\/>/)?.[0]).toContain('checked=""');
    for (const page of [
      createElement(QuickTaskModal, { done, close: done }),
      createElement(QuickTaskModal, { done, close: done, initialMode: '多模型赛马' }),
      createElement(PlanStudioView, { done, register: done }),
    ]) {
      const html = render(page, [], disabled);
      expect(html).toContain('checked=""/>启用长期记忆召回注入');
      expect(html).toContain('项目已关闭长期记忆');
    }
    const schedule = render(createElement(ScheduleModal, { close: done, value: {
      name: '日报', projectId: project.id, kind: 'task', cronExpr: '30 7 * * *', enabled: true,
      providerId: 'codex', prompt: '整理日志', nodeId: 'oci-phoenix', useMemory: false,
    } }));
    expect(schedule).toContain('value="oci-phoenix" selected=""');
    expect(schedule).toContain('<input type="checkbox"/>在同一个对话线程中持续运行');
    expect(schedule).toContain('<input type="checkbox"/>启用长期记忆召回注入');
    const mobile = render(createElement(QuickTaskForm, { done, mobile: true }));
    for (const text of ['跟随项目', 'local-win', 'oci-phoenix', 'checked=""/>启用长期记忆']) expect(mobile).toContain(text);
    expect(executionOptions(emptyExecution)).toEqual({ useMemory: true });
    expect(executionOptions({ ...emptyExecution, nodeId: 'oci-phoenix', useMemory: false }))
      .toEqual({ nodeId: 'oci-phoenix', useMemory: false });
  });

  it('compares the selected race including running peers and renders retained losers after adoption', () => {
    const a: Task = { ...reviewed, raceId: 'race', autoReviewLoop: true, autoReviewRound: 1,
      verifyCommand: ['node'], verificationStatus: 'passed', reviewSummary: '[VERDICT: PASS]' };
    const b: Task = { ...a, id: 'b', providerId: 'other', reviewSummary: '[VERDICT: NEEDS_FIX]' };
    const c: Task = { ...task, id: 'c', raceId: 'race', providerId: 'review' };
    const tasks = [c, a, b];
    const html = render(createElement(ReviewMergeView, { done }), tasks);
    for (const text of ['同场赛马对比', 'CLI codex', 'CLI other', 'CLI review', '验证 · 通过', 'Auto-Loop 第 1 轮',
      '绿灯 · 无中高危', '发现中高危', '待修复', 'Token 总量', 'USD', '切换查看', '采纳此方案合并并清理落选方案']) {
      expect(html).toContain(text);
    }
    expect(html).toMatch(/type="checkbox"[^>]*checked[^>]*\/>合并后自动清理落选方案 Worktree 与记录/);
    expect(render(createElement(TaskInspector, { task: a, review: done }), tasks)).toContain('赛马对比');
    const winner: Task = { ...a, status: 'completed', mergedTargetCommit: 'merged' };
    expect(render(createElement(TaskInspector, { task: winner, review: done }), [winner])).not.toContain('赛马对比');
    const fix = render(createElement(ReviewFixModal, { task: a, project, done, close: done }), tasks);
    expect(fix).not.toContain('Squash 合并到');
    expect(fix).toContain('新任务不包含未合并的改动');
    const kept = render(createElement(RaceComparePanel, { selected: winner, tasks: [winner, b] }));
    expect(kept).toContain('已采纳');
    expect(kept).toContain('删除落选方案');
    expect(kept).not.toContain('采纳此方案合并');
    expect(render(createElement(ReviewMergeView, { done }), [a, { ...b, raceId: 'another' }])).not.toContain('同场赛马对比');
  });

  it('blocks stale repair drafts when the original task starts another turn', () => {
    const current: Task = { ...reviewed, status: 'running', canPrompt: true };
    const html = render(createElement(ReviewFixModal, { task: reviewed, project, done, close: done }), [current]);
    expect(html).toContain('任务已更新');
    expect(html).toMatch(/<button class="primary" disabled/);
  });

  it('sends ordered fallbacks, race and adoption options and requests async adoption only', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({}));
    vi.stubGlobal('fetch', fetchMock);
    const api = createApi();
    const automation = { fallbackProviderIds: ['other', 'codex'], autoReviewLoop: false, autoReviewMaxRounds: 2 };
    const race = { ...automation, projectId: 'p', title: 'test', prompt: 'test', providerIds: ['codex', 'review'] };
    const adopt = { winnerTaskId: 'id', strategy: 'squash', cleanupLosers: false } as const;
    await api.dispatchRace(race);
    await api.adoptRace('a/b', adopt);
    await api.prompt('t', 'edit', automation);
    expect(fetchMock.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body)), new Headers(init?.headers).get('Prefer')]))
      .toEqual([['/api/v1/races', race, null], ['/api/v1/races/a%2Fb/adopt', adopt, 'respond-async'],
        ['/api/v1/tasks/t/prompt', { prompt: 'edit', ...automation }, null]]);
  });

  it('filters review choices by policy and executor and distinguishes inheritance from off', () => {
    const selector = render(createElement(AutoReviewSelect, { value: undefined, change: done, exclude: 'codex' }));
    expect(selector).toContain('跟随项目默认（CLI review）');
    expect(selector).toContain('关闭');
    expect(selector).not.toMatch(/CLI codex|CLI training/);
    const registration = render(createElement(AutoReviewSelect, { value: null, change: done, projectPolicy: 'training_allowed' }));
    expect(registration).toContain('CLI training');
    expect(registration).not.toContain('跟随项目默认');
    expect(render(createElement(QuickTaskForm, { done }))).toContain('跟随项目默认（CLI review）');
    expect(render(createElement(PlanStudioView, { done, register: done }))).toContain('跟随项目默认（CLI review）');
    const modal = render(createElement(ProjectModal, { close: done }));
    expect(modal.match(/默认自动交叉审阅/g)).toHaveLength(2);
    for (const text of ['保存项目设置', '检测目录', '自动初始化并创建初始提交']) expect(modal).toContain(text);
  });

  it('explains missing paths, files, new folders, unborn branches and valid roots', () => {
    const directory = { exists: true, isDirectory: true, isRepo: false, hasCommits: false };
    const hint = (info: Parameters<typeof RepositoryHint>[0]['info']) => render(createElement(RepositoryHint, { info }));
    expect(hint({ ...directory, exists: false, isDirectory: false })).toContain('目录不存在');
    expect(hint({ ...directory, isDirectory: false })).toContain('指向文件');
    expect(hint(directory)).toContain('尚未初始化 Git');
    const unborn = { ...directory, isRepo: true, currentBranch: 'dev' };
    expect(hint(unborn)).toContain('尚无初始提交');
    expect(hint({ ...unborn, hasCommits: true })).toContain('已是有效 Git 仓库（分支 dev）');
  });

  it('retains the latest actual reviewer over WS, pre-fills an editable Chinese fix, and uses changed files only as fallback', async () => {
    expect(push({ type: 'task_updated', version, task: reviewed })).toMatchObject({ task: reviewed });
    const draft = reviewFixDraft(reviewed, configured, providers);
    expect(draft).toMatchObject({ title: '按审阅意见修复：Test', providerId: 'codex', autoReviewProviderId: 'other' });
    expect(draft.prompt).toContain('请逐项核对');
    expect(draft.prompt).toContain(reviewed.reviewSummary);
    for (const reviewProviderId of ['codex', 'training', 'missing']) {
      expect(reviewFixDraft({ ...reviewed, reviewProviderId }, configured, providers).autoReviewProviderId).toBeUndefined();
    }
    const diff = vi.fn(async () => ({
      patch: '', isClean: false, files: ['a.ts', 'src/中文.ts', 'a.ts'].map(path => ({ path, status: 'M', additions: 1, deletions: 0 })),
    }));
    expect(await reviewFixScope({ diff }, reviewed)).toEqual(['src']);
    expect(diff).not.toHaveBeenCalled();
    expect(await reviewFixScope({ diff }, { ...reviewed, writeScope: [] })).toEqual(['a.ts', 'src/中文.ts']);
    expect(render(createElement(ReviewMergeView, { done }))).toContain('按审阅意见一键派发修复');
    const html = render(createElement(ReviewFixModal, { task: reviewed, project, done, close: done }));
    expect(html).toMatch(/type="checkbox"[^>]*checked/);
    for (const text of ['Squash 合并到', 'main', draft.title, '执行 Provider', '自动交叉审阅', '写入范围', '任务指令', '修复空值处理']) {
      expect(html).toContain(text);
    }
  });

  it('validates before merging, stops on merge failure and supports retry without another squash', async () => {
    const api = createApi();
    const merge = vi.spyOn(api, 'merge').mockRejectedValueOnce(new Error('conflict'))
      .mockResolvedValue({ task: { ...reviewed, status: 'completed' }, commit: 'tip' });
    const dispatch = vi.spyOn(api, 'dispatchTask').mockRejectedValueOnce(new Error('offline')).mockResolvedValue(task);
    const input = { ...reviewFixDraft(reviewed, project, providers), title: 'edited', writeScope: ['src'], autoReviewProviderId: null };
    const first = { taskId: reviewed.id, onMerged: vi.fn() };
    await expect(dispatchReviewFix(api, { ...input, writeScope: ['../unsafe'] }, first)).rejects.toThrow('写入范围');
    await expect(dispatchReviewFix(api, { ...input, fallbackProviderIds: ['dup', 'dup'] }, first)).rejects.toThrow('备选');
    await expect(dispatchReviewFix(api, { ...input, autoReviewMaxRounds: 0 }, first)).rejects.toThrow('审阅');
    expect(merge).not.toHaveBeenCalled();
    await expect(dispatchReviewFix(api, input, first)).rejects.toThrow('conflict');
    expect(dispatch).not.toHaveBeenCalled();
    expect(first.onMerged).not.toHaveBeenCalled();
    await expect(dispatchReviewFix(api, input, first)).rejects.toThrow('offline');
    expect(merge).toHaveBeenCalledWith(task.id, { strategy: 'squash', cleanup: true });
    expect(first.onMerged).toHaveBeenCalledOnce();
    expect(first.onMerged.mock.invocationCallOrder[0]).toBeLessThan(dispatch.mock.invocationCallOrder[0]!);
    expect(await dispatchReviewFix(api, input)).toBe(task);
    expect(merge).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenLastCalledWith(input);
  });

  it('maps project inspection, initialization, PATCH and all three reviewer choices to JSON', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({}));
    vi.stubGlobal('fetch', fetchMock);
    const api = createApi();
    const { repoPath } = project;
    await api.inspectRepository(repoPath);
    await api.createProject({ name: 'new', repoPath, initGit: true, autoReviewProviderId: 'review' });
    await api.updateProject('p/q', { autoReviewProviderId: null });
    await api.dispatchPlan('p', { autoReviewProviderId: undefined });
    await api.dispatchPlan('p', { autoReviewProviderId: 'review' });
    const data = { projectId: 'p', title: 't', prompt: 'fix', providerId: 'codex', autoReviewProviderId: null };
    await api.dispatchTask(data);
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method, JSON.parse(String(init?.body))])).toEqual([
      ['/api/v1/projects/inspect-repo', 'POST', { repoPath }],
      ['/api/v1/projects', 'POST', { name: 'new', repoPath, initGit: true, autoReviewProviderId: 'review' }],
      ['/api/v1/projects/p%2Fq', 'PATCH', { autoReviewProviderId: null }],
      ['/api/v1/plans/p/dispatch', 'POST', {}],
      ['/api/v1/plans/p/dispatch', 'POST', { autoReviewProviderId: 'review' }],
      ['/api/v1/tasks', 'POST', data],
    ]);
  });

  it('defaults ReviewFixModal to in-place revision when reviewing task canPrompt is true', async () => {
    const revisable: Task = { ...reviewed, canPrompt: true, canOpenTerminal: true };
    function renderRevisable(child: ReactNode) {
      function Workspace() {
        const desk = useDeskModel('');
        const value = {
          ...desk, task: revisable, tasks: [revisable], project: configured,
          state: { ...desk.state, projects: [configured], providers, projectId: configured.id },
        };
        return createElement(DeskContext.Provider, { value }, child);
      }
      return renderToStaticMarkup(createElement(Workspace));
    }
    expect(renderRevisable(createElement(ReviewMergeView, { done }))).toContain('一键发回原任务原地修复');
    const modal = renderRevisable(createElement(ReviewFixModal, { task: revisable, project: configured, done, close: done }));
    expect(modal).toContain('在原任务 / 当前 Worktree 原地修复（推荐）');
    expect(modal).toContain('确认原地修复');
    expect(renderRevisable(createElement(TaskInspector, { task: revisable, review: done }))).toContain('原地继续修改');
    const promptSpy = vi.fn(async () => ({ queued: true as const, mode: 'revise' as const }));
    await expect(reviseFromReview({ prompt: promptSpy }, revisable.id, { prompt: '  ', providerId: 'codex' })).rejects.toThrow();
    await reviseFromReview({ prompt: promptSpy }, revisable.id, {
      prompt: '修复海鸥翅膀延迟', providerId: 'codex', autoReviewProviderId: 'other',
    });
    expect(promptSpy).toHaveBeenCalledWith(revisable.id, '修复海鸥翅膀延迟', {
      providerId: 'codex', autoReviewProviderId: 'other',
    });
  });

  it('handles task_deleted frames cleanly and shows delete button only on non-active tasks', async () => {
    const frame = push({ type: 'task_deleted', version, taskId: task.id });
    expect(frame).toEqual({ type: 'task_deleted', version, taskId: task.id });
    const failedTask: Task = { ...task, status: 'failed', canPrompt: false, canOpenTerminal: false };
    const otherTask: Task = { ...task, id: 't2', status: 'completed', canPrompt: false, canOpenTerminal: false };
    const withEvents: State = {
      ...initialState, projectId: project.id, taskId: failedTask.id, tasks: [failedTask, otherTask],
      events: { [failedTask.id]: [event] }, lastSeq: { [failedTask.id]: 1 }, eventOrder: [failedTask.id],
    };
    const after = reducer(withEvents, frame);
    expect(after.tasks.map(t => t.id)).toEqual(['t2']);
    expect(after.events[failedTask.id]).toBeUndefined();
    expect(after.taskId).toBe('t2');
    expect(render(createElement(TaskInspector, { task: failedTask, review: done }))).toContain('删除');
    expect(render(createElement(TaskInspector, { task, review: done }))).not.toContain('>删除<');
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const api = createApi();
    await api.deleteTask('t', true);
    await api.deleteTask('t', false);
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['/api/v1/tasks/t?cleanup=1', 'DELETE'],
      ['/api/v1/tasks/t', 'DELETE'],
    ]);
  });
});

describe('real-time workspace', () => {
  it('follows the winner across live deletes and reconnects, discarding late selections and history', () => {
    const loser = { ...task, raceId: 'race' };
    const winner: Task = { ...loser, id: 'winner', status: 'completed', mergedTargetCommit: 'commit' };
    const unrelated = { ...task, id: 'unrelated' };
    const other = { ...winner, id: 'other', projectId: 'outside' };
    const before: State = {
      ...initialState, projects: [project], projectId: project.id, taskId: loser.id, tasks: [loser, winner, unrelated, other],
      pending: [request], events: { t: [event] }, lastSeq: { t: 5 }, eventOrder: ['t'],
    };
    const deletion = push({ type: 'task_deleted', version, taskId: loser.id });
    const live = reducer(before, deletion);
    const reconnected = reducer(before, { type: 'snapshot', snapshot: { tasks: [winner, unrelated, other], pending: [] }, concurrent: [] });
    const replay = reducer(before, { type: 'snapshot', snapshot: { tasks: before.tasks }, concurrent: [deletion] });
    const tasksOnly = reducer(before, { type: 'snapshot', snapshot: { tasks: reconnected.tasks }, concurrent: [] });
    for (const after of [live, reconnected, replay, tasksOnly]) {
      expect(selectedTask(after)).toEqual(winner);
      expect(after).toMatchObject({ events: {}, lastSeq: {}, eventOrder: [], pending: [] });
      expect(reducer(after, { type: 'history', id: loser.id, events: [event], concurrent: [] })).toBe(after);
      expect(reducer(after, { type: 'task', id: loser.id })).toBe(after);
      expect(reducer(after, { type: 'task', id: other.id })).toBe(after);
    }
    expect(reducer({ ...before, taskId: unrelated.id }, deletion).taskId).toBe(unrelated.id);
  });

  it('rejects invalid command argv before dispatch', () => {
    for (const command of [['no\nexec'], ['node', 'arg\0']]) {
      expect(() => executionOptions({ command: JSON.stringify(command), budget: '' })).toThrow('可执行文件');
    }
  });

  it('inserts queued and planning tasks once and updates capabilities over WS', () => {
    let state: State = { ...initialState, projects: [project], projectId: project.id };
    for (const status of ['planning', 'queued'] as const) {
      const created = { ...task, id: status, status, canPrompt: false, canOpenTerminal: false };
      state = reducer(state, push({ type: 'task_updated', version, task: created }));
      state = reducer(state, push({ type: 'task_updated', version, task: created }));
    }
    expect(state.tasks.map(t => t.status)).toEqual(['planning', 'queued']);
    state = reducer(state, push({ type: 'task_updated', version, task: {
      ...task, id: 'queued', canPrompt: true, canOpenTerminal: true,
    } }));
    expect(state.tasks).toHaveLength(2);
    expect(state.tasks[1]).toMatchObject({ status: 'running', canPrompt: true, canOpenTerminal: true });
    expect(state.taskId).toBe('planning');
  });

  it('orders REST and WS by durable seq and preserves identical same-millisecond chunks', () => {
    let state = initialState;
    for (const seq of [12, 10, 12, 11]) state = reducer(state, push({ type: 'event_push', version, seq, event }));
    state = reducer(state, { type: 'history', id: task.id, events: [9, 10, 11].map(seq => ({ ...event, seq })), concurrent: [] });
    expect(state.events.t?.map(row => row.seq)).toEqual([9, 10, 11, 12]);
    expect(state.lastSeq.t).toBe(12);
    const mixed = joinEvents([{ ...event, seq: 12 }, { ...event, text: 'legacy' }], [
      { ...event, seq: 10 }, { ...event, seq: 12 }, { ...event, seq: 11 },
    ]);
    expect(mixed.map(row => row.seq)).toEqual([10, undefined, 11, 12]);
    expect(() => push({ type: 'event_push', version, seq: -1, event })).toThrow();
    const usage = push({ type: 'event_push', version, seq: 13, event: {
      ...context, kind: 'usage', usage: { inputTokens: 1, outputTokens: 2 },
    } });
    expect(reducer(reducer(state, usage), usage).usageRevision).toBe(1);
  });

  it('caps both the stream and the task LRU while pinning the selected task and evicting stale cursors', () => {
    let state: State = { ...initialState, taskId: task.id };
    const append = (taskId: string, seq: number) => {
      state = reducer(state, { type: 'event_push', version, seq, event: { ...event, taskId } });
    };
    for (let seq = 1; seq <= 650; seq++) append(task.id, seq);
    for (let i = 0; i < 23; i++) append('task' + i, 651 + i);
    append('task0', 680);
    append('task23', 681);
    expect(state.events.t).toHaveLength(600);
    expect(state.events.t?.[0]?.seq).toBe(51);
    expect(state.events.task0).toHaveLength(2);
    expect(state.events.task1).toBeUndefined();
    expect(state.lastSeq.task1).toBeUndefined();
    expect(Object.keys(state.events)).toHaveLength(24);
    expect(Object.keys(state.lastSeq)).toHaveLength(24);
  });

  it('renders the inspector with real capability checks even during running setup or after cleanup', () => {
    function Inspector(props: Task) {
      return createElement(DeskContext.Provider, { value: useDeskModel('') },
        createElement(TaskInspector, { task: props, review: () => undefined }));
    }
    const render = (enabled: boolean) => renderToStaticMarkup(createElement(Inspector, {
      ...task, worktreePath: 'previous-path', canPrompt: enabled, canOpenTerminal: enabled,
    }));
    const disabled = render(false);
    expect(disabled).toMatch(/<button disabled="" title="工作树尚未创建或已清理"/);
    expect(disabled).toMatch(/<textarea[^>]*disabled=""[^>]*当前没有可追加指令/);
    expect(render(true)).toMatch(/<button title="查看终端命令"/);
    expect(render(true)).not.toMatch(/<textarea[^>]*disabled/);
  });

  it('publishes available resources before a slow one and preserves previous data on isolated failures', async () => {
    const api = createApi();
    let finish!: (nodes: NodeDescriptor[]) => void;
    vi.spyOn(api, 'nodes').mockReturnValue(new Promise(resolve => { finish = resolve; }));
    vi.spyOn(api, 'projects').mockResolvedValue([project]);
    vi.spyOn(api, 'providers').mockResolvedValue([]);
    vi.spyOn(api, 'tasks').mockRejectedValue(new Error('413'));
    vi.spyOn(api, 'health').mockResolvedValue({ ok: true, version, nodeId: 'local-win' });
    vi.spyOn(api, 'approvals').mockResolvedValue({ pending: [request], history: [] });
    let state: State = { ...initialState, tasks: [task] };
    const errors: string[] = [];
    const done = syncSnapshot(api, (_resource, snapshot, error) => {
      if (error) errors.push(error);
      else state = reducer(state, { type: 'snapshot', snapshot, concurrent: [] });
    });
    await vi.waitUntil(() => state.pending.length === 1);
    expect(state.projects).toEqual([project]);
    expect(state.tasks).toEqual([task]);
    expect(errors).toEqual(['任务同步失败 · 413']);
    finish([node]);
    await done;
    expect(state.nodes).toEqual([node]);
  });

  it('selects the active project, updates tasks and nodes and groups only the current project', () => {
    const state = reducer(initialState, { type: 'snapshot', concurrent: [], snapshot: {
      projects: [project], tasks: [task, { ...task, id: 'other', projectId: 'q' }], providers: [], nodes: [], pending: [],
    } });
    expect(selectedProject(state)).toEqual(project);
    const next = reducer(state, push({ type: 'task_updated', version, task: { ...task, status: 'reviewing' } }));
    expect(groupTasks(projectTasks(next)).map(g => g.tasks.length)).toEqual([0, 0, 1, 0]);
    expect(next.tasks).toHaveLength(2);
    expect(state.tasks[0]?.status).toBe('running');
    const online = reducer(next, push({ type: 'node_heartbeat', version, node }));
    const offline = reducer(online, push({ type: 'node_heartbeat', version, node: { ...node, status: 'offline' } }));
    expect(offline.nodes.map(n => n.status)).toEqual(['offline']);
  });

  it('deduplicates approval requests and does not resurrect a decision racing a snapshot', () => {
    const start = push({ type: 'approval_request', version, request });
    const finish = push({ type: 'approval_decision', version, decision });
    const state = reducer(reducer(initialState, start), start);
    expect(pendingCount(state)).toBe(1);
    expect(pendingCount(reducer(state, finish))).toBe(0);
    expect(pendingCount(reducer(state, { type: 'snapshot', snapshot: state, concurrent: [finish] }))).toBe(0);
  });

  it('keeps the inspected task selected across new arrivals and concurrent status changes', () => {
    const snapshot = { projects: [project], tasks: [task], providers: [], nodes: [], pending: [] };
    const initial = reducer(initialState, { type: 'snapshot', snapshot, concurrent: [] });
    const updated = reducer(initial, { type: 'snapshot', snapshot, concurrent: [
      { type: 'task_updated', version, task: { ...task, status: 'awaiting_approval' } },
      { type: 'task_updated', version, task: { ...task, id: 'new' } },
    ] });
    expect(selectedTask(updated)).toMatchObject({ id: task.id, status: 'awaiting_approval' });
    expect(selectedTask(reducer(updated, { type: 'task', id: 'new' }))?.id).toBe('new');
  });

  it('disallows providers marked training_allowed for private projects', () => {
    const provider = {
      id: 'model', displayName: 'Model', tier: 'L1', headless: null,
      acp: { command: 'model', transport: 'stdio', args: [] },
      defaults: { billingMode: 'api', dataPolicy: 'training_allowed' },
      configTargets: { rulesFile: 'AGENTS.md', skillsDir: 'skills', mcpFormat: 'codex-toml' },
    } satisfies ProviderManifest;
    expect(blocked(project, provider)).toBe(true);
    expect(blocked({ ...project, dataPolicy: 'training_allowed' }, provider)).toBe(false);
  });

  it('buffers event_push per task and reconciles repeated chunks without removing valid duplicate tokens', () => {
    const message = push({ type: 'event_push', version, event });
    const state = reducer(reducer(initialState, message), message);
    expect(state.events.t).toEqual([event, event]);
    const last = { ...event, text: '!' };
    expect(joinEvents([event, event], [event, last])).toEqual([event, event, last]);
    const other = reducer(state, { type: 'event_push', version, event: { ...event, taskId: 'u' } });
    expect(other.events.u).toHaveLength(1);
    expect(other.events.t).toHaveLength(2);
    expect(joinEvents(Array<AgentEvent>(650).fill(event), [])).toHaveLength(600);
    expect(() => parseFrame('{"version":"0.1.0","type":"event_push","event":{}}')).toThrow();
  });

  it('matches portable subtree conflicts while respecting transitive dependencies and path boundaries', () => {
    const part = (id: string, path: string, dependsOn: string[] = []) => ({ id, writeScope: [path], dependsOn });
    const first = part('one', 'src\\Web/');
    const second = part('two', 'src/web/index.ts');
    expect(detectScopeConflicts([first, second, part('three', 'src/website')]))
      .toEqual([{ path: 'src/web/index.ts', subtaskIds: ['one', 'two'] }]);
    expect(detectScopeConflicts([first, part('two', 'docs', ['one']), part('three', 'src/web', ['two'])])).toEqual([]);
  });

  it('parses CRLF patches, file metadata, line numbers, and content beginning with repeated signs', () => {
    const lines = parseDiff('--- a/file\r\n+++ b/file\r\n@@ -8,2 +5,2 @@\r\n keep\r\n--- drop\r\n+++ add');
    expect(lines.map(l => l.kind)).toEqual(['meta', 'meta', 'hunk', 'context', 'remove', 'add']);
    expect(lines[4]).toMatchObject({ text: '--- drop', old: 9 });
    expect(lines[5]?.next).toBe(6);
  });
});

describe('REST contract', () => {
  it('requests only pending approvals and pages forward from the last REST cursor', async () => {
    const fetchMock = vi.fn<typeof fetch>(async url => {
      if (String(url).includes('afterSeq=10&')) return Response.json(Array.from({ length: 200 }, (_, i) => ({ seq: 11 + i, event })));
      return Response.json([]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const api = createApi();
    await api.approvals();
    await loadEvents(api, 't');
    await loadEvents(api, 't', 10);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/v1/approvals?status=pending', '/api/v1/tasks/t/events?limit=200',
      '/api/v1/tasks/t/events?afterSeq=10&limit=200', '/api/v1/tasks/t/events?afterSeq=210&limit=200',
    ]);
  });

  it('resumes with the latest display buffer after a long offline gap', async () => {
    const api = createApi();
    const get = vi.spyOn(api, 'events').mockImplementation(async (_id, { afterSeq, limit } = {}) =>
      Array.from({ length: limit ?? 200 }, (_, i) => ({ seq: (afterSeq ?? 400) + i + 1, event })));
    const rows = await loadEvents(api, 't', 1);
    expect(get).toHaveBeenCalledTimes(4);
    expect(rows).toHaveLength(600);
    expect(rows.at(-1)?.seq).toBe(1000);
  });

  it('reuses the same key on ambiguous failures, polls 202 responses and surfaces operation errors', async () => {
    vi.useFakeTimers();
    const accepted = { operationId: 'op', status: 'running' };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({}, { status: 504 }))
      .mockResolvedValueOnce(Response.json(accepted, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ ...accepted, status: 'completed', result: task }))
      .mockResolvedValueOnce(Response.json(accepted, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ ...accepted, status: 'failed', httpStatus: 409,
        error: { code: 'INVALID_STATE', message: 'busy' } }));
    vi.stubGlobal('fetch', fetchMock);
    const api = createApi();
    await expect(api.review('t', 'other')).rejects.toMatchObject({ status: 504 });
    const result = api.review('t', 'other');
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toEqual(task);
    const failure = expect(api.review('t', 'other')).rejects.toMatchObject({ status: 409, code: 'INVALID_STATE' });
    await vi.advanceTimersByTimeAsync(1000);
    await failure;
    const headers = (i: number) => new Headers(fetchMock.mock.calls[i]![1]?.headers);
    expect(headers(0).get('Prefer')).toBe('respond-async');
    expect(headers(0).get('Idempotency-Key')).toBeTruthy();
    expect(headers(1).get('Idempotency-Key')).toBe(headers(0).get('Idempotency-Key'));
    expect(headers(3).get('Idempotency-Key')).not.toBe(headers(0).get('Idempotency-Key'));
    expect(fetchMock.mock.calls[2]![0]).toBe('/api/v1/operations/op');
  });

  it('uses same-origin paths, encodes IDs/queries, preserves zero, and sets the optional Bearer token', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json([]));
    vi.stubGlobal('fetch', fetchMock);
    const api = createApi('test-token');
    await api.events('task/a', { afterSeq: 0, limit: 50 });
    await api.usage({ providerId: 'codex', projectId: '项目 & 1', taskId: undefined });
    await createApi().health();
    const calls = fetchMock.mock.calls;
    expect(calls[0]?.[0]).toBe('/api/v1/tasks/task%2Fa/events?afterSeq=0&limit=50');
    expect(new Headers(calls[0]?.[1]?.headers).get('Authorization')).toBe('Bearer test-token');
    const url = new URL(String(calls[1]?.[0]), 'http://localhost');
    expect(url.pathname).toBe('/api/v1/telemetry/usage');
    expect(Object.fromEntries(url.searchParams)).toEqual({ providerId: 'codex', projectId: '项目 & 1' });
    expect(new Headers(calls[2]?.[1]?.headers).has('Authorization')).toBe(false);
  });

  it('uses strict payloads for plan execution and approval and accepts empty DELETE responses', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => init?.method === 'DELETE'
      ? new Response(null, { status: 204 }) : Response.json({}));
    vi.stubGlobal('fetch', fetchMock);
    const api = createApi();
    await api.dispatchPlan('p', executionOptions({ command: '["node","test suite.js"]', budget: '0' }));
    await api.decide('r', { decision: 'deny', decidedVia: 'mobile', reason: '跳过' });
    await expect(api.deleteAsset('rules', 'x')).resolves.toBeUndefined();
    const calls = fetchMock.mock.calls;
    expect(calls[0]?.[0]).toBe('/api/v1/plans/p/dispatch');
    expect(JSON.parse(String(calls[0]?.[1]?.body))).toEqual({ verifyCommand: ['node', 'test suite.js'], budgetLimitUsd: 0 });
    expect(calls[1]?.[0]).toBe('/api/v1/approvals/r/decide');
    expect(JSON.parse(String(calls[1]?.[1]?.body))).toEqual({ decision: 'deny', decidedVia: 'mobile', reason: '跳过' });
    expect(calls[2]?.[1]).toMatchObject({ method: 'DELETE', body: undefined });
  });

  it('reports daemon AgentDeskError bodies, validation paths and non-JSON proxy errors', async () => {
    const error = { code: 'SCOPE_CONFLICT', message: 'Conflicting write scope' };
    const issues = [{ path: ['subtasks', 1, 'prompt'], code: 'invalid_type' }];
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json(error, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ code: 'INVALID_INPUT', message: 'Invalid request', issues }, { status: 400 }))
      .mockResolvedValueOnce(new Response('upstream offline', { status: 502 })));
    const api = createApi();
    await expect(api.dispatchPlan('p')).rejects.toMatchObject({ ...error, status: 409 });
    await expect(api.createPlan({ objective: 'test', projectId: 'p', subtasks: [] })).rejects.toMatchObject({ issues });
    await expect(api.health()).rejects.toMatchObject({ status: 502, code: 'HTTP_ERROR' });
  });

  it('maps task actions, plan generation and provider probing to the daemon paths and body shapes', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({}));
    vi.stubGlobal('fetch', fetchMock);
    const api = createApi();
    const generate = { projectId: 'p', objective: 'test', plannerProviderId: 'codex' };
    const merge = { strategy: 'squash', cleanup: true, commitMessage: 'reviewed' } as const;
    await api.generatePlan(generate);
    await api.probe('codex');
    await api.prompt('t', 'test');
    await api.review('t', 'reviewer');
    await api.merge('t', merge);
    await api.cancel('t');
    await api.terminal('t');
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method,
      init?.body && JSON.parse(String(init.body))])).toEqual([
      ['/api/v1/plans/generate', 'POST', generate],
      ['/api/v1/providers/probe', 'POST', { providerId: 'codex' }],
      ['/api/v1/tasks/t/prompt', 'POST', { prompt: 'test' }],
      ['/api/v1/tasks/t/review', 'POST', { reviewerProviderId: 'reviewer' }],
      ['/api/v1/tasks/t/merge', 'POST', merge],
      ['/api/v1/tasks/t/cancel', 'POST', {}],
      ['/api/v1/tasks/t/terminal', 'GET', undefined],
    ]);
  });
});

describe('relay readiness', () => {
  it.each(['client', ''])('tracks cloud control independently of Windows worker heartbeats (token "%s")', token => {
    const socket = { onopen: vi.fn(), onmessage: vi.fn(), send: vi.fn(), close: vi.fn() };
    vi.stubGlobal('WebSocket', class { constructor() { return socket; } });
    vi.stubGlobal('window', { location: { href: 'https://example.test/' } });
    let health: State['health'];
    const onStatus = vi.fn();
    const client = connectSocket({ token, primaryNodeId: () => health?.nodeId, onPush: vi.fn(), onStatus, onError: vi.fn() });
    const heartbeat = (id: NodeDescriptor['id'], status: NodeDescriptor['status']) => socket.onmessage({
      data: JSON.stringify({ type: 'node_heartbeat', version, node: { ...node, id, os: id === 'local-win' ? 'win32' : 'linux', status } }),
    });
    socket.onopen();
    heartbeat('local-win', 'offline');
    health = { ok: true, version, nodeId: 'oci-phoenix' };
    heartbeat('oci-phoenix', 'online');
    heartbeat('local-win', 'offline');
    expect(onStatus.mock.calls).toEqual([['online']]);
    heartbeat('oci-phoenix', 'offline');
    heartbeat('local-win', 'online');
    expect(onStatus.mock.calls).toEqual([['online'], ['offline']]);
    heartbeat('oci-phoenix', 'online');
    expect(onStatus.mock.calls).toEqual([['online'], ['offline'], ['online']]);
    client.close();
  });

  it('imports a hash token and immediately removes it from browser history', () => {
    const replaceState = vi.fn(), setItem = vi.fn();
    vi.stubGlobal('window', {});
    vi.stubGlobal('location', { hash: '#token=test%2Btoken', pathname: '/', search: '?view=1' });
    vi.stubGlobal('localStorage', { setItem });
    vi.stubGlobal('history', { replaceState });
    expect(readToken()).toBe('test+token');
    expect(setItem).toHaveBeenCalledWith('agentdesk.relayToken', 'test+token');
    expect(replaceState).toHaveBeenCalledWith(undefined, '', '/?view=1');
  });

  it('authenticates optional relay connections, sends exact decisions, backs off and stops on close', () => {
    vi.useFakeTimers();
    const sockets: Socket[] = [];
    class Socket {
      static OPEN = 1;
      readyState = 1;
      onopen?: () => void;
      onclose?: () => void;
      onmessage?: (event: { data: string }) => void;
      send = vi.fn();
      close = () => this.onclose?.();
      constructor(readonly url: URL) { sockets.push(this); }
    }
    vi.stubGlobal('WebSocket', Socket);
    vi.stubGlobal('window', { location: { href: 'https://example.test/' } });
    const handlers = { onPush: vi.fn(), onStatus: vi.fn(), onError: vi.fn() };
    const client = connectSocket({ token: 'test', ...handlers });
    const first = sockets[0]!;
    first.onopen?.();
    expect(first.url.href).toBe('wss://example.test/ws');
    expect(JSON.parse(first.send.mock.calls[0]![0])).toEqual({ type: 'auth', version, token: 'test' });
    first.onmessage?.({ data: JSON.stringify({ type: 'node_heartbeat', version,
      node: { ...node, id: 'oci-phoenix', os: 'linux', status: 'offline' } }) });
    expect(handlers.onStatus.mock.calls).toEqual([['online']]);
    for (const status of ['offline', 'online', 'online']) {
      first.onmessage?.({ data: JSON.stringify({ type: 'node_heartbeat', version, node: { ...node, status } }) });
    }
    expect(handlers.onStatus.mock.calls).toEqual([['online'], ['offline'], ['online']]);
    client.decide(decision, 'mobile');
    expect(JSON.parse(first.send.mock.calls[1]![0])).toEqual({ type: 'approval_decision', version, decision, decidedVia: 'mobile' });
    first.close();
    vi.advanceTimersByTime(750);
    sockets[1]!.close();
    vi.advanceTimersByTime(1499);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);
    client.close();
    vi.runAllTimers();
    expect(sockets).toHaveLength(3);
    const local = connectSocket({ token: '', ...handlers });
    sockets[3]!.onopen?.();
    expect(sockets[3]!.send).not.toHaveBeenCalled();
    local.close();
  });
});

describe('console navigation and presentation', () => {
  type Control = {
    children?: ReactNode; className?: string; 'aria-label'?: string;
    onClick?: () => void; onChange?: (event: { target: { value: string } }) => void;
    onKeyDown?: (event: { key: string; nativeEvent: { isComposing: boolean } }) => void;
  };
  // Like the inspector tests, use render-phase updates for one interaction per SSR pass.
  function exercise(view: () => ReactNode, ...steps: ((find: (label: string) => Control) => void)[]) {
    function Controls() {
      const tree = view();
      const step = steps.shift();
      if (step) {
        const inputs = new Map<string, Control>();
        function visit(nodes: ReactNode) {
          Children.forEach(nodes, child => {
            if (!isValidElement<Control>(child)) return;
            const key = child.props['aria-label'] ?? child.props.className;
            if (key) inputs.set(key, child.props);
            visit(child.props.children);
          });
        }
        visit(tree);
        step(label => inputs.get(label)!);
      }
      return tree;
    }
    function Workspace() {
      const desk = useDeskModel('');
      const state = { ...desk.state, tasks: [task], projects: [project], pending: [request] };
      return createElement(DeskContext.Provider, { value: { ...desk, state } }, createElement(Controls));
    }
    const html = renderToStaticMarkup(createElement(Workspace));
    expect(steps).toHaveLength(0);
    return html;
  }

  it('groups the eight views, switches active view and keeps accessible names on the collapsed rail', () => {
    expect(views.map(v => v.label)).toEqual(['驾驶舱', '任务控制台', '计划工作室', '审阅与合并', '定时与汇报', '资产中心', '长期记忆库', '用量与节点']);
    function navigation() {
      const [view, navigate] = useState(0);
      return Sidebar({ view, navigate, settings: vi.fn(), preview: false, toggle: vi.fn() });
    }
    const initial = exercise(navigation);
    for (const label of ['长期记忆库', '用量与节点']) {
      expect(exercise(navigation, find => find(label).onClick!())).toContain('aria-label="' + label + '" aria-pressed="true"');
    }
    for (const group of ['核心生产', '自动化调度', '模型与资产', '运维管理']) expect(initial).toContain(group);
    expect(initial).toContain('aria-label="驾驶舱" aria-pressed="true"');
    expect(initial).toContain('class="count amber">1');
    const rail = exercise(navigation, find => find('资产中心').onClick!(), find => find('收起侧栏').onClick!());
    expect(rail).toContain('data-collapsed="true"');
    expect(rail).toContain('aria-label="资产中心" aria-pressed="true"');
    expect(rail).toContain('aria-label="展开侧栏"');
    for (const { label } of views) expect(rail).toContain('aria-label="' + label + '"');
    expect(exercise(navigation, find => find('nav-group-toggle').onClick!())).not.toContain('aria-label="用量与节点"');
  });

  it('defaults to daylight, toggles the theme and restores it safely with or without storage', () => {
    expect(renderToStaticMarkup(createElement(App))).toContain('data-theme="light"');
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
    function button() {
      return ThemeButton(useTheme());
    }
    const dark = exercise(button, find => find('切换主题').onClick!());
    expect(dark).toContain('aria-pressed="true"');
    expect(storage.get('agentdesk.theme')).toBe('dark');
    expect(renderToStaticMarkup(createElement(App))).toContain('data-theme="dark"');
    expect(exercise(button, find => find('切换主题').onClick!())).toContain('aria-pressed="false"');
    expect(readTheme()).toBe('light');
    vi.stubGlobal('localStorage', { getItem() { throw Error(); }, setItem() { throw Error(); } });
    expect(readTheme()).toBe('light');
    expect(storeTheme('dark')).toBe(false);
  });

  it('recognizes Ctrl+K and Cmd+K and filters views, projects, tasks and actions in the command dialog', () => {
    const event = { key: 'K', ctrlKey: true, metaKey: false, altKey: false, isComposing: false };
    expect(commandShortcut(event)).toBe(true);
    expect(commandShortcut({ ...event, ctrlKey: false, metaKey: true })).toBe(true);
    expect(commandShortcut({ ...event, ctrlKey: false })).toBe(false);
    expect(commandShortcut({ ...event, isComposing: true })).toBe(false);
    const openTask = vi.fn();
    const navigate = vi.fn();
    const modal = () => CommandModal({ navigate, openTask, register: vi.fn(), close: vi.fn(),
      dispatchTask: vi.fn(), toggleTheme: vi.fn() });
    const html = exercise(modal);
    expect(html).toContain('<dialog aria-label="快捷命令"');
    for (const text of [...views.map(v => v.label), '注册项目', '生成今日简报', '快速派单', '切换主题', project.name, task.title]) {
      expect(html).toContain(text);
    }
    function search(value: string) {
      return exercise(modal, find => find('搜索功能或任务').onChange!({ target: { value } }));
    }
    expect(search(' miSSion ')).toContain('任务控制台');
    expect(search('CODEX')).toContain(task.title);
    expect(search('CODEX')).not.toContain('快速派单');
    expect(search('生成今日')).not.toContain('任务控制台');
    expect(search('no-results')).toContain('没有匹配');
    expect(search('memory vault')).toContain('长期记忆库');
    exercise(modal,
      find => find('搜索功能或任务').onChange!({ target: { value: '新建 / 查看长期记忆' } }),
      find => find('搜索功能或任务').onKeyDown!({ key: 'Enter', nativeEvent: { isComposing: false } }));
    expect(navigate).toHaveBeenCalledWith(6);
    exercise(modal,
      find => find('搜索功能或任务').onChange!({ target: { value: task.title } }),
      find => find('搜索功能或任务').onKeyDown!({ key: 'Enter', nativeEvent: { isComposing: false } }));
    expect(openTask).toHaveBeenCalledWith(task);
  });

  it('opens a matching memory even when only its body matched the command query', () => {
    const navigate = vi.fn(), close = vi.fn();
    const modal = () => CommandModal({ navigate, close, openTask: vi.fn(), register: vi.fn(),
      dispatchTask: vi.fn(), toggleTheme: vi.fn() });
    const settled = vi.spyOn(deskHooks, 'useDebouncedQuery').mockImplementation(value => value.trim());
    const results = vi.spyOn(deskHooks, 'useResource').mockImplementation(key => ({
      data: key ? [{ id: 'entry', title: '检索策略' }] : undefined, loading: false, reload: vi.fn(),
    }));
    try {
      const html = exercise(modal,
        find => find('搜索功能或任务').onChange!({ target: { value: '  FTS5 ' } }),
        find => find('搜索功能或任务').onKeyDown!({ key: 'Enter', nativeEvent: { isComposing: false } }));
      expect(html).toContain('检索策略');
      expect(navigate).toHaveBeenCalledWith(6, { id: 'entry', query: 'FTS5' });
      expect(close).toHaveBeenCalledOnce();
    } finally {
      results.mockRestore();
      settled.mockRestore();
    }
  });

  it('renders the orbital KPI cards and expandable guides on all four guided pages', () => {
    for (const [page, count] of [
      [createElement(CockpitView, { open: vi.fn(), register: vi.fn() }), 4],
      [createElement(AutomationBriefingView), 3], [createElement(AssetHubView), 3],
      [createElement(MemoryVaultView), 4],
    ] as const) {
      const html = exercise(() => page);
      expect(html.match(/class="hero-card /g)).toHaveLength(count);
      expect(html).toContain('class="hero-card primary-blue"><svg class="orbital-planet"');
      expect(html).toContain('class="guide"');
      expect(html).toContain('aria-expanded="true"');
    }
    const guide = () => GuideCallout({ title: '说明', tips: ['提示'] });
    const toggle = (find: (key: string) => Control) => find('ghost ml-auto').onClick!();
    expect(exercise(guide, toggle)).toMatch(/aria-expanded="false".*展开.*<ul [^>]*hidden/);
    expect(exercise(guide, toggle, toggle)).toContain('aria-expanded="true"');
  });
});

describe('SSR shell', () => {
  it('groups departments, counts a race once and renders live progress and approval actions', () => {
    const tasks: Task[] = [
      { ...task, status: 'completed' },
      { ...task, id: 'a', status: 'reviewing', raceId: 'r' },
      { ...task, id: 'b', status: 'reviewing', raceId: 'r' },
    ];
    const state: State = { ...initialState, projects: [{ ...project, department: 'operations' }], tasks, pending: [request] };
    expect(departmentProgress(state, []).at(-1)).toMatchObject({ id: 'operations', percent: 33, completed: 1 });
    function View() {
      return createElement(DeskContext.Provider, { value: { ...useDeskModel(''), state } },
        createElement(CockpitView, { open: vi.fn(), register: vi.fn() }));
    }
    const html = renderToStaticMarkup(createElement(View));
    for (const label of ['基础设施部', 'aria-valuenow="33"', '去审批', '待你决策', '1 待审批 · 1 待审阅']) expect(html).toContain(label);
    expect(html.match(/采纳方案/g)).toHaveLength(1);
  });

  it('renders automation templates, briefing controls and three future local triggers', () => {
    const recurring = templates.filter(t => t.kind === 'task');
    expect(recurring.map(t => t.reuseSession)).toEqual([true, true, true]);
    expect(recurring.map(t => [t.collectorMode, t.skipLlmIfHealthy])).toEqual([
      ['tech_intel', false], ['ops_health', true], [undefined, undefined],
    ]);
    const schedule = ScheduleSchema.parse({
      ...recurring[0], id: 'daily', enabled: true, projectId: project.id, providerId: 'codex', createdAt: timestamp, updatedAt: timestamp,
    });
    function View() {
      const base = useDeskModel('');
      const ops = ScheduleSchema.parse({ ...schedule, ...recurring[1], id: 'ops' });
      const schedules = { ...base.schedules, data: [schedule, ops] };
      const state = { ...base.state, projects: [project] };
      return createElement(DeskContext.Provider, { value: { ...base, state, schedules } },
        createElement(ScheduleModal, { close: vi.fn(), value: ops }),
        createElement(AutomationBriefingView), createElement(ScheduleModal, { close: vi.fn() }));
    }
    const html = renderToStaticMarkup(createElement(View));
    for (const label of [...templates.map(t => t.name), '每日综合汇报中心', 'Telegram 推送设置', '最近 7 天',
      'checked=""/>在同一个对话线程中持续运行', '单对话续跑',
      '情报采集 · 单轮研判', '运维采集 · 零Token门控', '采集与执行引擎', 'value="ops_health" selected=""',
      'checked=""/>无异常时跳过 AI 调用', '当前项目为 Git 工作树模式', '自动跳过 Git 分支创建',
      '工作日固定时间', '自定义 Cron', '接下来 3 次触发时间', 'type="time"', '同时推送到 Telegram']) expect(html).toContain(label);
    expect(cronPreview('30 7 * * *', new Date(2026, 11, 15, 8)).dates.map(d => d.getDate())).toEqual([16, 17, 18]);
    expect(cronPreview('坏表达式').error).toBeTruthy();
  });

  it('renders all eight desktop views in navigation without accessing browser globals', () => {
    const html = renderToStaticMarkup(createElement(App));
    for (const label of ['驾驶舱', '定时与汇报', '运行中任务', '各部门生产进度', '模型资源池', '快速派单', '任务控制台', '计划工作室', '审阅与合并', '资产中心', '长期记忆库', '用量与节点', '手机预览']) {
      expect(html).toContain(label);
    }
  });

  it('renders mobile approval, task and dispatch navigation', () => {
    const html = renderToStaticMarkup(createElement(App, { initialMobile: true }));
    for (const label of ['移动导航', '驾驶舱', '审批', '任务', '派单', 'MCP', '最新简报', '立即生成首份简报']) expect(html).toContain(label);
    expect(html).not.toContain('手机预览');
  });

  it('formats RMB dual-currency costs, collapses thoughts, renders asset actions, and explains excluded reviewers', () => {
    expect(rmb(1)).toBe('¥7.25');
    expect(dualMoney(0.01)).toContain('¥0.0725 ($0.01)');
    const dshProvider: ProviderManifest = {
      id: 'deepseek-harness', displayName: 'DeepSeek Harness', tier: 'L1',
      acp: { transport: 'stdio', command: 'dsh', args: ['--profile', 'acp'] }, headless: null,
      configTargets: { rulesFile: 'AGENTS.md', skillsDir: '.agents/skills', mcpFormat: 'dsh-cordis-yaml' },
      defaults: { billingMode: 'api', pricingPer1MTokens: { inputUsd: 1.32, outputUsd: 3.96, cacheReadUsd: 0.044 }, dataPolicy: 'private' },
    };
    const codebuddyProvider: ProviderManifest = {
      id: 'codebuddy', displayName: 'CodeBuddy Code (WorkBuddy)', tier: 'L1',
      acp: { transport: 'stdio', command: 'codebuddy', args: ['--acp'] }, headless: null,
      configTargets: { rulesFile: 'AGENTS.md', skillsDir: '.agents/skills', mcpFormat: 'claude-json' },
      defaults: { billingMode: 'subscription', dataPolicy: 'private' },
    };
    const completedChat: Task = {
      ...task, id: 'chat-1', providerId: 'deepseek-harness', status: 'completed', canPrompt: true, canOpenTerminal: true,
    };
    const events: AgentEvent[] = [
      { taskId: 'chat-1', sessionId: 's1', timestamp, kind: 'message', channel: 'thought', text: 'Internal chain of thought' },
      { taskId: 'chat-1', sessionId: 's1', timestamp, kind: 'message', channel: 'output', text: '中文正式回答' },
      { taskId: 'chat-1', sessionId: 's1', timestamp, kind: 'usage', usage: { inputTokens: 1000, outputTokens: 500 } },
      { taskId: 'chat-1', sessionId: 'orchestrator', timestamp, kind: 'diagnostic', level: 'info', message: '原地追加修改指令（deepseek-harness）：\n继续展开讲讲' },
    ];
    function ChatView() {
      const base = useDeskModel('');
      const state: State = {
        ...base.state, projects: [project], projectId: project.id, providers: [dshProvider, codebuddyProvider],
        tasks: [completedChat], events: { 'chat-1': events },
      };
      return createElement(DeskContext.Provider, {
        value: { ...base, state, assets: { ...base.assets, rules: [{ id: 'ds-rule', name: 'ds规范', content: '# Title\nLong markdown rule content' }] } },
      },
      createElement(TaskInspector, { task: completedChat, review: () => undefined }),
      createElement(ProviderSelect, { value: 'deepseek-harness', change: () => undefined, exclude: 'codebuddy', label: '审阅 Provider' }),
      createElement(AssetHubView, { initialGroup: 'rules' }));
    }
    const html = renderToStaticMarkup(createElement(ChatView));
    expect(html).toContain('class="thought-box"');
    expect(html).toContain('思考过程');
    expect(html).toContain('追加对话');
    expect(html).toContain('继续在此对话或追加新指令');
    expect(html).toContain('1,500 Tokens（输入 1,000 · 输出 500） · 约 ¥');
    expect(html).toContain('CodeBuddy Code (WorkBuddy) · codebuddy（当前任务执行方，需选其他模型审阅）');
    expect(html).toContain('class="asset-actions"');
  });

  it('renders V0.7 3-tier permission modes, turnkey Telegram modal, 5 production lines and dsh-context insights', () => {
    expect(DEPARTMENT_PACKS).toHaveLength(5);
    expect(DEPARTMENT_PACKS.map(pack => pack.id)).toContain('operations');
    const permHtml = renderToStaticMarkup(createElement(PermissionModeBar, { value: 'auto', change: () => undefined }));
    for (const label of ['请求审查', '智能自动', '完全访问']) expect(permHtml).toContain(label);

    const insightsData = {
      windowDays: 30,
      kpis: {
        totalTasks: 5, completedTasks: 3, archivedTasks: 1, totalSessions: 6, totalTokens: 120000,
        estimatedCostUsd: 0.25, pricedRecords: 6, unpricedRecords: 0, cacheHitRate: 0.818,
        totalToolCalls: 42, toolErrorCount: 1, activeDurationMs: 3660000,
      },
      tokenBreakdown: {
        uncachedInputTokens: 20000, cacheReadTokens: 90000, cacheWriteTokens: 0, outputTokens: 10000,
        peakContextUsed: 50000, peakContextSize: 128000,
      },
      daily: [{ date: '2026-12-16', tokens: 1_990_000, costUsd: 0.25, tasks: 5, toolCalls: 42 }],
      byProject: [{ id: 'p', name: 'AgentDesk', tokens: 120000, costUsd: 0.25, tasks: 5 }],
      byProvider: [{ id: 'deepseek-harness', tokens: 120000, costUsd: 0.25, tasks: 5 }],
      byDepartment: [{ id: 'operations' as const, label: '03 基础设施运维', total: 5, completed: 3, tokens: 120000 }],
      topTools: [{ name: 'run_command', count: 24, errors: 0 }],
      topCommands: [{ command: 'git', count: 15 }],
      recentTasks: [{
        id: 't', title: '巡检', projectId: 'p', projectName: 'AgentDesk', providerId: 'deepseek-harness',
        department: 'operations' as const, nodeId: 'oci-phoenix' as const, status: 'completed' as const,
        updatedAt: timestamp, turns: 3, toolCalls: 42, inputTokens: 20000, outputTokens: 10000,
        cacheReadTokens: 90000, totalTokens: 120000, costUsd: 0.25,
      }],
    };
    const resSpy = vi.spyOn(deskHooks, 'useResource').mockImplementation((key) => {
      if (key === 'briefingTelegram') return { data: { enabled: false, chatId: '', hasBotToken: false }, loading: false, reload: vi.fn() };
      if (key.startsWith('telemetry:')) return { data: { insights: insightsData, records: [] }, loading: false, reload: vi.fn() };
      return { data: [], loading: false, reload: vi.fn() };
    });
    function CombinedV07View() {
      const base = useDeskModel('');
      return createElement(DeskContext.Provider, { value: { ...base, state: { ...base.state, projects: [project], tasks: [task] } } },
        createElement(ApprovalCard, { request }),
        createElement(BriefingWebhookModal, { close: () => undefined }),
        createElement(TelemetryNodesView));
    }
    try {
      const html = renderToStaticMarkup(createElement(CombinedV07View));
      expect(html).toContain('x1="46" x2="466"');
      expect(html).toContain('1.99M');
      for (const label of [
        '批准并切换本任务为「智能自动」',
        'Telegram 机器人推送设置', 'Telegram Bot Token', 'Telegram Chat ID', '发送 Telegram 测试消息',
        '上下文与产线洞察', '缓存命中率', '81.8%', '范围用量', '活跃度', 'Token 构成统计',
        '五大生产线分布', '项目分布', '模型分布', '工具调用排行', '命令执行排行', 'run_command', 'git',
      ]) {
        expect(html).toContain(label);
      }
      // Preserves department, useMemory and permissionMode when a relay task_updated omits them
      const seeded: State = {
        ...initialState, projects: [project], projectId: project.id,
        tasks: [{ ...task, department: 'operations', useMemory: false, permissionMode: 'auto' }],
      };
      const updated = reducer(seeded, { type: 'task_updated', version, task: { ...task, status: 'reviewing' } });
      expect(updated.tasks[0]).toMatchObject({ status: 'reviewing', department: 'operations', useMemory: false, permissionMode: 'auto' });

      // PlanStudioView includes 3-tier PermissionModeBar
      function PlanView() {
        const base = useDeskModel('');
        return createElement(DeskContext.Provider, { value: { ...base, project, state: { ...base.state, projects: [project], projectId: project.id } } },
          createElement(PlanStudioView, { register: vi.fn(), done: vi.fn() }));
      }
      expect(renderToStaticMarkup(createElement(PlanView))).toContain('执行审批模式');
    } finally {
      resSpy.mockRestore();
    }
  });
});
