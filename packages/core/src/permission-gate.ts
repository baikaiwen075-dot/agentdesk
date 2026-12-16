import {
  PermissionDecisionSchema, PermissionRequestSchema,
  type ApprovalRecord, type PermissionDecision, type PermissionMode, type PermissionRequest, type RoleProfile, type WorkspaceMode,
} from '@agentdesk/shared';
import { inspectRequest } from './guards.js';

export interface PermissionContext {
  roleProfile: Pick<RoleProfile, 'permissionPolicy'>;
  worktreePath: string;
  writeScope: readonly string[];
  workspaceMode?: WorkspaceMode;
  referencesPath?: string;
  permissionMode?: PermissionMode;
  signal?: AbortSignal;
}

export interface PermissionGateOptions {
  onApprovalRequested?: (request: PermissionRequest) => void | Promise<void>;
  timeoutMs?: number;
}

function policyDecision(requestId: string, decision: 'allow' | 'deny', decidedBy: string, reason: string): PermissionDecision {
  return { requestId, decision, decidedBy, reason, decidedAt: new Date().toISOString() };
}

export class PermissionGate {
  private readonly history = new Map<string, ApprovalRecord>();
  private readonly resolved = new Set<string>();
  private readonly pending = new Map<string, (decision: PermissionDecision) => void>();

  constructor(private readonly options: PermissionGateOptions = {}) {}

  private remember(id: string) {
    this.resolved.add(id);
    if (this.resolved.size > 500) {
      const oldest = this.resolved.values().next().value!;
      this.resolved.delete(oldest);
      this.history.delete(oldest);
    }
  }

  async requestPermission(input: PermissionRequest, context: PermissionContext): Promise<PermissionDecision> {
    const request = PermissionRequestSchema.parse(input);
    const { id } = request;
    if (this.history.has(id)) throw new Error('Duplicate permission request: ' + id);
    const guard = inspectRequest(request, context.worktreePath, context.writeScope, context);
    if (guard.block) request.risk = 'high';
    else if (guard.ask && request.risk === 'low') request.risk = 'medium';
    const mode = context.permissionMode;
    const effectivePolicy: RoleProfile['permissionPolicy'] = mode === 'full_access'
      ? { low: 'allow', medium: 'allow', high: 'allow' }
      : mode === 'auto'
      ? { low: 'allow', medium: 'allow', high: 'ask' }
      : mode === 'review'
      ? { low: 'allow', medium: 'ask', high: context.roleProfile.permissionPolicy.high === 'deny' ? 'deny' : 'ask' }
      : context.roleProfile.permissionPolicy;
    const policy = effectivePolicy[request.risk];
    const record: ApprovalRecord = { request };
    this.history.set(id, record);

    const deny = (by: string, reason: string) => policyDecision(id, 'deny', by, reason);
    if (guard.block || policy === 'deny') {
      record.decision = deny('policy:deny', guard.block ?? 'Denied by role policy');
    } else if (context.signal?.aborted) {
      record.decision = deny('policy:cancelled', 'Task cancelled');
    } else if (mode === 'full_access') {
      record.decision = policyDecision(id, 'allow', 'policy:full_access', 'Allowed by full_access permission mode');
    } else if (!guard.ask && policy === 'allow') {
      record.decision = policyDecision(
        id,
        'allow',
        mode === 'auto' ? 'policy:auto_mode' : 'policy:auto',
        mode === 'auto' ? 'Allowed by auto permission mode' : 'Allowed by role policy',
      );
    }
    if (record.decision) {
      this.remember(id);
      return { ...record.decision };
    }

    return new Promise((resolve) => {
      const cancel = () => this.resolveDecision(deny('policy:cancelled', 'Task cancelled'));
      const timer = setTimeout(() => {
        this.resolveDecision(deny('policy:timeout', 'Approval timed out'));
      }, this.options.timeoutMs ?? 300_000);
      this.pending.set(id, (decision) => {
        clearTimeout(timer);
        context.signal?.removeEventListener('abort', cancel);
        this.pending.delete(id);
        record.decision = decision;
        this.remember(id);
        resolve({ ...decision });
      });
      context.signal?.addEventListener('abort', cancel, { once: true });
      // Register first so even a synchronous desktop response can resolve the request.
      const failed = () => this.resolveDecision(deny('policy:error', 'Could not request approval'));
      try {
        void Promise.resolve(this.options.onApprovalRequested?.(structuredClone(request))).catch(failed);
      } catch {
        failed();
      }
    });
  }

  resolveDecision(input: PermissionDecision): boolean {
    const decision = PermissionDecisionSchema.parse(input);
    const settle = this.pending.get(decision.requestId);
    if (!settle) return false;
    settle(decision);
    return true;
  }

  cancelTaskPending(taskId: string): number {
    let count = 0;
    for (const [id, settle] of this.pending) {
      if (this.history.get(id)?.request.taskId === taskId) {
        settle(policyDecision(id, 'deny', 'policy:cancelled', 'Task cancelled'));
        count++;
      }
    }
    return count;
  }

  listPending(): PermissionRequest[] {
    return [...this.pending.keys()].map((id) => structuredClone(this.history.get(id)!.request));
  }

  getRequest(id: string): PermissionRequest | undefined {
    return structuredClone(this.history.get(id)?.request);
  }

  listHistory(taskId?: string): ApprovalRecord[] {
    return structuredClone([...this.history.values()].filter((record) => taskId === undefined || record.request.taskId === taskId));
  }
}
