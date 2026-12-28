import { useState } from 'react';
import { money, percentile, usageByModel } from '../metrics';
import { ActivityChart, Icon, Segmented, Switch } from '../ui';
import { describeError, ms, post, useRangeRows, type Attempt, type Compatibility, type Ctx, type RateLimit, type UpstreamIdentity } from '../lib';

/** Thinking compatibility impact over Messages attempts in the window. */
export function thinkingImpact(rows: readonly Attempt[]) {
  const messages = rows.filter(r => r.thinking);
  const applied = messages.filter(r => r.thinking!.policy === 'gateway_drop_block');
  const affected = applied.filter(r => (r.thinking!.droppedThinking ?? 0) > 0);
  const dropped = affected.reduce((sum, r) => sum + (r.thinking!.droppedThinking ?? 0), 0);
  const unknown = applied.filter(r => r.thinking!.droppedThinking === null).length;
  return { messages: messages.length, applied: applied.length, affected: affected.length, dropped, unknown };
}
/** Latest reported rate-limit headroom per model (newest attempt that carried the headers). */
export function latestRateLimits(rows: readonly Attempt[]): { model: string; at: string; rateLimit: RateLimit }[] {
  const seen = new Map<string, { model: string; at: string; rateLimit: RateLimit }>();
  for (const r of rows) {
    const rl = r.upstream_meta?.rateLimit;
    if (!rl) continue;
    const prev = seen.get(r.model_id);
    if (!prev || r.created_at > prev.at) seen.set(r.model_id, { model: r.model_id, at: r.created_at, rateLimit: rl });
  }
  return [...seen.values()];
}
function Headroom({ label, remaining, limit, reset }: { label: string; remaining: number | null; limit: number | null; reset: string | null }) {
  const share = remaining != null && limit ? remaining / limit : null;
  return <div className="quota"><div><span>{label}</span><strong>{remaining == null ? '未知' : remaining.toLocaleString()} / {limit == null ? '未知' : limit.toLocaleString()}</strong></div>
    {share == null ? <div className="meter unlimited" /> : <div className={`meter ${share < 0.1 ? 'bad' : share < 0.3 ? 'warn' : 'ok'}`}><span style={{ width: `${Math.max(2, share * 100)}%` }} /></div>}
    {reset && <small className="muted">重置：{reset}</small>}</div>;
}

