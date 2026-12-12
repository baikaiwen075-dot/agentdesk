import { existsSync } from 'node:fs';
import type { FastifyInstance, RouteShorthandOptions } from 'fastify';
import { z } from 'zod';
import {
  AgentDeskError, PermissionDecisionSchema, PROTOCOL_VERSION,
  type AgentDeskErrorCode, type NodeDescriptor, type ProviderManifest,
} from '@agentdesk/shared';
import { buildTerminalLaunchSpec, probeAllProviders } from '@agentdesk/acp-runtime';
import { deleteAsset, loadAssetLibrary, saveAsset } from '@agentdesk/config-compiler';
import {
  CreatePlanSchema, DispatchPlanSchema, DispatchTaskSchema, GeneratePlanSchema, MergeTaskSchema, NewProjectSchema,
  summarizeUsage, type AgentDeskOrchestrator,
} from '@agentdesk/core';

const statusCodes: Record<AgentDeskErrorCode, number> = {
  INVALID_INPUT: 400, PRIVACY_POLICY_VIOLATION: 403, PERMISSION_DENIED: 403, NOT_FOUND: 404,
  INVALID_STATE: 409, SCOPE_CONFLICT: 409, WORKTREE_ERROR: 409, SECRET_NOT_FOUND: 503, PROVIDER_UNAVAILABLE: 503,
};

export function errorResponse(error: unknown) {
  if (error instanceof AgentDeskError) {
    const code: AgentDeskErrorCode = error.code;
    return { status: statusCodes[code], code, message: error.message };
  }
  if (error instanceof z.ZodError) {
    return { status: 400, code: 'INVALID_INPUT', message: 'Invalid request', issues: error.issues.map(({ path, code }) => ({ path, code })) };
  }
  if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
    && error.statusCode >= 400 && error.statusCode < 500) {
    return { status: error.statusCode, code: 'INVALID_INPUT', message: 'Invalid request' };
  }
  return { status: 500, code: 'INTERNAL_ERROR', message: 'Internal daemon error' };
}

const text = z.string().regex(/\S/);
const idSchema = z.object({ id: text }).strict();
const pathId = (req: { params: unknown }) => idSchema.parse(req.params).id;
const projectFilter = z.object({ projectId: text.optional() });
const taskFilter = z.object({ taskId: text.optional() });
const usageFilter = projectFilter.merge(taskFilter).extend({ providerId: text.optional() }).strict();
const decisionBody = PermissionDecisionSchema.extend({
  requestId: text.optional(), decidedBy: text.default('operator'), decidedAt: PermissionDecisionSchema.shape.decidedAt.optional(),
  decidedVia: z.enum(['desktop', 'mobile', 'api']).default('api'),
});
const empty = z.object({}).strict().optional();

interface ApiOptions {
  orchestrator: AgentDeskOrchestrator;
  providers: readonly ProviderManifest[];
  nodeId: NodeDescriptor['id'];
  assetsDir: string;
  currentNode: () => NodeDescriptor;
  canDispatch: () => boolean;
}

