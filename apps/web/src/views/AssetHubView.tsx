import { useState, type ComponentProps } from 'react';
import {
  BookOpen, CodeXml, PenLine, BookOpenCheck, BookOpenText, Boxes, BrainCircuit, ChartNoAxesColumnIncreasing, Check, Cloud, Cpu, DatabaseZap,
  Download, FilePenLine, FolderOpen, Github, Globe2, Library, Network, NotebookText, PanelsTopLeft, Plus, Radar,
  Search, Terminal, Trash2, type LucideIcon,
} from 'lucide-react';
import {
  DEPARTMENT_PACKS, type DepartmentId, type McpServerConfig, RISK_LEVELS, RoleProfileSchema, RuleAssetSchema, type ProbeResult, type RoleProfile,
} from '@agentdesk/shared';
import type { Asset, NodeId, WritableGroup } from '../lib/api';
import { McpModal } from '../components/McpModal';
import { formatCommandLine, MCP_CATEGORIES, MCP_PRESETS, type McpPreset } from '../lib/mcp';
import { useAction, useDesk } from '../lib/desk';
import { Empty, Field, GuideCallout, HeroKpis, Loading, Meter, MetricTiles, Modal, Notice, number, PageHeader, Tabs } from '../components/ui';

const labels = { departments: '数字部门包', mcps: 'MCP Servers', rules: 'Rules / AGENTS.md', skills: 'Skills', profiles: '角色包 Profiles' };
type Group = keyof typeof labels;
const groups = Object.keys(labels) as Group[];
type EditorGroup = Exclude<WritableGroup, 'mcps'>;

function ProbeCards({ children }: { children: React.ReactNode }) {
  const { state, api, assets, library } = useDesk();
  const [node, setNode] = useState<NodeId>();
  const [results, setResults] = useState<Record<string, ProbeResult>>({});
  const { busy, run, error } = useAction();
  function probe(id?: string) {
    void run(async () => {
      const data = await api.probe(id, node);
      setResults(prev => ({ ...prev, ...data }));
    });
  }
  const providers = state.providers;
  const checked = providers.filter(p => results[p.id]);
  const available = checked.filter(p => results[p.id]?.available).length;
  return <>
    <PageHeader icon={Boxes} title="资产中心" subtitle="装备数字部门，管理模型接入、工具连接与项目规则">
      <button disabled={library.loading} onClick={library.reload}><Library/>刷新资产</button>
      <select aria-label="探测节点" disabled={busy} value={node ?? state.health?.nodeId ?? ''}
        onChange={event => { setNode(event.target.value as NodeId); setResults({}); }}>
        {state.nodes.map(n => <option value={n.id} key={n.id}>{n.id}{n.status === 'online' ? '' : ' · 离线'}</option>)}
      </select>
      <button disabled={busy || !providers.length} className="primary" onClick={() => probe()}>
        {busy ? <Loading text="探测中"/> : <><Radar/>一键探测</>}
      </button>
    </PageHeader>
    <HeroKpis items={[
      { label: '已接入 Provider', Icon: Cpu, value: providers.length, unit: '个',
        note: checked.length ? '已探测 ' + checked.length + ' 个 · ' + available + ' 个可用' : '尚未探测可用性' },
      { label: '已连接 MCP', Icon: Network, value: assets.mcps.length, unit: '个',
        note: '本地命令与远程 HTTP 连接' },
      { label: 'Rules & 角色包', Icon: Library, value: assets.rules.length + assets.profiles.length, unit: '项',
        note: assets.rules.length + ' 条规则 · ' + assets.profiles.length + ' 个角色包' },
    ]}/>
    {children}
    <GuideCallout title="模型探测与资产管理" tips={[
      '点击「一键探测」检查所有 Provider，或在单张卡片中检查版本与执行路径。',
      '在资产库一键装备数字部门，或管理规则、Skills 和 MCP，再通过角色包为任务分配权限。',
    ]}/>
    <div className="row"><h2><Cpu/>Provider 探测</h2>
      <Meter label="探测进度" value={checked.length} total={providers.length}/>
      <small>已探测 {checked.length} / {providers.length}</small>
    </div>
    <Notice error={error}/>
    <div className="probe-grid">{state.providers.map(provider => {
      const result = results[provider.id];
      return <article className="panel entity" key={provider.id}>
        <div className="row">
          <span className="icon-badge">{provider.displayName.slice(0, 1).toUpperCase()}</span>
          <div className="grow"><h3>{provider.displayName}</h3><small>{provider.id}</small></div>
          <span className={'pill ' + (!result ? 'muted' : result.available ? 'emerald' : 'rose')}>
            <i className="dot"/>{!result ? '尚未探测' : result.available ? '可用' : '不可用'}
          </span>
        </div>
        <MetricTiles items={[['层级', provider.tier], ['传输', provider.acp.transport], ['计费', provider.defaults.billingMode]]}/>
        {result && <details><summary>探测详情</summary>
          <pre>{[result.version, result.executablePath, result.diagnostic].filter(Boolean).join('\n') || '无额外信息'}</pre>
        </details>}
        <div className="entity-actions">
          <button className="ghost" aria-label={'探测 ' + provider.id} disabled={busy}
            onClick={() => probe(provider.id)}><Radar/>{result ? '重新探测' : '快速探测'}</button>
        </div>
      </article>;
    })}</div>
  </>;
}

