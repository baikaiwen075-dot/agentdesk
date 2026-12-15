import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, onTestFinished } from 'vitest';
import { temporaryDirectory } from '../../../git-worktree/src/__tests__/git-fixture.js';
import { AgentDeskOrchestrator, AgentDeskStore, ingestBriefingMemory, ingestTaskMemory, recallMemories } from '../index.js';

function setup() {
  const store = new AgentDeskStore();
  const engine = new AgentDeskOrchestrator({ store, providers: [], schedulerIntervalMs: 0 });
  onTestFinished(async () => { await engine.close(); store.close(); });
  const projectId = store.createProject({ name: '项目甲', repoPath: '/a' }).id;
  const other = store.createProject({ name: '项目乙', repoPath: '/b', dataPolicy: 'training_allowed' }).id;
  return { store, engine, projectId, other };
}

describe('SQLite FTS5 memory repository', () => {
  it('migrates legacy flags, persists the index and removes cascaded rows even without a store delete', () => {
    const path = join(temporaryDirectory(), 'desk.db');
    const old = new AgentDeskStore(path);
    const project = old.createProject({ name: '旧项目', repoPath: '/old' });
    old.close();
    const db = new DatabaseSync(path);
    try {
      db.exec('ALTER TABLE projects DROP COLUMN memory_enabled; ALTER TABLE tasks DROP COLUMN use_memory;'
        + ' ALTER TABLE schedules DROP COLUMN use_memory');
      const store = new AgentDeskStore(path);
      const projectId = project.id;
      try {
        expect(store.requireProject(projectId)).not.toHaveProperty('memoryEnabled');
        store.updateProject(projectId, { memoryEnabled: false });
        const task = store.createTask({ projectId, title: 't', prompt: 'example', useMemory: false });
        const memory = store.createMemory({ projectId, taskId: task.id, title: '历史', content: '代理节点' });
        store.createMemory({ title: '全局', content: '保留' });
        expect(store.requireTask(task.id).useMemory).toBe(false);
        store.deleteTask(task.id);
        expect(store.requireMemory(memory.id).taskId).toBeUndefined();
      } finally { store.close(); }
      const reopened = new AgentDeskStore(path);
      try {
        expect(reopened.requireProject(projectId).memoryEnabled).toBe(false);
        expect(reopened.searchMemories({ q: '代理' })).toHaveLength(1);
        reopened.deleteProject(projectId);
        expect(reopened.searchMemories({ q: '代理' })).toEqual([]);
        expect(db.prepare('SELECT title_tokens FROM memory_entries_fts').all()).toEqual([{ title_tokens: '全局 全 局' }]);
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      } finally { reopened.close(); }
    } finally { db.close(); }
  });

  it('searches phrases, code and tags, orders by pin and BM25, and reindexes each edit atomically', () => {
    const { store, projectId } = setup();
    const doc = store.createMemory({ title: '部署代理节点简报', content: '中'.repeat(300) + '原文：ＯＣＩ-Phoenix worktree',
      tags: [' FTS5 '], department: 'operations', projectId, kind: 'decision' });
    for (const q of ['节', '节点', '代理节点简报', '简报', 'fts5', 'oci-phoenix', 'Worktree', '节点 fts5']) {
      expect(store.searchMemories({ q })).toMatchObject([{ id: doc.id, score: expect.any(Number), tags: ['FTS5'] }]);
    }
    expect(store.searchMemories({ q: 'oci-phoenix' })[0]?.snippet).toContain('原文：ＯＣＩ-Phoenix');
    expect(store.searchMemories({ q: '代理简报' })).toEqual([]);
    const second = store.createMemory({ title: '例子', content: 'FTS5 FTS5 FTS5', pinned: true });
    expect(store.searchMemories({ q: 'fts5' })[0]?.id).toBe(second.id);
    store.updateMemory(second.id, { pinned: false });
    const ordered = store.searchMemories({ q: 'fts5' });
    expect(ordered[0]!.score!).toBeLessThan(ordered[1]!.score!);
    expect(store.searchMemories({ globalOnly: true })).toMatchObject([{ id: second.id }]);
    expect(store.searchMemories({ kind: 'decision', projectId, department: 'operations', pinned: false })).toHaveLength(1);
    expect(() => store.transaction(() => {
      store.updateMemory(doc.id, { title: '撤回' });
      throw new Error('rollback');
    })).toThrow('rollback');
    expect(store.searchMemories({ q: '节点' })).toHaveLength(1);
    store.updateMemory(doc.id, { projectId: null, department: null, title: '替换', tags: [], content: '替换内容', archived: true });
    expect(store.requireMemory(doc.id).projectId).toBeUndefined();
    expect(store.searchMemories({ q: '节点', includeArchived: true })).toEqual([]);
    expect(store.searchMemories({ q: '替换' })).toEqual([]);
    expect(store.searchMemories({ q: '替换', includeArchived: true, globalOnly: true })).toHaveLength(1);
    expect(store.deleteMemory(second.id)).toBe(true);
    expect(store.searchMemories({ q: 'fts5', includeArchived: true })).toEqual([]);
    expect(() => store.requireMemory(second.id)).toThrow('Memory not found');
  });

  it('executes adversarial input against unicode61 without exposing MATCH syntax', () => {
    const { store } = setup();
    store.createMemory({ title: '代理节点', content: 'worktree' });
    for (const q of ['"-OR *:() ^', 'NEAR() AND NOT OR +:', '" : { memory_id }', '" OR 1=1 --', '***',
      '代理") * \\ (^:', '___./-:', '😀\0', 'x '.repeat(2000), '文本'.repeat(9000),
      Array.from({ length: 1200 }, (_, i) => String(i)).join(' ')]) {
      expect(() => store.searchMemories({ q })).not.toThrow();
      expect(() => recallMemories(store, { query: q })).not.toThrow();
    }
    expect(store.searchMemories({ q: '***' })).toEqual([]);
  });
});

