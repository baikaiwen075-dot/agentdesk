import { useId } from 'react';
import type { DataPolicy } from '@agentdesk/shared';
import { useDesk } from '../lib/desk';
import type { Execution, ReviewOptions } from '../lib/api';
import { blocked } from '../lib/state';
import { Field } from './ui';

export function ProviderSelect({ value, change, exclude, label = '执行 Provider' }: {
  value: string; change: (id: string) => void; exclude?: string; label?: string;
}) {
  const { state, project } = useDesk();
  const providers = state.providers.filter(p => p.id !== exclude);
  return <Field label={label}><select value={value} onChange={e => change(e.target.value)} required>
    <option value="" disabled>选择 Provider</option>
    {value && !providers.some(p => p.id === value) && <option value={value}>{value} · 未注册</option>}
    {providers.map(p => <option key={p.id} value={p.id} disabled={blocked(project, p)}>
      {p.displayName} · {p.id}{blocked(project, p) ? '（隐私限制）' : ''}
    </option>)}
  </select></Field>;
}
type Reviewer = ReviewOptions['autoReviewProviderId'];
export function AutoReviewSelect({ value, change, exclude, projectPolicy }: {
  value: Reviewer; change: (id: Reviewer) => void; exclude?: string; projectPolicy?: DataPolicy;
}) {
  const { state, project } = useDesk();
  const policy = projectPolicy ? { dataPolicy: projectPolicy } : project;
  const providers = state.providers.filter(p => p.id !== exclude && !blocked(policy, p));
  const defaultId = project?.autoReviewProviderId;
  const defaultName = state.providers.find(p => p.id === defaultId)?.displayName ?? defaultId ?? '关闭';
  // Neither sentinel can be a provider slug.
  return <Field label={projectPolicy ? '默认自动交叉审阅' : '自动交叉审阅'}>
    <select value={value === null || (projectPolicy && !value) ? '@off' : value ?? ''}
      onChange={e => change(e.target.value === '@off' ? null : e.target.value || undefined)}>
      {!projectPolicy && <option value="">跟随项目默认（{defaultName}）</option>}
      <option value="@off">关闭</option>
      {value && !providers.some(p => p.id === value) && <option value={value} disabled>{value} · 不可用</option>}
      {providers.map(p => <option key={p.id} value={p.id}>{p.displayName} · {p.id}</option>)}
    </select>
    {!projectPolicy && value === undefined && defaultId && defaultId === exclude &&
      <small>默认审阅方与执行方相同，本次会跳过自动审阅。</small>}
  </Field>;
}

export function ProfileSelect({ value, change }: { value?: string; change: (id: string) => void }) {
  const { assets } = useDesk();
  return <Field label="角色包"><select value={value ?? ''} onChange={e => change(e.target.value)}>
    <option value="">默认权限策略</option>
    {value && !assets.profiles.some(p => p.id === value) && <option value={value}>{value} · 不存在</option>}
    {assets.profiles.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
  </select></Field>;
}
export function PrivacyHint() {
  const { project, state } = useDesk();
  if (!state.providers.some(p => blocked(project, p))) return null;
  return <p className="amber">私有项目已禁用允许训练的 Provider。账号权限由 daemon 在执行前复核。</p>;
}

export type ExecutionFields = { command: string; budget: string };
export const emptyExecution: ExecutionFields = { command: '', budget: '' };

export function executionOptions(fields: ExecutionFields): Execution {
  const command = fields.command.trim();
  const budget = fields.budget.trim();
  const result: Execution = {};
  if (command) {
    let args: unknown;
    if (command.startsWith('[')) {
      try { args = JSON.parse(command); }
      catch { throw new Error('验证命令的 JSON 参数数组无效'); }
    } else {
      if (/['"]/.test(command)) throw new Error('带引号或含空格的参数请使用 JSON 数组');
      args = command.split(/\s+/);
    }
    if (!Array.isArray(args) || !args.every(v => typeof v === 'string') || !args[0]?.trim()) {
      throw new Error('请输入可执行文件和字符串参数');
    }
    result.verifyCommand = args;
  }
  if (budget) {
    const amount = Number(budget);
    if (!Number.isFinite(amount) || amount < 0) throw new Error('预算必须是非负数');
    result.budgetLimitUsd = amount;
  }
  return result;
}
export function ExecutionSettings({ value, change }: { value: ExecutionFields; change: (v: ExecutionFields) => void }) {
  const { state } = useDesk();
  const noteId = useId();
  const node = state.health?.nodeId;
  return <div className="stack">
    <div className="pair">
      <Field label="执行节点"><select key={node} defaultValue={node ?? ''} aria-describedby={noteId}>
        {!node && <option value="">等待连接</option>}
        {['local-win', 'oci-phoenix'].map(id => <option key={id} value={id} disabled={id !== node}>
          {id}{id !== node ? ' · 不可用' : ''}
        </option>)}
      </select></Field>
      <Field label="单任务预算 · USD"><input type="number" min="0" step="any" inputMode="decimal" placeholder="不限"
        value={value.budget} onChange={e => change({ ...value, budget: e.target.value })}/></Field>
    </div>
    <small id={noteId}>当前 daemon 仅支持在本机执行。预算基于已定价的 API 用量。</small>
    <Field label="验证命令（可选）"><input className="mono" value={value.command}
      placeholder='pnpm test 或 ["node","my test.js"]' onChange={e => change({ ...value, command: e.target.value })}/></Field>
  </div>;
}

export const paths = (text: string) => text.split(/\r?\n/).map(s => s.trim().replaceAll('\\', '/').replace(/\/+$/, '')).filter(Boolean);
