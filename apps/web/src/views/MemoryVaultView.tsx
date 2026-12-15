import { useEffect, useRef, useState } from 'react';
import {
  CreateMemorySchema, DEPARTMENT_LABELS, DEPARTMENTS, MEMORY_KINDS, type DepartmentId,
} from '@agentdesk/shared';
import {
  Archive, ArchiveRestore, BrainCircuit, Database, FlaskConical, History, Pencil, Pin, PinOff, Plus,
  Search, ShieldCheck, Sparkles, Trash2,
} from 'lucide-react';
import type { Api, MemoryEntry, MemoryKind, MemoryQuery, MemorySearchHit, MemorySource } from '../lib/api';
import { useAction, useDebouncedQuery, useDesk, useResource } from '../lib/desk';
import {
  Empty, Field, GuideCallout, HeroKpis, Loading, MetricTiles, Modal, Notice, number, PageHeader, Tabs,
} from '../components/ui';

const kinds: Record<MemoryKind, string> = {
  decision: '架构决策', fact: '项目事实', preference: '偏好规范', lesson: '经验教训',
  artifact_summary: '产出物摘要', briefing: '简报沉淀', manual: '手动笔记',
};
const sources: Record<MemorySource, string> = {
  manual: '手动录入', auto_task: '任务自动沉淀', auto_review: '审阅沉淀', auto_briefing: '简报沉淀',
};
const kindOptions = MEMORY_KINDS.map(id => <option key={id} value={id}>{kinds[id]}</option>);
const departmentOptions = DEPARTMENTS.map(id => <option key={id} value={id}>{DEPARTMENT_LABELS[id]}</option>);
type Scope = 'both' | 'project' | 'global';

// A list request without a scope includes other projects. Merge the two permitted
// scopes in the same pin, BM25 and recency order as the store.
export async function searchVault(api: Pick<Api, 'memories'>, scope: Scope, { projectId, ...filter }: MemoryQuery) {
  const global = () => api.memories({ ...filter, globalOnly: true });
  if (!projectId || scope === 'global') return global();
  const local = api.memories({ ...filter, projectId });
  if (scope === 'project') return local;
  const [project, shared] = await Promise.all([local, global()]);
  return [...project, ...shared].sort((a, b) => Number(b.pinned) - Number(a.pinned)
    || (a.score ?? 0) - (b.score ?? 0) || b.updatedAt.localeCompare(a.updatedAt));
}

function MemoryEditor({ entry, global, close, reload }: {
  entry?: MemoryEntry; global: boolean; close: () => void; reload: () => void;
}) {
  const { api, project, notify } = useDesk();
  const { busy, error, run } = useAction();
  const [shared, setShared] = useState(entry ? !entry.projectId : global);
  return <Modal title={entry ? '编辑记忆' : '新建记忆'} close={close} busy={busy}>
    <form className="stack" onSubmit={e => {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      const text = (name: string) => String(form.get(name) ?? '').trim();
      void run(async () => {
        const result = CreateMemorySchema.safeParse({
          projectId: shared ? undefined : project?.id, department: text('department') || undefined,
          kind: text('kind'), title: text('title'), content: text('content'), pinned: form.has('pinned'),
          tags: [...new Set(text('tags').split(/[,，\s]+/).filter(Boolean))],
        });
        if (!result.success) throw new Error('请填写标题和正文，标签最多 24 个。');
        const data = result.data;
        if (entry) {
          await api.updateMemory(entry.id, {
            ...data, archived: entry.archived, projectId: data.projectId ?? null, department: data.department ?? null,
          });
        } else await api.createMemory(data);
        notify(entry ? '记忆已更新' : '记忆已创建');
        reload();
        close();
      });
    }}>
      <fieldset className="stack" disabled={busy}>
        <Field label="归属范围"><select value={shared ? 'global' : 'project'} onChange={e => setShared(e.target.value === 'global')}>
          {project && <option value="project">当前项目 · {project.name}</option>}
          <option value="global">全局共享</option>
        </select></Field>
        {shared && <small className="amber">所有项目都可召回这条记忆，请勿填写私有信息。</small>}
        {entry && entry.source !== 'manual' && <small>保存后转为手动录入，后续自动沉淀不会覆盖这条记忆。</small>}
        <div className="pair">
          <Field label="记忆类型"><select name="kind" defaultValue={entry?.kind ?? 'manual'}>{kindOptions}</select></Field>
          <Field label="所属部门"><select name="department" defaultValue={entry?.department ?? ''}>
            <option value="">不限部门</option>{departmentOptions}
          </select></Field>
        </div>
        <Field label="标题"><input required maxLength={240} name="title" defaultValue={entry?.title}/></Field>
        <Field label="正文内容"><textarea required rows={7} maxLength={16000} name="content" defaultValue={entry?.content}/></Field>
        <Field label="标签"><input name="tags" defaultValue={entry?.tags.join('，')} placeholder="用逗号或空格分隔，最多 24 个"/></Field>
        <label className="row"><input type="checkbox" name="pinned" defaultChecked={entry?.pinned}/>置顶核心记忆</label>
      </fieldset>
      <Notice error={error}/>
      <button className="primary" disabled={busy}>{busy ? <Loading text="保存中"/> : '保存记忆'}</button>
    </form>
  </Modal>;
}

