import { useEffect, useState } from 'react';
import { Icon, useModal } from '../ui';
import { api, describeError, post, type Ctx } from '../lib';

type Tenant = { tenantId: string; name: string | null; domain: string | null; error: string | null; account: string | null };
type Sub = { subscriptionId: string; tenantId: string; name: string; state: string | null; tenantName: string | null; added: boolean };
type Discovery = { state: 'idle' | 'pending' | 'ready' | 'failed'; message?: string; account: string | null; tenants: Tenant[]; subscriptions: Sub[] };
export const AUTOSYNC_KEY = 'aigw-autosync';

/**
 * Account-first subscription setup: sign in once in the browser, pick from the subscriptions that
 * account can see. Used for first-run onboarding and from the inventory page.
 */
export function AddSubscription({ ctx, onClose, onManual, onAdded }: { ctx: Ctx; onClose: () => void; onManual?: () => void; onAdded?: () => void }) {
  const [d, setD] = useState<Discovery | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [added, setAdded] = useState<number | null>(null);
  const modal = useModal<HTMLDivElement>(onClose);
  const { token, setError } = ctx;
  useEffect(() => {
    let active = true;
    void api<Discovery>('/portal/api/connections/discover', token).then(v => { if (active) setD(v); }).catch(e => { if (active) setError(describeError(e)); });
    return () => { active = false; };
  }, [token, setError]);
  const pending = d?.state === 'pending';
  useEffect(() => {
    if (!pending) return;
    // Polls one request at a time (a slow response never overlaps the next) and stops on unmount.
    let active = true;
    let timer = 0;
    const poll = () => void api<Discovery>('/portal/api/connections/discover', ctx.token).then(next => {
      if (!active) return;
      setD(next);
      // Preselect enabled, not-yet-added subscriptions once the list arrives.
      if (next.state === 'ready') setChosen(c => c.length ? c : next.subscriptions.filter(s => !s.added && (s.state ?? 'Enabled') === 'Enabled').map(s => s.subscriptionId));
    }).catch(() => {}).finally(() => { if (active) timer = window.setTimeout(poll, 1500); });
    timer = window.setTimeout(poll, 1500);
    return () => { active = false; window.clearTimeout(timer); };
  }, [pending, ctx.token]);
  async function start(tenantId?: string) {
    try { setD(await post<Discovery>('/portal/api/connections/discover/start', ctx.token, tenantId ? { tenantId } : {})); } catch (e) { ctx.setError(describeError(e)); }
  }
  async function cancel() { try { setD(await post<Discovery>('/portal/api/connections/discover/cancel', ctx.token)); } catch (e) { ctx.setError(describeError(e)); } }
  async function add() {
    setBusy(true);
    try {
      const r = await post<{ added: string[] }>('/portal/api/connections/discover/add', ctx.token, { subscriptionIds: chosen });
      setAdded(r.added.length);
      await ctx.reload();
      onAdded?.();
    } catch (e) { ctx.setError(describeError(e)); }
    finally { setBusy(false); }
  }
  const toggle = (id: string) => setChosen(c => c.includes(id) ? c.filter(x => x !== id) : [...c, id]);
  const tenants = d?.tenants ?? [];
  const subsOf = (t: Tenant) => (d?.subscriptions ?? []).filter(s => s.tenantId === t.tenantId);

  return <div className="modal-backdrop">
    <div ref={modal} tabIndex={-1} className="modal card modal-wide onboarding" role="dialog" aria-modal="true" aria-label="添加 Azure 订阅">
      <div className="modal-head"><h2><Icon name="inventory" size={18} /> 添加 Azure 订阅</h2>{added === null && <button className="icon-button small" aria-label="关闭" onClick={onClose}><Icon name="close" size={14} /></button>}</div>
      {added !== null ? <>
        <div className="banner"><Icon name="check" size={16} /><div><strong>已添加 {added} 个订阅</strong>，已使用你的登录，无需再次登录。</div></div>
        <p className="muted">下一步：同步这些订阅中的 Foundry 资源与部署，然后把要用的部署“加入 Gateway”。</p>
        <div className="modal-actions"><button className="button ghost" onClick={onClose}>稍后</button>
          <button className="primary" onClick={() => { sessionStorage.setItem(AUTOSYNC_KEY, '1'); onClose(); ctx.navigate('inventory'); }}><Icon name="refresh" size={15} />同步资源</button></div>
      </> : !d || d.state === 'idle' || (d.state === 'failed' && !d.subscriptions.length) ? <>
        <p>用浏览器登录你的 Azure 账号，Gateway 会列出该账号可以访问的订阅，勾选要使用的即可。</p>
        <ul className="plain-list muted small">
          <li>只读取租户与订阅列表，不会创建或修改任何 Azure 资源，也不会调用模型。</li>
          <li>登录令牌只保存在本机 Gateway 进程中；如需重启后保留，可在“资源盘点”开启。</li>
          <li>不同账号的订阅可以之后再次添加，彼此的登录互不影响。</li>
        </ul>
        {d?.state === 'failed' && <p className="warning">{d.message}</p>}
        <div className="modal-actions">
          {onManual && <button className="button ghost" onClick={onManual}>手动输入租户与订阅 ID</button>}
          <button className="primary" disabled={!d} onClick={() => void start()}><Icon name="key" size={15} />登录 Azure 账号</button>
        </div>
      </> : <>
        {d.account && <p className="muted small">账号：<strong>{d.account}</strong></p>}
        {pending && <div className="banner"><Icon name="clock" size={16} /><div>{d.message ?? '等待浏览器登录…'}</div><button className="button small ghost" onClick={() => void cancel()}>取消</button></div>}
        {d.state === 'failed' && <p className="warning">{d.message}</p>}
        {d.state !== 'pending' && !d.subscriptions.length && !tenants.some(t => t.error) && <p className="warning">该账号没有可访问的订阅。请换一个账号登录，或请管理员授予订阅的 Reader 权限。</p>}
        <div className="tenant-list">{tenants.map(t => <div key={t.tenantId} className="tenant-block">
          <div className="tenant-head"><strong>{t.name ?? t.tenantId}</strong><small className="cell-muted">{t.domain ?? t.tenantId}</small>
            {t.error && <button className="button small" disabled={pending} onClick={() => void start(t.tenantId)}>登录此租户</button>}</div>
          {t.error ? <p className="muted small">{t.error}</p> : subsOf(t).length === 0 ? <p className="muted small">此租户中没有可访问的订阅。</p> :
            subsOf(t).map(s => <label key={s.subscriptionId} className={`picker-item ${chosen.includes(s.subscriptionId) ? 'on' : ''} ${s.added ? 'disabled' : ''}`}>
              <input type="checkbox" disabled={s.added} checked={s.added || chosen.includes(s.subscriptionId)} onChange={() => toggle(s.subscriptionId)} />
              <span><strong>{s.name}</strong><small className="mono">{s.subscriptionId}</small></span>
              {s.added ? <span className="pill tiny ok">已添加</span> : s.state && s.state !== 'Enabled' ? <span className="pill tiny warn">{s.state}</span> : null}
            </label>)}
        </div>)}</div>
        <div className="modal-actions">
          <button className="button ghost" disabled={pending} onClick={() => void start()}>换一个账号</button>
          <button className="primary" disabled={pending || busy || !chosen.length} onClick={() => void add()}>{busy ? '添加中…' : `添加所选（${chosen.length}）`}</button>
        </div>
      </>}
    </div>
  </div>;
}
