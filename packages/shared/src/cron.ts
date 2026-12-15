function field(source: string, name: string, min: number, max: number) {
  const values = new Set<number>();
  for (const term of source.split(',')) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(term);
    if (!match) throw new Error(name + '格式错误，请使用数字、范围、列表或步长');
    const start = Number(match[2] ?? min);
    const end = Number(match[3] ?? (match[4] ? max : match[2] ?? max));
    const step = Number(match[4] ?? 1);
    if (start < min || start > max || end < min || end > max) throw new Error(name + '取值范围为 ' + min + ' 至 ' + max);
    if (end < start) throw new Error(name + '范围起点不能大于终点');
    if (!Number.isSafeInteger(step) || step < 1) throw new Error(name + '步长必须为正整数');
    for (let n = start; n <= end; n += step) values.add(n);
  }
  return values;
}

export function parseCronExpression(expr: string) {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('Cron 需要五个字段，依次为分钟、小时、日、月、星期');
  const minute = field(parts[0]!, '分钟', 0, 59);
  const hour = field(parts[1]!, '小时', 0, 23);
  const dayOfMonth = field(parts[2]!, '日期', 1, 31);
  const month = field(parts[3]!, '月份', 1, 12);
  const dayOfWeek = field(parts[4]!, '星期', 0, 7);
  if (dayOfWeek.delete(7)) dayOfWeek.add(0);
  const eitherDay = !parts[2]!.startsWith('*') && !parts[4]!.startsWith('*');
  return { minute, hour, dayOfMonth, month, dayOfWeek, eitherDay };
}

export function isValidCronExpression(expr: string) {
  try { parseCronExpression(expr); return true; } catch { return false; }
}

export function nextCronRunAt(expr: string, after: Date): Date {
  const cron = parseCronExpression(expr);
  const until = new Date(after);
  if (!Number.isFinite(until.getTime())) throw new Error('起始时间无效');
  until.setFullYear(until.getFullYear() + 4);
  const cursor = new Date(Math.floor(after.getTime() / 60_000) * 60_000 + 60_000);
  while (cursor <= until) {
    const dom = cron.dayOfMonth.has(cursor.getDate());
    const dow = cron.dayOfWeek.has(cursor.getDay());
    if (!cron.month.has(cursor.getMonth() + 1) || !(cron.eitherDay ? dom || dow : dom && dow)) {
      cursor.setHours(24, 0, 0, 0);
      continue;
    }
    if (cron.hour.has(cursor.getHours()) && cron.minute.has(cursor.getMinutes())) return cursor;
    // Elapsed minutes keep both occurrences of a repeated local hour reachable.
    cursor.setTime(cursor.getTime() + 60_000 * (cron.hour.has(cursor.getHours()) ? 1 : 60 - cursor.getMinutes()));
  }
  throw new Error('此 Cron 在未来四年内没有可用的触发时间');
}

export function describeCronZh(expr: string) {
  const normalized = expr.trim().replace(/\s+/g, ' ');
  const daily = /^(\d+) (\d+) \* \* (\*|1-5)$/.exec(normalized);
  const pad = (s: string) => String(Number(s)).padStart(2, '0');
  if (daily && isValidCronExpression(expr)) {
    return (daily[3] === '*' ? '每天 ' : '工作日 ') + pad(daily[2]!) + ':' + pad(daily[1]!);
  }
  const interval = /^0 \*\/(\d+) \* \* \*$/.exec(normalized);
  if (interval && isValidCronExpression(expr)) return '每 ' + Number(interval[1]) + ' 小时整点';
  return 'Cron · ' + expr;
}
