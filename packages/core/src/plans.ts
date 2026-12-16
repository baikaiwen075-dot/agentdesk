import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  AgentDeskError, PlanSpecSchema, ProjectSchema, SubTaskSpecSchema, detectScopeConflicts, type PlanSpec,
} from '@agentdesk/shared';
import { VerifyCommandSchema } from './store.js';

const text = z.string().regex(/\S/);
const provider = SubTaskSpecSchema.shape.providerId.unwrap();
export const CreatePlanSchema = PlanSpecSchema.innerType().extend({
  id: text.optional(), plannerProviderId: provider.optional(),
});
export const GeneratePlanSchema = z.object({
  projectId: text, objective: text, plannerProviderId: provider, useMemory: z.boolean().optional(),
}).strict();
const automation = {
  autoReviewProviderId: provider.nullable().optional(),
  autoReviewLoop: ProjectSchema.shape.autoReviewLoop,
  autoReviewMaxRounds: ProjectSchema.shape.autoReviewMaxRounds,
  fallbackProviderIds: ProjectSchema.shape.fallbackProviderIds,
};
export const FollowUpSchema = z.object({
  prompt: text, providerId: provider.optional(), permissionMode: ProjectSchema.shape.permissionMode, ...automation,
}).strict();
const execution = {
  ...automation, useMemory: z.boolean().optional(), permissionMode: ProjectSchema.shape.permissionMode,
  verifyCommand: VerifyCommandSchema.optional(), budgetLimitUsd: z.number().finite().nonnegative().optional(),
};
export const DispatchPlanSchema = z.object({
  ...execution, nodeId: SubTaskSpecSchema.shape.nodeId, defaultProviderId: provider.optional(), roleProfileId: text.optional(),
}).strict();
export const DispatchTaskSchema = SubTaskSpecSchema.omit({ id: true, dependsOn: true }).extend({
  ...execution, department: ProjectSchema.shape.department, projectId: text, providerId: provider, writeScope: SubTaskSpecSchema.shape.writeScope.default([]),
});
export const DispatchRaceSchema = DispatchTaskSchema.omit({ providerId: true }).extend({
  providerIds: z.array(provider).min(2).refine(ids => new Set(ids).size === ids.length, 'Select distinct providers to race'),
}).strict();
export const MergeTaskSchema = z.object({
  strategy: z.enum(['squash', 'merge']), commitMessage: text.optional(), cleanup: z.boolean().optional(),
}).strict();
export const AdoptRaceSchema = MergeTaskSchema.extend({
  winnerTaskId: text, cleanupLosers: z.boolean().default(true),
}).strict();

export { detectScopeConflicts };

export function preparePlan(input: z.input<typeof CreatePlanSchema>) {
  const { plannerProviderId, ...data } = CreatePlanSchema.parse(input);
  const spec = PlanSpecSchema.parse({ ...data, id: data.id ?? randomUUID() });
  spec.scopeConflicts = detectScopeConflicts(spec.subtasks);
  return { spec, plannerProviderId };
}

export function plannerPrompt(objective: string, providers: string[]) {
  return [
    'Read-only planning. Do not modify files or run commands. Return only a JSON object of this shape.',
    '{"subtasks":[{"id":"a","title":"...","prompt":"...","providerId":"...","dependsOn":[],"writeScope":["src/path"]}],',
    '"sharedContracts":[{"id":"contract","description":"...","paths":["src/path"]}]}',
    'Select providers from ' + providers.join(', ') + '. Use repository-relative paths and order overlapping writes.',
    'Use Simplified Chinese (简体中文) for subtasks[].title, subtasks[].prompt and sharedContracts[].description unless the objective explicitly requests another language.',
    'Objective: ' + objective,
  ].join('\n');
}

export function parsePlannerResponse(response: string, input: z.infer<typeof GeneratePlanSchema>): PlanSpec {
  const json = /```(?:json)?\s*([\s\S]*?)```/i.exec(response)?.[1] ?? response;
  let data: unknown;
  try { data = JSON.parse(json.slice(json.indexOf('{'), json.lastIndexOf('}') + 1)); }
  catch { throw new AgentDeskError('INVALID_INPUT', 'Planner did not return valid JSON'); }
  // Never let model output select the owning project, objective or persisted identity.
  const plan = PlanSpecSchema.parse({
    ...z.record(z.unknown()).parse(data), id: randomUUID(), projectId: input.projectId, objective: input.objective,
  });
  // Generated text cannot opt a task into sending data to a different host.
  for (const subtask of plan.subtasks) delete subtask.nodeId;
  return plan;
}

export function contractBrief(spec: PlanSpec | undefined, scope: string[], artifacts = false) {
  return [
    '## Task contract', 'Write scope: ' + JSON.stringify(scope),
    ...(artifacts ? ['references/ 是只读项目资料，请跳过 references/outputs/ 和隐藏配置。禁止修改或删除原件。'
      + '所有交付物（.md、.html、.svg、.json 等）请使用相对路径写在当前工作目录，不能写入 references/。无需 Git 提交。'] : []),
    ...(spec?.sharedContracts.map((c) => '- ' + c.description + ' (' + c.paths.join(', ') + ')') ?? []),
  ].join('\n');
}
