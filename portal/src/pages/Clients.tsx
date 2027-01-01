import { useCallback, useEffect, useState } from 'react';
import { Icon } from '../ui';
import { api, describeError, fmt, post, type Ctx, type Model } from '../lib';
import { Unavailable } from './Operations';

type Changes = { add: string[]; update: string[]; remove: string[]; unchanged: string[]; keptUnknownLimits: string[]; otherProviders: string[]; omitted: string[]; credential?: boolean };
type Existing = { input: number | null; output: number | null; tools: boolean | null; vision: boolean | null; reasoning: boolean | null };
type Plan = { kind: 'vscode' | 'vscode-insiders' | 'cli'; label: string; path: string; exists: boolean; status: 'ok' | 'invalid'; error: string | null; hash: string; upToDate: boolean; changes: Changes; preview: unknown; byokSetting: boolean | null; existing?: Record<string, Existing> };
type Draft = { input: string; output: string; tools: Tri; vision: Tri; reasoning: Tri };
type Tri = 'null' | 'true' | 'false';
const tri = (v: boolean | null): Tri => v === null ? 'null' : v ? 'true' : 'false';
const untri = (v: Tri) => v === 'null' ? null : v === 'true';
const draftOf = (m: Pick<Model, 'limits' | 'capabilities'>): Draft => ({ input: m.limits.input == null ? '' : String(m.limits.input), output: m.limits.output == null ? '' : String(m.limits.output), tools: tri(m.capabilities.tools), vision: tri(m.capabilities.vision), reasoning: tri(m.capabilities.reasoning) });
const limitOk = (v: string) => v.trim() === '' || (Number.isInteger(Number(v)) && Number(v) > 0);
const fieldLabel: Record<string, string> = { input: '最大输入', output: '最大输出', tools: '工具调用', vision: '图片输入', reasoning: '推理' };
const ready = (m: Model) => m.capabilities.tools === true && m.limits.input != null && m.limits.output != null;

/** Context limits and capabilities the client entries are generated from; confirmed by the user, never guessed. */
type CatalogState = { bundled: number; local: number; total: number; updatedAt: string | null; refreshing: boolean; sources: string[] };
type RefreshResult = CatalogState & { added: string[]; changed: string[]; updatedModels: string[]; unmatched: string[] };

/** Catalog status and the one-click refresh from Microsoft Learn. */
function CatalogBar({ ctx, onRefreshed }: { ctx: Ctx; onRefreshed: () => void }) {
  const [state, setState] = useState<CatalogState | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RefreshResult | null>(null);
  useEffect(() => {
    let active = true;
    void api<CatalogState>('/portal/api/model-catalog', ctx.token).then(v => { if (active) setState(v); }).catch(() => {});
    return () => { active = false; };
  }, [ctx.token]);
  if (!state) return null;
  async function refresh() {
    setBusy(true);
    try { const r = await post<RefreshResult>('/portal/api/model-catalog/refresh', ctx.token); setResult(r); setState(r); await ctx.reload(); onRefreshed(); }
    catch (e) { ctx.setError(describeError(e)); }
    finally { setBusy(false); }
  }
  return <div className="catalog-bar">
    <span><Icon name="models" size={15} /> 模型目录：{state.total} 个模型{state.updatedAt ? `，${new Date(state.updatedAt).toLocaleString()} 从官方文档更新` : `（随 Gateway 内置）`}</span>
    <span className="spacer" />
    <button className="button small" disabled={busy} title={`读取 Microsoft Learn 上的模型说明页（${state.sources.length} 页，公开内容，无需登录），解析上下文、输出上限与能力`} onClick={() => void refresh()}><Icon name="refresh" size={14} />{busy ? '正在读取官方文档…' : '从官方文档更新'}</button>
    {result && <div className="catalog-result">已读取 {result.total} 个模型{result.added.length ? `，新增 ${result.added.length} 个` : ''}{result.changed.length ? `，${result.changed.length} 个参数有变化` : ''}。{result.updatedModels.length ? `已更新：${result.updatedModels.join('、')}。` : '你的模型参数没有变化。'}{result.unmatched.length ? ` 官方文档中仍未找到：${result.unmatched.join('、')}（请手动填写）。` : ''}</div>}
  </div>;
}

