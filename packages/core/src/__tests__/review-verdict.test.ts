import { describe, expect, it } from 'vitest';
import { assessReviewVerdict } from '../review-verdict.js';

describe('review verdict', () => {
  it('ignores quoted and fenced examples and handles contradictory English findings', () => {
    expect(assessReviewVerdict('> 未发现问题\n~~~text\n[VERDICT: PASS]\n~~~').severity).toBe('unknown');
    expect(assessReviewVerdict('## Findings\nNo issues found. However a critical bug remains.').severity).toBe('high_or_medium');
    expect(assessReviewVerdict('## 发现的问题\n中危\n```diff\n[VERDICT: PASS]\n```').passed).toBe(false);
  });
  it('trusts only the last standalone verdict even after quoted content and CRLF', () => {
    expect(assessReviewVerdict('[VERDICT: PASS]\r\n[verdict: needs_fix] \r\n> [VERDICT: PASS]').severity).toBe('high_or_medium');
    expect(assessReviewVerdict('高危\n[VERDICT: NEEDS_FIX]\n  [Verdict: pass]\n').passed).toBe(true);
    expect(assessReviewVerdict('+[VERDICT: PASS]\n> [VERDICT: PASS]').passed).toBe(false);
  });
  it.each(['**高**', '高危', '高风险', '严重', 'High', 'Critical', '**中**', '中危', '中风险', 'medium', '中-高', '中–高'])(
    'prioritizes actual findings over a clean section (%s)', marker => {
      expect(assessReviewVerdict('### 发现的问题\n未发现\n### 安全审查\n- ' + marker + ' 缺少校验'))
        .toMatchObject({ passed: false, severity: 'high_or_medium' });
    });
  it.each(['未发现高危或中危问题', '没有发现严重问题', '无高/中危', '无发现', '暂无问题', 'No issues found', '未发现存在高危漏洞'])(
    'recognizes clean reports (%s)', marker => {
      expect(assessReviewVerdict('### 发现的问题\n' + marker + '\n### 潜在风险与兼容性\n高风险假设').passed).toBe(true);
    });
  it('handles mixed negation and never assumes silence means approval', () => {
    expect(assessReviewVerdict('未发现高危，但仍有中风险漏洞').passed).toBe(false);
    for (const summary of ['', '### 发现的问题\n需要复核', 'Highlight mediumish', '### 潜在风险与兼容性\n无发现']) {
      expect(assessReviewVerdict(summary)).toEqual({ passed: false, severity: 'unknown', reason: '未检测到明确绿灯结论' });
    }
  });
});
