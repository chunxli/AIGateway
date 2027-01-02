import { useEffect, useState } from 'react';
import { api, describeError, fmt, type Ctx } from '../lib';
import { useOnlineSettings, optionalNumber, type AppIssuer, type AppLimits } from '../online';
import { Dialog } from './Inventory';

type Usage = { appId: string; today: { requests: number; tokens: number; costUsd: number; users: number } };
const usd = (n: number) => `USD ${n}`;
const limitText = (l: AppLimits) => [
  l.requestsPerMinute && `应用 ${l.requestsPerMinute}/分`, l.userRequestsPerMinute && `每用户 ${l.userRequestsPerMinute}/分`,
  l.dailyTokens && `应用 ${fmt(l.dailyTokens)} tokens/日`, l.userDailyTokens && `每用户 ${fmt(l.userDailyTokens)} tokens/日`,
  l.dailyCostUsd && `应用 ${usd(l.dailyCostUsd)}/日`, l.userDailyCostUsd && `每用户 ${usd(l.userDailyCostUsd)}/日`,
  l.dailyRequests && `应用 ${fmt(l.dailyRequests)} 次/日`, l.userDailyRequests && `每用户 ${fmt(l.userDailyRequests)} 次/日`,
].filter(Boolean).join(' · ') || '不限';
const limitFields: [keyof AppLimits, string][] = [
  ['requestsPerMinute', '应用每分钟请求'], ['userRequestsPerMinute', '每用户每分钟请求'], ['dailyTokens', '应用每日 tokens'],
  ['userDailyTokens', '每用户每日 tokens'], ['dailyCostUsd', '应用每日费用 (USD)'], ['userDailyCostUsd', '每用户每日费用 (USD)'],
  ['dailyRequests', '应用每日请求'], ['userDailyRequests', '每用户每日请求'],
];
const kindText = { app: '应用令牌', entra: 'Entra', mobile: 'App Attest（本 Gateway 签发）' } as const;

/** Online only: trusted issuers (apps and Entra callers), their limits and today's usage. Edited by the administrator. */
export function Apps({ ctx }: { ctx: Ctx }) {
  const { settings, save } = useOnlineSettings(ctx);
  const [usage, setUsage] = useState<Usage[]>([]);
  const [editing, setEditing] = useState<{ app: AppIssuer; isNew: boolean } | null>(null);
  const { token, version, setError } = ctx;
  useEffect(() => {
    let active = true;
    void api<{ apps: Usage[] }>('/portal/api/apps', token).then(r => { if (active) setUsage(r.apps); }).catch(e => { if (active) setError(describeError(e)); });
    return () => { active = false; };
  }, [token, version, setError, settings?.versions.apps]);
  if (!settings) return <Header />;
  const apps = settings.apps;
  async function store(next: AppIssuer[]) { if (await save('apps', next)) setEditing(null); }
  return <>
    <Header action={<button className="primary" onClick={() => setEditing({ isNew: true, app: { kind: 'app', appId: '', audience: '', issuer: '', jwksUri: '', algorithms: ['ES256'], maxTokenLifetimeSeconds: 900, limits: {} } })}>添加接入方</button>} />
    <section className="card table-card"><table><thead><tr><th>应用</th><th>签发方</th><th>允许的模型</th><th>限额</th><th className="num">今日请求</th><th className="num">今日 tokens</th><th className="num">今日费用</th><th className="num">用户</th><th /></tr></thead>
      <tbody>{apps.map(a => {
        const today = usage.find(u => u.appId === a.appId)?.today ?? { requests: 0, tokens: 0, costUsd: 0, users: 0 };
        return <tr key={a.appId}>
          <td><strong className="cell-title">{a.label ?? a.appId}</strong><small>{a.appId} · {kindText[a.kind]}</small></td>
          <td><span className="mono">{a.kind === 'app' ? a.issuer : a.kind === 'mobile' ? `${location.origin}/mobile/${a.appId}` : `Entra ${a.tenantId}`}</span><small>aud {a.kind === 'mobile' ? location.origin : a.audience}{a.requiredRoles?.length ? ` · 角色 ${a.requiredRoles.join(', ')}` : ''}</small></td>
          <td>{a.allowedModels ? a.allowedModels.join(', ') : '全部'}</td>
          <td><small>{limitText(a.limits)}</small></td>
          <td className="num">{fmt(today.requests)}</td><td className="num">{fmt(today.tokens)}</td><td className="num">{usd(Math.round(today.costUsd * 1e4) / 1e4)}</td><td className="num">{fmt(today.users)}</td>
          <td className="actions"><button className="button small" onClick={() => setEditing({ isNew: false, app: structuredClone(a) })}>编辑</button>
            <button className="button small ghost" onClick={() => { if (window.confirm(`删除接入方 ${a.label ?? a.appId}？它签发的令牌将立即失效。`)) void store(apps.filter(x => x.appId !== a.appId)); }}>删除</button></td>
        </tr>;
      })}</tbody></table>{!apps.length && <div className="empty">没有接入方：所有调用都会被拒绝。</div>}</section>
    {editing && <AppEditor initial={editing.app} isNew={editing.isNew} models={settings.models.map(m => m.id)} taken={apps.map(a => a.appId)}
      onCancel={() => setEditing(null)}
      onSave={app => void store(editing.isNew ? [...apps, app] : apps.map(x => x.appId === editing.app.appId ? app : x))} />}
  </>;
}

