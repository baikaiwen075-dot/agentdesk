import { useState } from 'react';
import { Boxes, Cpu, FilePenLine, Library, Plus, Radar, Trash2 } from 'lucide-react';
import {
  McpServerConfigSchema, RISK_LEVELS, RoleProfileSchema, RuleAssetSchema, type ProbeResult, type RoleProfile,
} from '@agentdesk/shared';
import type { Asset, Assets, WritableGroup } from '../lib/api';
import { useAction, useDesk } from '../lib/desk';
import { Empty, Field, Loading, Modal, Notice, Tabs } from '../components/ui';

const labels = { rules: 'Rules / AGENTS.md', skills: 'Skills', mcps: 'MCP Servers', profiles: '角色包 Profiles' };
const groups = Object.keys(labels) as (keyof Assets)[];
const secret = '${secret:NAME}';
const title = (asset: Asset) => 'name' in asset ? asset.name : asset.id;

function ProbeCards() {
  const { state, api } = useDesk();
  const [results, setResults] = useState<Record<string, ProbeResult>>({});
  const { busy, run, error } = useAction();
  function probe(id?: string) {
    void run(async () => {
      const data = await api.probe(id);
      setResults(prev => ({ ...prev, ...data }));
    });
  }
  return <>
    <div className="row justify-between"><h1><Cpu/>Provider 探测</h1>
      <button disabled={busy || !state.providers.length} className="primary" onClick={() => probe()}>
        {busy ? <Loading text="探测中"/> : <><Radar/>一键探测</>}
      </button>
    </div>
    <Notice error={error}/>
    <div className="probe-grid">{state.providers.map(provider => {
      const result = results[provider.id];
      return <article className="panel p-4 stack" key={provider.id}>
        <div className="row"><b>{provider.displayName}</b>
          <button className="icon ml-auto" aria-label={'探测 ' + provider.id} disabled={busy}
            onClick={() => probe(provider.id)}><Radar/></button></div>
        <small className="mono">{provider.tier} · {provider.acp.transport} · {provider.defaults.billingMode}</small>
        <span className={'row ' + (!result ? 'muted' : result.available ? 'emerald' : 'rose')}>
          <i className="dot"/>{!result ? '尚未探测' : result.available ? '可用' : '不可用'}
        </span>
        {result && <details><summary>探测详情</summary>
          <pre>{[result.version, result.executablePath, result.diagnostic].filter(Boolean).join('\n') || '无额外信息'}</pre>
        </details>}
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

function AssetEditor({ group, value, close }: { group: WritableGroup; value?: Asset; close: () => void }) {
  const { api, assets, library, notify } = useDesk();
  const { busy, error, run } = useAction();
  const mcp = value && 'transport' in value ? value : undefined;
  const [transport, setTransport] = useState(mcp?.transport ?? 'stdio');
  async function submit(data: FormData) {
    const get = (key: string) => String(data.get(key) ?? '').trim();
    const id = get('id');
    const name = get('name');
    if (!value && assets[group].some(asset => asset.id === id)) throw new Error('该 ID 已存在，请使用编辑功能');
    function json(field: string, fallback: string) {
      try { return JSON.parse(get(field) || fallback) as unknown; }
      catch { throw new Error(field + ' 需要有效的 JSON'); }
    }
    const parsed = group === 'rules' ? RuleAssetSchema.safeParse({ id, name, content: data.get('content') }) :
      group === 'profiles' ? RoleProfileSchema.safeParse({
        id, name, ruleIds: data.getAll('ruleIds'), skillIds: data.getAll('skillIds'), mcpServerIds: data.getAll('mcpServerIds'),
        permissionPolicy: { low: get('low'), medium: get('medium'), high: get('high') },
      }) : McpServerConfigSchema.safeParse(transport === 'stdio' ? {
        id, transport, command: get('command'), args: json('args', '[]'), env: json('env', '{}'),
      } : { id, transport, url: get('url'), headers: json('headers', '{}') });
    if (!parsed.success) throw new Error('请检查字段 · ' + parsed.error.issues.map(i => i.path.join('.')).join(', '));
    await api.saveAsset(group, parsed.data);
    library.reload();
    notify('已保存 ' + id);
    close();
  }
  return <Modal title={(value ? '编辑 ' : '新建 ') + labels[group]} close={close} busy={busy}>
    <form className="stack" onSubmit={e => {
      e.preventDefault();
      const data = new FormData(e.currentTarget);
      void run(() => submit(data));
    }}>
      <Field label="资产 ID"><input name="id" className="mono" required defaultValue={value?.id} readOnly={!!value}/></Field>
      {group !== 'mcps' && <Field label="名称"><input required name="name" defaultValue={value && title(value)}/></Field>}
      {group === 'rules' && <Field label="规则正文 · Markdown"><textarea name="content" required rows={10} className="mono"
        defaultValue={value && 'content' in value ? value.content : ''}/></Field>}
      {group === 'profiles' && <ProfileFields profile={value && 'permissionPolicy' in value ? value : undefined}/>}
      {group === 'mcps' && <>
        <Field label="传输方式"><select value={transport} onChange={e => setTransport(e.target.value as typeof transport)}>
          <option value="stdio">stdio</option><option value="streamable_http">streamable_http</option>
        </select></Field>
        {transport === 'stdio' ? <div className="stack" key="stdio">
          <Field label="可执行文件"><input className="mono" required name="command" defaultValue={mcp?.transport === 'stdio' ? mcp.command : ''}/></Field>
          <Field label="参数 · JSON 数组"><textarea className="mono" name="args"
            defaultValue={JSON.stringify(mcp?.transport === 'stdio' ? mcp.args : [])}/></Field>
          <Field label="环境变量 · JSON 对象"><textarea className="mono" name="env" rows={4}
            defaultValue={JSON.stringify(mcp?.transport === 'stdio' ? mcp.env : {}, null, 2)}/></Field>
        </div> : <div className="stack" key="http">
          <Field label="服务 URL"><input type="url" required name="url" placeholder="https://example.com/mcp"
            defaultValue={mcp?.transport === 'streamable_http' ? mcp.url : ''}/></Field>
          <Field label="请求头 · JSON 对象"><textarea className="mono" name="headers" rows={4}
            defaultValue={JSON.stringify(mcp?.transport === 'streamable_http' ? mcp.headers ?? {} : {}, null, 2)}/></Field>
        </div>}
        <p className="amber">在环境变量或请求头中使用 <code>{secret}</code> 引用密钥，请勿保存明文密钥。</p>
      </>}
      <Notice error={error}/>
      <button className="primary" disabled={busy}>{busy ? <Loading text="保存中"/> : '保存资产'}</button>
    </form>
  </Modal>;
}

export function AssetHubView() {
  const { api, assets, library, notify } = useDesk();
  const [group, select] = useState<keyof Assets>('rules');
  const [editor, edit] = useState<{ group: WritableGroup; value?: Asset }>();
  const { busy, run, error } = useAction();
  function remove(group: WritableGroup, id: string) {
    if (confirm('确认删除资产「' + id + '」？引用它的角色包可能需要更新。')) void run(async () => {
      await api.deleteAsset(group, id);
      library.reload();
      notify('已删除 ' + id);
    });
  }
  return <div className="page stack">
    <ProbeCards/>
    <div className="row justify-between mt-3"><h1><Library/>资产中心</h1>
      {group !== 'skills' && <button disabled={library.loading || !!library.error} onClick={() => edit({ group })}>
        <Plus/>新建资产</button>}</div>
    <section className="panel">
      <Tabs tabs={groups.map(g => labels[g])} current={labels[group]} onChange={tab => select(groups.find(g => labels[g] === tab)!)}/>
      <Notice error={library.error ?? error} retry={library.reload}/>
      {library.loading && <div className="p-4"><Loading/></div>}
      {group === 'skills' && <p className="p-4 muted">Skills 由 daemon 读取。请在全局资产目录的 skills 子目录中维护 SKILL.md。</p>}
      {!assets[group].length && !library.loading && <Empty icon={Boxes} title={'暂无 ' + labels[group]}/>}
      {assets[group].map(asset => <div className="asset-row row" key={asset.id}>
        <div className="grow min-w-0">
          <h3>{'name' in asset ? asset.name : asset.id}</h3><code className="muted">{asset.id}</code>
          <p className="truncate">{'content' in asset ? asset.content : 'sourceDir' in asset ? asset.sourceDir :
            'transport' in asset ? asset.transport + ' · ' + (asset.transport === 'stdio' ? asset.command : new URL(asset.url).origin) :
            RISK_LEVELS.map(level => level + ' → ' + asset.permissionPolicy[level]).join('　')}</p>
        </div>
        {group !== 'skills' && !('sourceDir' in asset) && <>
          <button disabled={busy} onClick={() => edit({ group, value: asset })}><FilePenLine/>编辑</button>
          <button disabled={busy} className="danger" onClick={() => remove(group, asset.id)}><Trash2/>删除</button>
        </>}
      </div>)}
    </section>
    {editor && <AssetEditor {...editor} close={() => edit(undefined)}/>}
  </div>;
}