function ProfileFields({ profile }: { profile?: RoleProfile }) {
  const { assets } = useDesk();
  const choices = [
    ['ruleIds', 'rules'], ['skillIds', 'skills'], ['mcpServerIds', 'mcps'],
  ] as const;
  const defaults = { low: 'allow', medium: 'ask', high: 'deny' };
  return <>
    <div className="grid grid-cols-3 gap-3">{RISK_LEVELS.map(level =>
      <Field key={level} label={level}><select name={level} defaultValue={profile?.permissionPolicy[level] ?? defaults[level]}>
        <option value="allow">允许</option><option value="ask">询问</option><option value="deny">拒绝</option>
      </select></Field>)}</div>
    {choices.map(([field, group]) => {
      const ids = Array.from(new Set([...assets[group].map(item => item.id), ...(profile?.[field] ?? [])]));
      return <div className="stack" key={field}>
        <small>{labels[group]}</small>
        <div className="row flex-wrap">{ids.length ? ids.map(id => <label className="pill" key={id}>
          <input type="checkbox" name={field} value={id} defaultChecked={profile?.[field].includes(id)}/>{id}
        </label>) : '暂无可选资产'}</div>
      </div>;
    })}
  </>;
}

function AssetEditor({ group, value, close }: { group: EditorGroup; value?: Asset<EditorGroup>; close: () => void }) {
  const { api, assets, library, notify } = useDesk();
  const { busy, error, run } = useAction();
  async function submit(data: FormData) {
    const get = (key: string) => String(data.get(key) ?? '').trim();
    const id = get('id');
    const name = get('name');
    if (!value && assets[group].some(asset => asset.id === id)) throw new Error('该 ID 已存在，请使用编辑功能');
    const parsed = group === 'rules' ? RuleAssetSchema.safeParse({ id, name, content: data.get('content') }) :
      RoleProfileSchema.safeParse({
        id, name, ruleIds: data.getAll('ruleIds'), skillIds: data.getAll('skillIds'), mcpServerIds: data.getAll('mcpServerIds'),
        permissionPolicy: { low: get('low'), medium: get('medium'), high: get('high') },
      });
    if (!parsed.success) throw new Error('请检查字段 · ' + parsed.error.issues.map(i => i.path.join('.')).join(', '));
    await api.saveAsset(group, parsed.data, !value);
    library.reload();
    notify('已保存 ' + id);
    close();
  }
  return <Modal title={(value ? '编辑 ' : '新建 ') + labels[group]} close={close} busy={busy}>
    <form className="stack asset-editor" onSubmit={e => {
      e.preventDefault();
      const data = new FormData(e.currentTarget);
      void run(() => submit(data));
    }}>
      <div className="pair">
        <Field label="资产 ID"><input name="id" className="mono" placeholder="例如：ds-rule-01" required defaultValue={value?.id} readOnly={!!value}/></Field>
        <Field label="显示名称"><input required name="name" placeholder="例如：DeepSeek 研发规范" defaultValue={value?.name}/></Field>
      </div>
      {group === 'rules' && <Field label="规则正文 · Markdown（派单时自动编译至工作区 AGENTS.md / CLAUDE.md）">
        <textarea name="content" required rows={14} className="mono"
          placeholder="# 角色与交付规范&#10;- 请在此输入 Markdown 规则内容…"
          defaultValue={value && 'content' in value ? value.content : ''}/>
      </Field>}
      {group === 'profiles' && <ProfileFields profile={value && 'permissionPolicy' in value ? value : undefined}/>}
      <Notice error={error}/>
      <div className="row justify-end asset-editor-footer">
        <button type="button" disabled={busy} onClick={close}>取消</button>
        <button className="primary" disabled={busy}>{busy ? <Loading text="保存中"/> : '保存资产'}</button>
      </div>
    </form>
  </Modal>;
}

