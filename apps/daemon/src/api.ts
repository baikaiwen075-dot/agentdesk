import { existsSync } from 'node:fs';
import type { FastifyInstance, FastifyRequest, RouteShorthandOptions } from 'fastify';
import { z } from 'zod';
import {
  BriefingWebhookConfigSchema, CreateScheduleSchema, GenerateBriefingSchema, SchedulePatchSchema,
  CreateMemorySchema, MemoryQuerySchema, RecallMemorySchema, UpdateMemorySchema,
  SaveTelegramConfigSchema, TelegramConfigSchema, TestTelegramConfigSchema,
  AgentDeskError, parseMcpImport, PermissionDecisionSchema, ProjectSchema, PROTOCOL_VERSION,
  type InvalidationResource, type AgentDeskErrorCode, type NodeDescriptor, type OperationProgress, type ProbeResult, type ProviderManifest,
} from '@agentdesk/shared';
import { buildTerminalLaunchSpec } from '@agentdesk/acp-runtime';
import { deleteAsset, installDepartment, discoverLocalMcpServers, saveAsset, type AssetLibrary } from '@agentdesk/config-compiler';
import {
  AdoptRaceSchema, CreatePlanSchema, DispatchPlanSchema, DispatchRaceSchema, DispatchTaskSchema,
  FollowUpSchema, GeneratePlanSchema, MergeTaskSchema, NewProjectSchema,
  summarizeUsage, type AgentDeskOrchestrator,
} from '@agentdesk/core';
import { Operations } from './operations.js';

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
const registerProject = NewProjectSchema.extend({ initGit: z.boolean().optional() });
const projectPatch = ProjectSchema.pick({
  name: true, workspaceMode: true, defaultBranch: true, dataPolicy: true, worktreeRoot: true,
  autoReviewLoop: true, fallbackProviderIds: true, memoryEnabled: true,
}).partial().extend({
  defaultNodeId: ProjectSchema.shape.defaultNodeId.nullable(),
  cloudRepoPath: ProjectSchema.shape.cloudRepoPath.nullable(),
  department: ProjectSchema.shape.department.nullable(),
  permissionMode: ProjectSchema.shape.permissionMode.nullable(),
  autoReviewProviderId: ProjectSchema.shape.autoReviewProviderId.nullable(),
  autoReviewMaxRounds: ProjectSchema.shape.autoReviewMaxRounds.nullable(),
});
const taskFilter = z.object({ taskId: text.optional() });
const queryFlag = z.enum(['true', 'false', '1', '0']).transform(flag => flag === 'true' || flag === '1').optional();
const memoryFilter = MemoryQuerySchema.extend({
  globalOnly: queryFlag, pinned: queryFlag, includeArchived: queryFlag,
  limit: z.string().regex(/^\d+$/).transform(Number).pipe(MemoryQuerySchema.shape.limit).optional(),
});
const usageFilter = projectFilter.merge(taskFilter).extend({
  providerId: text.optional(),
  since: z.string().datetime({ offset: true }).refine(s => Number.isFinite(Date.parse(s)))
    .transform(s => new Date(s).toISOString()).optional(),
  limit: z.coerce.number().int().min(1).max(2000).optional(),
}).strict();
const insightsFilter = projectFilter.extend({
  providerId: text.optional(),
  days: z.coerce.number().int().min(0).max(365).optional(),
}).strict();
const decisionBody = PermissionDecisionSchema.extend({
  requestId: text.optional(), decidedBy: text.default('operator'), decidedAt: PermissionDecisionSchema.shape.decidedAt.optional(),
  decidedVia: z.enum(['desktop', 'mobile', 'api']).default('api'),
});
const empty = z.object({}).strict().optional();

interface ApiOptions {
  orchestrator: AgentDeskOrchestrator;
  providers: readonly ProviderManifest[];
  probeLocal: (selected: readonly ProviderManifest[]) => Promise<Record<string, ProbeResult>>;
  nodeId: NodeDescriptor['id'];
  assetsDir: string;
  getAssetLibrary: () => AssetLibrary;
  invalidateAssets: () => void;
  onResourceInvalidated?: (resource: InvalidationResource) => void;
  resolveSecret: (name: string) => string | undefined;
  setManagedSecret: (name: string, value: string) => void;
  currentNode: () => NodeDescriptor;
  canDispatch: () => boolean;
  onProgress: (progress: OperationProgress) => void;
}