export function Overview({ ctx }: { ctx: Ctx }) {
  const { status } = ctx;
  const rows = useRangeRows(ctx, '24h') ?? [];
  const [saving, setSaving] = useState(false);
  const identity = status.upstreamIdentity;
  const quota = status.quota;
  const success = rows.filter(a => a.status === 'success').length;
  const ttfts = rows.filter(a => a.status === 'success' && a.first_content_ms !== null).map(a => a.first_content_ms!);
  const usage = usageByModel(rows);
  const priced = usage.reduce((s, g) => s + g.priced, 0);
  const unpriced = usage.reduce((s, g) => s + g.noPrice + g.unknownUsage, 0);
  const costText = priced ? money(usage.reduce((s, g) => s + g.cost, 0), usage.find(g => g.currency)?.currency) : '未知';
  const impact = thinkingImpact(rows);
  const limits = latestRateLimits(rows);
  const identityLabel = identity?.state === 'pending' ? '等待浏览器登录' : identity?.state === 'failed' ? '需要重新登录' : identity?.source === 'portal' ? 'Entra（Portal）' : identity?.source === 'azure-cli' ? 'Azure CLI' : '未连接';

  async function saveCompatibility(next: Compatibility) {
    setSaving(true);
    try { await post('/portal/api/compatibility', ctx.token, next); await ctx.reload(); }
    catch (e) { ctx.setError(describeError(e)); }
    finally { setSaving(false); }
  }
  function setModelRecovery(c: Compatibility, id: string, value: 'default' | 'on' | 'off') {
    const models = { ...c.models };
    if (value === 'default') delete models[id]; else models[id] = value === 'on';
    void saveCompatibility({ ...c, models });
  }
  async function identityAction(action: 'start' | 'cancel' | 'disconnect') {
    try { const value = await post<UpstreamIdentity>(`/portal/api/upstream-identity/${action}`, ctx.token); ctx.setStatus(s => ({ ...s, upstreamIdentity: value })); }
    catch (e) { ctx.setError(describeError(e)); }
  }

  return <>
    <div className="heading"><div><p className="eyebrow">Overview</p><h1>工作区概览</h1><p className="muted">最近 24 小时的请求、费用、thinking 兼容与限流余量。</p></div><button className="primary" onClick={() => ctx.navigate('playground')}><Icon name="playground" size={16} />测试模型</button></div>
    <div className="banner"><Icon name={status.mode === 'azure' ? 'alert' : 'check'} size={16} /><div><strong>{status.mode === 'azure' ? '真实 Azure 模式' : '模拟模式'}</strong> · {status.mode === 'azure' ? '请求会产生实际模型费用，受本机额度设置控制。' : '当前不产生 Azure 模型费用。'} {status.database === 'ephemeral' ? '请求记录仅保存在内存中，重启后清空。' : status.database === 'pglite-file' ? '请求记录保存在本地 PGlite 数据库，重启后保留。' : '请求记录使用 PostgreSQL。'}{status.spooled ? ` 另有 ${status.spooled} 条记录暂存在本地队列，等待写入。` : ''}</div></div>
    <div className="stats">
      <div className="card stat accent-violet"><div className="stat-head"><span>24 小时估算费用</span><Icon name="usage" size={16} /></div><strong>{costText}</strong><small>{unpriced ? `另有 ${unpriced} 条无法估算` : '按价格表估算，非 Azure 账单'}</small></div>
      <div className="card stat accent-blue"><div className="stat-head"><span>24 小时请求</span><Icon name="requests" size={16} /></div><strong>{rows.length.toLocaleString()}</strong><small>来自本地账本</small></div>
      <div className="card stat accent-green"><div className="stat-head"><span>成功率</span><Icon name="check" size={16} /></div><strong>{rows.length ? `${Math.round(success / rows.length * 100)}%` : '—'}</strong><small>{success} / {rows.length} 次成功</small></div>
      <div className="card stat accent-amber"><div className="stat-head"><span>TTFT P50</span><Icon name="clock" size={16} /></div><strong>{ms(percentile(ttfts, 50))}</strong><small>首个有效内容 · {ttfts.length} 个样本</small></div>
    </div>
    <div className="grid-main">
      <section className="card panel"><div className="panel-title"><div><h2>请求活动</h2><p>最近 24 小时，按小时统计</p></div><button className="link" onClick={() => ctx.navigate('requests')}>查看记录<Icon name="arrow" size={14} /></button></div><ActivityChart rows={rows} /></section>
      <section className="card panel"><div className="panel-title"><div><h2>限流余量</h2><p>各模型最近一次响应头 x-ratelimit-*</p></div></div>
        {limits.length ? limits.map(l => <div key={l.model} className="headroom"><strong className="cell-title">{l.model}</strong><small className="muted">{new Date(l.at).toLocaleTimeString(undefined, { hour12: false })} 更新</small>
          <Headroom label="请求" remaining={l.rateLimit.remainingRequests} limit={l.rateLimit.limitRequests} reset={l.rateLimit.resetRequests} />
          <Headroom label="Tokens" remaining={l.rateLimit.remainingTokens} limit={l.rateLimit.limitTokens} reset={l.rateLimit.resetTokens} /></div>)
          : <p className="muted">{status.features?.rateLimit ? '最近 24 小时还没有携带限流头的响应。' : '当前运行的 Gateway 版本尚未记录限流头；下次启动 Gateway 后生效。'}</p>}
      </section>
    </div>
    <div className="grid-two">
      <section className="card panel">
        <div className="panel-title"><div><h2>Claude thinking 兼容</h2><p>自动处理签名不匹配的历史推理</p></div><span className={`pill ${status.compatibility?.thinkingBindingRecovery ? 'ok' : ''}`}>{status.compatibility ? status.compatibility.thinkingBindingRecovery ? '默认开启' : '默认关闭' : '需要重启'}</span></div>
        <div className="mini-stats">
          <div><span>策略触发率</span><strong>{impact.messages ? `${Math.round(impact.applied / impact.messages * 100)}%` : '—'}</strong><small>{impact.applied} / {impact.messages} 次 Messages 请求</small></div>
          <div><span>实际丢弃</span><strong>{impact.affected}</strong><small>次请求丢弃了 {impact.dropped} 个失效块</small></div>
          <div><span>丢弃占比</span><strong>{impact.applied ? `${Math.round(impact.affected / impact.applied * 100)}%` : '—'}</strong><small>{impact.unknown ? `${impact.unknown} 次上游未报告` : '已应用策略中的占比'}</small></div>
        </div>
        {status.compatibility ? <>
          <Switch checked={status.compatibility.thinkingBindingRecovery} disabled={saving} onChange={checked => void saveCompatibility({ ...status.compatibility!, thinkingBindingRecovery: checked })}>默认对所有适用模型开启</Switch>
          <div className="sub-list">{status.models.filter(m => m.protocol === 'messages').map(m => {
            const override = status.compatibility!.models[m.id];
            return <div className="sub-row" key={m.id}><div><strong>{m.id}</strong><small>{m.thinkingBinding === false ? '未配置签名绑定控制' : m.thinkingRecovery ? '当前生效：开启' : '当前生效：关闭'}</small></div>
              <Segmented label={`${m.id} thinking 兼容`} value={override === undefined ? 'default' : override ? 'on' : 'off'} options={[['default', '默认'], ['on', '开启'], ['off', '关闭']] as const} onChange={value => { if (!saving && m.thinkingBinding !== false) setModelRecovery(status.compatibility!, m.id, value); }} /></div>;
          })}</div>
          <details className="more"><summary>影响与限制</summary><p>丢弃的推理块不再计费，但模型可能需要重新推理，输出 token 与延迟可能增加，回答也可能变化。丢弃率持续偏高说明客户端在改写历史，应优先修复客户端。只处理自适应或未指定的 thinking，不覆盖客户端明确指定的策略。</p></details>
        </> : <p className="warning">后端尚未加载此功能，请重启 Gateway。</p>}
      </section>
      {status.mode === 'azure' && status.defaultConnectionAuth === 'browser' && <section className="card panel">
        <div className="panel-title"><div><h2>Foundry 上游身份</h2><p>默认订阅使用独立浏览器身份</p></div></div>
        <p className="muted">默认模型使用资源盘点中默认订阅的登录状态，不会使用此处原有的 Portal 或 Azure CLI 身份。重启后需要重新登录。</p>
        <button className="button" onClick={() => ctx.navigate('inventory')}>管理订阅登录</button>
      </section>}
      {status.mode === 'azure' && identity && (status.features?.connections ? status.defaultConnectionAuth === 'azure-cli' : true) && <section className="card panel">
        <div className="panel-title"><div><h2>Foundry 上游身份</h2><p>本地单用户开发身份</p></div><span className={`pill ${identity.state === 'failed' ? 'bad' : identity.state === 'pending' ? 'warn' : 'ok'}`}>{identityLabel}</span></div>
        <p className="muted">{identity.state === 'pending' ? '正在等待系统浏览器中的 Microsoft Entra 登录。完成验证后此页自动更新；原有身份在成功前继续生效。' : identity.state === 'connected' ? '已获取上游令牌，Azure Identity 会静默续期，失效时需重新登录。' : identity.state === 'disconnected' ? '上游身份已断开；不会自动切换到 Azure CLI。' : identity.state === 'failed' ? identity.message : '目前使用本机 Azure CLI 身份，也可以改用浏览器登录 Entra。'}</p>
        <div className="actions identity-actions">{identity.state === 'pending' ? <button className="button" onClick={() => void identityAction('cancel')}>取消登录</button> : <button className="button" onClick={() => void identityAction('start')}><Icon name="key" size={15} />使用浏览器登录 Entra</button>}{identity.state === 'connected' && identity.source === 'portal' && <button className="button ghost" onClick={() => void identityAction('disconnect')}>断开</button>}</div>
        <details className="more"><summary>说明</summary><p>登录不会发起模型请求或消耗额度。获取令牌不代表已验证 Foundry 数据面 RBAC；令牌只保存在 Gateway 进程内存中，重启后需重新登录。</p></details>
      </section>}
      <section className="card panel"><div className="panel-title"><div><h2>测试额度</h2><p>调用次数与单次输出上限，不是费用预算</p></div><button className="link" onClick={() => ctx.navigate('limits')}>配置<Icon name="arrow" size={14} /></button></div>
        {quota ? (['total', 'opus', 'reasoning', 'image'] as const).map(k => <div className="quota" key={k}><div><span>{({ total: '全部请求', opus: 'Opus', reasoning: '推理参数', image: '图片输入' })[k]}</span><strong>{quota.used[k]} / {quota.limits[k] === null ? '不限' : quota.limits[k]}</strong></div>{quota.limits[k] === null ? <div className="meter unlimited" /> : <div className="meter"><span style={{ width: `${Math.min(100, quota.used[k] / Math.max(quota.limits[k], 1) * 100)}%` }} /></div>}</div>) : <p className="muted">模拟模式不使用真实调用额度。</p>}
        {quota && <div className="quota"><div><span>单次输出上限</span><strong>{quota.limits.maxOutput === null ? '不限' : `${quota.limits.maxOutput} tokens`}</strong></div></div>}
      </section>
    </div>
  </>;
}
