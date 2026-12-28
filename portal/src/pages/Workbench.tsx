import { useEffect, useState } from 'react';
import { thinkingRestrictions, type ThinkingMode } from '../thinking';
import { Icon } from '../ui';
import { describeError, fmt, post, supports, type Ctx, type Quota, type QuotaLimits } from '../lib';

export function Models({ ctx }: { ctx: Ctx }) {
  return <>
    <div className="heading"><div><p className="eyebrow">Model catalog</p><h1>模型与部署</h1><p className="muted">Gateway 配置中的模型；Azure 上的实际资源与配额见“资源盘点”。</p></div><button className="button" onClick={() => ctx.navigate('inventory')}><Icon name="inventory" size={15} />资源盘点</button></div>
    <div className="model-grid">{ctx.status.models.map(m => <div className="card model-card" key={m.id}>
      <div className="model-header"><div className={`model-symbol ${m.protocol}`}><Icon name={m.protocol === 'messages' ? 'brain' : 'playground'} size={17} /></div><span className="pill">{m.protocol}</span></div>
      <h2>{m.id}</h2><p className="muted">{m.baseModel}</p>
      <dl><div><dt>资源</dt><dd>{m.resource}</dd></div><div><dt>部署名</dt><dd>{m.deployment}</dd></div><div><dt>模型版本</dt><dd>{m.version ?? '未知'}</dd></div><div><dt>工具调用</dt><dd>{supports(m.capabilities.tools)}</dd></div><div><dt>图片输入</dt><dd>{supports(m.capabilities.vision)}</dd></div><div><dt>输入上限</dt><dd>{fmt(m.limits.input)}</dd></div><div><dt>输出上限</dt><dd>{fmt(m.limits.output)}</dd></div></dl>
    </div>)}</div>
  </>;
}

