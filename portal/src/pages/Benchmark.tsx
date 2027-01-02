import { useEffect, useState } from 'react';
import { money } from '../metrics';
import { Icon, Segmented } from '../ui';
import { api, describeError, ms, post, type Ctx } from '../lib';
import { Unavailable } from './Operations';

type Summary = { attempts: number; success: number; errors: Record<string, number>; estimatedCost: number; currency: string | null; unknownCost: number; ttfbP50: number | null; ttftP50: number | null; ttftP95: number | null; ttltP50: number | null; durationP50: number | null; stopReason: string | null };
type Run = { id: string; createdAt: string; status: 'running' | 'completed' | 'stopped' | 'cancelled' | 'failed'; worstCaseUsd: number; summary: Summary;
  params: { modelId: string; requests: number; concurrency: number; maxOutputTokens: number; prompt: string; budgetUsd: number; suiteId?: string; suiteMode?: 'parallel' | 'sequential'; suiteBudgetUsd?: number } };
type Estimate = { worstCaseUsd: number; perRequestUsd: number; models?: { modelId: string; worstCaseUsd: number }[] };
type Mode = 'parallel' | 'sequential';
const stopReasons: Record<string, string> = { budget: '达到预算上限', cancelled: '已手动取消', consecutive_errors: '连续两次失败', http_401: '上游认证失败 (401)', http_403: '无权限 (403)', http_429: '触发限流 (429)', internal_error: '内部错误' };
const runStatus: Record<Run['status'], string> = { running: '运行中', completed: '完成', stopped: '已停止', cancelled: '已取消', failed: '失败' };
const modeLabel: Record<Mode, string> = { parallel: '并行', sequential: '串行' };
const statusTone = (s: Run['status']) => s === 'completed' ? 'ok' : s === 'running' ? 'warn' : 'bad';

function StatusCell({ run }: { run: Run }) {
  return <><span className={`pill ${statusTone(run.status)}`}>{runStatus[run.status]}</span>{run.summary.stopReason && <small>{stopReasons[run.summary.stopReason] ?? run.summary.stopReason}</small>}</>;
}
function Done({ run }: { run: Run }) {
  return <>{run.summary.success} / {run.summary.attempts}{Object.keys(run.summary.errors).length > 0 && <small>{Object.entries(run.summary.errors).map(([k, v]) => `${k}×${v}`).join(' ')}</small>}</>;
}
const cost = (r: Run) => r.summary.attempts ? money(r.summary.estimatedCost, r.summary.currency ?? 'USD') : '—';

