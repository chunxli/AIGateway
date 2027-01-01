import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon, Switch, useLatest, useModal } from '../ui';
import { api, describeError, post, type CatalogMatch, type Ctx } from '../lib';
import { AddSubscription, AUTOSYNC_KEY } from './AddSubscription';

type Deployment = { name: string; model: string | null; version: string | null; format: string | null; sku: string | null; capacity: number | null; state: string | null; versionUpgrade: string | null; configured: string[] };
type Account = { id: string; name: string; subscriptionId: string; connectionId: string; resourceGroup: string | null; location: string | null; kind: string | null; sku: string | null; endpoint: string | null; subdomain: string | null; state: string | null; source: 'subscription' | 'manual'; deployments: Deployment[] | null; deploymentsError: string | null };
type SubscriptionResult = { connectionId: string; label: string; subscriptionId: string; status: 'ok' | 'partial' | 'failed' | 'skipped'; error: string | null; accounts: number };
type Snapshot = { syncedAt: string; status: 'ok' | 'partial' | 'failed'; error: string | null; subscriptions: SubscriptionResult[]; accounts: Account[]; quotas: { connectionId: string; location: string; name: string; current: number | null; limit: number | null; unit: string | null }[]; unmatchedModels: string[] };
export type Connection = { id: string; label: string; tenantId: string; subscriptionId: string; auth: 'azure-cli' | 'browser'; loginHint?: string; builtin: boolean; status: { state: 'cli' | 'disconnected' | 'pending' | 'connected' | 'failed'; message?: string } };
type InventoryState = { snapshot: Snapshot | null; manualResources: { resourceId: string; connectionId: string }[]; connections: Connection[]; allowDeploymentWrites: boolean; syncing: boolean; connectionWarning?: string | null; persistLogins?: boolean; persistenceAvailable?: boolean };
type AccountModel = { name: string; version: string; format: string | null; isDefaultVersion: boolean; lifecycle: string | null; deprecation: string | null; skus: { name: string; defaultCapacity: number | null; maxCapacity: number | null }[] };
type ClientSnippets = { vscode: unknown; cli: unknown; warnings: string[] };

type Filter = { q: string; connection: string; location: string; format: string; sku: string; gateway: 'all' | 'added' | 'available' };
const emptyFilter: Filter = { q: '', connection: '', location: '', format: '', sku: '', gateway: 'all' };
const sorted = (values: (string | null | undefined)[]) => [...new Set(values.filter((v): v is string => !!v))].sort((a, b) => a.localeCompare(b));
function filterOptions(accounts: Account[]) {
  const deployments = accounts.flatMap(a => a.deployments ?? []);
  return { connections: [...new Set(accounts.map(a => a.connectionId))], locations: sorted(accounts.map(a => a.location)), formats: sorted(deployments.map(d => d.format)), skus: sorted(deployments.map(d => d.sku)) };
}
/** Keeps accounts with at least one matching deployment, showing only those deployments. A search that matches the resource itself keeps all its deployments. */
export function applyFilter(accounts: Account[], f: Filter): Account[] {
  const q = f.q.trim().toLowerCase();
  const deploymentFilters = !!(f.format || f.sku || f.gateway !== 'all');
  return accounts.flatMap(a => {
    if (f.connection && a.connectionId !== f.connection) return [];
    if (f.location && a.location !== f.location) return [];
    const accountHit = !q || [a.name, a.resourceGroup, a.location, a.kind].some(v => v?.toLowerCase().includes(q));
    const deployments = (a.deployments ?? []).filter(d =>
      (!f.format || d.format === f.format) && (!f.sku || d.sku === f.sku) &&
      (f.gateway === 'all' || (f.gateway === 'added' ? d.configured.length > 0 : d.configured.length === 0 && d.state === 'Succeeded')) &&
      (accountHit || [d.name, d.model, d.version, ...d.configured].some(v => v?.toLowerCase().includes(q))));
    if (deployments.length) return [{ ...a, deployments }];
    // Resources without readable deployments stay visible unless a deployment-level filter excludes them.
    return accountHit && !deploymentFilters && !(a.deployments ?? []).length ? [a] : [];
  });
}
const unknown = (v: string | number | null | undefined) => v == null || v === '' ? '未知' : String(v);
const short = (id: string) => `${id.slice(0, 8)}…`;
const connectionState: Record<Connection['status']['state'], [string, string]> = {
  cli: ['Azure CLI', ''], connected: ['已登录', 'ok'], pending: ['登录中…', 'warn'], disconnected: ['未登录', 'warn'], failed: ['失败', 'bad'],
};
const subscriptionState: Record<SubscriptionResult['status'], [string, string]> = { ok: ['成功', 'ok'], partial: ['部分成功', 'warn'], failed: ['失败', 'bad'], skipped: ['跳过', ''] };

