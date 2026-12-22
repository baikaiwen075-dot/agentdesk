import type {
  AgentEvent, DataPolicy, PermissionDecision, ProviderManifest, TokenUsage,
} from './schemas.js';

export interface ProbeResult {
  available: boolean;
  executablePath?: string;
  version?: string;
  diagnostic?: string;
}

export interface RepositoryInspection {
  exists: boolean;
  isDirectory: boolean;
  isRepo: boolean;
  hasCommits: boolean;
  currentBranch?: string;
}

export interface WorktreeInfo {
  repoPath: string;
  path: string;
  branch: string;
  baseCommit: string;
}

export interface CompiledWorkspaceConfig {
  providerId: string;
  worktreePath: string;
  /** Paths relative to the worktree, for registration in its Git exclude file. */
  generatedFiles: readonly string[];
  mountedSkillDirs: readonly string[];
  envOverrides?: Record<string, string>;
  extraArgs?: readonly string[];
  promptPrefix?: string;
}

export interface AgentAdapter {
  readonly manifest: ProviderManifest;
  probe(): Promise<ProbeResult>;
  startSession(options: {
    taskId: string;
    resumeSessionId?: string;
    worktree: WorktreeInfo;
    config: CompiledWorkspaceConfig;
    projectPolicy?: DataPolicy;
    accountPolicy?: DataPolicy;
  }): Promise<string>;
  prompt(sessionId: string, prompt: string): AsyncIterable<AgentEvent>;
  decidePermission(sessionId: string, decision: PermissionDecision): Promise<void>;
  cancel(sessionId: string): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
}

export interface CostSummary {
  subscriptionUsage: TokenUsage;
  apiUsage: TokenUsage;
  estimatedApiCostUsd: number;
  unpricedApiRecords: number;
}
