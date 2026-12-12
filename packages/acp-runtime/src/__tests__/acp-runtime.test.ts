import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { AgentEventSchema, type AgentEvent, type PermissionDecision, type ProviderManifest } from '@agentdesk/shared';
import {
  AcpClient, buildTerminalLaunchSpec, extractUsage, HeadlessJsonAdapter, loadProviderManifests,
  normalizeAcpUpdate, normalizeHeadlessLine, normalizePermissionRequest, probeAllProviders, probeProvider,
  resolveExecutable, UniversalAcpAdapter,
} from '../index.js';

const providersDir = fileURLToPath(new URL('../../../../providers/', import.meta.url));
const mock = fileURLToPath(new URL('./fixtures/mock-acp-agent.mjs', import.meta.url));
const headless = fileURLToPath(new URL('./fixtures/mock-headless.mjs', import.meta.url));
const cwd = process.cwd();
const manifest: ProviderManifest = {
  id: 'mock', displayName: 'Mock', tier: 'L1',
  acp: { command: process.execPath, args: [mock], transport: 'stdio' },
  headless: { command: process.execPath, args: [headless, '--json'] },
  defaults: { billingMode: 'api', dataPolicy: 'private' },
  configTargets: { rulesFile: 'AGENTS.md', skillsDir: '.agents/skills', mcpFormat: 'codex-toml' },
};
const start = {
  taskId: 'test-task',
  worktree: { path: cwd, repoPath: cwd, branch: 'test', baseCommit: 'abc' },
  config: { worktreePath: cwd, providerId: 'mock', generatedFiles: [], mountedSkillDirs: [], envOverrides: { TEST_CONFIG: '配置' } },
};
const context = { taskId: 'test-task', sessionId: 'local' };
const decision = (requestId: string, value: 'allow' | 'deny'): PermissionDecision => ({
  requestId, decision: value, decidedBy: 'operator', decidedAt: new Date().toISOString(),
});
const withMode = (mode: string) => ({ ...manifest, acp: { ...manifest.acp, args: [mock, mode] } });
const literal = '中文 "quotes" & echo %PATH% | $(test) > NUL\r\nnext';

async function collect(stream: AsyncIterable<AgentEvent>) {
  const events: AgentEvent[] = [];
  for await (const event of stream) events.push(AgentEventSchema.parse(event));
  return events;
}