export function registerApi(app: FastifyInstance, {
  orchestrator, providers, probeLocal, nodeId, assetsDir, resolveSecret, setManagedSecret, currentNode, canDispatch, onProgress,
  getAssetLibrary, invalidateAssets, onResourceInvalidated,
}: ApiOptions) {
  const { store } = orchestrator;
  const taskView = orchestrator.taskView.bind(orchestrator);
  const operations = new Operations(onProgress, error => {
    const { status, ...body } = errorResponse(error);
    return { status, body };
  });
  // Background merges can still be committing after their HTTP request ended.
  // This plugin shuts down before the parent server closes SQLite.
  app.addHook('onClose', async () => operations.drain());
  app.get('/operations/:id', async req => operations.get(pathId(req)));
  function action(
    path: string, status: number, work: (req: FastifyRequest) => unknown,
    options: { dispatch?: boolean; background?: 'operation' | 'task' | 'plan' } = {},
  ) {
    app.post(path, options.dispatch ? dispatch : {}, async (req, reply) => {
      const long = options.background === 'task' ? { taskId: pathId(req) } : options.background ? {} : undefined;
      const result = await operations.run(req, status, () => work(req), long);
      return reply.code(result.status).send(result.body);
    });
  }
  const dispatch: RouteShorthandOptions = {
    onRequest: async (_request, reply) => {
      if (!canDispatch()) {
        return reply.code(503).send({ code: 'NODE_DEGRADED', message: 'Database heartbeat failed. Retry after recovery.' });
      }
    },
  };
  const health = () => ({ ok: canDispatch(), version: PROTOCOL_VERSION, nodeId });
  function listNodesView() {
    const node = currentNode();
    if (node.status !== 'degraded') return store.listNodes();
    try { return [...store.listNodes().filter((n) => n.id !== nodeId), node]; }
    catch { return [node]; }
  }
  app.get('/health', async () => health());
  app.get('/nodes', async () => listNodesView());
  app.get('/bootstrap', async () => ({
    health: health(), nodes: listNodesView(), providers, projects: store.listProjects(),
    tasks: store.listTasks().map(taskView),
    pending: store.listApprovals(undefined, 'pending').map(item => item.request),
    schedules: store.listSchedules(), briefings: store.listBriefings(undefined, 30), assets: serializeAssets(),
  }));
  app.get('/providers', async () => providers);
  app.post('/providers/probe', async (req) => {
    const { providerId, nodeId: target } = z.object({
      providerId: text.optional(), nodeId: ProjectSchema.shape.defaultNodeId,
    }).strict().default({}).parse(req.body);
    if (target && target !== nodeId) return orchestrator.probeNodeProviders(target, providerId);
    const selected = providerId ? providers.filter((p) => p.id === providerId) : providers;
    if (!selected.length && providerId) throw new AgentDeskError('NOT_FOUND', 'Provider not found');
    return probeLocal(selected);
  });

  app.get('/projects', async () => store.listProjects());
  app.post('/projects/inspect-repo', async req => {
    const { repoPath, nodeId: target } = z.object({ repoPath: text, nodeId: ProjectSchema.shape.defaultNodeId }).strict().parse(req.body);
    return orchestrator.inspectRepository(repoPath, target);
  });
  action('/projects', 201, req => {
    const { initGit, ...project } = registerProject.parse(req.body);
    return orchestrator.registerProject(project, initGit);
  });
  app.patch('/projects/:id', async req => orchestrator.updateProject(pathId(req), projectPatch.parse(req.body)));
  app.delete('/projects/:id', async (req, reply) => {
    empty.parse(req.body);
    orchestrator.deleteProject(pathId(req));
    return reply.code(204).send();
  });

  app.get('/memories', async req => orchestrator.listMemories(memoryFilter.parse(req.query)));
  action('/memories', 201, req => orchestrator.createMemory(CreateMemorySchema.parse(req.body)));
  app.get('/memories/:id', async req => store.requireMemory(pathId(req)));
  app.patch('/memories/:id', async req => orchestrator.updateMemory(pathId(req), UpdateMemorySchema.parse(req.body)));
  app.delete('/memories/:id', async (req, reply) => {
    empty.parse(req.body);
    orchestrator.deleteMemory(pathId(req));
    return reply.code(204).send();
  });
  action('/memories/recall', 200, req => {
    const body = RecallMemorySchema.parse(req.body);
    return orchestrator.recallMemories({ ...body, recordRecall: body.recordRecall ?? false });
  });
  action('/memories/backfill', 200, req => orchestrator.backfillMemories(projectFilter.strict().parse(req.body ?? {})));

  app.get('/schedules', async req => store.listSchedules(projectFilter.strict().parse(req.query).projectId));
  action('/schedules', 201, req => orchestrator.createSchedule(CreateScheduleSchema.parse(req.body)), { dispatch: true });
  app.put('/schedules/:id', async req => {
    const input = SchedulePatchSchema.parse(req.body);
    // Older relays only proxy PUT for schedules. Allow a toggle without resubmitting a stale definition.
    const replace = input.kind !== undefined && input.name !== undefined && input.cronExpr !== undefined;
    return orchestrator.updateSchedule(pathId(req), input, replace);
  });
  app.patch('/schedules/:id', async req => orchestrator.updateSchedule(pathId(req), SchedulePatchSchema.parse(req.body)));
  app.delete('/schedules/:id', async (req, reply) => {
    empty.parse(req.body);
    orchestrator.deleteSchedule(pathId(req));
    return reply.code(204).send();
  });
  action('/schedules/:id/run', 202, req => {
    empty.parse(req.body);
    return orchestrator.runScheduleNow(pathId(req));
  }, { dispatch: true, background: 'plan' });

  app.get('/briefings', async req => {
    const { projectId, limit } = projectFilter.extend({ limit: z.coerce.number().int().min(1).max(200).optional() })
      .strict().parse(req.query);
    return store.listBriefings(projectId, limit);
  });
  action('/briefings/generate', 201, req => orchestrator.generateBriefing(GenerateBriefingSchema.parse(req.body ?? {})),
    { dispatch: true, background: 'plan' });
  app.delete('/briefings/:id', async (req, reply) => {
    empty.parse(req.body);
    if (!store.deleteBriefing(pathId(req))) throw new AgentDeskError('NOT_FOUND', 'Briefing not found');
    onResourceInvalidated?.('briefings');
    return reply.code(204).send();
  });
  app.get('/briefings/webhook', async () => store.getBriefingWebhook() ?? null);
  app.put('/briefings/webhook', async req => store.setBriefingWebhook(BriefingWebhookConfigSchema.parse(req.body)));
  action('/briefings/webhook/test', 200, req => orchestrator.testBriefingWebhook(
    empty.safeParse(req.body).success ? undefined : BriefingWebhookConfigSchema.parse(req.body)));
  const telegramUrl = 'https://api.telegram.org/bot${secret:TELEGRAM_BOT_TOKEN}/sendMessage';
  app.get('/briefings/telegram', async () => {
    const hook = store.getBriefingWebhook();
    return TelegramConfigSchema.parse({
      enabled: Boolean(hook?.enabled && hook.kind === 'telegram'),
      chatId: hook?.kind === 'telegram' ? (hook.telegramChatId ?? '') : '',
      hasBotToken: Boolean(resolveSecret('TELEGRAM_BOT_TOKEN')),
    });
  });
  app.put('/briefings/telegram', async req => {
    const body = SaveTelegramConfigSchema.parse(req.body);
    if (body.botToken) setManagedSecret('TELEGRAM_BOT_TOKEN', body.botToken);
    const hasBotToken = Boolean(resolveSecret('TELEGRAM_BOT_TOKEN'));
    if (body.enabled && !hasBotToken) {
      throw new AgentDeskError('INVALID_INPUT', '请先填写 Telegram Bot Token（从 @BotFather 获取）');
    }
    if (!body.enabled && (!body.chatId || !hasBotToken)) {
      const existing = store.getBriefingWebhook();
      if (existing?.kind === 'telegram') {
        if (body.chatId) {
          store.setBriefingWebhook({ enabled: false, kind: 'telegram', url: telegramUrl, telegramChatId: body.chatId });
        } else {
          store.deleteBriefingWebhook();
        }
      }
      return TelegramConfigSchema.parse({ enabled: false, chatId: body.chatId, hasBotToken });
    }
    store.setBriefingWebhook({
      enabled: body.enabled,
      kind: 'telegram',
      url: telegramUrl,
      telegramChatId: body.chatId,
    });
    return TelegramConfigSchema.parse({ enabled: body.enabled, chatId: body.chatId, hasBotToken });
  });
  action('/briefings/telegram/test', 200, req => {
    const body = TestTelegramConfigSchema.parse(req.body);
    const hasToken = Boolean(body.botToken || resolveSecret('TELEGRAM_BOT_TOKEN'));
    if (!hasToken) throw new AgentDeskError('INVALID_INPUT', '请先填写 Telegram Bot Token');
    return orchestrator.testBriefingWebhook(
      { enabled: true, kind: 'telegram', url: telegramUrl, telegramChatId: body.chatId },
      body.botToken
        ? { resolveSecret: name => name === 'TELEGRAM_BOT_TOKEN' ? body.botToken : resolveSecret(name) }
        : undefined,
    );
  });

  app.get('/plans', async (req) => store.listPlans(projectFilter.strict().parse(req.query).projectId));
  action('/plans', 201, req => orchestrator.createPlan(CreatePlanSchema.parse(req.body)));
  action('/plans/generate', 201, req => orchestrator.generatePlanWithPlanner(GeneratePlanSchema.parse(req.body)),
    { dispatch: true, background: 'operation' });
  action('/plans/:id/dispatch', 202, async req => {
    const tasks = await orchestrator.dispatchPlan(pathId(req), DispatchPlanSchema.optional().parse(req.body));
    return { tasks: tasks.map(taskView) };
  }, { dispatch: true });

  action('/races', 202, async req => {
    const { raceId, tasks } = await orchestrator.dispatchRaceTasks(DispatchRaceSchema.parse(req.body));
    return { raceId, tasks: tasks.map(taskView) };
  }, { dispatch: true });
  action('/races/:id/adopt', 200, async req => {
    const result = await orchestrator.adoptRaceWinner(pathId(req), AdoptRaceSchema.parse(req.body));
    return { ...result, task: taskView(result.task) };
  }, { background: 'operation' });

  app.get('/tasks', async (req) =>
    store.listTasks(projectFilter.extend({ planId: text.optional(), raceId: text.optional() }).strict().parse(req.query)).map(taskView));
  action('/tasks', 202, async req => {
    const task = await orchestrator.dispatchSingleTask(DispatchTaskSchema.parse(req.body));
    return taskView(task);
  }, { dispatch: true });
  app.get('/tasks/:id', async (req) => taskView(store.requireTask(pathId(req))));
  app.patch('/tasks/:id', async req => {
    const body = z.object({
      department: ProjectSchema.shape.department.unwrap().nullable().optional(),
      permissionMode: ProjectSchema.shape.permissionMode.unwrap().nullable().optional(),
    }).strict().refine(v => v.department !== undefined || v.permissionMode !== undefined, 'Expected a task field to update').parse(req.body);
    const id = pathId(req);
    let task = store.requireTask(id);
    if (body.department !== undefined) task = store.updateTask(id, { department: body.department ?? undefined });
    if (body.permissionMode !== undefined) task = orchestrator.setTaskPermissionMode(id, body.permissionMode);
    return taskView(task);
  });
  app.delete('/tasks/:id', async (req, reply) => {
    empty.parse(req.body);
    const { cleanup } = z.object({ cleanup: z.enum(['0', '1', 'true', 'false']).optional() }).strict().parse(req.query);
    await orchestrator.deleteTask(pathId(req), { cleanupWorktree: cleanup === '1' || cleanup === 'true' });
    return reply.code(204).send();
  });
  app.get('/tasks/:id/events', async (req, reply) => {
    const task = store.requireTask(pathId(req));
    const { afterSeq, beforeSeq, limit } = z.object({
      afterSeq: z.coerce.number().int().safe().nonnegative().optional(),
      beforeSeq: z.coerce.number().int().safe().nonnegative().optional(),
      limit: z.coerce.number().int().positive().max(1000).default(200),
    }).strict().parse(req.query);
    const rows = store.listTaskEvents(task.id, afterSeq, limit + 1, beforeSeq);
    reply.header('X-Has-More', String(rows.length > limit));
    return afterSeq === undefined ? rows.slice(-limit) : rows.slice(0, limit);
  });
  app.get('/tasks/:id/artifacts', async req => orchestrator.listTaskArtifacts(pathId(req)));
  app.get('/tasks/:id/artifacts/content', async req => {
    const { path } = z.object({ path: text }).strict().parse(req.query);
    return orchestrator.readTaskArtifact(pathId(req), path);
  });
  app.get('/tasks/:id/artifacts/download', async req => {
    const { path, offset } = z.object({ path: text, offset: z.coerce.number().int().safe().nonnegative().default(0) })
      .strict().parse(req.query);
    return orchestrator.downloadTaskArtifact(pathId(req), path, offset);
  });
  app.get('/tasks/:id/diff', async (req) => orchestrator.getTaskDiff(pathId(req)));
  action('/tasks/:id/prompt', 202, req => {
    const { prompt, ...options } = FollowUpSchema.parse(req.body);
    return orchestrator.sendFollowUpPrompt(pathId(req), prompt, options);
  }, { dispatch: true });
  action('/tasks/:id/cancel', 200, async req => {
    empty.parse(req.body);
    return taskView(await orchestrator.cancelTask(pathId(req)));
  });
  for (const path of ['/tasks/:id/review', '/tasks/:id/cross-review']) {
    action(path, 200, async req => {
      const { reviewerProviderId } = z.object({ reviewerProviderId: text }).strict().parse(req.body);
      return taskView(await orchestrator.runCrossReview(pathId(req), reviewerProviderId));
    }, { dispatch: true, background: 'task' });
  }
  action('/tasks/:id/review/translate', 200, async req => {
    const { providerId } = z.object({ providerId: text.optional() }).strict().default({}).parse(req.body);
    return taskView(await orchestrator.translateTaskReview(pathId(req), providerId));
  }, { dispatch: true, background: 'task' });
  action('/tasks/:id/merge', 200, async req => {
    const result = await orchestrator.mergeTask(pathId(req), MergeTaskSchema.parse(req.body));
    return { ...result, task: taskView(result.task) };
  }, { background: 'task' });
  app.get('/tasks/:id/terminal', async (req) => {
    const task = store.requireTask(pathId(req));
    if (task.nodeId !== nodeId || !task.worktreePath || !existsSync(task.worktreePath)) throw new AgentDeskError('INVALID_STATE', 'No active worktree');
    return buildTerminalLaunchSpec(task.worktreePath);
  });

  app.get('/approvals', async (req) => {
    const { taskId, status } = taskFilter.extend({ status: z.literal('pending').optional() }).strict().parse(req.query);
    const history = store.listApprovals(taskId, status);
    return { pending: history.filter((item) => !item.decision).map((item) => item.request), history };
  });
  action('/approvals/:id/decide', 200, req => {
    const id = pathId(req);
    const { decidedVia, requestId, ...rest } = decisionBody.parse(req.body);
    if (requestId && id !== requestId) throw new AgentDeskError('INVALID_INPUT', 'Mismatched approval ID');
    return orchestrator.decideApproval({ ...rest, requestId: id, decidedAt: rest.decidedAt ?? new Date().toISOString() }, decidedVia);
  });

  action('/departments/:id/install', 200, req => {
    empty.parse(req.body);
    const result = installDepartment(assetsDir, pathId(req));
    invalidateAssets();
    onResourceInvalidated?.('assets');
    return result;
  });
  function serializeAssets() {
    const library = getAssetLibrary();
    return {
      rules: [...library.rules.values()], skills: [...library.skills.values()],
      // Older libraries may contain literal secrets. Keep those files local and
      // expose only entries that pass the same redaction policy as discovery.
      mcps: [...library.mcpServers.values()].flatMap(server => {
        try { return [parseMcpImport(server.id, server).config]; }
        catch { return []; }
      }),
      profiles: [...library.profiles.values()],
    };
  }
  app.get('/assets', async () => serializeAssets());
  app.get('/assets/mcps/discover', async (req, reply) => {
    z.object({}).strict().parse(req.query);
    reply.header('Cache-Control', 'no-store');
    return { discovered: discoverLocalMcpServers() };
  });
  for (const group of ['rules', 'mcps', 'profiles'] as const) {
    const path = '/assets/' + group + '/:id';
    app.put(path, async (req) => {
      const id = pathId(req);
      const body = z.record(z.unknown()).parse(req.body);
      const { createOnly } = z.object({ createOnly: z.literal('1').optional() }).strict().parse(req.query);
      const saved = saveAsset(assetsDir, group, id, { id, ...body }, !!createOnly);
      invalidateAssets();
      onResourceInvalidated?.('assets');
      return saved;
    });
    app.delete(path, async (req, reply) => {
      empty.parse(req.body);
      deleteAsset(assetsDir, group, pathId(req));
      invalidateAssets();
      onResourceInvalidated?.('assets');
      return reply.code(204).send();
    });
  }

  app.get('/telemetry/usage', async (req) => store.listUsageRecords(usageFilter.parse(req.query)));
  app.get('/telemetry/summary', async (req) => summarizeUsage(store.listUsageRecords(usageFilter.parse(req.query))));
  app.get('/telemetry/insights', async (req) => orchestrator.getTelemetryInsights(insightsFilter.parse(req.query)));
}
