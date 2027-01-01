import { afterEach, expect, it } from 'vitest';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createGateway, devAuthenticator } from '../src/gateway.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { startMock, type MockOptions } from '../src/testkit/mock.ts';
import { migrate, openDatabase, SqlLedger, type Ledger, type Attempt } from '../src/db/ledger.ts';
import { localSecret } from '../src/secrets.ts';
import { RealGuard } from '../src/real-guard.ts';
import { PortalUpstreamAuth } from '../src/upstream-auth.ts';
import { CompatibilitySettings } from '../src/compatibility-settings.ts';
import { THINKING_BETA } from '../src/providers.ts';

class MemoryLedger implements Ledger {
  attempts: Attempt[] = [];
  routes = new Map<string, { caller: string; model_id: string; route_key: string }>();
  async record(a: Attempt) { if (!this.attempts.some(v => v.attemptId === a.attemptId)) this.attempts.push(a); }
  async list(caller: string) { return this.attempts.filter(a => a.caller === caller).map(a => ({ ...a })); }
  async bind(id: string, caller: string, model: string, route: string) { this.routes.set(id, { caller, model_id: model, route_key: route }); }
  async affinity(id: string, caller: string) { const v = this.routes.get(id); return v?.caller === caller ? v : undefined; }
  async close() {}
}
const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });
async function setup(options: MockOptions = {}, modify?: (c: Config) => void, ledger = new MemoryLedger(), guard?: RealGuard) {
  const mock = await startMock(options);
  closers.push(() => mock.close());
  const config = await loadConfig();
  config.models.forEach(m => { m.endpoint = `${mock.baseUrl}/v1/${m.protocol}`; });
  modify?.(config);
  if (guard) closers.push(() => guard.close());
  const app = createGateway({ config, ledger, guard, authenticator: devAuthenticator('test-local-secret') });
  await app.listen({ host: '127.0.0.1', port: 0 });
  closers.push(() => app.close());
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('Address missing');
  const base = `http://127.0.0.1:${address.port}`;
  const post = (protocol: string, body: unknown, signal?: AbortSignal) => fetch(`${base}/v1/${protocol}`, { method: 'POST', headers: { authorization: 'Bearer test-local-secret', 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
  return { app, base, config, ledger, post };
}
it('authenticates model and management APIs and rejects browser origins', async () => {
  const { base } = await setup();
  for (const path of ['/v1/models', '/admin/requests', '/health']) expect((await fetch(base + path)).status).toBe(401);
  expect((await fetch(base + '/v1/models', { headers: { authorization: 'Bearer test-local-secret', origin: 'https://evil.example' } })).status).toBe(403);
  expect((await fetch(base + '/v1/models', { headers: { 'x-api-key': 'test-local-secret' } })).status).toBe(200);
});
it('records native failed SSE terminals as failed rather than incomplete', async () => {
  for (const protocol of ['messages', 'responses']) {
    const { post, ledger } = await setup({ scenario: 'failed' });
    await (await post(protocol, protocol === 'messages' ? { model: 'mock-claude', messages: [{}], stream: true } : { model: 'mock-gpt', input: 'x', stream: true })).text();
    expect(ledger.attempts[0]).toMatchObject({ status: 'failed', errorCode: 'upstream_response_failed' });
  }
});
it('does not log incoming credentials, bodies, or raw upstream errors', async () => {
  const mock = await startMock({ scenario: 'binding' });
  closers.push(() => mock.close());
  const config = await loadConfig();
  config.models[0]!.endpoint = `${mock.baseUrl}/v1/messages`;
  const logs: string[] = [];
  const app = createGateway({ config, ledger: new MemoryLedger(), authenticator: devAuthenticator('credential-must-not-log'), logger: true, logStream: { write: s => { logs.push(s); } } });
  closers.push(() => app.close());
  const response = await app.inject({ method: 'POST', url: '/v1/messages', headers: { authorization: 'Bearer credential-must-not-log' }, payload: { model: 'mock-claude', messages: [{ role: 'user', content: 'private-conversation-sentinel' }] } });
  expect(response.statusCode).toBe(400);
  await app.close();
  const text = logs.join('');
  expect(text).not.toContain('credential-must-not-log');
  expect(text).not.toContain('private-conversation-sentinel');
  expect(text).not.toContain('private-message-secret');
});
it('counts Opus by canonical identity rather than a client-facing alias', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigateway-opus-'));
  const previous = process.env.ALLOW_REAL_UPSTREAM;
  process.env.ALLOW_REAL_UPSTREAM = '1';
  try {
    await writeFile(join(directory, 'real-counts.json'), JSON.stringify({ total: 0, opus: 3, image: 0, reasoning: 0 }));
    const guard = await RealGuard.acquire(directory);
    try { await expect(guard.reserve({ ...(await loadConfig()).models[0]!, id: 'alias', baseModel: 'claude-opus-5-5' }, { max_tokens: 12 })).rejects.toThrow('limit'); }
    finally { await guard.close(); }
  } finally {
    if (previous === undefined) delete process.env.ALLOW_REAL_UPSTREAM; else process.env.ALLOW_REAL_UPSTREAM = previous;
    await rm(directory, { recursive: true });
  }
});
it('passes native Messages tool loops and signatures without rewriting history', async () => {
  const sent: Record<string, unknown>[] = [];
  const { post } = await setup({ onRequest: (_path, body) => sent.push(body) });
  const first = { model: 'mock-claude', max_tokens: 12, system: 'fixed', messages: [{ role: 'user', content: 'read' }], tools: [{ name: 'read_fixture', input_schema: { type: 'object' } }] };
  const reply = await (await post('messages', first)).json() as { content: unknown[] };
  const history = [...first.messages, { role: 'assistant', content: [{ type: 'thinking', thinking: 'opaque', signature: 'keep-me' }, ...reply.content] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_mock_1', content: 'fixture text' }] }];
  expect((await post('messages', { ...first, messages: history })).status).toBe(200);
  expect(sent[1]?.messages).toEqual(history); expect(sent[1]?.system).toBe('fixed');
});
it('applies default recovery upstream and allows authenticated durable opt-out without retries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigateway-compat-'));
  closers.push(() => rm(directory, { recursive: true }));
  const settingsPath = join(directory, 'settings.json');
  const settings = await CompatibilitySettings.load(settingsPath);
  const seen: { body: Record<string, unknown>; headers: Record<string, unknown> }[] = [];
  const mock = await startMock({ onRequest: (_path, body, headers) => seen.push({ body, headers }) });
  closers.push(() => mock.close());
  const config = await loadConfig();
  config.models[0]!.endpoint = `${mock.baseUrl}/v1/messages`;
  config.models[0]!.baseModel = 'claude-opus-5-5';
  config.models[0]!.capabilities.reasoning = true;
  const app = createGateway({ config, ledger: new MemoryLedger(), compatibilitySettings: settings, authenticator: devAuthenticator('test-local-secret') });
  await app.listen({ host: '127.0.0.1', port: 0 });
  closers.push(() => app.close());
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('Address missing');
  const base = `http://127.0.0.1:${address.port}`;
  const payload = { model: 'mock-claude', max_tokens: 12, messages: [{ role: 'user', content: 'hello' }] };
  const post = () => fetch(`${base}/v1/messages`, { method: 'POST', headers: { authorization: 'Bearer test-local-secret', 'content-type': 'application/json', 'anthropic-beta': 'other-beta' }, body: JSON.stringify(payload) });
  expect((await post()).status).toBe(200);
  expect(seen[0]?.body.thinking).toEqual({ type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } });
  expect(seen[0]?.headers['anthropic-beta']).toBe(`other-beta,${THINKING_BETA}`);
  const path = `${base}/portal/api/compatibility`;
  const headers = { origin: base, 'content-type': 'application/json' };
  expect((await fetch(path, { method: 'POST', headers, body: JSON.stringify({ thinkingBindingRecovery: false }) })).status).toBe(401);
  expect((await fetch(path, { method: 'POST', headers: { ...headers, authorization: 'Bearer test-local-secret', origin: 'https://evil.example' }, body: JSON.stringify({ thinkingBindingRecovery: false }) })).status).toBe(403);
  const authorized = { ...headers, authorization: 'Bearer test-local-secret' };
  expect((await fetch(path, { method: 'POST', headers: authorized, body: JSON.stringify({ thinkingBindingRecovery: 'false' }) })).status).toBe(400);
  expect((await fetch(path, { method: 'POST', headers: authorized, body: JSON.stringify({ thinkingBindingRecovery: false }) })).status).toBe(200);
  expect((await CompatibilitySettings.load(settingsPath)).snapshot().thinkingBindingRecovery).toBe(false);
  expect((await post()).status).toBe(200);
  expect(seen[1]?.body.thinking).toBeUndefined();
  expect(seen[1]?.headers['anthropic-beta']).toBe('other-beta');
  expect((await fetch(path, { method: 'POST', headers: authorized, body: JSON.stringify({ thinkingBindingRecovery: true }) })).status).toBe(200);
  expect((await CompatibilitySettings.load(settingsPath)).snapshot().thinkingBindingRecovery).toBe(true);
  expect((await post()).status).toBe(200);
  expect(seen[2]?.body.thinking).toEqual({ type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } });
  expect(seen).toHaveLength(3);
});
it('keeps the active setting when persistence fails', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigateway-compat-error-'));
  try {
    const settings = new CompatibilitySettings(directory);
    await expect(settings.update({ thinkingBindingRecovery: false })).rejects.toThrow('Could not save');
    expect(settings.snapshot().thinkingBindingRecovery).toBe(true);
  } finally { await rm(directory, { recursive: true }); }
});
it('allows a simulated mismatched thinking request only while recovery is enabled', async () => {
  let calls = 0;
  const { base, post, ledger } = await setup({ scenario: 'binding-recovery', onRequest: () => { calls++; } }, config => {
    config.models[0]!.baseModel = 'claude-opus-5-5';
    config.models[0]!.capabilities.reasoning = true;
  });
  const body = { model: 'mock-claude', max_tokens: 12, system: 'changed', messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'opaque', signature: 'original-signature' }] }] };
  expect((await post('messages', body)).status).toBe(200);
  await (await post('messages', { ...body, stream: true })).text();
  const compat = (settings: unknown) => fetch(`${base}/portal/api/compatibility`, { method: 'POST', headers: { authorization: 'Bearer test-local-secret', origin: base, 'content-type': 'application/json' }, body: JSON.stringify(settings) });
  expect((await compat({ thinkingBindingRecovery: true, models: { 'unknown-model': false } })).status).toBe(400);
  // A per-model override wins over the global default.
  expect((await compat({ thinkingBindingRecovery: true, models: { 'mock-claude': false } })).status).toBe(200);
  const status = await (await fetch(`${base}/portal/api/status`, { headers: { authorization: 'Bearer test-local-secret' } })).json();
  expect(status.models[0]).toMatchObject({ thinkingBinding: true, thinkingRecovery: false });
  const response = await post('messages', body);
  expect(response.status).toBe(400);
  const text = await response.text();
  expect(text).toContain('thinking_binding_mismatch'); expect(text).toContain('Portal'); expect(text).not.toContain('private-message-secret');
  expect(calls).toBe(3);
  await new Promise(resolve => setTimeout(resolve, 20));
  const expected = { clientMode: 'omitted', policy: 'gateway_drop_block', recoveryEnabled: true, droppedThinking: 1, transformations: { 'thinking_dropped:prefix_binding_mismatch': 1 } };
  expect(ledger.attempts.map(a => a.thinking)).toEqual([expected, expected, { clientMode: 'omitted', policy: 'none', recoveryEnabled: false, droppedThinking: null, transformations: null }]);
  expect(JSON.stringify(ledger.attempts)).not.toContain('messages.0.content');
});
it('records upstream metadata and TTLT, and serves request-level estimates from the price table', async () => {
  const mock = await startMock({ delayMs: 5, chunkSize: 40 });
  closers.push(() => mock.close());
  const config = await loadConfig();
  config.models.forEach(m => { m.endpoint = `${mock.baseUrl}/v1/${m.protocol}`; });
  const db = await openDatabase();
  closers.push(() => db.close());
  await migrate(db);
  const ledger = new SqlLedger(db);
  const prices = [{ baseModels: ['mock-claude'], currency: 'USD', unit: 'per_1m_tokens' as const, input: 1_000_000, output: 2_000_000, cacheRead: null, cacheWrite5m: null, cacheWrite1h: null, cacheWrite30m: null, cacheWrite12h: null, source: 'manual' as const, effectiveFrom: null }];
  const app = createGateway({ config, ledger, prices, authenticator: devAuthenticator('test-local-secret') });
  closers.push(() => app.close());
  const headers = { authorization: 'Bearer test-local-secret' };
  const streamed = await app.inject({ method: 'POST', url: '/v1/messages', headers, payload: { model: 'mock-claude', max_tokens: 12, stream: true, messages: [{ role: 'user', content: 'x' }] } });
  expect(streamed.statusCode).toBe(200);
  await app.inject({ method: 'POST', url: '/v1/responses', headers, payload: { model: 'mock-gpt', input: 'x' } });
  await new Promise(resolve => setTimeout(resolve, 50));
  const list = (await app.inject({ method: 'GET', url: '/admin/requests', headers })).json().data;
  const claude = list.find((r: { model_id: string }) => r.model_id === 'mock-claude');
  expect(claude.last_content_ms).toBeGreaterThanOrEqual(claude.first_content_ms);
  expect(claude.stream_stats.contentEvents).toBe(1);
  // Unsafe header values are dropped rather than stored.
  expect(claude.upstream_meta).toMatchObject({ servedModel: 'mock-model-2026-01-01', region: null, processedTier: null, billing: { serviceTier: null, inferenceGeo: null, speed: null } });
  expect(list.find((r: { model_id: string }) => r.model_id === 'mock-gpt').upstream_meta.region).toBe('West US 3');
  // 11 input * $1/token + 3 output * $2/token.
  expect(list.find((r: { model_id: string }) => r.model_id === 'mock-claude').estimate).toEqual({ status: 'estimated', amount: 17, currency: 'USD', source: 'manual', notes: [] });
  expect(list.find((r: { model_id: string }) => r.model_id === 'mock-gpt').estimate.status).toBe('no_price');
  expect((await app.inject({ method: 'GET', url: '/portal/api/status', headers: { ...headers, host: `127.0.0.1:${config.port}` } })).json().prices).toHaveLength(1);
  expect((await app.inject({ method: 'GET', url: '/admin/requests?limit=1', headers })).json().data).toHaveLength(1);
  expect((await app.inject({ method: 'GET', url: `/admin/requests?since=${encodeURIComponent(new Date(Date.now() + 60000).toISOString())}`, headers })).json().data).toHaveLength(0);
  expect((await app.inject({ method: 'GET', url: '/admin/requests?since=not-a-date', headers })).statusCode).toBe(400);
});
it('passes stateless Responses function call results without changing call IDs', async () => {
  const { post } = await setup();
  const first = await (await post('responses', { model: 'mock-gpt', input: 'read', tools: [{ type: 'function', name: 'read_fixture', parameters: { type: 'object' } }], store: false })).json() as { output: { call_id: string }[] };
  expect(first.output[0]?.call_id).toBe('call_mock_1');
  const result = await (await post('responses', { model: 'mock-gpt', store: false, input: [...first.output, { type: 'function_call_output', call_id: first.output[0]!.call_id, output: 'fixture' }] })).json() as { status: string };
  expect(result.status).toBe('completed');
});
it('streams before completion over actual sockets, preserving arbitrary byte chunks', async () => {
  const { post, ledger } = await setup({ chunkSize: 100, delayMs: 30 });
  const before = performance.now();
  const response = await post('messages', { model: 'mock-claude', messages: [{ role: 'user', content: 'x' }], stream: true, max_tokens: 12 });
  const reader = response.body!.getReader();
  const first = await reader.read();
  const firstAt = performance.now();
  let data = Buffer.from(first.value!);
  while (true) {
    const v = await reader.read(); if (v.done) break;
    data = Buffer.concat([data, v.value]);
  }
  expect(firstAt - before).toBeLessThan(performance.now() - before - 100);
  expect(data.toString()).toContain('Mock answer 中文');
  expect(data.toString()).toContain('message_stop');
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(ledger.attempts[0]).toMatchObject({ status: 'success', completeness: 'complete', usage: { input: 11, output: 3 } });
  expect(ledger.attempts[0]!.firstContentMs!).toBeGreaterThan(ledger.attempts[0]!.ttfbMs!);
});
it('preserves deterministic upstream 400 without retries or private error messages', async () => {
  let calls = 0;
  const { post, ledger } = await setup({ scenario: 'binding', onRequest: () => calls++ });
  const response = await post('messages', { model: 'mock-claude', messages: [{}] });
  expect(response.status).toBe(400);
  const text = await response.text();
  expect(text).toContain('thinking_binding_mismatch'); expect(text).not.toContain('private-message-secret');
  expect(calls).toBe(1);
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(JSON.stringify(ledger.attempts)).not.toContain('private-message-secret');
});
it('reports 429 without retries and forwards retry-after', async () => {
  const { post } = await setup({ scenario: 'rate-limit' });
  const response = await post('responses', { model: 'mock-gpt', input: 'x' });
  expect(response.status).toBe(429); expect(response.headers.get('retry-after')).toBe('1');
});
it('handles timeout and client cancellation distinctly', async () => {
  const { post, ledger } = await setup({ scenario: 'timeout' }, c => { c.timeoutMs = 150; });
  expect((await post('responses', { model: 'mock-gpt', input: 'x' })).status).toBe(504);
  const controller = new AbortController();
  const pending = post('responses', { model: 'mock-gpt', input: 'x' }, controller.signal);
  setTimeout(() => controller.abort(), 50);
  await expect(pending).rejects.toThrow();
  await new Promise(resolve => setTimeout(resolve, 80));
  expect(ledger.attempts.map(a => a.status)).toEqual(['timeout', 'cancelled']);
});
it('keeps a long stream alive while chunks keep arriving, within the total cap', async () => {
  const { post, ledger } = await setup({ delayMs: 30 }, c => { c.timeoutMs = 150; });
  const text = await (await post('messages', { model: 'mock-claude', messages: [{}], stream: true })).text();
  expect(text).toContain('message_stop');
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(ledger.attempts[0]).toMatchObject({ status: 'success' });
  expect(ledger.attempts[0]!.durationMs).toBeGreaterThan(150);
  expect(Date.parse(ledger.attempts[0]!.createdAt!)).toBeGreaterThan(Date.now() - 60_000);
  const capped = await setup({ delayMs: 30 }, c => { c.timeoutMs = 150; c.maxDurationMs = 200; });
  try { await (await capped.post('messages', { model: 'mock-claude', messages: [{}], stream: true })).text(); } catch { /* cut off by the cap */ }
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(capped.ledger.attempts[0]).toMatchObject({ status: 'timeout' });
});
it('forwards every byte of a stream with an unreadable event, and still observes the rest', async () => {
  const { post, ledger } = await setup({ scenario: 'malformed' });
  const response = await post('messages', { model: 'mock-claude', messages: [{}], stream: true });
  const text = await response.text();
  expect(text).toContain('data: {not json');
  expect(text).toContain('message_stop');
  await new Promise(resolve => setTimeout(resolve, 20));
  // The unreadable event is skipped; the terminal event and usage are still observed.
  expect(ledger.attempts[0]).toMatchObject({ status: 'success', errorCode: 'stream_event_unreadable', completeness: 'complete' });
});
it('breaks the client stream when upstream ends inside an event', async () => {
  const { post, ledger } = await setup({ scenario: 'cut' });
  await expect((async () => (await post('messages', { model: 'mock-claude', messages: [{}], stream: true })).text())()).rejects.toThrow();
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(ledger.attempts[0]).toMatchObject({ status: 'failed', errorCode: 'upstream_stream_truncated' });
});
it('detects truncated SSE instead of recording success', async () => {
  const { post, ledger } = await setup({ scenario: 'truncated' });
  try { await (await post('messages', { model: 'mock-claude', messages: [{}], stream: true })).text(); } catch { /* socket truncation is expected */ }
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(ledger.attempts[0]).toMatchObject({ status: 'failed', errorCode: 'upstream_stream_truncated', completeness: 'partial' });
});
it('records missing usage as unknown and repeated terminals only once', async () => {
  const missing = await setup({ scenario: 'missing-usage' });
  await (await missing.post('responses', { model: 'mock-gpt', input: 'x', stream: true })).text();
  expect(missing.ledger.attempts[0]).toMatchObject({ completeness: 'unknown', usage: { input: null, output: null } });
  const duplicate = await setup({ scenario: 'duplicate' });
  await (await duplicate.post('responses', { model: 'mock-gpt', input: 'x', stream: true })).text();
  expect(duplicate.ledger.attempts).toHaveLength(1);
});
it('pins server-side Responses to the same caller, endpoint and deployment', async () => {
  const { post, config } = await setup({}, c => { c.models[1]!.stateful = true; });
  await (await post('responses', { model: 'mock-gpt', input: 'x', store: true })).text();
  expect((await post('responses', { model: 'mock-gpt', input: 'next', previous_response_id: 'resp_mock' })).status).toBe(200);
  config.models[1]!.deployment = 'changed';
  expect((await post('responses', { model: 'mock-gpt', input: 'next', previous_response_id: 'resp_mock' })).status).toBe(409);
});
it('keeps inference available when ledger writes fail', async () => {
  class FailedLedger extends MemoryLedger { async record() { throw new Error('DB unavailable'); } }
  const { post } = await setup({}, undefined, new FailedLedger());
  expect((await post('responses', { model: 'mock-gpt', input: 'x' })).status).toBe(200);
});
it('stores local credentials protected by the OS and reuses them', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigateway-secret-'));
  try {
    const first = await localSecret(directory);
    expect(await localSecret(directory)).toBe(first);
    if (process.platform === 'win32') expect(await readFile(join(directory, 'dev-token.dpapi'), 'utf8')).not.toContain(first);
  } finally { await rm(directory, { recursive: true }); }
});
it('enforces persistent real-call counters and locks concurrent gateway processes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigateway-budget-'));
  const previous = process.env.ALLOW_REAL_UPSTREAM;
  process.env.ALLOW_REAL_UPSTREAM = '1';
  try {
    await writeFile(join(directory, 'real-counts.json'), JSON.stringify({ total: 58, opus: 0, image: 0, reasoning: 0 }));
    const guard = await RealGuard.acquire(directory);
    try {
      await expect(RealGuard.acquire(directory)).rejects.toThrow();
      const model = (await loadConfig()).models[1]!;
      expect((await Promise.allSettled([1, 2, 3].map(() => guard.reserve(model, { max_output_tokens: 512, reasoning: { effort: 'none' } })))).filter(v => v.status === 'fulfilled')).toHaveLength(2);
      await expect(guard.reserve(model, { max_output_tokens: 513 })).rejects.toThrow('max_output_tokens=513 exceeds the local output cap of 512');
      await expect(guard.reserve(model, {})).rejects.toThrow('requires the request to set max_output_tokens');
    } finally { await guard.close(); }
    const reopened = await RealGuard.acquire(directory);
    try { await expect(reopened.reserve((await loadConfig()).models[1]!, { max_output_tokens: 1, reasoning: { effort: 'none' } })).rejects.toThrow('limit'); }
    finally { await reopened.close(); }
  } finally {
    if (previous === undefined) delete process.env.ALLOW_REAL_UPSTREAM; else process.env.ALLOW_REAL_UPSTREAM = previous;
    await rm(directory, { recursive: true });
  }
});
it('accepts requests without an output limit only when no local output cap is configured', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigateway-nocap-'));
  const previous = process.env.ALLOW_REAL_UPSTREAM;
  process.env.ALLOW_REAL_UPSTREAM = '1';
  try {
    await writeFile(join(directory, 'real-limits.json'), JSON.stringify({ total: null, opus: null, image: null, reasoning: null, maxOutput: null }));
    const guard = await RealGuard.acquire(directory);
    try {
      const model = (await loadConfig()).models[1]!;
      await expect(guard.reserve(model, {})).resolves.toBeUndefined();
      await expect(guard.reserve(model, { max_output_tokens: 128000 })).resolves.toBeUndefined();
      await expect(guard.reserve(model, { max_output_tokens: 0 })).rejects.toThrow('positive whole number');
    } finally { await guard.close(); }
  } finally {
    if (previous === undefined) delete process.env.ALLOW_REAL_UPSTREAM; else process.env.ALLOW_REAL_UPSTREAM = previous;
    await rm(directory, { recursive: true });
  }
});
it('protects Portal APIs and rejects hostile origins and Host headers', async () => {
  const { app, base } = await setup();
  const url = new URL(base);
  expect((await fetch(base + '/portal/api/status')).status).toBe(401);
  const allowed = await fetch(base + '/portal/api/status', { headers: { authorization: 'Bearer test-local-secret', origin: base } });
  expect(allowed.status).toBe(200);
  expect((await allowed.json()).models).toHaveLength(2);
  expect((await fetch(base + '/portal/api/status', { headers: { authorization: 'Bearer test-local-secret', origin: 'https://evil.example' } })).status).toBe(403);
  expect((await app.inject({ method: 'GET', url: '/portal/api/status', headers: { authorization: 'Bearer test-local-secret', host: `evil.example:${url.port}` } })).statusCode).toBe(403);
  // Percent-encoded paths route to the same handlers and must get the same Host and origin checks.
  expect((await app.inject({ method: 'GET', url: '/%70ortal/api/status', headers: { authorization: 'Bearer test-local-secret', host: `evil.example:${url.port}` } })).statusCode).toBe(403);
  expect((await app.inject({ method: 'POST', url: '/%70ortal/api/responses', headers: { authorization: 'Bearer test-local-secret', host: `127.0.0.1:${url.port}`, 'content-type': 'application/json' }, payload: JSON.stringify({ model: 'mock-gpt', input: 'x' }) })).statusCode).toBe(403);
  const body = JSON.stringify({ model: 'mock-gpt', input: 'x', stream: true });
  expect((await fetch(base + '/portal/api/responses', { method: 'POST', headers: { authorization: 'Bearer test-local-secret', 'content-type': 'application/json' }, body })).status).toBe(403);
  const response = await fetch(base + '/portal/api/responses', { method: 'POST', headers: { authorization: 'Bearer test-local-secret', 'content-type': 'application/json', origin: base }, body });
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('response.completed');
  expect((await fetch(base + '/v1/models', { headers: { authorization: 'Bearer test-local-secret', origin: base } })).status).toBe(403);
});
it('allows Portal quota edits only to the authenticated same-origin user and preserves usage', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigateway-portal-limits-'));
  closers.push(() => rm(directory, { recursive: true }));
  const previous = process.env.ALLOW_REAL_UPSTREAM;
  process.env.ALLOW_REAL_UPSTREAM = '1';
  try {
    const guard = await RealGuard.acquire(directory);
    const { base } = await setup({}, c => {
      c.mode = 'azure';
      c.tenantId = '00000000-0000-4000-8000-000000000001';
    }, new MemoryLedger(), guard);
    const status = await (await fetch(base + '/portal/api/status', { headers: { authorization: 'Bearer test-local-secret' } })).json();
    const current = status.quota.limits;
    const payload = JSON.stringify({ limits: { ...current, total: null }, confirmIncrease: false });
    const path = base + '/portal/api/quota';
    expect((await fetch(path, { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: payload })).status).toBe(401);
    expect((await fetch(path, { method: 'POST', headers: { authorization: 'Bearer test-local-secret', origin: 'https://evil.example', 'content-type': 'application/json' }, body: payload })).status).toBe(403);
    const needsConfirmation = await fetch(path, { method: 'POST', headers: { authorization: 'Bearer test-local-secret', origin: base, 'content-type': 'application/json' }, body: payload });
    expect(needsConfirmation.status).toBe(409);
    const saved = await fetch(path, { method: 'POST', headers: { authorization: 'Bearer test-local-secret', origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ limits: { ...current, total: null }, confirmIncrease: true }) });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ quota: { used: { total: 0 }, limits: { total: null } } });
  } finally {
    if (previous === undefined) delete process.env.ALLOW_REAL_UPSTREAM; else process.env.ALLOW_REAL_UPSTREAM = previous;
  }
});
it('protects upstream login actions and does not call a model or reserve quota', async () => {
  let upstreamCalls = 0;
  const mock = await startMock({ onRequest: () => { upstreamCalls++; } });
  closers.push(() => mock.close());
  const config = await loadConfig();
  config.models.forEach(m => { m.endpoint = `${mock.baseUrl}/v1/${m.protocol}`; });
  const azureConfig = { ...config, mode: 'azure' as const };
  const identity = new PortalUpstreamAuth(azureConfig, () => ({
    async authenticate(_scope, { abortSignal }) { abortSignal.throwIfAborted(); },
    async getToken() { return { token: 'private-upstream-token', expiresOnTimestamp: Date.now() + 120000 }; },
  }));
  const ledger = new MemoryLedger();
  const app = createGateway({ config, ledger, upstreamIdentity: identity, authenticator: devAuthenticator('test-local-secret') });
  await app.listen({ host: '127.0.0.1', port: 0 });
  closers.push(() => app.close());
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('Address missing');
  const base = `http://127.0.0.1:${address.port}`;
  const path = '/portal/api/upstream-identity/start';
  expect((await fetch(base + path, { method: 'POST', headers: { origin: base } })).status).toBe(401);
  expect((await fetch(base + path, { method: 'POST', headers: { authorization: 'Bearer test-local-secret', origin: 'https://evil.example' } })).status).toBe(403);
  const response = await fetch(base + path, { method: 'POST', headers: { authorization: 'Bearer test-local-secret', origin: base } });
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.text()).not.toContain('private-upstream-token');
  expect((await fetch(base + '/portal/api/upstream-identity')).status).toBe(401);
  expect(ledger.attempts).toHaveLength(0);
  expect(upstreamCalls).toBe(0);
});
it('counts implicit Responses reasoning conservatively when the reasoning quota is exhausted', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigateway-reasoning-'));
  const previous = process.env.ALLOW_REAL_UPSTREAM;
  process.env.ALLOW_REAL_UPSTREAM = '1';
  try {
    await writeFile(join(directory, 'real-counts.json'), JSON.stringify({ total: 7, opus: 1, image: 0, reasoning: 5 }));
    const guard = await RealGuard.acquire(directory);
    try {
      const model = (await loadConfig()).models[1]!;
      await expect(guard.reserve(model, { max_output_tokens: 32 })).rejects.toThrow('limit');
      await expect(guard.reserve(model, { max_output_tokens: 32, reasoning: { effort: 'none' } })).resolves.toBeUndefined();
    } finally { await guard.close(); }
  } finally {
    if (previous === undefined) delete process.env.ALLOW_REAL_UPSTREAM; else process.env.ALLOW_REAL_UPSTREAM = previous;
    await rm(directory, { recursive: true });
  }
});
it('stops gracefully on an authenticated local shutdown request only', async () => {
  const config = await loadConfig();
  let stopped = 0;
  const app = createGateway({ config, ledger: new MemoryLedger(), authenticator: devAuthenticator('test-local-secret'), clientKey: 'aigw-client-key', onShutdown: () => { stopped++; } });
  closers.push(() => app.close());
  const host = `127.0.0.1:${config.port}`;
  expect((await app.inject({ method: 'POST', url: '/admin/shutdown', headers: { host } })).statusCode).toBe(401);
  expect((await app.inject({ method: 'POST', url: '/admin/shutdown', headers: { host, authorization: 'Bearer aigw-client-key' } })).statusCode).toBe(401);
  expect((await app.inject({ method: 'POST', url: '/admin/shutdown', headers: { host, authorization: 'Bearer test-local-secret', origin: 'http://evil.example' } })).statusCode).toBe(403);
  expect((await app.inject({ method: 'POST', url: '/admin/shutdown', headers: { host, authorization: 'Bearer test-local-secret' } })).statusCode).toBe(202);
  await new Promise(resolve => setImmediate(resolve));
  expect(stopped).toBe(1);
});
