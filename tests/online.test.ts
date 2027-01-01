import { afterEach, describe, expect, it } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { startMock } from '../src/testkit/mock.ts';
import { loadConfig } from '../src/config.ts';
import { migrate, openDatabase, SqlLedger } from '../src/db/ledger.ts';
import { JwksCache } from '../src/auth/jwks.ts';
import { createOnlineGateway, onlineConfigSchema, type OnlineConfig } from '../src/online-app.ts';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of closers.splice(0).reverse()) await c(); });

const key = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = { ...key.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'ES256' };
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
function appToken(over: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64({ alg: 'ES256', kid: 'k1', typ: 'JWT' });
  const p = b64({ iss: 'https://auth.chat.example', aud: 'aigw', sub: 'user-1', iat: now, exp: now + 600, ...over });
  return `${h}.${p}.${sign('sha256', Buffer.from(`${h}.${p}`), { key: key.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}
const ORIGIN = 'https://aigw.example.com';
const principal = (roles: string[], oid = 'admin-oid') => Buffer.from(JSON.stringify({
  auth_typ: 'aad', claims: [...roles.map(r => ({ typ: 'roles', val: r })), { typ: 'http://schemas.microsoft.com/identity/claims/objectidentifier', val: oid }],
})).toString('base64');

async function setup(over: Partial<OnlineConfig> = {}, clock?: () => number) {
  const upstream: { headers: Record<string, unknown>; body: Record<string, unknown> }[] = [];
  const mock = await startMock({ onRequest: (_p, body, headers) => upstream.push({ headers, body }) });
  closers.push(() => mock.close());
  const local = await loadConfig();
  const online = onlineConfigSchema.parse({
    publicOrigin: ORIGIN,
    identity: { inferenceClientId: '00000000-0000-0000-0000-000000000001' },
    databaseUrl: 'postgresql://aigw-ledger@db.example:5432/aigw?sslmode=require',
    issuers: [{ kind: 'app', appId: 'chat-app', issuer: 'https://auth.chat.example', jwksUri: 'https://auth.chat.example/jwks', audience: 'aigw' }],
    models: local.models.map(m => ({ ...m, endpoint: `${mock.baseUrl}/v1/${m.protocol}` })),
    ...over,
  });
  const db = await openDatabase();
  closers.push(() => db.close().catch(() => {}));
  await migrate(db);
  const ledger = new SqlLedger(db);
  const scopes: string[] = [];
  const credential = { async getToken(scope: string) { scopes.push(scope); return { token: 'mi-token', expiresOnTimestamp: Date.now() + 3600_000 }; } };
  const jwks = new JwksCache({ fetcher: (async () => new Response(JSON.stringify({ keys: [jwk] }))) as unknown as typeof fetch });
  const { app, policy, settings } = await createOnlineGateway(online, { db, ledger, credential, jwks, allowLocalUpstream: true, ...(clock ? { now: clock } : {}) });
  closers.push(() => app.close());
  const call = (method: 'GET' | 'POST', url: string, headers: Record<string, string> = {}, payload?: unknown) =>
    app.inject({ method, url, headers: { host: 'aigw.example.com', ...headers }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  return { app, ledger, db, upstream, scopes, call, policy, settings, online, credential, jwks };
}

describe('online Gateway', () => {
  it('serves app-token callers through the managed identity and records them in the ledger', async () => {
    const { call, upstream, scopes, ledger } = await setup();
    const auth = { authorization: `Bearer ${appToken()}` };
    const json = await call('POST', '/v1/responses', auth, { model: 'mock-gpt', input: 'hi' });
    expect(json.statusCode).toBe(200);
    const stream = await call('POST', '/v1/messages', auth, { model: 'mock-claude', messages: [{ role: 'user', content: 'hi' }], stream: true });
    expect(stream.statusCode).toBe(200);
    expect(stream.body).toContain('message_stop');
    expect(upstream.map(u => u.headers.authorization)).toEqual(['Bearer mi-token', 'Bearer mi-token']);
    expect(scopes).toEqual(['https://ai.azure.com/.default']);
    await new Promise(r => setTimeout(r, 50));
    const rows = await ledger.list('chat-app:user-1');
    expect(rows.map(r => r.status).sort()).toEqual(['success', 'success']);
    expect((await call('GET', '/v1/models', auth)).json().data).toHaveLength(2);
  });

  it('rejects missing, invalid and browser-origin API calls', async () => {
    const { call } = await setup();
    expect((await call('POST', '/v1/responses', {}, { model: 'mock-gpt', input: 'x' })).statusCode).toBe(401);
    expect((await call('POST', '/v1/responses', { authorization: 'Bearer local-key' }, { model: 'mock-gpt', input: 'x' })).statusCode).toBe(401);
    expect((await call('POST', '/v1/responses', { authorization: `Bearer ${appToken({ aud: 'other' })}` }, { model: 'mock-gpt', input: 'x' })).statusCode).toBe(401);
    expect((await call('POST', '/v1/responses', { authorization: `Bearer ${appToken()}`, origin: 'https://evil.example' }, { model: 'mock-gpt', input: 'x' })).statusCode).toBe(403);
  });

  it('answers probes without credentials and reports an unavailable database as not ready', async () => {
    const { call, db } = await setup();
    expect((await call('GET', '/healthz')).json()).toEqual({ status: 'ok' });
    // After sign-in the platform may send the browser to the site root: it leads to the Portal.
    for (const path of ['/', '/portal']) {
      const r = await call('GET', path);
      expect([r.statusCode, r.headers.location]).toEqual([302, '/portal/']);
    }
    expect((await call('GET', '/readyz')).statusCode).toBe(200);
    await db.close();
    expect((await call('GET', '/readyz')).statusCode).toBe(503);
  });

  it('does not expose local-only routes', async () => {
    const { call } = await setup();
    const admin = { 'x-ms-client-principal': principal(['Gateway.Admin']), 'x-ms-client-principal-idp': 'aad', origin: ORIGIN };
    for (const [method, url] of [['POST', '/portal/api/upstream-identity/start'], ['GET', '/portal/api/clients'], ['POST', '/portal/api/capture/settings'],
      ['POST', '/portal/api/ledger/backup'], ['POST', '/portal/api/benchmarks'], ['POST', '/admin/shutdown'], ['GET', '/health'], ['GET', '/admin/requests']] as const)
      expect((await call(method, url, admin, method === 'POST' ? {} : undefined)).statusCode, `${method} ${url}`).toBe(404);
  });

  it('admits Portal administrators from the built-in authentication only, with the admin role and exact origin', async () => {
    const { call } = await setup();
    const signedIn = (roles: string[]) => ({ 'x-ms-client-principal': principal(roles), 'x-ms-client-principal-idp': 'aad' });
    expect((await call('GET', '/portal/api/status', signedIn(['Gateway.Admin']))).statusCode).toBe(200);
    expect((await call('GET', '/portal/api/status')).statusCode).toBe(401);
    expect((await call('GET', '/portal/api/status', { 'x-ms-client-principal': principal(['Gateway.Admin']) })).statusCode).toBe(401);
    expect((await call('GET', '/portal/api/status', signedIn(['Reader']))).statusCode).toBe(403);
    expect((await call('GET', '/portal/api/status', { ...signedIn(['Gateway.Admin']), host: 'evil.example' })).statusCode).toBe(403);
    // An app token does not open the Portal.
    expect((await call('GET', '/portal/api/status', { authorization: `Bearer ${appToken()}` })).statusCode).toBe(401);
  });

  it('can run with the Portal disabled and in a production environment', async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const { call } = await setup({ portal: { enabled: false, adminRole: 'Gateway.Admin', adminObjectIds: [] } });
      expect((await call('GET', '/portal/api/status', { 'x-ms-client-principal': principal(['Gateway.Admin']), 'x-ms-client-principal-idp': 'aad' })).statusCode).toBe(404);
      expect((await call('GET', '/healthz')).statusCode).toBe(200);
    } finally { process.env.NODE_ENV = previous; }
  });

  it('refuses configurations with a password in the database URL or plain-http origin', () => {
    const base = { publicOrigin: ORIGIN, identity: { inferenceClientId: '00000000-0000-0000-0000-000000000001' }, databaseUrl: 'postgresql://role@h/db', issuers: [{ kind: 'app', appId: 'a', issuer: 'https://x', jwksUri: 'https://x/j', audience: 'aigw' }], models: [] };
    expect(() => onlineConfigSchema.parse({ ...base, databaseUrl: 'postgresql://role:secret@h/db' })).toThrow('no password');
    expect(() => onlineConfigSchema.parse({ ...base, publicOrigin: 'http://aigw.example.com' })).toThrow();
  });

  describe('per-app limits', () => {
    const issuer = (extra: Record<string, unknown>) => [{ kind: 'app' as const, appId: 'chat-app', issuer: 'https://auth.chat.example', jwksUri: 'https://auth.chat.example/jwks', audience: 'aigw', maxTokenLifetimeSeconds: 900, algorithms: ['ES256' as const], limits: {}, ...extra }];
    const ask = (call: Awaited<ReturnType<typeof setup>>['call'], sub = 'user-1', model = 'mock-gpt') =>
      call('POST', '/v1/responses', { authorization: `Bearer ${appToken({ sub })}` }, { model, input: 'x' });

    it('refuses models outside the app allow-list before calling upstream', async () => {
      const { call, upstream } = await setup({ issuers: issuer({ allowedModels: ['mock-gpt'] }) });
      expect((await ask(call, 'user-1', 'mock-gpt')).statusCode).toBe(200);
      const denied = await call('POST', '/v1/messages', { authorization: `Bearer ${appToken()}` }, { model: 'mock-claude', messages: [{ role: 'user', content: 'x' }] });
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error.type).toBe('model_not_allowed');
      expect(upstream).toHaveLength(1);
    });

    it('rate-limits each user with retry-after, without affecting other users', async () => {
      let now = Date.parse('2027-01-01T10:00:00Z');
      const { call } = await setup({ issuers: issuer({ limits: { userRequestsPerMinute: 2 } }) }, () => now);
      expect((await ask(call)).statusCode).toBe(200);
      expect((await ask(call)).statusCode).toBe(200);
      const limited = await ask(call);
      expect(limited.statusCode).toBe(429);
      expect(limited.json().error.type).toBe('rate_limited');
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect((await ask(call, 'user-2')).statusCode).toBe(200);
      now += 31_000;
      expect((await ask(call)).statusCode).toBe(200);
    });

    it('enforces daily token budgets from shared counters, resetting at midnight UTC', async () => {
      let now = Date.parse('2027-01-01T23:00:00Z');
      const { call, db, policy } = await setup({ issuers: issuer({ limits: { userDailyTokens: 10, dailyTokens: 100 } }) }, () => now);
      expect((await ask(call)).statusCode).toBe(200);
      await new Promise(r => setTimeout(r, 50));
      const over = await ask(call);
      expect(over.statusCode).toBe(429);
      expect(over.json().error.type).toBe('daily_budget_exhausted');
      expect(Number(over.headers['retry-after'])).toBe(3600);
      expect((await ask(call, 'user-2')).statusCode).toBe(200);
      await new Promise(r => setTimeout(r, 50));
      // bigint comes back as a string from pg and a number from PGlite.
      const rows = (await db.query("SELECT subject, requests, tokens FROM usage_counters WHERE app_id = 'chat-app' ORDER BY subject")).rows.map(r => ({ ...r, tokens: Number(r.tokens) }));
      expect(rows).toEqual([{ subject: '', requests: 2, tokens: 28 }, { subject: 'user-1', requests: 1, tokens: 14 }, { subject: 'user-2', requests: 1, tokens: 14 }]);
      expect(await policy.today()).toEqual([{ appId: 'chat-app', requests: 2, tokens: 28, costUsd: 0, users: 2 }]);
      now += 3600_000;
      expect((await ask(call)).statusCode).toBe(200);
    });
  });

  describe('online Portal', () => {
    const admin = { 'x-ms-client-principal': principal(['Gateway.Admin']), 'x-ms-client-principal-idp': 'aad' };
    const two = [
      { kind: 'app' as const, appId: 'chat-app', issuer: 'https://auth.chat.example', jwksUri: 'https://auth.chat.example/jwks', audience: 'aigw', maxTokenLifetimeSeconds: 900, algorithms: ['ES256' as const], limits: { userDailyTokens: 1000 } },
      { kind: 'app' as const, appId: 'notes-app', label: 'Notes', issuer: 'https://auth.notes.example', jwksUri: 'https://auth.notes.example/jwks', audience: 'aigw', maxTokenLifetimeSeconds: 900, algorithms: ['ES256' as const], limits: {}, allowedModels: ['mock-gpt'] },
    ];

    it('reports an online, read-only status for administrators', async () => {
      const { call } = await setup();
      const s = (await call('GET', '/portal/api/status', admin)).json();
      expect(s).toMatchObject({ online: true, auth: 'entra', database: 'postgresql', quota: null, features: { online: true } });
      expect(s.upstreamIdentity).toBeUndefined();
      expect(s.models).toHaveLength(2);
    });

    it('shows administrators every caller, filterable by app, while a caller only sees itself', async () => {
      const { call } = await setup({ issuers: two });
      const notesToken = (() => {
        const now = Math.floor(Date.now() / 1000);
        const h = b64({ alg: 'ES256', kid: 'k1', typ: 'JWT' });
        const p = b64({ iss: 'https://auth.notes.example', aud: 'aigw', sub: 'n-1', iat: now, exp: now + 600 });
        return `${h}.${p}.${sign('sha256', Buffer.from(`${h}.${p}`), { key: key.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
      })();
      expect((await call('POST', '/v1/responses', { authorization: `Bearer ${appToken()}` }, { model: 'mock-gpt', input: 'x' })).statusCode).toBe(200);
      expect((await call('POST', '/v1/responses', { authorization: `Bearer ${notesToken}` }, { model: 'mock-gpt', input: 'x' })).statusCode).toBe(200);
      await new Promise(r => setTimeout(r, 80));
      const all = (await call('GET', '/portal/api/requests', admin)).json();
      expect(all.total).toBe(2);
      expect(all.data.map((r: { caller: string }) => r.caller).sort()).toEqual(['chat-app:user-1', 'notes-app:n-1']);
      const notes = (await call('GET', '/portal/api/requests?app=notes-app', admin)).json();
      expect(notes.data.map((r: { caller: string }) => r.caller)).toEqual(['notes-app:n-1']);
      expect((await call('GET', '/portal/api/requests?app=Bad%20App', admin)).statusCode).toBe(400);
      const csv = await call('GET', '/portal/api/requests.csv?app=chat-app', admin);
      expect(csv.statusCode).toBe(200);
      expect(csv.body).not.toContain('notes-app');
      // The apps view: configuration plus today's usage.
      const apps = (await call('GET', '/portal/api/apps', admin)).json().apps;
      expect(apps.map((a: { appId: string }) => a.appId)).toEqual(['chat-app', 'notes-app']);
      expect(apps[1]).toMatchObject({ label: 'Notes', allowedModels: ['mock-gpt'], kind: 'app' });
      expect(apps[0].limits).toEqual({ userDailyTokens: 1000 });
      expect(apps[0].today.requests).toBe(1);
      // App callers cannot open Portal APIs.
      expect((await call('GET', '/portal/api/apps', { authorization: `Bearer ${appToken()}` })).statusCode).toBe(401);
    });

    it('reserves the "admin" app ID for Portal administrators', () => {
      expect(() => onlineConfigSchema.parse({
        publicOrigin: ORIGIN, identity: { inferenceClientId: '00000000-0000-0000-0000-000000000001' }, databaseUrl: 'postgresql://role@h/db',
        issuers: [{ kind: 'app', appId: 'admin', issuer: 'https://x', jwksUri: 'https://x/j', audience: 'aigw' }], models: [],
      })).toThrow('reserved');
    });
  });

  it('keeps config/gateway.online.example.json valid once the deployment adds the derived fields', async () => {
    const { readFile } = await import('node:fs/promises');
    const settings = JSON.parse(await readFile('config/gateway.online.example.json', 'utf8')) as Record<string, unknown>;
    // What infra/main.bicep adds: public origin, identities and the passwordless database URL.
    const config = onlineConfigSchema.parse({ ...settings, publicOrigin: ORIGIN, port: 8080,
      identity: { inferenceClientId: '00000000-0000-0000-0000-000000000001', ledgerClientId: '00000000-0000-0000-0000-000000000002' },
      databaseUrl: 'postgresql://aigw-id-runtime@aigw-pg.postgres.database.azure.com:5432/aigw?sslmode=require' });
    expect(config.issuers.map(i => i.kind)).toEqual(['app', 'entra']);
    const { gatewayConfig } = await import('../src/online-app.ts');
    expect(gatewayConfig(config).models.map(m => m.provider)).toEqual(['foundry', 'foundry']);
  });

  describe('cross-tenant Foundry (workload identity federation)', () => {
    const FOUNDRY_TENANT = '22222222-0000-0000-0000-000000000000';
    const APP = '33333333-0000-0000-0000-000000000000';

    it('routes "connection" models through the federated credential, asserting with the managed identity', async () => {
      const upstream: Record<string, unknown>[] = [];
      const mock = await startMock({ onRequest: (_p, _b, headers) => upstream.push(headers) });
      closers.push(() => mock.close());
      const local = await loadConfig();
      const online = onlineConfigSchema.parse({
        publicOrigin: ORIGIN,
        identity: { inferenceClientId: '00000000-0000-0000-0000-000000000001', federated: { corp: { tenantId: FOUNDRY_TENANT, clientId: APP } } },
        databaseUrl: 'postgresql://aigw-ledger@db.example:5432/aigw?sslmode=require',
        issuers: [{ kind: 'app', appId: 'chat-app', issuer: 'https://auth.chat.example', jwksUri: 'https://auth.chat.example/jwks', audience: 'aigw' }],
        models: [
          { ...local.models[0]!, id: 'corp-claude', connection: 'corp', endpoint: `${mock.baseUrl}/v1/messages` },
          { ...local.models[1]!, id: 'home-gpt', endpoint: `${mock.baseUrl}/v1/responses` },
        ],
      });
      const db = await openDatabase();
      closers.push(() => db.close().catch(() => {}));
      await migrate(db);
      const miScopes: string[] = [];
      const credential = { async getToken(scope: string) { miScopes.push(scope); return { token: `mi:${scope}`, expiresOnTimestamp: Date.now() + 3600_000 }; } };
      const built: { tenantId: string; clientId: string; assertions: string[] }[] = [];
      const federatedCredential = (tenantId: string, clientId: string, assertion: (scope: string) => Promise<string>) => {
        const entry = { tenantId, clientId, assertions: [] as string[] };
        built.push(entry);
        return { async getToken(scope: string) { entry.assertions.push(await assertion('api://AzureADTokenExchange/.default')); return { token: `fed:${scope}`, expiresOnTimestamp: Date.now() + 3600_000 }; } };
      };
      const jwks = new JwksCache({ fetcher: (async () => new Response(JSON.stringify({ keys: [jwk] }))) as unknown as typeof fetch });
      const { app } = await createOnlineGateway(online, { db, ledger: new SqlLedger(db), credential, jwks, federatedCredential, allowLocalUpstream: true });
      closers.push(() => app.close());
      const call = (payload: unknown, path: string) => app.inject({ method: 'POST', url: path, headers: { host: 'aigw.example.com', authorization: `Bearer ${appToken()}` }, payload: payload as Record<string, unknown> });
      expect((await call({ model: 'corp-claude', messages: [{ role: 'user', content: 'x' }] }, '/v1/messages')).statusCode).toBe(200);
      expect((await call({ model: 'home-gpt', input: 'x' }, '/v1/responses')).statusCode).toBe(200);
      expect(upstream.map(h => h.authorization)).toEqual(['Bearer fed:https://ai.azure.com/.default', 'Bearer mi:https://ai.azure.com/.default']);
      expect(built).toEqual([{ tenantId: FOUNDRY_TENANT, clientId: APP, assertions: ['mi:api://AzureADTokenExchange/.default'] }]);
      expect(miScopes.sort()).toEqual(['api://AzureADTokenExchange/.default', 'https://ai.azure.com/.default']);
    });

    it('refuses a model whose connection has no federated upstream', async () => {
      const local = await loadConfig();
      const online = onlineConfigSchema.parse({
        publicOrigin: ORIGIN, identity: { inferenceClientId: '00000000-0000-0000-0000-000000000001' },
        databaseUrl: 'postgresql://r@h/db',
        issuers: [{ kind: 'app', appId: 'a', issuer: 'https://x', jwksUri: 'https://x/j', audience: 'aigw' }],
        models: [{ ...local.models[0]!, connection: 'corp', endpoint: 'https://x.services.ai.azure.com/anthropic/v1/messages' }],
      });
      const db = await openDatabase();
      closers.push(() => db.close().catch(() => {}));
      await migrate(db);
      await expect(createOnlineGateway(online, { db, ledger: new SqlLedger(db), credential: { async getToken() { return null; } } })).rejects.toThrow('does not exist');
    });

    it('exchanges the managed identity assertion at the resource tenant with the real ClientAssertionCredential', async () => {
      const { federatedCredential, TOKEN_EXCHANGE_SCOPE } = await import('../src/online-app.ts');
      const requests: { url: string; body: URLSearchParams }[] = [];
      const meta = { token_endpoint: `https://login.microsoftonline.com/${FOUNDRY_TENANT}/oauth2/v2.0/token`, issuer: `https://login.microsoftonline.com/${FOUNDRY_TENANT}/v2.0`, authorization_endpoint: `https://login.microsoftonline.com/${FOUNDRY_TENANT}/oauth2/v2.0/authorize`, jwks_uri: `https://login.microsoftonline.com/${FOUNDRY_TENANT}/discovery/v2.0/keys` };
      // Entra answered in-process through the credential's own HTTP client: nothing leaves the test.
      const headers = (h: Record<string, string>) => {
        const m = new Map(Object.entries(h));
        return { get: (n: string) => m.get(n.toLowerCase()), has: (n: string) => m.has(n.toLowerCase()), set: (n: string, v: string | number | boolean) => { m.set(n.toLowerCase(), String(v)); }, delete: (n: string) => { m.delete(n.toLowerCase()); }, toJSON: () => Object.fromEntries(m), [Symbol.iterator]: () => m.entries() };
      };
      const httpClient = {
        async sendRequest(request: { url: string; method: string; body?: unknown }) {
          const json = (v: unknown) => ({ request, status: 200, headers: headers({ 'content-type': 'application/json' }), bodyAsText: JSON.stringify(v) });
          if (request.url.includes('openid-configuration')) return json(meta);
          if (request.url.includes('discovery/instance')) return json({ tenant_discovery_endpoint: `https://login.microsoftonline.com/${FOUNDRY_TENANT}/v2.0/.well-known/openid-configuration`, metadata: [{ preferred_network: 'login.microsoftonline.com', preferred_cache: 'login.windows.net', aliases: ['login.microsoftonline.com', 'login.windows.net'] }] });
          if (request.url.includes('/oauth2/v2.0/token')) {
            requests.push({ url: request.url, body: new URLSearchParams(String(request.body)) });
            return json({ token_type: 'Bearer', access_token: 'foundry-token', expires_in: 3600, ext_expires_in: 3600 });
          }
          throw new Error(`Unexpected request in test: ${request.method} ${request.url}`);
        },
      };
      const scopes: string[] = [];
      const credential = federatedCredential(FOUNDRY_TENANT, APP, async scope => { scopes.push(scope); return 'mi-assertion'; }, { httpClient } as never);
      const token = await credential.getToken('https://ai.azure.com/.default');
      expect(token?.token).toBe('foundry-token');
      // The assertion may be fetched more than once; always for the token exchange audience.
      expect(scopes.length).toBeGreaterThan(0);
      expect(new Set(scopes)).toEqual(new Set([TOKEN_EXCHANGE_SCOPE]));
      const exchange = requests.find(r => r.body.get('client_assertion'));
      expect(exchange?.url).toContain(FOUNDRY_TENANT);
      expect(exchange?.body.get('client_id')).toBe(APP);
      expect(exchange?.body.get('client_assertion')).toBe('mi-assertion');
      expect(exchange?.body.get('client_assertion_type')).toBe('urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
      expect(exchange?.body.get('scope')).toContain('https://ai.azure.com/.default');
    });
  });

  describe('settings edited while running', () => {
    it('serves a newly added model and drops a removed app immediately', async () => {
      const { call, settings } = await setup();
      const auth = { authorization: `Bearer ${appToken()}` };
      const snap = settings.snapshot();
      await settings.update('models', [...snap.models, { ...snap.models[1]!, id: 'gpt-extra' }], snap.versions.models, 'admin:a', 'add gpt-extra');
      expect((await call('POST', '/v1/responses', auth, { model: 'gpt-extra', input: 'x' })).statusCode).toBe(200);
      expect((await call('GET', '/v1/models', auth)).json().data.map((m: { id: string }) => m.id)).toContain('gpt-extra');
      await settings.update('apps', [], settings.snapshot().versions.apps, 'admin:a', 'remove chat-app');
      expect((await call('POST', '/v1/responses', auth, { model: 'gpt-extra', input: 'x' })).statusCode).toBe(401);
    });

    it('lets a second replica serve the change after its next poll', async () => {
      const first = await setup();
      const second = await createOnlineGateway(first.online, { db: first.db, ledger: new SqlLedger(first.db), credential: first.credential, jwks: first.jwks, allowLocalUpstream: true });
      closers.push(() => second.app.close());
      const snap = first.settings.snapshot();
      await first.settings.update('models', [...snap.models, { ...snap.models[1]!, id: 'gpt-late' }], snap.versions.models, 'admin:a', 'add');
      const ask = () => second.app.inject({ method: 'POST', url: '/v1/responses', headers: { host: 'aigw.example.com', authorization: `Bearer ${appToken()}` }, payload: { model: 'gpt-late', input: 'x' } });
      expect((await ask()).statusCode).toBe(400);
      expect(await second.settings.poll()).toBe(true);
      expect((await ask()).statusCode).toBe(200);
    });

    it('refuses settings that would break references', async () => {
      const { settings } = await setup();
      const snap = settings.snapshot();
      await expect(settings.update('models', [{ ...snap.models[0]!, connection: 'nowhere' }], snap.versions.models, 'admin:a', 'x')).rejects.toMatchObject({ status: 409, code: 'connection_in_use' });
      await expect(settings.update('apps', [{ ...snap.apps[0]!, allowedModels: ['ghost'] }], snap.versions.apps, 'admin:a', 'x')).rejects.toMatchObject({ status: 400 });
      await expect(settings.update('models', [{ ...snap.models[0]!, endpoint: 'https://evil.example/v1/messages' }], snap.versions.models, 'admin:a', 'x')).rejects.toMatchObject({ status: 400 });
    });
  });

  describe('Portal administration API', () => {
    const ADMIN = 'aaaaaaaa-0000-0000-0000-000000000001', OTHER = 'bbbbbbbb-0000-0000-0000-000000000002';
    const as = (oid: string, extra: Record<string, string> = {}) => ({ 'x-ms-client-principal': principal(['Gateway.Admin'], oid), 'x-ms-client-principal-idp': 'aad', ...extra });
    const portal = { enabled: true, adminRole: 'Gateway.Admin', adminObjectIds: [ADMIN] };

    it('admits only the listed administrator, even among holders of the admin role', async () => {
      const { call } = await setup({ portal });
      expect((await call('GET', '/portal/api/online/settings', as(ADMIN))).statusCode).toBe(200);
      expect((await call('GET', '/portal/api/online/settings', as(OTHER))).statusCode).toBe(403);
      expect((await call('GET', '/portal/api/status', as(OTHER))).statusCode).toBe(403);
      expect((await call('GET', '/portal/api/online/settings', { authorization: `Bearer ${appToken()}` })).statusCode).toBe(401);
    });

    it('edits a section with its version, same-origin only, and audits who changed which entries', async () => {
      const { call } = await setup({ portal });
      const current = (await call('GET', '/portal/api/online/settings', as(ADMIN))).json();
      const models = [...current.models, { ...current.models[1], id: 'gpt-portal' }];
      expect((await call('POST', '/portal/api/online/settings/models', as(ADMIN), { value: models, version: current.versions.models })).statusCode).toBe(403);
      const saved = await call('POST', '/portal/api/online/settings/models', as(ADMIN, { origin: ORIGIN }), { value: models, version: current.versions.models });
      expect(saved.statusCode).toBe(200);
      expect(saved.json().versions.models).toBe(current.versions.models + 1);
      const stale = await call('POST', '/portal/api/online/settings/models', as(ADMIN, { origin: ORIGIN }), { value: current.models, version: current.versions.models });
      expect(stale.statusCode).toBe(409);
      expect((await call('POST', '/portal/api/online/settings/secrets', as(ADMIN, { origin: ORIGIN }), { value: [], version: 1 })).statusCode).toBe(404);
      const audit = (await call('GET', '/portal/api/online/audit', as(ADMIN))).json().entries;
      expect(audit).toMatchObject([{ admin: `admin:${ADMIN}`, action: 'update_models', target: 'models', summary: 'added gpt-portal' }]);
      expect((await call('POST', '/v1/responses', { authorization: `Bearer ${appToken()}` }, { model: 'gpt-portal', input: 'x' })).statusCode).toBe(200);
    });
  });

  describe('Foundry inventory in the Portal', () => {
    const ADMIN = 'aaaaaaaa-0000-0000-0000-000000000001';
    const SUB = '44444444-0000-0000-0000-000000000000', TENANT = '55555555-0000-0000-0000-000000000000', APP = '66666666-0000-0000-0000-000000000000';
    const ACCOUNT = `/subscriptions/${SUB}/resourceGroups/AOAI-Demo/providers/Microsoft.CognitiveServices/accounts/AOAI-Demo-EUS`;

    it('syncs a federated connection with its management token and adds a deployment as a model', async () => {
      const local = await loadConfig();
      const online = onlineConfigSchema.parse({
        publicOrigin: ORIGIN, identity: { inferenceClientId: '00000000-0000-0000-0000-000000000001' },
        databaseUrl: 'postgresql://aigw-ledger@db.example:5432/aigw?sslmode=verify-full',
        portal: { enabled: true, adminRole: 'Gateway.Admin', adminObjectIds: [ADMIN] },
        issuers: [{ kind: 'app', appId: 'chat-app', issuer: 'https://auth.chat.example', jwksUri: 'https://auth.chat.example/jwks', audience: 'aigw' }],
        models: [local.models[1]!].map(m => ({ ...m, endpoint: 'https://home.services.ai.azure.com/openai/v1/responses' })),
      });
      const db = await openDatabase();
      closers.push(() => db.close().catch(() => {}));
      await migrate(db);
      const armAuth: string[] = [];
      const armFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        armAuth.push(String(new Headers(init?.headers).get('authorization')));
        const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
        if (url.includes('/deployments?')) return json({ value: [{ name: 'claude-sonnet-5-5', sku: { name: 'GlobalStandard', capacity: 250 }, properties: { model: { name: 'claude-sonnet-5-5', version: '2', format: 'Anthropic' }, provisioningState: 'Succeeded' } }] });
        if (url.includes('/accounts?')) return json({ value: [{ id: ACCOUNT, name: 'AOAI-Demo-EUS', location: 'eastus', kind: 'AIServices', sku: { name: 'S0' }, properties: { customSubDomainName: 'aoai-demo-eus', endpoint: 'https://aoai-demo-eus.cognitiveservices.azure.com/', provisioningState: 'Succeeded' } }] });
        return json({ value: [] });
      }) as typeof fetch;
      const credential = { async getToken(scope: string) { return { token: `mi:${scope}`, expiresOnTimestamp: Date.now() + 3600_000 }; } };
      const federatedCredential = (_t: string, _c: string, assertion: (scope: string) => Promise<string>) => ({ async getToken(scope: string) { await assertion('api://AzureADTokenExchange/.default'); return { token: `fed:${scope}`, expiresOnTimestamp: Date.now() + 3600_000 }; } });
      const jwks = new JwksCache({ fetcher: (async () => new Response(JSON.stringify({ keys: [jwk] }))) as unknown as typeof fetch });
      const { app } = await createOnlineGateway(online, { db, ledger: new SqlLedger(db), credential, jwks, federatedCredential, armFetch });
      closers.push(() => app.close());
      const admin = { host: 'aigw.example.com', 'x-ms-client-principal': principal(['Gateway.Admin'], ADMIN), 'x-ms-client-principal-idp': 'aad', origin: ORIGIN };
      const call = (method: 'GET' | 'POST', url: string, payload?: unknown) => app.inject({ method, url, headers: admin, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });

      const start = (await call('GET', '/portal/api/online/settings')).json();
      const connection = { id: 'me', label: 'ME-MngEnvMCAP', kind: 'federated', tenantId: TENANT, subscriptionId: SUB, clientId: APP };
      expect((await call('POST', '/portal/api/online/settings/connections', { value: [connection], version: start.versions.connections })).statusCode).toBe(200);
      const synced = (await call('POST', '/portal/api/online/inventory/sync', { connectionId: 'me' })).json().snapshot;
      expect(synced.accounts.map((a: { name: string }) => a.name)).toEqual(['AOAI-Demo-EUS']);
      expect(new Set(armAuth)).toEqual(new Set(['Bearer fed:https://management.azure.com/.default']));

      const added = await call('POST', '/portal/api/online/models/from-deployment', { accountId: ACCOUNT, deployment: 'claude-sonnet-5-5', limits: { input: 200000, output: 64000 }, version: start.versions.models });
      expect(added.statusCode).toBe(200);
      expect(added.json().model).toMatchObject({ id: 'claude-sonnet-5-5', protocol: 'messages', connection: 'me', endpoint: 'https://aoai-demo-eus.services.ai.azure.com/anthropic/v1/messages', limits: { input: 200000, output: 64000 } });
      const listed = (await call('GET', '/portal/api/online/inventory')).json().snapshot;
      expect(listed.accounts[0].deployments[0].configured).toEqual(['claude-sonnet-5-5']);
      const again = await call('POST', '/portal/api/online/models/from-deployment', { accountId: ACCOUNT, deployment: 'claude-sonnet-5-5', version: added.json().versions.models });
      expect(again.json().error.type).toBe('deployment_already_added');
      const models = await app.inject({ method: 'GET', url: '/v1/models', headers: { host: 'aigw.example.com', authorization: `Bearer ${appToken()}` } });
      expect(models.json().data.map((m: { id: string }) => m.id)).toContain('claude-sonnet-5-5');
      const audit = (await call('GET', '/portal/api/online/audit')).json().entries.map((e: { action: string; summary: string }) => `${e.action}: ${e.summary}`);
      expect(audit).toEqual(['update_models: added claude-sonnet-5-5 from AOAI-Demo-EUS/claude-sonnet-5-5', 'inventory_sync: status ok; 1 accounts', 'update_connections: added me']);
      // A connection still used by a model cannot be removed.
      const now = (await call('GET', '/portal/api/online/settings')).json();
      expect((await call('POST', '/portal/api/online/settings/connections', { value: [], version: now.versions.connections })).statusCode).toBe(409);
    });
  });
});
