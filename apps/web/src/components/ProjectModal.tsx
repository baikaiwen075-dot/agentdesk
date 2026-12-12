import { useState } from 'react';
import { FolderGit2, LockKeyhole, Trash2 } from 'lucide-react';
import type { DataPolicy } from '@agentdesk/shared';
import { useAction, useDesk } from '../lib/desk';
import { Field, Loading, Modal, Notice } from './ui';

export function ProjectModal({ close }: { close: () => void }) {
  const { api, refresh, dispatch, notify, project } = useDesk();
  const { run, busy, error } = useAction();
  const [policy, setPolicy] = useState<DataPolicy>('private');
  const [deleting, setDeleting] = useState(false);

  return <Modal title="项目管理" close={close} busy={busy}>
    {project && <div className="box mb-5">
      <div className="row"><FolderGit2 className="cyan"/><b className="grow truncate">{project.name}</b>
        <span className="pill">{project.dataPolicy}</span>
        <button className="icon rose" aria-label="删除项目记录" onClick={() => setDeleting(!deleting)} disabled={busy}><Trash2/></button>
      </div>
      <code className="muted">{project.repoPath}</code>
      {deleting && <div className="stack mt-3">
        <p className="rose">将永久删除这个项目及其计划、任务、审批和用量记录。仓库和 Worktree 文件会保留。</p>
        <div className="row justify-end">
          <button onClick={() => setDeleting(false)} disabled={busy}>取消</button>
          <button className="danger" disabled={busy} onClick={() => run(async () => {
            await api.deleteProject(project.id);
            await refresh();
            notify('已删除项目记录');
            close();
          })}>确认删除记录</button>
        </div>
      </div>}
    </div>}
    {!deleting && <form className="stack" onSubmit={e => {
      e.preventDefault();
      const data = new FormData(e.currentTarget);
      const field = (key: string) => String(data.get(key) ?? '').trim();
      void run(async () => {
        const created = await api.createProject({
          name: field('name'), repoPath: field('repo'), dataPolicy: policy,
          defaultBranch: field('branch'), worktreeRoot: field('root') || undefined,
        });
        dispatch({ type: 'project', id: created.id });
        await refresh();
        notify('已注册 ' + created.name);
        close();
      });
    }}>
      <h3>注册本地 Git 仓库</h3>
      <Field label="项目名称"><input name="name" placeholder="我的项目" required/></Field>
      <Field label="仓库绝对路径 · daemon 所在主机"><input className="mono" name="repo" placeholder="D:\Code\my-project" required/></Field>
      <div className="pair">
        <Field label="默认分支"><input name="branch" className="mono" defaultValue="main" required/></Field>
        <Field label="Worktree 根目录（可选）"><input name="root" className="mono" placeholder="D:\ad-wt"/></Field>
      </div>
      <Field label="数据策略"><select value={policy} onChange={e => setPolicy(e.target.value as DataPolicy)}>
        <option value="private">私有 · private</option><option value="training_allowed">允许训练 · training_allowed</option>
      </select></Field>
      <p className="row muted"><LockKeyhole/>{policy === 'private' ? '只允许派发给私有 Provider 与账号' : '允许使用可能将数据用于训练的服务'}</p>
      <button className="primary" disabled={busy}>{busy ? <Loading text="注册中"/> : '注册项目'}</button>
    </form>}
    <Notice error={error}/>
  </Modal>;
}
