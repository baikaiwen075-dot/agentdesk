import { useId } from 'react';
import { Lock, ShieldAlert, ShieldCheck } from 'lucide-react';
import {
  DEPARTMENTS, DEPARTMENT_LABELS, PERMISSION_MODE_META, PERMISSION_MODES, type DepartmentId, type PermissionMode,
  VerifyCommandSchema, type DataPolicy,
} from '@agentdesk/shared';
import { useDesk } from '../lib/desk';
import type { AutomationOptions, Execution, ReviewOptions } from '../lib/api';
import { blocked } from '../lib/state';
import { Field } from './ui';

const permissionIcons = { review: Lock, auto: ShieldCheck, full_access: ShieldAlert };

export function PermissionModeBar({ value, change, disabled = false, compact = false, label = '执行审批模式' }: {
  value?: PermissionMode; change: (mode: PermissionMode) => void; disabled?: boolean; compact?: boolean; label?: string;
}) {
  const current: PermissionMode = value ?? 'review';
  if (compact) {
    const Icon = permissionIcons[current];
    return <label className={'perm-pill ' + current} title={PERMISSION_MODE_META[current].description}>
      <Icon/>
      <select aria-label={label} disabled={disabled} value={current}
        onChange={e => change(e.target.value as PermissionMode)}>
        {PERMISSION_MODES.map(mode => (
          <option key={mode} value={mode}>{PERMISSION_MODE_META[mode].label}</option>
        ))}
      </select>
    </label>;
  }
  return <div className="field perm-group">
    <span>{label}</span>
    <div className="perm-bar" role="group" aria-label={label}>
      {PERMISSION_MODES.map(mode => {
        const Icon = permissionIcons[mode];
        const meta = PERMISSION_MODE_META[mode];
        return <button key={mode} type="button" disabled={disabled} aria-pressed={current === mode}
          className={'perm-option ' + mode} onClick={() => change(mode)}>
          <span className="row"><Icon/><strong>{meta.shortLabel}</strong></span>
          <small>{meta.description}</small>
        </button>;
      })}
    </div>
  </div>;
}

export function DepartmentSelect({ value, change, fallback }: {
  value?: DepartmentId; change: (id?: DepartmentId) => void; fallback?: DepartmentId;
}) {
  return <Field label="所属部门"><select value={value ?? ''} onChange={e => change(e.target.value as DepartmentId || undefined)}>
    <option value="">{fallback ? '跟随项目 · ' + DEPARTMENT_LABELS[fallback] : '默认 · 软件研发部'}</option>
    {DEPARTMENTS.map(id => <option key={id} value={id}>{DEPARTMENT_LABELS[id]}</option>)}
  </select></Field>;
}

