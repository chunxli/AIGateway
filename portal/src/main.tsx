import { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Icon, useTheme, type IconName } from './ui';
import { api, ApiError, describeError, post, SESSION, type Attempt, type CostAlert, type Ctx, type Status, type UpstreamIdentity } from './lib';
import { Login } from './pages/Login';
import { Overview } from './pages/Overview';
import { Requests } from './pages/Requests';
import { Performance, Usage } from './pages/Analytics';
import { Limits, Models, Playground } from './pages/Workbench';
import { DataManagement } from './pages/Operations';
import { Benchmark } from './pages/Benchmark';
import { Inventory } from './pages/Inventory';
import { Clients } from './pages/Clients';
import { AddSubscription } from './pages/AddSubscription';
import { CostAlertDialog, Costs, type CostState } from './pages/Costs';
import { Apps } from './pages/Apps';
import { OnlineFoundry } from './pages/OnlineFoundry';
import { OnlineAudit } from './pages/OnlineAudit';
import { MobileApps } from './pages/MobileApps';
import './style.css';

const pages = {
  overview: { title: '总览', icon: 'overview', render: Overview },
  models: { title: '模型与部署', icon: 'models', render: Models },
  inventory: { title: '资源盘点', icon: 'inventory', render: Inventory },
  clients: { title: '客户端接入', icon: 'plug', render: Clients },
  requests: { title: '请求记录', icon: 'requests', render: Requests },
  usage: { title: '用量与费用', icon: 'usage', render: Usage },
  costs: { title: '订阅费用', icon: 'wallet', render: Costs },
  performance: { title: '性能', icon: 'performance', render: Performance },
  playground: { title: '模型测试', icon: 'playground', render: Playground },
  benchmark: { title: '主动测速', icon: 'benchmark', render: Benchmark },
  limits: { title: '额度设置', icon: 'limits', render: Limits },
  data: { title: '数据管理', icon: 'data', render: DataManagement },
  apps: { title: '接入方', icon: 'plug', render: Apps },
  mobile: { title: '移动 App', icon: 'key', render: MobileApps },
  foundry: { title: 'Foundry 连接', icon: 'inventory', render: OnlineFoundry },
  audit: { title: '审计日志', icon: 'requests', render: OnlineAudit },
} satisfies Record<string, { title: string; icon: IconName; render: (p: { ctx: Ctx }) => React.ReactNode }>;
type Section = keyof typeof pages;
const navGroups: { label: string; items: Section[] }[] = [
  { label: '工作区', items: ['overview', 'models', 'inventory', 'clients'] },
  { label: '观测', items: ['requests', 'usage', 'costs', 'performance'] },
  { label: '工具', items: ['playground', 'benchmark'] },
  { label: '设置', items: ['limits', 'data'] },
];
// Online: a read-only view of a shared deployment; local-only tools and settings are not offered.
const onlineNavGroups: { label: string; items: Section[] }[] = [
  { label: '工作区', items: ['overview', 'apps', 'mobile', 'foundry', 'audit'] },
  { label: '观测', items: ['requests', 'usage', 'performance'] },
  { label: '工具', items: ['playground'] },
];

