import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  AgentDeskError, PlanSpecSchema, ProjectSchema, SubTaskSpecSchema, type PlanSpec, type ScopeConflict, type SubTaskSpec,
} from '@agentdesk/shared';
import { VerifyCommandSchema } from './store.js';

const text = z.string().regex(/\S/);
const provider = SubTaskSpecSchema.shape.providerId.unwrap();
export const CreatePlanSchema = PlanSpecSchema.innerType().extend({
  id: text.optional(), plannerProviderId: provider.optional(),
});
export const GeneratePlanSchema = z.object({
  projectId: text, objective: text, plannerProviderId: provider,
}).strict();
const automation = {
  autoReviewProviderId: provider.nullable().optional(),
  autoReviewLoop: ProjectSchema.shape.autoReviewLoop,
  autoReviewMaxRounds: ProjectSchema.shape.autoReviewMaxRounds,
  fallbackProviderIds: ProjectSchema.shape.fallbackProviderIds,
};
export const FollowUpSchema = z.object({
  prompt: text, providerId: provider.optional(), ...automation,
}).strict();
const execution = {
  ...automation,
  verifyCommand: VerifyCommandSchema.optional(), budgetLimitUsd: z.number().finite().nonnegative().optional(),
};
export const DispatchPlanSchema = z.object({
  ...execution, defaultProviderId: provider.optional(), roleProfileId: text.optional(),
}).strict();
export const DispatchTaskSchema = SubTaskSpecSchema.omit({ id: true, dependsOn: true }).extend({
  ...execution, projectId: text, providerId: provider, writeScope: SubTaskSpecSchema.shape.writeScope.default([]),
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

export function detectScopeConflicts(subtasks: readonly SubTaskSpec[]): ScopeConflict[] {
  const byId = new Map(subtasks.map((task) => [task.id, task]));
  const ancestors = new Map<string, Set<string>>();
  for (const task of subtasks) {
    const seen = new Set<string>();
    const stack = [...task.dependsOn];
    while (stack.length) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...(byId.get(id)?.dependsOn ?? []));
    }
    ancestors.set(task.id, seen);
  }
  const conflicts: ScopeConflict[] = [];
  const normalize = (path: string) => path.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
  for (const [i, left] of subtasks.entries()) {
    for (const right of subtasks.slice(i + 1)) {
      if (ancestors.get(left.id)!.has(right.id) || ancestors.get(right.id)!.has(left.id)) continue;
      const paths = new Set<string>();
      for (const a of left.writeScope) {
        for (const b of right.writeScope) {
          const x = normalize(a);
          const y = normalize(b);
          if (x === y || x.startsWith(y + '/')) paths.add(a);
          else if (y.startsWith(x + '/')) paths.add(b);
        }
      }
      for (const path of paths) conflicts.push({ path, subtaskIds: [left.id, right.id] });
    }
  }
  return conflicts;
}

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
  return PlanSpecSchema.parse({
    ...z.record(z.unknown()).parse(data), id: randomUUID(), projectId: input.projectId, objective: input.objective,
  });
}

export function contractBrief(spec: PlanSpec | undefined, scope: string[]) {
  return [
    '## Task contract', 'Write scope: ' + JSON.stringify(scope),
    ...(spec?.sharedContracts.map((c) => '- ' + c.description + ' (' + c.paths.join(', ') + ')') ?? []),
  ].join('\n');
}