const presetIcons: Record<string, LucideIcon> = {
  context7: BookOpenText, deepwiki: BookOpenCheck, github: Github, notion: NotebookText,
  linear: ChartNoAxesColumnIncreasing, 'cloudflare-docs': Cloud, supabase: DatabaseZap,
  playwright: PanelsTopLeft, 'sequential-thinking': BrainCircuit, memory: Network, filesystem: FolderOpen,
};

function summary(config: McpServerConfig) {
  return config.transport === 'stdio' ? formatCommandLine(config) : config.url;
}

export function McpServers() {
  const { api, assets, library, notify, state } = useDesk();
  const { busy, run, error } = useAction();
  const [modal, open] = useState<Omit<ComponentProps<typeof McpModal>, 'close'>>();
  const [query, search] = useState('');
  const [discovering, setDiscovering] = useState(false);
  const [category, filter] = useState('全部');
  const disabled = busy || library.loading || !!library.error;
  const installed = new Map(assets.mcps.map(config => [config.id.toLowerCase(), config]));
  const matches = (...words: string[]) => words.join(' ').toLowerCase().includes(query.trim().toLowerCase());
  const presets = MCP_PRESETS.filter(preset => (category === '全部' || category === preset.category)
    && matches(preset.name, preset.id, preset.category, preset.description, summary(preset.config)));
  const connected = assets.mcps.filter(config => matches(config.id, summary(config),
    MCP_PRESETS.find(item => item.id === config.id.toLowerCase())?.name ?? ''));

  function connect(preset: McpPreset) {
    const existing = installed.get(preset.id);
    if (existing) return open({ value: existing });
    if (preset.requiresSetup) return open({ preset });
    void run(async () => {
      try {
        await api.saveAsset('mcps', preset.config, true);
        notify('已连接 ' + preset.name);
      } finally { library.reload(); }
    });
  }

  function remove(id: string) {
    if (confirm('确认删除 MCP「' + id + '」？引用它的角色包可能需要更新。')) void run(async () => {
      await api.deleteAsset('mcps', id);
      library.reload();
      notify('已删除 ' + id);
    });
  }

  return <div className="mcp-hub stack">
    <div className="row mcp-toolbar">
      <label className="mcp-search"><Search/>
        <input type="search" aria-label="搜索 MCP" placeholder="搜索已添加或精选 MCP…" value={query}
          onChange={e => search(e.target.value)}/>
      </label>
      <button disabled={disabled} onClick={() => void run(async () => {
        setDiscovering(true);
        try { open(await api.discoverMcps()); }
        finally { setDiscovering(false); }
      })}>
        {discovering ? <Loading text="正在查找"/> : <><Download/>{state.health?.nodeId === 'oci-phoenix' ? '从云端主控导入' : '从本机导入'}</>}</button>
      <button className="primary" disabled={disabled} onClick={() => open({})}><Plus/>连接自定义 MCP</button>
    </div>
    <Notice error={library.error ?? error} retry={library.error ? library.reload : undefined}/>
    <section className="stack">
      <h2>已连接的 MCP <span className="count">{connected.length}</span></h2>
      {library.loading && !assets.mcps.length ? <Loading/> : !connected.length ?
        <p className="mcp-empty muted">{query.trim() ? '没有匹配的已连接 MCP' : '暂无连接，可以从下方精选列表添加 MCP。'}</p> :
        <div className="mcp-connected">{connected.map(config => {
          const remote = config.transport === 'streamable_http';
          return <div className="row" key={config.id}>
            <div className="grow">
              <div className="row flex-wrap"><h3>{config.id}</h3>
                <span className={'pill ' + (remote ? 'cyan' : 'violet')}>{remote ? <><Globe2/>远程 HTTP</> : <><Terminal/>本地命令</>}</span>
              </div>
              <code className="truncate" title={summary(config)}>{summary(config)}</code>
            </div>
            <button className="icon" title="编辑" aria-label={'编辑 ' + config.id} disabled={disabled}
              onClick={() => open({ value: config })}><FilePenLine/></button>
            <button className="icon rose" title="删除" aria-label={'删除 ' + config.id} disabled={disabled}
              onClick={() => remove(config.id)}><Trash2/></button>
          </div>;
        })}</div>}
    </section>
    <section className="stack">
      <div className="row flex-wrap justify-between">
        <h2>精选常用 MCP <small>点 + 一键连接</small></h2>
        <div className="row mcp-categories" role="group" aria-label="MCP 分类">
          {['全部', ...MCP_CATEGORIES].map(name => <button key={name} aria-pressed={category === name}
            onClick={() => filter(name)}>{name}</button>)}
        </div>
      </div>
      <div className="mcp-grid">
        {presets.map(preset => {
          const Icon = presetIcons[preset.id] ?? Boxes;
          const added = installed.has(preset.id);
          const action = added ? '编辑' : preset.requiresSetup ? '配置' : '一键连接';
          return <button key={preset.id} className="mcp-card" data-id={preset.id} disabled={disabled}
            aria-label={action + ' ' + preset.name} title={preset.hint ?? summary(preset.config)} onClick={() => connect(preset)}>
            <span className="row"><span className="mcp-logo"><Icon/></span><strong>{preset.name}</strong>
              {added ? <span className="pill emerald"><Check/>已连接</span> : <span className="mcp-add"><Plus/></span>}
            </span>
            <span className="mcp-description">{preset.description}</span>
            <span className="row mcp-meta">{preset.config.transport === 'stdio' ? <><Terminal/>本地命令</> : <><Globe2/>远程 HTTP</>}
              {!added && preset.requiresSetup && <span className="amber">{preset.id === 'github' ? '需配置密钥' : '需指定目录'}</span>}
            </span>
          </button>;
        })}
      </div>
      {!presets.length && <p className="muted">没有匹配的精选 MCP，请尝试其他关键词或分类。</p>}
    </section>
    {modal && <McpModal {...modal} close={() => open(undefined)}/>}
  </div>;
}

