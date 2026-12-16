import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, ChevronDown, Lightbulb, LoaderCircle, RefreshCw, X, type LucideIcon } from 'lucide-react';
import { USD_TO_CNY, type TaskStatus } from '@agentdesk/shared';
import { statusText } from '../lib/state';

export const number = (value: number) => value.toLocaleString('zh-CN');
export const money = (value: number) => '$' + value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
export const rmb = (usd: number) => '¥' + (usd * USD_TO_CNY).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
export const dualMoney = (usd: number) => rmb(usd) + ' (' + money(usd) + ')';
export const clock = (date: string) => new Date(date).toLocaleTimeString('zh-CN', { hour12: false });
export function Status({ status }: { status: TaskStatus }) {
  return <span className={'pill ' + status}><i className="dot"/>{statusText[status]}</span>;
}

export function Modal({ title, children, close, busy = false }: {
  title: string; children: ReactNode; close: () => void; busy?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog aria-label={title} ref={ref} onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
    <div className="panel-head"><h2>{title}</h2>
      <button type="button" className="icon" disabled={busy} onClick={close} aria-label="关闭"><X/></button>
    </div>
    <div className="modal-body">{children}</div>
  </dialog>;
}

export function Notice({ error, retry }: { error?: string; retry?: () => void }) {
  if (!error) return null;
  return <div role="alert" className="notice"><AlertCircle/><span className="grow">{error}</span>
    {retry && <button type="button" className="icon" onClick={retry} aria-label="重试"><RefreshCw/></button>}
  </div>;
}

export function Loading({ text = '加载中' }: { text?: string }) {
  return <span className="inline-flex items-center gap-2 muted"><LoaderCircle className="animate-spin"/>{text}</span>;
}

export function Empty({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children?: ReactNode }) {
  return <div className="empty"><Icon/><strong>{title}</strong>{children}</div>;
}

export function Tabs<T extends string>({ tabs, current, onChange }: {
  tabs: readonly T[]; current: T; onChange: (value: T) => void;
}) {
  return <div className="tabs">{tabs.map(tab =>
    <button type="button" key={tab} aria-pressed={current === tab} onClick={() => onChange(tab)}>{tab}</button>
  )}</div>;
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}</label>;
}

export function PageHeader({ icon: Icon, title, subtitle, children }: {
  icon: LucideIcon; title: string; subtitle: ReactNode; children?: ReactNode;
}) {
  return <div className="page-header row">
    <span className="icon-badge"><Icon/></span>
    <div className="grow"><h1>{title}</h1><p>{subtitle}</p></div>
    {children && <div className="page-actions row">{children}</div>}
  </div>;
}

function OrbitalPlanet() {
  const id = useId();
  return <svg className="orbital-planet" viewBox="-16 0 200 150" aria-hidden="true" fill="none">
    <defs>
      <radialGradient id={id + 'halo'}>
        <stop stopColor="#56cdff" stopOpacity=".88"/><stop offset="1" stopColor="#428fff" stopOpacity="0"/>
      </radialGradient>
      <radialGradient id={id + 'globe'} cx=".38" cy=".93" r=".95">
        <stop stopColor="#071c54"/><stop offset=".48" stopColor="#102e7e"/>
        <stop offset=".8" stopColor="#205acb"/><stop offset=".95" stopColor="#5bb7ff"/><stop offset="1" stopColor="#c7f7ff"/>
      </radialGradient>
      <linearGradient id={id + 'ring'}>
        <stop stopColor="#619fff" stopOpacity=".1"/><stop offset=".72" stopColor="#a4ebff"/><stop offset="1" stopColor="#78abff" stopOpacity=".4"/>
      </linearGradient>
    </defs>
    <circle cx="122" cy="65" r="82" fill={'url(#' + id + 'halo)'}/>
    <g transform="rotate(-29 121 72)" stroke={'url(#' + id + 'ring)'}>
      <ellipse cx="121" cy="72" rx="111" ry="31" opacity=".5"/>
      <ellipse cx="121" cy="72" rx="88" ry="19" opacity=".5"/>
      <circle cx="121" cy="72" r="41" fill={'url(#' + id + 'globe)'}/>
      <g stroke="#85cfff" strokeWidth=".7" opacity=".26">
        {[15, 29, 38].map(r => <ellipse key={r} cx="121" cy="72" rx={r} ry="41"/>)}
        <path d="M80 72h82M84 54q37 8 74 0M84 90q37 8 74 0M94 41q27 10 54 0M94 103q27 10 54 0"/>
      </g>
      <path d="M33 72a88 19 0 0 0 176 0" strokeWidth="1.6"/>
      <path d="M10 72a111 31 0 0 0 222 0"/>
    </g>
    <g fill="white">
      {[[40,51],[79,27],[68,119],[156,110],[177,84],[107,132],[20,87],[141,16],[183,46]].map(([x,y], i) =>
        <circle key={i} cx={x} cy={y} r={i % 3 ? 1 : 1.7} opacity={i % 3 ? .6 : 1}/>)}
      <path d="m63 34 1.4 6 5.6 1.4-5.6 1.4-1.4 6-1.4-6-5.6-1.4 5.6-1.4zM164 81l1 4 4 1-4 1-1 4-1-4-4-1 4-1z"/>
    </g>
  </svg>;
}

interface Metric {
  label: string; Icon: LucideIcon; value: string | number; unit?: string; note: string;
}
const tints = ['primary-blue', 'tint-emerald', 'tint-amber', 'tint-indigo'];

export function HeroKpis({ items }: { items: Metric[] }) {
  return <div className="hero-kpis">{items.map(({ label, Icon, value, unit, note }, i) =>
    <article key={label} className={'hero-card ' + tints[i]}>
      {!i && <OrbitalPlanet/>}
      <h3 className="row"><span className="icon-badge"><Icon/></span>{label}</h3>
      <div className="metric"><strong data-long={String(value).length > 8}>{value}</strong>{unit && <span>{unit}</span>}</div>
      <small>{note}</small>
    </article>)}
  </div>;
}

export function GuideCallout({ title, tips }: { title: string; tips: string[] }) {
  const [expanded, setExpanded] = useState(true);
  const id = useId();
  return <section className="guide">
    <div className="row"><Lightbulb/><h3>{title}</h3>
      <button className="ghost ml-auto" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}>
        {expanded ? '收起' : '展开'}<ChevronDown/>
      </button>
    </div>
    <ul id={id} hidden={!expanded}>{tips.map(tip => <li key={tip}>{tip}</li>)}</ul>
  </section>;
}

export function MetricTiles({ items }: { items: [string, ReactNode][] }) {
  return <dl className="metric-tiles">{items.map(([label, value]) =>
    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

export function Meter({ label, value, total }: { label: string; value: number; total: number }) {
  const percent = total ? Math.round(value / total * 100) : 0;
  return <div className="meter" role="progressbar" aria-label={label} aria-valuenow={percent}>
    <div style={{ width: percent + '%' }}/>
  </div>;
}