export function Inventory({ ctx }: { ctx: Ctx }) {
  const [state, setState] = useState<InventoryState | null>(null);
  const [syncing, setSyncing] = useState<string | null>(null);
  const [filter, setFilterState] = useState<Filter>(() => { try { return { ...emptyFilter, ...JSON.parse(localStorage.getItem('aigw-inventory-filter') ?? '{}') }; } catch { return emptyFilter; } });
  const setFilter = (next: Partial<Filter>) => setFilterState(f => { const v = { ...f, ...next }; localStorage.setItem('aigw-inventory-filter', JSON.stringify(v)); return v; });
  const [quickAdd, setQuickAdd] = useState<{ account: Account; deployment: Deployment } | null>(null);
  const [create, setCreate] = useState<Account | null>(null);
  const enabled = !!ctx.status.features?.inventory;
  const multi = !!ctx.status.features?.connections;
  const { token, version, setError, reload } = ctx;
  const load = useCallback(() => api<InventoryState>('/portal/api/inventory', token).then(setState).catch(e => setError(describeError(e))), [token, setError]);
  useEffect(() => { if (enabled && multi) void load(); }, [load, enabled, multi, version]);
  // Arriving from the add-subscription dialog's "同步资源" starts a sync of all subscriptions once.
  const syncLatest = useLatest(() => sync());
  useEffect(() => { if (enabled && multi && sessionStorage.getItem(AUTOSYNC_KEY)) { sessionStorage.removeItem(AUTOSYNC_KEY); void syncLatest.current(); } }, [enabled, multi, syncLatest]);
  // Poll only while a browser login is pending, so the connection status updates when it completes.
  const pending = state?.connections.some(c => c.status.state === 'pending');
  useEffect(() => {
    if (!pending) return;
    let active = true;
    const timer = window.setInterval(() => void api<{ connections: Connection[] }>('/portal/api/connections', token).then(r => { if (active) setState(s => s ? { ...s, connections: r.connections } : s); }).catch(() => {}), 2000);
    return () => { active = false; window.clearInterval(timer); };
  }, [pending, token]);
  // When a login finishes, refresh the app status so the sign-in banner and model state update.
  const wasPending = useRef(false);
  useEffect(() => { if (wasPending.current && !pending) void reload(); wasPending.current = !!pending; }, [pending, reload]);
  if (!ctx.status.features || (enabled && !multi)) return <><Header /><div className="banner warn"><Icon name="alert" size={16} /><div>多订阅资源盘点需要新版 Gateway 后端。当前运行的进程较旧，重启 Gateway 后即可使用；页面不会自动重启服务。</div></div></>;
  if (!enabled) return <><Header /><div className="notice">资源盘点只在 Azure 模式下可用。</div></>;

  async function run<T>(action: () => Promise<T>, after?: (value: T) => void) {
    try { const value = await action(); after?.(value); } catch (e) { ctx.setError(describeError(e)); }
  }
  async function sync(connectionId?: string) {
    setSyncing(connectionId ?? 'all');
    await run(() => post<Snapshot>('/portal/api/inventory/sync', ctx.token, connectionId ? { connectionId } : {}), snapshot => setState(s => s ? { ...s, snapshot } : s));
    setSyncing(null);
    void load();
  }
  const setConnections = (connections: Connection[]) => setState(s => s ? { ...s, connections } : s);
  const connectionAction = (id: string, action: 'login' | 'cancel' | 'disconnect') => run(() => post(`/portal/api/connections/${encodeURIComponent(id)}/${action}`, ctx.token), () => void load());
  async function setWrites(on: boolean) {
    if (on && !window.confirm('开启后，可以在此页面为已同步的资源创建新的模型部署。\n\n创建部署是 Azure 写操作，可能产生费用（预置吞吐量按小时计费）。每次创建仍需单独确认，并写入本地审计日志。\n\n确定开启？')) return;
    await run(() => post<InventoryState>('/portal/api/inventory/settings', ctx.token, { allowDeploymentWrites: on }), setState);
  }

  const snap = state?.snapshot;
  const connections = state?.connections ?? [];
  const labelOf = (id: string) => connections.find(c => c.id === id)?.label ?? id;
  const portalModels = new Set(ctx.status.models.filter(m => m.source === 'portal').map(m => m.id));
  const options = filterOptions(snap?.accounts ?? []);
  const accounts = applyFilter(snap?.accounts ?? [], filter);
  const shownDeployments = accounts.reduce((n, a) => n + (a.deployments?.length ?? 0), 0);
  const filtering = JSON.stringify(filter) !== JSON.stringify(emptyFilter);
  const deployments = snap?.accounts.reduce((n, a) => n + (a.deployments?.length ?? 0), 0) ?? 0;
  const groups = [...new Set(accounts.map(a => a.connectionId))];
  async function removeModel(id: string) {
    if (!window.confirm(`从 Gateway 移除模型 ${id}？\n\n只移除 Gateway 中的路由，不会删除 Azure 部署。客户端配置中的对应条目需要自行删除。`)) return;
    await run(() => post(`/portal/api/models/${encodeURIComponent(id)}/remove`, ctx.token), async () => { await ctx.reload(); void load(); });
  }

  return <>
    <Header action={<button className="primary" disabled={!!syncing || !connections.length} onClick={() => void sync()}><Icon name="refresh" size={15} />{syncing === 'all' ? '同步中…' : '同步全部订阅'}</button>} />
    <div className="notice"><strong>按订阅隔离身份：</strong>每个订阅使用自己的连接（本机 Azure CLI 或独立的浏览器登录）读取，令牌默认只保存在 Gateway 进程内存中（可选择用 DPAPI 加密保存以便重启后恢复），互不共享，也不会在失败时改用其他连接。盘点只调用 Azure 资源管理器的读取接口；管理面可读不代表有推理权限，反之亦然。</div>

    {state?.connectionWarning && <div className="banner warn"><Icon name="alert" size={16} /><div>{state.connectionWarning}</div></div>}
    {!!ctx.status.signInRequired?.length && <div className="banner warn"><Icon name="key" size={16} /><div><strong>需要登录：</strong>{ctx.status.signInRequired.map(c => `${c.label}（${c.models.join('、')}）`).join('；')}。点击对应订阅的“登录”。</div></div>}
    <Connections ctx={ctx} connections={connections} snapshot={snap ?? null} syncing={syncing} onSync={id => void sync(id)} onAction={connectionAction} onChange={setConnections}
      persist={state?.persistenceAvailable === undefined ? null : { enabled: !!state.persistLogins, available: !!state.persistenceAvailable }} onPersistChanged={() => void load()} />

    {snap && <div className={`banner ${snap.status === 'ok' ? '' : 'warn'}`}><Icon name={snap.status === 'ok' ? 'check' : 'alert'} size={16} /><div><strong>{snap.status === 'ok' ? '同步成功' : snap.status === 'partial' ? '部分成功' : '同步失败'}</strong> · {new Date(snap.syncedAt).toLocaleString()}{snap.error ? ` · ${snap.error}` : ''}</div></div>}
    {snap && <div className="stats">
      <div className="card stat"><span>订阅</span><strong>{snap.subscriptions.length}</strong><small>{snap.subscriptions.filter(s => s.status === 'ok').length} 个读取成功</small></div>
      <div className="card stat"><span>Foundry 资源</span><strong>{snap.accounts.length}</strong><small>Cognitive Services 账户</small></div>
      <div className="card stat"><span>部署</span><strong>{deployments}</strong><small>全部订阅合计</small></div>
      <div className="card stat"><span>未找到的 Gateway 模型</span><strong>{snap.unmatchedModels.length}</strong><small>{snap.unmatchedModels.join('、') || '全部已匹配'}</small></div>
    </div>}
    {!snap && <div className="card panel empty">尚未同步。点击“同步全部订阅”或某个订阅的“同步”读取资源与部署清单。</div>}

    {snap && <div className="card panel filter-bar">
      <div className="filter-row">
        <input type="search" className="filter-search" aria-label="搜索资源、部署或模型" placeholder="搜索资源、资源组、部署或模型…" value={filter.q} onChange={e => setFilter({ q: e.target.value })} />
        <select aria-label="订阅" value={filter.connection} onChange={e => setFilter({ connection: e.target.value })}><option value="">全部订阅</option>{options.connections.map(id => <option key={id} value={id}>{labelOf(id)}</option>)}</select>
        <select aria-label="区域" value={filter.location} onChange={e => setFilter({ location: e.target.value })}><option value="">全部区域</option>{options.locations.map(v => <option key={v} value={v}>{v}</option>)}</select>
        <select aria-label="模型格式" value={filter.format} onChange={e => setFilter({ format: e.target.value })}><option value="">全部格式</option>{options.formats.map(v => <option key={v} value={v}>{v}</option>)}</select>
        <select aria-label="部署类型" value={filter.sku} onChange={e => setFilter({ sku: e.target.value })}><option value="">全部部署类型</option>{options.skus.map(v => <option key={v} value={v}>{v}</option>)}</select>
        <select aria-label="Gateway 接入" value={filter.gateway} onChange={e => setFilter({ gateway: e.target.value as Filter['gateway'] })}><option value="all">接入状态：全部</option><option value="added">已接入 Gateway</option><option value="available">可加入 Gateway</option></select>
      </div>
      <div className="filter-row">
        <span className="toolbar-count">显示 {accounts.length} / {snap.accounts.length} 个资源 · {shownDeployments} / {deployments} 个部署</span>
        {filtering && <button className="button small ghost" onClick={() => setFilter(emptyFilter)}>清除筛选</button>}
        <span className="spacer" />
        <Switch checked={!!state?.allowDeploymentWrites} onChange={on => void setWrites(on)}>允许创建部署（写操作）</Switch>
      </div>
    </div>}
    {snap && !accounts.length && <div className="card panel empty">没有符合筛选条件的资源或部署。</div>}

    {groups.map(connectionId => <div key={connectionId} className="inventory-group">
      <h3 className="group-title">{labelOf(connectionId)} <span className="mono cell-muted">{snap?.subscriptions.find(s => s.connectionId === connectionId)?.subscriptionId}</span></h3>
      {accounts.filter(a => a.connectionId === connectionId).map(a => <section className="card table-card" key={a.id}>
        <div className="panel-title"><div><h2>{a.name} {a.source === 'manual' && <span className="pill tiny">手动添加</span>}</h2><p>{unknown(a.location)} · {unknown(a.kind)} · SKU {unknown(a.sku)} · 资源组 {unknown(a.resourceGroup)} · 状态 {unknown(a.state)}</p></div>
          {state?.allowDeploymentWrites && !a.deploymentsError && a.state && <button className="button small" onClick={() => setCreate(a)}><Icon name="models" size={14} />新建部署</button>}</div>
        {a.deploymentsError ? <p className="warning inset">部署列表：{a.deploymentsError}</p> : <table><thead><tr><th>部署</th><th>模型</th><th>版本</th><th>格式</th><th>部署类型</th><th className="num">容量</th><th>状态</th><th>Gateway 模型</th></tr></thead><tbody>
          {(a.deployments ?? []).map(d => <tr key={d.name}><td><strong className="cell-title">{d.name}</strong></td><td>{unknown(d.model)}</td><td>{unknown(d.version)}</td><td>{unknown(d.format)}</td><td>{unknown(d.sku)}</td><td className="num">{unknown(d.capacity)}</td><td>{unknown(d.state)}</td>
            <td>{d.configured.length ? d.configured.map(c => <span key={c} className="pill ok tiny">{c}{portalModels.has(c) && <button className="pill-remove" aria-label={`移除 ${c}`} title="从 Gateway 移除" onClick={() => void removeModel(c)}><Icon name="close" size={11} /></button>}</span>)
              : ctx.status.features?.quickAdd && d.state === 'Succeeded' ? <button className="button small" onClick={() => setQuickAdd({ account: a, deployment: d })}>加入 Gateway</button> : <span className="cell-muted">—</span>}</td></tr>)}
        </tbody></table>}
        {!a.deploymentsError && !(a.deployments ?? []).length && <div className="empty">没有部署</div>}
      </section>)}
    </div>)}

    {!!snap?.quotas.length && <section className="card table-card"><div className="panel-title"><div><h2>区域配额</h2><p>仅显示已部署模型对应的配额项；数值单位以 Azure 返回为准</p></div></div><table><thead><tr><th>订阅</th><th>区域</th><th>配额项</th><th>已用 / 上限</th><th>使用率</th></tr></thead><tbody>
      {snap.quotas.map(q => <tr key={`${q.connectionId}-${q.location}-${q.name}`}><td>{labelOf(q.connectionId)}</td><td>{q.location}</td><td><span className="mono">{q.name}</span></td><td className="num">{unknown(q.current)} / {unknown(q.limit)} {q.unit ?? ''}</td><td className="share-cell">{q.current != null && q.limit ? <><div className={`meter ${q.current / q.limit > 0.9 ? 'bad' : ''}`}><span style={{ width: `${Math.min(100, q.current / q.limit * 100)}%` }} /></div><small>{Math.round(q.current / q.limit * 100)}%</small></> : '未知'}</td></tr>)}
    </tbody></table></section>}

    <ManualResources ctx={ctx} state={state} connections={connections} onChange={setState} />
    {quickAdd && <QuickAdd ctx={ctx} {...quickAdd} onClose={() => setQuickAdd(null)} onAdded={async () => { await ctx.reload(); void load(); }} />}
    {create && <CreateDeployment ctx={ctx} account={create} onClose={() => setCreate(null)} onCreated={() => void sync(create.connectionId)} />}
  </>;
}

