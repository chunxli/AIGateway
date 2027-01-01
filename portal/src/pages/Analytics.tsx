import { useMemo, useState } from 'react';
import { money, performanceByModel, usageByModel } from '../metrics';
import { Segmented } from '../ui';
import { fmt, ms, rangeLabels, rangeOptions, sourceLabel, useRangeRows, type Attempt, type Ctx, type Range } from '../lib';

function useRange(ctx: Ctx) {
  const [range, setRange] = useState<Range>('7d');
  const rows = useRangeRows(ctx, range);
  const note = rows === null ? '加载中…' : `${rangeLabels[range]}共 ${rows.length.toLocaleString()} 条请求${rows.length >= 10000 ? '（达到 10000 条上限，仅统计最近部分）' : ''}`;
  const picker = <Segmented label="统计时间范围" value={range} onChange={setRange} options={rangeOptions} />;
  return { rows: rows ?? [] as Attempt[], note, picker, loaded: rows !== null };
}

export function Usage({ ctx }: { ctx: Ctx }) {
  const { rows, note, picker } = useRange(ctx);
  const usage = usageByModel(rows);
  const priced = usage.reduce((s, g) => s + g.priced, 0);
  const total = usage.reduce((s, g) => s + g.cost, 0);
  const prices = ctx.status.prices ?? [];
  return <>
    <div className="heading"><div><p className="eyebrow">Usage &amp; cost</p><h1>用量与费用</h1><p className="muted">{note}；按价格表实时估算。</p></div>{picker}</div>
    <div className="notice"><strong>说明：</strong>上游响应头和响应体都不含金额，只返回 token 用量。这里按价格表 × 用量估算，<strong>不是 Azure 账单</strong>：协议价、地域/速度溢价、长上下文费率、Marketplace 与固定容量费用不在其中，未经 Gateway 的调用也不包含。用量缺失的请求不计为零。</div>
    <div className="stats">
      <div className="card stat"><span>估算费用合计</span><strong>{priced ? money(total, usage.find(g => g.currency)?.currency) : '未知'}</strong><small>{priced} 条已估算</small></div>
      <div className="card stat"><span>部分估算</span><strong>{usage.reduce((s, g) => s + g.partial, 0)}</strong><small>缺少某项价格或明细</small></div>
      <div className="card stat"><span>用量未知</span><strong>{usage.reduce((s, g) => s + g.unknownUsage, 0)}</strong><small>失败、取消或上游未返回 usage</small></div>
      <div className="card stat"><span>无价格</span><strong>{usage.reduce((s, g) => s + g.noPrice, 0)}</strong><small>价格表未覆盖该模型</small></div>
    </div>
    <section className="card table-card"><table><thead><tr><th>模型</th><th className="num">请求</th><th className="num">输入</th><th className="num">缓存读取</th><th className="num">缓存写入</th><th className="num">输出</th><th className="num">其中推理</th><th>费用占比</th><th className="num">估算费用</th></tr></thead><tbody>{usage.map(g => <tr key={g.model}><td><strong className="cell-title">{g.model}</strong></td><td className="num">{g.requests}</td><td className="num">{fmt(g.input)}</td><td className="num">{fmt(g.cachedInput)}</td><td className="num">{fmt(g.cacheCreation)}</td><td className="num">{fmt(g.output)}</td><td className="num">{fmt(g.reasoning)}</td><td className="share-cell"><div className="meter"><span style={{ width: `${total ? g.cost / total * 100 : 0}%` }} /></div><small>{total ? `${Math.round(g.cost / total * 100)}%` : '—'}</small></td><td className="num">{g.priced ? money(g.cost, g.currency) : '未知'}{(g.partial + g.unknownUsage + g.noPrice) > 0 && <small>{g.partial + g.unknownUsage + g.noPrice} 条未完整计入</small>}</td></tr>)}</tbody></table>{!usage.length && <div className="empty">该时间范围内暂无请求记录</div>}</section>
    <section className="card table-card"><div className="panel-title"><div><h2>价格表</h2><p>来自 config/prices.json；单位为每百万 token。修改后重启 Gateway 生效，历史估算会按新价格重新计算。</p></div></div><table><thead><tr><th>基础模型</th><th>输入</th><th>缓存读取</th><th>缓存写入</th><th>输出</th><th>来源</th><th>生效时间</th><th>说明</th></tr></thead><tbody>{prices.map(p => <tr key={p.baseModels.join(',')}><td>{p.baseModels.join(', ')}</td><td>{money(p.input, p.currency)}</td><td>{money(p.cacheRead, p.currency)}</td><td>{[p.cacheWrite5m != null && `5分 ${money(p.cacheWrite5m, p.currency)}`, p.cacheWrite1h != null && `1时 ${money(p.cacheWrite1h, p.currency)}`, p.cacheWrite30m != null && `30分 ${money(p.cacheWrite30m, p.currency)}`, p.cacheWrite12h != null && `12时 ${money(p.cacheWrite12h, p.currency)}`].filter(Boolean).join(' · ') || '未知'}</td><td>{money(p.output, p.currency)}</td><td>{p.sourceUrl ? <a href={p.sourceUrl} target="_blank" rel="noreferrer">{sourceLabel[p.source]}</a> : sourceLabel[p.source]}{p.retrievedAt && <small>核对于 {p.retrievedAt}</small>}</td><td>{p.effectiveFrom ?? '未知'}</td><td><small>{p.note}</small></td></tr>)}</tbody></table>{!prices.length && <div className="empty">未配置价格：所有请求显示为“无价格”。</div>}</section>
  </>;
}

