import { parseReviewVerdictTag, reviewLines } from '@agentdesk/shared';

export interface ReviewVerdict {
  passed: boolean;
  severity: 'pass' | 'high_or_medium' | 'unknown';
  reason: string;
}

const green: ReviewVerdict = { passed: true, severity: 'pass', reason: '无中高危问题' };
const flagged: ReviewVerdict = { passed: false, severity: 'high_or_medium', reason: '发现中高危问题' };
const severity = /\*\*[高中]\*\*|[高中](?:危|风险)|严重|中[-–]高|\b(?:high|critical|medium)\b/i;
const clean = /未发现|没有发现|无发现|暂无问题|不存在|无(?:任何)?(?:高|中危|严重|问题|风险)|\bno issues found\b/i;

export function assessReviewVerdict(summary: string): ReviewVerdict {
  const tag = parseReviewVerdictTag(summary);
  if (tag) return { ...(tag === 'PASS' ? green : flagged) };

  // Older reviewers sometimes omit headings. If headings are present, skip
  // speculation about possible future risks outside the actual findings.
  const lines = reviewLines(summary);
  let inspect = !lines.some(line => /^#{1,3}\s/.test(line));
  let hasClean = false;
  for (const line of lines) {
    if (/^#{1,3}\s/.test(line)) {
      inspect = /^#{1,3}\s*(发现的问题|安全审查|findings\b|security review\b)/i.test(line);
      if (!inspect) continue;
    }
    if (!inspect) continue;
    for (const clause of line.split(/[，,。；;！？]|\.\s+|\b(?:but|however|yet)\b|但是?|然而|不过|仍有|仍存在/i)) {
      const issue = clause.search(severity);
      const negation = clause.search(clean);
      if (issue >= 0 && (negation < 0 || issue < negation)) return { ...flagged };
      if (negation >= 0) hasClean = true;
    }
  }
  return hasClean ? { ...green } : { passed: false, severity: 'unknown', reason: '未检测到明确绿灯结论' };
}