type Register = (department: DepartmentId) => void;

export function DepartmentPacks({ register }: { register?: Register }) {
  const { api, assets, library, notify } = useDesk();
  const { busy, run, error } = useAction();
  const badges = { software: CodeXml, intelligence: Radar, learning: BookOpen, content: PenLine, operations: Boxes, admin: Library };
  return <>
    <Notice error={library.error ?? error} retry={library.reload}/>
    <div className="pack-grid">
      {DEPARTMENT_PACKS.map(pack => {
        const installed = assets.profiles.some(profile => profile.id === pack.profile.id);
        const Icon = badges[pack.id];
        return <article className="pack" key={pack.id} data-department={pack.id}>
          <div className="row flex-wrap"><span className="dept-icon"><Icon/></span><h2>{pack.name}</h2>
            <span className={'pill ' + (pack.priority === 'P0' ? 'cyan' : 'muted')}>{pack.pipelineCode} {pack.pipelineName} · {pack.priority}</span>
            <span className={'ml-auto pill ' + (installed ? 'emerald' : 'muted')}><i className="dot"/>{installed ? '已装备' : '未装备'}</span>
          </div>
          <p>{pack.summary}</p>
          <div className="row flex-wrap">
            <span className="pill">{pack.recommendedWorkspaceMode === 'git_worktree' ? 'Git Worktree' : '知识库/产出物模式'}</span>
            <span className="pill">{pack.rule.name}</span>
          </div>
          <div className="row flex-wrap"><small>默认 MCP</small>
            {pack.mcpIds.length ? pack.mcpIds.map(id => <code key={id}>{id}</code>) : <small>无</small>}
          </div>
          {pack.optionalMcpIds.length > 0 && <div className="row flex-wrap"><small>按需可选 MCP</small>
            {pack.optionalMcpIds.map(id => <span className="pill muted" key={id}>{id}</span>)}
          </div>}
          <div className="row flex-wrap mt-auto">
            <button className={installed ? '' : 'primary'} disabled={busy || library.loading || !!library.error}
              onClick={() => run(async () => {
                try {
                  await api.installDepartment(pack.id);
                  notify(pack.name + '已装备，派单时可选择场景模板');
                } finally { library.reload(); }
              })}>{installed ? <><Check/>补齐缺失资产</> : <><Download/>一键装备部门</>}</button>
            <button className={installed ? 'primary' : ''} disabled={!register} onClick={() => register?.(pack.id)}>
              <Plus/>新建该部门工作区</button>
          </div>
        </article>;
      })}
    </div>
  </>;
}

