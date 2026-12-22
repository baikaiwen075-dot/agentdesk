import { expect, it } from 'vitest';
import {
  DEPARTMENT_MCPS, DEPARTMENT_PACKS, McpAssetSchema, McpServerConfigSchema, RoleProfileSchema, RuleAssetSchema, WorkspaceModeSchema,
} from '../index.js';

it('ships five complete, internally consistent department production-line packs', () => {
  expect(DEPARTMENT_PACKS.map(pack => pack.id)).toEqual(['software', 'intelligence', 'learning', 'content', 'operations']);
  for (const pack of DEPARTMENT_PACKS) {
    expect(pack.profile.mcpServerIds).toEqual(pack.mcpIds);
    expect(pack.mcpIds).not.toContain('memory');
    expect(pack.mcps.every(server => server.transport === 'streamable_http')).toBe(true);
    expect([pack.mcpIds, pack.optionalMcpIds]).toEqual({
      software: [['context7', 'deepwiki'], ['sequential-thinking']],
      intelligence: [['deepwiki', 'cloudflare-docs'], ['playwright']],
      learning: [['context7'], ['sequential-thinking']],
      content: [[], ['playwright', 'sequential-thinking']],
      operations: [['cloudflare-docs'], ['sequential-thinking']],
    }[pack.id]);
    for (const key of pack.optionalMcpIds) expect(DEPARTMENT_MCPS[key]).toBeDefined();
    expect(pack.pipelineCode).toMatch(/^0[1-5]$/);
    expect(pack.pipelineName).toContain('生产线');
    expect(WorkspaceModeSchema.parse(pack.recommendedWorkspaceMode)).toBe(pack.id === 'software' ? 'git_worktree' : 'folder_artifacts');
    expect(pack.taskTemplates).toHaveLength(2);
    expect(RuleAssetSchema.parse(pack.rule).id).toBe('dept-' + pack.id + '-rule');
    expect(RoleProfileSchema.parse(pack.profile)).toMatchObject({
      id: 'dept-' + pack.id + '-profile', ruleIds: [pack.rule.id], skillIds: [], mcpServerIds: pack.mcpIds,
      permissionPolicy: { low: 'allow', medium: 'ask', high: 'deny' },
    });
    expect(pack.mcps.map(server => McpAssetSchema.parse(McpServerConfigSchema.parse(server)).id)).toEqual(pack.mcpIds);
  }
});
