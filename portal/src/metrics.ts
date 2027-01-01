export type Usage = {
  input: number | null; output: number | null; cachedInput: number | null; cacheCreation: number | null; reasoning: number | null;
  cacheWrite5m?: number | null; cacheWrite1h?: number | null; cacheWrite30m?: number | null; cacheWrite12h?: number | null;
};
export type CostEstimate = { status: 'estimated' | 'partial' | 'unknown_usage' | 'no_price'; amount: number | null; currency: string | null; source: 'public' | 'manual' | 'contract' | null; notes: string[] };
export type StreamStats = { contentEvents: number; contentReads?: number; gapP50Ms: number | null; gapP95Ms: number | null; gapMaxMs: number | null };
export type MetricAttempt = {
  model_id: string; status: string; http_status: number | null; error_code: string | null;
  ttfb_ms: number | null; first_content_ms: number | null; last_content_ms?: number | null; duration_ms: number;
  usage: Usage; stream_stats?: StreamStats | null; estimate?: CostEstimate;
};

export function percentile(values: readonly number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p / 100 * sorted.length) - 1)]!;
}

/**
 * Estimated time per output token after the first one. Output tokens include thinking/reasoning,
 * and SSE events are not tokens, so this is an average, not measured inter-token latency.
 */
export function estimatedTpot(a: Pick<MetricAttempt, 'first_content_ms' | 'last_content_ms' | 'usage'>): number | null {
  const output = a.usage.output;
  if (a.first_content_ms == null || a.last_content_ms == null || output == null || output < 2) return null;
  const span = a.last_content_ms - a.first_content_ms;
  return span > 0 ? span / (output - 1) : null;
}

export type ModelPerformance = {
  model: string; samples: number; success: number; rateLimited: number; timeouts: number; cancelled: number; otherErrors: number;
  ttfbP50: number | null; ttfbP95: number | null; ttftP50: number | null; ttftP95: number | null;
  ttltP50: number | null; tpotP50: number | null; gapP95: number | null; latencySamples: number;
};
export function performanceByModel(attempts: readonly MetricAttempt[]): ModelPerformance[] {
  const groups = new Map<string, MetricAttempt[]>();
  for (const a of attempts) {
    const group = groups.get(a.model_id);
    if (group) group.push(a); else groups.set(a.model_id, [a]);
  }
  return [...groups].map(([model, rows]) => {
    // Latency percentiles only use successful attempts; failures are counted separately.
    const ok = rows.filter(r => r.status === 'success');
    const values = (pick: (r: MetricAttempt) => number | null | undefined) => ok.map(pick).filter((v): v is number => v != null);
    const failed = rows.filter(r => r.status !== 'success');
    const rateLimited = failed.filter(r => r.http_status === 429).length;
    const timeouts = failed.filter(r => r.status === 'timeout').length;
    const cancelled = failed.filter(r => r.status === 'cancelled').length;
    return {
      model, samples: rows.length, success: ok.length, rateLimited, timeouts, cancelled,
      otherErrors: failed.length - rateLimited - timeouts - cancelled,
      ttfbP50: percentile(values(r => r.ttfb_ms), 50), ttfbP95: percentile(values(r => r.ttfb_ms), 95),
      ttftP50: percentile(values(r => r.first_content_ms), 50), ttftP95: percentile(values(r => r.first_content_ms), 95),
      ttltP50: percentile(values(r => r.last_content_ms), 50), tpotP50: percentile(values(estimatedTpot), 50),
      gapP95: percentile(values(r => r.stream_stats?.gapP95Ms), 95), latencySamples: values(r => r.first_content_ms).length,
    };
  }).sort((a, b) => b.samples - a.samples);
}

export type ModelUsage = {
  model: string; requests: number; input: number; output: number; cachedInput: number; cacheCreation: number; reasoning: number;
  cost: number; currency: string | null; priced: number; partial: number; unknownUsage: number; noPrice: number;
};
export function usageByModel(attempts: readonly MetricAttempt[]): ModelUsage[] {
  const groups = new Map<string, ModelUsage>();
  for (const a of attempts) {
    const g = groups.get(a.model_id) ?? { model: a.model_id, requests: 0, input: 0, output: 0, cachedInput: 0, cacheCreation: 0, reasoning: 0, cost: 0, currency: null, priced: 0, partial: 0, unknownUsage: 0, noPrice: 0 };
    g.requests++;
    g.input += a.usage.input ?? 0; g.output += a.usage.output ?? 0; g.cachedInput += a.usage.cachedInput ?? 0;
    g.cacheCreation += a.usage.cacheCreation ?? 0; g.reasoning += a.usage.reasoning ?? 0;
    const e = a.estimate;
    if (e?.amount != null) { g.cost += e.amount; g.currency ??= e.currency; g.priced++; }
    if (e?.status === 'partial') g.partial++;
    if (e?.status === 'unknown_usage') g.unknownUsage++;
    if (!e || e.status === 'no_price') g.noPrice++;
    groups.set(a.model_id, g);
  }
  return [...groups.values()].sort((a, b) => b.cost - a.cost);
}

export function money(amount: number | null | undefined, currency: string | null | undefined): string {
  if (amount == null) return '未知';
  const digits = amount !== 0 && Math.abs(amount) < 0.01 ? 4 : 2;
  return `${currency === 'USD' || !currency ? '$' : `${currency} `}${amount.toFixed(digits)}`;
}
export function describeEstimate(e: CostEstimate | undefined): string {
  if (!e) return '未知';
  if (e.status === 'no_price') return '无价格';
  if (e.status === 'unknown_usage') return '用量未知';
  return `${money(e.amount, e.currency)}${e.status === 'partial' || e.notes.length ? ' ⚠' : ''}`;
}