function Header({ action }: { action?: React.ReactNode }) {
  return <div className="heading"><div><p className="eyebrow">Resource inventory</p><h1>资源盘点</h1><p className="muted">跨订阅同步 Azure 上的 Foundry 资源、部署与区域配额，并一键接入 Gateway。</p></div>{action}</div>;
}

function Connections({ ctx, connections, snapshot, syncing, onSync, onAction, onChange, persist, onPersistChanged }: { ctx: Ctx; connections: Connection[]; snapshot: Snapshot | null; syncing: string | null; onSync: (id: string) => void; onAction: (id: string, action: 'login' | 'cancel' | 'disconnect') => Promise<void>; onChange: (c: Connection[]) => void; persist: { enabled: boolean; available: boolean } | null; onPersistChanged: () => void }) {
  async function setPersist(enabled: boolean) {
    const message = enabled
      ? '开启后，浏览器登录的令牌会用 Windows DPAPI 加密保存在当前用户目录（每个订阅一个文件），Gateway 重启后自动恢复，无需重新登录。\n\n只对开启之后的新登录生效；本机当前 Windows 用户可以解密使用这些令牌。断开或移除订阅时会删除对应文件。\n\n确定开启？'
      : '关闭后会立即删除所有已保存的浏览器登录（当前进程中的登录仍有效，重启后需要重新登录）。确定关闭？';
    if (!window.confirm(message)) return;
    try { onChange((await post<{ connections: Connection[] }>('/portal/api/connections/settings', ctx.token, { enabled, ...(enabled ? { confirm: true } : {}) })).connections); onPersistChanged(); }
    catch (e) { ctx.setError(describeError(e)); }
  }
  const [adding, setAdding] = useState(false);
  const [wizard, setWizard] = useState(false);
  const [form, setForm] = useState({ label: '', tenantId: '', subscriptionId: '', auth: 'browser', loginHint: '' });
  const result = (id: string) => snapshot?.subscriptions.find(s => s.connectionId === id);
  async function add() {
    try { onChange((await post<{ connections: Connection[] }>('/portal/api/connections', ctx.token, form)).connections); setAdding(false); setForm({ label: '', tenantId: '', subscriptionId: '', auth: 'browser', loginHint: '' }); }
    catch (e) { ctx.setError(describeError(e)); }
  }
  async function remove(c: Connection) {
    if (!window.confirm(`移除订阅连接“${c.label}”？\n\n会清除该连接在 Gateway 内存中的登录状态。仍有 Gateway 模型或手动资源使用此连接时不能移除。`)) return;
    try { onChange((await post<{ connections: Connection[] }>(`/portal/api/connections/${encodeURIComponent(c.id)}/remove`, ctx.token)).connections); }
    catch (e) { ctx.setError(describeError(e)); }
  }
  async function changeDefaultAuth(c: Connection) {
    const auth = c.auth === 'azure-cli' ? 'browser' : 'azure-cli';
    const message = auth === 'browser'
      ? '将默认订阅切换为独立浏览器登录？现有默认模型的推理、资源盘点和费用查询将使用此连接。切换后需点击登录；未登录时不会回退到 Azure CLI 或原来的上游浏览器身份。'
      : '将默认订阅切回 Azure CLI？现有默认模型的推理将恢复使用 Portal 上游身份或 Azure CLI。';
    if (!window.confirm(message)) return;
    try { onChange((await post<{ connections: Connection[] }>('/portal/api/connections/default/auth', ctx.token, { auth, confirm: true })).connections); await ctx.reload(); }
    catch (e) { ctx.setError(describeError(e)); }
  }
  return <section className="card table-card">
    <div className="panel-title"><div><h2>订阅与身份</h2><p>每个订阅一个独立连接；不同订阅可以使用不同租户和账号</p></div><div className="row-actions">
      {persist && <span title={persist.available ? '用 Windows DPAPI 加密保存浏览器登录，重启后自动恢复' : '需要 Windows DPAPI，当前环境不可用'}><Switch checked={persist.enabled} disabled={!persist.available} onChange={on => void setPersist(on)}>重启后保留浏览器登录</Switch></span>}
      {adding ? <button className="button small" onClick={() => setAdding(false)}>取消</button> : <button className="button small" onClick={() => ctx.status.features?.discover ? setWizard(true) : setAdding(true)}>添加订阅</button>}</div></div>
    {wizard && <AddSubscription ctx={ctx} onClose={() => setWizard(false)} onManual={() => { setWizard(false); setAdding(true); }} onAdded={onPersistChanged} />}
    {adding && <div className="inset-form">
      <div className="form-grid">
        <label>显示名称<input value={form.label} onChange={e => setForm({ ...form, label: e.target.value })} placeholder="例如：生产订阅" /></label>
        <label>租户 ID<input className="mono" value={form.tenantId} onChange={e => setForm({ ...form, tenantId: e.target.value.trim() })} placeholder="00000000-0000-0000-0000-000000000000" /></label>
        <label>订阅 ID<input className="mono" value={form.subscriptionId} onChange={e => setForm({ ...form, subscriptionId: e.target.value.trim() })} placeholder="00000000-0000-0000-0000-000000000000" /></label>
        <label>身份<select value={form.auth} onChange={e => setForm({ ...form, auth: e.target.value })}><option value="browser">浏览器登录（独立账号）</option><option value="azure-cli">本机 Azure CLI</option></select></label>
        {form.auth === 'browser' && <label>登录账号提示（可选）<input value={form.loginHint} onChange={e => setForm({ ...form, loginHint: e.target.value })} placeholder="user@contoso.com" /></label>}
      </div>
      <p className="muted small">浏览器登录的令牌默认只保存在 Gateway 进程内存中，重启后需要重新登录；开启“重启后保留浏览器登录”后用 Windows DPAPI 加密保存。配置文件只保存租户、订阅与名称。</p>
      <button className="primary" disabled={!form.label.trim() || !form.tenantId || !form.subscriptionId} onClick={() => void add()}>添加</button>
    </div>}
    <table><thead><tr><th>名称</th><th>订阅</th><th>租户</th><th>身份</th><th>状态</th><th>上次同步</th><th /></tr></thead><tbody>
      {connections.map(c => {
        const [label, tone] = connectionState[c.status.state];
        const r = result(c.id);
        return <tr key={c.id}>
          <td><strong className="cell-title">{c.label}</strong>{c.builtin && <span className="pill tiny">默认</span>}</td>
          <td><span className="mono" title={c.subscriptionId}>{short(c.subscriptionId)}</span></td>
          <td><span className="mono" title={c.tenantId}>{short(c.tenantId)}</span></td>
          <td>{c.auth === 'azure-cli' ? 'Azure CLI' : `浏览器${c.loginHint ? ` · ${c.loginHint}` : ''}`}</td>
          <td><span className={`pill ${tone}`} title={c.status.message}>{label}</span>{c.status.message && c.status.state !== 'cli' && <div className="cell-muted small">{c.status.message}</div>}</td>
          <td>{r ? <span className={`pill ${subscriptionState[r.status][1]}`} title={r.error ?? undefined}>{subscriptionState[r.status][0]} · {r.accounts} 个资源</span> : <span className="cell-muted">—</span>}{r?.error && <div className="cell-muted small">{r.error}</div>}</td>
          <td><div className="row-actions">
            {c.auth === 'browser' && c.status.state === 'pending' && <button className="button small ghost" onClick={() => void onAction(c.id, 'cancel')}>取消登录</button>}
            {c.auth === 'browser' && c.status.state !== 'pending' && c.status.state !== 'connected' && <button className="button small" onClick={() => void onAction(c.id, 'login')}>登录</button>}
            {c.auth === 'browser' && c.status.state === 'connected' && <button className="button small ghost" onClick={() => void onAction(c.id, 'disconnect')}>断开</button>}
            {c.builtin && ctx.status.features?.defaultConnectionSwitch && c.status.state !== 'pending' && <button className="button small" onClick={() => void changeDefaultAuth(c)}>{c.auth === 'azure-cli' ? '切换浏览器登录' : '切回 Azure CLI'}</button>}
            <button className="button small" disabled={!!syncing || c.status.state === 'pending'} onClick={() => onSync(c.id)}>{syncing === c.id ? '同步中…' : '同步'}</button>
            {!c.builtin && <button className="button small ghost" onClick={() => void remove(c)}>移除</button>}
          </div></td>
        </tr>;
      })}
      {!connections.length && <tr><td colSpan={7} className="empty">尚未添加订阅。<button className="button small" onClick={() => ctx.status.features?.discover ? setWizard(true) : setAdding(true)}>登录 Azure 账号并选择订阅</button></td></tr>}
    </tbody></table>
  </section>;
}