export function Performance({ ctx }: { ctx: Ctx }) {
  const { rows, note, picker } = useRange(ctx);
  // Recomputed only when the rows change, not on every status poll re-render.
  const performance = useMemo(() => performanceByModel(rows), [rows]);
  return <>
    <div className="heading"><div><p className="eyebrow">Performance</p><h1>性能</h1><p className="muted">被动观测：{note}，按模型统计。延迟分位数只计成功请求。</p></div>{picker}</div>
    <div className="notice"><strong>比较前提：</strong>样本混合了不同的输入/输出规模、推理强度、缓存冷热和并发，适合观察趋势，不适合直接横向比较模型。需要可比数据时请使用“主动测速”。TBT 无法可靠测量：SSE 事件不等于 token，因此只提供“内容到达间隔”（相邻两次携带内容的网络读取之间）P95 作为卡顿参考。</div>
    <section className="card table-card"><table><thead><tr><th>模型</th><th className="num">样本</th><th>成功率</th><th className="num">429</th><th className="num">超时</th><th className="num">取消</th><th className="num">其他错误</th><th className="num">TTFB P50 / P95</th><th className="num">TTFT P50 / P95</th><th className="num">TTLT P50</th><th className="num">TPOT(估) P50</th><th className="num">到达间隔 P95</th></tr></thead><tbody>{performance.map(p => <tr key={p.model}><td><strong className="cell-title">{p.model}</strong><small>{p.latencySamples} 个延迟样本</small></td><td className="num">{p.samples}</td><td className="share-cell"><div className="meter ok"><span style={{ width: `${p.samples ? p.success / p.samples * 100 : 0}%` }} /></div><small>{p.samples ? `${Math.round(p.success / p.samples * 100)}%` : '—'} · {p.success}/{p.samples}</small></td><td className="num">{p.rateLimited}</td><td className="num">{p.timeouts}</td><td className="num">{p.cancelled}</td><td className="num">{p.otherErrors}</td><td className="num">{ms(p.ttfbP50)} <span className="cell-muted">/ {ms(p.ttfbP95)}</span></td><td className="num">{ms(p.ttftP50)} <span className="cell-muted">/ {ms(p.ttftP95)}</span></td><td className="num">{ms(p.ttltP50)}</td><td className="num">{p.tpotP50 == null ? '—' : `${p.tpotP50.toFixed(1)} ms`}</td><td className="num">{ms(p.gapP95)}</td></tr>)}</tbody></table>{!rows.length && <div className="empty">该时间范围内暂无请求记录</div>}</section>
  </>;
}
