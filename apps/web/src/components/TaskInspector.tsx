import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Activity, ArrowUp, Bot, Braces, CircleStop, Copy, FileSearch, GitBranch, TerminalSquare, Trash2, Wrench } from 'lucide-react';
import { PERMISSION_MODE_META, type AgentEvent, type PermissionMode, type ProviderManifest } from '@agentdesk/shared';
import type { Task, Terminal } from '../lib/api';
import { useAction, useDesk, useResource } from '../lib/desk';
import { summarizeReviewFindings } from '../lib/reviewFix';
import { active, statusText, tokens } from '../lib/state';
import { ArtifactPreview, hasPreview, useArtifacts } from './ArtifactPreview';
import { DiffViewer } from './DiffViewer';
import { ReviewFixModal } from './ReviewFixModal';
import { ReviewTranslation } from './ReviewTranslation';
import { TaskBadges } from './TaskBadges';
import { PermissionModeBar } from './TaskFields';
import { clock, dualMoney, Loading, Modal, Notice, number, Status, Tabs } from './ui';

function formatUsageText(usage: Extract<AgentEvent, { kind: 'usage' }>['usage'], provider?: ProviderManifest) {
  const total = tokens(usage);
  const parts = [number(total) + ' Tokens'];
  if (total > 0) {
    const breakdown = ['输入 ' + number(usage.inputTokens), '输出 ' + number(usage.outputTokens)];
    if (usage.cacheReadTokens) breakdown.push('缓存读 ' + number(usage.cacheReadTokens));
    if (usage.cacheWriteTokens) breakdown.push('缓存写 ' + number(usage.cacheWriteTokens));
    parts[0] += '（' + breakdown.join(' · ') + '）';
  }
  if (provider?.defaults.billingMode === 'api') {
    const p = provider.defaults.pricingPer1MTokens;
    const usd = usage.directCostUsd ?? (p ? (
      usage.inputTokens * p.inputUsd
      + usage.outputTokens * p.outputUsd
      + (usage.cacheReadTokens ?? 0) * (p.cacheReadUsd ?? p.inputUsd)
      + (usage.cacheWriteTokens ?? 0) * (p.cacheWriteUsd ?? p.inputUsd)
    ) / 1_000_000 : undefined);
    if (usd !== undefined) parts.push('约 ' + dualMoney(usd));
  } else if (usage.directCostUsd !== undefined && usage.directCostUsd > 0) {
    parts.push('约 ' + dualMoney(usage.directCostUsd));
  }
  return parts.join(' · ');
}

function eventDetails(event: AgentEvent, provider?: ProviderManifest): {
  title: string; text: string; tone: string; collapsible?: boolean;
} {
  switch (event.kind) {
    case 'message':
      if (event.channel === 'thought') return { title: '思考过程', text: event.text, tone: 'muted', collapsible: true };
      if (event.channel === 'plan') return { title: '执行计划', text: event.text, tone: 'violet' };
      return { title: 'Agent', text: event.text, tone: 'cyan' };
    case 'status': return { title: '状态更新', text: statusText[event.status], tone: 'violet' };
    case 'diagnostic': {
      const followUp = /^(?:原地追加修改指令(?:（[^）]*）)?|追加对话指令)：\n([\s\S]+)$/.exec(event.message);
      if (followUp?.[1]) return { title: '追加对话', text: followUp[1], tone: 'user-prompt' };
      return { title: '诊断 · ' + event.level, text: event.message, tone: event.level === 'error' ? 'rose' : 'muted' };
    }
    case 'permission_request': return { title: '权限请求 · ' + event.action, text: event.description, tone: 'amber' };
    case 'usage': return { title: 'Token 用量', text: formatUsageText(event.usage, provider), tone: 'muted' };
    case 'tool_call': return { title: '调用 · ' + event.name, text: JSON.stringify(event.input, null, 2), tone: 'violet' };
    case 'tool_result': return { title: '工具返回', text: JSON.stringify(event.output, null, 2), tone: event.isError ? 'rose' : 'emerald' };
  }
}

type InspectorProps = { task: Task; mobileScroll?: RefObject<HTMLElement | null> };

