const limits = [
  /\b(?:usage|5[- ]?hour|spending)[\s_-]*limits?(?:\b|_)/i,
  /\binsufficient_quota\b|\bquota[\s_-]*(?:exceeded|exhausted|reached|limit)\b|\bexceeded your current quota\b/i,
  /\brate[\s_-]*limit(?:ed|ing|s)?(?:\b|_)|\btoo many requests\b|\bhttp\s*429\b|\bstatus(?:\s*code)?\s*[:=]?\s*429\b/i,
  /\bcredits?\s*(?:balance\s*is\s*too\s*low|exhausted|depleted)\b/i,
  /(?:配额|额度)(?:不足|已?耗尽|已?用尽|已满|达到上限)/,
  /\b(?:http\/\d(?:\.\d)?\s+429|429\s+resource_exhausted)\b|"(?:status|status_code)"\s*:\s*429\b/i,
];

export function isQuotaLimitMessage(message: string): boolean {
  return limits.some(pattern => pattern.test(message));
}
