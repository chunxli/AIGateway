import { useCallback, useEffect, useState } from 'react';
import { api, describeError, post, type Ctx } from '../lib';
import { Icon } from '../ui';
import { nullableNumber, useOnlineSettings, type OnlineConnection, type OnlineModel, type OnlineSettings } from '../online';

type Deployment = { name: string; model: string | null; version: string | null; format: string | null; sku: string | null; capacity: number | null; state: string | null; configured: string[] };
type Account = { id: string; name: string; connectionId: string; location: string | null; kind: string | null; subdomain: string | null; deployments: Deployment[] | null; deploymentsError: string | null };
type Snapshot = { syncedAt: string; status: string; error: string | null; accounts: Account[]; subscriptions: { connectionId: string; status: string; error: string | null; accounts: number }[] };

const emptyConnection: OnlineConnection = { id: '', label: '', kind: 'federated', tenantId: '', subscriptionId: '', clientId: '' };
const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Online only: the Foundry connections the Gateway uses (same-tenant managed identity or
 * cross-tenant workload identity federation), their accounts and deployments, and the models
 * served from them. Every change is saved to the Gateway database and audited.
 */
export function OnlineFoundry({ ctx }: { ctx: Ctx }) {
  const { settings, setSettings, save } = useOnlineSettings(ctx);
  const { token, setError } = ctx;
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [draft, setDraft] = useState<OnlineConnection>(emptyConnection);
  const [busy, setBusy] = useState('');
  const loadInventory = useCallback(() => api<{ snapshot: Snapshot | null }>('/portal/api/online/inventory', token).then(r => setSnapshot(r.snapshot)).catch(e => setError(describeError(e))), [token, setError]);
  useEffect(() => { void loadInventory(); }, [loadInventory]);
  if (!settings) return <Header />;

  const validDraft = /^[a-z0-9-]{1,40}$/.test(draft.id) && draft.id !== 'default' && draft.label.trim() && guid.test(draft.tenantId)
    && (!draft.subscriptionId || guid.test(draft.subscriptionId)) && (draft.kind === 'managed-identity' || guid.test(draft.clientId ?? ''))
    && !settings.connections.some(c => c.id === draft.id);
  async function addConnection() {
    const c: OnlineConnection = { id: draft.id, label: draft.label.trim(), kind: draft.kind, tenantId: draft.tenantId, ...(draft.subscriptionId ? { subscriptionId: draft.subscriptionId } : {}), ...(draft.kind === 'federated' ? { clientId: draft.clientId } : {}) };
    if (await save('connections', [...settings!.connections, c])) setDraft(emptyConnection);
  }
  async function sync(connectionId: string) {
    setBusy(`sync:${connectionId}`);
    try { setSnapshot((await post<{ snapshot: Snapshot }>('/portal/api/online/inventory/sync', token, { connectionId })).snapshot); }
    catch (e) { setError(describeError(e)); }
    finally { setBusy(''); }
  }
  async function addModel(account: Account, d: Deployment) {
    setBusy(`add:${account.id}/${d.name}`);
    try {
      setSettings(await post<OnlineSettings>('/portal/api/online/models/from-deployment', token, { accountId: account.id, deployment: d.name, version: settings!.versions.models }));
      await loadInventory();
    } catch (e) { setError(describeError(e)); }
    finally { setBusy(''); }
  }

  return <>
    <Header />
    <section className="card panel">
      <div className="panel-title"><div><h2>连接</h2><p>跨租户连接使用工作负载标识联合：多租户应用的联合凭据需信任推理标识（client ID <span className="mono">{settings.identity.inferenceClientId}</span>），其在目标租户的服务主体需有 Foundry 角色和订阅 Reader。</p></div></div>
      {settings.connections.map(c => {
        const result = snapshot?.subscriptions.find(s => s.connectionId === c.id);
        return <div className="sub-row" key={c.id}>
          <div><strong>{c.label} <span className="pill tiny">{c.kind === 'federated' ? '跨租户 WIF' : '同租户 UAMI'}</span></strong>
            <small className="mono">{c.id} · 租户 {c.tenantId}{c.subscriptionId ? ` · 订阅 ${c.subscriptionId}` : ' · 未设订阅，无法盘点'}{c.clientId ? ` · 应用 ${c.clientId}` : ''}</small>
            {result && <small>{result.status === 'ok' ? `已同步 ${result.accounts} 个账户` : `同步${result.status === 'partial' ? '部分完成' : '失败'}：${result.error ?? ''}`}</small>}</div>
          <div className="actions">
            <button className="button small" disabled={!c.subscriptionId || !!busy} onClick={() => void sync(c.id)}><Icon name="refresh" size={14} />{busy === `sync:${c.id}` ? '同步中…' : '同步'}</button>
            <button className="button small ghost" disabled={!!busy} onClick={() => { if (window.confirm(`删除连接 ${c.label}？使用它的模型需先删除。`)) void save('connections', settings.connections.filter(x => x.id !== c.id)); }}>删除</button>
          </div>
        </div>;
      })}
      {!settings.connections.length && <p className="muted">还没有连接。</p>}
      <div className="inline-form">
        <input aria-label="连接 ID" placeholder="id（小写字母、数字、-）" value={draft.id} onChange={e => setDraft({ ...draft, id: e.target.value.trim() })} />
        <input aria-label="名称" placeholder="名称" value={draft.label} onChange={e => setDraft({ ...draft, label: e.target.value })} />
        <select aria-label="类型" value={draft.kind} onChange={e => setDraft({ ...draft, kind: e.target.value as OnlineConnection['kind'] })}><option value="federated">跨租户（WIF）</option><option value="managed-identity">同租户（UAMI）</option></select>
        <input aria-label="租户 ID" placeholder="租户 ID" value={draft.tenantId} onChange={e => setDraft({ ...draft, tenantId: e.target.value.trim() })} />
        <input aria-label="订阅 ID" placeholder="订阅 ID（盘点用）" value={draft.subscriptionId ?? ''} onChange={e => setDraft({ ...draft, subscriptionId: e.target.value.trim() })} />
        {draft.kind === 'federated' && <input aria-label="应用 client ID" placeholder="多租户应用 client ID" value={draft.clientId ?? ''} onChange={e => setDraft({ ...draft, clientId: e.target.value.trim() })} />}
        <button className="button" disabled={!validDraft} onClick={() => void addConnection()}>添加连接</button>
      </div>
    </section>

    {snapshot && <section className="card table-card">
      <div className="panel-title"><div><h2>部署</h2><p>最近同步：{new Date(snapshot.syncedAt).toLocaleString()}。加入后立即可用；默认限额为未知，可在下方模型列表中设置。</p></div></div>
      <table><thead><tr><th>账户</th><th>部署</th><th>模型</th><th>SKU</th><th>状态</th><th /></tr></thead><tbody>
        {snapshot.accounts.flatMap(a => (a.deployments ?? []).map(d => <tr key={`${a.id}/${d.name}`}>
          <td><strong className="cell-title">{a.name}</strong><small>{a.location} · {settings.connections.find(c => c.id === a.connectionId)?.label ?? a.connectionId}</small></td>
          <td className="mono">{d.name}</td><td>{d.model} <small>{d.version} · {d.format}</small></td><td>{d.sku} {d.capacity != null && <small>容量 {d.capacity}</small>}</td><td>{d.state}</td>
          <td>{d.configured.length ? <span className="pill ok">已加入 {d.configured.join(', ')}</span>
            : <button className="button small" disabled={!a.subdomain || !!busy} title={a.subdomain ? '' : '账户没有自定义子域名'} onClick={() => void addModel(a, d)}>{busy === `add:${a.id}/${d.name}` ? '加入中…' : '加入 Gateway'}</button>}</td>
        </tr>))}
      </tbody></table>
      {!snapshot.accounts.length && <div className="empty">同步后在此列出账户与部署。{snapshot.error ?? ''}</div>}
    </section>}

    <Models settings={settings} save={save} />
  </>;
}

