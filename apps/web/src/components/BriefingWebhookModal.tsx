import { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { BriefingWebhookConfigSchema, secretReference, type BriefingWebhookConfig } from '@agentdesk/shared';
import { useAction, useDesk, useResource } from '../lib/desk';
import { recordToRows, rowsToRecord } from '../lib/mcp';
import { Field, Loading, Modal, Notice } from './ui';

const names = { feishu: '飞书', telegram: 'Telegram', discord: 'Discord', generic: '自定义 HTTPS' };
const key = secretReference('WEBHOOK_KEY');
const examples = {
  feishu: 'https://open.feishu.cn/open-apis/bot/v2/hook/' + key,
  telegram: 'https://api.telegram.org/bot' + key + '/sendMessage',
  discord: 'https://discord.com/api/webhooks/123456789/' + key,
  generic: 'https://example.com/notify?key=' + key,
};

function Editor({ initial, close }: { initial?: BriefingWebhookConfig | null; close: () => void }) {
  const { api, notify } = useDesk();
  const [kind, select] = useState(initial?.kind ?? 'feishu');
  const [enabled, toggle] = useState(initial?.enabled ?? false);
  const [url, edit] = useState(initial?.url ?? '');
  const [chat, setChat] = useState(initial?.telegramChatId ?? '');
  const [rows, update] = useState(recordToRows(initial?.headers));
  const [status, setStatus] = useState('');
  const { error, run, busy } = useAction();
  const send = (test: boolean) => run(async () => {
    setStatus('');
    const data = BriefingWebhookConfigSchema.safeParse({
      kind, enabled: test || enabled, url: url.trim(), headers: rowsToRecord(rows, 'headers'),
      telegramChatId: kind === 'telegram' ? chat.trim() : undefined,
    });
    if (!data.success) throw new Error(data.error.issues[0]?.message ?? '请检查推送配置');
    if (test) {
      const result = await api.testWebhook(data.data);
      if (result.webhookStatus !== 'sent') throw new Error(result.webhookError ?? '测试推送未发送');
      setStatus('测试推送已发送，点击保存以应用设置。');
    } else {
      await api.saveWebhook(data.data);
      notify('推送设置已保存');
      close();
    }
  });
  return <Modal title="Webhook 推送设置" close={close} busy={busy}>
    <fieldset className="stack" disabled={busy}>
      <label className="row"><input type="checkbox" checked={enabled} onChange={e => toggle(e.target.checked)}/>启用简报推送</label>
      <Field label="推送渠道"><select value={kind} onChange={e => {
        select(e.target.value as typeof kind); edit(''); update([]); setChat(''); setStatus('');
      }}>
        {Object.entries(names).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></Field>
      <Field label="HTTPS 地址"><input type="url" autoComplete="off" value={url} placeholder={examples[kind]}
        onChange={e => edit(e.target.value)}/></Field>
      <button type="button" onClick={() => edit(examples[kind])}>填入 {key} 示例</button>
      <small>请在 daemon 主机设置环境变量 AGENTDESK_SECRET_WEBHOOK_KEY 并重启服务。地址路径密钥、查询值和敏感请求头只能填写
        <code>{' ${secret:NAME} '}</code>引用，禁止粘贴明文令牌。请核对接收地址。</small>
      {kind === 'telegram' && <Field label="Telegram 会话 ID"><input value={chat} onChange={e => setChat(e.target.value)}/></Field>}
      {rows.map((row, i) => <div className="row" key={i}>
        <input aria-label="请求头名称" placeholder="Authorization" value={row.key}
          onChange={e => update(rows.with(i, { ...row, key: e.target.value }))}/>
        <input aria-label="请求头值" placeholder={'Bearer ' + key} value={row.value}
          onChange={e => update(rows.with(i, { ...row, value: e.target.value }))}/>
        <button className="icon rose" aria-label="移除请求头" onClick={() => update(rows.filter((_, j) => j !== i))}><Trash2/></button>
      </div>)}
      <button onClick={() => update([...rows, { key: '', value: '' }])}><Plus/>添加请求头</button>
      <Notice error={error}/>
      {status && <p className="emerald" role="status">{status}</p>}
      <div className="row justify-end">
        <button onClick={() => send(true)}>发送测试推送</button>
        <button className="primary" onClick={() => send(false)}>保存设置</button>
      </div>
    </fieldset>
  </Modal>;
}

export function BriefingWebhookModal({ close }: { close: () => void }) {
  const { api } = useDesk();
  const resource = useResource('briefingWebhook', api.webhook);
  return resource.data !== undefined ? <Editor initial={resource.data} close={close}/> :
    <Modal title="Webhook 推送设置" close={close}>
      {resource.loading ? <Loading/> : <Notice error={resource.error} retry={resource.reload}/>}
    </Modal>;
}