export function registerApi(app: FastifyInstance, { orchestrator, providers, nodeId, assetsDir, currentNode, canDispatch }: ApiOptions) {
  const { store } = orchestrator;
  const dispatch: RouteShorthandOptions = {
    onRequest: async (_request, reply) => {
      if (!canDispatch()) {
        return reply.code(503).send({ code: 'NODE_DEGRADED', message: 'Database heartbeat failed. Retry after recovery.' });
      }
    },
  };
  app.get('/health', async () => ({ ok: canDispatch(), version: PROTOCOL_VERSION, nodeId }));
  app.get('/nodes', async () => {
    const node = currentNode();
    if (node.status !== 'degraded') return store.listNodes();
    try { return [...store.listNodes().filter((n) => n.id !== nodeId), node]; }
    catch { return [node]; }
  });
  app.get('/providers', async () => providers);
  app.post('/providers/probe', async (req) => {
    const { providerId } = z.object({ providerId: text.optional() }).strict().default({}).parse(req.body);
    const selected = providerId ? providers.filter((p) => p.id === providerId) : providers;
    if (!selected.length && providerId) throw new AgentDeskError('NOT_FOUND', 'Provider not found');
    return probeAllProviders(selected);
  });

  app.get('/projects', async () => store.listProjects());
  app.post('/projects', async (req, reply) => {
    const project = store.createProject(NewProjectSchema.parse(req.body));
    return reply.code(201).send(project);
  });
  app.delete('/projects/:id', async (req, reply) => {
    empty.parse(req.body);
    orchestrator.deleteProject(pathId(req));
    return reply.code(204).send();
  });

  app.get('/plans', async (req) => store.listPlans(projectFilter.strict().parse(req.query).projectId));
  app.post('/plans', async (req, reply) => {
    const plan = orchestrator.createPlan(CreatePlanSchema.parse(req.body));
    return reply.code(201).send(plan);
  });
  app.post('/plans/generate', dispatch, async (req, reply) => {
    const plan = await orchestrator.generatePlanWithPlanner(GeneratePlanSchema.parse(req.body));
    return reply.code(201).send(plan);
  });
  app.post('/plans/:id/dispatch', dispatch, async (req, reply) => {
    const tasks = await orchestrator.dispatchPlan(pathId(req), DispatchPlanSchema.optional().parse(req.body));
    return reply.code(202).send({ tasks });
  });

  app.get('/tasks', async (req) => store.listTasks(projectFilter.extend({ planId: text.optional() }).strict().parse(req.query)));
  app.post('/tasks', dispatch, async (req, reply) => {
    const task = await orchestrator.dispatchSingleTask(DispatchTaskSchema.parse(req.body));
    return reply.code(202).send(task);
  });
  app.get('/tasks/:id', async (req) => store.requireTask(pathId(req)));
  app.get('/tasks/:id/events', async (req) => {
    const task = store.requireTask(pathId(req));
    const { afterSeq, limit } = z.object({
      afterSeq: z.coerce.number().int().safe().nonnegative().optional(),
      limit: z.coerce.number().int().positive().max(10000).optional(),
    }).strict().parse(req.query);
    return store.listTaskEvents(task.id, afterSeq, limit);
  });
  app.get('/tasks/:id/diff', async (req) => orchestrator.getTaskDiff(pathId(req)));
  app.post('/tasks/:id/prompt', async (req, reply) => {
    const { prompt } = z.object({ prompt: text }).strict().parse(req.body);
    orchestrator.sendFollowUpPrompt(pathId(req), prompt);
    return reply.code(202).send({ queued: true });
  });
  app.post('/tasks/:id/cancel', async (req) => {
    empty.parse(req.body);
    return orchestrator.cancelTask(pathId(req));
  });
  app.post('/tasks/:id/review', async (req) => {
    const { reviewerProviderId } = z.object({ reviewerProviderId: text }).strict().parse(req.body);
    return orchestrator.runCrossReview(pathId(req), reviewerProviderId);
  });
  app.post('/tasks/:id/merge', async (req) => orchestrator.mergeTask(pathId(req), MergeTaskSchema.parse(req.body)));
  app.get('/tasks/:id/terminal', async (req) => {
    const task = store.requireTask(pathId(req));
    if (!task.worktreePath || !existsSync(task.worktreePath)) throw new AgentDeskError('INVALID_STATE', 'No active worktree');
    return buildTerminalLaunchSpec(task.worktreePath);
  });

  app.get('/approvals', async (req) => {
    const { taskId } = taskFilter.strict().parse(req.query);
    const history = store.listApprovals(taskId);
    return { pending: history.filter((item) => !item.decision).map((item) => item.request), history };
  });
  app.post('/approvals/:id/decide', async (req) => {
    const id = pathId(req);
    const { decidedVia, requestId, ...rest } = decisionBody.parse(req.body);
    if (requestId && id !== requestId) throw new AgentDeskError('INVALID_INPUT', 'Mismatched approval ID');
    return orchestrator.decideApproval({ ...rest, requestId: id, decidedAt: rest.decidedAt ?? new Date().toISOString() }, decidedVia);
  });

  app.get('/assets', async () => {
    const library = loadAssetLibrary({ globalDir: assetsDir });
    return {
      rules: [...library.rules.values()], skills: [...library.skills.values()],
      mcps: [...library.mcpServers.values()], profiles: [...library.profiles.values()],
    };
  });
  for (const group of ['rules', 'mcps', 'profiles'] as const) {
    const path = '/assets/' + group + '/:id';
    app.put(path, async (req) => {
      const id = pathId(req);
      const body = z.record(z.unknown()).parse(req.body);
      return saveAsset(assetsDir, group, id, { id, ...body });
    });
    app.delete(path, async (req, reply) => {
      empty.parse(req.body);
      deleteAsset(assetsDir, group, pathId(req));
      return reply.code(204).send();
    });
  }

  app.get('/telemetry/usage', async (req) => store.listUsageRecords(usageFilter.parse(req.query)));
  app.get('/telemetry/summary', async (req) => summarizeUsage(store.listUsageRecords(usageFilter.parse(req.query))));
}