function MemoryContent({ hit }: { hit: MemorySearchHit }) {
  const { project } = useDesk();
  const [expanded, expand] = useState(false);
  const { title, kind, source, department, tags, pinned, archived, snippet, content } = hit;
  return <>
    <div className="row">
      <span className="pill violet">{kinds[kind]}</span><small>{sources[source]}</small>
      {pinned && <span className="pill amber"><Pin/>已置顶</span>}
      {archived && <span className="pill muted">已归档</span>}
    </div>
    <h3>{title}</h3>
    <div className="row">
      <span className={'pill ' + (hit.projectId ? 'cyan' : 'emerald')}>{hit.projectId ? project?.name ?? hit.projectId : '全局共享'}</span>
      {department && <span className="pill">{DEPARTMENT_LABELS[department]}</span>}
      {tags.map(tag => <small key={tag}>#{tag}</small>)}
    </div>
    <p>{expanded ? content : snippet || content}</p>
    {snippet && snippet !== content && <button type="button" className="ghost" aria-expanded={expanded}
      onClick={() => expand(!expanded)}>{expanded ? '收起正文' : '展开全文'}</button>}
  </>;
}

function MemoryCard({ hit, selected, edit, reload }: {
  hit: MemorySearchHit; selected: boolean; edit: () => void; reload: () => void;
}) {
  const { api, notify } = useDesk();
  const { run, busy, error } = useAction();
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (selected) card.current?.focus();
  }, [selected]);
  const { id, pinned, archived, recallCount, lastRecalledAt } = hit;
  function change(patch: { pinned: boolean } | { archived: boolean }) {
    void run(async () => { await api.updateMemory(id, patch); reload(); });
  }
  return <article className="panel entity memory-card" ref={card} tabIndex={selected ? -1 : undefined}
    aria-label={hit.title} data-selected={selected} data-pinned={pinned}>
    <MemoryContent hit={hit}/>
    <small className="row"><History/>召回 {number(recallCount)} 次 · {lastRecalledAt
      ? '最近 ' + new Date(lastRecalledAt).toLocaleString() : recallCount ? '最近时间未知' : '尚未召回'}</small>
    <Notice error={error}/>
    <fieldset disabled={busy} className="entity-actions">
      <button className="ghost" onClick={() => change({ pinned: !pinned })}>
        {pinned ? <><PinOff/>取消置顶</> : <><Pin/>置顶</>}
      </button>
      <button className="ghost" onClick={edit}><Pencil/>编辑</button>
      <button className="ghost" onClick={() => change({ archived: !archived })}>
        {archived ? <><ArchiveRestore/>取消归档</> : <><Archive/>归档</>}
      </button>
      <button className="ghost rose" onClick={() => {
        if (!confirm('确定永久删除记忆「' + hit.title + '」？')) return;
        void run(async () => { await api.deleteMemory(id); reload(); notify('记忆已删除'); });
      }}><Trash2/>删除</button>
    </fieldset>
  </article>;
}