type QuotaLimitFieldProps = { id: string; label: string; unit: string; min: number; value: number | null; used?: number; onChange: (value: number | null) => void };
function QuotaLimitField({ id, label, unit, min, value, used, onChange }: QuotaLimitFieldProps) {
  return <div className="limit-field">
    <label htmlFor={`${id}-value`}>{label}</label>
    <div className="limit-controls">
      <select aria-label={`${label}模式`} value={value === null ? 'unlimited' : 'limited'} onChange={e => { if (e.target.value === 'unlimited') onChange(null); else if (value === null) onChange(min); }}><option value="limited">指定上限</option><option value="unlimited">不限</option></select>
      {value === null ? <span className="limit-unlimited">Gateway 不设此项上限</span>
        : <div className="limit-number"><input id={`${id}-value`} type="number" min={min} step={1} value={value} onChange={e => { const next = Number(e.target.value); if (Number.isSafeInteger(next) && next >= min) onChange(next); }} /><span>{unit}</span></div>}
    </div>
    {used !== undefined && <small className="muted">当前已用 {used}{unit === '次' ? ' 次' : ''}</small>}
  </div>;
}
const quotaKeys = ['total', 'opus', 'image', 'reasoning', 'maxOutput'] as const;
export function limitsIncrease(current: QuotaLimits, next: QuotaLimits): boolean {
  return quotaKeys.some(key => current[key] !== null && (next[key] === null || next[key]! > current[key]!));
}
export function Limits({ ctx }: { ctx: Ctx }) {
  const quota = ctx.status.quota;
  const [draft, setDraft] = useState<QuotaLimits | null>(quota ? { ...quota.limits } : null);
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const update = (key: keyof QuotaLimits, value: number | null) => { setDraft(d => d ? { ...d, [key]: value } : d); setConfirm(false); };
  const needsConfirmation = !!(quota && draft && limitsIncrease(quota.limits, draft));
  const changed = !!(quota && draft && quotaKeys.some(k => quota.limits[k] !== draft[k]));
  const blocks = !!(quota && draft && (['total', 'opus', 'image', 'reasoning'] as const).some(k => draft[k] !== null && quota.used[k] >= draft[k]!));
  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!draft) return;
    setSaving(true);
    try {
      const r = await post<{ quota: Quota }>('/portal/api/quota', ctx.token, { limits: draft, confirmIncrease: confirm });
      ctx.setStatus(s => ({ ...s, quota: r.quota })); setDraft({ ...r.quota.limits }); setConfirm(false);
    } catch (e) { ctx.setError(describeError(e)); }
    finally { setSaving(false); }
  }
  return <>
    <div className="heading"><div><p className="eyebrow">Local safety guard</p><h1>额度设置</h1><p className="muted">配置本机 Azure Gateway 接受的调用上限。</p></div></div>
    {ctx.status.mode !== 'azure' || !quota ? <div className="notice">额度设置只适用于 Azure 真实调用模式；Mock 模式不会产生 Azure 模型费用。</div> : <form onSubmit={save} className="card panel limits-form">
      <div className="notice"><strong>重要：</strong>“不限”表示 Gateway 不再对该项设置硬上限；Foundry、模型部署或 Azure 本身的限制仍可能生效，费用可能显著增加。保存只影响后续请求，不重置已用次数，也不会发起模型调用。</div>
      {draft && <div className="limit-grid">
        <QuotaLimitField id="quota-total" label="全部请求" unit="次" min={0} value={draft.total} used={quota.used.total} onChange={v => update('total', v)} />
        <QuotaLimitField id="quota-opus" label="Opus 请求" unit="次" min={0} value={draft.opus} used={quota.used.opus} onChange={v => update('opus', v)} />
        <QuotaLimitField id="quota-image" label="含图片请求" unit="次" min={0} value={draft.image} used={quota.used.image} onChange={v => update('image', v)} />
        <QuotaLimitField id="quota-reasoning" label="启用推理的请求" unit="次" min={0} value={draft.reasoning} used={quota.used.reasoning} onChange={v => update('reasoning', v)} />
        <QuotaLimitField id="quota-output" label="单次输出 tokens" unit="tokens" min={1} value={draft.maxOutput} onChange={v => update('maxOutput', v)} />
      </div>}
      {blocks && <p className="warning">至少一项新上限不高于当前已用次数；该类别后续请求会被拒绝。已用次数不会重置。</p>}
      {needsConfirmation && <div className="warning"><label className="check"><input type="checkbox" checked={confirm} onChange={e => setConfirm(e.target.checked)} />我确认提高或设为“不限”会放宽本机 Gateway 的费用防护，并可能造成更高 Azure 费用。</label></div>}
      <div className="actions"><button className="primary" disabled={saving || !changed || (needsConfirmation && !confirm)}>{saving ? '保存中…' : '保存额度更改'}</button><button type="button" className="button" disabled={!draft} onClick={() => { setDraft({ ...quota.limits }); setConfirm(false); }}>撤销未保存修改</button></div>
    </form>}
  </>;
}

