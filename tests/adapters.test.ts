import { afterEach, describe, expect, it } from 'vitest';
import { createGateway, devAuthenticator } from '../src/gateway.ts';
import { loadConfig } from '../src/config.ts';
import { startMock } from '../src/testkit/mock.ts';
import { AdapterRegistry, type ProviderAdapter } from '../src/adapters/index.ts';
import type { Attempt, Ledger } from '../src/db/ledger.ts';

class MemoryLedger implements Ledger {
  attempts: Attempt[] = [];
  async record(a: Attempt) { this.attempts.push(a); }
  async list() { return []; }
  async bind() {}
  async affinity() { return undefined; }
  async close() {}
}
const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of closers.splice(0).reverse()) await c(); });

describe('provider adapters', () => {
  it('routes a model to its provider adapter, which owns the target URL, headers and 401 handling', async () => {
    const seen: { path: string; headers: Record<string, unknown> }[] = [];
    const mock = await startMock({ onRequest: (path, _body, headers) => seen.push({ path, headers }) });
    closers.push(() => mock.close());
    const config = await loadConfig();
    const rejected: string[] = [];
    const fake: ProviderAdapter = {
      id: 'fake-cloud', protocols: ['responses'],
      async target(model, attempt) {
        return { url: `${mock.baseUrl}/v1/responses`, headers: { 'content-type': 'application/json', accept: attempt.stream ? 'text/event-stream' : 'application/json', 'x-fake-key': 'from-vault' }, credential: 'k1' };
      },
      rejected(model, target) { rejected.push(`${model.id}:${target.credential}`); },
    };
    config.models = [{ ...config.models[1]!, id: 'fake-gpt', provider: 'fake-cloud', endpoint: 'https://unused.example/v1/responses' }];
    const ledger = new MemoryLedger();
    const app = createGateway({ config, ledger, adapters: [fake], authenticator: devAuthenticator('k') });
    closers.push(() => app.close());
    const r = await app.inject({ method: 'POST', url: '/v1/responses', headers: { authorization: 'Bearer k', host: `127.0.0.1:${config.port}` }, payload: { model: 'fake-gpt', input: 'x' } });
    expect(r.statusCode).toBe(200);
    expect(seen[0]?.headers['x-fake-key']).toBe('from-vault');
    expect(seen[0]?.headers.authorization).toBeUndefined();
    expect(rejected).toEqual([]);
  });
  it('refuses to start with a model whose provider has no adapter or lacks its protocol', async () => {
    const config = await loadConfig();
    const base = { config, ledger: new MemoryLedger(), authenticator: devAuthenticator('k') };
    config.models = [{ ...config.models[0]!, provider: 'nowhere' }];
    expect(() => createGateway(base)).toThrow('has no adapter');
    const only: ProviderAdapter = { id: 'resp-only', protocols: ['responses'], async target() { return { url: 'https://x', headers: {} }; } };
    config.models = [{ ...config.models[0]!, provider: 'resp-only' }];
    expect(() => createGateway({ ...base, adapters: [only] })).toThrow('does not support the messages protocol');
    expect(() => new AdapterRegistry([only, only])).toThrow('Duplicate');
  });
  it('defaults existing configurations to the Foundry provider', async () => {
    const config = await loadConfig();
    expect(config.models.every(m => m.provider === 'foundry')).toBe(true);
  });
});