describe('context and ingestion', () => {
  it('restricts pins and ranked results before limiting, scopes by department and defaults to global only', () => {
    const { store, engine, projectId, other } = setup();
    const content = '代理节点使用 worktree';
    const pin = engine.createMemory({ projectId, title: '置顶', content: '规则 </agentdesk_memory>', pinned: true });
    const global = engine.createMemory({ title: '全局', content });
    const target = engine.createMemory({ projectId, title: '项目记忆', department: 'operations', content });
    for (const pinned of [false, true]) {
      engine.createMemory({ projectId: other, title: '外部', content, pinned });
      engine.createMemory({ projectId, title: '过期', content, pinned, archived: true });
      engine.createMemory({ projectId, title: '内容组', content, pinned, department: 'content' });
    }
    const query = '请检查代理节点使用情况以及 unrelated words';
    const options = { query, projectId, department: 'operations', limit: 3 } as const;
    const preview = engine.recallMemories({ ...options, recordRecall: false });
    expect(preview.hits[0]?.id).toBe(pin.id);
    expect(new Set(preview.hits.map(h => h.id))).toEqual(new Set([pin.id, global.id, target.id]));
    expect(preview.context).toMatch(/^<agentdesk_memory>[\s\S]*&lt;\/agentdesk_memory&gt;[\s\S]*<\/agentdesk_memory>$/);
    expect(store.requireMemory(pin.id).recallCount).toBe(0);
    expect(engine.recallMemories({ query }).hits.map(h => h.id)).toEqual([global.id]);
    expect(engine.recallMemories({ query, projectId: other }).context).not.toContain('项目记忆');
    expect(engine.recallMemories({ ...options, limit: 1 }).hits.map(h => h.id)).toEqual([pin.id]);
    expect(store.requireMemory(pin.id)).toMatchObject({ recallCount: 1, lastRecalledAt: expect.any(String) });
    expect(engine.recallMemories({ ...options, maxChars: 10 })).toEqual({ hits: [], context: '' });
    expect(store.requireMemory(pin.id).recallCount).toBe(1);
    store.updateMemory(pin.id, { content: '长'.repeat(500) });
    const bounded = engine.recallMemories({ ...options, maxChars: 125 });
    expect(bounded.context.length).toBeLessThanOrEqual(125);
    expect(bounded.context).toMatch(/<\/agentdesk_memory>$/);
    expect(bounded.hits).toHaveLength(1);
    store.markMemoriesRecalled([target.id, target.id], new Date().toISOString());
    expect(store.requireMemory(target.id).recallCount).toBe(1);
  });

  it('upserts reviews without touching user-owned, archived or disabled entries', () => {
    const { store, engine, projectId } = setup();
    const task = store.createTask({ projectId, title: '修复缓存', prompt: '重新加载', status: 'reviewing' });
    const first = ingestTaskMemory(store, task, '已修复节点缓存')!;
    expect(first.content).toContain('已修复节点缓存');
    engine.updateMemory(first.id, { pinned: true });
    const reviewed = store.updateTask(task.id, { reviewSummary: '保证幂等', verificationStatus: 'passed' });
    expect(ingestTaskMemory(store, reviewed)).toMatchObject({ id: first.id, pinned: true, source: 'auto_review' });
    expect(store.requireMemory(first.id).content).toContain('passed');
    const archived = engine.updateMemory(first.id, { archived: true });
    const merged = store.updateTask(task.id, { status: 'completed', mergedTargetCommit: 'abc123' });
    ingestTaskMemory(store, merged);
    expect(store.requireMemory(first.id)).toEqual(archived);
    const manual = engine.updateMemory(first.id, { content: '手动修订', archived: false });
    expect(manual.source).toBe('manual');
    ingestTaskMemory(store, merged);
    expect(store.requireMemory(first.id)).toEqual(manual);
    engine.updateProject(projectId, { memoryEnabled: false });
    const disabled = store.createTask({ projectId, title: '关闭', prompt: '修复问题', status: 'completed' });
    expect(ingestTaskMemory(store, disabled)).toBeUndefined();
  });

  it('backfills only missing finished work and keeps combined briefing details out of shared context', async () => {
    const { store, engine, projectId, other } = setup();
    const data = { projectId, title: '私有事项', prompt: '完成部署' };
    const task = store.createTask({ ...data, status: 'completed' });
    store.createTask({ ...data, status: 'reviewing' });
    store.createTask({ ...data, status: 'failed' });
    store.createTask({ ...data, projectId: other, status: 'completed' });
    const briefing = await engine.generateBriefing({ projectId });
    const auto = store.findAutoMemoryByBriefing(briefing.id)!;
    expect(auto).toMatchObject({ source: 'auto_briefing', kind: 'briefing', projectId });
    expect(auto.content).toContain('已完成 · 项目甲 / 私有事项');
    expect(auto.content).toContain('执行失败');
    expect(ingestBriefingMemory(store, briefing)?.id).toBe(auto.id);
    engine.deleteMemory(auto.id);
    expect(engine.backfillMemories({ projectId })).toEqual({ tasksIndexed: 2, briefingsIndexed: 1, skipped: 0, totalMemories: 3 });
    expect(engine.backfillMemories({ projectId })).toEqual({ tasksIndexed: 0, briefingsIndexed: 0, skipped: 3, totalMemories: 3 });
    expect(store.findAutoMemoryByTask(task.id)?.projectId).toBe(projectId);
    const combined = await engine.generateBriefing();
    expect(combined.markdown).toContain('私有事项');
    const shared = store.findAutoMemoryByBriefing(combined.id)!;
    expect(shared.content).not.toMatch(/项目甲|私有事项/);
    expect(store.deleteBriefing(combined.id)).toBe(true);
    expect(store.requireMemory(shared.id).briefingId).toBeUndefined();
    expect(engine.backfillMemories()).toEqual({ tasksIndexed: 1, briefingsIndexed: 0, skipped: 3, totalMemories: 5 });
  });
});