const recallScopes = ['当前项目 + 全局', '仅全局记忆'] as const;
function RecallModal({ initialQuery, global, department, close }: {
  initialQuery: string; global: boolean; department?: DepartmentId; close: () => void;
}) {
  const { project, api } = useDesk();
  const { busy, run, error } = useAction();
  const [query, setQuery] = useState(initialQuery);
  const [scope, setScope] = useState<typeof recallScopes[number]>(recallScopes[global ? 1 : 0]);
  const [dept, setDept] = useState(department);
  const [result, setResult] = useState<Awaited<ReturnType<Api['recallMemories']>>>();
  return <Modal title="召回演练" close={close} busy={busy}>
    <form className="stack recall-form" onSubmit={e => {
      e.preventDefault();
      void run(async () => {
        setResult(undefined);
        setResult(await api.recallMemories({
          query: query.trim(), projectId: scope === recallScopes[0] ? project?.id : undefined,
          department: dept, recordRecall: false,
        }));
      });
    }}>
      <fieldset className="stack" disabled={busy} onChange={() => setResult(undefined)}>
        {project && <Tabs tabs={recallScopes} current={scope} onChange={value => { setScope(value); setResult(undefined); }}/>}
        <Field label="所属部门"><select value={dept ?? ''} onChange={e => setDept(e.target.value as DepartmentId || undefined)}>
          <option value="">全部部门</option>{departmentOptions}
        </select></Field>
        <Field label="召回查询"><textarea rows={3} value={query} required placeholder="粘贴任务标题和指令，预览派单上下文"
          onChange={e => setQuery(e.target.value)}/></Field>
        <div className="row"><small className="grow">演练不会增加召回次数。置顶记忆无需命中关键词。</small>
          <button className="primary" disabled={busy || !query.trim()}>{busy ? <Loading/> : <><FlaskConical/>开始演练</>}</button>
        </div>
      </fieldset>
      <Notice error={error}/>
      {result && (result.hits.length ? <>
        <MetricTiles items={[['命中记忆', result.hits.length + ' 条'], ['注入字符', number(result.context.length)],
          ['置顶命中', result.hits.filter(hit => hit.pinned).length + ' 条']]}/>
        <h3>派单注入原文</h3>
        <pre className="code-box">{result.context}</pre>
        {result.hits.map(hit => <article key={hit.id} className="box memory-card stack">
          <MemoryContent hit={hit}/>
          <code className="muted">BM25 · {hit.score ?? '置顶优先，无评分'}</code>
        </article>)}
      </> : <Empty icon={Search} title="未召回记忆，本次不会注入上下文"/>)}
    </form>
  </Modal>;
}