function Timeline({ task, mobileScroll, children }: InspectorProps & { children?: ReactNode }) {
  const { state, eventError, refresh } = useDesk();
  const events = state.events[task.id];
  const ref = useRef<HTMLDivElement>(null);
  const scroll = mobileScroll ?? ref;
  const following = useRef(!mobileScroll);
  useEffect(() => {
    const el = scroll.current;
    if (!el) return;
    const track = () => { following.current = el.scrollHeight - el.clientHeight - el.scrollTop < 70; };
    el.addEventListener('scroll', track);
    return () => el.removeEventListener('scroll', track);
  }, [scroll]);
  useEffect(() => {
    if (following.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [events, scroll, task.reviewSummary]);
  const rows = useMemo(() => {
    const merged: AgentEvent[] = [];
    for (const event of events ?? []) {
      const last = merged.at(-1);
      if (event.kind === 'message' && last?.kind === 'message' && last.sessionId === event.sessionId && last.channel === event.channel) {
        last.text += event.text;
      } else merged.push({ ...event });
    }
    return merged;
  }, [events]);
  const provider = state.providers.find(p => p.id === task.providerId);
  const reviewed = rows.findLastIndex(event => event.kind === 'diagnostic' && event.message === 'Cross-review complete');
  return <div ref={ref} className="scroll timeline grow">
    <Notice error={eventError} retry={refresh}/>
    <div className="entry user-prompt"><div className="row"><b>任务指令</b><time>{clock(task.createdAt)}</time></div><pre>{task.prompt}</pre></div>
    {events && events.length >= 600 && <small>显示最近 600 条事件</small>}
    {rows.map((event, i) => {
      const { title, text, tone, collapsible } = eventDetails(event, provider);
      return <Fragment key={i}>
        <div className={'entry ' + tone}>
          {collapsible ? <details className="thought-box">
            <summary className="row"><b>{title}</b><small>点击展开</small><time className="ml-auto">{clock(event.timestamp)}</time></summary>
            <pre>{text}</pre>
          </details> : <>
            <div className="row"><b>{title}</b><time>{clock(event.timestamp)}</time></div>
            <pre className={event.kind.startsWith('tool') ? 'code-box' : ''}>{text}</pre>
          </>}
        </div>
        {i === reviewed && children}
      </Fragment>;
    })}
    {reviewed < 0 && children}
    {active(task) && <div className="row cyan"><Activity/>{statusText[task.status]}</div>}
  </div>;
}

type Findings = ReturnType<typeof summarizeReviewFindings>;
const levels = { high: '高危', medium: '中危', low: '低危' };

function FindingList({ items }: Pick<Findings, 'items'>) {
  if (!items.length) return null;
  return <ul className="finding-list">
    {items.map(({ level, title }, index) => <li key={index}>
      <span className={'pill ' + level}>{levels[level]}</span><span>{title}</span>
    </li>)}
  </ul>;
}

function ReviewReport({ task, findings, review, action }: {
  task: Task; findings: Findings; review?: () => void; action: ReturnType<typeof useAction>;
}) {
  const { project } = useDesk();
  const { run, busy } = action;
  const [copied, setCopied] = useState(false);
  const [fixing, setFixing] = useState<Task>();
  const close = () => setFixing(undefined);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const unparsed = findings.verdict === 'NEEDS_FIX' && !findings.high && !findings.medium;
  return <div className="scroll grow review-tab">
    <section className="box stack">
      <div className="row flex-wrap">
        <TaskBadges task={task} findings={findings} race={false}/>
        <span className="muted">审阅方 <code>{task.reviewProviderId ?? '未记录'}</code></span>
      </div>
      <div className="row flex-wrap">
        <span className="pill high">高危 {unparsed ? '—' : findings.high}</span>
        <span className="pill medium">中危 {unparsed ? '—' : findings.medium}</span>
        <span className="pill low">低危 {findings.low}</span>
      </div>
      {unparsed && <small>未能提取中高危问题的具体数量，请查看审阅原文。</small>}
      <ReviewTranslation task={task} action={action}/>
      <div className="row flex-wrap review-actions">
        <button type="button" disabled={busy} onClick={() => run(async () => {
          if (!navigator.clipboard) throw new Error('剪贴板不可用，请手动复制审阅原文');
          await navigator.clipboard.writeText(task.reviewSummary ?? '');
          setCopied(true);
        })}><Copy/>{copied ? '已复制' : '复制审阅意见'}</button>
        {task.status === 'reviewing' && review &&
          <button type="button" className="primary" onClick={review}><FileSearch/>{project?.workspaceMode === 'folder_artifacts' ? '去审阅与归档' : '去审阅与合并修复'}</button>}
        {task.status === 'completed' && project &&
          <button type="button" className="primary" onClick={() => setFixing(task)}><Wrench/>按审阅意见新建修复任务</button>}
      </div>
    </section>
    {!!findings.items.length && <section><h3>问题速览</h3><FindingList items={findings.items}/></section>}
    <section><h3>审阅原文</h3><pre>{task.reviewSummary}</pre></section>
    {fixing && project && <ReviewFixModal task={fixing} project={project} close={close} done={close}/>}
  </div>;
}

function Contract({ task }: { task: Task }) {
  const { api } = useDesk();
  const plan = useResource(task.planId ?? '', async () =>
    (await api.plans(task.projectId)).find(p => p.id === task.planId));
  const fields = [
    ['任务 ID', task.id], ['计划 ID', task.planId], ['执行节点', task.nodeId], ['Provider', task.providerId],
    ['赛马 ID', task.raceId], ['自动审阅', task.autoReviewProviderId], ['备选顺位', task.fallbackProviderIds?.join(' → ') || undefined],
    ['计划目标', plan.data?.objective],
    ...(plan.data?.spec.sharedContracts.map(c => ['共享契约 · ' + c.id, c.description + '\n' + c.paths.join('\n')]) ?? []),
    ['角色包', task.roleProfileId ?? '默认权限策略'], [task.branchName ? 'Worktree' : '工作区', task.worktreePath], ['分支', task.branchName],
    ['写入范围', task.writeScope.join('\n') || '未指定'], ['验证命令', JSON.stringify(task.verifyCommand)],
    ['预算 USD', task.budgetLimitUsd ?? '不限'], ['创建时间', new Date(task.createdAt).toLocaleString()],
    ['任务指令', task.prompt], ['交叉审阅', task.reviewSummary],
  ];
  return <div className="scroll grow">
    <Notice error={plan.error} retry={plan.reload}/>
    <dl className="info">{fields.map(([key, value]) => value !== undefined &&
      <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
  </div>;
}

function TerminalBox({ spec, close }: { spec: Terminal; close: () => void }) {
  const { run, busy, error } = useAction();
  const [copied, setCopied] = useState(false);
  const windows = spec.command.endsWith('.exe');
  const quote = (s: string) => "'" + s.replaceAll("'", windows ? "''" : "'\\''") + "'";
  const command = windows ? 'Set-Location -LiteralPath ' + quote(spec.cwd) + ' -ErrorAction Stop\n& ' +
    [spec.command, ...spec.args].map(quote).join(' ') : 'cd ' + quote(spec.cwd) + ' && ' + [spec.command, ...spec.args].map(quote).join(' ');
  return <Modal title="终端命令" close={close}>
    <div className="stack">
      <p>在执行节点的 {windows ? 'PowerShell' : 'Shell'} 中运行以下命令进入工作区。</p>
      <textarea className="mono" readOnly rows={5} value={command} onFocus={e => e.target.select()}/>
      <button className="primary" disabled={busy} onClick={() => run(async () => {
        if (!navigator.clipboard) throw new Error('剪贴板不可用，请手动复制');
        await navigator.clipboard.writeText(command);
        setCopied(true);
      })}><Copy/>{copied ? '已复制' : '复制命令'}</button>
      <Notice error={error}/>
    </div>
  </Modal>;
}

type Tab = '进度流' | '实时 Diff' | '产出物预览' | '审阅报告' | '契约与信息';
export function TaskInspector({ task, review, mobileScroll, reviewRequest }: InspectorProps & {
  review?: () => void; reviewRequest?: { id: string };
}) {
  const { api, refresh, notify, tasks, project, state } = useDesk();
  const controlNode = state.health?.nodeId ?? 'local-win';
  const folder = project?.workspaceMode === 'folder_artifacts';
  const artifacts = useArtifacts(task);
  const tabs: Tab[] = ['进度流'];
  if (folder || hasPreview(artifacts)) tabs.push('产出物预览');
  tabs.push('实时 Diff');
  if (task.reviewSummary) tabs.push('审阅报告');
  tabs.push('契约与信息');
  const mobile = !!mobileScroll;
  const hasPeers = !!task.raceId && tasks.some(t => t.raceId === task.raceId && t.id !== task.id);
  const findings = useMemo(() => summarizeReviewFindings(task.reviewSummary, task.reviewSeverity),
    [task.reviewSummary, task.reviewSeverity]);
  const [selected, setTab] = useState<Tab | undefined>(reviewRequest?.id === task.id ? '审阅报告' : undefined);
  // A new queue click can target the already mounted inspector. Keep its draft intact.
  useEffect(() => {
    if (reviewRequest?.id === task.id) setTab('审阅报告');
  }, [reviewRequest, task.id]);
  const tab = selected && tabs.includes(selected) ? selected :
    folder && ['completed', 'reviewing'].includes(task.status) ? '产出物预览' : '进度流';
  const inspectReview = () => changeTab('审阅报告');
  const head = useRef<HTMLDivElement>(null);
  const action = useAction();
  const { run, busy, error } = action;
  const translation = <ReviewTranslation task={task} action={action}/>;
  const [terminal, setTerminal] = useState<Terminal>();
  const [prompt, setPrompt] = useState('');
  const { canPrompt, canOpenTerminal } = task;
  const [deleting, setDeleting] = useState<string>();
  const workerTree = task.nodeId !== controlNode && !!task.worktreePath;
  // The daemon always removes a worker Git branch when deleting its task record.
  const requiredCleanup = workerTree && !!task.branchName;
  const canCleanup = requiredCleanup || ((workerTree || !!canOpenTerminal)
    && (task.status !== 'completed' || (!!task.raceId && !task.mergedTargetCommit)));
  const promptHint = !canPrompt ? '当前没有可追加指令的执行会话'
    : mobile ? (task.status === 'reviewing' ? '输入修改意见…' : '继续对话或追加指令…')
    : task.status === 'reviewing' ? '输入修改意见，直接在当前工作区原地继续修改…  Ctrl + Enter 发送'
    : task.status === 'completed' ? '继续在此对话或追加新指令（自动衔接本栏上下文）…  Ctrl + Enter 发送'
    : task.status === 'failed' || task.status === 'cancelled' ? '输入补充说明，在当前工作区继续执行…  Ctrl + Enter 发送'
    : '追加指令…  Ctrl + Enter 发送';
  function changeTab(next: typeof tab) {
    if (next === tab) return;
    // A shared scroll container must not carry a deep reading offset into the next tab.
    const main = mobileScroll?.current;
    if (main && head.current) {
      const offset = head.current.getBoundingClientRect().bottom - main.getBoundingClientRect().top;
      if (offset < 0) main.scrollTop += offset;
    }
    setTab(next);
  }
  function send() {
    if (!canPrompt || !prompt.trim()) return;
    void run(async () => {
      const res = await api.prompt(task.id, prompt.trim());
      setPrompt('');
      await refresh();
      notify(res.mode === 'revise'
        ? (task.status === 'completed' ? '已继续对话（复用当前工作区与历史上下文）' : '已启动原地修改（复用当前工作区）')
        : '已将追加指令放入队列');
    });
  }
  function changePermissionMode(mode: PermissionMode) {
    void run(async () => {
      await api.updateTask(task.id, { permissionMode: mode });
      await refresh();
      notify('已切换本任务审批模式为：' + PERMISSION_MODE_META[mode].label);
    });
  }
  return <section className="panel inspector">
    <div ref={head} className="task-head stack">
      <div className="row"><Status status={task.status}/><h2 className="truncate" title={task.title}>{task.title}</h2></div>
      <TaskBadges task={task} findings={findings} onInspectReview={inspectReview}/>
      <div className="row muted"><Bot/><code>{task.providerId}</code><span>·</span><code>{task.nodeId}</code>
        {task.branchName && <><GitBranch/><code className="truncate">{task.branchName}</code></>}
      </div>
      <div className="row flex-wrap actions">
        {review && <>
          <button disabled={!canOpenTerminal || busy} title={canOpenTerminal ? '查看终端命令' : '工作树尚未创建或已清理'}
            onClick={() => run(async () => setTerminal(await api.terminal(task.id)))}>
            <TerminalSquare/>终端命令</button>
          <button disabled={(!hasPeers && task.status !== 'reviewing') || busy} onClick={review}>
            <FileSearch/>{hasPeers ? '赛马对比' : folder && task.status === 'reviewing' ? '审阅与归档' : '交叉审阅'}</button>
        </>}
        {active(task) ? (review && <button className="danger ml-auto" disabled={busy} onClick={() => {
          if (confirm('确定取消任务「' + task.title + '」？')) void run(async () => {
            await api.cancel(task.id);
            await refresh();
            notify('任务已取消');
          });
        }}><CircleStop/>取消</button>) : <button className="danger ml-auto"
          title={hasPeers && task.mergedTargetCommit ? '请先删除落选方案' : undefined}
          disabled={busy || !!(hasPeers && task.mergedTargetCommit)} onClick={() => setDeleting(task.id)}><Trash2/>删除</button>}
        {busy && <Loading text="处理中"/>}
      </div>
    </div>
    <Tabs tabs={tabs} current={tab} onChange={changeTab}/>
    <Notice error={error}/>
    {tab === '进度流' && <Timeline task={task} mobileScroll={mobileScroll}>
      {task.reviewSummary && findings.verdict === 'NEEDS_FIX' ? <section className="review-callout">
        <h3>{task.reviewProviderId ? '审阅方 ' + task.reviewProviderId : '交叉审阅'} {findings.high && findings.medium
          ? `发现 ${findings.high} 项高危、${findings.medium} 项中危问题` : findings.headline + '问题'}</h3>
        {translation}
        <FindingList items={findings.items.slice(0, 3)}/>
        <button type="button" onClick={inspectReview}>查看全部审阅意见 →</button>
      </section> : translation}
    </Timeline>}
    {tab === '产出物预览' && <ArtifactPreview key={task.id} task={task} resource={artifacts}/>}
    {tab === '实时 Diff' && <DiffViewer task={task} mobile={mobile}/>}
    {tab === '审阅报告' && <ReviewReport task={task} findings={findings} review={review} action={action}/>}
    {tab === '契约与信息' && <Contract task={task}/>}
    {(mobile || tab === '审阅报告' || tab === '产出物预览' ? canPrompt : review) && <div className="composer-wrap">
      <div className="composer-bar row">
        <PermissionModeBar compact disabled={busy} value={task.permissionMode ?? project?.permissionMode ?? 'review'}
          change={changePermissionMode} label="当前对话审批模式"/>
        <small className="truncate">{PERMISSION_MODE_META[task.permissionMode ?? project?.permissionMode ?? 'review'].description}</small>
      </div>
      <div className="composer">
        <textarea rows={mobile ? 1 : 2} disabled={!canPrompt || busy} value={prompt} onChange={e => setPrompt(e.target.value)}
          title={promptHint} placeholder={promptHint} onKeyDown={e => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}/>
        <button aria-label="发送追加指令" title={promptHint} disabled={!canPrompt || busy || !prompt.trim()} className="primary" onClick={send}>
          {busy ? <Braces/> : <ArrowUp/>}
        </button>
      </div>
    </div>}
    {terminal && <TerminalBox spec={terminal} close={() => setTerminal(undefined)}/>}
    {deleting === task.id && !active(task) && <Modal title="删除任务" busy={busy} close={() => setDeleting(undefined)}>
      <form className="stack" onSubmit={e => {
        e.preventDefault();
        const cleanup = new FormData(e.currentTarget).has('cleanup');
        void run(async () => {
          await api.deleteTask(task.id, cleanup);
          setDeleting(undefined);
          await refresh();
          notify('已删除任务');
        });
      }}>
        <p>确定删除任务「{task.title}」的记录？</p>
        {canCleanup && <>
          <label className="row"><input type="checkbox" name="cleanup" required={requiredCleanup} defaultChecked={!requiredCleanup}/>
            {folder ? '清理未归档的临时产出物' : '清理 ' + task.nodeId + ' 上的 Worktree 与任务分支'}</label>
          {requiredCleanup && <small>删除此任务时会一并清理算力节点上的工作树，请勾选确认。</small>}
          <small className="amber">{folder ? '项目资料和已有归档会保留。' : '清理后，尚未合并的改动将丢失。'}</small>
        </>}
        <Notice error={error}/>
        <button className="danger" disabled={busy || !!(hasPeers && task.mergedTargetCommit)}>确认删除</button>
      </form>
    </Modal>}
  </section>;
}