function ModelSettings({ ctx, sources, onSaved }: { ctx: Ctx; sources: { label: string; existing: Record<string, Existing> }[]; onSaved: () => void }) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState('');
  const draft = (m: Model) => drafts[m.id] ?? draftOf(m);
  const set = (id: string, d: Draft) => setDrafts(x => ({ ...x, [id]: d }));
  async function save(m: Model, body: object) {
    setBusy(m.id);
    try { await post(`/portal/api/models/${encodeURIComponent(m.id)}/client-settings`, ctx.token, body); setDrafts(x => Object.fromEntries(Object.entries(x).filter(([k]) => k !== m.id))); await ctx.reload(); onSaved(); }
    catch (e) { ctx.setError(describeError(e)); }
    finally { setBusy(''); }
  }
  const triSelect = (m: Model, d: Draft, key: 'tools' | 'vision' | 'reasoning', label: string) =>
    <select aria-label={`${m.id} ${label}`} value={d[key]} onChange={e => set(m.id, { ...d, [key]: e.target.value as Tri })}><option value="null">未知</option><option value="true">支持</option><option value="false">不支持</option></select>;
  return <section className="card table-card model-settings">
    <div className="panel-title"><div><h2>模型参数</h2><p>客户端条目据此生成：需要“工具调用=支持”且已填写输入/输出上限。已知模型按官方文档自动填写（来源列可点击查看），其余请手动填写或从客户端现有条目导入</p></div></div>
    {ctx.status.features?.modelCatalog && <CatalogBar ctx={ctx} onRefreshed={onSaved} />}
    <table><thead><tr><th>模型</th><th className="num">最大输入 tokens</th><th className="num">最大输出 tokens</th><th>工具调用</th><th>图片输入</th><th>推理</th><th>来源</th><th /></tr></thead><tbody>
      {ctx.status.models.map(m => {
        const d = draft(m);
        const changed = JSON.stringify(d) !== JSON.stringify(draftOf(m));
        const valid = limitOk(d.input) && limitOk(d.output);
        // Values filled from official docs are preferred over importing older client entries.
        const importable = m.catalog && !m.overridden ? undefined : sources.map(s => ({ label: s.label, v: s.existing[m.id] })).find(s => s.v && (s.v.input != null || s.v.output != null) && JSON.stringify(draftOf({ limits: { input: s.v.input, output: s.v.output }, capabilities: { tools: s.v.tools, vision: s.v.vision, reasoning: s.v.reasoning } })) !== JSON.stringify(d));
        return <tr key={m.id}>
          <td><strong className="cell-title">{m.id}</strong><small className="cell-muted">{m.baseModel} · {m.protocol === 'messages' ? 'Messages' : 'Responses'}</small>{ready(m) ? <span className="pill ok tiny">可生成</span> : <span className="pill warn tiny">信息不全</span>}</td>
          <td className="num"><input className="num-input" aria-label={`${m.id} 最大输入`} inputMode="numeric" placeholder="未知" value={d.input} onChange={e => set(m.id, { ...d, input: e.target.value })} /></td>
          <td className="num"><input className="num-input" aria-label={`${m.id} 最大输出`} inputMode="numeric" placeholder="未知" value={d.output} onChange={e => set(m.id, { ...d, output: e.target.value })} /></td>
          <td>{triSelect(m, d, 'tools', '工具调用')}</td><td>{triSelect(m, d, 'vision', '图片输入')}</td><td>{triSelect(m, d, 'reasoning', '推理')}</td>
          <td>{m.overridden ? <span className="pill tiny">Portal 设置</span> : m.catalog ? <a className="pill tiny ok" href={m.catalog.sourceUrl} target="_blank" rel="noreferrer" title={`按官方文档自动填写：${m.catalog.fields.map(f => fieldLabel[f] ?? f).join('、')}（匹配 ${m.catalog.matched}，${m.catalog.retrievedAt} 获取）${m.catalog.inputDerived ? '；最大输入 = 上下文 − 最大输出' : ''}`}>官方文档</a> : <span className="cell-muted">配置文件</span>}</td>
          <td><div className="row-actions">
            {importable && <button className="button small ghost" title={`${importable.label} 现有条目：输入 ${fmt(importable.v!.input)}，输出 ${fmt(importable.v!.output)}`} onClick={() => set(m.id, draftOf({ limits: { input: importable.v!.input, output: importable.v!.output }, capabilities: { tools: importable.v!.tools, vision: importable.v!.vision, reasoning: importable.v!.reasoning } }))}>从 {importable.label} 导入</button>}
            {changed && <button className="button small" disabled={!valid || busy === m.id} onClick={() => void save(m, { limits: { input: d.input.trim() ? Number(d.input) : null, output: d.output.trim() ? Number(d.output) : null }, capabilities: { tools: untri(d.tools), vision: untri(d.vision), reasoning: untri(d.reasoning) } })}>保存</button>}
            {m.overridden && !changed && <button className="button small ghost" disabled={busy === m.id} onClick={() => { if (window.confirm(`恢复 ${m.id} 为配置文件中的值？`)) void save(m, { reset: true }); }}>恢复配置文件值</button>}
          </div></td></tr>;
      })}
    </tbody></table>
    <p className="muted small inset-note">保存后立即生效（Gateway 的模型目录、请求校验与客户端条目都使用这些值），保存在本机 <code>.local</code>，不改写配置文件。“不支持”会让 Gateway 拒绝含对应参数的请求（例如含图片的请求），而不是静默降级。导入只是把客户端现有值填入表单，仍需你确认后点击保存。</p>
  </section>;
}