function ManualResources({ ctx, state, connections, onChange }: { ctx: Ctx; state: InventoryState | null; connections: Connection[]; onChange: (s: InventoryState) => void }) {
  const [resourceId, setResourceId] = useState('');
  const [connectionId, setConnectionId] = useState('');
  const chosen = connectionId || connections[0]?.id || '';
  async function manual(action: 'add' | 'remove', id: string, conn: string) {
    try { onChange(await post<InventoryState>('/portal/api/inventory/resources', ctx.token, { resourceId: id, connectionId: conn, action })); if (action === 'add') setResourceId(''); }
    catch (e) { ctx.setError(describeError(e)); }
  }
  return <section className="card panel"><div className="panel-title"><div><h2>手动添加资源</h2><p>订阅列举看不到、但所选连接的账号有读取权限的资源，填写完整 ARM 资源 ID</p></div></div>
    <div className="inline-form">
      <select aria-label="使用的连接" value={chosen} onChange={e => setConnectionId(e.target.value)}>{connections.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}</select>
      <input aria-label="ARM 资源 ID" placeholder="/subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.CognitiveServices/accounts/<name>" value={resourceId} onChange={e => setResourceId(e.target.value)} />
      <button className="button" disabled={!resourceId.trim() || !chosen} onClick={() => void manual('add', resourceId.trim(), chosen)}>添加</button>
    </div>
    {(state?.manualResources ?? []).map(r => <div className="sub-row" key={r.resourceId}><div><span className="mono">{r.resourceId}</span><small> · {connections.find(c => c.id === r.connectionId)?.label ?? r.connectionId}</small></div><button className="button small ghost" onClick={() => void manual('remove', r.resourceId, r.connectionId)}>移除</button></div>)}
  </section>;
}

