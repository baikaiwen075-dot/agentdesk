import { fileURLToPath } from 'node:url';
import type { PermissionDecision, ProviderManifest } from '@agentdesk/shared';

export const mock: ProviderManifest = {
  id: 'mock', displayName: 'MockAcpAgent', tier: 'L1', headless: null,
  acp: {
    command: process.execPath, transport: 'stdio',
    args: [fileURLToPath(new URL('./mock-workspace-agent.mjs', import.meta.url))],
  },
  defaults: { dataPolicy: 'private', billingMode: 'api', pricingPer1MTokens: { inputUsd: 2, outputUsd: 5, cacheReadUsd: 1 } },
  configTargets: { rulesFile: 'AGENTS.md', skillsDir: '.agents/skills', mcpFormat: 'codex-toml' },
};
export const reviewer: ProviderManifest = {
  ...mock, id: 'reviewer', defaults: { dataPolicy: 'private', billingMode: 'subscription' },
};
export const contributor: ProviderManifest = {
  ...mock, id: 'muse-code', defaults: { dataPolicy: 'training_allowed', billingMode: 'subscription' },
};
export function subtask(id: string, writeScope = [id + '.txt'], dependsOn: string[] = []) {
  return { id, title: id, prompt: id, writeScope, dependsOn, providerId: 'mock' };
}
export function decision(requestId: string, decision: 'allow' | 'deny' = 'allow'): PermissionDecision {
  return { requestId, decision, decidedBy: 'operator', decidedAt: new Date().toISOString() };
}
