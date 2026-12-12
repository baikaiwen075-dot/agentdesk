const limits = [
  /\b(?:usage|5[- ]?hour|spending)[\s_-]*limits?(?:\b|_)/i,
  /\binsufficient_quota\b|\bquota[\s_-]*(?:exceeded|exhausted|reached|limit)\b|\bexceeded your current quota\b/i,
  /\brate[\s_-]*limit(?:ed|ing|s)?(?:\b|_)|\btoo many requests\b|\bhttp\s*429\b|\bstatus(?:\s*code)?\s*[:=]?\s*429\b/i,
  /\bcredits?\s*(?:balance\s*is\s*too\s*low|exhausted|depleted)\b/i,
  /额度(?:不足|耗尽|已用尽|已满|达到上限)/,
];

export function isQuotaLimitMessage(message: string): boolean {
  return limits.some(pattern => pattern.test(message));
}
