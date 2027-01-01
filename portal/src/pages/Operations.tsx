import { useCallback, useEffect, useState } from 'react';
import { Icon } from '../ui';
import { api, bytes, describeError, post, type Ctx } from '../lib';
import type { CaptureState } from './RequestDetails';

export function Unavailable({ what }: { what: string }) {
  return <div className="banner warn"><Icon name="alert" size={16} /><div>{what}需要新版 Gateway 后端。当前运行的进程较旧，下次启动 Gateway 后即可使用；页面不会自动重启服务。</div></div>;
}

type LedgerInfo = { retentionDays: number | null; lastPurge: { at: string; deleted: number } | null; oldest: string | null; total: number; backups: { name: string; size: number; createdAt: string }[]; spooled: number; database: string | null };
export function DataManagement({ ctx }: { ctx: Ctx }) {
  const [info, setInfo] = useState<LedgerInfo | null>(null);
  const [days, setDays] = useState<string>('');
  const [busy, setBusy] = useState('');
  const enabled = !!ctx.status.features?.maintenance;
  const { token, version, setError } = ctx;
  const load = useCallback(() => api<LedgerInfo>('/portal/api/ledger', token).then(i => { setInfo(i); setDays(i.retentionDays == null ? '' : String(i.retentionDays)); }).catch(e => setError(describeError(e))), [token, setError]);
  useEffect(() => { if (enabled) void load(); }, [load, enabled, version]);
  if (!enabled) return <><DataHeader />{ctx.status.features ? <div className="notice">当前数据库不支持本地维护（例如外部 PostgreSQL）；请使用数据库自己的备份工具。</div> : <Unavailable what="数据管理" />}</>;
  async function act(name: string, fn: () => Promise<unknown>) {
    setBusy(name);
    try { await fn(); await load(); } catch (e) { ctx.setError(describeError(e)); } finally { setBusy(''); }
  }
  const retention = days.trim() === '' ? null : Number(days);
  const retentionValid = retention === null || (Number.isInteger(retention) && retention >= 1 && retention <= 3650);
  return <>
    <DataHeader />
    {info && <div className="stats">
      <div className="card stat"><span>账本记录</span><strong>{info.total.toLocaleString()}</strong><small>最早 {info.oldest ? new Date(info.oldest).toLocaleDateString() : '—'}</small></div>
      <div className="card stat"><span>保留期限</span><strong>{info.retentionDays == null ? '永久' : `${info.retentionDays} 天`}</strong><small>{info.lastPurge ? `上次清理 ${new Date(info.lastPurge.at).toLocaleString()}，删除 ${info.lastPurge.deleted} 条` : '启动时及每 6 小时检查一次'}</small></div>
      <div className="card stat"><span>备份</span><strong>{info.backups.length}</strong><small>保留最近 10 份，位于 .local/backups</small></div>
      <div className={`card stat ${info.spooled ? 'accent-amber' : ''}`}><span>待写入队列</span><strong>{info.spooled}</strong><small>写入失败时暂存，每分钟重试</small></div>
    </div>}
    <div className="grid-two">
      <section className="card panel"><div className="panel-title"><div><h2>保留期限</h2><p>超过期限的请求记录会被删除；留空表示永久保留</p></div></div>
        <div className="inline-form"><input aria-label="保留天数" type="number" min={1} max={3650} placeholder="永久" value={days} onChange={e => setDays(e.target.value)} /><span className="muted">天</span>
          <button className="button" disabled={!retentionValid || busy !== ''} onClick={() => void act('retention', () => post('/portal/api/ledger/retention', ctx.token, { retentionDays: retention }))}>保存</button></div>
        <div className="actions"><button className="button ghost" disabled={info?.retentionDays == null || busy !== ''} onClick={() => { if (window.confirm(`立即删除 ${info?.retentionDays} 天前的请求记录？此操作不可撤销，建议先备份。`)) void act('purge', () => post('/portal/api/ledger/purge', ctx.token, { confirm: true })); }}>立即清理</button></div>
      </section>
      <section className="card panel"><div className="panel-title"><div><h2>备份与导出</h2><p>备份为数据库完整副本；CSV 只含请求元数据，不含对话内容</p></div></div>
        <div className="actions"><button className="button" disabled={busy !== ''} onClick={() => void act('backup', () => post('/portal/api/ledger/backup', ctx.token))}><Icon name="data" size={15} />{busy === 'backup' ? '备份中…' : '立即备份'}</button><button className="button" onClick={() => ctx.navigate('requests')}><Icon name="download" size={15} />去请求记录导出 CSV</button>
          {!!info?.spooled && <button className="button" disabled={busy !== ''} onClick={() => void act('flush', () => post('/portal/api/ledger/flush', ctx.token))}>立即重试写入</button>}</div>
        <div className="sub-list">{(info?.backups ?? []).map(b => <div className="sub-row" key={b.name}><div><strong className="mono">{b.name}</strong><small>{new Date(b.createdAt).toLocaleString()} · {bytes(b.size)}</small></div></div>)}</div>
        <details className="more"><summary>如何恢复</summary><p>停止 Gateway 后运行 <code>npm run ledger:restore -- .local\backups\&lt;文件&gt; .local\ledger-restored</code>，再用 <code>GATEWAY_DATA_DIR=.local\ledger-restored</code> 启动，或替换原文件夹。恢复命令不会覆盖已有文件夹。</p></details>
      </section>
    </div>
    {ctx.status.features?.capture && <CaptureStorage ctx={ctx} />}
  </>;
}

