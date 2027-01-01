import { useEffect, useState } from 'react';
import { describeEstimate } from '../metrics';
import { Icon, Segmented, StatusPill } from '../ui';
import { api, bytes, describeError, fmt, ms, type Attempt, type Ctx } from '../lib';
import { Dialog } from './Inventory';

export type CaptureState = { enabled: boolean; retentionDays?: number | null; maxBytes?: number | null; storage: 'database' | 'memory'; count: number; bytes: number; oldest: string | null; failed: number; lastCleanup?: { at: string; deleted: number } | null };
type Http = { headers: Record<string, string>; body: string; truncated: boolean; bytes: number };
type Capture = {
  attemptId: string; at: string; complete: boolean;
  request: Http & { method: string; url: string };
  upstreamRequest: (Http & { method: string; url: string }) | null;
  response: (Http & { status: number; stream: boolean }) | null;
};
type Tab = 'request' | 'upstream' | 'response';
const PREVIEW = 200_000;

/** Pretty-prints JSON bodies; SSE and other text are shown as received. */
function formatBody(body: string): { text: string; kind: 'json' | 'sse' | 'text' } {
  const trimmed = body.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return { text: JSON.stringify(JSON.parse(body), null, 2), kind: 'json' }; } catch { /* not complete JSON */ }
  }
  return { text: body, kind: /^(event|data):/m.test(body) ? 'sse' : 'text' };
}

function Copy({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return <button className="button small ghost" aria-label={`复制${label}`} onClick={() => void navigator.clipboard.writeText(text).then(() => { setDone(true); window.setTimeout(() => setDone(false), 1200); })}>{done ? '已复制' : '复制'}</button>;
}

function Headers({ headers }: { headers: Record<string, string> }) {
  const entries = Object.entries(headers).sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length) return <p className="muted small">无</p>;
  return <table className="compact header-table"><tbody>{entries.map(([k, v]) => <tr key={k}><td className="mono">{k}</td><td className={`mono ${v === '[redacted]' ? 'cell-muted' : ''}`}>{v === '[redacted]' ? '已脱敏' : v}</td></tr>)}</tbody></table>;
}

function Body({ http, label }: { http: Http; label: string }) {
  const [all, setAll] = useState(false);
  const [raw, setRaw] = useState(false);
  const formatted = formatBody(http.body);
  const text = raw ? http.body : formatted.text;
  const shown = all ? text : text.slice(0, PREVIEW);
  return <div className="body-block">
    <div className="body-head"><span className="small-title">{label}</span><small className="cell-muted">{bytes(http.bytes)}{formatted.kind === 'sse' ? ' · SSE 流' : formatted.kind === 'json' ? ' · JSON' : ''}{http.truncated ? ` · 只保存了前 ${bytes(http.body.length)}` : ''}</small>
      <span className="spacer" />{formatted.kind === 'json' && <button className="button small ghost" onClick={() => setRaw(!raw)}>{raw ? '格式化' : '原文'}</button>}<Copy text={text} label={label} /></div>
    {http.body ? <pre className="code-block body-pre">{shown}</pre> : <p className="muted small">空</p>}
    {!all && text.length > PREVIEW && <button className="button small" onClick={() => setAll(true)}>显示全部（{bytes(text.length)}）</button>}
  </div>;
}

function Section({ title, line, http }: { title: string; line: string; http: Http }) {
  return <div className="detail-section">
    <div className="request-line"><code>{line}</code><Copy text={line} label={title} /></div>
    <h3 className="small-title">Headers</h3><Headers headers={http.headers} />
    <Body http={http} label="Body" />
  </div>;
}

export function RequestDetails({ ctx, attempt, captureSupported, onClose }: { ctx: Ctx; attempt: Attempt; captureSupported: boolean; onClose: () => void }) {
  const [capture, setCapture] = useState<Capture | null | undefined>(captureSupported ? undefined : null);
  const [tab, setTab] = useState<Tab>('request');
  const { token, setError } = ctx;
  useEffect(() => {
    if (!captureSupported) return;
    let active = true;
    void api<{ capture: Capture | null }>(`/portal/api/requests/${encodeURIComponent(attempt.attempt_id)}/capture`, token)
      .then(r => { if (active) setCapture(r.capture); })
      .catch(e => { if (active) { setCapture(null); setError(describeError(e)); } });
    return () => { active = false; };
  }, [attempt.attempt_id, captureSupported, token, setError]);
  const when = new Date(attempt.created_at);
  const meta = attempt.upstream_meta;
  const facts: [string, React.ReactNode][] = [
    ['时间', when.toLocaleString()], ['模型', attempt.model_id], ['部署', attempt.deployment], ['状态', <><StatusPill status={attempt.status} />{attempt.http_status != null && <span className="cell-muted"> HTTP {attempt.http_status}</span>}{attempt.error_code && <span className="error-code"> {attempt.error_code}</span>}</>],
    ['TTFB / TTFT / 总耗时', `${ms(attempt.ttfb_ms)} / ${ms(attempt.first_content_ms)} / ${ms(attempt.duration_ms)}`],
    ['输入 / 缓存 / 输出', `${fmt(attempt.usage.input)} / ${fmt(attempt.usage.cachedInput)} / ${fmt(attempt.usage.output)}`], ['估算费用', describeEstimate(attempt.estimate)],
    ['上游模型 / 区域', `${meta?.servedModel ?? '未知'} / ${meta?.region ?? '未知'}`],
    ['Attempt ID', <span className="mono">{attempt.attempt_id}</span>], ['Request ID', <span className="mono">{attempt.request_id ?? '—'}</span>],
  ];
  return <Dialog title="请求详情" onClose={onClose} wide>
    <dl className="facts">{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
    {capture === undefined && <p className="muted">正在加载请求与响应…</p>}
    {capture === null && <div className="banner warn"><Icon name="alert" size={16} /><div>{captureSupported ? '这条记录没有保存请求/响应正文：可能产生于开启记录之前、记录已关闭，或已被清除或按保留期限删除。' : '当前运行的 Gateway 不支持查看正文；重启后新产生的请求可查看。'}</div></div>}
    {capture && <>
      <Segmented label="详情部分" value={tab} onChange={setTab} options={[['request', '客户端请求'], ['upstream', '上游请求'], ['response', '上游响应']] as const} />
      {tab === 'request' && <Section title="客户端请求" line={`${capture.request.method} ${capture.request.url}`} http={capture.request} />}
      {tab === 'upstream' && (capture.upstreamRequest
        ? <Section title="上游请求" line={`${capture.upstreamRequest.method} ${capture.upstreamRequest.url}`} http={capture.upstreamRequest} />
        : <p className="muted">请求没有发往上游（例如在获取令牌、额度检查或参数校验阶段失败）。</p>)}
      {tab === 'response' && (capture.response
        ? <Section title="上游响应" line={`HTTP ${capture.response.status}${capture.response.stream ? ' · 流式' : ''}`} http={capture.response} />
        : <p className="muted">没有收到上游响应。</p>)}
      <p className="muted small">客户端请求是 Gateway 收到的原始内容；上游请求是转发给 Foundry 的内容（可能经过 thinking 兼容等处理）；上游响应是 Foundry 返回的原始内容，流式响应按 SSE 原文保存。认证相关请求头已脱敏。</p>
    </>}
  </Dialog>;
}