export function Playground({ ctx }: { ctx: Ctx }) {
  const { status } = ctx;
  const [model, setModel] = useState(status.models[0]?.id ?? '');
  const [reasoning, setReasoning] = useState<ThinkingMode>('none');
  const [prompt, setPrompt] = useState('');
  const [answer, setAnswer] = useState('');
  const [ack, setAck] = useState(false);
  const [abort, setAbort] = useState<AbortController | null>(null);
  useEffect(() => () => abort?.abort(), [abort]);
  const quota = status.quota;
  const chosen = status.models.find(m => m.id === model);
  const outputLimit = quota?.limits.maxOutput ?? 512;
  const { exhausted, disabledUnsupported } = thinkingRestrictions(chosen, reasoning, status.mode === 'azure' && quota ? {
    used: { total: quota.used.total, opus: quota.used.opus, reasoning: quota.used.reasoning },
    limits: { total: quota.limits.total, opus: quota.limits.opus, reasoning: quota.limits.reasoning },
  } : null);
  async function send(e: React.FormEvent) {
    e.preventDefault();
    if (!chosen || !prompt.trim() || !ack) return;
    const controller = new AbortController();
    setAbort(controller); setAnswer(''); setAck(false);
    try {
      const body = chosen.protocol === 'messages'
        ? { model, max_tokens: outputLimit, stream: true, thinking: { type: reasoning === 'low' ? 'adaptive' : 'disabled' }, ...(reasoning === 'low' ? { output_config: { effort: 'low' } } : {}), messages: [{ role: 'user', content: prompt }] }
        : { model, max_output_tokens: outputLimit, stream: true, store: false, reasoning: { effort: reasoning }, input: prompt };
      const res = await fetch(`/portal/api/${chosen.protocol}`, { method: 'POST', signal: controller.signal, headers: { authorization: `Bearer ${ctx.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.ok) { const data = await res.json().catch(() => null); throw new Error(data?.error?.message ?? `上游错误 (${res.status})`); }
      if (!res.body) throw new Error('响应没有流内容');
      const reader = res.body.getReader(), decoder = new TextDecoder();
      let line = '', lines: string[] = [], skipLf = false, terminal = false;
      const dispatch = () => {
        const payload = lines.filter(v => v.startsWith('data:')).map(v => v.slice(5).trimStart()).join('\n');
        lines = [];
        if (!payload || payload === '[DONE]') return;
        const item = JSON.parse(payload);
        if (item.type === 'error' || item.type === 'response.failed' || item.type === 'response.incomplete') throw new Error('上游流未成功完成，请查看请求记录');
        if (item.type === 'message_stop' || item.type === 'response.completed') terminal = true;
        if (item.type === 'content_block_delta' && item.delta?.type === 'text_delta') setAnswer(v => v + item.delta.text);
        if (item.type === 'response.output_text.delta' && typeof item.delta === 'string') setAnswer(v => v + item.delta);
      };
      while (true) {
        const chunk = await reader.read();
        const text = decoder.decode(chunk.value, { stream: !chunk.done });
        for (const char of text) {
          if (skipLf) { skipLf = false; if (char === '\n') continue; }
          if (char === '\r' || char === '\n') { if (line) { lines.push(line); line = ''; } else dispatch(); skipLf = char === '\r'; }
          else line += char;
        }
        if (chunk.done) break;
      }
      if (!terminal) throw new Error('响应中断：未收到终止事件');
    } catch (e) { ctx.setError(controller.signal.aborted ? '请求已取消' : describeError(e)); }
    finally { setAbort(null); await ctx.reload().catch(() => {}); }
  }
  return <>
    <div className="heading"><div><p className="eyebrow">Playground</p><h1>模型测试</h1><p className="muted">单轮流式请求；Agent 工具循环请使用 Copilot 客户端。</p></div></div>
    <div className="notice"><strong>费用提示：</strong>每次发送可能产生费用，并按当前本机限额执行；限额可设为不限。模型可能不支持所选参数；不自动降级或重试。</div>
    <form onSubmit={send} className="card panel playground"><label htmlFor="model">选择部署</label><select id="model" value={model} onChange={e => setModel(e.target.value)}>{status.models.map(m => <option key={m.id}>{m.id}</option>)}</select><small className="muted">协议：{chosen?.protocol} · 本次试用输出：{outputLimit} tokens{quota?.limits.maxOutput === null ? '（Gateway 无统一输出上限）' : ''}</small>
      <label htmlFor="reasoning">推理模式</label><select id="reasoning" value={reasoning} onChange={e => setReasoning(e.target.value === 'low' ? 'low' : 'none')}><option value="none">关闭推理（如模型支持）</option><option value="low">低强度推理（消耗推理额度）</option></select>
      {disabledUnsupported && <p className="warning">此 Claude 模型不支持关闭推理，请选择低强度推理。Sonnet 5.5 的 between_tools 仍可能在工具调用间产生思考，本页面不将其视为无推理。</p>}
      {exhausted && <p className="warning">当前所选模式的已授权调用额度已用尽，请先确认新增额度。不会发送请求。</p>}
      <label htmlFor="prompt">输入内容</label><textarea id="prompt" value={prompt} onChange={e => setPrompt(e.target.value)} placeholder="输入要发送给模型的内容…" required rows={6} />
      <label className="check"><input type="checkbox" checked={ack} onChange={e => setAck(e.target.checked)} /> 我确认此次请求可能计费，并受当前额度限制。</label>
      <div className="actions"><button className="primary" disabled={!ack || !!abort || !!exhausted || !!disabledUnsupported}><Icon name="arrow" size={16} />发送测试</button>{abort && <button type="button" className="button" onClick={() => abort.abort()}>取消请求</button>}</div>
      <div className="response"><div className="response-title">模型回复 {abort && <span className="pill">STREAMING</span>}</div><pre>{answer || '等待发送请求…'}</pre></div>
    </form>
  </>;
}