const size = (n: number) => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB` : bytes(n);
/** Space and retention for saved request/response bodies, separate from the ledger's own retention. */
function CaptureStorage({ ctx }: { ctx: Ctx }) {
  const [state, setState] = useState<CaptureState | null>(null);
  const [days, setDays] = useState('');
  const [gb, setGb] = useState('');
  const [busy, setBusy] = useState(false);
  // Only calls state setters, so it never changes.
  const apply = useCallback((s: CaptureState) => { setState(s); setDays(s.retentionDays == null ? '' : String(s.retentionDays)); setGb(s.maxBytes == null ? '' : String(Math.round(s.maxBytes / 1024 ** 3 * 100) / 100)); }, []);
  const { token, version, setError } = ctx;
  useEffect(() => {
    let active = true;
    void api<CaptureState>('/portal/api/capture', token).then(s => { if (active) apply(s); }).catch(e => { if (active) setError(describeError(e)); });
    return () => { active = false; };
  }, [token, version, setError, apply]);
  if (!state || state.retentionDays === undefined) return null;
  const retentionDays = days.trim() === '' ? null : Number(days);
  const maxBytes = gb.trim() === '' ? null : Math.round(Number(gb) * 1024 ** 3);
  const valid = (retentionDays === null || (Number.isInteger(retentionDays) && retentionDays >= 1 && retentionDays <= 3650)) && (maxBytes === null || (Number.isFinite(maxBytes) && maxBytes >= 64 * 1024 ** 2));
  const changed = retentionDays !== state.retentionDays || maxBytes !== state.maxBytes;
  async function act(fn: () => Promise<CaptureState>, confirm?: string) {
    if (confirm && !window.confirm(confirm)) return;
    setBusy(true);
    try { apply(await fn()); } catch (e) { ctx.setError(describeError(e)); } finally { setBusy(false); }
  }
  const usage = state.maxBytes ? Math.min(100, state.bytes / state.maxBytes * 100) : null;
  return <section className="card panel capture-storage">
    <div className="panel-title"><div><h2>请求/响应正文</h2><p>完整对话与图片占用空间远大于请求记录，因此单独设置保留期限与空间上限</p></div><span className={`pill ${state.enabled ? 'ok' : ''}`}>{state.enabled ? '记录中' : '已关闭'}</span></div>
    <div className="mini-stats">
      <div><span>已保存</span><strong>{state.count.toLocaleString()}</strong><small>最早 {state.oldest ? new Date(state.oldest).toLocaleString() : '—'}</small></div>
      <div><span>压缩后占用</span><strong>{size(state.bytes)}</strong>{usage != null ? <><div className={`meter ${usage > 90 ? 'bad' : usage > 70 ? 'warn' : ''}`}><span style={{ width: `${usage}%` }} /></div><small>上限 {size(state.maxBytes!)} 的 {Math.round(usage)}%</small></> : <small>无空间上限</small>}</div>
      <div><span>上次清理</span><strong>{state.lastCleanup ? state.lastCleanup.deleted.toLocaleString() : '—'}</strong><small>{state.lastCleanup ? `${new Date(state.lastCleanup.at).toLocaleString()} 删除的条数` : '启动时及每小时检查一次'}</small></div>
    </div>
    <div className="form-grid">
      <label>保留天数<input aria-label="正文保留天数" type="number" min={1} max={3650} placeholder="不限" value={days} onChange={e => setDays(e.target.value)} /></label>
      <label>空间上限（GB）<input aria-label="正文空间上限" type="number" min={0.0625} step={0.5} placeholder="不限" value={gb} onChange={e => setGb(e.target.value)} /></label>
    </div>
    <div className="actions">
      <button className="button" disabled={!valid || !changed || busy} onClick={() => void act(() => post<CaptureState>('/portal/api/capture/settings', ctx.token, { retentionDays, maxBytes }),
        '保存后会立即删除超过保留期限的正文，以及超出空间上限的最早正文。请求记录、用量与费用不受影响。确定保存？')}>保存并清理</button>
      <button className="button ghost" disabled={busy} onClick={() => void act(() => post<CaptureState>('/portal/api/capture/cleanup', ctx.token))}>立即按当前规则清理</button>
    </div>
    <p className="muted small">先删除超过保留天数的正文，再从最早的开始删除，直到总量低于空间上限。只删除正文，请求记录、用量与费用不受影响；账本自身的保留期限也会删除对应正文。删除的空间会被之后的写入复用，数据库文件本身不会立即变小。留空表示不限制。</p>
  </section>;
}
function DataHeader() {
  return <div className="heading"><div><p className="eyebrow">Data management</p><h1>数据管理</h1><p className="muted">本地账本的保留期限、备份、导出与写入兜底队列。</p></div></div>;
}
