import { expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { PortalUpstreamAuth, upstreamAuth, type PortalCredential } from '../src/upstream-auth.ts';

it('caches Entra tokens in memory and refreshes before expiration', async () => {
  const config = await loadConfig();
  config.mode = 'azure';
  let calls = 0;
  const token = { token: 'opaque-credential', expiresOnTimestamp: Date.now() + 120000 };
  const auth = upstreamAuth(config, { async getToken() { calls++; return token; } });
  await auth(config.models[0]!, new AbortController().signal);
  await auth(config.models[0]!, new AbortController().signal);
  expect(calls).toBe(1);
  token.expiresOnTimestamp = Date.now() + 30000;
  await auth(config.models[0]!, new AbortController().signal);
  expect(calls).toBe(2);
});

it('opens an interactive browser login only on request, then silently reuses and renews the token', async () => {
  const config = await loadConfig(); config.mode = 'azure';
  let logins = 0, tokenCalls = 0;
  const first = { token: 'private-access-token', expiresOnTimestamp: Date.now() + 120000 };
  const renewed = { token: 'renewed-private-token', expiresOnTimestamp: Date.now() + 120000 };
  const credential: PortalCredential = {
    async authenticate(scope, { abortSignal }) { logins++; abortSignal.throwIfAborted(); expect(scope).toBe(config.models[0]!.scope); },
    async getToken(_scope, { abortSignal }) { abortSignal.throwIfAborted(); tokenCalls++; return tokenCalls <= 2 ? first : renewed; },
  };
  const identity = new PortalUpstreamAuth(config, () => credential);
  expect(identity.status()).toMatchObject({ state: 'cli', source: 'azure-cli' });
  expect(logins).toBe(0);
  identity.start();
  expect(identity.status()).toMatchObject({ state: 'pending', message: expect.stringContaining('系统默认浏览器') });
  expect(identity.status()).not.toHaveProperty('code');
  await vi.waitFor(() => expect(identity.status()).toEqual({ state: 'connected', source: 'portal' }));
  expect(logins).toBe(1);
  expect(JSON.stringify(identity.status())).not.toContain('private-access-token');
  expect(await identity.authorize(config.models[0]!, new AbortController().signal)).toBe('Bearer private-access-token');
  expect(await identity.authorize(config.models[0]!, new AbortController().signal)).toBe('Bearer private-access-token');
  expect(tokenCalls).toBe(2);
  first.expiresOnTimestamp = Date.now() + 30000;
  expect(await identity.authorize(config.models[0]!, new AbortController().signal)).toBe('Bearer renewed-private-token');
  expect(tokenCalls).toBe(3);
  identity.disconnect();
  expect(identity.status()).toEqual({ state: 'disconnected', source: 'none' });
  await expect(identity.authorize(config.models[0]!, new AbortController().signal)).rejects.toThrow('disconnected');
});

it('cancels the browser authorization request without accepting a late result', async () => {
  const config = await loadConfig(); config.mode = 'azure';
  let seenSignal: AbortSignal | undefined;
  const credential: PortalCredential = {
    async authenticate(_scope, { abortSignal }) {
      seenSignal = abortSignal;
      await new Promise<void>((_resolve, reject) => {
        abortSignal.addEventListener('abort', () => reject(new Error('authentication aborted')), { once: true });
      });
    },
    async getToken() { return { token: 'late-token', expiresOnTimestamp: Date.now() + 120000 }; },
  };
  const identity = new PortalUpstreamAuth(config, () => credential);
  identity.start();
  await vi.waitFor(() => expect(seenSignal).toBeDefined());
  identity.cancel();
  await vi.waitFor(() => expect(identity.status()).toEqual({ state: 'cli', source: 'azure-cli' }));
  expect(seenSignal?.aborted).toBe(true);
});

it('times out a browser login that never returns and releases the pending slot', async () => {
  const config = await loadConfig(); config.mode = 'azure';
  vi.useFakeTimers();
  try {
    let seenSignal: AbortSignal | undefined;
    const credential: PortalCredential = {
      async authenticate(_scope, { abortSignal }) {
        seenSignal = abortSignal;
        await new Promise<void>((_resolve, reject) => {
          abortSignal.addEventListener('abort', () => reject(new Error('authentication aborted')), { once: true });
        });
      },
      async getToken() { return null; },
    };
    const identity = new PortalUpstreamAuth(config, () => credential);
    identity.start();
    vi.advanceTimersByTime(10 * 60 * 1000);
    await Promise.resolve();
    expect(identity.status()).toMatchObject({ state: 'failed', source: 'portal' });
    expect(seenSignal?.aborted).toBe(true);
    expect(() => identity.start()).not.toThrow();
    identity.cancel();
  } finally { vi.useRealTimers(); }
});

it('reports only a safe Entra error code and never exposes raw authentication diagnostics', async () => {
  const config = await loadConfig(); config.mode = 'azure';
  const credential: PortalCredential = {
    async authenticate() { throw Object.assign(new Error('private-user-detail AADSTS123456'), { errorCode: 'unauthorized_client' }); },
    async getToken() { return null; },
  };
  const identity = new PortalUpstreamAuth(config, () => credential);
  identity.start();
  await vi.waitFor(() => expect(identity.status().state).toBe('failed'));
  expect(identity.status().message).toContain('AADSTS123456');
  expect(JSON.stringify(identity.status())).not.toContain('private-user-detail');
});

it('blocks repeat requests after Foundry rejects a Portal token until the user signs in again', async () => {
  const config = await loadConfig(); config.mode = 'azure';
  let logins = 0, token = 'first-token';
  const credential: PortalCredential = {
    async authenticate() { logins++; },
    async getToken() { return { token, expiresOnTimestamp: Date.now() + 120000 }; },
  };
  const identity = new PortalUpstreamAuth(config, () => credential);
  identity.start();
  await vi.waitFor(() => expect(identity.status().state).toBe('connected'));
  const authorization = await identity.authorize(config.models[0]!, new AbortController().signal);
  identity.upstreamRejected(authorization);
  expect(identity.status()).toMatchObject({ state: 'failed', source: 'portal' });
  await expect(identity.authorize(config.models[0]!, new AbortController().signal)).rejects.toMatchObject({ code: 'upstream_token_rejected' });
  token = 'second-token';
  identity.start();
  await vi.waitFor(() => expect(identity.status()).toEqual({ state: 'connected', source: 'portal' }));
  expect(logins).toBe(2);
  expect(await identity.authorize(config.models[0]!, new AbortController().signal)).toBe('Bearer second-token');
});

it('surfaces credential failure without exposing the underlying diagnostic', async () => {
  const config = await loadConfig(); config.mode = 'azure';
  const auth = upstreamAuth(config, { async getToken() { throw new Error('sensitive-token-sentinel'); } });
  await expect(auth(config.models[0]!, new AbortController().signal)).rejects.toThrow('上游令牌');
  await expect(auth(config.models[0]!, new AbortController().signal)).rejects.not.toThrow('sensitive-token-sentinel');
});
