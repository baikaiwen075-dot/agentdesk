import { useState } from 'react';
import { Send } from 'lucide-react';
import {
  BriefingWebhookConfigSchema, SaveTelegramConfigSchema, secretReference, TestTelegramConfigSchema,
  type TelegramConfig,
} from '@agentdesk/shared';
import { useAction, useDesk, useResource } from '../lib/desk';
import { Field, Loading, Modal, Notice } from './ui';

function TelegramEditor({ initial, close }: { initial: TelegramConfig; close: () => void }) {
  const { api, notify } = useDesk();
  const [enabled, toggle] = useState(initial.enabled);
  const [chatId, setChatId] = useState(initial.chatId);
  const [botToken, setBotToken] = useState('');
  const [status, setStatus] = useState('');
  const { error, run, busy } = useAction();

  // Optional collapsed fallback for Feishu / Discord / custom HTTPS users.
  const [advKind, setAdvKind] = useState<'feishu' | 'discord' | 'generic'>('feishu');
  const [advUrl, setAdvUrl] = useState('');

  const submitTelegram = (test: boolean) => run(async () => {
    setStatus('');
    const token = botToken.trim() || undefined;
    if (test) {
      const parsed = TestTelegramConfigSchema.safeParse({ chatId: chatId.trim(), ...(token && { botToken: token }) });
      if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? '请检查 Telegram Chat ID 和 Bot Token');
      const result = await api.testTelegram(parsed.data);
      if (result.webhookStatus !== 'sent') throw new Error(result.webhookError ?? 'Telegram 测试推送失败');
      setStatus('测试消息已成功发送到你的 Telegram，点击「保存设置」即可生效。');
    } else {
      const parsed = SaveTelegramConfigSchema.safeParse({
        enabled, chatId: chatId.trim(), ...(token && { botToken: token }),
      });
      if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? '请检查 Telegram 推送配置');
      await api.saveTelegram(parsed.data);
      notify('Telegram 推送设置已保存');
      close();
    }
  });

  const saveAdvanced = () => run(async () => {
    setStatus('');
    const parsed = BriefingWebhookConfigSchema.safeParse({ enabled: true, kind: advKind, url: advUrl.trim() });
    if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? '请检查 HTTPS 地址格式');
    await api.saveWebhook(parsed.data);
    notify('自定义推送渠道已保存');
    close();
  });

  return <Modal title="Telegram 机器人推送设置" close={close} busy={busy}>
    <fieldset className="stack" disabled={busy}>
      <label className="row">
        <input type="checkbox" checked={enabled} onChange={e => toggle(e.target.checked)}/>
        启用 Telegram 自动推送（支持定时简报与自动化产线任务结果）
      </label>
      <Field label="Telegram Bot Token">
        <input
          type="password"
          autoComplete="off"
          className="mono"
          value={botToken}
          placeholder={initial.hasBotToken
            ? '已安全保存在云端主机（留空保持不变，输入新值可更新）'
            : '粘贴 @BotFather 提供的 Token，如 123456789:ABC-DEF...'}
          onChange={e => setBotToken(e.target.value)}
        />
      </Field>
      <small>Bot Token 仅保存在主控主机本地受限权限文件（<code>0600</code>），不会明文回传浏览器或写入数据库。</small>
      <Field label="Telegram Chat ID（私聊 / 群组 / 频道 ID）">
        <input
          className="mono"
          value={chatId}
          placeholder="例如 123456789 或 -1001234567890"
          onChange={e => setChatId(e.target.value)}
        />
      </Field>
      <small>在 Telegram 先向你的 Bot 发送一条 <code>/start</code>，再通过 <code>@userinfobot</code> 获取你的数字 Chat ID。</small>
      <Notice error={error}/>
      {status && <p className="emerald" role="status">{status}</p>}
      <div className="row justify-end">
        <button type="button" onClick={() => submitTelegram(true)}><Send/>发送 Telegram 测试消息</button>
        <button type="button" className="primary" onClick={() => submitTelegram(false)}>保存 Telegram 设置</button>
      </div>
      <details className="fallback">
        <summary>高级选项：改用飞书 / Discord / 自定义 HTTPS Webhook</summary>
        <div className="stack mt-3">
          <Field label="渠道类型"><select value={advKind} onChange={e => setAdvKind(e.target.value as typeof advKind)}>
            <option value="feishu">飞书机器人</option>
            <option value="discord">Discord Webhook</option>
            <option value="generic">自定义 HTTPS</option>
          </select></Field>
          <Field label="HTTPS 地址（密钥使用 ${secret:NAME} 占位）">
            <input type="url" value={advUrl} placeholder={'https://open.feishu.cn/open-apis/bot/v2/hook/' + secretReference('WEBHOOK_KEY')}
              onChange={e => setAdvUrl(e.target.value)}/>
          </Field>
          <button type="button" onClick={saveAdvanced}>保存自定义 Webhook</button>
        </div>
      </details>
    </fieldset>
  </Modal>;
}

export function BriefingWebhookModal({ close }: { close: () => void }) {
  const { api } = useDesk();
  const resource = useResource('briefingTelegram', api.telegram);
  return resource.data !== undefined ? <TelegramEditor initial={resource.data} close={close}/> :
    <Modal title="Telegram 机器人推送设置" close={close}>
      {resource.loading ? <Loading/> : <Notice error={resource.error} retry={resource.reload}/>}
    </Modal>;
}
