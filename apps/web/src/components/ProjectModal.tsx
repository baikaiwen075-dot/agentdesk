import { useEffect, useState } from 'react';
import { FolderGit2, FolderOpen, LockKeyhole, Save, Trash2 } from 'lucide-react';
import { DEPARTMENT_PACKS, peerNodeId, type DataPolicy, type DepartmentId, type RepositoryInspection, type WorkspaceMode } from '@agentdesk/shared';
import { useAction, useDesk, useResource } from '../lib/desk';
import type { AutomationOptions, NodeId } from '../lib/api';
import { AutomationFields, AutoReviewSelect, DepartmentSelect } from './TaskFields';
import { Field, Loading, Modal, Notice } from './ui';

export function RepositoryHint({ info }: { info: RepositoryInspection }) {
  if (!info.exists) return <span className="amber">⚠ 目录不存在，勾选自动初始化后将创建目录</span>;
  if (!info.isDirectory) return <span className="rose">✗ 路径指向文件，请选择目录</span>;
  if (!info.isRepo) return <span className="amber">⚠ 目录尚未初始化 Git，请选择独立目录或仓库根目录</span>;
  if (!info.hasCommits) return <span className="amber">⚠ Git 仓库尚无初始提交（分支 {info.currentBranch}）</span>;
  return <span className="emerald">✓ 已是有效 Git 仓库（{info.currentBranch ? '分支 ' + info.currentBranch : 'HEAD 已分离'}）</span>;
}

type Routing = { defaultNodeId?: NodeId; cloudRepoPath?: string };

export function projectSlug(name: string) {
  const slug = name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '');
  return Array.from(slug).slice(0, 60).join('') || 'workspace';
}

// The daemon stores a placeholder for a worker-only project without creating a checkout.
export async function windowsGitRegistration(name: string, path: string, branch?: string,
  inspect?: (path: string, node: NodeId) => Promise<RepositoryInspection>) {
  if (!/^[a-zA-Z]:[\\/]/.test(path)) throw new Error('请填写 Windows 本地仓库绝对路径');
  const info = await inspect?.(path, 'local-win');
  if (info && !info.hasCommits) throw new Error('请先在 local-win 准备已有提交的 Git 仓库');
  return {
    repoPath: '/var/lib/agentdesk/remote-repos/' + projectSlug(name), cloudRepoPath: path,
    defaultBranch: branch?.trim() || info?.currentBranch || 'main', initGit: false,
  };
}

function useWorkerRepository(workerNode: NodeId, repoPath?: string) {
  const { api } = useDesk();
  const path = repoPath?.trim() ?? '';
  const [checked, setChecked] = useState('');
  const key = checked && checked === path ? workerNode + ':' + checked : '';
  const result = useResource(key, () => api.inspectRepository(checked, workerNode));
  return { ...result, workerNode, path, inspect: () => key ? result.reload() : setChecked(path) };
}

function NodeSettings({ routing, change, folder, repo }: {
  routing: Routing; change: (routing: Routing) => void; folder: boolean; repo: ReturnType<typeof useWorkerRepository>;
}) {
  const { workerNode, path, inspect, error, loading, data } = repo;
  const windows = workerNode === 'local-win';
  const button = windows ? '检测本地仓库' : '检测云端仓库';
  return <>
    <Field label="默认执行节点"><select value={routing.defaultNodeId ?? ''}
      onChange={e => change({ ...routing, defaultNodeId: e.target.value as NodeId || undefined })}>
      <option value="">跟随控制端</option>
      <option value="local-win">local-win</option>
      <option value="oci-phoenix">oci-phoenix</option>
    </select></Field>
    {!folder && <>
      <div className="flex flex-wrap items-end gap-2">
        <div className="grow min-w-0">
          <Field label={windows ? 'Windows 本地仓库绝对路径 · local-win' : '云端仓库绝对路径 · oci-phoenix'}>
            <input className="mono" placeholder={windows ? 'D:\\Code\\my-project' : '/home/ubuntu/repo'}
              value={routing.cloudRepoPath ?? ''} onChange={e => change({ ...routing, cloudRepoPath: e.target.value })}/>
          </Field>
        </div>
        <button type="button" disabled={!path || loading} onClick={inspect}>{button}</button>
      </div>
      {error ? <Notice error={error}/> : loading ? <Loading text={'正在' + button}/> : data &&
        (data.hasCommits ? <RepositoryHint info={data}/> : <small className="amber">请先在 {workerNode} 准备已有提交的 Git 仓库。</small>)}
    </>}
    {routing.defaultNodeId === workerNode && <small>{workerNode} 会接收任务、角色资产和所需 MCP 密钥。
      {folder ? '仅回传任务产出物，主控资料目录不会上传。' : '合并只更新该节点的仓库。'}</small>}
  </>;
}