export function ProviderSelect({ value, change, exclude, label = '执行 Provider' }: {
  value: string; change: (id: string) => void; exclude?: string; label?: string;
}) {
  const { state, project } = useDesk();
  const providers = state.providers;
  return <Field label={label}><select value={value} onChange={e => change(e.target.value)} required>
    <option value="" disabled>选择 Provider</option>
    {value && !providers.some(p => p.id === value) && <option value={value}>{value} · 未注册</option>}
    {providers.map(p => {
      const same = p.id === exclude;
      const restricted = blocked(project, p);
      return <option key={p.id} value={p.id} disabled={same || restricted}>
        {p.displayName} · {p.id}{same ? '（当前任务执行方，需选其他模型审阅）' : restricted ? '（隐私限制）' : ''}
      </option>;
    })}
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

export function ProviderChoices({ value, change, policy, ordered = false }: {
  value: string[]; change: (ids: string[]) => void; policy?: DataPolicy; ordered?: boolean;
}) {
  const { state, project } = useDesk();
  return <div className="provider-choices">
    {state.providers.map(p => {
      const index = value.indexOf(p.id);
      const restricted = blocked(policy ? { dataPolicy: policy } : project, p);
      return <label key={p.id} className="row" title={p.id}>
        <input type="checkbox" disabled={restricted && index < 0} checked={index >= 0} value={p.id}
          onChange={e => change(e.target.checked ? [...value, p.id] : value.filter(id => id !== p.id))}/>
        <span className="truncate grow">{p.displayName}</span>
        {restricted ? <small className="amber">隐私限制</small>
          : ordered && index >= 0 && <small className="cyan">顺位 {index + 1}</small>}
      </label>;
    })}
    {value.filter(id => !state.providers.some(p => p.id === id)).map(id =>
      <label key={id} className="row amber"><input type="checkbox" checked
        onChange={() => change(value.filter(item => item !== id))}/>{id} · 未注册，取消勾选以移除</label>)}
  </div>;
}

export function FallbackSelect({ value, change, policy }: {
  value: string[]; change: (ids: string[]) => void; policy?: DataPolicy;
}) {
  return <details className="fallback">
    <summary>限额自动续跑 · 备选模型<span className="count ml-2">{value.length}</span></summary>
    <small>按勾选顺序切换，跳过已尝试的模型。取消后重新勾选可调整顺位。</small>
    <ProviderChoices value={value} change={change} policy={policy} ordered/>
    {value.length > 0 && <button type="button" className="ghost" onClick={() => change([])}>清空备选</button>}
  </details>;
}

export function AutomationFields({ value, change, defaults, policy }: {
  value: AutomationOptions; change: (settings: AutomationOptions) => void; defaults?: AutomationOptions; policy?: DataPolicy;
}) {
  const loop = value.autoReviewLoop ?? defaults?.autoReviewLoop ?? false;
  const rounds = value.autoReviewMaxRounds ?? defaults?.autoReviewMaxRounds ?? 3;
  return <div className="automation box">
    <div className="row flex-wrap">
      <label className="row grow"><input type="checkbox" checked={loop}
        onChange={e => change({ ...value, autoReviewLoop: e.target.checked })}/>Auto-Loop 自动审阅修复</label>
      <select aria-label="最大自动修复轮数" disabled={!loop} value={rounds}
        onChange={e => change({ ...value, autoReviewMaxRounds: Number(e.target.value) })}>
        {[1, 2, 3, 4, 5].map(n => <option key={n} value={n}>最多 {n} 轮</option>)}
      </select>
    </div>
    {loop && <small>需选择不同的审阅方。未获绿灯时原地修复并复审，最终由你合并。</small>}
    <FallbackSelect value={value.fallbackProviderIds ?? defaults?.fallbackProviderIds ?? []}
      change={fallbackProviderIds => change({ ...value, fallbackProviderIds })} policy={policy}/>
  </div>;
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

export type ExecutionFields = Pick<Execution, 'nodeId' | 'useMemory' | 'permissionMode'> & { command: string; budget: string };
export const emptyExecution: ExecutionFields = { command: '', budget: '', useMemory: true };

export function executionOptions(fields: ExecutionFields): Execution {
  const command = fields.command.trim();
  const budget = fields.budget.trim();
  const result: Execution = fields.nodeId ? { nodeId: fields.nodeId } : {};
  if (fields.useMemory !== undefined) result.useMemory = fields.useMemory;
  if (fields.permissionMode !== undefined) result.permissionMode = fields.permissionMode;
  if (command) {
    let args: unknown;
    if (command.startsWith('[')) {
      try { args = JSON.parse(command); }
      catch { throw new Error('验证命令的 JSON 参数数组无效'); }
    } else {
      if (/['"]/.test(command)) throw new Error('带引号或含空格的参数请使用 JSON 数组');
      args = command.split(/\s+/);
    }
    const parsed = VerifyCommandSchema.safeParse(args);
    if (!parsed.success) {
      throw new Error('请输入可执行文件和字符串参数');
    }
    result.verifyCommand = parsed.data;
  }
  if (budget) {
    const amount = Number(budget);
    if (!Number.isFinite(amount) || amount < 0) throw new Error('预算必须是非负数');
    result.budgetLimitUsd = amount;
  }
  return result;
}
export function ExecutionSettings({ value, change, target, mobile }: {
  value: ExecutionFields; change: (v: ExecutionFields) => void; mobile?: boolean;
  target?: { defaultNodeId?: Execution['nodeId']; memoryEnabled?: boolean };
}) {
  const { state, project } = useDesk();
  const noteId = useId();
  const selected = target ?? project;
  const node = selected?.defaultNodeId ?? state.health?.nodeId;
  const controlNode = state.health?.nodeId ?? 'local-win';
  const targetNode = value.nodeId ?? node;
  const online = (id: string) => state.nodes.some(n => n.id === id && n.status === 'online');
  return <div className="stack">
    <div className="pair">
      <Field label="执行节点"><select value={value.nodeId ?? ''} aria-describedby={noteId}
        onChange={e => change({ ...value, nodeId: e.target.value as Execution['nodeId'] || undefined })}>
        <option value="">跟随项目 · {node ?? '等待连接'}</option>
        {['local-win', 'oci-phoenix'].map(id => <option key={id} value={id}>
          {id}{online(id) ? '' : ' · 离线'}
        </option>)}
      </select></Field>
      <Field label="单任务预算 · USD"><input type="number" min="0" step="any" inputMode="decimal" placeholder="不限"
        value={value.budget} onChange={e => change({ ...value, budget: e.target.value })}/></Field>
    </div>
    <small id={noteId}>预算基于已定价的 API 用量。
      {targetNode && targetNode !== controlNode && ' ' + targetNode + ' 会接收任务、召回内容、所选角色资产和所需 MCP 密钥。'}</small>
    <label className="row"><input type="checkbox" checked={value.useMemory ?? true}
      onChange={e => change({ ...value, useMemory: e.target.checked })}/>{mobile ? '启用长期记忆' : '启用长期记忆召回注入'}</label>
    {selected?.memoryEnabled === false && <small>项目已关闭长期记忆，重新启用后才会按此设置召回。</small>}
    <Field label="验证命令（可选）"><input className="mono" value={value.command}
      placeholder='pnpm test 或 ["node","my test.js"]' onChange={e => change({ ...value, command: e.target.value })}/></Field>
  </div>;
}

export const paths = (text: string) => text.split(/\r?\n/).map(s => s.trim().replaceAll('\\', '/').replace(/\/+$/, '')).filter(Boolean);
