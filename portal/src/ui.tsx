import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { hourlyActivity, type ActivityRow } from './insights';

// Hand-drawn 24px stroke icons; inline so the strict CSP needs no external assets.
const paths = {
  overview: 'M4 4h7v7H4zM13 4h7v4h-7zM13 10h7v10h-7zM4 13h7v7H4z',
  models: 'M12 3 4 7.5v9L12 21l8-4.5v-9L12 3zM4 7.5l8 4.5 8-4.5M12 12v9',
  requests: 'M5 6h14M5 12h14M5 18h9',
  usage: 'M12 3v18M16.5 7.5c0-1.7-2-3-4.5-3s-4.5 1.3-4.5 3 2 2.6 4.5 3 4.5 1.3 4.5 3-2 3-4.5 3-4.5-1.3-4.5-3',
  performance: 'M3 12h4l3-7 4 14 3-7h4',
  playground: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z',
  limits: 'M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M14 4v4M8 10v4M16 16v4',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6',
  logout: 'M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10',
  sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  moon: 'M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z',
  shield: 'M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6l8-3z',
  key: 'M14 10a4 4 0 1 0-3.9 4H11v2h2v2h3v-3l-1.2-1.2A4 4 0 0 0 14 10z',
  clock: 'M12 7v5l3 2M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  alert: 'M12 4 2.5 20h19L12 4zM12 10v4M12 17h0',
  close: 'M6 6l12 12M18 6 6 18',
  arrow: 'M5 12h14M13 6l6 6-6 6',
  inventory: 'M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3zM4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6',
  benchmark: 'M4 18a8 8 0 1 1 16 0M12 18l4-6M8 18h8',
  data: 'M4 7h16v12H4zM4 7l2-3h12l2 3M9 11h6',
  download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  stop: 'M7 7h10v10H7z',
  plug: 'M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0V8zM12 17v4',
  wallet: 'M4 7h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a1 1 0 0 1-1-1V7zM4 7l11-3v3M16 13h2',
    brain: 'M9 4a3 3 0 0 0-3 3 3 3 0 0 0-2 5 3 3 0 0 0 2 5 3 3 0 0 0 6 0V7a3 3 0 0 0-3-3zM15 4a3 3 0 0 1 3 3 3 3 0 0 1 2 5 3 3 0 0 1-2 5 3 3 0 0 1-6 0',
} as const;
export type IconName = keyof typeof paths;
export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}

export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: readonly (readonly [T, string])[]; onChange: (value: T) => void; label: string }) {
  return <div className="segmented" role="radiogroup" aria-label={label}>
    {options.map(([id, text]) => <button key={id} type="button" role="radio" aria-checked={value === id} className={value === id ? 'active' : ''} onClick={() => onChange(id)}>{text}</button>)}
  </div>;
}

const statusLabels: Record<string, string> = { success: '成功', failed: '失败', cancelled: '已取消', timeout: '超时', upstream_incomplete: '未完成' };
export function StatusPill({ status }: { status: string }) {
  const tone = status === 'success' ? 'ok' : status === 'cancelled' ? 'muted' : status === 'timeout' || status === 'upstream_incomplete' ? 'warn' : 'bad';
  return <span className={`status-pill ${tone}`}><i />{statusLabels[status] ?? status}</span>;
}

export function Switch({ checked, disabled, onChange, children }: { checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void; children: ReactNode }) {
  return <label className="switch"><input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)} /><span className="track"><span className="thumb" /></span><span>{children}</span></label>;
}

export type Theme = 'light' | 'dark' | 'system';
export function useTheme(): [Theme, (theme: Theme) => void] {
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = localStorage.getItem('aigw-theme');
    return saved === 'light' || saved === 'dark' ? saved : 'system';
  });
  useEffect(() => {
    if (theme === 'system') { delete document.documentElement.dataset.theme; localStorage.removeItem('aigw-theme'); }
    else { document.documentElement.dataset.theme = theme; localStorage.setItem('aigw-theme', theme); }
  }, [theme]);
  return [theme, setTheme];
}

export function ActivityChart({ rows }: { rows: readonly ActivityRow[] }) {
  const data = hourlyActivity(rows);
  const max = Math.max(1, ...data.map(d => d.ok + d.other));
  const total = data.reduce((s, d) => s + d.ok + d.other, 0);
  return <div className="activity">
    <div className="activity-bars" role="img" aria-label={`最近 24 小时共 ${total} 次请求`}>
      {data.map(d => <div key={d.hour} className="activity-col" title={`${23 - d.hour} 小时前：成功 ${d.ok}，其他 ${d.other}`}>
        <span className="bar other" style={{ height: `${d.other / max * 100}%` }} />
        <span className="bar ok" style={{ height: `${d.ok / max * 100}%` }} />
      </div>)}
    </div>
    <div className="activity-axis"><span>24 小时前</span><span>12 小时前</span><span>现在</span></div>
    <div className="legend"><span><i className="ok" />成功</span><span><i className="other" />失败 / 取消 / 超时</span></div>
  </div>;
}

const openModals: object[] = [];
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
/**
 * Modal keyboard behaviour: focus moves into the dialog, Tab stays inside it, Escape calls onEscape
 * (when given), and focus returns to where it was when the dialog closes.
 */
export function useModal<T extends HTMLElement>(onEscape?: () => void): RefObject<T | null> {
  const ref = useRef<T | null>(null);
  const escape = useRef(onEscape);
  escape.current = onEscape;
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const root = ref.current;
    const self = {};
    openModals.push(self);
    (root?.querySelector<HTMLElement>(FOCUSABLE) ?? root)?.focus();
    const onKey = (e: KeyboardEvent) => {
      // Only the topmost dialog reacts; Escape on an alert must not close the dialog under it.
      if (openModals[openModals.length - 1] !== self) return;
      if (e.key === 'Escape' && escape.current) { e.preventDefault(); escape.current(); return; }
      if (e.key !== 'Tab' || !root) return;
      const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (!items.length) { e.preventDefault(); return; }
      const first = items[0]!, last = items[items.length - 1]!;
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); openModals.splice(openModals.indexOf(self), 1); previous?.focus(); };
  }, []);
  return ref;
}

/** The latest value in a ref: effects can call a parent's inline callback without re-running for it. */
export function useLatest<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  useEffect(() => { ref.current = value; });
  return ref;
}
