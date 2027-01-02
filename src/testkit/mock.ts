import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { object } from '../observation.ts';

/** Deterministic "audio" returned by the mock speech API. */
export const MOCK_AUDIO = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 251));
/** Deterministic "video" returned by the mock fal.ai download. */
export const MOCK_VIDEO = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 13) % 256));
export interface MockOptions {
  port?: number; chunkSize?: number; delayMs?: number;
  scenario?: 'normal' | 'truncated' | 'timeout' | 'binding' | 'binding-recovery' | 'missing-usage' | 'duplicate' | 'rate-limit' | 'failed' | 'malformed' | 'cut';
  toolMode?: 'auto' | 'none';
  cliFixture?: string;
  onRequest?: (path: string, body: Record<string, unknown>, headers: Record<string, unknown>) => void;
}
export async function startMock(options: MockOptions = {}) {
  const falPolls = new Map<string, number>();
  let falJobs = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks);
    // fal.ai video on Foundry: submit, status (in progress once, then completed), result, download.
    if (req.url?.includes('/providers/falai/') || req.url?.startsWith('/videos/')) {
      const url = req.url;
      const json = (v: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
      if (url.startsWith('/videos/')) {
        options.onRequest?.(url, {}, req.headers);
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(MOCK_VIDEO.length) });
        res.end(MOCK_VIDEO);
        return;
      }
      const status = /\/requests\/([^/]+)\/status$/.exec(url);
      if (status) {
        const seen = (falPolls.get(status[1]!) ?? 0) + 1;
        falPolls.set(status[1]!, seen);
        json({ status: seen < 2 ? 'IN_PROGRESS' : 'COMPLETED', ...(seen < 2 ? { queue_position: 0 } : {}) });
        return;
      }
      const result = /\/requests\/([^/]+)$/.exec(url);
      if (result) { json({ video: { url: `http://${req.headers.host}/videos/${result[1]}.mp4`, content_type: 'video/mp4', file_name: 'out.mp4', file_size: MOCK_VIDEO.length } }); return; }
      const submitted = object(JSON.parse(raw.toString('utf8') || '{}'));
      options.onRequest?.(url, submitted, req.headers);
      json({ request_id: `req-${++falJobs}`, status: 'IN_QUEUE' });
      return;
    }
    // Media APIs (online Gateway): images, speech, multipart transcription and edits.
    if (req.url?.endsWith('/images/generations') || req.url?.endsWith('/audio/speech')) {
      const media = object(JSON.parse(raw.toString('utf8')));
      options.onRequest?.(req.url, media, req.headers);
      if (req.url.endsWith('/audio/speech')) {
        res.writeHead(200, { 'content-type': 'audio/mpeg' });
        res.write(MOCK_AUDIO.subarray(0, 1000));
        await new Promise(resolve => setTimeout(resolve, 10));
        res.end(MOCK_AUDIO.subarray(1000));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ created: 1, data: [{ b64_json: 'aW1hZ2U=' }], usage: { input_tokens: 12, output_tokens: 272, total_tokens: 284 } }));
      return;
    }
    const pathname = new URL(req.url ?? '/', 'http://mock.invalid').pathname;
    if (pathname.endsWith('/audio/transcriptions') || pathname.endsWith('/images/edits')) {
      const form = await new Request('http://mock.invalid/', { method: 'POST', headers: { 'content-type': String(req.headers['content-type']) }, body: new Uint8Array(raw) }).formData();
      const file = form.get('file') ?? form.get('image');
      const bytes = file instanceof Blob ? Buffer.from(await file.arrayBuffer()) : Buffer.alloc(0);
      options.onRequest?.(req.url ?? '', { model: form.get('model'), fileBytes: bytes.length, fileSha: createHash('sha256').update(bytes).digest('hex'), fileName: file instanceof File ? file.name : null }, req.headers);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(pathname.endsWith('/images/edits') ? { created: 1, data: [{ b64_json: 'ZWRpdA==' }], usage: { input_tokens: 300, output_tokens: 272 } } : { text: 'mock transcript', usage: { type: 'tokens', input_tokens: 40, output_tokens: 3 } }));
      return;
    }
    const body = object(JSON.parse(raw.toString('utf8')));
    options.onRequest?.(req.url ?? '', body, req.headers);
    const bindingMismatch = options.scenario === 'binding' || (options.scenario === 'binding-recovery' &&
      (object(object(body.thinking).block_binding).prefix_mismatch_behavior !== 'drop_block' ||
       !String(req.headers['anthropic-beta'] ?? '').split(',').map(value => value.trim()).includes('thinking-binding-controls-2026-08-01')));
    if (bindingMismatch || options.scenario === 'rate-limit') {
      res.writeHead(bindingMismatch ? 400 : 429, { 'content-type': 'application/json', 'request-id': 'req_mock', 'retry-after': '1' });
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: bindingMismatch ? 'Invalid signature. The block is bound to a different conversation. private-message-secret' : 'rate limited' } }));
      return;
    }
    if (options.scenario === 'timeout') { await new Promise<void>(resolve => res.once('close', resolve)); return; }
    const messages = req.url?.endsWith('/messages');
    const rateHeaders = { 'x-ratelimit-limit-requests': '1000', 'x-ratelimit-remaining-requests': '998', 'x-ratelimit-limit-tokens': '1000000', 'x-ratelimit-remaining-tokens': '987654', 'x-ratelimit-reset-tokens': '6ms' };
    const usage = options.scenario === 'missing-usage' ? undefined : { input_tokens: 11, output_tokens: 3 };
    const history = messages ? body.messages : body.input;
    const serialized = JSON.stringify(history);
    const toolResult = serialized?.includes('tool_result') || serialized?.includes('function_call_output');
    const results = (serialized?.match(/"type":"(?:tool_result|function_call_output)"/g) ?? []).length;
    const fixtureTool = results === 0 ? 'view' : results === 1 ? 'edit' : undefined;
    const tool = options.cliFixture && Array.isArray(body.tools)
      ? body.tools.map(object).find(t => t.name === fixtureTool)
      : options.toolMode !== 'none' && Array.isArray(body.tools) && !toolResult ? object(body.tools[0]) : undefined;
    const toolName = typeof tool?.name === 'string' ? tool.name : null;
    const callId = `call_mock_${results + 1}`;
    const toolInput = options.cliFixture ? toolName === 'edit'
      ? { path: options.cliFixture, old_str: 'before', new_str: 'after' }
      : { path: options.cliFixture } : { path: 'fixture.txt' };
    const argumentsJson = JSON.stringify(toolInput);
    const content = toolName
      ? [{ type: 'tool_use', id: callId, name: toolName, input: toolInput }]
      : [{ type: 'text', text: 'Mock answer 中文' }];
    const transformations = options.scenario === 'binding-recovery'
      ? { input_transformations: [{ type: 'thinking_dropped', path: 'messages.0.content.0', reason: 'prefix_binding_mismatch' }] } : {};
    const response = messages
      ? { id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content, stop_reason: toolName ? 'tool_use' : 'end_turn', usage, ...transformations }
      : { id: 'resp_mock', object: 'response', status: 'completed', model: body.model, output: toolName ? [{ type: 'function_call', id: 'fc_mock', call_id: callId, name: toolName, arguments: argumentsJson, status: 'completed' }] : [{ id: 'item_mock', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Mock answer 中文', annotations: [] }] }], usage };
    if (body.stream !== true) { res.writeHead(200, { 'content-type': 'application/json', 'x-ms-served-model': 'mock-model-2026-01-01', 'x-ms-region': 'West US 3', ...rateHeaders }); res.end(JSON.stringify(response)); return; }
    const events: Record<string, unknown>[] = messages ? [
      { type: 'message_start', message: { ...response, content: [], stop_reason: null, usage: usage ? { input_tokens: 11, output_tokens: 0 } : undefined } },
      { type: 'ping' },
      { type: 'content_block_start', index: 0, content_block: toolName ? { type: 'tool_use', id: callId, name: toolName, input: {} } : { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: toolName ? { type: 'input_json_delta', partial_json: argumentsJson } : { type: 'text_delta', text: 'Mock answer 中文' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: toolName ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: usage ? { output_tokens: 3 } : undefined },
      { type: 'message_stop' },
    ] : [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [], usage: null } },
      { type: 'response.output_item.added', output_index: 0, item: Array.isArray(response.output) ? response.output[0] : undefined },
      toolName ? { type: 'response.function_call_arguments.delta', item_id: 'fc_mock', output_index: 0, delta: argumentsJson } : { type: 'response.output_text.delta', item_id: 'item_mock', output_index: 0, content_index: 0, delta: 'Mock answer 中文' },
      { type: 'response.completed', response },
    ].map((v, i) => ({ ...v, sequence_number: i }));
    if (options.scenario === 'truncated') events.pop();
    if (options.scenario === 'failed') events[events.length - 1] = messages ? { type: 'error', error: { type: 'api_error', message: 'private upstream text' } } : { type: 'response.failed', sequence_number: 4, response: { ...response, status: 'failed' } };
    if (options.scenario === 'duplicate') events.push(events[events.length - 1]!);
    const frames = events.map(e => `event: ${e.type}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`);
    // An event the Gateway cannot parse; clients that ignore it still get a complete stream.
    if (options.scenario === 'malformed') frames.splice(1, 0, 'event: ping\r\ndata: {not json\r\n\r\n');
    // EOF in the middle of the last event.
    const full = frames.join('');
    const payload = Buffer.from(options.scenario === 'cut' ? full.slice(0, full.length - 12) : full);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_mock', 'x-ms-served-model': 'mock-model-2026-01-01', 'x-ms-region': 'bad<region>', ...rateHeaders });
    const width = options.chunkSize ?? 37;
    for (let i = 0; i < payload.length && !res.destroyed; i += width) {
      if (options.delayMs) await new Promise(resolve => setTimeout(resolve, options.delayMs));
      if (res.destroyed) break;
      if (!res.write(payload.subarray(i, i + width))) {
        await Promise.race([once(res, 'drain'), once(res, 'close')]);
      }
    }
    res.end();
  });
  server.listen(options.port ?? 0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Mock did not bind');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    async close() { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())); },
  };
}
