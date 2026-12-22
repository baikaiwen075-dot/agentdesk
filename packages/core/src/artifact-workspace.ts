import { constants, lstatSync, mkdirSync, readdirSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { runtimePath } from '@agentdesk/config-compiler';
import { resolveWorktreePath, type WorktreeDiff } from '@agentdesk/git-worktree';
import {
  AgentDeskError, TaskArtifactFileSchema, type ArtifactKind, type Project, type TaskArtifactContent, type TaskArtifactFile,
} from '@agentdesk/shared';
import type { StoredTask } from './store.js';

const previewLimit = 512 * 1024;
const kinds: Record<string, ArtifactKind> = {
  '.md': 'markdown', '.mdx': 'markdown', '.html': 'html', '.htm': 'html', '.svg': 'svg', '.json': 'json',
};
const privateName = /(?:^|\/)(?:\.git|\.env(?:\.[^/]*)?|\.ssh|\.aws|auth\.json|credentials\.json|secrets\.enc|\.mcp\.json|\.gemini\/settings\.json|\.agents\/mcp_config\.json|\.codex\/config\.toml|cordis\.patch\.yml|muse\/settings\.json|[^/]+\.(?:pem|key|sqlite3?|db)(?:-wal|-shm)?)(?:\/|$)/i;
const invalid = (message: string) => new AgentDeskError('INVALID_STATE', message);
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const real = (path: string) => realpathSync.native(path);

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

export async function prepareArtifactProject(repoPath: string) {
  const path = resolve(repoPath);
  const existing = stat(path);
  if (existing && !stat(real(path))?.isDirectory()) throw new AgentDeskError('INVALID_INPUT', '请选择文件夹，路径指向文件');
  await mkdir(path, { recursive: true });
  return real(path);
}

function isolated(project: Project, task: StoredTask) {
  const path = resolveWorktreePath({ ...project, taskId: task.id });
  const repo = real(project.repoPath);
  const run = join(runtimePath(dirname(path)), basename(path));
  if (inside(repo, run) || inside(run, repo) || (process.platform === 'win32' && run.length >= 240)) {
    throw invalid('请选择项目目录以外的短工作区路径');
  }
  return run;
}

export function artifactRoot(project: Project, task: StoredTask) {
  const path = task.worktreePath;
  if (!path || !stat(path)?.isDirectory() || relative(real(path), path)) throw invalid('产出物目录已移动或包含链接');
  if (task.mergedTargetCommit?.startsWith('archived:')) {
    const folder = task.mergedTargetCommit.slice('archived:'.length);
    if (basename(folder) !== folder || relative(join(real(project.repoPath), 'outputs', folder), path)) {
      throw invalid('归档目录无效');
    }
  } else if (relative(isolated(project, task), path)) throw invalid('任务工作区不匹配');
  return path;
}

// Only the turn that created a mount may restore it after a live listing.
const activeReferences = new Map<string, string>();
const linkType = process.platform === 'win32' ? 'junction' : 'dir';

export function mountReferences(project: Project, task: StoredTask) {
  const root = artifactRoot(project, task);
  if (task.mergedTargetCommit) throw invalid('归档目录不可写');
  const repo = real(project.repoPath);
  symlinkSync(repo, join(root, 'references'), linkType);
  activeReferences.set(root, repo);
}

export function detachReferences(root: string) {
  activeReferences.delete(root);
  const mount = join(root, 'references');
  if (stat(mount)?.isSymbolicLink()) unlinkSync(mount);
}

export async function removeArtifactWorkspace(project: Project, task: StoredTask) {
  if (task.mergedTargetCommit || !task.worktreePath || !stat(task.worktreePath)) return;
  const path = artifactRoot(project, task);
  detachReferences(path);
  // Node's rm unlinks junctions and symlinks without descending into their targets.
  await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function visible(path: string, excluded: readonly string[]) {
  return !privateName.test(path)
    && !/[<>"|?*]/.test(path) && !/(^|\/)(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|\/|$)/i.test(path)
    && !excluded.some(name => path.toLowerCase() === name.toLowerCase() || path.toLowerCase().startsWith(name.toLowerCase() + '/'))
    && TaskArtifactFileSchema.shape.path.safeParse(path).success;
}

// Validate every component before opening. A link back into the sandbox is still a link.
function locate(root: string, path: string, excluded: readonly string[]) {
  if (!visible(path, excluded) || !stat(root)?.isDirectory()) return;
  let file = root;
  for (const part of path.split('/')) {
    file = join(file, part);
    const entry = stat(file);
    if (!entry || entry.isSymbolicLink()) return;
  }
  const info = stat(file);
  if (!info?.isFile() || info.nlink !== 1 || !inside(real(root), real(file))) return;
  return { file, info };
}

// Snapshot root names without the junction. Do not yield between unmount and restore:
// a turn may finish and revoke its config as soon as we return to the event loop.
function rootEntries(root: string) {
  const repo = activeReferences.get(root);
  if (!repo) return readdir(root);
  const mount = join(root, 'references');
  if (!stat(root)?.isDirectory() || relative(real(root), root) || !stat(mount)?.isSymbolicLink()
    || relative(real(mount), repo)) throw invalid('资料链接已改变');
  unlinkSync(mount);
  try { return readdirSync(root); }
  finally { symlinkSync(repo, mount, linkType); }
}

async function paths(root: string, excluded: readonly string[]) {
  const files: string[] = [];
  async function scan(prefix: string) {
    const entries = await (prefix ? readdir(join(root, prefix)) : rootEntries(root));
    for (const name of entries) {
      const path = prefix + name;
      if (!visible(path, excluded)) continue;
      const entry = stat(join(root, path));
      if (!entry || entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await scan(path + '/');
      else if (entry.isFile() && entry.nlink === 1) files.push(path);
    }
  }
  await scan('');
  return files.sort();
}

async function readBytes(root: string, path: string, excluded: readonly string[], limit: number, start = 0) {
  const source = locate(root, path, excluded);
  if (!source) throw new AgentDeskError('INVALID_INPUT', '无效的产出物路径');
  const handle = await open(source.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (info.dev !== source.info.dev || info.ino !== source.info.ino || info.nlink !== 1 || !info.isFile()) {
      throw invalid('产出物已被替换');
    }
    if (start < 0 || start > info.size || !Number.isSafeInteger(start)) throw invalid('下载范围无效');
    const bytes = Buffer.alloc(Math.min(info.size - start, limit));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, start + offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return { data: bytes.subarray(0, offset), sizeBytes: info.size, updatedAt: info.mtime.toISOString() };
  } finally { await handle.close(); }
}

function classify(path: string, data: Buffer): ArtifactKind {
  return data.includes(0) ? 'other' : kinds[extname(path).toLowerCase()] ?? 'text';
}

export async function downloadArtifactChunk(root: string, path: string, excluded: readonly string[], offset: number) {
  const { data, ...info } = await readBytes(root, path, excluded, previewLimit, offset);
  return { ...info, base64: data.toString('base64') };
}

export async function listArtifacts(root: string, excluded: readonly string[], changed?: string[]) {
  const files: TaskArtifactFile[] = [];
  for (const path of changed ?? await paths(root, excluded)) {
    if (!locate(root, path, excluded)) continue;
    const { data, sizeBytes, updatedAt } = await readBytes(root, path, excluded, 8192);
    files.push({ path, kind: classify(path, data), sizeBytes, updatedAt });
  }
  return files;
}

export async function readArtifact(root: string, path: string, excluded: readonly string[]): Promise<TaskArtifactContent> {
  const { data, sizeBytes, updatedAt } = await readBytes(root, path, excluded, previewLimit);
  const truncated = sizeBytes > previewLimit;
  const kind = classify(path, data);
  const content = kind === 'other' ? '' : new TextDecoder('utf-8', { ignoreBOM: true }).decode(data, { stream: truncated });
  return { path, kind, content, sizeBytes, updatedAt, truncated };
}

export async function artifactDiff(root: string, excluded: readonly string[]): Promise<WorktreeDiff> {
  const files: WorktreeDiff['files'] = [];
  const parts: string[] = [];
  for (const path of await paths(root, excluded)) {
    const preview = await readArtifact(root, path, excluded);
    const { kind } = preview;
    const content = preview.truncated && kind !== 'other'
      ? (await readBytes(root, path, excluded, Infinity)).data.toString('utf8') : preview.content;
    const lines = content ? content.replace(/\r?\n$/, '').split(/\r?\n/) : [];
    files.push({ path, status: 'A', additions: lines.length, deletions: 0 });
    parts.push('diff --git a/' + path + ' b/' + path, 'new file mode 100644');
    if (kind === 'other') parts.push('Binary files /dev/null and b/' + path + ' differ');
    else if (lines.length) {
      parts.push('--- /dev/null', '+++ b/' + path, '@@ -0,0 +1,' + lines.length + ' @@');
      for (const line of lines) parts.push('+' + line);
      if (!content.endsWith('\n')) parts.push('\\ No newline at end of file');
    }
  }
  return { files, isClean: !files.length, patch: parts.length ? parts.join('\n') + '\n' : '' };
}

// Incoming files are always staged in a new private directory. Never create
// parents through a pre-existing symlink, or append to an unrelated file.
function destination(root: string, path: string, excluded: readonly string[]) {
  if (!visible(path, excluded) || !stat(root)?.isDirectory() || relative(real(root), root)) {
    throw invalid('无效的同步路径');
  }
  let dir = root;
  for (const part of path.split('/').slice(0, -1)) {
    dir = join(dir, part);
    if (!stat(dir)) mkdirSync(dir, { mode: 0o700 });
    if (!stat(dir)?.isDirectory() || relative(real(dir), dir)) throw invalid('同步目录包含链接');
  }
  return join(root, path);
}

export async function writeArtifactReport(project: Project, task: StoredTask, path: string, body: string, excluded: readonly string[]) {
  const root = artifactRoot(project, task);
  if (task.mergedTargetCommit || basename(path) !== path) throw invalid('报告路径无效');
  const target = destination(root, path, excluded);
  if (stat(target) && !locate(root, path, excluded)) throw invalid('报告目标包含链接或不是普通文件');
  // A reused task may already have a report. Replace it atomically without following a link.
  const staging = await mkdtemp(join(root, '.report-'));
  try {
    const file = join(staging, path);
    await writeFile(file, body, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await rename(file, target);
  } finally { await rm(staging, { recursive: true, force: true, maxRetries: 5 }); }
}

export async function writeArtifactChunk(root: string, path: string, excluded: readonly string[], offset: number, bytes: Buffer) {
  const target = destination(root, path, excluded);
  const existing = offset ? locate(root, path, excluded) : undefined;
  if (offset && existing?.info.size !== offset) throw invalid('同步偏移不匹配');
  const handle = await open(target, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0)
    | (offset ? constants.O_APPEND : constants.O_CREAT | constants.O_EXCL), 0o600);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size !== offset ||
      (existing && (existing.info.dev !== info.dev || existing.info.ino !== info.ino))) throw invalid('同步文件已改变');
    await handle.writeFile(bytes);
  } finally { await handle.close(); }
}

export async function syncArtifacts(root: string, excluded: readonly string[], files: TaskArtifactFile[],
  download: (path: string, offset: number) => ReturnType<typeof downloadArtifactChunk>) {
  const staging = await mkdtemp(join(dirname(root), '.sync-'));
  try {
    for (const file of files) {
      let offset = 0;
      do {
        const chunk = await download(file.path, offset);
        const data = Buffer.from(chunk.base64, 'base64');
        if (chunk.sizeBytes !== file.sizeBytes || offset + data.length > file.sizeBytes || (!data.length && file.sizeBytes)) {
          throw invalid('远端同步文件已改变');
        }
        await writeArtifactChunk(staging, file.path, excluded, offset, data);
        offset += data.length;
      } while (offset < file.sizeBytes);
    }
    const key = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
    const incoming = new Set(files.map(f => key(f.path)));
    const previous = await paths(root, excluded);
    for (const file of files) {
      const target = destination(root, file.path, excluded);
      if (stat(target) && !locate(root, file.path, excluded)) throw invalid('同步目标无效');
      await rename(join(staging, file.path), target);
    }
    for (const path of previous) {
      if (!incoming.has(key(path)) && locate(root, path, excluded)) unlinkSync(join(root, path));
    }
  } finally { await rm(staging, { recursive: true, force: true, maxRetries: 5 }); }
}

async function copyArtifacts(root: string, target: string, excluded: readonly string[]) {
  const files = await paths(root, excluded);
  for (const path of files) {
    const source = locate(root, path, excluded);
    if (!source) throw invalid('产出物路径已改变');
    const dest = join(target, path);
    await mkdir(dirname(dest), { recursive: true });
    if (relative(real(dirname(dest)), dirname(dest))) throw invalid('产出物目标目录包含链接');
    // A diamond DAG may bring the same upstream file through multiple parents.
    if (stat(dest)) {
      const existing = locate(target, path, excluded);
      if (existing && existing.info.size === source.info.size
        && (await readFile(existing.file)).equals(await readFile(source.file))) continue;
      throw invalid('上游产出物同名且内容冲突：' + path);
    }
    await copyFile(source.file, dest, constants.COPYFILE_EXCL);
  }
  return files.length;
}

export async function createArtifactWorkspace(project: Project, task: StoredTask, parents: StoredTask[], excluded: readonly string[]) {
  const path = isolated(project, task);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await mkdir(path, { mode: 0o700 });
  try {
    for (const parent of parents) await copyArtifacts(artifactRoot(project, parent), path, excluded);
    return { repoPath: project.repoPath, path, baseCommit: '', branch: '' };
  } catch (error) {
    await removeArtifactWorkspace(project, { ...task, worktreePath: path });
    throw error;
  }
}

export async function archiveArtifactsToProject(project: Project, task: StoredTask, excluded: readonly string[]) {
  const root = artifactRoot(project, task);
  if (task.mergedTargetCommit) throw invalid('任务已经归档');
  detachReferences(root);
  const outputs = join(real(project.repoPath), 'outputs');
  if (!stat(outputs)) await mkdir(outputs, { recursive: true });
  if (!stat(outputs)?.isDirectory() || relative(real(outputs), outputs)) throw invalid('outputs 必须是本地目录');
  const date = new Date();
  const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('');
  const slug = task.title.normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 40).replace(/^-|-$/g, '') || 'task';
  const base = day + '-' + slug + '-' + task.id.slice(0, 8).replace(/[^\w-]/g, '_');
  // A scheduled thread can produce several independent archives on the same day.
  let folder = base;
  for (let n = 2; stat(join(outputs, folder)); n++) folder = base + '-' + n;
  const path = join(outputs, folder);
  const staging = await mkdtemp(join(outputs, '.ad-'));
  try {
    if (!await copyArtifacts(root, staging, excluded)) throw invalid('没有可归档的产出物');
    await rename(staging, path);
    return { path, commit: 'archived:' + folder };
  } catch (error) {
    if (stat(staging)?.isDirectory() && !relative(real(staging), staging)) {
      await rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    throw error;
  }
}
