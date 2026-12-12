import { lstat, mkdir, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { WorktreeError, type RepositoryInspection } from '@agentdesk/shared';
import { checkTaskFiles } from './diff.js';
import { git, hasCode, nulFields, withFileLock } from './git.js';

function repositoryPath(path: string) {
  if (!isAbsolute(path) || /[\0\r\n]/.test(path) || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(path))) {
    throw new WorktreeError(path, '请填写本机绝对路径，路径中不能包含换行或空字符');
  }
  // A daemon started from a Git hook must not inspect or stage in the calling repository.
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_INDEX_FILE || process.env.GIT_COMMON_DIR) {
    throw new WorktreeError(path, '请在未指定 Git 工作区或索引的环境中启动 daemon');
  }
  return resolve(path);
}

async function directoryState(path: string) {
  try { return { exists: true, isDirectory: (await stat(path)).isDirectory() }; }
  catch (error) {
    if (hasCode(error, 'ENOENT')) return { exists: false, isDirectory: false };
    throw new WorktreeError(path, '无法访问项目目录', { cause: error });
  }
}

// A subdirectory inherits its parent's HEAD. It must never be treated as a new repository root.
async function location(path: string) {
  try {
    const result = await git(path, ['rev-parse', '--is-inside-work-tree', '--show-prefix']);
    return result.trimEnd() === 'true' ? 'root' : 'nested';
  } catch (error) {
    // Fail closed on unsafe ownership, a corrupt gitfile or other discovery errors.
    if (error instanceof WorktreeError && /not a git repository \(or /i.test(error.message)) return 'outside';
    throw error;
  }
}

async function branchState(path: string) {
  const currentBranch = (await git(path, ['symbolic-ref', '--quiet', '--short', 'HEAD'], undefined, [1])).trimEnd();
  const head = await git(path, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], undefined, [1]);
  return { hasCommits: !!head, ...(currentBranch && { currentBranch }) };
}

async function checkInitialFiles(path: string, names: string[]) {
  // Importing a folder may include credentials that were never covered by a .gitignore.
  const credentials = /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|credentials\.json|\.credentials\.yaml|id_rsa|id_ed25519|[^/]+\.(?:pem|key|pfx|p12))(?:\/|$)/i;
  if (names.some(name => credentials.test(name))) {
    throw new WorktreeError(path, '检测到可能含密钥的文件，请先通过 .gitignore 排除后再初始化');
  }
  await checkTaskFiles(path, names);
}

export async function inspectRepository(repoPath: string): Promise<RepositoryInspection> {
  const path = repositoryPath(repoPath);
  const state = await directoryState(path);
  if (!state.isDirectory || await location(path) !== 'root') return { ...state, isRepo: false, hasCommits: false };
  return { ...state, isRepo: true, ...await branchState(path) };
}

export async function initializeRepository(repoPath: string, defaultBranch = 'main'): Promise<string> {
  const path = repositoryPath(repoPath);
  if (path === parse(path).root || path.split(/[\\/]/).some(part => part.toLowerCase() === '.git')) {
    throw new WorktreeError(path, '不能在磁盘根目录或 Git 元数据目录内初始化项目');
  }
  let ancestor = path;
  while (!(await directoryState(ancestor)).exists) {
    if (ancestor === dirname(ancestor)) throw new WorktreeError(path, '找不到可用的上级目录');
    ancestor = dirname(ancestor);
  }
  const physical = await realpath(ancestor);
  if (ancestor === path && physical === parse(physical).root) {
    throw new WorktreeError(path, '不能在磁盘根目录初始化项目');
  }
  const existing = await location(ancestor);
  if (existing === 'nested' || (existing === 'root' &&
    (ancestor !== path || await location(dirname(physical)) !== 'outside'))) {
    throw new WorktreeError(path, '目录位于已有 Git 仓库内，请选择独立目录');
  }
  if (existing === 'outside') {
    if (!defaultBranch || /^-|[\0\r\n]/.test(defaultBranch) || defaultBranch === 'HEAD') {
      throw new WorktreeError(path, '无效的默认分支');
    }
    await git(ancestor, ['check-ref-format', 'refs/heads/' + defaultBranch]);
    await mkdir(path, { recursive: true });
    const metadata = await lstat(join(path, '.git')).catch((error: unknown) => {
      if (hasCode(error, 'ENOENT')) return undefined;
      throw error;
    });
    if (metadata || await location(path) !== 'outside') throw new WorktreeError(path, '目录已有 Git 元数据');
    await git(path, ['init', '--template=', '-b', defaultBranch]);
  }
  const metadata = await lstat(join(path, '.git'));
  if (!metadata.isDirectory()) throw new WorktreeError(path, '不能初始化链接工作树或外部 Git 目录');
  const { currentBranch, hasCommits } = await branchState(path);
  if (hasCommits || !currentBranch) throw new WorktreeError(path, '已有提交，不能重新初始化仓库');
  return withFileLock(join(path, '.git', 'agentdesk-init.lock'), async () => {
    // An orphan branch can have an unborn HEAD in a repository with other history.
    if (await git(path, ['rev-list', '--max-count=1', '--all'])) {
      throw new WorktreeError(path, '已有提交，不能重新初始化仓库');
    }
    if (!(await readdir(path)).some(name => name !== '.git')) {
      await writeFile(join(path, 'README.md'), '# ' + basename(path) + '\n', { encoding: 'utf8', flag: 'wx' });
    }
    const safeGit = (...args: string[]) => git(path, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args]);
    const candidates = nulFields(await safeGit('ls-files', '--cached', '--others', '--exclude-standard', '-z'));
    await checkInitialFiles(path, candidates);
    if (await safeGit('diff', '--no-ext-diff', '--name-only', '-z')) {
      throw new WorktreeError(path, '暂存内容与工作区不一致，请先检查已暂存文件');
    }
    for (const [key, fallback] of [['user.name', 'AgentDesk'], ['user.email', 'agentdesk@localhost.invalid']] as const) {
      if (!(await git(path, ['config', '--get', key], undefined, [1])).trim()) {
        await git(path, ['config', '--local', key, fallback]);
      }
    }
    await safeGit('add', '--all', '--', '.');
    await checkInitialFiles(path, nulFields(await safeGit('ls-files', '--cached', '-z')));
    await safeGit('commit', '--no-gpg-sign', '--allow-empty', '-m', 'chore: initial commit');
    return currentBranch;
  });
}