function App() {
  const [theme, setTheme] = useTheme();
  const [token, setToken] = useState('');
  const [status, setStatus] = useState<Status | null>(null);
  const [section, setSection] = useState<Section>('overview');
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);
  const reload = useCallback(async (key = token) => {
    setStatus(await api<Status>('/portal/api/status', key));
    setVersion(v => v + 1);
  }, [token]);
  // Online, the platform sign-in already authenticates the page: use that session instead of a key.
  useEffect(() => {
    let active = true;
    void api<Status>('/portal/api/status', SESSION).then(s => {
      if (active && s.auth === 'entra') { setStatus(s); setToken(SESSION); }
    }).catch(e => {
      // Online, the platform lets anonymous requests through and the Gateway answers 401 until
      // the administrator signs in; the local Gateway (loopback) uses the key login below.
      const local = ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname);
      if (active && !local && e instanceof ApiError && e.status === 401) window.location.href = '/.auth/login/aad?post_login_redirect_uri=/portal/';
    });
    return () => { active = false; };
  }, []);
  // Poll only while the browser Entra login is pending, so the page updates when it completes.
  const pending = status?.upstreamIdentity?.state === 'pending';
  useEffect(() => {
    if (!token || !pending) return;
    let active = true;
    const timer = window.setInterval(() => {
      void api<UpstreamIdentity>('/portal/api/upstream-identity', token)
        .then(value => { if (active) setStatus(s => s ? { ...s, upstreamIdentity: value } : s); })
        .catch(e => { if (active) setError(describeError(e)); });
    }, 2000);
    return () => { active = false; window.clearInterval(timer); };
  }, [token, pending]);

  // Cost alerts come from the status payload; a light poll of the stored results (no Azure call) keeps them current.
  const [alerts, setAlerts] = useState<CostAlert[]>([]);
  // First run: with no Azure subscription yet, the add-subscription dialog opens once per browser session.
  const [onboarding, setOnboarding] = useState(false);
  const needsSubscription = status?.mode === 'azure' && !!status.features?.discover && status.connectionsCount === 0;
  useEffect(() => { if (token && needsSubscription && !sessionStorage.getItem('aigw-onboarding-dismissed')) setOnboarding(true); }, [token, needsSubscription]);
  // Alerts acknowledged in this session stay hidden even if a status fetched before the acknowledgement
  // was saved still lists them; a new month or threshold has a new key and alerts again.
  const [acknowledged, setAcknowledged] = useState<ReadonlySet<string>>(new Set());
  const alertKey = (a: CostAlert) => `${a.connectionId}|${a.month}|${a.threshold}`;
  const showAlerts = useCallback((list: CostAlert[]) => setAlerts(list.filter(a => !acknowledged.has(alertKey(a)))), [acknowledged]);
  useEffect(() => { showAlerts(status?.costAlerts ?? []); }, [status?.costAlerts, showAlerts]);
  const costsEnabled = !!status?.features?.costs;
  useEffect(() => {
    if (!token || !costsEnabled) return;
    let active = true;
    const timer = window.setInterval(() => {
      void api<CostState>('/portal/api/costs', token).then(c => { if (active) showAlerts(c.alerts); }).catch(() => {});
    }, 5 * 60_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [token, costsEnabled, showAlerts]);
  async function acknowledge() {
    const current = alerts;
    setAcknowledged(previous => new Set([...previous, ...current.map(alertKey)]));
    setAlerts([]);
    try { for (const a of current) await post('/portal/api/costs/ack', token, { connectionId: a.connectionId }); }
    catch (e) { setError(describeError(e)); }
  }

  async function login(secret: string) {
    setError('');
    try {
      await reload(secret);
      // Verify the ledger is reachable with this credential before showing the workspace.
      await api<{ data: Attempt[] }>('/portal/api/requests?limit=1', secret);
      setToken(secret);
    } catch (e) { setStatus(null); setError(describeError(e)); }
  }
  // Stable across renders, so pages can list it as an effect dependency.
  const reloadSafely = useCallback(() => reload().catch(e => setError(describeError(e))), [reload]);
  if (!token || !status) return <Login onSubmit={login} error={error} />;

  const ctx: Ctx = {
    token, status, version, setError,
    setStatus: update => setStatus(s => s ? update(s) : s),
    reload: reloadSafely,
    navigate: id => { if (id in pages) { setSection(id as Section); setError(''); } },
  };
  const Page = pages[section].render;
  return <div className="shell">
    <aside className="sidebar">
      <div className="brand"><div className="brand-icon"><Icon name="shield" size={18} /></div><div><strong>AI Gateway</strong><small>Control plane</small></div></div>
      <nav aria-label="主导航">
        {(status.online ? onlineNavGroups : navGroups).map(group => <div className="nav-group" key={group.label}>
          <div className="nav-label">{group.label}</div>
          {group.items.map(id => <button key={id} className={`nav-item ${section === id ? 'selected' : ''}`} aria-current={section === id ? 'page' : undefined} onClick={() => ctx.navigate(id)}><Icon name={pages[id].icon} /><span>{pages[id].title}</span></button>)}
        </div>)}
      </nav>
      <div className="sidebar-bottom">
        <div className={`env-chip ${status.mode === 'azure' ? 'live' : ''}`}><span className="dot" />{status.mode === 'azure' ? 'Azure 真实调用' : 'Mock 模式'}</div>
        <small>{status.online ? '线上部署 · Entra 管理员登录' : '本地开发模式 · 不适用于公网'}</small>
      </div>
    </aside>
    <div className="workspace"><header className="topbar"><div className="crumbs">工作区<span className="slash">/</span><strong>{pages[section].title}</strong></div>
      <div className="top-actions">
        <button className="icon-button" title={theme === 'dark' ? '切换到浅色' : theme === 'light' ? '跟随系统' : '切换到深色'} aria-label="切换主题" onClick={() => setTheme(theme === 'system' ? 'dark' : theme === 'dark' ? 'light' : 'system')}><Icon name={theme === 'light' ? 'sun' : 'moon'} /></button>
        <button className="button small" onClick={() => void ctx.reload()}><Icon name="refresh" size={15} />刷新</button>
        <button className="button small ghost" onClick={() => { if (token === SESSION) { window.location.href = '/.auth/logout?post_logout_redirect_uri=/portal/'; return; } setToken(''); setStatus(null); setSection('overview'); setError(''); setAlerts([]); setAcknowledged(new Set()); setOnboarding(false); }}><Icon name="logout" size={15} />退出</button>
      </div></header>
      <main className="content">
        {needsSubscription && !onboarding && <div className="banner warn signin-banner" role="status"><Icon name="inventory" size={16} /><div><strong>还没有添加 Azure 订阅。</strong>登录你的 Azure 账号并选择订阅后，就能同步 Foundry 部署并接入 VS Code 与 Copilot CLI。</div><button className="button small" onClick={() => setOnboarding(true)}>添加订阅</button></div>}
        {onboarding && <AddSubscription ctx={ctx} onClose={() => { sessionStorage.setItem('aigw-onboarding-dismissed', '1'); setOnboarding(false); }} onManual={() => { sessionStorage.setItem('aigw-onboarding-dismissed', '1'); setOnboarding(false); ctx.navigate('inventory'); }} />}
        {!!status.signInRequired?.length && section !== 'inventory' && <div className="banner warn signin-banner" role="status"><Icon name="key" size={16} /><div><strong>需要登录：</strong>{status.signInRequired.map(c => `${c.label}（${c.models.join('、')}）`).join('；')}。这些模型的调用会返回 401，直到在资源盘点页完成浏览器登录。</div><button className="button small" onClick={() => ctx.navigate('inventory')}>去登录</button></div>}
        {error && <div className="error" role="alert"><Icon name="alert" size={16} /><span>{error}</span><button className="icon-button small" aria-label="关闭提示" onClick={() => setError('')}><Icon name="close" size={14} /></button></div>}
        <Page ctx={ctx} key={section} />
        {alerts.length > 0 && <CostAlertDialog alerts={alerts} onAcknowledge={() => void acknowledge()} onView={() => { void acknowledge(); ctx.navigate('costs'); }} />}
        <footer>AI GATEWAY · LOCAL DEVELOPMENT <span>Entra 上游认证 · 无自动重试 · 凭据始终脱敏</span></footer>
      </main>
    </div>
  </div>;
}
createRoot(document.getElementById('root')!).render(<App />);
