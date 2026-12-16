import { useMemo, useState } from 'react';
import { ChevronDown, FileJson, Globe2, Plus, ShieldCheck, Terminal, X } from 'lucide-react';
import {
  mcpSecretName, secretName, secretReference, type DiscoveredMcpServer, type McpServerConfig,
} from '@agentdesk/shared';
import { ApiError } from '../lib/api';
import { useAction, useDesk } from '../lib/desk';
import {
  deriveMcpIdFromCommand, deriveMcpIdFromUrl, formatCommandLine, parseMcpJsonSnippet, planMcpImports,
  recordToRows, rowsToRecord, splitCommandLine, validateMcp, type KeyValue, type McpPreset,
} from '../lib/mcp';
import { Field, Loading, Modal, Notice } from './ui';

const modes = [
  { id: 'streamable_http', label: '远程网址', Icon: Globe2 },
  { id: 'stdio', label: '本地命令', Icon: Terminal },
  { id: 'json', label: '粘贴 JSON', Icon: FileJson },
] as const;
type Mode = typeof modes[number]['id'];
interface Props {
  close: () => void;
  initialMode?: Mode;
  value?: McpServerConfig;
  preset?: McpPreset;
  discovered?: DiscoveredMcpServer[];
}

function KeyValueEditor({ kind, rows, change }: {
  kind: 'env' | 'headers'; rows: KeyValue[]; change: (rows: KeyValue[]) => void;
}) {
  const label = kind === 'env' ? '环境变量' : '请求头';
  function update(index: number, patch: Partial<KeyValue>) {
    change(rows.map((row, i) => i === index ? { ...row, ...patch } : row));
  }
  return <div className="mcp-kv stack">
    <div className="row justify-between"><span>{label}</span>
      <button type="button" className="ghost" onClick={() => change([...rows, { key: '', value: '' }])}>
        <Plus/>添加{label}
      </button>
    </div>
    {rows.map(({ key, value }, i) => {
      const name = mcpSecretName(key.trim()) || 'NAME';
      return <div key={i} className="mcp-fields">
        <input className="mono" aria-label={label + '键名 ' + (i + 1)} placeholder="Key" value={key}
          onChange={e => update(i, { key: e.target.value })}/>
        <input className="mono" aria-label={label + '值 ' + (i + 1)} placeholder="Value" value={value}
          onChange={e => update(i, { value: e.target.value })}/>
        <button type="button" className="mono" title="替换为密钥引用" aria-label={'插入密钥引用 ' + (i + 1)}
          onClick={() => update(i, { value: (/^bearer\s/i.test(value) ? 'Bearer ' : '') + secretReference(name) })}>
          {'${secret}'}
        </button>
        <button type="button" className="icon" aria-label={'移除' + label + ' ' + (i + 1)}
          onClick={() => change(rows.filter((_, index) => i !== index))}><X/></button>
      </div>;
    })}
    {!!rows.length && <small>{kind === 'env' ? '所有环境变量' : '敏感请求头'}请使用 <code>{secretReference('NAME')}</code>，
      启动时通过 AGENTDESK_SECRET_NAME 注入。</small>}
  </div>;
}

function previewCommand(input: string) {
  if (!input.trim()) return {};
  try { return { parsed: splitCommandLine(input) }; }
  catch (e) { return { error: e instanceof Error ? e.message : '命令格式有误' }; }
}

function previewJson(input: string) {
  if (!input.trim()) return { items: [] };
  try { return { items: parseMcpJsonSnippet(input) }; }
  catch (e) { return { items: [], error: e instanceof Error ? e.message : '配置格式有误' }; }
}