async function temporaryDir(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'agentdesk test-'));
  try { await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

describe('provider manifests and discovery', () => {
  it('probes all six real provider commands even when CLIs are missing', async () => {
    const providers = await loadProviderManifests(providersDir);
    for (const provider of providers.filter((p) => ['antigravity-cli', 'claude-code', 'gemini-cli'].includes(p.id))) {
      expect(provider.headless?.args).toEqual(expect.arrayContaining(['--output-format', 'stream-json']));
    }
    const results = await probeAllProviders(providers);
    expect(Object.keys(results)).toEqual([
      'antigravity-cli', 'claude-code', 'codex', 'deepseek-harness', 'gemini-cli', 'muse-code',
    ]);
    for (const result of Object.values(results)) {
      expect(typeof result.available).toBe('boolean');
      if (result.available) expect(result.executablePath).toBeTruthy();
      else expect(result.diagnostic).toBeTruthy();
    }
  }, 15_000);

  it('rejects duplicates across extensions and rejects invalid manifests', () => temporaryDir(async (dir) => {
    await writeFile(join(dir, 'a.yaml'), JSON.stringify(manifest));
    await writeFile(join(dir, 'b.yml'), JSON.stringify(manifest));
    await expect(loadProviderManifests(dir)).rejects.toThrow(/Duplicate/);
    await writeFile(join(dir, 'b.yml'), 'id: Bad');
    await expect(loadProviderManifests(dir)).rejects.toThrow(/b.yml/);
  }));

  it('handles version fallback, missing, failed and timed-out probes', async () => {
    expect(await new UniversalAcpAdapter({ manifest }).probe()).toMatchObject({ available: true, version: process.version });
    const missingAcp = { ...manifest, probe: { command: 'agentdesk-definitely-missing', args: [] } };
    expect(await new HeadlessJsonAdapter({ manifest: missingAcp }).probe()).toMatchObject({ available: true, version: process.version });
    const probe = (command: string, args: string[]) => probeProvider({ ...manifest, probe: { command, args } }, { timeoutMs: 500 });
    expect(await probe('agentdesk-definitely-missing', [])).toMatchObject({ available: false });
    expect(await probe(process.execPath, ['-e', 'process.exit(2)'])).toMatchObject({ available: false });
    expect(await probe(process.execPath, ['-e', 'setInterval(() => {}, 5000)'])).toMatchObject({
      available: false, diagnostic: 'Probe timed out',
    });
  });
});

describe('safe executable and terminal resolution', () => {
  it.each([
    ['cmd', '@node "%~dp0\\entry file.js" %*', 'js'],
    ['cmd', '"%_prog%" "%dp0%\\entry file.mjs" %*', 'mjs'],
    ['ps1', '& "$basedir/node$exe" "$basedir/entry file.cjs" $args', 'cjs'],
    ['bat', 'node "%~dp0entry file.js" %*', 'js'],
  ])('unwraps %s without executing the shim %#', (ext, body, scriptExt) => temporaryDir(async (dir) => {
    const resolvedPath = join(dir, 'test.' + ext);
    const script = join(dir, 'entry file.' + scriptExt);
    await writeFile(script, 'process.exit(0)');
    await writeFile(resolvedPath, body);
    const result = resolveExecutable(process.platform === 'win32' ? 'test' : 'test.' + ext, { PATH: dir });
    expect(result).toEqual({ executable: process.execPath, prefixArgs: [script], resolvedPath });
  }));

  it('discovers executables in standard user-local bin directories when omitted from PATH', () => temporaryDir(async (dir) => {
    if (process.platform === 'win32') {
      const agyBin = join(dir, 'agy', 'bin');
      await mkdir(agyBin, { recursive: true });
      const script = join(agyBin, 'agy-entry.js');
      const shim = join(agyBin, 'agy.cmd');
      await writeFile(script, 'process.exit(0)');
      await writeFile(shim, '@node "%~dp0\\agy-entry.js" %*');
      const result = resolveExecutable('agy', { PATH: '', LOCALAPPDATA: dir });
      expect(result).toEqual({ executable: process.execPath, prefixArgs: [script], resolvedPath: shim });
    } else {
      const localBin = join(dir, '.local', 'bin');
      await mkdir(localBin, { recursive: true });
      const bin = join(localBin, 'agy');
      await writeFile(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const result = resolveExecutable('agy', { PATH: '', HOME: dir });
      expect(result).toEqual({ executable: bin, prefixArgs: [], resolvedPath: bin });
    }
  }));

  it('rejects arbitrary wrapper commands and resolves native executables', () => temporaryDir(async (dir) => {
    const file = join(dir, 'test.cmd');
    await writeFile(file, '@echo %*');
    expect(() => resolveExecutable(file)).toThrow(/shim/);
    expect(resolveExecutable(process.execPath)).toEqual({ executable: process.execPath, prefixArgs: [], resolvedPath: process.execPath });
  }));

  it('keeps worktree paths out of shell code and avoids wt command chaining', () => {
    const path = join(cwd, 'a & b');
    const spec = buildTerminalLaunchSpec(path);
    expect(spec).toMatchObject({ cwd: path, shell: false });
    if (spec.command === 'wt.exe') expect(spec.args).toEqual(['-d', path]);
    expect(buildTerminalLaunchSpec(path + '; split-pane').command).not.toBe('wt.exe');
    expect(() => buildTerminalLaunchSpec('x\ncmd')).toThrow();
  });
});

describe('stdio ACP', () => {
  it('advertises no filesystem or terminal handlers and isolates daemon credentials from the agent', async () => {
    for (const key of ['SECRET_DEMO', 'secret_other', 'RELAY_TOKEN', 'CF_ACCESS_CLIENT_ID', 'CF_ACCESS_CLIENT_SECRET', 'DAEMON_AUTH_TOKEN']) {
      vi.stubEnv('AGENTDESK_' + key, 'fixture');
    }
    try {
      for (const env of [undefined, { AGENTDESK_SECRET_SELECTED: 'explicit' }]) {
        const client = new AcpClient({ ...manifest.acp, spawnOptions: { env } });
        try {
          expect(await client.initialize()).toMatchObject({
            received: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            inherited: env ? ['AGENTDESK_SECRET_SELECTED'] : [],
          });
        } finally { await client.close(); }
      }
    } finally { vi.unstubAllEnvs(); }
  }, 15_000);

  it.each(['allow', 'deny'] as const)('cancels ordinary %s when only a persistent option exists', async (choice) => {
    const updates: unknown[] = [];
    const client = new AcpClient({
      ...withMode(choice === 'allow' ? '--allow-always' : '--reject-always').acp,
      onPermissionRequest: async () => choice, onUpdate: (params) => updates.push(params.update),
    });
    try {
      await client.initialize();
      const remote = await client.newSession({ cwd });
      await client.prompt({ ...remote, prompt: 'edit' });
      expect(updates).toContainEqual(expect.objectContaining({ rawOutput: { outcome: { outcome: 'cancelled' } } }));
    } finally { await client.close(); }
  });

  it('keeps command arguments and file targets when a provider omits the optional tool kind', () => {
    const toolCall = { title: 'Shell', rawInput: { command: 'git', args: ['push', '-f'] } };
    expect(normalizePermissionRequest({ toolCall }, context)).toMatchObject({ action: 'run_command', command: 'git push -f' });
    expect(normalizePermissionRequest({ toolCall: { title: 'Edit', locations: [{ path: 'docs/file' }] } }, context))
      .toMatchObject({ action: 'write_file', targetPath: 'docs/file' });
    expect(normalizeAcpUpdate({ sessionUpdate: 'tool_result', toolCallId: 'id', output: 17 }, context))
      .toEqual([expect.objectContaining({ kind: 'tool_result', output: 17 })]);
  });

  it('fails closed on an approval callback returning a decision for a different request', async () => {
    const adapter = new UniversalAcpAdapter({ manifest, onPermissionRequest: () => decision('other', 'allow') });
    const id = await adapter.startSession(start);
    try {
      const events = await collect(adapter.prompt(id, 'edit'));
      expect(events.find((e) => e.kind === 'tool_result')).toMatchObject({ output: 'no' });
    } finally { await adapter.closeSession(id); }
  });

  it.each(['allow', 'deny'] as const)('streams through a suspended %s decision', async (choice) => {
    const adapter = new UniversalAcpAdapter({ manifest });
    const sessionId = await adapter.startSession(start);
    const events: AgentEvent[] = [];
    let requestId = '';
    try {
      for await (const event of adapter.prompt(sessionId, literal)) {
        expect(AgentEventSchema.parse(event)).toMatchObject({ taskId: start.taskId, sessionId });
        events.push(event);
        if (event.kind === 'permission_request') {
          requestId = event.id;
          expect(event).toMatchObject({ action: 'write_file', targetPath: 'src/app.ts', risk: 'low' });
        }
        if (event.kind === 'message' && event.text === 'waiting') {
          expect(requestId).toBeTruthy();
          expect(events.some((e) => e.kind === 'tool_result')).toBe(false);
          await expect(adapter.decidePermission(sessionId, decision('stale', choice))).rejects.toThrow(/Unknown/);
          await adapter.decidePermission(sessionId, decision(requestId, choice));
        }
      }
      expect(events.filter((e) => e.kind === 'message').map((e) => e.text)).toEqual([literal, '思考', '计划', 'waiting']);
      expect(events.filter((e) => e.kind === 'diagnostic').map((e) => e.message)).toEqual(
        expect.arrayContaining(['诊断 stderr', 'noise on stdout']));
      expect(events.find((e) => e.kind === 'tool_call')).toMatchObject({ callId: 'tool-1', name: 'Edit file' });
      expect(events.find((e) => e.kind === 'tool_result')).toMatchObject({
        callId: 'tool-1', output: choice === 'allow' ? 'yes' : 'no', isError: choice === 'deny',
      });
      expect(events.filter((e) => e.kind === 'usage').map((e) => e.usage)).toEqual([
        { inputTokens: 23, outputTokens: 7, cacheReadTokens: 4, cacheWriteTokens: 2 },
      ]);
      expect(events.filter((e) => e.kind === 'status').map((e) => e.status))
        .toEqual(['running', 'awaiting_approval', 'running', 'completed']);
    } finally {
      await adapter.closeSession(sessionId);
    }
  });

  it('handles repeated turns, permissions by callback, and usage only on the final response', async () => {
    const adapter = new UniversalAcpAdapter({
      manifest: withMode('--final-only'), onPermissionRequest: (req) => decision(req.id, 'allow'),
    });
    const id = await adapter.startSession(start);
    try {
      for (const value of ['first', 'second']) {
        const events = await collect(adapter.prompt(id, value));
        expect(events.find((e) => e.kind === 'tool_result')).toMatchObject({ output: 'yes' });
        expect(events.find((e) => e.kind === 'usage')).toMatchObject({ usage: { inputTokens: 23, cacheReadTokens: 4 } });
      }
    } finally { await adapter.closeSession(id); }
  });

  it('replies cancelled without an installed permission handler and rejects on process exit', async () => {
    const updates: unknown[] = [];
    const client = new AcpClient({ ...manifest.acp, onUpdate: (params) => updates.push(params.update) });
    try {
      await client.initialize();
      const remote = await client.newSession({ cwd });
      await client.prompt({ ...remote, prompt: 'hi' });
      expect(updates).toContainEqual(expect.objectContaining({ rawOutput: 'cancelled' }));
      await expect(client.prompt({ ...remote, prompt: 'exit' })).rejects.toThrow(/exited/);
    } finally { await client.close(); }
  });

  it.each(['cancel', 'closeSession'] as const)('%s kills the actual parent and grandchild while waiting', async (action) => {
    const adapter = new UniversalAcpAdapter({ manifest: withMode('--tree') });
    const id = await adapter.startSession(start);
    let pids: number[] = [];
    let pending = false;
    const running = (pid: number) => {
      try { return process.kill(pid, 0); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
        throw error;
      }
    };
    try {
      for await (const event of adapter.prompt(id, 'wait')) {
        if (event.kind === 'diagnostic' && event.message.startsWith('tree ')) {
          pids = event.message.split(' ').slice(1).map(Number);
        }
        if (event.kind === 'permission_request') pending = true;
        if (pids.length && pending) {
          expect(pids).toHaveLength(2);
          expect(pids.every(running)).toBe(true);
          await adapter[action](id);
          expect(pids.some(running)).toBe(false);
          pending = false;
        }
      }
      expect(pids).toHaveLength(2);
      expect(pending).toBe(false);
    } finally { await adapter.closeSession(id); }
  }, 10_000);
});

describe('headless event formats and policy', () => {
  it('passes a single literal argv through Node, preserves compiler env and reads Claude NDJSON', async () => {
    const adapter = new HeadlessJsonAdapter({ manifest, spawnOptions: { env: { LANG: 'unsafe' } } });
    const id = await adapter.startSession(start);
    try {
      const events = await collect(adapter.prompt(id, literal));
      expect(events.find((e) => e.kind === 'message')).toMatchObject({ text: JSON.stringify(['--json', literal]) });
      expect(events.find((e) => e.kind === 'tool_call')).toMatchObject({ input: {
        PYTHONUTF8: '1', FORCE_COLOR: '0', NO_COLOR: '1', LANG: 'en_US.UTF-8', TEST_CONFIG: '配置',
      } });
      expect(events.find((e) => e.kind === 'tool_result')).toMatchObject({ output: 'ok' });
      expect(events.filter((e) => e.kind === 'diagnostic').map((e) => e.message).sort()).toEqual(['headless noise', 'headless stderr']);
      expect(events.filter((e) => e.kind === 'usage').map((e) => e.usage)).toEqual([
        { inputTokens: 3, outputTokens: 8, cacheReadTokens: 2 },
      ]);
    } finally { await adapter.closeSession(id); }
  });

  it('maps Codex item lifecycle and Gemini streaming frames', () => {
    const parse = (frame: object) => normalizeHeadlessLine(JSON.stringify(frame), context)[0];
    const item = { id: 'cmd', type: 'command_execution', command: 'test' };
    expect(parse({ type: 'item.started', item })).toMatchObject({ kind: 'tool_call', input: 'test' });
    expect(parse({ type: 'item.completed', item: { ...item, exit_code: 2 } })).toMatchObject({ kind: 'tool_result', isError: true });
    expect(parse({ type: 'item.completed', item: { type: 'agent_message', text: 'hello' } })).toMatchObject({ text: 'hello' });
    expect(parse({ type: 'turn.completed', usage: { input_tokens: 3, output_tokens: 2, cached_input_tokens: 1 } }))
      .toMatchObject({ kind: 'usage', usage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 1 } });
    expect(parse({ type: 'message', role: 'assistant', content: 'hi' })).toMatchObject({ kind: 'message', text: 'hi' });
    expect(parse({ type: 'tool_use', tool_name: 'read', tool_id: '1', parameters: {} })).toMatchObject({ kind: 'tool_call', name: 'read' });
    expect(parse({ type: 'tool_result', tool_id: '1', status: 'success', output: 'done' })).toMatchObject({ kind: 'tool_result', output: 'done' });
    expect(parse({ type: 'result', stats: { input_tokens: 3, output_tokens: 1, cached: 2 } })).toMatchObject({
      kind: 'usage', usage: { inputTokens: 3, outputTokens: 1, cacheReadTokens: 2 },
    });
    expect(extractUsage({ inputTokens: -1 })).toBeUndefined();
  });

  it.each([UniversalAcpAdapter, HeadlessJsonAdapter])('rejects training-enabled providers and accounts before dispatch', async (Ctor) => {
    await expect(new Ctor({ manifest }).startSession({ ...start, accountPolicy: 'training_allowed' })).rejects.toThrow(/disallows/);
    const adapter = new Ctor({ manifest: { ...manifest, defaults: { ...manifest.defaults, dataPolicy: 'training_allowed' } } });
    await expect(adapter.startSession(start)).rejects.toThrow(/disallows/);
  });
});
