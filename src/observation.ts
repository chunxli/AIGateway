import type { Model } from './config.ts';
import type { SseEvent } from './sse.ts';

export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function number(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
/**
 * Raw native counters. Messages: input excludes cache reads/writes. Responses: cached and
 * cache-write counts are subsets of input; reasoning is a subset of output for both.
 */
export interface Usage {
  input: number | null;
  output: number | null;
  cachedInput: number | null;
  cacheCreation: number | null;
  reasoning: number | null;
  cacheWrite5m?: number | null;
  cacheWrite1h?: number | null;
  cacheWrite30m?: number | null;
  cacheWrite12h?: number | null;
}
/** Billing-relevant service attributes reported by the upstream; never prices. */
export interface BillingContext { serviceTier: string | null; inferenceGeo: string | null; speed: string | null }
/** contentReads: network reads that carried content; gaps are measured between those reads. */
export interface StreamStats { contentEvents: number; contentReads?: number; gapP50Ms: number | null; gapP95Ms: number | null; gapMaxMs: number | null }
function label(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(value) ? value : null;
}
export function percentile(sorted: readonly number[], p: number): number | null {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil(p / 100 * sorted.length) - 1)]!;
}
export class Observation {
  usage: Usage = { input: null, output: null, cachedInput: null, cacheCreation: null, reasoning: null, cacheWrite5m: null, cacheWrite1h: null, cacheWrite30m: null, cacheWrite12h: null };
  billing: BillingContext = { serviceTier: null, inferenceGeo: null, speed: null };
  terminal: 'success' | 'failed' | 'incomplete' | null = null;
  responseId: string | null = null;
  firstContentMs: number | null = null;
  lastContentMs: number | null = null;
  /** Counts of upstream input_transformations by "type:reason"; null when upstream reported none. */
  transformations: Record<string, number> | null = null;
  private seen = new Set<string>();
  private gaps: number[] = [];
  private contentEvents = 0;
  private contentReads = 0;
  private readAt: number | null = null;
  private lastContentRead: number | null = null;
  /** Call once per upstream network read, before parsing it, so events in one read share its arrival time. */
  markRead(): void { this.readAt = performance.now() - this.start; }
  readonly protocol: Model['protocol'];
  readonly start: number;
  constructor(protocol: Model['protocol'], start: number) { this.protocol = protocol; this.start = start; }
  event(event: SseEvent): void {
    if (event.data === '[DONE]') return;
    const data: unknown = JSON.parse(event.data);
    const v = object(data);
    const key = typeof v.sequence_number === 'number' ? String(v.sequence_number) : null;
    if (key && this.seen.has(key)) return;
    if (key) this.seen.add(key);
    if (this.seen.size > 100000) throw new Error('Too many SSE events');
    const type = typeof v.type === 'string' ? v.type : event.event;
    if (this.terminal) {
      if (type === 'message_stop' || type === 'response.completed' || type === 'response.failed' || type === 'response.incomplete') return;
      throw new Error('Data after terminal event');
    }
    if (type === 'error') { this.terminal = 'failed'; return; }
    if (this.protocol === 'messages') {
      if (type === 'message_start') {
        this.merge(object(object(v.message).usage));
        this.transform(object(v.message).input_transformations);
      }
      if (type === 'message_delta') { this.merge(object(v.usage)); this.transform(v.input_transformations); }
      const delta = object(v.delta);
      if (type === 'content_block_delta' && [delta.text, delta.thinking, delta.partial_json].some(x => typeof x === 'string' && x.length > 0))
        this.content();
      if (type === 'content_block_start' && object(v.content_block).type === 'tool_use') this.content();
      if (type === 'message_stop') this.terminal = 'success';
    } else {
      const response = object(v.response);
      if (typeof response.id === 'string') this.responseId = response.id;
      this.billing.serviceTier = label(response.service_tier) ?? this.billing.serviceTier;
      if (type.endsWith('.delta') && typeof v.delta === 'string' && v.delta.length > 0) this.content();
      if (type === 'response.output_item.added' && object(v.item).type === 'function_call') this.content();
      if (['response.completed', 'response.failed', 'response.incomplete'].includes(type)) {
        this.merge(object(response.usage));
        this.terminal = type === 'response.completed' ? 'success' : type === 'response.failed' ? 'failed' : 'incomplete';
      }
    }
  }
  json(value: unknown): void {
    const v = object(value);
    this.merge(object(v.usage));
    if (this.protocol === 'messages') this.transform(v.input_transformations);
    if (this.protocol === 'responses' && typeof v.id === 'string') this.responseId = v.id;
    if (this.protocol === 'responses') this.billing.serviceTier = label(v.service_tier) ?? this.billing.serviceTier;
    this.terminal = this.protocol === 'responses'
      ? v.status === 'completed' ? 'success' : v.status === 'failed' ? 'failed' : 'incomplete'
      : v.type === 'message' ? 'success' : 'failed';
  }
  get droppedThinking(): number | null {
    if (!this.transformations) return null;
    return Object.entries(this.transformations).filter(([key]) => key.startsWith('thinking_dropped:')).reduce((sum, [, n]) => sum + n, 0);
  }
  // Each report is the complete list for the request, so the latest one replaces earlier ones.
  // Only enumerated type/reason identifiers are kept; paths and content are never stored.
  private transform(value: unknown): void {
    if (!Array.isArray(value)) return;
    const counts: Record<string, number> = {};
    for (const entry of value.slice(0, 10000)) {
      const e = object(entry);
      const safe = (x: unknown) => typeof x === 'string' && /^[a-z_]{1,64}$/.test(x) ? x : 'other';
      const key = `${safe(e.type)}:${safe(e.reason)}`;
      counts[key] = (counts[key] ?? 0) + 1;
    }
    this.transformations = counts;
  }
  get completeness(): 'complete' | 'partial' | 'unknown' {
    if (Object.values(this.usage).every(v => v === null)) return 'unknown';
    return this.terminal === 'success' && this.usage.input !== null && this.usage.output !== null ? 'complete' : 'partial';
  }
  /**
   * Gaps between network reads that carried content. A read can hold several events and an
   * event several tokens, so this indicates stream stalls, not per-token latency.
   */
  get streamStats(): StreamStats | null {
    if (!this.contentEvents) return null;
    const sorted = [...this.gaps].sort((a, b) => a - b);
    return { contentEvents: this.contentEvents, contentReads: this.contentReads, gapP50Ms: percentile(sorted, 50), gapP95Ms: percentile(sorted, 95), gapMaxMs: sorted.at(-1) ?? null };
  }
  private content(): void {
    const elapsed = this.readAt ?? performance.now() - this.start;
    this.contentEvents++;
    if (this.readAt === null || this.readAt !== this.lastContentRead) {
      if (this.lastContentMs !== null && this.gaps.length < 100000) this.gaps.push(elapsed - this.lastContentMs);
      this.contentReads++;
      this.lastContentRead = this.readAt;
    }
    this.firstContentMs ??= elapsed;
    this.lastContentMs = elapsed;
  }
  private merge(u: Record<string, unknown>): void {
    const inputDetails = object(u.input_tokens_details), outputDetails = object(u.output_tokens_details);
    const writes = object(inputDetails.cache_write_tokens_details), creation = object(u.cache_creation);
    const pairs: [keyof Usage, unknown][] = this.protocol === 'messages' ? [
      ['input', u.input_tokens], ['output', u.output_tokens],
      ['cachedInput', u.cache_read_input_tokens], ['cacheCreation', u.cache_creation_input_tokens],
      ['cacheWrite5m', creation.ephemeral_5m_input_tokens], ['cacheWrite1h', creation.ephemeral_1h_input_tokens],
      ['reasoning', outputDetails.thinking_tokens ?? outputDetails.reasoning_tokens],
    ] : [
      ['input', u.input_tokens], ['output', u.output_tokens],
      ['cachedInput', inputDetails.cached_tokens], ['cacheCreation', inputDetails.cache_write_tokens],
      ['cacheWrite30m', writes.ttl_30m_tokens], ['cacheWrite12h', writes.ttl_12h_tokens],
      ['reasoning', outputDetails.reasoning_tokens],
    ];
    if (this.protocol === 'messages') {
      this.billing.serviceTier = label(u.service_tier) ?? this.billing.serviceTier;
      this.billing.inferenceGeo = label(u.inference_geo) ?? this.billing.inferenceGeo;
      this.billing.speed = label(u.speed) ?? this.billing.speed;
    }
    for (const [key, value] of pairs) {
      const n = number(value);
      if (n !== null) this.usage[key] = n;
    }
  }
}