export function McpModal({ value, preset, initialMode, discovered, close }: Props) {
  const { assets, api, notify, library, state } = useDesk();
  const { busy, run, error } = useAction();
  const seed = value ?? preset?.config;
  const remote = seed?.transport === 'streamable_http' ? seed : undefined;
  const local = seed?.transport === 'stdio' ? seed : undefined;
  const [mode, setMode] = useState<Mode>(discovered ? 'json' : seed?.transport ?? initialMode ?? 'streamable_http');
  const [url, setUrl] = useState(remote?.url ?? '');
  const [line, setLine] = useState(local ? formatCommandLine(local) : '');
  const [ids, setIds] = useState<Partial<Record<Mode, string>>>(seed ? { [seed.transport]: seed.id } : {});
  const [headers, setHeaders] = useState(() => recordToRows(remote?.headers));
  const [env, setEnv] = useState(() => recordToRows(local?.env));
  const bearer = !value && headers.length === 1 && headers[0]?.key === 'Authorization'
    ? /^Bearer \$\{secret:(\w+)\}$/.exec(headers[0].value)?.[1] : undefined;
  const [auth, setAuth] = useState(bearer ? 'bearer' : headers.length ? 'custom' : 'none');
  const [variable, setVariable] = useState(bearer ?? '');
  const [snippet, setSnippet] = useState('');
  const [showError, setShowError] = useState(false);
  const [convert, setConvert] = useState(true);
  const [excluded, setExcluded] = useState(new Set<number>());
  const preview = useMemo(() => previewJson(snippet), [snippet]);
  const plan = useMemo(() => planMcpImports(discovered ?? preview.items, assets.mcps, excluded),
    [discovered, preview.items, assets.mcps, excluded]);
  const selected = plan.filter(item => item.selected);
  const duplicates = plan.filter(item => item.duplicate).map(item => item.config.id);
  const redactions = selected.flatMap(item => item.redactedSecrets);
  const stdio = mode === 'stdio';
  const importing = mode === 'json';
  const command = useMemo(() => previewCommand(line), [line]);
  const derived = stdio ? (command.parsed ? deriveMcpIdFromCommand(command.parsed.command, command.parsed.args) : '')
    : deriveMcpIdFromUrl(url);
  const id = (ids[mode] ?? derived).trim();
  const needsConversion = !discovered && !convert && redactions.length > 0;
  const title = discovered ? (state.health?.nodeId === 'oci-phoenix' ? '从云端主控导入 MCP' : '从本机导入 MCP')
    : value ? '编辑 MCP 服务器' : '连接到 MCP 服务器';

  function buildConfig(): McpServerConfig {
    if (!value && !/^[a-zA-Z0-9_-]{1,32}$/.test(id)) throw new Error('请在其他设置中填写 1–32 位字母、数字、下划线或短横线作为资产 ID');
    if (!value && assets.mcps.some(c => c.id.toLowerCase() === id.toLowerCase())) {
      throw new Error('资产 ID 已存在，请在其他设置中更改 ID 或编辑已连接的 MCP');
    }
    if (stdio) return validateMcp({ id, transport: 'stdio', ...splitCommandLine(line), env: rowsToRecord(env, 'env') });
    if (!/^https?:\/\//i.test(url.trim())) throw new Error('请确保网址以 https:// 或 http:// 开头');
    if (auth === 'bearer' && !secretName.test(variable)) throw new Error('请填写有效的密钥变量名，例如 GITHUB_TOKEN');
    const requestHeaders = auth === 'bearer' ? { Authorization: 'Bearer ' + secretReference(variable) }
      : auth === 'custom' ? rowsToRecord(headers, 'headers') : undefined;
    return validateMcp({ id, transport: 'streamable_http', url: url.trim(), headers: requestHeaders });
  }

  async function submit() {
    if (!importing) {
      const config = buildConfig();
      await api.saveAsset('mcps', config, !value);
      library.reload();
      notify((value ? '已保存 ' : '已连接 ') + config.id);
    } else {
      if (!selected.length || needsConversion) return;
      const skipped = [...duplicates];
      const failed: string[] = [];
      let saved = 0;
      for (const { config } of selected) {
        try {
          await api.saveAsset('mcps', validateMcp(config), true);
          saved++;
        } catch (e) {
          if (e instanceof ApiError && e.status === 409) skipped.push(config.id);
          else failed.push(config.id);
        }
      }
      library.reload();
      const summary = '已导入 ' + saved + ' 个 MCP' + (skipped.length ? '，跳过重复 ID ' + skipped.join('、') : '');
      if (failed.length) throw new Error(summary + '，导入失败 ' + failed.join('、') + '。请检查配置和连接后重试。');
      notify(summary);
    }
    close();
  }

  return <Modal title={title} busy={busy} close={close}>
    <form className="mcp-form stack" autoComplete="off" spellCheck={false} onChange={() => setShowError(false)} onSubmit={event => {
      event.preventDefault();
      setShowError(true);
      void run(submit);
    }}>
      <fieldset className="stack" disabled={busy}>
        {!value && !discovered && <div className="mcp-modes" role="group" aria-label="连接方式">
          {modes.map(({ id, label, Icon }) => <button key={id} type="button" aria-pressed={mode === id}
            onClick={() => { setMode(id); setShowError(false); }}><Icon/>{label}</button>)}
        </div>}
        {importing ? <>
          {discovered ? <p className="muted">来自运行 AgentDesk 的主机。请选择可信的配置，同名资产只导入一份。</p>
            : <Field label="MCP 配置 JSON">
              <textarea className="mono" rows={6} value={snippet} autoFocus
                placeholder={'{"mcpServers":{"docs":{"url":"https://example.com/mcp"}}}'}
                onChange={e => setSnippet(e.target.value)}/>
            </Field>}
          <Notice error={preview.error}/>
          {discovered && !plan.length && <p className="box">未在 Claude、Codex、Gemini 或 Antigravity 中发现可导入的 MCP。</p>}
          {!!plan.length && <div className="mcp-review" aria-live="polite">
            {plan.map(({ config, references, duplicate, selected }, index) =>
              <label key={index} className="row">
                {discovered && <input type="checkbox" checked={selected} disabled={duplicate}
                  onChange={e => {
                    const next = new Set(excluded);
                    if (e.target.checked) next.delete(index);
                    else next.add(index);
                    setExcluded(next);
                  }}/>}
                <span className="grow">
                  <span className="row flex-wrap"><b>{config.id}</b>
                    <small>{discovered?.[index]?.source ?? (config.transport === 'stdio' ? '本地命令' : '远程 HTTP')}</small>
                    {duplicate && <small className="amber">重复 ID，将跳过</small>}
                  </span>
                  <code>{config.transport === 'stdio' ? formatCommandLine(config) : config.url}</code>
                  {!!references.length && <small className="amber">需要注入 {references.join('、')}</small>}
                </span>
              </label>)}
          </div>}
          {!!redactions.length && <p className="mcp-warning" role="status">
            {discovered ? '已隐藏原始值。' : '检测到可能含明文密钥的字段。'}
            {needsConversion ? '请手动替换为密钥引用后再导入。' : '只保存引用。启动时请设置 AGENTDESK_SECRET_ 前缀的环境变量。'}
          </p>}
          {!discovered && <label className="row mcp-convert">
            <input type="checkbox" checked={convert} onChange={e => setConvert(e.target.checked)}/>
            <span>自动将疑似明文密钥转换为 {secretReference('NAME')} 占位符</span>
          </label>}
        </> : <>
          {preset?.hint && seed?.transport === mode && <p className="mcp-warning">{preset.hint}</p>}
          {stdio ? <Field label="启动命令">
            <input autoFocus required className="mono" placeholder="npx -y @playwright/mcp@latest"
              value={line} onChange={e => setLine(e.target.value)}/>
            {command.parsed && <small className="pill cyan mono">{command.parsed.command} · {command.parsed.args.length} 个参数</small>}
            {command.error && <small className="rose">{command.error}</small>}
          </Field> : <Field label="MCP 服务器网址">
            <input autoFocus type="url" required placeholder="https://your-app-link.com/mcp" value={url}
              onChange={e => setUrl(e.target.value)}/>
            <small>请确保网址以 https:// 或 http:// 开头</small>
          </Field>}
          <details key={mode} className="mcp-settings" open={!!value || (seed?.transport === mode && !!preset?.requiresSetup)}>
            <summary className="row"><ChevronDown/>其他设置{id && <small className="mono truncate">资产 ID · {id}</small>}</summary>
            <div className="stack">
              <Field label="资产 ID"><input readOnly={!!value} value={ids[mode] ?? derived} className="mono"
                onChange={e => setIds({ ...ids, [mode]: e.target.value })} placeholder="根据网址或命令自动生成"/></Field>
              {stdio ? <KeyValueEditor kind="env" rows={env} change={setEnv}/> : <>
                <Field label="认证方式"><select value={auth} onChange={e => setAuth(e.target.value)}>
                  <option value="none">无需认证</option>
                  <option value="bearer">Bearer Token（使用密钥引用）</option>
                  <option value="custom">自定义请求头</option>
                </select></Field>
                {auth === 'bearer' && <Field label="密钥变量名">
                  <input className="mono" value={variable} placeholder="GITHUB_TOKEN" onChange={e => setVariable(e.target.value)}/>
                  <small>启动时通过环境变量 <code>AGENTDESK_SECRET_{secretName.test(variable) ? variable : 'GITHUB_TOKEN'}</code> 注入</small>
                </Field>}
                {auth === 'custom' && <KeyValueEditor kind="headers" rows={headers} change={setHeaders}/>}
              </>}
            </div>
          </details>
        </>}
      </fieldset>
      {showError && <Notice error={error}/>}
      <small className="row mcp-trust"><ShieldCheck/>仅连接你信任的服务或命令。请使用密钥引用，避免粘贴真实密钥。</small>
      <div className="row justify-end">
        <button type="button" className="ghost" disabled={busy} onClick={close}>取消</button>
        <button type="submit" className="primary" disabled={busy || (importing && (!selected.length || needsConversion))}>
          {busy ? <Loading text="保存中"/> : importing ? '导入 ' + selected.length + ' 个 MCP' : value ? '保存更改' : '连接并保存'}
        </button>
      </div>
    </form>
  </Modal>;
}
