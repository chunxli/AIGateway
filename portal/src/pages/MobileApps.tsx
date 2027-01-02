import { useCallback, useEffect, useState } from 'react';
import { api, describeError, post, type Ctx } from '../lib';
import { useOnlineSettings, type MobileAppSetting } from '../online';
import { Dialog } from './Inventory';

type Installation = { keyId: string; mobileApp: string; environment: string; sub: string; counter: number; createdAt: string; lastUsedAt: string | null; bannedAt: string | null; banReason: string | null };
const when = (v: string | null) => v ? new Date(v).toLocaleString() : '—';

/** Online only: App Attest mobile apps (token service settings) and their installations, with blocking. */
export function MobileApps({ ctx }: { ctx: Ctx }) {
  const { settings, save } = useOnlineSettings(ctx);
  const [editing, setEditing] = useState<{ app: MobileAppSetting; isNew: boolean } | null>(null);
  const [search, setSearch] = useState('');
  const [installations, setInstallations] = useState<Installation[]>([]);
  const { token, setError } = ctx;
  const load = useCallback((q = '') => api<{ installations: Installation[] }>(`/portal/api/online/mobile/installations${q ? `?search=${encodeURIComponent(q)}` : ''}`, token)
    .then(r => setInstallations(r.installations)).catch(e => setError(describeError(e))), [token, setError]);
  useEffect(() => { void load(); }, [load]);
  if (!settings) return <Header />;
  const apps = settings.mobileApps;
  const mobileIds = settings.apps.filter(a => a.kind === 'mobile').map(a => a.appId);
  async function store(next: MobileAppSetting[]) { if (await save('mobileApps', next)) setEditing(null); }
  async function block(i: Installation, blocked: boolean) {
    const reason = blocked ? window.prompt(`封禁安装 ${i.sub}？原因（可选）：`) : '';
    if (reason === null) return;
    try { await post('/portal/api/online/mobile/block', token, { target: i.keyId, blocked, reason }); await load(search); }
    catch (e) { setError(describeError(e)); }
  }
  return <>
    <Header action={<button className="primary" onClick={() => setEditing({ isNew: true, app: { id: '', appIdentifier: '', environments: {}, keyVaultKeyId: '', tokenTtlSeconds: 600 } })}>添加移动 App</button>} />
    <section className="card table-card"><table><thead><tr><th>App</th><th>App ID（Team.Bundle）</th><th>生产 → 接入方</th><th>开发 → 接入方</th><th>签名密钥</th><th className="num">令牌有效期</th><th /></tr></thead>
      <tbody>{apps.map(a => <tr key={a.id}>
        <td><strong className="cell-title">{a.label ?? a.id}</strong><small>{a.id}</small></td>
        <td className="mono">{a.appIdentifier}</td>
        <td>{a.environments.production?.appId ?? '不接受'}</td>
        <td>{a.environments.development?.appId ?? '不接受'}</td>
        <td><small className="mono">{a.keyVaultKeyId}</small></td>
        <td className="num">{a.tokenTtlSeconds ?? 600} 秒</td>
        <td className="actions"><button className="button small" onClick={() => setEditing({ isNew: false, app: structuredClone(a) })}>编辑</button>
          <button className="button small ghost" onClick={() => { if (window.confirm(`删除移动 App ${a.label ?? a.id}？它的安装将无法再换取令牌。`)) void store(apps.filter(x => x.id !== a.id)); }}>删除</button></td>
      </tr>)}</tbody></table>{!apps.length && <div className="empty">没有移动 App。</div>}</section>
    <p className="muted">接口：POST {location.origin}/mobile/v1/app-attest/challenge、/app-attest/register、/token；JWKS {location.origin}/mobile/v1/jwks.json。</p>

    <div className="heading"><div><h2>安装</h2><p className="muted">每个 App Attest 密钥一行；sub 是随机生成的匿名 ID。按 key ID 或 sub 精确查找。</p></div>
      <form className="inline-form" onSubmit={e => { e.preventDefault(); void load(search.trim()); }}><input value={search} onChange={e => setSearch(e.target.value)} placeholder="key ID 或 sub" /><button className="button small">查找</button></form></div>
    <section className="card table-card"><table><thead><tr><th>sub</th><th>App / 环境</th><th>注册</th><th>最近换取令牌</th><th className="num">计数器</th><th>状态</th><th /></tr></thead>
      <tbody>{installations.map(i => <tr key={i.keyId}>
        <td><span className="mono">{i.sub}</span><small className="mono">{i.keyId}</small></td>
        <td>{i.mobileApp}<small>{i.environment === 'production' ? '生产' : '开发'}</small></td>
        <td>{when(i.createdAt)}</td><td>{when(i.lastUsedAt)}</td><td className="num">{i.counter}</td>
        <td>{i.bannedAt ? <span className="pill bad">已封禁{i.banReason ? `：${i.banReason}` : ''}</span> : <span className="pill ok">正常</span>}</td>
        <td className="actions">{i.bannedAt
          ? <button className="button small" onClick={() => void block(i, false)}>解除封禁</button>
          : <button className="button small ghost" onClick={() => void block(i, true)}>封禁</button>}</td>
      </tr>)}</tbody></table>{!installations.length && <div className="empty">没有安装记录。</div>}</section>
    {editing && <MobileEditor initial={editing.app} isNew={editing.isNew} mobileIds={mobileIds} taken={apps.map(a => a.id)} onCancel={() => setEditing(null)}
      onSave={app => void store(editing.isNew ? [...apps, app] : apps.map(x => x.id === editing.app.id ? app : x))} />}
  </>;
}