export function Dialog({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  const ref = useModal<HTMLDivElement>(onClose);
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div ref={ref} tabIndex={-1} className={`modal card ${wide ? 'modal-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
      <div className="modal-head"><h2>{title}</h2><button className="icon-button small" aria-label="关闭" onClick={onClose}><Icon name="close" size={14} /></button></div>
      {children}
    </div>
  </div>;
}

const nullableInt = (v: string) => v.trim() === '' ? null : Number(v);
function QuickAdd({ ctx, account, deployment, onClose, onAdded }: { ctx: Ctx; account: Account; deployment: Deployment; onClose: () => void; onAdded: () => Promise<void> }) {
  const base = deployment.model ?? deployment.name;
  const inferred = /^claude-/i.test(base) || /anthropic/i.test(deployment.format ?? '') ? 'messages' : deployment.format === 'OpenAI' ? 'responses' : '';
  const [form, setForm] = useState({ id: deployment.name, protocol: inferred, input: '', output: '', vision: false, reasoning: inferred === 'messages' });
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<ClientSnippets | null>(null);
  const [match, setMatch] = useState<CatalogMatch | null>(null);
  const [lookup, setLookup] = useState<'idle' | 'busy' | 'none'>('idle');
  const [lookupRound, setLookupRound] = useState(0);
  async function lookupDocs() {
    setLookup('busy');
    try { await post('/portal/api/model-catalog/refresh', ctx.token); setLookupRound(n => n + 1); setLookup('none'); }
    catch (e) { ctx.setError(describeError(e)); setLookup('idle'); }
  }
  // Prefill limits and capabilities from the published model catalog for this model and protocol.
  const catalogAvailable = !!ctx.status.features?.modelCatalog, token = ctx.token;
  useEffect(() => {
    if (!catalogAvailable || !form.protocol) { setMatch(null); return; }
    let active = true;
    void api<{ match: CatalogMatch | null }>(`/portal/api/model-catalog/match?${new URLSearchParams({ baseModel: base, protocol: form.protocol })}`, token).then(r => {
      if (!active) return;
      setMatch(r.match);
      if (r.match) { const m = r.match; setForm(f => ({ ...f, input: m.limits.input == null ? f.input : String(m.limits.input), output: m.limits.output == null ? f.output : String(m.limits.output), vision: m.capabilities.vision ?? f.vision, reasoning: m.capabilities.reasoning ?? f.reasoning })); }
    }).catch(() => {});
    return () => { active = false; };
  }, [form.protocol, lookupRound, base, catalogAvailable, token]);
  const invalidLimit = [form.input, form.output].some(v => v.trim() !== '' && !(Number.isInteger(Number(v)) && Number(v) > 0));
  async function submit() {
    setBusy(true);
    try {
      const r = await post<{ clients: ClientSnippets }>('/portal/api/models', ctx.token, {
        accountId: account.id, deployment: deployment.name, id: form.id.trim(), protocol: form.protocol,
        limits: { input: nullableInt(form.input), output: nullableInt(form.output) },
        capabilities: { tools: true, vision: form.vision, reasoning: form.reasoning },
      });
      setDone(r.clients);
      await onAdded();
    } catch (e) { ctx.setError(describeError(e)); }
    finally { setBusy(false); }
  }
  if (done) return <Dialog title="已加入 Gateway" onClose={onClose}>
    <p>模型 <code>{form.id}</code> 已可通过 Gateway 调用{account.connectionId !== 'default' ? '，推理令牌来自该订阅的连接' : ''}。客户端不会自动发现新模型：可在“客户端接入”页一键写入 VS Code 与 Copilot CLI，或手动把下面的条目加入对应配置。</p>
    {done.warnings.length > 0 && <div className="banner warn"><Icon name="alert" size={16} /><div>未填写上下文/输出上限，因此没有生成客户端条目。请在模型配置中确认上限后再接入客户端。</div></div>}
    {done.vscode != null && <><h3 className="small-title">VS Code · chatLanguageModels.json 中 “AI Gateway” 的 models 数组</h3><pre className="code-block">{JSON.stringify(done.vscode, null, 2)}</pre></>}
    {done.cli != null && <><h3 className="small-title">Copilot CLI · models 数组</h3><pre className="code-block">{JSON.stringify(done.cli, null, 2)}</pre></>}
    <div className="modal-actions"><button className="primary" onClick={onClose}>完成</button></div>
  </Dialog>;
  return <Dialog title="加入 Gateway" onClose={onClose}>
    <p className="muted">{account.name} / <strong>{deployment.name}</strong> · {unknown(deployment.model)} {deployment.version ?? ''} · {unknown(deployment.sku)}</p>
    <div className="form-grid">
      <label>平台模型 ID<input value={form.id} onChange={e => setForm({ ...form, id: e.target.value })} /></label>
      <label>协议<select value={form.protocol} onChange={e => setForm({ ...form, protocol: e.target.value })}><option value="" disabled>请选择</option><option value="messages">Anthropic Messages</option><option value="responses">OpenAI Responses</option></select></label>
      <label>最大输入 tokens<input inputMode="numeric" value={form.input} onChange={e => setForm({ ...form, input: e.target.value })} placeholder="未知" /></label>
      <label>最大输出 tokens<input inputMode="numeric" value={form.output} onChange={e => setForm({ ...form, output: e.target.value })} placeholder="未知" /></label>
    </div>
    <div className="toolbar">
      <Switch checked={form.vision} onChange={vision => setForm({ ...form, vision })}>图片输入</Switch>
      <Switch checked={form.reasoning} onChange={reasoning => setForm({ ...form, reasoning })}>推理 / thinking</Switch>
    </div>
    {match ? <div className="banner"><Icon name="check" size={16} /><div>已按官方文档自动填写（匹配 <code>{match.matched}</code>，{match.retrievedAt} 获取）{match.inputDerived ? '；文档只给出上下文窗口与最大输出，最大输入按“上下文 − 最大输出”计算' : ''}。<a href={match.sourceUrl} target="_blank" rel="noreferrer">查看来源</a></div></div>
      : form.protocol && ctx.status.features?.modelCatalog && <div className="banner warn"><Icon name="alert" size={16} /><div>{lookup === 'none' ? '已读取最新的官方文档，仍没有找到该模型的公开参数，请手动填写。' : '内置目录中没有该模型的公开参数。'}</div>{lookup !== 'none' && <button className="button small" disabled={lookup === 'busy'} onClick={() => void lookupDocs()}>{lookup === 'busy' ? '正在读取官方文档…' : '从官方文档查找'}</button>}</div>}
    <p className="muted small">上限与能力可修改；留空表示未知，不会被猜测。端点由资源子域名推导：<code>https://{account.subdomain ?? '?'}.services.ai.azure.com/{form.protocol === 'messages' ? 'anthropic' : 'openai'}/v1/{form.protocol || '…'}</code>。加入后不会发起任何模型调用。</p>
    <div className="modal-actions"><button className="button ghost" onClick={onClose}>取消</button><button className="primary" disabled={busy || !form.id.trim() || !form.protocol || invalidLimit || !account.subdomain} onClick={() => void submit()}>{busy ? '添加中…' : '加入 Gateway'}</button></div>
  </Dialog>;
}

function CreateDeployment({ ctx, account, onClose, onCreated }: { ctx: Ctx; account: Account; onClose: () => void; onCreated: () => void }) {
  const [models, setModels] = useState<AccountModel[] | null>(null);
  const [key, setKey] = useState('');
  const [sku, setSku] = useState('');
  const [capacity, setCapacity] = useState('');
  const [name, setName] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState('');
  const { token, setError } = ctx;
  const closeLatest = useLatest(onClose);
  useEffect(() => {
    let active = true;
    void api<{ models: AccountModel[] }>(`/portal/api/inventory/models?accountId=${encodeURIComponent(account.id)}`, token).then(r => { if (active) setModels(r.models); }).catch(e => { if (active) { setError(describeError(e)); closeLatest.current(); } });
    return () => { active = false; };
  }, [account.id, token, setError, closeLatest]);
  const model = models?.find(m => `${m.format}|${m.name}|${m.version}` === key);
  const skuInfo = model?.skus.find(s => s.name === sku);
  const cap = Number(capacity);
  const validCap = Number.isInteger(cap) && cap > 0 && (skuInfo?.maxCapacity == null || cap <= skuInfo.maxCapacity);
  const visible = (models ?? []).filter(m => !filter || m.name.toLowerCase().includes(filter.toLowerCase()));
  function pick(k: string) {
    setKey(k); const m = models?.find(x => `${x.format}|${x.name}|${x.version}` === k);
    const s = m?.skus.find(x => x.name === 'GlobalStandard') ?? m?.skus[0];
    setSku(s?.name ?? ''); setCapacity(s?.defaultCapacity != null ? String(s.defaultCapacity) : ''); if (m && !name) setName(m.name);
  }
  async function submit() {
    if (!model) return;
    setBusy(true);
    try {
      await post('/portal/api/inventory/deployments', ctx.token, { accountId: account.id, name: name.trim(), model: { name: model.name, version: model.version, format: model.format ?? '' }, sku: { name: sku, capacity: cap }, confirm: true });
      onCreated(); onClose();
    } catch (e) { ctx.setError(describeError(e)); }
    finally { setBusy(false); }
  }
  return <Dialog title={`在 ${account.name} 新建部署`} onClose={onClose}>
    {!models ? <p className="muted">正在读取该资源可部署的模型…</p> : <>
      <div className="form-grid">
        <label>筛选<input value={filter} onChange={e => setFilter(e.target.value)} placeholder="例如 claude 或 gpt" /></label>
        <label>模型与版本<select value={key} onChange={e => pick(e.target.value)}><option value="" disabled>请选择（{visible.length}）</option>{visible.map(m => { const k = `${m.format}|${m.name}|${m.version}`; return <option key={k} value={k}>{m.name} · {m.version}{m.isDefaultVersion ? '（默认）' : ''}{m.deprecation ? ` · 退役 ${m.deprecation.slice(0, 10)}` : ''} · {m.format}</option>; })}</select></label>
        <label>部署类型<select value={sku} disabled={!model} onChange={e => { setSku(e.target.value); const s = model?.skus.find(x => x.name === e.target.value); setCapacity(s?.defaultCapacity != null ? String(s.defaultCapacity) : ''); }}>{(model?.skus ?? []).map(s => <option key={s.name} value={s.name}>{s.name}</option>)}</select></label>
        <label>容量{skuInfo?.maxCapacity != null ? `（最大 ${skuInfo.maxCapacity}）` : ''}<input inputMode="numeric" value={capacity} onChange={e => setCapacity(e.target.value)} /></label>
        <label>部署名称<input value={name} onChange={e => setName(e.target.value)} /></label>
      </div>
      {model?.lifecycle && <p className="muted small">生命周期：{model.lifecycle}</p>}
      <label className="confirm-row"><input type="checkbox" checked={confirm} onChange={e => setConfirm(e.target.checked)} /><span>我确认在订阅 <code>{account.subscriptionId}</code> 的资源 <strong>{account.name}</strong> 上创建此部署。这是 Azure 写操作；按量部署按调用计费，预置/保留类型会持续计费。操作会写入本地审计日志。</span></label>
      <div className="modal-actions"><button className="button ghost" onClick={onClose}>取消</button><button className="primary danger" disabled={busy || !model || !sku || !validCap || !/^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/.test(name.trim()) || !confirm} onClick={() => void submit()}>{busy ? '创建中…' : '创建部署'}</button></div>
    </>}
  </Dialog>;
}
