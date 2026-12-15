import { useMemo, useState, type ReactNode } from 'react';
import { Copy, Download, FileText, RefreshCw, RotateCcw } from 'lucide-react';
import type { TaskArtifactContent } from '@agentdesk/shared';
import type { Task } from '../lib/api';
import { useAction, useDesk, useResource } from '../lib/desk';
import { active } from '../lib/state';
import { Empty, Loading, Notice } from './ui';

function inline(text: string) {
  return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g).map((piece, index) => {
    if (!(index % 2)) return piece;
    if (piece.startsWith('`')) return <code key={index}>{piece.slice(1, -1)}</code>;
    if (piece.startsWith('**')) return <strong key={index}>{piece.slice(2, -2)}</strong>;
    return <em key={index}>{piece.slice(1, -1)}</em>;
  });
}

const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(s => s.trim().replaceAll('\\|', '|'));
const list = /^\s*([-*+]|\d+[.)])\s+(.*)$/;
const rule = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const heading = /^(#{1,4})\s+(.+)$/;

// Raw markup, links and embedded resources remain ordinary React text.
export function Markdown({ content }: { content: string }) {
  const nodes = useMemo(() => {
    const result: ReactNode[] = [];
    const lines = content.split(/\r?\n/);
    const table = (i: number) => lines[i]?.includes('|') && lines[i + 1]?.includes('|')
      && cells(lines[i + 1]!).every(cell => /^:?-{3,}:?$/.test(cell));
    let i = 0;
    while (i < lines.length) {
      const key = i;
      const raw = lines[i++]!;
      if (!raw.trim()) continue;
      const fence = /^\s*(```+|~~~+)/.exec(raw);
      const title = heading.exec(raw);
      const item = list.exec(raw);
      if (fence) {
        const start = i;
        while (i < lines.length && !lines[i]!.trimStart().startsWith(fence[1]!)) i++;
        result.push(<pre key={key}><code>{lines.slice(start, i++).join('\n')}</code></pre>);
      } else if (title) {
        const Tag = (['h1', 'h2', 'h3', 'h4'] as const)[title[1]!.length - 1]!;
        result.push(<Tag key={key}>{inline(title[2]!)}</Tag>);
      } else if (rule.test(raw)) result.push(<hr key={key}/>);
      else if (table(key)) {
        i++;
        const rows: string[][] = [];
        while (i < lines.length && lines[i]!.includes('|')) rows.push(cells(lines[i++]!));
        result.push(<div className="scroll" key={key}><table>
          <thead><tr>{cells(raw).map((v, j) => <th key={j}>{inline(v)}</th>)}</tr></thead>
          <tbody>{rows.map((row, j) => <tr key={j}>{row.map((v, k) => <td key={k}>{inline(v)}</td>)}</tr>)}</tbody>
        </table></div>);
      } else if (item) {
        const Tag = /^\d/.test(item[1]!) ? 'ol' : 'ul';
        const items: ReactNode[] = [];
        let match = item;
        for (;;) {
          const text = match[2]!;
          const box = /^\[([ xX])\]\s+/.exec(text);
          items.push(<li key={i}>{box && <input type="checkbox" disabled checked={box[1] !== ' '}/>}
            {inline(text.slice(box?.[0].length ?? 0))}</li>);
          const next = list.exec(lines[i] ?? '');
          if (!next || /^\d/.test(next[1]!) !== (Tag === 'ol')) break;
          match = next;
          i++;
        }
        result.push(<Tag key={key}>{items}</Tag>);
      } else if (/^\s*>/.test(raw)) {
        result.push(<blockquote key={key}>{inline(raw.replace(/^\s*>\s?/, ''))}</blockquote>);
      } else {
        while (i < lines.length) {
          const next = lines[i]!;
          if (!next.trim() || heading.test(next) || list.test(next) || rule.test(next) || /^\s*(?:>|~~~|```)/.test(next) || table(i)) break;
          i++;
        }
        result.push(<p key={key}>{inline(lines.slice(key, i).join('\n'))}</p>);
      }
    }
    return result;
  }, [content]);
  return <article className="markdown">{nodes}</article>;
}

export function ArtifactBody({ file, source = false, mobile = false, replay = 0 }: {
  file: TaskArtifactContent; source?: boolean; mobile?: boolean; replay?: number;
}) {
  const { content } = file;
  if (file.kind === 'other') return <p className="muted p-4">二进制文件无法预览。</p>;
  if (!source && !file.truncated) {
    if (file.kind === 'markdown') return <Markdown content={content}/>;
    if (file.kind === 'html' || file.kind === 'svg') return <div className="art-frame" data-mobile={mobile}>
      <iframe key={replay} title={file.path} sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={content}/>
    </div>;
  }
  return <pre className="art-source">{content}</pre>;
}

