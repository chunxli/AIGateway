import { useEffect, useState } from 'react';
import { api, describeError, fmt, type Ctx } from '../lib';

type Limits = { requestsPerMinute?: number; userRequestsPerMinute?: number; dailyTokens?: number; userDailyTokens?: number; dailyCostUsd?: number; userDailyCostUsd?: number };
type App = {
  appId: string; label: string | null; kind: 'app' | 'entra'; issuer: string; audience: string; allowedModels: string[] | null;
  limits: Limits; maxTokenLifetimeSeconds: number; requiredRoles?: string[];
  today: { requests: number; tokens: number; costUsd: number; users: number };
};
const usd = (n: number) => `USD ${n}`;
const limitText = (l: Limits) => [
  l.requestsPerMinute && `应用 ${l.requestsPerMinute}/分`, l.userRequestsPerMinute && `每用户 ${l.userRequestsPerMinute}/分`,
  l.dailyTokens && `应用 ${fmt(l.dailyTokens)} tokens/日`, l.userDailyTokens && `每用户 ${fmt(l.userDailyTokens)} tokens/日`,
  l.dailyCostUsd && `应用 ${usd(l.dailyCostUsd)}/日`, l.userDailyCostUsd && `每用户 ${usd(l.userDailyCostUsd)}/日`,
].filter(Boolean).join(' · ') || '不限';

/** Online only: trusted issuers (apps and Entra callers), their limits and today's usage. Read-only. */
export function Apps({ ctx }: { ctx: Ctx }) {
  const [apps, setApps] = useState<App[] | null>(null);
  const { token, version, setError } = ctx;
  useEffect(() => {
    let active = true;
    void api<{ apps: App[] }>('/portal/api/apps', token).then(r => { if (active) setApps(r.apps); }).catch(e => { if (active) setError(describeError(e)); });
    return () => { active = false; };
  }, [token, version, setError]);
  return <>
    <div className="heading"><div><p className="eyebrow">Callers</p><h1>接入方</h1><p className="muted">可信签发方、允许的模型、限额与今日用量（UTC）。由部署配置管理，此页只读。</p></div></div>
    <section className="card table-card"><table><thead><tr><th>应用</th><th>签发方</th><th>允许的模型</th><th>限额</th><th className="num">今日请求</th><th className="num">今日 tokens</th><th className="num">今日费用</th><th className="num">用户</th></tr></thead>
      <tbody>{(apps ?? []).map(a => <tr key={a.appId}>
        <td><strong className="cell-title">{a.label ?? a.appId}</strong><small>{a.appId} · {a.kind === 'app' ? '应用令牌' : 'Entra'}</small></td>
        <td><span className="mono">{a.issuer}</span><small>aud {a.audience} · 令牌最长 {Math.round(a.maxTokenLifetimeSeconds / 60)} 分钟{a.requiredRoles?.length ? ` · 角色 ${a.requiredRoles.join(', ')}` : ''}</small></td>
        <td>{a.allowedModels ? a.allowedModels.join(', ') : '全部'}</td>
        <td><small>{limitText(a.limits)}</small></td>
        <td className="num">{fmt(a.today.requests)}</td><td className="num">{fmt(a.today.tokens)}</td><td className="num">{usd(Math.round(a.today.costUsd * 1e4) / 1e4)}</td><td className="num">{fmt(a.today.users)}</td>
      </tr>)}</tbody></table>{apps && !apps.length && <div className="empty">没有配置可信签发方。</div>}</section>
  </>;
}