const recommended = (id?: DepartmentId) =>
  DEPARTMENT_PACKS.find(pack => pack.id === id)?.recommendedWorkspaceMode ?? 'git_worktree';

const memoryLabel = '启用长期记忆自动沉淀与派单召回（SQLite FTS5）';

export function ProjectModal({ close, initialDepartment }: { close: () => void; initialDepartment?: DepartmentId }) {
  const { api, refresh, dispatch, notify, project, state } = useDesk();
  const controlNode = state.health?.nodeId ?? 'local-win';
  const workerNode = peerNodeId(controlNode);
  const cloud = controlNode === 'oci-phoenix';
  const { run, busy, error } = useAction();
  const [routing, setRouting] = useState<Routing>({ defaultNodeId: project?.defaultNodeId, cloudRepoPath: project?.cloudRepoPath });
  const [newRouting, setNewRouting] = useState<Routing>({});
  const worker = useWorkerRepository(workerNode, routing.cloudRepoPath);
  const newWorker = useWorkerRepository(workerNode, newRouting.cloudRepoPath);
  const [memoryEnabled, setMemoryEnabled] = useState(project?.memoryEnabled ?? true);
  const [department, setDepartment] = useState(project?.department);
  const [newDepartment, setNewDepartment] = useState<DepartmentId | undefined>(initialDepartment);
  const [mode, setMode] = useState<WorkspaceMode>(recommended(initialDepartment));
  const folder = mode === 'folder_artifacts';
  const [policy, setPolicy] = useState<DataPolicy>('private');
  const [deleting, setDeleting] = useState(false);
  const [reviewer, setReviewer] = useState<string | null>();
  const currentReviewer = reviewer === undefined ? project?.autoReviewProviderId ?? null : reviewer;
  const [newReviewer, setNewReviewer] = useState<string | null>();
  const [automation, setAutomation] = useState<AutomationOptions>({});
  const [newAutomation, setNewAutomation] = useState<AutomationOptions>({});
  const [name, setName] = useState('');
  const [repo, setRepo] = useState('');
  const [checkedPath, setCheckedPath] = useState('');
  const [branch, setBranch] = useState<string>();
  const [initGit, setInitGit] = useState(false);
  const path = repo.trim();
  const windowsDefault = cloud && !folder && newRouting.defaultNodeId === workerNode;
  const workerOnly = windowsDefault && !path;
  const workerOnline = state.nodes.some(node => node.id === workerNode && node.status === 'online');
  function changePath(value: string) {
    setRepo(value);
    setCheckedPath('');
    setInitGit(false);
    setBranch(undefined);
  }
  useEffect(() => {
    if (folder || !path || path === checkedPath) return;
    const timer = setTimeout(() => setCheckedPath(path), 500);
    return () => clearTimeout(timer);
  }, [path, checkedPath, folder]);
  const inspection = useResource(!folder && checkedPath ? controlNode + ':' + checkedPath : '', () => api.inspectRepository(checkedPath));
  const info = checkedPath === path && !inspection.error ? inspection.data : undefined;
  const needsInit = info && !info.hasCommits && (!info.exists || info.isDirectory);
  const unbornBranch = info?.isRepo && !info.hasCommits ? info.currentBranch : undefined;
  const canRegister = folder ? !!path : workerOnly ? !!newWorker.path && !newWorker.loading
    : info && !inspection.loading && (info.hasCommits || (needsInit && initGit));

  return <Modal title="项目管理" close={close} busy={busy}>
    {project && !initialDepartment && <fieldset disabled={busy} className="box mb-5">
      <div className="row"><FolderGit2 className="cyan"/><b className="grow truncate">{project.name}</b>
        <span className="pill">{project.workspaceMode === 'folder_artifacts' ? '知识库 / 产出物' : 'Git'}</span>
        <span className="pill">{project.dataPolicy}</span>
        <button className="icon rose" aria-label="删除项目记录" onClick={() => setDeleting(!deleting)} disabled={busy}><Trash2/></button>
      </div>
      <code className="muted">{project.repoPath}</code>
      {!deleting && <div className="stack mt-3">
        <NodeSettings routing={routing} change={setRouting} folder={project.workspaceMode === 'folder_artifacts'} repo={worker}/>
        <DepartmentSelect value={department} change={setDepartment}/>
        <label className="row"><input type="checkbox" checked={memoryEnabled}
          onChange={e => setMemoryEnabled(e.target.checked)}/>{memoryLabel}</label>
        <AutoReviewSelect projectPolicy={project.dataPolicy} value={currentReviewer} change={id => setReviewer(id ?? null)}/>
        <AutomationFields value={automation} change={setAutomation} defaults={project} policy={project.dataPolicy}/>
        <button disabled={busy || (routing.defaultNodeId === project.defaultNodeId && routing.cloudRepoPath === project.cloudRepoPath
          && memoryEnabled === (project.memoryEnabled ?? true)
          && department === project.department && !Object.keys(automation).length && currentReviewer === (project.autoReviewProviderId ?? null))}
          onClick={() => run(async () => {
            await api.updateProject(project.id, {
              defaultNodeId: routing.defaultNodeId ?? null, cloudRepoPath: routing.cloudRepoPath?.trim() || null,
              department: department ?? null, memoryEnabled, autoReviewProviderId: reviewer, ...automation });
            await refresh();
            notify('已保存项目设置');
            close();
          })}><Save/>保存项目设置</button>
      </div>}
      {deleting && <div className="stack mt-3">
        <p className="rose">将永久删除这个项目及其计划、任务、审批、用量记录、定时任务、项目简报和项目记忆。项目文件和工作区会保留。</p>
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
    </fieldset>}
    {!deleting && <form className="stack" onSubmit={e => {
      e.preventDefault();
      if (busy || !canRegister) return;
      const data = new FormData(e.currentTarget);
      const field = (key: string) => String(data.get(key) ?? '').trim();
      void run(async () => {
        if (!field('name') || (!folder && !field('branch'))) throw new Error('请填写项目名称和默认分支');
        const repository = workerOnly
          ? await windowsGitRegistration(name, newWorker.path, branch ?? newWorker.data?.currentBranch, workerOnline ? api.inspectRepository : undefined)
          : {
            repoPath: path, cloudRepoPath: folder ? undefined : newWorker.path || undefined,
            defaultBranch: folder ? undefined : field('branch'), worktreeRoot: field('root') || undefined,
            initGit: !folder && !!needsInit && initGit,
          };
        const created = await api.createProject({
          ...repository, defaultNodeId: newRouting.defaultNodeId,
          name: field('name'), department: newDepartment, dataPolicy: policy, autoReviewProviderId: newReviewer ?? undefined,
          workspaceMode: mode, memoryEnabled: data.has('memoryEnabled'), ...newAutomation,
        });
        await refresh();
        dispatch({ type: 'project', id: created.id });
        notify('已注册 ' + created.name);
        close();
      });
    }}>
      <fieldset disabled={busy} className="stack">
      <h3>注册项目工作区</h3>
      <div className="mode-cards" role="group" aria-label="工作区模式">
        <button type="button" aria-pressed={!folder} onClick={() => setMode('git_worktree')}><FolderGit2/>Git 代码仓模式</button>
        <button type="button" aria-pressed={folder} onClick={() => setMode('folder_artifacts')}><FolderOpen/>知识库 / 产出物文件夹模式</button>
      </div>
      <DepartmentSelect value={newDepartment} change={id => {
        setNewDepartment(id);
        setMode(recommended(id));
      }}/>
      <Field label="项目名称"><input name="name" placeholder="我的项目" required value={name} onChange={e => setName(e.target.value)}/></Field>
      <NodeSettings routing={newRouting} change={setNewRouting} folder={folder} repo={newWorker}/>
      <div className="flex flex-wrap items-end gap-2">
        <div className="grow min-w-0">
          <Field label={(folder ? '文件夹绝对路径 · ' : '仓库绝对路径 · ') + controlNode + (windowsDefault ? '（可留空）' : '')}>
            <input className="mono" name="repo" required={!windowsDefault} value={repo}
              placeholder={cloud ? (folder ? '/var/lib/agentdesk/projects/workspace' : '/home/ubuntu/repo')
                : folder ? 'D:\\资料\\课程' : 'D:\\Code\\my-project'} onChange={e => changePath(e.target.value)}/>
          </Field>
        </div>
        {folder && cloud && <button type="button" onClick={() => changePath('/var/lib/agentdesk/projects/' + projectSlug(name))}>
          填入默认云端目录</button>}
        {!folder && <button type="button" disabled={!path || busy || inspection.loading}
          onClick={() => checkedPath === path ? inspection.reload() : setCheckedPath(path)}>检测目录</button>}
      </div>
      {folder ? <p className="box muted">支持已有资料目录或新路径，注册时自动创建。任务通过 references/ 读取资料，交付文件归档至 outputs/，无需 Git。</p>
        : workerOnly ? <small>只填写 Windows 本地仓库即可注册，云端不初始化 Git。
          {!workerOnline && 'local-win 离线，可先保存路径和分支，待上线后检测并派单。'}</small> : <>
      <div className="text-sm" role="status">
        {inspection.loading ? <Loading text="正在检测目录"/> : info ? <RepositoryHint info={info}/> :
          inspection.error ? <Notice error={inspection.error} retry={inspection.reload}/> :
          <small>输入路径后自动检测，不会修改目录。</small>}
      </div>
      <label className="row"><input type="checkbox" className="shrink-0" disabled={!needsInit || busy}
        checked={!!needsInit && initGit} onChange={e => setInitGit(e.target.checked)}/>
        若目录尚未初始化 Git 或尚无初始提交，自动初始化并创建初始提交</label>
      {needsInit && initGit && <small className="amber">将提交目录中未被 Git 忽略的文件。请先排除密钥等敏感内容。</small>}
      </>}
      <div className={folder ? '' : 'pair'}>
        {!folder && <Field label="默认分支"><input name="branch" className="mono" required
          value={unbornBranch ?? branch ?? (workerOnly ? newWorker.data?.currentBranch : info?.currentBranch) ?? 'main'}
          readOnly={!!unbornBranch} onChange={e => setBranch(e.target.value)}/></Field>}
        {!workerOnly && <Field label={folder ? '临时工作区根目录（可选，须在资料目录外）' : 'Worktree 根目录（可选）'}>
          <input name="root" className="mono" placeholder={cloud ? '/var/lib/agentdesk/tmp/ad-wt' : 'D:\\ad-wt'}/></Field>}
      </div>
      <div className="pair">
        <Field label="数据策略"><select value={policy} onChange={e => {
          setPolicy(e.target.value as DataPolicy);
          setNewReviewer(undefined);
          setNewAutomation({ ...newAutomation, fallbackProviderIds: [] });
        }}>
          <option value="private">私有 · private</option><option value="training_allowed">允许训练 · training_allowed</option>
        </select></Field>
        <AutoReviewSelect projectPolicy={policy} value={newReviewer} change={setNewReviewer}/>
      </div>
      <label className="row"><input type="checkbox" name="memoryEnabled" defaultChecked/>{memoryLabel}</label>
      <AutomationFields value={newAutomation} change={setNewAutomation} policy={policy}/>
      <p className="row muted"><LockKeyhole/>{policy === 'private' ? '只允许派发给私有 Provider 与账号' : '允许使用可能将数据用于训练的服务'}</p>
      </fieldset>
      <button className="primary" disabled={busy || !canRegister}>{busy ? <Loading text="提交中"/> : '注册项目'}</button>
    </form>}
    <Notice error={error}/>
  </Modal>;
}