function Ids({ label, ids, tone }: { label: string; ids: string[]; tone?: string }) {
  if (!ids.length) return null;
  return <div className="change-row"><span className="change-label">{label}</span><span>{ids.map(id => <span key={id} className={`pill tiny ${tone ?? ''}`}>{id}</span>)}</span></div>;
}

function ClientCard({ ctx, plan, onApplied }: { ctx: Ctx; plan: Plan; onApplied: (p: Plan, backup: string | null, note?: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [keyCopied, setKeyCopied] = useState(false);
  const c = plan.changes;
  const vscode = plan.kind !== 'cli';
  async function apply() {
    const summary = [c.add.length ? `新增 ${c.add.join('、')}` : '', c.update.length ? `更新 ${c.update.join('、')}` : '', c.remove.length ? `移除 ${c.remove.join('、')}（Gateway 中已不存在）` : ''].filter(Boolean).join('\n');
    if (!window.confirm(`更新 ${plan.label} 配置？\n\n${plan.path}\n\n${summary || '写入 Gateway 条目'}\n\n只修改 ${vscode ? '“AI Gateway” 提供方' : 'ai-gateway-* 提供方及其模型'}，其他提供方与设置保持不变；写入前会在同目录创建带时间戳的备份。`)) return;
    setBusy(true);
    try { const r = await post<{ plan: Plan; backup: string | null }>('/portal/api/clients/apply', ctx.token, { kind: plan.kind, hash: plan.hash, confirm: true }); onApplied(r.plan, r.backup); }
    catch (e) { ctx.setError(describeError(e)); }
    finally { setBusy(false); }
  }
  async function enableByok() {
    if (!window.confirm(`在 ${plan.label} 用户设置中开启 chat.agentHost.byokModels.enabled？\n\n只添加或修改这一项，其他设置与注释保持不变；写入前会在同目录创建带时间戳的备份。写入后需在 VS Code 中运行 “Developer: Reload Window”。`)) return;
    setBusy(true);
    try { const r = await post<{ plan: Plan; backup: string | null }>('/portal/api/clients/byok', ctx.token, { kind: plan.kind, confirm: true }); onApplied(r.plan, r.backup, `已在 ${plan.label} 设置中开启 chat.agentHost.byokModels.enabled${r.backup ? `，原文件备份为 ${r.backup}` : ''}。请在 VS Code 中运行 “Developer: Reload Window”。`); }
    catch (e) { ctx.setError(describeError(e)); }
    finally { setBusy(false); }
  }
  async function copyVscodeKey() {
    try {
      const { key } = await api<{ key: string }>('/portal/api/clients/vscode-key', ctx.token);
      await navigator.clipboard.writeText(key);
      setKeyCopied(true); window.setTimeout(() => setKeyCopied(false), 2000);
    } catch (e) { ctx.setError(describeError(e)); }
  }
  const nothing = plan.status === 'ok' && plan.upToDate;
  return <section className="card panel client-card">
    <div className="panel-title"><div><h2>{plan.label}</h2><p className="mono">{plan.path}</p></div>
      <span className={`pill ${plan.status === 'invalid' ? 'bad' : nothing && !(vscode && c.credential) ? 'ok' : 'warn'}`}>{plan.status === 'invalid' ? '无法自动修改' : nothing ? (vscode && c.credential ? '需在 VS Code 保存密钥' : '已是最新') : plan.exists ? '有更新' : '尚未配置'}</span></div>
    {plan.error && <p className="warning">{plan.error}</p>}
    {plan.status === 'ok' && <>
      <div className="change-list">
        <Ids label="新增" ids={c.add} tone="ok" />
        <Ids label="更新" ids={c.update} tone="warn" />
        <Ids label="移除" ids={c.remove} tone="bad" />
        <Ids label="不变" ids={c.unchanged} />
        <Ids label="保留（上限未知）" ids={c.keptUnknownLimits} />
        <Ids label="其他提供方（不动）" ids={c.otherProviders} />
      </div>
      {vscode && c.credential && <div className="warning"><p><strong>还差一步（每台机器仅一次）：在 VS Code 中保存密钥。</strong>VS Code 只从它自己的加密存储读取模型密钥，只有它的界面能写入，Gateway 无法代填。{plan.upToDate ? '' : '请先点下方“一键配置/更新”，再：'}</p>
        <ol><li>点 <strong>复制 VS Code 密钥</strong>（只能调用本机模型接口，不能打开 Portal）。</li><li>在 VS Code 按 <code>Ctrl+Shift+P</code>，运行 <strong>Chat: Manage Language Models</strong>。</li><li>点 <strong>AI Gateway</strong> 旁的齿轮，在 API Key 处粘贴并回车。</li><li>回到本页点“重新检查”，此提示消失即完成。</li></ol>
        <button className="button" onClick={() => void copyVscodeKey()}><Icon name="key" size={15} />{keyCopied ? '已复制' : '复制 VS Code 密钥'}</button></div>}
      {!!c.omitted.length && <p className="muted small">Gateway 中以下模型的上下文/输出上限或工具能力未知，未生成客户端条目：{c.omitted.map(w => w.split(':')[0]).join('、')}。可在资源盘点或配置中补全后再同步。</p>}
      {vscode && plan.byokSetting === false && <div className="warning"><p>VS Code 设置中未开启 <code>chat.agentHost.byokModels.enabled</code>；在 Copilot CLI agent 会话中使用自定义模型需要开启。</p>
        <button className="button" disabled={busy} onClick={() => void enableByok()}>{busy ? '写入中…' : '一键开启'}</button></div>}
      <div className="actions">
        <button className="primary" disabled={busy || nothing} onClick={() => void apply()}><Icon name="check" size={15} />{busy ? '写入中…' : nothing ? '已是最新' : plan.exists ? '一键更新' : '一键配置'}</button>
        <button className="button ghost" onClick={() => setShowPreview(!showPreview)}>{showPreview ? '隐藏' : '预览写入内容'}</button>
      </div>
      {showPreview && <pre className="code-block">{JSON.stringify(plan.preview, null, 2)}</pre>}
    </>}
    <details className="more"><summary>写入后</summary>{vscode
      ? <p>VS Code 会自动读取该文件。密钥不写入文件：首次在 VS Code 的 Language Models 编辑器中粘贴“VS Code 密钥”后，VS Code 将其存入自己的加密存储，并在文件中只保留引用；之后一键更新会保留该引用。VS Code 密钥由本机 Gateway 密钥派生，只能调用本机 <code>/v1</code> 模型接口，不能访问 Portal。每台机器的密钥不同。在 Chat 的模型选择器中选择 AI Gateway 下的模型即可。</p>
      : <p>重启 Copilot CLI 生效。密钥通过 <code>apiKeyCommand</code> 在每次请求时从本机安全存储读取，不写入文件。使用：<code>copilot --model ai-gateway-messages/&lt;模型&gt;</code> 或 <code>ai-gateway-responses/&lt;模型&gt;</code>，或在会话中用 <code>/model</code> 选择。</p>}</details>
  </section>;
}

export function Clients({ ctx }: { ctx: Ctx }) {
  const [plans, setPlans] = useState<Plan[] | null>(null);
  const [notice, setNotice] = useState('');
  const [copied, setCopied] = useState(false);
  const enabled = !!ctx.status.features?.clientSetup;
  const { token, version, setError } = ctx;
  const load = useCallback(() => api<{ clients: Plan[] }>('/portal/api/clients', token).then(r => setPlans(r.clients)).catch(e => setError(describeError(e))), [token, setError]);
  useEffect(() => { if (enabled) void load(); }, [load, version, enabled]);
  if (!enabled) return <><Header /><Unavailable what="客户端一键接入" /></>;
  async function copyKey() {
    try { await navigator.clipboard.writeText(ctx.token); setCopied(true); window.setTimeout(() => setCopied(false), 2000); }
    catch { ctx.setError('无法写入剪贴板。'); }
  }
  return <>
    <Header action={<div className="actions"><button className="button" onClick={() => void copyKey()}><Icon name="key" size={15} />{copied ? '已复制' : '复制本地密钥'}</button><button className="button" onClick={() => void load()}><Icon name="refresh" size={15} />重新检查</button></div>} />
    <div className="notice"><strong>一键接入：</strong>把 Gateway 当前的模型写入 VS Code Copilot Chat 与 GitHub Copilot CLI 的自定义模型配置。只修改 Gateway 自己的条目（VS Code 的 “AI Gateway” 提供方、CLI 的 ai-gateway-messages / ai-gateway-responses），其他提供方、模型与设置原样保留；每次写入前在同目录备份。密钥不会写入任何文件：VS Code 通过安全输入保存，CLI 每次请求时通过命令读取。Gateway 中已删除的模型会从客户端移除；上限未知的模型不生成条目，也不会删掉你手动配置的同名条目。</div>
    {notice && <div className="banner"><Icon name="check" size={16} /><div>{notice}</div></div>}
    <ModelSettings ctx={ctx} sources={(plans ?? []).filter(p => p.existing && Object.keys(p.existing).length).map(p => ({ label: p.label, existing: p.existing! }))} onSaved={() => void load()} />
    <div className="client-grid">{(plans ?? []).map(p => <ClientCard key={p.kind} ctx={ctx} plan={p} onApplied={(next, backup, note) => { setPlans(ps => (ps ?? []).map(x => x.kind === next.kind ? next : x)); setNotice(note ?? `${next.label} 已更新${backup ? `，原文件备份为 ${backup}` : '（新建文件）'}。${next.kind === 'cli' ? '重启 Copilot CLI 后生效。' : 'VS Code 会自动加载。'}`); }} />)}</div>
    {!plans && <div className="card panel empty">检查中…</div>}
  </>;
}
function Header({ action }: { action?: React.ReactNode }) {
  return <div className="heading"><div><p className="eyebrow">Client setup</p><h1>客户端接入</h1><p className="muted">一键把 Gateway 模型配置到 VS Code Copilot Chat 与 GitHub Copilot CLI。</p></div>{action}</div>;
}