/** Side-by-side comparison of one suite, fastest TTFT first; bars are relative to the slowest. */
function SuiteCard({ runs, onCancel }: { runs: Run[]; onCancel: (id: string) => void }) {
  const first = runs[0]!;
  const sorted = [...runs].sort((a, b) => (a.summary.ttftP50 ?? Infinity) - (b.summary.ttftP50 ?? Infinity));
  const max = Math.max(1, ...runs.map(r => r.summary.ttltP50 ?? r.summary.ttftP50 ?? 0));
  const running = runs.some(r => r.status === 'running');
  const spent = runs.reduce((n, r) => n + (r.summary.attempts ? r.summary.estimatedCost : 0), 0);
  return <section className="card table-card suite-card">
    <div className="panel-title"><div><h2>{runs.length} 个部署 · {modeLabel[first.params.suiteMode ?? 'sequential']}测速</h2>
      <p>{new Date(first.createdAt).toLocaleString()} · 每个部署 {first.params.requests} 次 · 并发 {first.params.concurrency} · 输出 ≤{first.params.maxOutputTokens} · {first.params.prompt === 'short' ? '短' : '中'}提示 · 总预算 {money(first.params.suiteBudgetUsd ?? first.params.budgetUsd, 'USD')} · 已估算 {money(spent, 'USD')}</p></div>
      {running && <button className="button small" onClick={() => onCancel(first.id)}><Icon name="stop" size={13} />取消全部</button>}</div>
    <table><thead><tr><th>部署</th><th>状态</th><th className="num">完成</th><th className="num">TTFB P50</th><th className="num">TTFT P50 / P95</th><th className="num">TTLT P50</th><th className="bar-col">TTFT / TTLT</th><th className="num">估算费用</th></tr></thead><tbody>
      {sorted.map((r, i) => <tr key={r.id}>
        <td><strong className="cell-title">{r.params.modelId}</strong>{i === 0 && r.summary.ttftP50 != null && runs.length > 1 && <span className="pill ok tiny">最快</span>}</td>
        <td><StatusCell run={r} /></td><td className="num"><Done run={r} /></td>
        <td className="num">{ms(r.summary.ttfbP50)}</td><td className="num">{ms(r.summary.ttftP50)} <span className="cell-muted">/ {ms(r.summary.ttftP95)}</span></td><td className="num">{ms(r.summary.ttltP50)}</td>
        <td className="bar-col">{r.summary.ttftP50 != null ? <div className="latency-bar" title={`TTFT ${ms(r.summary.ttftP50)} · TTLT ${ms(r.summary.ttltP50)}`}>
          <span className="ttlt" style={{ width: `${(r.summary.ttltP50 ?? r.summary.ttftP50) / max * 100}%` }} /><span className="ttft" style={{ width: `${r.summary.ttftP50 / max * 100}%` }} /></div> : <span className="cell-muted">—</span>}</td>
        <td className="num">{cost(r)}{r.summary.unknownCost > 0 && <small>{r.summary.unknownCost} 次未知</small>}</td></tr>)}
    </tbody></table>
    {first.params.suiteMode === 'parallel' && <p className="muted small inset-note">并行模式下各部署同时运行，适合比较同一时刻的表现；本机网络与 Gateway 共享，延迟可能略高于单独测速。</p>}
  </section>;
}

