import { once } from 'node:events';
import { ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { PassThrough } from 'node:stream';
import * as spawner from '../spawner.js';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { AgentEventSchema, type AgentEvent, type PermissionDecision, type ProviderManifest } from '@agentdesk/shared';
import {
  AcpClient, buildTerminalLaunchSpec, extractUsage, HeadlessJsonAdapter, loadProviderManifests,
  normalizeAcpUpdate, normalizeHeadlessLine, normalizePermissionRequest, probeAllProviders, probeProvider,
  killProcessTree, resolveExecutable, runWithTimeout, spawnSafeProcess, UniversalAcpAdapter,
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
    for (const id of ['gemini-cli', 'deepseek-harness']) {
      const price = providers.find((p) => p.id === id)?.defaults.pricingPer1MTokens;
      expect(price?.inputUsd).toBeGreaterThan(0);
      expect(price?.outputUsd).toBeGreaterThan(0);
    }
    for (const provider of providers.filter((p) => ['antigravity-cli', 'claude-code', 'codebuddy', 'gemini-cli'].includes(p.id))) {
      expect(provider.headless?.args).toEqual(expect.arrayContaining(['--output-format', 'stream-json']));
    }
    const results = await probeAllProviders(providers);
    expect(Object.keys(results)).toEqual([
      'antigravity-cli', 'claude-code', 'codebuddy', 'codex', 'deepseek-harness', 'gemini-cli', 'muse-code',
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
  it('prefers standalone Node under Electron and isolates fallback mode to the shim child', () => temporaryDir(async dir => {
    const shim = join(dir, 'cli.cmd');
    const script = join(dir, 'cli.cjs');
    await writeFile(shim, '@node "%~dp0\\cli.cjs" %*');
    await writeFile(script, 'process.stdout.write(process.env.ELECTRON_RUN_AS_NODE ?? "native")');
    const empty = { PATH: dir, ProgramFiles: dir };
    expect(spawner.resolveNodeExecutable(empty)).toEqual({ executable: process.execPath });
    Object.defineProperty(process.versions, 'electron', { value: '45.7.0', configurable: true });
    try {
      const real = resolveExecutable(shim, { PATH: '"' + dirname(process.execPath) + '"' });
      expect(real.executable).toBe(join(dirname(process.execPath), process.platform === 'win32' ? 'node.exe' : 'node'));
      expect(real.runAsNode).toBeUndefined();
      const fallback = resolveExecutable(shim, empty);
      expect(fallback).toEqual({ executable: process.execPath, runAsNode: true, prefixArgs: [script], resolvedPath: shim });
      for (const target of [fallback, real, resolveExecutable(process.execPath)]) {
        const child = spawner.spawnResolved(target, target.prefixArgs.length ? [] : [script], { env: { ELECTRON_RUN_AS_NODE: '0' } });
        let output = '';
        child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
        expect((await once(child, 'close'))[0]).toBe(0);
        expect(output).toBe(target.runAsNode ? '1' : 'native');
      }
    } finally { Reflect.deleteProperty(process.versions, 'electron'); }
  }));

  it.each(['cmd', 'ps1'])('requires a Node shebang for extensionless %s targets', (ext) => temporaryDir(async (dir) => {
    const shim = join(dir, 'tsc.' + ext);
    const entry = join(dir, 'tsc');
    await writeFile(shim, ext === 'cmd' ? '@node "%~dp0\\tsc" %*' : '& "node$exe" "$basedir/tsc" $args');
    await writeFile(entry, '#!/bin/sh\r\nnode something');
    expect(() => resolveExecutable(shim)).toThrow(/shim/);
    await writeFile(entry, '#!/usr/bin/env node\r\nconsole.log(1)');
    expect(resolveExecutable(shim)).toMatchObject({ executable: process.execPath, prefixArgs: [entry] });
    if (process.platform === 'win32') {
      expect(resolveExecutable(join(cwd, 'node_modules/.bin/tsc.' + ext)).prefixArgs)
        .toEqual([join(cwd, 'node_modules/typescript/bin/tsc')]);
    }
  }));

  it.runIf(process.platform === 'win32')('reuses the snapshot worker across consecutive exited parents', async () => {
    const handles = () => process.getActiveResourcesInfo().filter(name => /^(Pipe|Process)Wrap$/i.test(name)).length;
    const baseline = handles();
    const elapsed = [];
    for (let i = 0; i < 3; i++) {
      const parent = spawnSafeProcess(process.execPath, ['-e', 'process.exit(0)']);
      await once(parent, 'exit');
      const start = performance.now();
      await killProcessTree(parent);
      elapsed.push(performance.now() - start);
    }
    console.info('killProcessTree ms', elapsed.map(ms => ms.toFixed(1)));
    for (const ms of elapsed.slice(1)) expect(ms).toBeLessThan(150);
    await vi.waitFor(() => expect(handles()).toBeLessThanOrEqual(baseline));
  }, 30_000);

  it.runIf(process.platform === 'win32')('reaps a grandchild after its parent exits immediately', () => temporaryDir(async (dir) => {
    const file = join(dir, 'grandchild.pid');
    const script = [
      'const child = require("node:child_process").spawn(process.execPath, ["-e","setTimeout(()=>{},30000)"],',
      '{stdio:"ignore", detached:true, shell:false, windowsHide:true, env:process.env});child.unref();',
      'require("node:fs").writeFileSync(process.argv[1], String(child.pid)); process.exit(0);',
    ].join('');
    const parent = spawnSafeProcess(process.execPath, ['-e', script, file]);
    expect((await once(parent, 'exit'))[0]).toBe(0);
    const pid = Number(await readFile(file, 'utf8'));
    try {
      expect(process.kill(pid, 0)).toBe(true);
      await killProcessTree(parent);
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    } finally {
      try { process.kill(pid); } catch { /* already gone */ }
    }
  }), 15_000);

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
  it.each(['--supports-load', '--supports-resume'])('restores a provider session with %s without replaying messages or costs', async flag => {
    const onProviderSessionId = vi.fn(), onSessionResumed = vi.fn();
    const adapter = new UniversalAcpAdapter({ manifest: withMode(flag), onProviderSessionId, onSessionResumed });
    const id = await adapter.startSession({ ...start, resumeSessionId: 'prior-id' });
    try {
      expect(onProviderSessionId).toHaveBeenCalledWith('prior-id');
      expect(onSessionResumed).toHaveBeenCalledWith(true);
      const events = await collect(adapter.prompt(id, 'meter'));
      expect(events.filter(e => e.kind === 'message')).toEqual([]);
      expect(events.filter(e => e.kind === 'usage').map(e => e.usage.directCostUsd)).toEqual([0.25, 0, 0, 0.5]);
    } finally { await adapter.closeSession(id); }
  }, 15_000);

  it('falls back to session/new when the provider no longer has the saved session', async () => {
    const onProviderSessionId = vi.fn(), onSessionResumed = vi.fn();
    const adapter = new UniversalAcpAdapter({
      manifest: withMode('--supports-load'), extraArgs: ['--fail-load'], onProviderSessionId, onSessionResumed,
    });
    const id = await adapter.startSession({ ...start, resumeSessionId: 'expired' });
    try {
      expect(onProviderSessionId).toHaveBeenCalledWith('provider-session');
      expect(onSessionResumed).toHaveBeenCalledWith(false);
      const events = await collect(adapter.prompt(id, 'meter'));
      expect(events).toContainEqual(expect.objectContaining({ kind: 'diagnostic', message: '未能恢复历史会话，已自动开启新会话' }));
      expect(events.filter(e => e.kind === 'usage')).toHaveLength(4);
    } finally { await adapter.closeSession(id); }
  }, 15_000);

  it('observes synchronous abort plus throw and always disposes timers and listeners', async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const stop = vi.fn(async () => {});
    vi.useFakeTimers();
    try {
      await expect(runWithTimeout('test', { signal: controller.signal, timeoutMs: 50 }, () => {
        controller.abort(new Error('cancelled'));
        throw new Error('also failed');
      }, stop)).rejects.toThrow('cancelled');
      expect(stop).toHaveBeenCalledOnce();
      expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('tears down a transport cancelled between the handshake and local registration', async () => {
    const controller = new AbortController();
    const adapter = new UniversalAcpAdapter({
      manifest, signal: controller.signal, onProviderSessionId: () => controller.abort(new Error('late abort')),
    });
    await expect(adapter.startSession(start)).rejects.toThrow('late abort');
  }, 15_000);

  it.each([undefined, 0, 2, '2.0', '1x', null])('rejects invalid negotiated protocol %j', async protocolVersion => {
    const response = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion } });
    const client = new AcpClient({ command: process.execPath, args: ['-e',
      'process.stdin.once("data", () => { process.stdin.pause(); console.log(' + JSON.stringify(response) + ') })'] });
    try {
      await expect(client.initialize()).rejects.toThrow(/protocolVersion.*v1/);
      expect(client.peerCapabilities).toEqual({});
    } finally { await client.close(); }
  });

  it('accepts v1 capabilities and drains a pending response between exit and close', async () => {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const stdio: ChildProcessWithoutNullStreams['stdio'] = [stdin, stdout, stderr, null, null];
    const child = Object.assign(new ChildProcess(), { stdin, stdout, stderr, stdio });
    const spawn = vi.spyOn(spawner, 'spawnSafeProcess').mockReturnValueOnce(child);
    const client = new AcpClient(manifest.acp);
    try {
      const pending = client.initialize();
      child.emit('exit', 0, null);
      const agentCapabilities = { loadSession: true, promptCapabilities: { image: true } };
      child.stdout.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '1.0.0', agentCapabilities } }));
      await once(child.stdout, 'end');
      child.emit('close', 0, null);
      await expect(pending).resolves.toMatchObject({ agentCapabilities });
      expect(client.peerCapabilities).toEqual(agentCapabilities);
      await expect(client.newSession({ cwd })).rejects.toThrow(/exited/);
    } finally { spawn.mockRestore(); await client.close(); }
  });

  it('tracks context separately and charges only increases per session across turns', async () => {
    const adapter = new UniversalAcpAdapter({ manifest });
    for (let i = 0; i < 2; i++) {
      const id = await adapter.startSession(start);
      try {
        for (const expected of [[0.25, 0, 0, 0.5], [0, 0, 0, 0]]) {
          const events = await collect(adapter.prompt(id, 'meter'));
          expect(events.filter((e) => e.kind === 'usage').map((e) => e.usage)).toEqual(expected.map((directCostUsd) => ({
            inputTokens: 0, outputTokens: 0, contextSize: 8192, contextUsed: 123, directCostUsd,
          })));
        }
      } finally { await adapter.closeSession(id); }
    }
    expect(extractUsage({ size: 80, used: 0, cost: { currency: 'EUR', amount: 3 } }))
      .toEqual({ inputTokens: 0, outputTokens: 0, contextSize: 80, contextUsed: 0 });
    const cursor = { cumulativeUsd: 0 };
    expect(extractUsage({
      sessionUpdate: 'usage_update', used: 1200, size: 128000,
      cost: { currency: 'CNY', amount: 7.25 },
      _meta: { 'codebuddy.ai/messageId': 'msg-1', usage: { inputTokens: 800, outputTokens: 200, inputTokensDetails: { cachedTokens: 300 } } },
    }, cursor)).toEqual({
      inputTokens: 500, outputTokens: 200, cacheReadTokens: 300, contextUsed: 1200, contextSize: 128000, directCostUsd: 1,
    });
    // Streaming + turn_end duplicate for the same messageId only charges incremental tokens.
    expect(extractUsage({
      sessionUpdate: 'usage_update', used: 1250, size: 128000,
      _meta: { 'codebuddy.ai/messageId': 'msg-1', usage: { inputTokens: 800, outputTokens: 250, inputTokensDetails: { cachedTokens: 300 } } },
    }, cursor)).toEqual({
      inputTokens: 0, outputTokens: 50, cacheReadTokens: 0, contextUsed: 1250, contextSize: 128000,
    });
    // DeepSeek prompt_cache_hit_tokens + prompt_cache_miss_tokens split.
    expect(extractUsage({ prompt_cache_hit_tokens: 400, prompt_cache_miss_tokens: 150, completion_tokens: 90 }))
      .toEqual({ inputTokens: 150, outputTokens: 90, cacheReadTokens: 400 });
  }, 15_000);

  it.each(['refusal', 'max_tokens', 'max_turn_requests', 'unknown', 'cancelled'])('propagates %s', async (reason) => {
    const adapter = new UniversalAcpAdapter({ manifest });
    const id = await adapter.startSession(start);
    const events: AgentEvent[] = [];
    try {
      const run = async () => { for await (const event of adapter.prompt(id, 'stop:' + reason)) events.push(event); };
      if (reason === 'cancelled') await run();
      else {
        await expect(run()).rejects.toThrow(reason);
        expect(events).toContainEqual(expect.objectContaining({ kind: 'diagnostic', level: 'error', message: expect.stringContaining(reason) }));
      }
      expect(events.at(-1)).toMatchObject({ kind: 'status', status: reason === 'cancelled' ? 'cancelled' : 'failed' });
    } finally { await adapter.closeSession(id); }
  }, 12_000);

  it('times out and closes a hung ACP client', async () => {
    const client = new AcpClient({ ...manifest.acp });
    try {
      await client.initialize();
      const remote = await client.newSession({ cwd });
      await expect(client.prompt({ ...remote, prompt: 'hang', idleTimeoutMs: 100 })).rejects.toThrow(/timeout/);
      await expect(client.initialize()).rejects.toThrow(/closed|exited/);
    } finally { await client.close(); }
  }, 12_000);

  it.each([UniversalAcpAdapter, HeadlessJsonAdapter])('keeps DSH_HOME and forwards a literal task patch %#', async (Ctor) => {
    const home = join(cwd, 'user home');
    const extraArgs = ['--patch', join(cwd, 'task & private', 'cordis.patch.yml')];
    const adapter = new Ctor({ manifest, spawnOptions: { env: { DSH_HOME: home } } });
    const id = await adapter.startSession({ ...start, config: { ...start.config, extraArgs } });
    try {
      const events = await collect(adapter.prompt(id, 'patch'));
      const expected = Ctor === UniversalAcpAdapter ? [home, ...extraArgs] : ['--json', ...extraArgs, 'patch'];
      expect(events.find((e) => e.kind === 'message')?.text).toBe(JSON.stringify(expected));
      if (Ctor === UniversalAcpAdapter) {
        // Minimal ACP servers that omit wire usage still get a positive fallback token estimate.
        const fallbackUsage = events.find((e) => e.kind === 'usage');
        expect(fallbackUsage?.kind === 'usage' && fallbackUsage.usage.inputTokens).toBeGreaterThan(0);
        expect(fallbackUsage?.kind === 'usage' && fallbackUsage.usage.outputTokens).toBeGreaterThan(0);
      }
      if (Ctor === HeadlessJsonAdapter) expect(events.find((e) => e.kind === 'tool_call')?.input).toMatchObject({ DSH_HOME: home });
    } finally { await adapter.closeSession(id); }
  }, 12_000);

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

  it('isolates exit notification from reentrant close and throwing listeners', async () => {
    const onExit = vi.fn(() => {
      void client.close();
      throw new Error('observer failed');
    });
    const client = new AcpClient({ ...manifest.acp, onExit });
    try {
      await client.initialize();
      expect(client.isAlive).toBe(true);
      await client.close();
      expect(client.isAlive).toBe(false);
    } finally { await client.close(); }
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('drops the first signal and applies rebound timeouts, cancellation and exit subscriptions', async () => {
    const first = new AbortController();
    const second = new AbortController();
    const adapter = new UniversalAcpAdapter({ manifest, signal: first.signal, timeoutMs: 5000 });
    const id = await adapter.startSession(start);
    const exit = vi.fn(), removed = vi.fn();
    adapter.onSessionExit(id, exit);
    adapter.onSessionExit(id, removed)();
    try {
      await collect(adapter.prompt(id, 'meter'));
      adapter.rebindSession(id, { eventSessionId: 'next', signal: second.signal, timeoutMs: 3000, idleTimeoutMs: 2000 });
      first.abort();
      const events = await collect(adapter.prompt(id, 'meter'));
      expect(events.every(e => e.sessionId === 'next')).toBe(true);
      expect(adapter.isSessionAlive(id)).toBe(true);
      const waiting = collect(adapter.prompt(id, 'hang'));
      second.abort();
      expect(await waiting).toContainEqual(expect.objectContaining({ kind: 'status', status: 'cancelled', sessionId: 'next' }));
      expect(adapter.isSessionAlive(id)).toBe(false);
    } finally { await adapter.closeSession(id); }
    expect(exit).toHaveBeenCalledTimes(1);
    expect(removed).not.toHaveBeenCalled();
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
      expect(events.filter((e) => e.kind === 'message').map((e) => e.channel)).toEqual(['output', 'thought', 'plan', 'output']);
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
  it('retains the final UTF-8 line without a newline and fails safely on invalid tool data', async () => {
    const script = [
      'const bytes = Buffer.from(JSON.stringify({type:"text",text:"你好"}) + "\\r\\n");',
      'const i = bytes.indexOf("你")+1; process.stdout.write(bytes.subarray(0,i));',
      'setTimeout(()=>{process.stdout.write(bytes.subarray(i));',
      'process.stdout.write(\'{"type":"tool_use","input":1e999}\');},10);',
    ].join('');
    const adapter = new HeadlessJsonAdapter({ manifest: { ...manifest, headless: { command: process.execPath, args: ['-e', script] } } });
    const id = await adapter.startSession(start);
    const events: AgentEvent[] = [];
    try {
      await expect((async () => {
        for await (const event of adapter.prompt(id, 'input')) events.push(event);
      })()).rejects.toThrow('Invalid headless event');
      expect(events).toContainEqual(expect.objectContaining({ kind: 'message', text: '你好' }));
      expect(events.at(-1)).toMatchObject({ kind: 'status', status: 'failed' });
    } finally { await adapter.closeSession(id); }
  }, 15_000);

  it.each([{ is_error: true }, { type: 'error' }, { subtype: 'error' }, { status: 'failed' }])
    ('rejects a terminal JSON failure on exit zero %j', async (flag) => {
      const script = 'console.log(JSON.stringify(' + JSON.stringify({ type: 'result', message: 'terminal failure', ...flag }) + '))';
      const headless = { command: process.execPath, args: ['-e', script] };
      const adapter = new HeadlessJsonAdapter({ manifest: { ...manifest, headless } });
      const id = await adapter.startSession(start);
      try { await expect(collect(adapter.prompt(id, 'prompt'))).rejects.toThrow('terminal failure'); }
      finally { await adapter.closeSession(id); }
    }, 12_000);

  it('stops a hung headless command at its deadline', async () => {
    const headless = { command: process.execPath, args: ['-e', 'setInterval(()=>{},5000)'] };
    const adapter = new HeadlessJsonAdapter({ manifest: { ...manifest, headless }, timeoutMs: 150 });
    const id = await adapter.startSession(start);
    try { await expect(collect(adapter.prompt(id, 'wait'))).rejects.toThrow('timed out'); }
    finally { await adapter.closeSession(id); }
  }, 12_000);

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
      .toMatchObject({ kind: 'usage', usage: { inputTokens: 2, outputTokens: 2, cacheReadTokens: 1 } });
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
