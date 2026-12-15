import { describe, expect, it } from 'vitest';
import {
  buildFts5MatchQuery, buildMemorySnippet, CreateMemorySchema, MemoryEntrySchema, MemoryQuerySchema,
  MemorySearchHitSchema, RecallMemorySchema, tokenizeForFts5, UpdateMemorySchema,
} from '../index.js';

describe('memory search text', () => {
  it('indexes overlapping bigrams and individual code points across East Asian scripts', () => {
    expect(tokenizeForFts5('节点简报')).toBe('节点 点简 简报 节 点 简 报');
    expect(tokenizeForFts5('𠀀国 あい テスト 한국')).toBe('𠀀国 𠀀 国 あい あ い テス スト テ ス ト 한국 한 국');
    expect(tokenizeForFts5('ＦＴＳ５ /src/Worktree.ts:42 OCI-Phoenix foo_bar')).toBe('fts5 src worktree ts 42 oci phoenix foo bar');
    expect(buildFts5MatchQuery('节 节点 简报代理')).toBe('"节" AND "节点" AND "简报 报代 代理"');
    expect(buildFts5MatchQuery('查找节点 FTS5 节点', 'or')).toBe('"查找" OR "找节" OR "节点" OR "fts5"');
  });

  it('interprets operators, column filters and wildcards as ordinary text or punctuation', () => {
    expect(buildFts5MatchQuery(' *-: ()""! \0 😁')).toBeUndefined();
    expect(buildFts5MatchQuery('NEAR("AND" OR -NOT*) title:foo^ + {oci-phoenix}'))
      .toBe('"near" AND "and" AND "or" AND "not" AND "title foo" AND "oci phoenix"');
    const huge = Array.from({ length: 2000 }, (_, n) => 'x' + n).join(' ');
    expect(buildFts5MatchQuery(huge)?.split(' AND ')).toHaveLength(128);
  });

  it('returns bounded excerpts of the original text around the earliest match', () => {
    const content = '甲'.repeat(100) + '代理节点 / Worktree' + '乙'.repeat(80);
    expect(buildMemorySnippet(content, 'worktree 节点', 30)).toContain('代理节点 / Worktree');
    expect(buildMemorySnippet(content, 'WORKTREE', 20)).toHaveLength(20);
    expect(buildMemorySnippet(content, 'missing', 4)).toBe('甲甲甲…');
    expect(buildMemorySnippet('简报')).toBe('简报');
    expect(buildMemorySnippet(content, '', 0)).toBe('');
  });
});

describe('strict memory schemas', () => {
  const manual = { title: '节点', content: '使用 FTS5' };
  const time = '2026-12-01T12:00:00+08:00';
  const entry = { ...manual, id: 'm', kind: 'decision', source: 'manual', createdAt: time, updatedAt: time };

  it('normalizes tags, defaults flags and keeps ownership and counters server-controlled', () => {
    expect(MemoryEntrySchema.parse(entry)).toEqual({ ...entry, tags: [], archived: false, pinned: false, recallCount: 0 });
    expect(CreateMemorySchema.parse({ ...manual, tags: ['  标签 '] }).tags).toEqual(['标签']);
    const clear = { projectId: null, department: null };
    expect(UpdateMemorySchema.parse(clear)).toEqual(clear);
    for (const patch of [{ source: 'auto_task' }, { taskId: 't' }, { recallCount: 2 }, { title: ' ' }, { content: '\n' },
      { title: 'x'.repeat(241) }, { content: 'a'.repeat(16_001) }, { tags: ['a', ' a'] }, { tags: ['  '] },
      { tags: Array.from({ length: 25 }, (_, i) => String(i)) }]) {
      expect(CreateMemorySchema.safeParse({ ...manual, ...patch }).success).toBe(false);
      expect(UpdateMemorySchema.safeParse(patch).success).toBe(false);
    }
  });

  it('rejects invalid filters, timestamps and scores', () => {
    for (const patch of [{ kind: 'unknown' }, { source: 'other' }, { recallCount: -1 }, { lastRecalledAt: 'yesterday' },
      { score: Infinity }]) expect(MemorySearchHitSchema.safeParse({ ...entry, ...patch }).success).toBe(false);
    expect(MemoryQuerySchema.safeParse({ pinned: 'false' }).success).toBe(false);
    expect(MemoryQuerySchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(RecallMemorySchema.safeParse({ query: ' ' }).success).toBe(false);
    expect(RecallMemorySchema.safeParse({ query: '代理', maxChars: -1 }).success).toBe(false);
  });
});
