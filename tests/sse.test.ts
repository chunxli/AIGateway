import { describe, expect, it } from 'vitest';
import { SseParser, type SseEvent } from '../src/sse.ts';
import { Observation } from '../src/observation.ts';

describe('SSE framing', () => {
  it('handles every UTF-8 split boundary, CRLF, comments and multiline data', () => {
    const bytes = Buffer.from(': heartbeat\r\nevent: content\r\ndata: 中文\r\ndata: second\r\n\r\ndata: tail\n\n');
    for (let split = 0; split <= bytes.length; split++) {
      const events: SseEvent[] = [];
      const parser = new SseParser(e => events.push(e));
      parser.push(bytes.subarray(0, split)); parser.push(bytes.subarray(split)); parser.finish();
      expect(events).toEqual([{ event: 'content', data: '中文\nsecond' }, { event: 'message', data: 'tail' }]);
    }
  });
  it('treats a lone CR as a line break at any split, and parses many events in one chunk', () => {
    const bytes = Buffer.from('event: a\rdata: 1\r\rdata: 2\r\n\r\n' + 'data: x\n\n'.repeat(500));
    for (let split = 0; split <= 40; split++) {
      const events: SseEvent[] = [];
      const parser = new SseParser(e => events.push(e));
      parser.push(bytes.subarray(0, split)); parser.push(bytes.subarray(split)); parser.finish();
      expect(events.slice(0, 2)).toEqual([{ event: 'a', data: '1' }, { event: 'message', data: '2' }]);
      expect(events).toHaveLength(502);
    }
  });
  it('rejects partial final events and oversized events', () => {
    const parser = new SseParser(() => {});
    parser.push(Buffer.from('data: {"x":1}\n'));
    expect(() => parser.finish()).toThrow('Incomplete');
    expect(() => new SseParser(() => {}, 2).push(Buffer.from('data: 123\n\n'))).toThrow('too large');
  });
  it('preserves streamed signed thinking JSON through arbitrary chunking', () => {
    const data = { type: 'content_block_delta', delta: { type: 'signature_delta', signature: 'opaque-中文-signature' } };
    const payload = Buffer.from(`data: ${JSON.stringify(data)}\n\n`);
    const parsed: unknown[] = [];
    const parser = new SseParser(e => parsed.push(JSON.parse(e.data)));
    for (const byte of payload) parser.push(Uint8Array.of(byte));
    parser.finish();
    expect(parsed).toEqual([data]);
  });
});
describe('usage and native terminal events', () => {
  it('does not double count Responses reasoning/cache subsets or duplicate events', () => {
    const o = new Observation('responses', performance.now());
    const done = { type: 'response.completed', sequence_number: 3, response: { id: 'r', usage: { input_tokens: 100, output_tokens: 50, input_tokens_details: { cached_tokens: 40 }, output_tokens_details: { reasoning_tokens: 20 } } } };
    o.event({ event: 'message', data: JSON.stringify(done) });
    o.event({ event: 'message', data: JSON.stringify(done) });
    expect(o.usage).toMatchObject({ input: 100, output: 50, cachedInput: 40, reasoning: 20, cacheCreation: null });
    expect(o.completeness).toBe('complete');
  });
  it('merges Claude usage snapshots and leaves missing values unknown', () => {
    const o = new Observation('messages', performance.now());
    o.event({ event: '', data: '{"type":"ping"}' });
    expect(o.firstContentMs).toBeNull();
    o.event({ event: '', data: '{"type":"message_start","message":{"usage":{"input_tokens":12,"cache_read_input_tokens":4}}}' });
    o.event({ event: '', data: '{"type":"message_delta","usage":{"output_tokens":3}}' });
    o.event({ event: '', data: '{"type":"message_stop"}' });
    o.event({ event: '', data: '{"type":"message_stop"}' });
    expect(o.usage.input).toBe(12); expect(o.usage.output).toBe(3); expect(o.usage.reasoning).toBeNull();
    expect(o.completeness).toBe('complete');
    expect(new Observation('messages', 0).completeness).toBe('unknown');
  });
});