export function AssetHubView({ initialGroup = 'departments', register }: { initialGroup?: Group; register?: Register }) {
  const { api, assets, library, notify } = useDesk();
  const [group, select] = useState<Group>(initialGroup);
  const [editor, edit] = useState<{ group: EditorGroup; value?: Asset<EditorGroup> }>();
  const { busy, run, error } = useAction();
  function remove(group: EditorGroup, id: string) {
    if (confirm('确认删除资产「' + id + '」？引用它的角色包可能需要更新。')) void run(async () => {
      await api.deleteAsset(group, id);
      library.reload();
      notify('已删除 ' + id);
    });
  }
  return <div className="page stack">
    <ProbeCards>
    <div className="row justify-between mt-3"><h2><Library/>资产库</h2>
      {group !== 'skills' && group !== 'mcps' && <button disabled={library.loading || !!library.error}
        onClick={() => edit({ group: group === 'departments' ? 'rules' : group })}>
        <Plus/>新建资产</button>}</div>
    <section className="panel">
      <Tabs tabs={groups.map(g => labels[g])} current={labels[group]} onChange={tab => select(groups.find(g => labels[g] === tab)!)}/>
      {group === 'departments' ? <DepartmentPacks register={register}/> : group === 'mcps' ? <McpServers/> : <>
        <Notice error={library.error ?? error} retry={library.reload}/>
        {library.loading && <div className="p-4"><Loading/></div>}
        {group === 'skills' && <p className="p-4 muted">Skills 由 daemon 读取。请在全局资产目录的 skills 子目录中维护 SKILL.md。</p>}
        {!assets[group].length && !library.loading && <Empty icon={Boxes} title={'暂无 ' + labels[group]}/>}
        {assets[group].map(asset => {
          const isRule = 'content' in asset;
          const isSkill = 'sourceDir' in asset;
          const preview = isRule
            ? asset.content.replace(/\s+/g, ' ').trim()
            : isSkill
            ? asset.sourceDir
            : [
              asset.ruleIds.length ? '规则 ' + asset.ruleIds.join(', ') : '',
              asset.mcpServerIds.length ? 'MCP ' + asset.mcpServerIds.join(', ') : '',
              asset.skillIds.length ? 'Skills ' + asset.skillIds.join(', ') : '',
            ].filter(Boolean).join('　·　') || '未绑定额外规则、MCP 或 Skills';
          return <div className="asset-row" key={asset.id}>
            <div className="asset-main">
              <div className="row flex-wrap asset-title">
                <h3>{asset.name}</h3>
                <code className="pill muted">{asset.id}</code>
                {isRule && <span className="pill">{asset.content.trim().split(/\r?\n/).length} 行 · {number(asset.content.length)} 字</span>}
                {!isRule && !isSkill && RISK_LEVELS.map(level =>
                  <span className="pill" key={level}>{level} → {asset.permissionPolicy[level]}</span>)}
              </div>
              <p className="asset-preview">{preview}</p>
            </div>
            {group !== 'skills' && !isSkill && <div className="asset-actions">
              <button type="button" disabled={busy} onClick={() => edit({ group, value: asset })}><FilePenLine/>编辑</button>
              <button type="button" disabled={busy} className="danger" onClick={() => remove(group, asset.id)}><Trash2/>删除</button>
            </div>}
          </div>;
        })}
      </>}
    </section>
    </ProbeCards>
    {editor && <AssetEditor {...editor} close={() => edit(undefined)}/>}
  </div>;
}
