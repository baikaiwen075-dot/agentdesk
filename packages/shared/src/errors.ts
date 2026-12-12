import type { DataPolicy, ScopeConflict } from './schemas.js';

export type AgentDeskErrorCode =
  | 'NOT_FOUND'
  | 'INVALID_INPUT'
  | 'INVALID_STATE'
  | 'PRIVACY_POLICY_VIOLATION'
  | 'SCOPE_CONFLICT'
  | 'PERMISSION_DENIED'
  | 'PROVIDER_UNAVAILABLE'
  | 'SECRET_NOT_FOUND'
  | 'WORKTREE_ERROR';

export class AgentDeskError<Code extends AgentDeskErrorCode = AgentDeskErrorCode> extends Error {
  constructor(readonly code: Code, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class PrivacyPolicyViolationError extends AgentDeskError<'PRIVACY_POLICY_VIOLATION'> {
  constructor(readonly projectPolicy: DataPolicy, readonly targetPolicy: DataPolicy) {
    super('PRIVACY_POLICY_VIOLATION', `Project policy ${projectPolicy} disallows target policy ${targetPolicy}`);
  }
}

export function assertDataPolicyCompatible(
  projectPolicy: DataPolicy,
  providerPolicy: DataPolicy,
  accountPolicy?: DataPolicy,
): void {
  if (projectPolicy === 'private' && (providerPolicy === 'training_allowed' || accountPolicy === 'training_allowed')) {
    throw new PrivacyPolicyViolationError(projectPolicy, 'training_allowed');
  }
}

export class ScopeConflictError extends AgentDeskError<'SCOPE_CONFLICT'> {
  constructor(readonly conflict: ScopeConflict) {
    super('SCOPE_CONFLICT', `Conflicting write scope on ${conflict.path} for ${conflict.subtaskIds.join(', ')}`);
  }
}

export class PermissionDeniedError extends AgentDeskError<'PERMISSION_DENIED'> {
  constructor(readonly requestId: string, reason: string) {
    super('PERMISSION_DENIED', reason);
  }
}

export class ProviderUnavailableError extends AgentDeskError<'PROVIDER_UNAVAILABLE'> {
  constructor(readonly providerId: string, reason: string) {
    super('PROVIDER_UNAVAILABLE', reason);
  }
}

export class WorktreeError extends AgentDeskError<'WORKTREE_ERROR'> {
  readonly conflictingFiles: readonly string[];

  constructor(readonly path: string, message: string, options?: ErrorOptions & { conflictingFiles?: string[] }) {
    super('WORKTREE_ERROR', message, options);
    this.conflictingFiles = options?.conflictingFiles ?? [];
  }
}