export function useArtifacts(task?: Task) {
  const { api, revision } = useDesk();
  const polling = task && active(task);
  const key = task?.worktreePath && (task.nodeId === 'oci-phoenix' || task.canOpenTerminal !== false)
    ? JSON.stringify([task.id, task.worktreePath, polling ? 'active' : task.updatedAt]) : '';
  return useResource(key, () => api.artifacts(task!.id), revision, polling ? 3000 : 0);
}

export function hasPreview(resource: ReturnType<typeof useArtifacts>) {
  return resource.data?.files.some(file => ['html', 'markdown', 'svg'].includes(file.kind));
}

export function ArtifactPreview({ task, resource }: { task: Task; resource: ReturnType<typeof useArtifacts> }) {
  const { api, notify } = useDesk();
  const { run, error, busy } = useAction();
  const [selection, select] = useState('');
  const [source, setSource] = useState(false);
  const [mobile, setMobile] = useState(false);
  const [replay, restart] = useState(0);
  const files = resource.data?.files ?? [];
  const selected = files.find(f => f.path === selection)
    ?? files.find(f => f.kind === 'html' || f.kind === 'markdown') ?? files[0];
  const result = useResource(selected ? JSON.stringify([task.id, selected.path, selected.updatedAt, selected.sizeBytes]) : '',
    () => api.artifactContent(task.id, selected!.path));
  const file = result.data;
  const frame = file?.kind === 'html' || file?.kind === 'svg';
  const previewable = (frame || file?.kind === 'markdown') && !file?.truncated;
  const archived = resource.data?.archivedDir;
  async function download(artifact: TaskArtifactContent) {
    const parts: BlobPart[] = [];
    for (let offset = 0; offset < artifact.sizeBytes;) {
      const chunk = await api.artifactChunk(task.id, artifact.path, offset);
      if (chunk.sizeBytes !== artifact.sizeBytes || chunk.updatedAt !== artifact.updatedAt || !chunk.base64) {
        throw new Error('文件已更新，请刷新后重新下载');
      }
      const bytes = Uint8Array.from(atob(chunk.base64), char => char.charCodeAt(0));
      parts.push(bytes);
      offset += bytes.length;
    }
    const url = URL.createObjectURL(new Blob(parts, { type: 'application/octet-stream' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = artifact.path.split('/').at(-1)!;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return <div className="art-preview scroll grow">
    <div className="art-files row">
      <div className="row scroll grow">{files.map(f =>
        <button key={f.path} title={f.path} aria-pressed={selected?.path === f.path}
          onClick={() => { select(f.path); setSource(false); }}><FileText/><span className="truncate">{f.path}</span></button>)}</div>
      {selected && <small className="pill">{selected.sizeBytes < 1024 ? selected.sizeBytes + ' B' : (selected.sizeBytes / 1024).toFixed(1) + ' KB'}</small>}
      <button className="icon" aria-label="刷新产出物" disabled={resource.loading || result.loading}
        onClick={() => { resource.reload(); result.reload(); }}><RefreshCw/></button>
    </div>
    <Notice error={resource.error} retry={resource.reload}/>
    <Notice error={result.error} retry={result.reload}/>
    <Notice error={error}/>
    {archived && <small className="archive-path">已归档 · {archived}</small>}
    {file ? <>
      <div className="art-tools row flex-wrap">
        {previewable && <div className="segments">
          <button aria-pressed={!source} onClick={() => setSource(false)}>预览</button>
          <button aria-pressed={source} onClick={() => setSource(true)}>源码</button>
        </div>}
        {frame && previewable && !source && <>
          <div className="segments">
            <button aria-pressed={!mobile} onClick={() => setMobile(false)}>桌面宽屏</button>
            <button aria-pressed={mobile} onClick={() => setMobile(true)}>手机视口</button>
          </div>
          <button onClick={() => restart(n => n + 1)}><RotateCcw/>重播</button>
        </>}
        {file.kind !== 'other' && <button disabled={busy} onClick={() => run(async () => {
          if (!navigator.clipboard) throw new Error('剪贴板不可用，请手动复制');
          await navigator.clipboard.writeText(file.content);
          notify('已复制内容');
        })}><Copy/>复制内容</button>}
        <button disabled={busy} onClick={() => run(() => download(file))}><Download/>下载文件</button>
      </div>
      {file.truncated && <p className="amber px-4">仅显示前 512 KB，下载可获取完整文件。</p>}
      <ArtifactBody file={file} source={source} mobile={mobile} replay={replay}/>
    </> : resource.loading || result.loading ? <Loading/> :
      !resource.error && !result.error && <Empty icon={FileText} title="暂无产出物"/>}
  </div>;
}
