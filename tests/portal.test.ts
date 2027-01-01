import { describe, expect, it } from 'vitest';
import { thinkingRestrictions } from '../portal/src/thinking.ts';
import { describeEstimate, estimatedTpot, performanceByModel, usageByModel, type MetricAttempt } from '../portal/src/metrics.ts';

const usage = (input: number | null, output: number | null) => ({ input, output, cachedInput: null, cacheCreation: null, reasoning: null });
const row = (over: Partial<MetricAttempt>): MetricAttempt => ({ model_id: 'm', status: 'success', http_status: 200, error_code: null, ttfb_ms: 10, first_content_ms: 100, last_content_ms: 1100, duration_ms: 1200, usage: usage(10, 11), ...over });
describe('Portal performance and cost aggregation', () => {
  it('estimates TPOT only when the content span and output count allow it', () => {
    expect(estimatedTpot(row({}))).toBe(100);
    expect(estimatedTpot(row({ usage: usage(10, 1) }))).toBeNull();
    expect(estimatedTpot(row({ last_content_ms: null }))).toBeNull();
  });
  it('keeps failures out of latency percentiles and classifies them', () => {
    const p = performanceByModel([row({}), row({ first_content_ms: 300 }), row({ status: 'failed', http_status: 429, first_content_ms: 1 }), row({ status: 'timeout', http_status: null }), row({ status: 'cancelled' })]);
    expect(p[0]).toMatchObject({ samples: 5, success: 2, rateLimited: 1, timeouts: 1, cancelled: 1, otherErrors: 0, ttftP50: 100, ttftP95: 300 });
  });
  it('sums only known costs and counts what could not be estimated', () => {
    const est = (amount: number | null, status: 'estimated' | 'partial' | 'unknown_usage' | 'no_price') => ({ status, amount, currency: amount == null ? null : 'USD', source: null, notes: [] });
    const g = usageByModel([row({ estimate: est(0.5, 'estimated') }), row({ estimate: est(0.25, 'partial') }), row({ usage: usage(null, null), estimate: est(null, 'unknown_usage') }), row({ estimate: est(null, 'no_price') })]);
    expect(g[0]).toMatchObject({ requests: 4, cost: 0.75, priced: 2, partial: 1, unknownUsage: 1, noPrice: 1, input: 30 });
    expect(describeEstimate(est(null, 'unknown_usage'))).toBe('用量未知');
    expect(describeEstimate(est(0.0012, 'partial'))).toBe('$0.0012 ⚠');
  });
});

const quota = { used: { total: 8, opus: 1, reasoning: 5 }, limits: { total: 60, opus: 3, reasoning: 5 } };
describe('Portal thinking and acceptance limits', () => {
  it('prevents incompatible disabled thinking for supported Claude identities', () => {
    for (const baseModel of ['claude-sonnet-5-5', 'claude-opus-5-5']) {
      expect(thinkingRestrictions({ protocol: 'messages', baseModel }, 'none', quota).disabledUnsupported).toBe(true);
    }
    expect(thinkingRestrictions({ protocol: 'messages', baseModel: 'mock-claude' }, 'none', quota).disabledUnsupported).toBe(false);
  });
  it('blocks exhausted reasoning, total and Opus limits without blocking other allowed requests', () => {
    const model = { protocol: 'responses' as const, baseModel: 'gpt-model' };
    expect(thinkingRestrictions(model, 'low', quota).exhausted).toBe(true);
    expect(thinkingRestrictions(model, 'none', quota).exhausted).toBe(false);
    expect(thinkingRestrictions(model, 'none', { ...quota, used: { ...quota.used, total: 60 } }).exhausted).toBe(true);
    expect(thinkingRestrictions({ protocol: 'messages', baseModel: 'claude-opus-5-5' }, 'none', { ...quota, used: { ...quota.used, opus: 3 } }).exhausted).toBe(true);
    expect(thinkingRestrictions(model, 'low', null).exhausted).toBe(false);
    expect(thinkingRestrictions(model, 'low', {
      used: { total: 100, opus: 20, reasoning: 50 },
      limits: { total: null, opus: null, reasoning: null },
    }).exhausted).toBe(false);
  });
});