export function MemoryVaultView({ initialQuery = '', selectedId }: { initialQuery?: string; selectedId?: string }) {
  const { project, api, revision, notify } = useDesk();
  const [modal, show] = useState<'create' | 'recall' | MemoryEntry>();
  const [query, search] = useState(initialQuery);
  const q = useDebouncedQuery(query, 200);
  const [scope, setScope] = useState<Scope>(project ? 'both' : 'global');
  const [kind, setKind] = useState<MemoryKind>();
  const [department, setDepartment] = useState<DepartmentId>();
  const [pinned, setPinned] = useState(false);
  const [includeArchived, setArchived] = useState(false);
  const [limit, setLimit] = useState(50);
  const filter = { q, kind, projectId: project?.id, department, pinned: pinned || undefined, includeArchived, limit };
  const list = useResource(JSON.stringify([scope, filter]), () => searchVault(api, scope, filter), revision);
  const entries = list.data ?? [];
  const shared = entries.filter(entry => !entry.projectId).length;
  const atLimit = shared === limit || entries.length - shared === limit;
  const { run, busy, error } = useAction();
  const close = () => show(undefined);
  const global = scope === 'global';
  const policy = !project ? '未选择项目' : project.memoryEnabled === false ? '已关闭' : '已启用';
  return <div className="page stack vault">
    <PageHeader icon={BrainCircuit} title="长期记忆库" subtitle="用 SQLite FTS5 检索历史决策、项目事实与复盘经验">
      <button onClick={() => show('recall')}><FlaskConical/>召回演练</button>
      <button disabled={busy} onClick={() => run(async () => {
        const result = await api.backfillMemories({ projectId: scope === 'project' ? project?.id : undefined });
        notify('已回填 ' + result.tasksIndexed + ' 条任务记忆、' + result.briefingsIndexed + ' 条简报记忆');
        list.reload();
      })}>{busy ? <Loading text="回填中"/> : <><History/>一键回填历史</>}</button>
      <button className="primary" onClick={() => show('create')}><Plus/>新建记忆</button>
    </PageHeader>
    <Notice error={error}/>
    <HeroKpis items={[
      { label: '当前列表记忆', Icon: Database, value: list.data ? number(entries.length) : '—', unit: '条',
        note: '项目 ' + (entries.length - shared) + ' · 全局 ' + shared },
      { label: '置顶核心记忆', Icon: Pin, value: list.data ? number(entries.filter(hit => hit.pinned).length) : '—', unit: '条',
        note: '派单优先注入 · 归档后停用' },
      { label: '累计召回注入', Icon: Sparkles, value: list.data ? number(entries.reduce((n, hit) => n + hit.recallCount, 0)) : '—',
        unit: '次', note: '当前列表合计 · 不含演练' },
      { label: '当前项目记忆策略', Icon: ShieldCheck, value: policy, note: project ? '在项目管理中调整' : '仅查看全局记忆' },
    ]}/>
    <GuideCallout title="记忆的沉淀与召回" tips={[
      '任务、审阅和简报可自动沉淀。派单时只召回本项目与全局共享记忆，归档后保留记录并停止召回。',
      '一键回填历史将补录' + (scope === 'project' ? '当前项目' : '所有项目和全局') + '的缺失记忆，已有条目保持不变。',
    ]}/>
    <section className="panel vault-filters" aria-label="筛选记忆">
      <label className="command-input row"><Search/>
        <input type="search" aria-label="搜索记忆" value={query} onChange={e => search(e.target.value)}
          placeholder="搜索中文关键词、代码标识符、历史决策或复盘经验…"/>
      </label>
      <select aria-label="记忆范围" value={scope} onChange={e => setScope(e.target.value as Scope)}>
        {project && <><option value="both">当前项目 + 全局</option><option value="project">仅当前项目</option></>}
        <option value="global">仅全局记忆</option>
      </select>
      <select aria-label="筛选记忆类型" value={kind ?? ''} onChange={e => setKind(e.target.value as MemoryKind || undefined)}>
        <option value="">全部类型</option>{kindOptions}
      </select>
      <select aria-label="筛选所属部门" value={department ?? ''} onChange={e => setDepartment(e.target.value as DepartmentId || undefined)}>
        <option value="">全部部门</option>{departmentOptions}
      </select>
      <div className="row">
        <label className="row"><input type="checkbox" checked={pinned} onChange={e => setPinned(e.target.checked)}/>仅看置顶</label>
        <label className="row"><input type="checkbox" checked={includeArchived} onChange={e => setArchived(e.target.checked)}/>包含已归档</label>
      </div>
    </section>
    <Notice error={list.error} retry={list.reload}/>
    {list.loading && !list.data && <Loading text="正在读取记忆"/>}
    {list.data && (entries.length ? <div className="vault-grid">
      {entries.map(hit => <MemoryCard key={hit.id} hit={hit} selected={hit.id === selectedId && q === initialQuery}
        edit={() => show(hit)} reload={list.reload}/>)}
    </div> : <Empty icon={BrainCircuit} title="当前范围没有匹配的记忆">调整筛选条件、新建记忆或回填历史。</Empty>)}
    {atLimit && (limit < 200 ? <button onClick={() => setLimit(200)}>加载更多记忆</button>
      : <small>每个范围最多显示 200 条记忆，可输入关键词缩小范围。</small>)}
    {modal === 'recall' ? <RecallModal {...{ initialQuery: query, global, department, close }}/> :
      modal && <MemoryEditor entry={modal === 'create' ? undefined : modal} {...{ global, close, reload: list.reload }}/>}
  </div>;
}
