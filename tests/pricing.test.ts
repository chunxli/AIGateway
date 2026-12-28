import { describe, expect, it } from 'vitest';
import { estimateCost, loadPrices, priceFor, type Price } from '../src/pricing.ts';
import { Observation } from '../src/observation.ts';

const price = (over: Partial<Price> = {}): Price => ({
  baseModels: ['claude-opus-5-5'], currency: 'USD', unit: 'per_1m_tokens', input: 4, output: 20,
  cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8, cacheWrite30m: null, cacheWrite12h: null,
  source: 'public', effectiveFrom: null, ...over,
});
const claude = { baseModel: 'claude-opus-5-5', protocol: 'messages' as const };
const gpt = { baseModel: 'gpt-6.3-astra', protocol: 'responses' as const };
const gptPrice = price({ baseModels: ['gpt-6.3-astra'], input: 8, output: 40, cacheRead: 0.4, cacheWrite5m: null, cacheWrite1h: null, cacheWrite30m: 10, cacheWrite12h: 20 });
const now = new Date('2026-12-25T00:00:00Z');

describe('request cost estimates', () => {
  it('prices Claude input, cache reads and TTL-specific cache writes as separate additive counters', () => {
    const usage = { input: 1_000_000, output: 100_000, cachedInput: 2_000_000, cacheCreation: 300_000, cacheWrite5m: 200_000, cacheWrite1h: 100_000, reasoning: 50_000 };
    // 4 + 2 (output) + 0.4 (reads) + 1 (5m) + 0.8 (1h); reasoning is inside output, not added again.
    expect(estimateCost(claude, usage, now, [price()])).toEqual({ status: 'estimated', amount: 8.2, currency: 'USD', source: 'public', notes: [] });
  });
  it('treats Responses cached and cache-write tokens as subsets of input', () => {
    const usage = { input: 1_000_000, output: 10_000, cachedInput: 400_000, cacheCreation: 100_000, cacheWrite30m: 100_000, cacheWrite12h: 0, reasoning: 5_000 };
    // 500k uncached * 8 + 400k * 0.4 + 100k * 10 + 10k * 40
    expect(estimateCost(gpt, usage, now, [gptPrice]).amount).toBeCloseTo(4 + 0.16 + 1 + 0.4, 8);
  });
  it('never turns missing usage or prices into zero cost', () => {
    expect(estimateCost(claude, { input: null, output: null }, now, [price()])).toMatchObject({ status: 'unknown_usage', amount: null });
    expect(estimateCost(claude, { input: 10, output: 10 }, now, [])).toMatchObject({ status: 'no_price', amount: null });
    expect(estimateCost(undefined, { input: 10, output: 10 }, now, [price()])).toMatchObject({ status: 'no_price', amount: null });
    const partial = estimateCost(claude, { input: 10, output: null, cachedInput: 5 }, now, [price({ cacheRead: null })]);
    expect(partial.status).toBe('partial');
    expect(partial.notes.join()).toContain('缓存读取');
    expect(estimateCost(claude, { input: 10, output: 10, cacheCreation: 10 }, now, [price()]).status).toBe('partial');
  });
  it('flags billing modifiers it cannot price instead of guessing', () => {
    const e = estimateCost(claude, { input: 10, output: 10 }, now, [price()], { inferenceGeo: 'us', speed: 'fast', serviceTier: 'standard' });
    expect(e.status).toBe('estimated');
    expect(e.notes.join()).toMatch(/us.*fast/);
  });
  it('selects the latest price effective at the request time', () => {
    const prices = [price({ input: 1 }), price({ input: 2, effectiveFrom: '2026-10-01' }), price({ input: 3, effectiveFrom: '2027-01-01' })];
    expect(priceFor(prices, 'claude-opus-5-5', now)?.input).toBe(2);
    expect(priceFor(prices, 'claude-opus-5-5', new Date('2026-09-01T00:00:00Z'))?.input).toBe(1);
  });
  it('loads and validates the shipped price table', async () => {
    const prices = await loadPrices('config/prices.json');
    expect(prices.length).toBeGreaterThan(0);
    expect(prices.every(p => p.sourceUrl && p.retrievedAt)).toBe(true);
    expect(await loadPrices('config/does-not-exist.json')).toEqual([]);
  });
});
describe('billing usage observation', () => {
  it('captures Claude cache-write TTLs, thinking tokens and billing attributes', () => {
    const o = new Observation('messages', performance.now());
    o.json({ type: 'message', usage: { input_tokens: 14, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 7, cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 3 }, output_tokens_details: { thinking_tokens: 2 }, service_tier: 'standard', inference_geo: 'global', speed: 'standard' } });
    expect(o.usage).toMatchObject({ input: 14, output: 5, cachedInput: 3, cacheCreation: 7, cacheWrite5m: 4, cacheWrite1h: 3, reasoning: 2 });
    expect(o.billing).toEqual({ serviceTier: 'standard', inferenceGeo: 'global', speed: 'standard' });
  });
  it('captures Responses cache-write TTLs and ignores unsafe labels', () => {
    const o = new Observation('responses', performance.now());
    o.json({ id: 'r', status: 'completed', service_tier: 'bad tier <script>', usage: { input_tokens: 9, output_tokens: 5, input_tokens_details: { cached_tokens: 1, cache_write_tokens: 3, cache_write_tokens_details: { ttl_30m_tokens: 2, ttl_12h_tokens: 1 } } } });
    expect(o.usage).toMatchObject({ cachedInput: 1, cacheCreation: 3, cacheWrite30m: 2, cacheWrite12h: 1 });
    expect(o.billing.serviceTier).toBeNull();
  });
  it('measures last content time and gaps between content events, not heartbeats', () => {
    let now = 0;
    const original = performance.now;
    performance.now = () => now;
    try {
      const o = new Observation('messages', 0);
      const delta = JSON.stringify({ type: 'content_block_delta', delta: { text: 'x' } });
      now = 100; o.event({ event: '', data: delta });
      now = 130; o.event({ event: '', data: '{"type":"ping"}' });
      now = 150; o.event({ event: '', data: delta });
      now = 250; o.event({ event: '', data: delta });
      expect(o.firstContentMs).toBe(100); expect(o.lastContentMs).toBe(250);
      expect(o.streamStats).toEqual({ contentEvents: 3, contentReads: 3, gapP50Ms: 50, gapP95Ms: 100, gapMaxMs: 100 });
      expect(new Observation('messages', 0).streamStats).toBeNull();
      // Events parsed from one network read share its arrival time and add no gap.
      const r = new Observation('messages', 0);
      now = 100; r.markRead(); now = 101; r.event({ event: '', data: delta }); now = 102; r.event({ event: '', data: delta });
      now = 400; r.markRead(); r.event({ event: '', data: delta });
      expect(r.streamStats).toEqual({ contentEvents: 3, contentReads: 2, gapP50Ms: 300, gapP95Ms: 300, gapMaxMs: 300 });
      expect(r.firstContentMs).toBe(100); expect(r.lastContentMs).toBe(400);
    } finally { performance.now = original; }
  });
});
