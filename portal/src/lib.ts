import { useEffect, useState } from 'react';
import type { CostEstimate, StreamStats, Usage } from './metrics';

export type ThinkingRecord = { clientMode: string | null; policy: 'gateway_drop_block' | 'client' | 'none'; recoveryEnabled: boolean; droppedThinking: number | null; transformations: Record<string, number> | null };
export type RateLimit = { limitRequests: number | null; remainingRequests: number | null; limitTokens: number | null; remainingTokens: number | null; resetRequests: string | null; resetTokens: string | null };
export type Attempt = {
  /** Online administrators' lists include the caller ("<appId>:<subject>"). */
  caller?: string;
  attempt_id: string; request_id?: string; created_at: string; model_id: string; deployment: string; status: string; http_status: number | null; duration_ms: number;
  ttfb_ms: number | null; first_content_ms: number | null; completeness: string; usage: Usage; error_code: string | null; purpose?: string; thinking?: ThinkingRecord | null;
  last_content_ms?: number | null; stream_stats?: StreamStats | null; estimate?: CostEstimate;
  upstream_meta?: { servedModel: string | null; region: string | null; processedTier: string | null; billing: { serviceTier: string | null; inferenceGeo: string | null; speed: string | null }; rateLimit?: RateLimit | null } | null;
};
export type Price = { baseModels: string[]; currency: string; input: number; output: number; cacheRead: number | null; cacheWrite5m: number | null; cacheWrite1h: number | null; cacheWrite30m: number | null; cacheWrite12h: number | null; source: 'public' | 'manual' | 'contract'; sourceUrl?: string; effectiveFrom: string | null; retrievedAt?: string; note?: string };
export type Model = { id: string; protocol: 'messages' | 'responses' | 'images' | 'speech' | 'transcription' | 'video'; baseModel: string; version: string | null; deployment: string; resource: string; connection?: string; source?: 'config' | 'portal'; overridden?: boolean; catalog?: CatalogFill | null; capabilities: { tools: boolean | null; vision: boolean | null; reasoning: boolean | null }; limits: { input: number | null; output: number | null }; stateful: boolean; thinkingBinding?: boolean; thinkingRecovery?: boolean };
export type Compatibility = { thinkingBindingRecovery: boolean; models: Record<string, boolean> };
export type QuotaLimits = Record<'total' | 'opus' | 'image' | 'reasoning' | 'maxOutput', number | null>;
export type Quota = { used: Record<'total' | 'opus' | 'image' | 'reasoning', number>; limits: QuotaLimits };
export type UpstreamIdentity = { state: 'unavailable' | 'cli' | 'pending' | 'connected' | 'failed' | 'disconnected'; source: 'azure-cli' | 'portal' | 'none'; message?: string };
/** Features are reported by newer backends; an older running Gateway omits them and the Portal degrades. */
export type Features = { online?: boolean; paging?: boolean; rateLimit?: boolean; maintenance?: boolean; inventory?: boolean; benchmark?: boolean; connections?: boolean; discover?: boolean; modelCatalog?: boolean; capture?: boolean; clientSetup?: boolean; reconcile?: boolean; defaultConnectionSwitch?: boolean; quickAdd?: boolean; costs?: boolean };
export type CatalogFill = { fields: string[]; sourceUrl: string; retrievedAt: string; inputDerived: boolean; matched: string };
export type CatalogMatch = { limits: { input: number | null; output: number | null }; capabilities: { tools: boolean | null; vision: boolean | null; reasoning: boolean | null }; inputDerived: boolean; sourceUrl: string; retrievedAt: string; note: string | null; matched: string };
export type CostAlert = { connectionId: string; label: string; month: string; total: number; threshold: number; currency: string | null };
export type Status = { mode: 'azure' | 'mock'; online?: boolean; auth?: 'entra'; database: string; quota: Quota | null; models: Model[]; upstreamIdentity?: UpstreamIdentity; defaultConnectionAuth?: 'azure-cli' | 'browser'; compatibility?: Compatibility; prices?: Price[]; features?: Features; spooled?: number; costAlerts?: CostAlert[]; signInRequired?: SignInRequired[]; connectionsCount?: number | null };
export type SignInRequired = { connectionId: string; label: string; state: string; models: string[] };

