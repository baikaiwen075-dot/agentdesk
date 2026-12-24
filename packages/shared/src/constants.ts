export const DEFAULT_DAEMON_PORT = 4789;
export const DEFAULT_RELAY_PORT = 4790;
/** The worktree manager resolves this directory name against the host drive or base path. */
export const DEFAULT_WORKTREE_ROOT_NAME = 'ad-wt';
export const UTF8_PROCESS_ENV = {
  LANG: 'en_US.UTF-8', LC_ALL: 'C.UTF-8', PYTHONUTF8: '1', FORCE_COLOR: '0', NO_COLOR: '1',
} as const;
export const DAEMON_CREDENTIAL = /^AGENTDESK_(?:SECRET_|(?:WORKER_TOKEN(?:_HASH)?|RELAY_TOKEN|CLIENT_TOKENS?|CLIENT_TOKEN_HASHES|PAIRING_CODE|CF_ACCESS_CLIENT_ID|CF_ACCESS_CLIENT_SECRET|DAEMON_AUTH_TOKEN(?:_HASH)?)$)/i;

/** Filter the inherited environment before applying explicit per-invocation overrides. */
export function inheritedEnvironment(base: Record<string, string | undefined>) {
  return Object.fromEntries(Object.entries(base).filter(([key]) => !DAEMON_CREDENTIAL.test(key)));
}

export const PROTOCOL_VERSION = '0.1.0';
export const USD_TO_CNY = 7.25;

export const RISK_LEVELS = ['low', 'medium', 'high'] as const;
export const COLLECTOR_MODES = ['none', 'ops_health', 'tech_intel'] as const;
export const PIPELINE_SEVERITIES = ['ok', 'warn', 'alert'] as const;
export const PERMISSION_MODES = ['review', 'auto', 'full_access'] as const;
export const TASK_STATUSES = [
  'queued', 'planning', 'running', 'awaiting_approval', 'reviewing',
  'completed', 'failed', 'cancelled',
] as const;
export const INTEGRATION_TIERS = ['L1', 'L2', 'L3'] as const;
export const BILLING_MODES = ['subscription', 'api'] as const;
export const DATA_POLICIES = ['private', 'training_allowed'] as const;
