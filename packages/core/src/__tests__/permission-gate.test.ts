import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { UniversalAcpAdapter } from '@agentdesk/acp-runtime';
import {
  ApprovalRecordSchema, RelayMessageSchema, PROTOCOL_VERSION,
  type AgentEvent, type PermissionDecision, type PermissionRequest, type ProviderManifest,
} from '@agentdesk/shared';
import { PermissionGate, type PermissionContext } from '../index.js';

const context: PermissionContext = {
  roleProfile: { permissionPolicy: { low: 'allow', medium: 'ask', high: 'deny' } },
  worktreePath: process.cwd(), writeScope: ['src', 'tests/a.ts'],
};
const permissive: PermissionContext = {
  ...context, roleProfile: { permissionPolicy: { low: 'allow', medium: 'allow', high: 'allow' } },
};

function request(changes: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    id: randomUUID(), taskId: 'task', sessionId: 'session', timestamp: new Date().toISOString(),
    action: 'write_file', risk: 'low', description: 'Edit file', ...changes,
  };
}

function decide(requestId: string, decision: 'allow' | 'deny'): PermissionDecision {
  return { requestId, decision, decidedBy: 'mobile:operator', decidedAt: new Date().toISOString() };
}

describe('PermissionGate', () => {
  it('retains active approvals while evicting the oldest of 500 resolved decisions', async () => {
    const gate = new PermissionGate();
    const waiting = gate.requestPermission(request({ id: 'waiting' }), context);
    for (let i = 0; i < 505; i++) {
      await gate.requestPermission(request({ id: String(i), risk: 'high' }), context);
    }
    expect(gate.listPending()).toMatchObject([{ id: 'waiting' }]);
    expect(gate.listHistory()).toHaveLength(501);
    expect(gate.getRequest('4')).toBeUndefined();
    expect(gate.getRequest('5')).toBeDefined();
    expect(gate.resolveDecision(decide('waiting', 'allow'))).toBe(true);
    await expect(waiting).resolves.toMatchObject({ decision: 'allow' });
    expect(gate.listHistory()).toHaveLength(500);
    expect(gate.getRequest('5')).toBeUndefined();
    expect(gate.getRequest('waiting')).toBeDefined();
  });

  it('auto-allows low-risk reads and scoped relative or absolute writes and audits the original request', async () => {
    const onApprovalRequested = vi.fn();
    const gate = new PermissionGate({ onApprovalRequested });
    for (const input of [
      request({ action: 'read_file', targetPath: 'docs/info.md' }),
      request({ targetPath: 'src\\folder\\a.ts' }),
      request({ targetPath: './src/file.ts' }),
      request({ targetPath: join(context.worktreePath, 'tests/a.ts') }),
    ]) {
      const decision = await gate.requestPermission(input, context);
      expect(decision).toMatchObject({ requestId: input.id, decision: 'allow', decidedBy: 'policy:auto' });
    }
    expect(onApprovalRequested).not.toHaveBeenCalled();
    expect(gate.listPending()).toEqual([]);
    expect(gate.listHistory('task').map((record) => ApprovalRecordSchema.parse(record))).toHaveLength(4);
    expect(gate.listHistory('other')).toEqual([]);
  });

  it.each(['allow', 'deny'] as const)('suspends and accepts one remote %s', async (value) => {
    const onApprovalRequested = vi.fn();
    const gate = new PermissionGate({ onApprovalRequested });
    const input = request({ action: 'run_command', command: 'git status', risk: 'medium' });
    const result = gate.requestPermission(input, context);
    expect(onApprovalRequested).toHaveBeenCalledWith(input);
    expect(gate.listPending()).toEqual([input]);
    expect(gate.listHistory()).toEqual([{ request: input }]);
    const envelope = { version: PROTOCOL_VERSION, type: 'approval_request', request: input };
    expect(RelayMessageSchema.parse(envelope)).toEqual(envelope);
    gate.listPending()[0]!.description = 'modified';
    expect(gate.resolveDecision(decide('unrelated', value))).toBe(false);
    const decision = decide(input.id, value);
    expect(gate.resolveDecision(decision)).toBe(true);
    expect(await result).toEqual(decision);
    expect(gate.resolveDecision(decision)).toBe(false);
    expect(gate.listPending()).toEqual([]);
    expect(gate.listHistory()).toEqual([{ request: input, decision }]);
    await expect(gate.requestPermission(input, context)).rejects.toThrow(/Duplicate/);
  });

  it('cancels only the requested task and fails closed on timeout and notification failure', async () => {
    const gate = new PermissionGate({ timeoutMs: 50 });
    const pending = [request(), request(), request({ taskId: 'other' })].map((req) => gate.requestPermission(req, context));
    expect(gate.cancelTaskPending('task')).toBe(2);
    expect(gate.listPending()).toHaveLength(1);
    const decisions = await Promise.all(pending);
    expect(decisions.map((d) => d.decidedBy)).toEqual(['policy:cancelled', 'policy:cancelled', 'policy:timeout']);
    expect(decisions.every((d) => d.decision === 'deny')).toBe(true);
    expect(gate.listPending()).toEqual([]);
    const failed = new PermissionGate({ onApprovalRequested: async () => { throw new Error('offline'); } });
    expect(await failed.requestPermission(request(), context)).toMatchObject({ decision: 'deny', decidedBy: 'policy:error' });
  });

  it.each([
    'rm -rf ./build', 'RM -fr file', 'rm -r -f temp', 'rm --recursive --force build',
    'git push --force origin main', 'git push origin main -f', 'git push -f', 'git reset --hard',
    'format C:', 'DEL /F /S /Q file.txt', 'echo ok && git push --force', 'cat ~/.aws/credentials',
  ])('always blocks %s even under an allow-all policy', async (command) => {
    const gate = new PermissionGate();
    const input = request({ action: 'run_command', command });
    expect(await gate.requestPermission(input, permissive)).toMatchObject({ decision: 'deny', decidedBy: 'policy:deny' });
    expect(gate.listPending()).toEqual([]);
    expect(gate.listHistory()[0]?.request.command).toBe(command);
  });

  it.each([
    '~/.ssh/id_ed25519', 'C:\\Users\\user\\.AWS\\credentials', '/home/user/.gnupg/config',
    'C:\\user\\auth.json', '~\\secrets.enc', '../out', 'src\\..\\..\\out', 'src/.. /out', '\\\\host\\share\\test',
  ])('rejects unsafe reads and writes to %s', async (targetPath) => {
    const gate = new PermissionGate();
    for (const action of ['read_file', 'write_file'] as const) {
      expect(await gate.requestPermission(request({ action, targetPath }), permissive)).toMatchObject({ decision: 'deny' });
    }
    expect(gate.listPending()).toEqual([]);
  });

  it.each([
    'auth.json', '.env', '.env.local', 'dir/.env.production', 'nested\\AUTH.JSON', '.ssh/config', '.aws/config',
    '.gnupg/file', 'secrets.enc', 'TLS cert.PEM', 'src/private.key', 'id_rsa', 'id_ed25519', 'credentials.json',
    '.credentials.yaml',
  ])('hard-blocks sensitive reads inside and outside the checkout: %s', async (name) => {
    const gate = new PermissionGate();
    for (const targetPath of [name, join(context.worktreePath, name), join(context.worktreePath, '..', name)]) {
      const input = request({ action: 'read_file', targetPath });
      expect(await gate.requestPermission(input, permissive)).toMatchObject({ decision: 'deny', decidedBy: 'policy:deny' });
    }
    expect(gate.listHistory().every(({ request }) => request.risk === 'high')).toBe(true);
    expect(gate.listPending()).toEqual([]);
  });

  it('escalates unbounded and traversing reads even if the role allows medium risk', async () => {
    const gate = new PermissionGate();
    const outside = join(context.worktreePath, '..', 'other', 'notes.txt');
    for (const input of [
      request({ action: 'read_file', targetPath: outside }),
      request({ action: 'read_file', targetPath: context.worktreePath + '-other/info' }),
      request({ action: 'read_file', targetPath: 'docs/../README.md' }),
      request({ action: 'read_file', targetPath: '~/notes' }),
      request({ action: 'read_file', targetPath: 'README.md', additionalPaths: [outside] }),
      request({ action: 'read_file' }),
    ]) {
      const result = gate.requestPermission(input, permissive);
      expect(gate.listPending()).toEqual([{ ...input, risk: 'medium' }]);
      gate.resolveDecision(decide(input.id, 'deny'));
      expect((await result).decision).toBe('deny');
    }
    const readOnly: PermissionContext = {
      ...context, writeScope: [], roleProfile: { permissionPolicy: { low: 'allow', medium: 'deny', high: 'deny' } },
    };
    expect(await gate.requestPermission(request({ action: 'read_file', targetPath: outside }), readOnly))
      .toMatchObject({ decision: 'deny', decidedBy: 'policy:deny' });
    expect(gate.listPending()).toEqual([]);
  });

  it('rejects reads and writes through a junction or symlink to a directory outside the worktree', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentdesk-guard-'));
    try {
      const worktreePath = join(dir, 'repo');
      const host = join(dir, 'host');
      await mkdir(worktreePath);
      await mkdir(host);
      await symlink(host, join(worktreePath, 'src'), process.platform === 'win32' ? 'junction' : 'dir');
      const gate = new PermissionGate();
      for (const action of ['read_file', 'write_file'] as const) {
        const result = await gate.requestPermission(request({ action, targetPath: 'src/new.txt' }), { ...permissive, worktreePath });
        expect(result.decision).toBe('deny');
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('never auto-allows missing paths, prefix collisions, extra locations or out-of-scope deletes', async () => {
    const gate = new PermissionGate();
    for (const input of [
      request(), request({ targetPath: 'src-other/file' }), request({ targetPath: 'src/../docs/a' }),
      request({ action: 'delete_file', targetPath: 'tests/a.ts.bak' }),
      request({ targetPath: 'src/file', additionalPaths: ['docs/other'] }),
      request({ targetPath: 'docs/file', risk: 'high' }),
    ]) {
      const pending = gate.requestPermission(input, permissive);
      expect(gate.listPending()).toEqual([{ ...input, risk: input.risk === 'high' ? 'high' : 'medium' }]);
      gate.resolveDecision(decide(input.id, 'deny'));
      expect((await pending).decision).toBe('deny');
    }
  });

  it('honors role denial at the effective risk, even after a scope escalation', async () => {
    const gate = new PermissionGate();
    expect((await gate.requestPermission(request({ targetPath: 'src/a', risk: 'high' }), context)).decision).toBe('deny');
    const result = await gate.requestPermission(request({ targetPath: 'docs/a' }), {
      ...context, roleProfile: { permissionPolicy: { low: 'allow', medium: 'deny', high: 'deny' } },
    });
    expect(result.decision).toBe('deny');
    expect(gate.listHistory()[1]?.request.risk).toBe('medium');
    expect(gate.listPending()).toEqual([]);
  });

  it('supports three-tier permissionMode (review, auto, full_access) while keeping hard blocks active', async () => {
    const gate = new PermissionGate();
    const emptyScope: PermissionContext = { ...context, writeScope: [] };

    // review mode asks for medium-risk commands and writes when writeScope is empty
    const reviewCmd = request({ action: 'run_command', command: 'git status', risk: 'medium' });
    const reviewWait = gate.requestPermission(reviewCmd, { ...emptyScope, permissionMode: 'review' });
    expect(gate.listPending()).toHaveLength(1);
    gate.resolveDecision(decide(reviewCmd.id, 'allow'));
    expect((await reviewWait).decidedBy).toBe('mobile:operator');

    // auto mode allows safe commands and workspace-internal writes without prompting
    const autoCmd = await gate.requestPermission(
      request({ action: 'run_command', command: 'git status', risk: 'medium' }),
      { ...emptyScope, permissionMode: 'auto' },
    );
    expect(autoCmd).toMatchObject({ decision: 'allow', decidedBy: 'policy:auto_mode' });

    const autoWrite = await gate.requestPermission(
      request({ action: 'write_file', targetPath: 'docs/notes.md', risk: 'low' }),
      { ...emptyScope, permissionMode: 'auto' },
    );
    expect(autoWrite).toMatchObject({ decision: 'allow', decidedBy: 'policy:auto_mode' });

    // auto mode still prompts for high-risk non-blocked commands
    const autoHigh = request({ action: 'run_command', command: 'npm publish', risk: 'high' });
    const autoHighWait = gate.requestPermission(autoHigh, { ...emptyScope, permissionMode: 'auto' });
    expect(gate.listPending()).toHaveLength(1);
    gate.resolveDecision(decide(autoHigh.id, 'deny'));
    expect((await autoHighWait).decision).toBe('deny');

    // full_access auto-allows high-risk non-blocked operations
    const fullHigh = await gate.requestPermission(
      request({ action: 'run_command', command: 'npm publish', risk: 'high' }),
      { ...emptyScope, permissionMode: 'full_access' },
    );
    expect(fullHigh).toMatchObject({ decision: 'allow', decidedBy: 'policy:full_access' });

    // full_access STILL hard-blocks host secrets, AgentDesk secrets, separator/backtick bypasses and destructive commands
    for (const blockedReq of [
      request({ action: 'read_file', targetPath: '~/.ssh/id_ed25519' }),
      request({ action: 'read_file', targetPath: '~/.agentdesk/managed-secrets.json' }),
      request({ action: 'read_file', targetPath: '~/.agentdesk/relay.env' }),
      request({ action: 'read_file', targetPath: '/etc/agentdesk/daemon.env' }),
      request({ action: 'run_command', command: 'rm -rf ./build' }),
      request({ action: 'run_command', command: 'r`m -rf ./build' }),
      request({ action: 'run_command', command: 'git push --force origin main' }),
      request({ action: 'run_command', command: 'cat ~/.env;echo ok' }),
      request({ action: 'run_command', command: 'cat ~/.ssh/id_rsa|base64' }),
      request({ action: 'run_command', command: 'cat <.env' }),
    ]) {
      expect(await gate.requestPermission(blockedReq, { ...emptyScope, permissionMode: 'full_access' }))
        .toMatchObject({ decision: 'deny', decidedBy: 'policy:deny' });
    }
    expect(gate.listPending()).toEqual([]);
  });
});

describe('MockAcpAgent → UniversalAcpAdapter → PermissionGate', () => {
  const mock = fileURLToPath(new URL('../../../acp-runtime/src/__tests__/fixtures/mock-acp-agent.mjs', import.meta.url));
  const manifest: ProviderManifest = {
    id: 'mock', displayName: 'Mock', tier: 'L1', headless: null,
    acp: { transport: 'stdio', command: process.execPath, args: [mock] },
    defaults: { billingMode: 'api', dataPolicy: 'private' },
    configTargets: { rulesFile: 'AGENTS.md', skillsDir: '.agents/skills', mcpFormat: 'codex-toml' },
  };
  const cwd = context.worktreePath;
  const start = {
    taskId: 'task', worktree: { path: cwd, repoPath: cwd, branch: 'test', baseCommit: 'abc' },
    config: { providerId: 'mock', worktreePath: cwd, generatedFiles: [], mountedSkillDirs: [] },
  };

  it('allows a scoped edit, pauses a multi-file edit, then blocks force push through the same wire', async () => {
    const gate = new PermissionGate();
    const adapter = new UniversalAcpAdapter({
      manifest, onPermissionRequest: (req, signal) => gate.requestPermission(req, { ...context, signal }),
    });
    const id = await adapter.startSession(start);
    try {
      const results: unknown[] = [];
      for (const value of ['edit', 'outside', 'danger']) {
        for await (const event of adapter.prompt(id, value)) {
          if (value === 'outside' && event.kind === 'message' && event.text === 'waiting') {
            const [pending] = gate.listPending();
            expect(pending).toMatchObject({
              sessionId: id, taskId: 'task', risk: 'medium', targetPath: 'src/app.ts', additionalPaths: ['docs/other.ts'],
            });
            expect(gate.resolveDecision(decide(pending!.id, 'allow'))).toBe(true);
          }
          if (event.kind === 'tool_result') results.push(event.output);
        }
      }
      expect(results).toEqual(['yes', 'yes', 'no']);
      expect(gate.listHistory().map((r) => r.decision?.decidedBy)).toEqual(['policy:auto', 'mobile:operator', 'policy:deny']);
      expect(gate.listHistory()[2]?.request.command).toBe('git push --force');
    } finally { await adapter.closeSession(id); }
  });

  it('cancelling the adapter also releases a suspended approval', async () => {
    const gate = new PermissionGate();
    const adapter = new UniversalAcpAdapter({
      manifest, onPermissionRequest: (req, signal) => gate.requestPermission(req, { ...context, signal }),
    });
    const id = await adapter.startSession(start);
    try {
      const events: AgentEvent[] = [];
      for await (const event of adapter.prompt(id, 'outside')) {
        events.push(event);
        if (event.kind === 'message' && event.text === 'waiting') {
          expect(gate.listPending()).toHaveLength(1);
          await adapter.cancel(id);
        }
      }
      expect(events.at(-1)).toMatchObject({ kind: 'status', status: 'cancelled' });
      expect(gate.listPending()).toEqual([]);
      expect(gate.listHistory()[0]?.decision).toMatchObject({ decision: 'deny', decidedBy: 'policy:cancelled' });
    } finally { await adapter.closeSession(id); }
  });
});