describe('Portal helpers', () => {
  it('reads Playground SSE at any split, with CR, LF or CRLF, including a last event without a blank line', async () => {
    const { SseDataReader } = await import('../portal/src/sse.ts');
    const text = 'event: x\r\ndata: {"a":1}\r\n\r\n: comment\rdata: {"b":\rdata: 2}\r\rdata: [DONE]\n\ndata: {"c":3}';
    for (let split = 0; split <= text.length; split++) {
      const got: string[] = [];
      const reader = new SseDataReader(p => got.push(p));
      reader.push(text.slice(0, split)); reader.push(text.slice(split)); reader.finish();
      expect(got).toEqual(['{"a":1}', '{"b":\n2}', '{"c":3}']);
    }
  });
  it('asks for confirmation only when a quota limit is raised or removed', async () => {
    const { limitsIncrease } = await import('../portal/src/quota.ts');
    const base = { total: 10, opus: 2, image: null, reasoning: 5, maxOutput: 1000 };
    expect(limitsIncrease(base, { ...base, total: 5 })).toBe(false);
    expect(limitsIncrease(base, { ...base, image: 3 })).toBe(false);
    expect(limitsIncrease(base, { ...base, total: 11 })).toBe(true);
    expect(limitsIncrease(base, { ...base, opus: null })).toBe(true);
  });
});

describe('overview aggregations', () => {
  it('counts thinking compatibility impact over Messages attempts only', async () => {
    const { thinkingImpact } = await import('../portal/src/insights.ts');
    const t = (policy: string, droppedThinking: number | null) => ({ thinking: { policy, droppedThinking } });
    expect(thinkingImpact([{ thinking: null }, t('client', 0), t('gateway_drop_block', 0), t('gateway_drop_block', 3), t('gateway_drop_block', null)]))
      .toEqual({ messages: 4, applied: 3, affected: 1, dropped: 3, unknown: 1 });
  });
  it('keeps the newest rate-limit headers per model', async () => {
    const { latestRateLimits } = await import('../portal/src/insights.ts');
    const r = (model_id: string, created_at: string, remaining: number | null) => ({ model_id, created_at, upstream_meta: remaining === null ? null : { rateLimit: { remaining } } });
    const got = latestRateLimits([r('a', '2026-01-01T01:00:00Z', 5), r('a', '2026-01-01T03:00:00Z', 7), r('a', '2026-01-01T04:00:00Z', null), r('b', '2026-01-01T02:00:00Z', 9)]);
    expect(got).toEqual([{ model: 'a', at: '2026-01-01T03:00:00Z', rateLimit: { remaining: 7 } }, { model: 'b', at: '2026-01-01T02:00:00Z', rateLimit: { remaining: 9 } }]);
  });
  it('buckets the last 24 hours by hour, ignoring future and older rows', async () => {
    const { hourlyActivity } = await import('../portal/src/insights.ts');
    const now = Date.parse('2026-01-02T00:00:00Z');
    const at = (hoursAgo: number) => new Date(now - hoursAgo * 3600_000).toISOString();
    const b = hourlyActivity([{ created_at: at(0.5), status: 'success' }, { created_at: at(0.2), status: 'failed' }, { created_at: at(23.5), status: 'success' }, { created_at: at(25), status: 'success' }, { created_at: at(-1), status: 'success' }], now);
    expect(b).toHaveLength(24);
    expect(b[23]).toEqual({ hour: 23, ok: 1, other: 1 });
    expect(b[0]).toEqual({ hour: 0, ok: 1, other: 0 });
    expect(b.reduce((n, x) => n + x.ok + x.other, 0)).toBe(3);
  });
});