export const sourceLabel = { public: '公开价', manual: '人工配置', contract: '合同价' } as const;
export const thinkingModeLabel: Record<string, string> = { omitted: '未指定', adaptive: '自适应', enabled: '预算模式', disabled: '关闭', between_tools: '仅工具间', other: '其他' };
export function describeThinking(t: ThinkingRecord | null | undefined): string {
  if (!t) return '—';
  // Compact cell text; the client mode is shown in the cell tooltip.
  const policy = t.policy === 'gateway_drop_block' ? '兼容' : t.policy === 'client' ? '客户端策略' : t.recoveryEnabled ? '未适用' : '兼容关闭';
  return t.droppedThinking ? `${policy} · 丢弃 ${t.droppedThinking}` : policy;
}
export type Range = '24h' | '7d' | '30d' | 'all';
export const rangeLabels: Record<Range, string> = { '24h': '最近 24 小时', '7d': '最近 7 天', '30d': '最近 30 天', all: '全部' };
export const rangeOptions = [['24h', '24 小时'], ['7d', '7 天'], ['30d', '30 天'], ['all', '全部']] as const;
export function rangeStart(range: Range): string | null {
  const hours = { '24h': 24, '7d': 168, '30d': 720, all: 0 }[range];
  return hours ? new Date(Date.now() - hours * 3600_000).toISOString() : null;
}
export function ms(n: number | null | undefined) { return n == null ? '—' : `${Math.round(n).toLocaleString()} ms`; }
export function fmt(n: number | null | undefined, suffix = '') { return n == null ? '未知' : `${Math.round(n).toLocaleString()}${suffix}`; }
export function supports(value: boolean | null) { return value === null ? '未知' : value ? '支持' : '未启用'; }
export function bytes(n: number) { return n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`; }
export function describeError(e: unknown) { return e instanceof Error ? e.message : '请求失败'; }

/**
 * Online, the platform's sign-in cookie authenticates the Portal; this placeholder stands in for the
 * pasted local key and sends no Authorization header.
 */
export const SESSION = 'platform-session';
export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}
export const authHeaders = (token: string): Record<string, string> => token === SESSION ? {} : { authorization: `Bearer ${token}` };
export async function api<T>(url: string, token: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { ...authHeaders(token), ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers }, cache: 'no-store', credentials: 'same-origin' });
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new ApiError(data?.error?.message ?? `请求失败 (${res.status})`, res.status);
  }
  return res.json() as Promise<T>;
}
export const post = <T,>(url: string, token: string, body?: unknown) => api<T>(url, token, { method: 'POST', body: JSON.stringify(body ?? {}) });

/** Shared page context: credentials, current status and app-level actions. */
export interface Ctx {
  token: string;
  status: Status;
  setStatus: (update: (previous: Status) => Status) => void;
  reload: () => Promise<void>;
  setError: (message: string) => void;
  navigate: (section: string) => void;
  /** Bumps after any reload so pages can refetch their own data. */
  version: number;
}

/**
 * Attempts since a time range start. Rows are also filtered client-side, because an older running
 * Gateway ignores `since` and simply returns its latest records.
 */
// Shared by the pages that show the same range, so switching pages does not refetch up to 10,000 rows.
// An entry is reused only for the same token and data version, and only briefly.
const rangeCache = new Map<Range, { rows: Attempt[]; at: number; version: number; token: string }>();
const RANGE_CACHE_MS = 30_000;
function cachedRows(token: string, version: number, range: Range): Attempt[] | null {
  const hit = rangeCache.get(range);
  return hit && hit.token === token && hit.version === version && Date.now() - hit.at < RANGE_CACHE_MS ? hit.rows : null;
}
export function useRangeRows(ctx: Ctx, range: Range, enabled = true): Attempt[] | null {
  const { token, version, setError } = ctx;
  const [rows, setRows] = useState<Attempt[] | null>(() => cachedRows(token, version, range));
  useEffect(() => {
    if (!enabled) return;
    const hit = cachedRows(token, version, range);
    if (hit) { setRows(hit); return; }
    let active = true;
    const since = rangeStart(range);
    void api<{ data: Attempt[] }>(`/portal/api/requests?limit=10000${since ? `&since=${encodeURIComponent(since)}` : ''}`, token)
      .then(r => {
        const data = since ? r.data.filter(a => new Date(a.created_at).getTime() >= Date.parse(since)) : r.data;
        rangeCache.set(range, { rows: data, at: Date.now(), version, token });
        if (active) setRows(data);
      })
      .catch(e => { if (active) setError(describeError(e)); });
    return () => { active = false; };
  }, [token, version, setError, range, enabled]);
  return rows;
}
