import { useEffect, useState } from 'react';
import { describeEstimate, estimatedTpot } from '../metrics';
import { Icon, Segmented, StatusPill, Switch } from '../ui';
import { api, authHeaders, bytes, describeError, describeThinking, fmt, ms, post, sourceLabel, thinkingModeLabel, type Attempt, type Ctx } from '../lib';
import { RequestDetails, type CaptureState } from './RequestDetails';

const PAGE = 20;
type StatusFilter = 'all' | 'ok' | 'error';

/**
 * Pages are fetched from the ledger with filters applied in the database. When the running Gateway is
 * older (no `total` in the response), the same filters and paging are applied to what it returned.
 */
export function Requests({ ctx }: { ctx: Ctx }) {
  const [model, setModel] = useState('all');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [app, setApp] = useState('all');
  const [apps, setApps] = useState<string[]>([]);
  const [page, setPage] = useState(0);
  const online = !!ctx.status.online;
  const [result, setResult] = useState<{ rows: Attempt[]; total: number; server: boolean } | null>(null);
  const [selected, setSelected] = useState<Attempt | null>(null);
  const [capture, setCapture] = useState<CaptureState | null>(null);
  const captureSupported = !!ctx.status.features?.capture;
  useEffect(() => {
    if (!captureSupported) return;
    let active = true;
    void api<CaptureState>('/portal/api/capture', ctx.token).then(v => { if (active) setCapture(v); }).catch(() => {});
    return () => { active = false; };
  }, [ctx.token, ctx.version, captureSupported]);
  async function toggleCapture(on: boolean) {
    try { setCapture(await post<CaptureState>('/portal/api/capture/settings', ctx.token, { enabled: on })); }
    catch (e) { ctx.setError(describeError(e)); }
  }
  async function clearCaptures() {
    if (!window.confirm('删除数据库中保存的全部请求/响应正文？\n\n只删除正文与请求头，不影响请求记录、用量与费用统计。此操作不可撤销。')) return;
    try { setCapture(await post<CaptureState>('/portal/api/capture/clear', ctx.token, { confirm: true })); }
    catch (e) { ctx.setError(describeError(e)); }
  }
  const { token, version, setError } = ctx;
  // Online: filter by calling app.
  useEffect(() => {
    if (!online) return;
    let active = true;
    void api<{ apps: { appId: string }[] }>('/portal/api/apps', token).then(r => { if (active) setApps(r.apps.map(a => a.appId)); }).catch(() => {});
    return () => { active = false; };
  }, [online, token]);
  const filters = { ...(model !== 'all' ? { model } : {}), ...(status !== 'all' ? { status } : {}), ...(online && app !== 'all' ? { app } : {}) };
  const filterKey = new URLSearchParams(filters).toString();
  useEffect(() => {
    let active = true;
    const q = new URLSearchParams({ limit: String(PAGE), offset: String(page * PAGE) });
    for (const [k, v] of new URLSearchParams(filterKey)) q.set(k, v);
    void (async () => {
      const r = await api<{ data: Attempt[]; total?: number }>(`/portal/api/requests?${q}`, token);
      if (typeof r.total === 'number') { if (active) setResult({ rows: r.data, total: r.total, server: true }); return; }
      // Older backend: it honoured only `limit`, so fetch a larger window and page locally.
      const all = (await api<{ data: Attempt[] }>('/portal/api/requests?limit=1000', token)).data;
      const filtered = all.filter(a => (model === 'all' || a.model_id === model) && (status === 'all' || (status === 'ok') === (a.status === 'success')));
      if (active) setResult({ rows: filtered.slice(page * PAGE, (page + 1) * PAGE), total: filtered.length, server: false });
    })().catch(e => { if (active) setError(describeError(e)); });
    return () => { active = false; };
  }, [token, version, setError, model, status, page, filterKey]);
  const pages = Math.max(1, Math.ceil((result?.total ?? 0) / PAGE));
  async function exportCsv() {
    try {
      const q = new URLSearchParams(filters);
      const res = await fetch(`/portal/api/requests.csv?${q}`, { headers: authHeaders(ctx.token), cache: 'no-store' });
      if (!res.ok) throw new Error(res.status === 404 ? '当前运行的 Gateway 尚不支持导出；下次启动后可用。' : `导出失败 (${res.status})`);
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = url; a.download = `ai-gateway-requests-${new Date().toISOString().slice(0, 10)}.csv`; a.click();
      // Revoking right after click() can cancel the download in some browsers.
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      const cut = res.headers.get('x-aigw-truncated');
      if (cut) ctx.setError(`记录较多，只导出了最新的 ${cut} 条；请用模型或状态筛选后分批导出。`);
    } catch (e) { ctx.setError(describeError(e)); }
  }
  return <>
    <div className="heading"><div><p className="eyebrow">Observability</p><h1>请求记录</h1><p className="muted">{result ? `${result.server ? '账本中' : '最近返回的'}共 ${result.total.toLocaleString()} 条符合条件的请求。` : '加载中…'}未知用量不是零；费用按价格表估算，不是 Azure 账单。</p></div>
      <button className="button" onClick={() => void exportCsv()}><Icon name="download" size={15} />导出 CSV</button></div>
    <div className="toolbar">
      {online && <select aria-label="按接入方筛选" value={app} onChange={e => { setApp(e.target.value); setPage(0); }}><option value="all">全部接入方</option>{apps.map(id => <option key={id} value={id}>{id}</option>)}</select>}
      <select aria-label="按模型筛选" value={model} onChange={e => { setModel(e.target.value); setPage(0); }}><option value="all">全部模型</option>{ctx.status.models.map(m => <option key={m.id} value={m.id}>{m.id}</option>)}</select>
      <Segmented label="按状态筛选" value={status} onChange={v => { setStatus(v); setPage(0); }} options={[['all', '全部'], ['ok', '成功'], ['error', '失败与中断']] as const} />
      {capture && <span className="capture-toggle" title="保存每次请求的完整请求与响应（含对话内容），认证头始终脱敏；随账本保留期限清理，并包含在账本备份中。"><Switch checked={capture.enabled} onChange={on => void toggleCapture(on)}>记录请求/响应正文</Switch><small className="cell-muted">{capture.storage === 'database' ? '数据库' : '内存'} · {capture.count.toLocaleString()} 条 · 压缩后 {bytes(capture.bytes)}{capture.failed ? ` · ${capture.failed} 条写入失败` : ''}</small>{capture.count > 0 && <button className="button small ghost" onClick={() => void clearCaptures()}>清除正文</button>}</span>}
      <details className="more inline"><summary>指标定义</summary><p>TTFB：收到首个响应体字节。TTFT：首个有效内容（文本、thinking、工具参数或工具调用开始，不含心跳）。TTLT：最后一个有效内容。TPOT(估)：(TTLT−TTFT)÷(输出 token−1)，输出含推理 token，是平均值而非逐 token 实测。</p></details>
    </div>
    <section className="card table-card"><table><thead><tr><th>时间</th><th>模型</th><th>状态</th><th className="num">TTFB</th><th className="num">TTFT</th><th className="num">TTLT</th><th className="num">总耗时</th><th className="num">TPOT(估)</th><th className="num">输入 / 缓存 / 输出</th><th className="num">估算费用</th><th>Thinking</th></tr></thead><tbody>{(result?.rows ?? []).map(a => {
      const tpot = estimatedTpot(a);
      const meta = a.upstream_meta;
      const when = new Date(a.created_at);
      const rl = meta?.rateLimit;
      return <tr key={a.attempt_id} className="clickable" tabIndex={0} aria-label={`查看 ${a.model_id} 请求详情`} onClick={() => setSelected(a)} onKeyDown={e => { if (e.key === 'Enter') setSelected(a); }}><td title={when.toLocaleString()}>{when.toLocaleDateString(undefined, { month: '2-digit', day: '2-digit' })} <span className="time">{when.toLocaleTimeString(undefined, { hour12: false })}</span></td>
        <td><strong className="cell-title">{a.model_id}{a.purpose === 'benchmark' && <span className="pill tiny">测速</span>}</strong>{meta?.servedModel && <small className="served" title={`上游 x-ms-served-model：${meta.servedModel}`}>{meta.servedModel}</small>}{online && a.caller && <small className="mono" title="调用方">{a.caller}</small>}</td>
        <td><StatusPill status={a.status} />{a.error_code && a.error_code !== a.status && <small className="error-code">{a.error_code}</small>}</td>
        <td className="num">{ms(a.ttfb_ms)}</td><td className="num">{ms(a.first_content_ms)}</td><td className="num">{ms(a.last_content_ms)}</td><td className="num">{ms(a.duration_ms)}</td><td className="num">{tpot == null ? '—' : `${tpot.toFixed(1)} ms`}</td>
        <td className="num" title={`完整性：${a.completeness}；推理 ${fmt(a.usage.reasoning)}；缓存写入 ${fmt(a.usage.cacheCreation)}${rl ? `；剩余 tokens ${fmt(rl.remainingTokens)} / 请求 ${fmt(rl.remainingRequests)}` : ''}`}>{a.usage.input == null && a.usage.output == null ? '—' : <>{fmt(a.usage.input)} / {fmt(a.usage.cachedInput)} / {fmt(a.usage.output)}</>}</td>
        <td className="num" title={a.estimate ? [a.estimate.source ? sourceLabel[a.estimate.source] : '', ...a.estimate.notes].filter(Boolean).join('；') : ''}>{describeEstimate(a.estimate)}</td>
        <td><span className="cell-muted" title={a.thinking ? `客户端 thinking：${thinkingModeLabel[a.thinking.clientMode ?? ''] ?? '未知'}；策略：${a.thinking.policy}；丢弃块：${a.thinking.droppedThinking ?? '未知'}` : ''}>{describeThinking(a.thinking)}</span></td></tr>;
    })}</tbody></table>{result && !result.rows.length && <div className="empty">{model === 'all' && status === 'all' ? '暂无请求记录' : '没有符合筛选条件的请求'}</div>}
      {pages > 1 && <div className="pager"><span>第 {page + 1} / {pages} 页</span><div className="actions"><button className="button small" disabled={page === 0} onClick={() => setPage(page - 1)}>上一页</button><button className="button small" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>下一页</button></div></div>}
    </section>
    {selected && <RequestDetails ctx={ctx} attempt={selected} captureSupported={captureSupported} onClose={() => setSelected(null)} />}
  </>;
}