export function Benchmark({ ctx }: { ctx: Ctx }) {
  const models = ctx.status.models.filter(m => m.protocol === 'messages' || m.protocol === 'responses');
  const [runs, setRuns] = useState<Run[]>([]);
  const [selected, setSelected] = useState<string[]>(() => models[0] ? [models[0].id] : []);
  const [mode, setMode] = useState<Mode>('parallel');
  const [form, setForm] = useState({ requests: 3, concurrency: 1, maxOutputTokens: 128, prompt: 'short', budgetUsd: 1 });
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [estimateError, setEstimateError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const enabled = !!ctx.status.features?.benchmark;
  const running = runs.some(r => r.status === 'running');
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const load = () => api<{ runs: Run[] }>('/portal/api/benchmarks', ctx.token).then(r => { if (active) setRuns(r.runs); }).catch(() => {});
    void load();
    const timer = window.setInterval(() => { if (running) void load(); }, 1500);
    return () => { active = false; window.clearInterval(timer); };
  }, [ctx.token, enabled, running]);
  const body = { ...form, modelIds: models.map(m => m.id).filter(id => selected.includes(id)), mode };
  // The estimate re-runs when the request content changes, not when a new but equal object is built.
  const bodyKey = JSON.stringify(body);
  const token = ctx.token;
  useEffect(() => {
    if (!enabled) return;
    const body = JSON.parse(bodyKey) as typeof form & { modelIds: string[]; mode: typeof mode };
    setConfirm(false);
    if (!body.modelIds.length) { setEstimate(null); setEstimateError('请至少选择一个部署'); return; }
    // A slower earlier estimate must not overwrite a newer one: the start button relies on it.
    let active = true;
    const t = window.setTimeout(() => {
      void post<Estimate>('/portal/api/benchmarks/estimate', token, body)
        .then(e => { if (active) { setEstimate(e); setEstimateError(''); } })
        .catch(e => { if (active) { setEstimate(null); setEstimateError(describeError(e)); } });
    }, 250);
    return () => { active = false; window.clearTimeout(t); };
  }, [bodyKey, enabled, token]);
  if (!enabled) return <><BenchHeader /><Unavailable what="主动测速" /></>;
  const set = (k: keyof typeof form, v: string | number) => setForm(f => ({ ...f, [k]: v }));
  const toggle = (id: string) => setSelected(s => s.includes(id) ? s.filter(x => x !== id) : [...s, id]);
  const overBudget = !!estimate && estimate.worstCaseUsd > form.budgetUsd;
  const total = body.modelIds.length * form.requests;
  const perModel = new Map(estimate?.models?.map(m => [m.modelId, m.worstCaseUsd]) ?? []);
  async function start() {
    try { const r = await post<{ runs?: Run[]; run: Run }>('/portal/api/benchmarks', ctx.token, { ...body, confirm: true }); setRuns(rs => [...(r.runs ?? [r.run]), ...rs]); setConfirm(false); }
    catch (e) { ctx.setError(describeError(e)); }
  }
  async function cancel(id: string) {
    try { await post(`/portal/api/benchmarks/${id}/cancel`, ctx.token); } catch (e) { ctx.setError(describeError(e)); }
  }
  // Group runs started together; the most recent suites are shown as comparison cards.
  const suites = [...runs.reduce((m, r) => { if (r.params.suiteId) m.set(r.params.suiteId, [...(m.get(r.params.suiteId) ?? []), r]); return m; }, new Map<string, Run[]>()).values()].slice(0, 3);
  return <>
    <BenchHeader />
    <div className="notice"><strong>手动触发、有预算：</strong>测速请求会真实调用上游并产生费用，与普通请求一样经过额度检查并记入账本（标记为“测速”）。启动前按“每次都用满输出上限”估算全部所选部署的最坏费用之和，超过总预算则不允许启动。单个部署遇到 401/403/429 或连续两次失败只停止该部署；总预算耗尽或手动取消会停止全部。不会自动重试，也不会定时运行。</div>
    <div className="grid-main">
      <section className="card panel">
        <div className="panel-title"><div><h2>新建测速</h2><p>固定的合成提示词，不含用户数据</p></div></div>
        <div className="model-picker">
          <div className="picker-head"><strong>部署（{body.modelIds.length} / {models.length}）</strong><span className="spacer" />
            <button className="button small ghost" onClick={() => setSelected(models.map(m => m.id))}>全选</button><button className="button small ghost" onClick={() => setSelected([])}>清空</button></div>
          <div className="picker-list">{models.map(m => <label key={m.id} className={`picker-item ${selected.includes(m.id) ? 'on' : ''}`}>
            <input type="checkbox" checked={selected.includes(m.id)} onChange={() => toggle(m.id)} />
            <span><strong>{m.id}</strong><small>{m.protocol === 'messages' ? 'Messages' : 'Responses'} · {m.resource} / {m.deployment}</small></span>
            {perModel.has(m.id) && <small className="cell-muted">≤ {money(perModel.get(m.id)!, 'USD')}</small>}</label>)}</div>
        </div>
        {body.modelIds.length > 1 && <div className="mode-row"><span>执行方式</span><Segmented label="执行方式" value={mode} onChange={setMode} options={[['parallel', '并行（同时）'], ['sequential', '串行（依次）']] as const} />
          <small className="cell-muted">{mode === 'parallel' ? '所有部署同时开始，比较同一时刻的表现' : '按列表顺序逐个测速，互不干扰'}</small></div>}
        <div className="form-grid">
          <label>提示词规模<select value={form.prompt} onChange={e => set('prompt', e.target.value)}><option value="short">短（约 30 tokens）</option><option value="medium">中（约 700 tokens）</option></select></label>
          <label>每个部署请求次数<input type="number" min={1} max={50} value={form.requests} onChange={e => set('requests', Number(e.target.value))} /></label>
          <label>每个部署并发<input type="number" min={1} max={4} value={form.concurrency} onChange={e => set('concurrency', Number(e.target.value))} /></label>
          <label>单次输出上限 tokens<input type="number" min={16} max={2048} value={form.maxOutputTokens} onChange={e => set('maxOutputTokens', Number(e.target.value))} /></label>
          <label>总预算（USD）<input type="number" min={0.01} max={50} step={0.01} value={form.budgetUsd} onChange={e => set('budgetUsd', Number(e.target.value))} /></label>
        </div>
        <div className={`estimate ${overBudget || estimateError ? 'bad' : ''}`}>{estimateError ? estimateError : estimate ? <>最坏情况合计约 <strong>{money(estimate.worstCaseUsd, 'USD')}</strong>{overBudget ? '，超过总预算' : `，总预算 ${money(form.budgetUsd, 'USD')}`}</> : '估算中…'}</div>
        <label className="check"><input type="checkbox" checked={confirm} onChange={e => setConfirm(e.target.checked)} />我确认将对 {body.modelIds.length} 个部署{body.modelIds.length > 1 ? `${modeLabel[mode]}` : ''}发起共 {total} 次真实付费请求，并受上述预算与停止条件约束。</label>
        <div className="actions"><button className="primary" disabled={!confirm || running || !estimate || overBudget || !body.modelIds.length} onClick={() => void start()}><Icon name="benchmark" size={16} />开始测速</button>{running && <span className="muted">已有测速在运行</span>}</div>
      </section>
      <section className="card panel"><div className="panel-title"><div><h2>指标说明</h2><p>来自账本中本次测速的请求</p></div></div>
        <p className="muted">TTFB/TTFT/TTLT 与“性能”页定义相同。测速固定了提示词、输出上限、推理强度（低）和并发，因此同一部署不同时间的结果更可比；不同模型间仍受模型差异影响。测试位置为本机到 Azure 的网络路径。</p>
        <p className="muted">并行：所有部署同时开始，适合比较同一时刻的表现。串行：逐个运行，避免部署之间互相影响本机带宽，耗时更长。</p>
      </section>
    </div>
    {suites.map(s => <SuiteCard key={s[0]!.params.suiteId} runs={s} onCancel={id => void cancel(id)} />)}
    <section className="card table-card"><div className="panel-title"><div><h2>测速记录</h2><p>最近 60 个部署测速</p></div></div><table><thead><tr><th>时间</th><th>部署</th><th>参数</th><th>状态</th><th className="num">完成</th><th className="num">TTFB P50</th><th className="num">TTFT P50 / P95</th><th className="num">TTLT P50</th><th className="num">估算费用</th><th /></tr></thead><tbody>
      {runs.map(r => <tr key={r.id}><td>{new Date(r.createdAt).toLocaleString()}</td><td><strong className="cell-title">{r.params.modelId}</strong>{r.params.suiteMode && <span className="pill tiny">{modeLabel[r.params.suiteMode]}</span>}</td><td><small className="cell-muted">{r.params.requests} 次 · 并发 {r.params.concurrency} · 输出 ≤{r.params.maxOutputTokens} · {r.params.prompt === 'short' ? '短' : '中'}提示 · {r.params.suiteBudgetUsd ? `总预算 ${money(r.params.suiteBudgetUsd, 'USD')}` : `预算 ${money(r.params.budgetUsd, 'USD')}`}</small></td>
        <td><StatusCell run={r} /></td><td className="num"><Done run={r} /></td>
        <td className="num">{ms(r.summary.ttfbP50)}</td><td className="num">{ms(r.summary.ttftP50)} <span className="cell-muted">/ {ms(r.summary.ttftP95)}</span></td><td className="num">{ms(r.summary.ttltP50)}</td>
        <td className="num">{cost(r)}{r.summary.unknownCost > 0 && <small>{r.summary.unknownCost} 次未知</small>}</td>
        <td>{r.status === 'running' && <button className="button small" onClick={() => void cancel(r.id)}><Icon name="stop" size={13} />{r.params.suiteId ? '取消全部' : '取消'}</button>}</td></tr>)}
    </tbody></table>{!runs.length && <div className="empty">还没有测速记录</div>}</section>
  </>;
}
function BenchHeader() {
  return <div className="heading"><div><p className="eyebrow">Active benchmark</p><h1>主动测速</h1><p className="muted">在固定条件下手动测量一个或全部 Gateway 部署的延迟，可并行或串行，带总预算与停止条件。</p></div></div>;
}