function MobileEditor({ initial, isNew, mobileIds, taken, onCancel, onSave }: { initial: MobileAppSetting; isNew: boolean; mobileIds: string[]; taken: string[]; onCancel: () => void; onSave: (app: MobileAppSetting) => void }) {
  const [a, setA] = useState(initial);
  const [prod, setProd] = useState(initial.environments.production?.appId ?? '');
  const [dev, setDev] = useState(initial.environments.development?.appId ?? '');
  const set = (patch: Partial<MobileAppSetting>) => setA(x => ({ ...x, ...patch }));
  const idOk = /^[a-z0-9][a-z0-9-]{0,39}$/.test(a.id) && (!isNew || !taken.includes(a.id));
  const identifierOk = /^[A-Z0-9]{10}\.[A-Za-z0-9.-]{1,200}$/.test(a.appIdentifier);
  const keyOk = /^https:\/\/[a-z0-9-]{3,24}\.vault\.azure\.net\/keys\/[A-Za-z0-9-]{1,127}$/.test(a.keyVaultKeyId);
  const ttl = a.tokenTtlSeconds ?? 600;
  const ok = idOk && identifierOk && keyOk && (prod || dev) && prod !== dev && ttl >= 300 && ttl <= 900;
  const envSelect = (value: string, onChange: (v: string) => void) => <select value={value} onChange={e => onChange(e.target.value)}>
    <option value="">不接受</option>{mobileIds.map(id => <option key={id} value={id}>{id}</option>)}</select>;
  return <Dialog title={isNew ? '添加移动 App' : `编辑 ${initial.label ?? initial.id}`} onClose={onCancel} wide>
    <div className="form-grid">
      <label>ID<input className={idOk || !a.id ? '' : 'invalid'} value={a.id} disabled={!isNew} onChange={e => set({ id: e.target.value.trim() })} placeholder="medical-collection-ios" /></label>
      <label>名称<input value={a.label ?? ''} onChange={e => set({ label: e.target.value || undefined })} /></label>
      <label>App ID（Team ID.Bundle ID）<input className={identifierOk || !a.appIdentifier ? '' : 'invalid'} value={a.appIdentifier} onChange={e => set({ appIdentifier: e.target.value.trim() })} placeholder="ABCDE12345.com.example.app" /></label>
      <label>Key Vault 密钥（不带版本）<input className={keyOk || !a.keyVaultKeyId ? '' : 'invalid'} value={a.keyVaultKeyId} onChange={e => set({ keyVaultKeyId: e.target.value.trim() })} placeholder="https://<vault>.vault.azure.net/keys/mobile-jwt-signing" /></label>
      <label>生产（App Store / TestFlight）→ 接入方{envSelect(prod, setProd)}</label>
      <label>开发（Xcode 真机）→ 接入方{envSelect(dev, setDev)}</label>
      <label>令牌有效期（秒，300–900）<input value={ttl} onChange={e => set({ tokenTtlSeconds: Number(e.target.value) || undefined })} /></label>
    </div>
    <p className="muted">接入方需要先在「接入方」页以 App Attest 类型创建；模型和限额在那里设置。</p>
    <div className="modal-actions"><button className="button ghost" onClick={onCancel}>取消</button>
      <button className="primary" disabled={!ok} onClick={() => onSave({ id: a.id, ...(a.label?.trim() ? { label: a.label.trim() } : {}), appIdentifier: a.appIdentifier, keyVaultKeyId: a.keyVaultKeyId, tokenTtlSeconds: ttl,
        environments: { ...(prod ? { production: { appId: prod } } : {}), ...(dev ? { development: { appId: dev } } : {}) } })}>保存</button></div>
  </Dialog>;
}

function Header({ action }: { action?: React.ReactNode }) {
  return <div className="heading"><div><p className="eyebrow">Mobile</p><h1>移动 App</h1><p className="muted">用 Apple App Attest 证明安装来自正版 App，再由本 Gateway 签发短期令牌。签名私钥在 Key Vault，不会离开 Key Vault。</p></div>{action}</div>;
}