function AppEditor({ initial, isNew, models, taken, onCancel, onSave }: { initial: AppIssuer; isNew: boolean; models: string[]; taken: string[]; onCancel: () => void; onSave: (app: AppIssuer) => void }) {
  const [a, setA] = useState<AppIssuer>(initial);
  const [limits, setLimits] = useState<Record<string, string>>(Object.fromEntries(limitFields.map(([k]) => [k, initial.limits[k] == null ? '' : String(initial.limits[k])])));
  const [roles, setRoles] = useState((initial.requiredRoles ?? []).join(', '));
  const set = (patch: Partial<AppIssuer>) => setA(x => ({ ...x, ...patch }));
  const positive = (v: string) => v.trim() === '' || Number(v) > 0;
  const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const idOk = /^[a-z0-9][a-z0-9-]{0,39}$/.test(a.appId) && a.appId !== 'admin' && (!isNew || !taken.includes(a.appId));
  const issuerOk = a.kind === 'mobile' || (a.kind === 'app' ? /^https?:\/\//.test(a.issuer ?? '') && /^https:\/\//.test(a.jwksUri ?? '') : guid.test(a.tenantId ?? ''));
  const ok = idOk && issuerOk && (a.kind === 'mobile' || (a.audience ?? '').trim() !== '') && Object.values(limits).every(positive);
  function build(): AppIssuer {
    const lim: AppLimits = {};
    for (const [k] of limitFields) { const v = optionalNumber(limits[k] ?? ''); if (v !== undefined) lim[k] = v; }
    const base = { appId: a.appId, ...(a.label?.trim() ? { label: a.label.trim() } : {}), limits: lim, ...(a.allowedModels ? { allowedModels: a.allowedModels } : {}) };
    if (a.kind === 'mobile') return { kind: 'mobile', ...base };
    const common = { ...base, audience: (a.audience ?? '').trim(), ...(a.maxTokenLifetimeSeconds ? { maxTokenLifetimeSeconds: a.maxTokenLifetimeSeconds } : {}) };
    return a.kind === 'app'
      ? { kind: 'app', ...common, issuer: a.issuer!.trim(), jwksUri: a.jwksUri!.trim(), algorithms: a.algorithms?.length ? a.algorithms : ['ES256', 'RS256'] }
      : { kind: 'entra', ...common, tenantId: a.tenantId!, requiredRoles: roles.split(',').map(r => r.trim()).filter(Boolean) };
  }
  return <Dialog title={isNew ? '添加接入方' : `编辑 ${initial.label ?? initial.appId}`} onClose={onCancel} wide>
    <div className="form-grid">
      <label>类型<select value={a.kind} disabled={!isNew} onChange={e => set({ kind: e.target.value as AppIssuer['kind'], maxTokenLifetimeSeconds: e.target.value === 'app' ? 900 : 86_400 })}><option value="app">应用令牌（自有后端签发）</option><option value="entra">Entra（工作负载 / 托管标识）</option><option value="mobile">App Attest（本 Gateway 签发，见「移动 App」）</option></select></label>
      <label>应用 ID<input className={idOk || !a.appId ? '' : 'invalid'} value={a.appId} disabled={!isNew} onChange={e => set({ appId: e.target.value.trim() })} placeholder="chat-app" /></label>
      <label>名称<input value={a.label ?? ''} onChange={e => set({ label: e.target.value })} /></label>
      {a.kind !== 'mobile' && <label>Audience<input value={a.audience ?? ''} onChange={e => set({ audience: e.target.value })} placeholder={a.kind === 'app' ? 'https://aigw.example.com' : 'Gateway 应用注册的 client ID'} /></label>}
      {a.kind === 'mobile' ? <p className="muted">令牌由本 Gateway 的移动令牌服务签发：iss {location.origin}/mobile/{a.appId || '<应用 ID>'}，aud {location.origin}。在「移动 App」页把 App 的环境指向这个应用 ID。</p> : a.kind === 'app' ? <>
        <label>Issuer<input value={a.issuer ?? ''} onChange={e => set({ issuer: e.target.value })} placeholder="https://auth.example.com" /></label>
        <label>JWKS 地址 (https)<input value={a.jwksUri ?? ''} onChange={e => set({ jwksUri: e.target.value })} /></label>
        <label>算法<select value={(a.algorithms ?? []).join(',')} onChange={e => set({ algorithms: e.target.value.split(',') as AppIssuer['algorithms'] })}><option value="ES256">ES256</option><option value="RS256">RS256</option><option value="ES256,RS256">ES256 或 RS256</option></select></label>
        <label>令牌最长有效期（秒，≤3600）<input value={a.maxTokenLifetimeSeconds ?? 900} onChange={e => set({ maxTokenLifetimeSeconds: Number(e.target.value) || undefined })} /></label>
      </> : <>
        <label>租户 ID<input value={a.tenantId ?? ''} onChange={e => set({ tenantId: e.target.value.trim() })} /></label>
        <label>必需的应用角色（逗号分隔）<input value={roles} onChange={e => setRoles(e.target.value)} placeholder="Gateway.Invoke" /></label>
      </>}
    </div>
    <strong>允许的模型</strong>
    <div className="check-list">
      <label><input type="checkbox" checked={!a.allowedModels} onChange={e => set({ allowedModels: e.target.checked ? undefined : [] })} />全部模型</label>
      {a.allowedModels && models.map(id => <label key={id}><input type="checkbox" checked={a.allowedModels!.includes(id)} onChange={e => set({ allowedModels: e.target.checked ? [...a.allowedModels!, id] : a.allowedModels!.filter(x => x !== id) })} />{id}</label>)}
    </div>
    <strong>限额（留空表示不限）</strong>
    <div className="form-grid">{limitFields.map(([k, label]) => <label key={k}>{label}<input className={positive(limits[k] ?? '') ? '' : 'invalid'} value={limits[k] ?? ''} onChange={e => setLimits(l => ({ ...l, [k]: e.target.value }))} /></label>)}</div>
    <div className="modal-actions"><button className="button ghost" onClick={onCancel}>取消</button><button className="primary" disabled={!ok} onClick={() => onSave(build())}>保存</button></div>
  </Dialog>;
}

function Header({ action }: { action?: React.ReactNode }) {
  return <div className="heading"><div><p className="eyebrow">Callers</p><h1>接入方</h1><p className="muted">可信签发方、允许的模型、限额与今日用量（UTC）。修改保存在 Gateway 数据库，约 15 秒内所有副本生效，并记录审计日志。</p></div>{action}</div>;
}