function Models({ settings, save }: { settings: OnlineSettings; save: ReturnType<typeof useOnlineSettings>['save'] }) {
  const [edits, setEdits] = useState<Record<string, { input: string; output: string }>>({});
  const value = (m: OnlineModel, k: 'input' | 'output') => edits[m.id]?.[k] ?? (m.limits[k] == null ? '' : String(m.limits[k]));
  const valid = (v: string) => v.trim() === '' || (Number.isInteger(Number(v)) && Number(v) > 0);
  async function saveLimits(m: OnlineModel) {
    const e = edits[m.id];
    if (!e) return;
    const next = settings.models.map(x => x.id === m.id ? { ...x, limits: { input: nullableNumber(e.input), output: nullableNumber(e.output) } } : x);
    if (await save('models', next)) setEdits(s => { const rest = { ...s }; delete rest[m.id]; return rest; });
  }
  function toggle(m: OnlineModel, k: 'tools' | 'vision' | 'reasoning') {
    const order = [null, true, false] as const;
    const nextValue = order[(order.indexOf(m.capabilities[k]) + 1) % order.length]!;
    void save('models', settings.models.map(x => x.id === m.id ? { ...x, capabilities: { ...x.capabilities, [k]: nextValue } } : x));
  }
  const label = (v: boolean | null) => v === null ? '未知' : v ? '是' : '否';
  return <section className="card table-card">
    <div className="panel-title"><div><h2>Gateway 模型</h2><p>调用方用模型 ID 调用。限额留空表示未知；能力点击切换 未知 → 是 → 否。</p></div></div>
    <table><thead><tr><th>模型 ID</th><th>连接 / 部署</th><th>输入上限</th><th>输出上限</th><th>工具</th><th>图片</th><th>推理</th><th /></tr></thead><tbody>
      {settings.models.map(m => <tr key={m.id}>
        <td><strong className="cell-title">{m.id}</strong><small>{m.baseModel} · {m.protocol}</small></td>
        <td><small className="mono">{m.connection ?? '推理标识'} · {m.resource}/{m.deployment}</small></td>
        {(['input', 'output'] as const).map(k => <td key={k}><input className={valid(value(m, k)) ? '' : 'invalid'} aria-label={`${m.id} ${k}`} style={{ width: 96 }} value={value(m, k)} onChange={e => setEdits(s => ({ ...s, [m.id]: { input: value(m, 'input'), output: value(m, 'output'), [k]: e.target.value } }))} /></td>)}
        {(['tools', 'vision', 'reasoning'] as const).map(k => <td key={k}><button className="button small ghost" onClick={() => toggle(m, k)}>{label(m.capabilities[k])}</button></td>)}
        <td className="actions">
          {edits[m.id] && <button className="button small" disabled={!valid(value(m, 'input')) || !valid(value(m, 'output'))} onClick={() => void saveLimits(m)}>保存</button>}
          <button className="button small ghost" onClick={() => { if (window.confirm(`删除模型 ${m.id}？调用方将无法再使用它。`)) void save('models', settings.models.filter(x => x.id !== m.id)); }}>删除</button>
        </td>
      </tr>)}
    </tbody></table>
    {!settings.models.length && <div className="empty">还没有模型：同步连接后从部署列表加入。</div>}
  </section>;
}

function Header() {
  return <div className="heading"><div><p className="eyebrow">Foundry</p><h1>Foundry 连接</h1><p className="muted">管理 Gateway 通过托管标识访问的 Foundry 资源。修改保存在 Gateway 数据库，约 15 秒内所有副本生效，并记录审计日志。</p></div></div>;
}
