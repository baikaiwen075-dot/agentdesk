import { useEffect, useRef, type ReactNode } from 'react';
import { AlertCircle, LoaderCircle, RefreshCw, X, type LucideIcon } from 'lucide-react';
import type { TaskStatus } from '@agentdesk/shared';
import { statusText } from '../lib/state';

export const number = (value: number) => value.toLocaleString('zh-CN');
export const money = (value: number) => '$' + value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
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
