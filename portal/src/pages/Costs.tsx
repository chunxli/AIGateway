import { useEffect, useState } from 'react';
import { Icon, useModal } from '../ui';
import { api, describeError, post, type CostAlert, type Ctx } from '../lib';

type CostResult = { connectionId: string; subscriptionId: string; month: string; queriedAt: string; status: 'ok' | 'failed'; error: string | null; total: number | null; currency: string | null; byService: { service: string; cost: number }[]; refreshError?: { at: string; error: string } | null };
type Row = { connectionId: string; label: string; subscriptionId: string; connectionState: string; threshold: number | null; result: CostResult | null };
export type CostState = { month: string; subscriptions: Row[]; alerts: CostAlert[] };

export const amount = (n: number | null | undefined, currency: string | null | undefined) =>
  n == null ? '未知' : `${currency ? `${currency} ` : ''}${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function Costs({ ctx }: { ctx: Ctx }) {
  const [state, setState] = useState<CostState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const enabled = !!ctx.status.features?.costs;
  const { token, version: dataVersion, setError } = ctx;
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void api<CostState>('/portal/api/costs', token).then(v => { if (active) setState(v); }).catch(e => { if (active) setError(describeError(e)); });
    return () => { active = false; };
  }, [token, setError, enabled, dataVersion]);
  if (!ctx.status.features?.costs) return <><Header /><div className="notice">{ctx.status.mode === 'azure' ? '订阅费用需要新版 Gateway 后端；重启 Gateway 后即可使用。' : '订阅费用只在 Azure 模式下可用。'}</div></>;

  async function refresh(connectionId?: string) {
    setBusy(connectionId ?? 'all');
    try { setState(await post<CostState>('/portal/api/costs/refresh', ctx.token, connectionId ? { connectionId } : {})); await ctx.reload(); }
    catch (e) { ctx.setError(describeError(e)); }
    finally { setBusy(null); }
  }
  async function save(row: Row) {
    const raw = (drafts[row.connectionId] ?? '').trim();
    const threshold = raw === '' ? null : Number(raw);
    if (threshold !== null && !(Number.isFinite(threshold) && threshold > 0)) { ctx.setError('阈值必须是大于 0 的金额，留空表示不设阈值。'); return; }
    try {
      setState(await post<CostState>('/portal/api/costs/threshold', ctx.token, { connectionId: row.connectionId, threshold }));
      setDrafts(d => Object.fromEntries(Object.entries(d).filter(([k]) => k !== row.connectionId)));
      await ctx.reload();
    } catch (e) { ctx.setError(describeError(e)); }
  }
  const rows = state?.subscriptions ?? [];
  return <>
    <Header action={<button className="primary" disabled={!!busy || !rows.length} onClick={() => void refresh()}><Icon name="refresh" size={15} />{busy === 'all' ? '查询中…' : '刷新已设阈值的订阅'}</button>} />
    <div className="notice"><strong>口径：</strong>Azure Cost Management 本月至今的实际费用（ActualCost，订阅计费币种）。按 UTC 日历月统计（月初北京时间 0–8 点仍属上月），数据通常延迟数小时，可能被后续调整，不等于最终账单，也不包含尚未上报的用量。查询是只读的，使用各订阅自己的连接身份，需要 Cost Management Reader 或 Reader 角色。Gateway 每 6 小时自动刷新设置了阈值的订阅；超过阈值时在页面弹窗提醒，同一月份同一阈值只提醒一次。</div>
    {state?.alerts.map(a => <div className="banner warn" key={a.connectionId}><Icon name="alert" size={16} /><div><strong>{a.label}</strong> 本月费用 {amount(a.total, a.currency)} 已超过阈值 {amount(a.threshold, a.currency)}</div></div>)}
    <div className="cost-grid">
      {rows.map(row => {
        const r = row.result;
        const current = r && r.month === state?.month ? r : null;
        const over = current?.total != null && row.threshold != null && current.total >= row.threshold;
        const share = current?.total != null && row.threshold ? Math.min(100, current.total / row.threshold * 100) : null;
        const draft = drafts[row.connectionId] ?? (row.threshold == null ? '' : String(row.threshold));
        return <section className={`card panel cost-card ${over ? 'over' : ''}`} key={row.connectionId}>
          <div className="panel-title"><div><h2>{row.label}</h2><p className="mono">{row.subscriptionId}</p></div>
            <button className="button small" disabled={!!busy} onClick={() => void refresh(row.connectionId)}><Icon name="refresh" size={14} />{busy === row.connectionId ? '查询中…' : '查询'}</button></div>
          <div className="cost-total"><span title="Cost Management 按 UTC 日期统计，月份边界为 UTC 0 点（北京时间 8 点）">本月至今（{state?.month}，UTC 日历月）</span><strong>{current?.status === 'ok' ? amount(current.total, current.currency) : '—'}</strong>
            {current && <small>更新于 {new Date(current.queriedAt).toLocaleString()}</small>}
            {!current && <small>{r ? `上次结果属于 ${r.month}，请重新查询` : '尚未查询'}</small>}</div>
          {current?.status === 'failed' && <p className="warning inset">{current.error}</p>}
          {current?.refreshError && <p className="warning inset">{new Date(current.refreshError.at).toLocaleString()} 刷新失败：{current.refreshError.error} 上方仍显示上次成功的结果。</p>}
          {share != null && <div className="threshold-meter"><div className={`meter ${over ? 'bad' : share > 80 ? 'warn' : ''}`}><span style={{ width: `${share}%` }} /></div><small>{Math.round(current!.total! / row.threshold! * 100)}% 的阈值</small></div>}
          <div className="inline-form">
            <input aria-label={`${row.label} 费用阈值`} inputMode="decimal" placeholder="阈值（不设留空）" value={draft} onChange={e => setDrafts(d => ({ ...d, [row.connectionId]: e.target.value }))} />
            <span className="cell-muted">{current?.currency ?? '计费币种'}</span>
            <button className="button small" disabled={draft === (row.threshold == null ? '' : String(row.threshold))} onClick={() => void save(row)}>保存阈值</button>
          </div>
          {!!current?.byService.length && <table className="compact"><thead><tr><th>服务</th><th className="num">费用</th></tr></thead><tbody>
            {current.byService.map(s => <tr key={s.service}><td>{s.service}</td><td className="num">{amount(s.cost, current.currency)}</td></tr>)}
          </tbody></table>}
        </section>;
      })}
      {!rows.length && <div className="card panel empty">尚未配置订阅。请在“资源盘点”页添加订阅连接。</div>}
    </div>
    {ctx.status.features?.reconcile && rows.length > 0 && <Reconcile ctx={ctx} rows={rows} version={state?.subscriptions.map(r => r.result?.queriedAt).join() ?? ''} />}
  </>;
}
function Header({ action }: { action?: React.ReactNode }) {
  return <div className="heading"><div><p className="eyebrow">Subscription cost</p><h1>订阅费用</h1><p className="muted">按订阅查询 Azure 已上报的本月费用，并设置超额提醒阈值。</p></div>{action}</div>;
}

/** App-level popup for subscriptions whose month-to-date cost has passed their threshold. */
export function CostAlertDialog({ alerts, onAcknowledge, onView }: { alerts: CostAlert[]; onAcknowledge: () => void; onView: () => void }) {
  // No Escape: closing this alert means acknowledging it, which should be a deliberate click.
  const modal = useModal<HTMLDivElement>();
  return <div className="modal-backdrop">
    <div ref={modal} tabIndex={-1} className="modal card" role="alertdialog" aria-modal="true" aria-label="费用超过阈值">
      <div className="modal-head"><h2><Icon name="alert" size={18} /> 订阅费用超过阈值</h2></div>
      {alerts.map(a => <div className="sub-row" key={a.connectionId}><div><strong>{a.label}</strong><small>{a.month} 本月至今</small></div><div className="num"><strong className="bad-text">{amount(a.total, a.currency)}</strong><small> / 阈值 {amount(a.threshold, a.currency)}</small></div></div>)}
      <p className="muted small">金额来自 Azure Cost Management，存在数小时延迟，不是最终账单。确认后同一月份、同一阈值不再提醒。</p>
      <div className="modal-actions"><button className="button ghost" onClick={onView}>查看费用</button><button className="primary" onClick={onAcknowledge}>知道了</button></div>
    </div>
  </div>;
}

type ReconcileRow = { resourceId: string; name: string | null; location: string | null; azureCost: number | null; gatewayEstimate: number; requests: number; unpriced: number; models: string[]; difference: number | null };
type Reconciliation = { month: string; currency: string | null; gatewayCurrency: string | null; queriedAt: string | null; rows: ReconcileRow[]; unmatched: { requests: number; estimate: number }; ledgerTruncated: boolean };

/** Per-resource comparison of Azure-reported cost with Gateway request-level estimates for the same UTC month. */
function Reconcile({ ctx, rows, version }: { ctx: Ctx; rows: Row[]; version: string }) {
  const [connectionId, setConnectionId] = useState(rows[0]!.connectionId);
  const [data, setData] = useState<Reconciliation | null>(null);
  const { token, version: dataVersion, setError } = ctx;
  const [onlyGateway, setOnlyGateway] = useState(true);
  useEffect(() => {
    let active = true;
    setData(null);
    void api<Reconciliation>(`/portal/api/costs/reconcile?connectionId=${encodeURIComponent(connectionId)}`, token).then(d => { if (active) setData(d); }).catch(e => { if (active) setError(describeError(e)); });
    return () => { active = false; };
  }, [connectionId, version, dataVersion, token, setError]);
  const shown = (data?.rows ?? []).filter(r => !onlyGateway || r.requests > 0);
  const sameCurrency = !!data?.currency && data.currency === data.gatewayCurrency;
  const totals = shown.reduce((t, r) => ({ azure: t.azure + (r.azureCost ?? 0), est: t.est + r.gatewayEstimate, req: t.req + r.requests }), { azure: 0, est: 0, req: 0 });
  return <section className="card table-card reconcile">
    <div className="panel-title"><div><h2>按资源对账</h2><p>Azure 已上报费用 与 经过 Gateway 的请求级估算（{data?.month ?? '本月'}，UTC 日历月）</p></div>
      <div className="row-actions"><select aria-label="对账订阅" value={connectionId} onChange={e => setConnectionId(e.target.value)}>{rows.map(r => <option key={r.connectionId} value={r.connectionId}>{r.label}</option>)}</select>
        <label className="check inline"><input type="checkbox" checked={onlyGateway} onChange={e => setOnlyGateway(e.target.checked)} />只看有 Gateway 请求的资源</label></div></div>
    {!data ? <div className="empty">加载中…</div> : <>
      {!data.queriedAt && <p className="warning inset">该订阅本月尚未成功查询费用，只能显示 Gateway 估算。先在上方点击“查询”。</p>}
      {data.ledgerTruncated && <p className="warning inset">本月 Gateway 请求超过 10,000 条，估算只统计了最近的 10,000 条。</p>}
      <table><thead><tr><th>资源</th><th>区域</th><th>Gateway 模型</th><th className="num">请求数</th><th className="num">Azure 已上报</th><th className="num">Gateway 估算</th><th className="num">差额（上报 − 估算）</th></tr></thead><tbody>
        {shown.map(r => <tr key={r.resourceId}><td><strong className="cell-title" title={r.resourceId}>{r.name}</strong></td><td>{r.location ?? '未知'}</td>
          <td>{r.models.length ? r.models.map(m => <span key={m} className="pill tiny">{m}</span>) : <span className="cell-muted">—</span>}</td>
          <td className="num">{r.requests.toLocaleString()}{r.unpriced > 0 && <small>{r.unpriced} 条无价格</small>}</td>
          <td className="num">{r.azureCost === null ? <span className="cell-muted" title="Cost Management 尚未上报该资源本月的费用">未上报</span> : amount(r.azureCost, data.currency)}</td>
          <td className="num">{r.requests ? amount(r.gatewayEstimate, data.gatewayCurrency) : '—'}</td>
          <td className={`num ${r.difference != null && r.difference < 0 ? 'cell-muted' : ''}`}>{r.difference === null ? '—' : amount(r.difference, data.currency)}</td></tr>)}
        {!!shown.length && <tr className="total-row"><td colSpan={3}><strong>合计</strong></td><td className="num">{totals.req.toLocaleString()}</td><td className="num">{amount(totals.azure, data.currency)}</td><td className="num">{totals.req ? amount(totals.est, data.gatewayCurrency) : '—'}</td><td className="num">{sameCurrency && totals.req ? amount(totals.azure - totals.est, data.currency) : '—'}</td></tr>}
      </tbody></table>
      {!shown.length && <div className="empty">{onlyGateway ? '该订阅本月没有经过 Gateway 的请求。' : '没有 Foundry 资源的费用或请求。'}</div>}
      <p className="muted small inset-note">差额是正常现象，不代表计费错误：Azure 上报通常延迟 8–72 小时（近期请求的估算已计入，上报可能还没到，差额会偏负）；未经过 Gateway 的调用、预置/固定费用、折扣与合同价只出现在上报中；估算依赖价格表准确度。资源按资源盘点的最近一次同步匹配{data.unmatched.requests ? `；另有 ${data.unmatched.requests} 条 Gateway 请求（估算 ${amount(data.unmatched.estimate, data.gatewayCurrency)}）的资源不在任何订阅的盘点中，未计入` : ''}。{!sameCurrency && data.currency && data.gatewayCurrency ? ` 上报币种 ${data.currency} 与价格表币种 ${data.gatewayCurrency} 不同，不计算差额。` : ''}</p>
    </>}
  </section>;
}
