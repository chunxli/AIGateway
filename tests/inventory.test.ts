import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AzureConnections, type CredentialFactory, type LoginPersistence } from '../src/connections.ts';
import { reconcile } from '../src/reconcile.ts';
import { cachePlugin, forgetTokenCache } from '../src/token-cache.ts';
import type { AuthenticationRecord } from '@azure/identity';
import { readdir } from 'node:fs/promises';
import { accountId, fakeArm as arm, fakeCredentials as credentials, fakeDiscovery, S1, S2, S3, T1, T2 } from '../src/testkit/azure.ts';
import { InventoryService } from '../src/inventory.ts';
import { ModelRegistry } from '../src/model-registry.ts';
import { CostMonitor } from '../src/costs.ts';
import { createGateway, devAuthenticator } from '../src/gateway.ts';
import { configSchema, loadConfig, type Config } from '../src/config.ts';
import { startMock } from '../src/testkit/mock.ts';
import { RealGuard } from '../src/real-guard.ts';
import { migrate, openDatabase, SqlLedger } from '../src/db/ledger.ts';

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'aigateway-inv-'));
  closers.push(() => rm(directory, { recursive: true, force: true }));
  const config: Config = configSchema.parse({
    mode: 'azure', tenantId: T1, subscriptionId: S1,
    models: [{ id: 'claude-a', baseModel: 'claude-sonnet-5-5', version: null, protocol: 'messages', resource: 'res-a', deployment: 'claude-a', endpoint: 'https://res-a-sub.services.ai.azure.com/anthropic/v1/messages', capabilities: { tools: true, vision: null, reasoning: true }, limits: { input: null, output: null } }],
  });
  const creds = credentials();
  const fake = arm();
  const connections = await AzureConnections.load(config, join(directory, 'connections.json'), creds.factory);
  const inventory = await InventoryService.load({ config, connections, settingsPath: join(directory, 'inventory.json'), auditPath: join(directory, 'audit.jsonl'), fetcher: fake.fetcher });
  const registry = await ModelRegistry.load(config, join(directory, 'models.json'));
  return { directory, config, connections, inventory, registry, creds, fake };
}
const waitFor = async (check: () => boolean) => { for (let i = 0; i < 100 && !check(); i++) await new Promise(r => setTimeout(r, 5)); expect(check()).toBe(true); };

describe('isolated Azure connections', () => {
  it('switches the default subscription to browser authentication without changing other connections or losing its binding', async () => {
    const { config, connections, directory, creds } = await setup();
    const other = (await connections.add({ label: 'B', tenantId: T2, subscriptionId: S2, auth: 'browser' })).find(c => !c.builtin)!;
    connections.start(other.id);
    await waitFor(() => connections.list().find(c => c.id === other.id)?.status.state === 'connected');
    await expect(connections.setDefaultAuth({ auth: 'browser', confirm: false })).rejects.toMatchObject({ status: 400 });
    await connections.setDefaultAuth({ auth: 'browser', confirm: true });
    expect(connections.get('default')).toMatchObject({ id: 'default', tenantId: T1, subscriptionId: S1, auth: 'browser' });
    expect(connections.list().find(c => c.id === other.id)?.status.state).toBe('connected');
    await expect(connections.token('default', 'https://ai.azure.com/.default')).rejects.toMatchObject({ status: 401 });
    connections.start('default');
    await waitFor(() => connections.list().find(c => c.id === 'default')?.status.state === 'connected');
    expect(await connections.token('default', 'https://ai.azure.com/.default')).toBe(`tok-${S1}-ai`);
    const reloaded = await AzureConnections.load(config, join(directory, 'connections.json'), creds.factory);
    expect(reloaded.get('default').auth).toBe('browser');
    await expect(reloaded.token('default', 'https://ai.azure.com/.default')).rejects.toMatchObject({ status: 401 });
    await reloaded.setDefaultAuth({ auth: 'azure-cli', confirm: true });
    expect((await AzureConnections.load(config, join(directory, 'connections.json'), creds.factory)).get('default').auth).toBe('azure-cli');
    const differentConfig = { ...config, subscriptionId: S2 };
    await connections.setDefaultAuth({ auth: 'browser', confirm: true });
    // A switch saved for another tenant/subscription is ignored with a warning instead of blocking startup.
    const mismatched = await AzureConnections.load(differentConfig, join(directory, 'connections.json'), creds.factory);
    expect(mismatched.get('default').auth).toBe('azure-cli');
    expect(mismatched.warning).toMatch(/已忽略/);
  });

  it('keeps each subscription login separate and never falls back to another identity', async () => {
    const { connections } = await setup();
    const [ok] = await connections.add({ label: 'B', tenantId: T2, subscriptionId: S2, auth: 'browser' }).then(l => l.filter(c => !c.builtin));
    const [, bad] = await connections.add({ label: 'C', tenantId: T2, subscriptionId: 'cccccccc-cccc-cccc-cccc-cccccccccccc', auth: 'browser', loginHint: 'fail' }).then(l => l.filter(c => !c.builtin));
    await expect(connections.token(ok!.id, 'x')).rejects.toMatchObject({ status: 401, code: 'connection_login_required' });
    connections.start(ok!.id);
    connections.start(bad!.id);
    await waitFor(() => connections.list().every(c => c.status.state !== 'pending'));
    const state = Object.fromEntries(connections.list().map(c => [c.id, c.status]));
    expect(state[ok!.id]!.state).toBe('connected');
    expect(state[bad!.id]).toMatchObject({ state: 'failed', message: expect.stringContaining('AADSTS50020') });
    expect(await connections.token(ok!.id, 'https://management.azure.com/.default')).toBe(`tok-${S2}-arm`);
    await expect(connections.token(bad!.id, 'x')).rejects.toMatchObject({ status: 401 });
    connections.disconnect(ok!.id);
    await expect(connections.token(ok!.id, 'x')).rejects.toMatchObject({ status: 401 });
    expect(await connections.token('default', 'https://management.azure.com/.default')).toBe(`tok-${S1}-arm`);
    await expect(connections.add({ label: 'dup', tenantId: T2, subscriptionId: S2, auth: 'browser' })).rejects.toMatchObject({ status: 409 });
    expect(JSON.stringify(JSON.parse(await readFile(join((connections as unknown as { path: string }).path), 'utf8')))).not.toMatch(/tok-/);
  });
});

describe('multi-subscription inventory', () => {
  it('reads each subscription with its own token and reports per-subscription failures', async () => {
    const { connections, inventory, fake } = await setup();
    const id = (await connections.add({ label: 'B', tenantId: T2, subscriptionId: S2, auth: 'browser' })).find(c => !c.builtin)!.id;
    const first = await inventory.sync();
    expect(first.status).toBe('partial');
    expect(first.subscriptions.map(s => [s.connectionId, s.status])).toEqual([['default', 'ok'], [id, 'failed']]);
    expect(first.subscriptions[1]!.error).toMatch(/not signed in/);
    expect(first.accounts.map(a => a.name)).toEqual(['res-a']);
    expect(first.accounts[0]!.deployments![0]!.configured).toEqual(['claude-a']);
    expect(fake.calls.every(c => c.auth === `Bearer tok-${/subscriptions\/([0-9a-f-]{36})/.exec(c.url)![1]}-arm`)).toBe(true);

    connections.start(id);
    await waitFor(() => connections.list().find(c => c.id === id)!.status.state === 'connected');
    const second = await inventory.sync(id);
    expect(second.status).toBe('ok');
    expect(second.accounts.map(a => [a.name, a.connectionId, a.subscriptionId])).toEqual([['res-a', 'default', S1], ['res-b', id, S2]]);
    expect(fake.calls.filter(c => c.auth !== `Bearer tok-${/subscriptions\/([0-9a-f-]{36})/.exec(c.url)![1]}-arm`)).toEqual([]);
  });
});

describe('quick add and deployment creation', () => {
  it('adds a discovered deployment bound to its subscription connection, once', async () => {
    const { connections, inventory, registry, config, directory } = await setup();
    const id = (await connections.add({ label: 'B', tenantId: T2, subscriptionId: S2, auth: 'browser' })).find(c => !c.builtin)!.id;
    connections.start(id);
    await waitFor(() => connections.list().find(c => c.id === id)!.status.state === 'connected');
    await inventory.sync();
    const model = await registry.addFromInventory(inventory, { accountId: accountId(S2, 'res-b'), deployment: 'gpt-b' });
    expect(model).toMatchObject({ id: 'gpt-b', protocol: 'responses', baseModel: 'gpt-6.3-astra-1', version: '2026-12-11', connection: id, endpoint: 'https://res-b-sub.services.ai.azure.com/openai/v1/responses' });
    expect(config.models.map(m => m.id)).toEqual(['claude-a', 'gpt-b']);
    expect(inventory.snapshot()!.accounts[1]!.deployments![0]!.configured).toEqual(['gpt-b']);
    await expect(registry.addFromInventory(inventory, { accountId: accountId(S2, 'res-b'), deployment: 'gpt-b', id: 'other' })).rejects.toMatchObject({ code: 'deployment_already_added' });
    await expect(registry.addFromInventory(inventory, { accountId: accountId(S1, 'res-a'), deployment: 'claude-a' })).rejects.toMatchObject({ code: 'deployment_already_added' });
    await expect(connections.remove(id, c => registry.usesConnection(c))).rejects.toMatchObject({ code: 'connection_in_use' });
    expect((await ModelRegistry.load(await reloadConfig(config), join(directory, 'models.json'))).ids()).toEqual(['gpt-b']);
    await registry.remove('gpt-b', inventory);
    await expect(registry.remove('claude-a')).rejects.toMatchObject({ code: 'model_not_removable' });
    expect(config.models.map(m => m.id)).toEqual(['claude-a']);
  });

  it('creates a deployment only when enabled, confirmed and offered, using the owning connection', async () => {
    const { inventory, fake, directory } = await setup();
    await inventory.sync();
    const request = { accountId: accountId(S1, 'res-a'), name: 'gpt-new', model: { name: 'gpt-6.3-astra-1', version: '2026-12-11', format: 'OpenAI' }, sku: { name: 'GlobalStandard', capacity: 20 }, confirm: true };
    await expect(inventory.createDeployment(request)).rejects.toMatchObject({ status: 403, code: 'deployment_writes_disabled' });
    await inventory.setWrites(true);
    await expect(inventory.createDeployment({ ...request, confirm: false })).rejects.toMatchObject({ code: 'invalid_deployment' });
    await expect(inventory.createDeployment({ ...request, name: 'claude-a' })).rejects.toMatchObject({ code: 'deployment_exists' });
    await expect(inventory.createDeployment({ ...request, sku: { name: 'ProvisionedManaged', capacity: 20 } })).rejects.toMatchObject({ code: 'sku_not_available' });
    await expect(inventory.createDeployment({ ...request, sku: { name: 'GlobalStandard', capacity: 101 } })).rejects.toMatchObject({ code: 'capacity_too_high' });
    await expect(inventory.createDeployment({ ...request, accountId: accountId(S2, 'res-x') })).rejects.toMatchObject({ code: 'account_not_found' });
    expect(fake.calls.filter(c => c.method === 'PUT')).toEqual([]);
    expect(await inventory.createDeployment(request)).toEqual({ deployment: 'gpt-new', state: 'Creating' });
    const puts = fake.calls.filter(c => c.method === 'PUT');
    expect(puts).toEqual([{ method: 'PUT', url: `${accountId(S1, 'res-a')}/deployments/gpt-new`, auth: `Bearer tok-${S1}-arm`, body: { sku: request.sku, properties: { model: request.model } } }]);
    const audit = (await readFile(join(directory, 'audit.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    expect(audit).toEqual([expect.objectContaining({ action: 'create_deployment', connectionId: 'default', deployment: 'gpt-new', result: 201 })]);
    expect(JSON.stringify(audit)).not.toMatch(/tok-/);
  });
});

describe('subscription cost thresholds', () => {
  it('queries month-to-date cost per connection and alerts once per month and threshold', async () => {
    const { connections, fake, directory } = await setup();
    const costs = await CostMonitor.load(connections, join(directory, 'costs.json'), fake.fetcher);
    expect(await costs.refresh()).toEqual([]);
    expect(fake.calls).toEqual([]);
    await costs.setThreshold('default', 100);
    const [result] = await costs.refresh();
    expect(result).toMatchObject({ status: 'ok', total: 120.75, currency: 'USD', byService: [{ service: 'Foundry Models', cost: 80.5 }, { service: 'Storage', cost: 40.25 }] });
    expect(costs.alerts()).toEqual([expect.objectContaining({ connectionId: 'default', total: 120.75, threshold: 100 })]);
    await costs.acknowledge('default');
    expect(costs.alerts()).toEqual([]);
    await costs.setThreshold('default', 110);
    expect(costs.alerts()).toHaveLength(1);
    await costs.setThreshold('default', 200);
    expect(costs.alerts()).toEqual([]);
    await expect(costs.setThreshold('default', -1)).rejects.toMatchObject({ code: 'invalid_threshold' });
    const reloaded = await CostMonitor.load(connections, join(directory, 'costs.json'), fake.fetcher);
    expect(reloaded.state().subscriptions[0]).toMatchObject({ threshold: 200, result: { total: 120.75 } });
  });

  it('reports a sign-in requirement per subscription without querying with another identity', async () => {
    const { connections, fake, directory } = await setup();
    const id = (await connections.add({ label: 'B', tenantId: T2, subscriptionId: S2, auth: 'browser' })).find(c => !c.builtin)!.id;
    const costs = await CostMonitor.load(connections, join(directory, 'costs.json'), fake.fetcher);
    const [result] = await costs.refresh(id);
    expect(result).toMatchObject({ status: 'failed', total: null, error: expect.stringContaining('not signed in') });
    expect(fake.calls).toEqual([]);
  });
});

describe('connection-bound inference', () => {
  it('uses the switched default browser identity for existing models without falling back', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aigateway-default-'));
    closers.push(() => rm(directory, { recursive: true, force: true }));
    const seen: string[] = [];
    const mock = await startMock({ onRequest: (_path, _body, headers) => seen.push(String(headers.authorization ?? '')) });
    closers.push(() => mock.close());
    const config = await loadConfig();
    config.tenantId = T1;
    config.subscriptionId = S1;
    config.models.forEach(m => { m.endpoint = `${mock.baseUrl}/v1/${m.protocol}`; });
    const connections = await AzureConnections.load(config, join(directory, 'c.json'), credentials().factory);
    await connections.setDefaultAuth({ auth: 'browser', confirm: true });
    const db = await openDatabase();
    closers.push(() => db.close());
    await migrate(db);
    const app = createGateway({ config, connections, ledger: new SqlLedger(db), authenticator: devAuthenticator('t') });
    closers.push(() => app.close());
    const call = () => app.inject({ method: 'POST', url: '/v1/responses', headers: { authorization: 'Bearer t' }, payload: { model: config.models[1]!.id, input: 'x' } });
    expect((await call()).statusCode).toBe(401);
    expect(seen).toEqual([]);
    connections.start('default');
    await waitFor(() => connections.list().find(c => c.id === 'default')?.status.state === 'connected');
    expect((await call()).statusCode).toBe(200);
    expect(seen).toEqual([`Bearer tok-${S1}-ai`]);
    connections.disconnect('default');
    expect((await call()).statusCode).toBe(401);
    expect(seen).toHaveLength(1);
  });

  it('sends the connection token upstream and refuses without falling back when signed out', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aigateway-conn-'));
    closers.push(() => rm(directory, { recursive: true, force: true }));
    const seen: string[] = [];
    const mock = await startMock({ onRequest: (_path, _body, headers) => seen.push(String(headers.authorization ?? '')) });
    closers.push(() => mock.close());
    const config = await loadConfig();
    config.tenantId = T1;
    config.models.forEach(m => { m.endpoint = `${mock.baseUrl}/v1/${m.protocol}`; });
    const { factory } = credentials();
    const connections = await AzureConnections.load(config, join(directory, 'c.json'), factory);
    const id = (await connections.add({ label: 'B', tenantId: T2, subscriptionId: S2, auth: 'browser' })).find(c => !c.builtin)!.id;
    config.models[1]!.connection = id;
    const db = await openDatabase();
    closers.push(() => db.close());
    await migrate(db);
    const app = createGateway({ config, connections, ledger: new SqlLedger(db), authenticator: devAuthenticator('t') });
    closers.push(() => app.close());
    const call = () => app.inject({ method: 'POST', url: '/v1/responses', headers: { authorization: 'Bearer t' }, payload: { model: config.models[1]!.id, input: 'x' } });
    const denied = await call();
    expect(denied.statusCode).toBe(401);
    expect(denied.json().error.type).toBe('connection_login_required');
    expect(seen).toEqual([]);
    connections.start(id);
    await waitFor(() => connections.list().find(c => c.id === id)!.status.state === 'connected');
    expect((await call()).statusCode).toBe(200);
    expect(seen).toEqual([`Bearer tok-${S2}-ai`]);
  });
});

describe('Portal routes', () => {
  it('quick-adds through the Portal API, returns client entries and reports cost alerts in status', async () => {
    const { directory, config, connections, inventory, registry, fake } = await setup();
    const costs = await CostMonitor.load(connections, join(directory, 'costs.json'), fake.fetcher);
    const previous = process.env.ALLOW_REAL_UPSTREAM;
    process.env.ALLOW_REAL_UPSTREAM = '1';
    const guard = await RealGuard.acquire(join(directory, 'guard'));
    closers.push(() => guard.close());
    if (previous === undefined) delete process.env.ALLOW_REAL_UPSTREAM; else process.env.ALLOW_REAL_UPSTREAM = previous;
    const db = await openDatabase();
    closers.push(() => db.close());
    await migrate(db);
    const app = createGateway({ config, guard, connections, inventory, registry, costs, ledger: new SqlLedger(db), authenticator: devAuthenticator('t') });
    closers.push(() => app.close());
    const portal = (method: 'GET' | 'POST', url: string, payload?: object) => app.inject({ method, url, payload, headers: { authorization: 'Bearer t', host: `127.0.0.1:${config.port}`, ...(method === 'POST' ? { origin: `http://127.0.0.1:${config.port}` } : {}) } });
    expect((await portal('POST', '/portal/api/inventory/sync', {})).statusCode).toBe(200);
    expect((await portal('POST', '/portal/api/costs/threshold', { connectionId: 'default', threshold: 100 })).statusCode).toBe(200);
    expect((await portal('POST', '/portal/api/costs/refresh', { connectionId: 'default' })).json().alerts).toHaveLength(1);
    expect((await portal('POST', '/portal/api/models', { accountId: accountId(S1, 'res-a'), deployment: 'claude-a', id: 'claude-quick' })).json().error.type).toBe('deployment_already_added');
    const unknownLimits = (await portal('POST', '/portal/api/models', { accountId: accountId(S1, 'res-a'), deployment: 'gpt-a', id: 'gpt-a-unknown' })).json();
    expect(unknownLimits.clients).toMatchObject({ vscode: null, cli: null, warnings: [expect.stringContaining('gpt-a-unknown')] });
    expect((await portal('POST', '/portal/api/models/gpt-a-unknown/remove')).statusCode).toBe(200);
    const quick = (await portal('POST', '/portal/api/models', { accountId: accountId(S1, 'res-a'), deployment: 'gpt-a', limits: { input: 1000, output: 100 }, capabilities: { tools: true, vision: true, reasoning: true } })).json();
    expect(quick.clients.vscode).toMatchObject({ id: 'gpt-a', url: `http://127.0.0.1:${config.port}/v1/responses`, apiType: 'responses', maxInputTokens: 1000, maxOutputTokens: 100, vision: true });
    expect(quick.clients.cli).toMatchObject({ id: 'gpt-a', provider: 'ai-gateway-responses', maxPromptTokens: 1000 });
    const status = (await portal('GET', '/portal/api/status')).json();
    expect(status.models.find((m: { id: string }) => m.id === 'gpt-a')).toMatchObject({ source: 'portal', connection: 'default' });
    expect((await portal('GET', '/v1/models')).json().data.map((m: { id: string }) => m.id)).toContain('gpt-a');
    expect(status.features).toMatchObject({ connections: true, quickAdd: true, costs: true });
    expect(status.costAlerts).toEqual([expect.objectContaining({ connectionId: 'default', threshold: 100 })]);
    expect((await portal('POST', '/portal/api/costs/ack', { connectionId: 'default' })).json().alerts).toEqual([]);
    const rec = (await portal('GET', '/portal/api/costs/reconcile?connectionId=default')).json();
    expect(rec.rows.map((r: { name: string; azureCost: number | null; requests: number }) => [r.name, r.azureCost, r.requests])).toEqual([['res-a', 60.5, 0], ['res-z', 20, 0]]);
    expect((await portal('GET', '/portal/api/costs/reconcile?connectionId=nope')).statusCode).toBe(404);
  });
});

async function reloadConfig(config: Config): Promise<Config> {
  return configSchema.parse({ ...config, models: config.models.filter(m => !m.connection) });
}

describe('review follow-ups', () => {
  it('refuses a sync for another scope while one is running, and joins the same scope', async () => {
    const { connections, inventory } = await setup();
    const id = (await connections.add({ label: 'B', tenantId: T2, subscriptionId: S2, auth: 'browser' })).find(c => !c.builtin)!.id;
    const all = inventory.sync();
    expect(inventory.sync()).toBe(all);
    expect(() => inventory.sync(id)).toThrow(expect.objectContaining({ status: 409, code: 'inventory_sync_running' }));
    await all;
    await expect(inventory.sync(id)).resolves.toMatchObject({ subscriptions: expect.any(Array) });
  });

  it('keeps only the latest inventory snapshots in the database', async () => {
    const { config, connections, directory, fake } = await setup();
    const db = await openDatabase();
    closers.push(() => db.close());
    await migrate(db);
    const inventory = await InventoryService.load({ config, connections, db, settingsPath: join(directory, 'i.json'), auditPath: join(directory, 'a.jsonl'), fetcher: fake.fetcher });
    for (let i = 0; i < InventoryService.keepSnapshots + 3; i++) await inventory.sync();
    expect(Number((await db.query('SELECT count(*)::int AS n FROM inventory_snapshots')).rows[0]!.n)).toBe(InventoryService.keepSnapshots);
  });

  it('collects paged cost rows, keeps Foundry resources, and keeps the last good figure when a refresh fails', async () => {
    const { connections, fake, directory } = await setup();
    const costs = await CostMonitor.load(connections, join(directory, 'costs.json'), fake.fetcher);
    await costs.setThreshold('default', 100);
    const [ok] = await costs.refresh('default');
    expect(ok).toMatchObject({ status: 'ok', total: 120.75, byResource: [{ resourceId: accountId(S1, 'res-a').toLowerCase(), cost: 60.5 }, { resourceId: accountId(S1, 'res-z').toLowerCase(), cost: 20 }] });
    const throttled = (async () => new Response('{}', { status: 429, headers: { 'x-ms-ratelimit-microsoft.costmanagement-clienttype-retry-after': '17' } })) as typeof fetch;
    const failing = await CostMonitor.load(connections, join(directory, 'costs.json'), throttled);
    await failing.refresh('default');
    const kept = failing.state().subscriptions[0]!.result!;
    expect(kept).toMatchObject({ status: 'ok', total: 120.75, refreshError: { error: expect.stringContaining('17 秒') } });
    expect(failing.alerts()).toHaveLength(1);
    await failing.setThreshold('default', 100);
    const recovered = await CostMonitor.load(connections, join(directory, 'costs.json'), fake.fetcher);
    await recovered.refresh('default');
    expect(recovered.state().subscriptions[0]!.result!.refreshError).toBeNull();
  });

  it('reconciles reported cost per Foundry resource with Gateway estimates for the month', () => {
    const accounts = [
      { id: accountId(S1, 'res-a'), name: 'res-a', subscriptionId: S1, connectionId: 'default', resourceGroup: 'rg', location: 'westus', kind: 'AIServices', sku: 'S0', endpoint: null, subdomain: 'res-a-sub', state: 'Succeeded', source: 'subscription' as const, deployments: [], deploymentsError: null },
      { id: accountId(S2, 'res-b'), name: 'res-b', subscriptionId: S2, connectionId: 'other', resourceGroup: 'rg', location: 'westus', kind: 'AIServices', sku: 'S0', endpoint: null, subdomain: 'res-b-sub', state: 'Succeeded', source: 'subscription' as const, deployments: [], deploymentsError: null },
    ];
    const model = { id: 'claude-a', endpoint: 'https://res-a-sub.services.ai.azure.com/anthropic/v1/messages' } as never;
    const usd = (amount: number | null) => ({ estimate: { amount, currency: 'USD' } });
    const r = reconcile({ connectionId: 'default', month: '2026-12', ledgerTruncated: false, models: [model], accounts,
      cost: { connectionId: 'default', subscriptionId: S1, month: '2026-12', queriedAt: 'x', status: 'ok', error: null, total: 80.5, currency: 'USD', byService: [], byResource: [{ resourceId: accountId(S1, 'res-a').toLowerCase(), cost: 60.5 }, { resourceId: accountId(S1, 'res-z').toLowerCase(), cost: 20 }] },
      rows: [{ model_id: 'claude-a', resource: 'something-else', ...usd(1.25) }, { model_id: 'claude-a', resource: 'res-a', ...usd(null) }, { model_id: 'x', resource: 'res-b', ...usd(9) }, { model_id: 'gone', resource: 'unknown-res', ...usd(2) }] });
    expect(r.rows.map(x => [x.name, x.azureCost, x.gatewayEstimate, x.requests, x.unpriced, x.difference])).toEqual([['res-a', 60.5, 1.25, 2, 1, 59.25], ['res-z', 20, 0, 0, 0, 20]]);
    expect(r.unmatched).toEqual({ requests: 1, estimate: 2 });
  });

  it('keeps browser logins across restarts only when opted in, per connection, and forgets them on disconnect', async () => {
    const { config, directory } = await setup();
    const records = new Map<string, AuthenticationRecord>();
    const forgotten: string[] = [];
    const persistence: LoginPersistence = { available: true, saveRecord: async (id, r) => { records.set(id, r); }, loadRecord: async id => records.get(id) ?? null, forget: async id => { forgotten.push(id); records.delete(id); } };
    const silent = new Set<string>();
    const factory: CredentialFactory = (c, o) => {
      let signedIn = !!o?.record && silent.has(c.id);
      return {
        authenticate: async () => { signedIn = true; return { homeAccountId: `acct-${c.id}`, tenantId: c.tenantId, username: 'u', authority: 'a', clientId: 'c' }; },
        getToken: async () => { if (!signedIn) throw new Error('AuthenticationRequiredError'); return { token: `tok-${c.id}`, expiresOnTimestamp: Date.now() + 3600_000 }; },
      };
    };
    const path = join(directory, 'conn.json');
    const first = await AzureConnections.load(config, path, factory, persistence);
    const b = (await first.add({ label: 'B', tenantId: T2, subscriptionId: S2, auth: 'browser' })).find(c => !c.builtin)!.id;
    const c = (await first.add({ label: 'C', tenantId: T2, subscriptionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', auth: 'browser' })).find(x => x.label === 'C')!.id;
    first.start(b);
    await waitFor(() => first.list().find(x => x.id === b)!.status.state === 'connected');
    expect(records.size).toBe(0);
    await expect(first.setPersistLogins({ enabled: true })).rejects.toMatchObject({ code: 'confirmation_required' });
    await first.setPersistLogins({ enabled: true, confirm: true });
    first.start(b); first.start(c);
    await waitFor(() => first.list().filter(x => !x.builtin).every(x => x.status.state === 'connected'));
    expect([...records.keys()].sort()).toEqual([b, c].sort());
    silent.add(b); silent.add(c);
    const second = await AzureConnections.load(config, path, factory, persistence);
    expect(second.persistLogins).toBe(true);
    expect(await second.restore()).toBe(2);
    expect(await second.token(b, 'x')).toBe(`tok-${b}`);
    second.disconnect(c);
    await waitFor(() => forgotten.includes(c));
    expect(await second.token(b, 'x')).toBe(`tok-${b}`);
    silent.delete(b);
    const third = await AzureConnections.load(config, path, factory, persistence);
    expect(await third.restore()).toBe(0);
    expect(third.list().find(x => x.id === b)!.status).toMatchObject({ state: 'disconnected', message: expect.stringContaining('过期') });
    expect(records.has(b)).toBe(false);
    await third.setPersistLogins({ enabled: false });
    expect((await AzureConnections.load(config, path, factory, persistence)).persistLogins).toBe(false);
    const unavailable = await AzureConnections.load(config, path, factory, { ...persistence, available: false });
    await expect(unavailable.setPersistLogins({ enabled: true, confirm: true })).rejects.toMatchObject({ code: 'persistence_unavailable' });
  });

  it('stores each named token cache encrypted in its own file and forgets it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aigw-cache-'));
    closers.push(() => rm(dir, { recursive: true, force: true }));
    const protect = async (v: string, decrypt: boolean) => decrypt ? Buffer.from(v, 'base64').toString('utf8') : Buffer.from(v).toString('base64');
    const cache = (initial: string) => { let value = initial; return { get value() { return value; }, ctx: (changed: boolean) => ({ cacheHasChanged: changed, tokenCache: { serialize: () => value, deserialize: (v: string) => { value = v; } } }) }; };
    const a = cachePlugin(dir, 'aigw-a.nocae', protect);
    const writer = cache('{"AccessToken":{"secret-sentinel":1}}');
    await a.beforeCacheAccess(writer.ctx(false));
    await a.afterCacheAccess(writer.ctx(true));
    const stored = await readFile(join(dir, 'aigw-a.nocae.dpapi'), 'utf8');
    expect(stored).not.toContain('secret-sentinel');
    const reader = cache('');
    await cachePlugin(dir, 'aigw-a.nocae', protect).beforeCacheAccess(reader.ctx(false));
    expect(reader.value).toContain('secret-sentinel');
    const other = cache('');
    await cachePlugin(dir, 'aigw-b.nocae', protect).beforeCacheAccess(other.ctx(false));
    expect(other.value).toBe('');
    await forgetTokenCache(dir, 'aigw-a');
    expect(await readdir(dir)).toEqual([]);
  });

  it('reports models that need a browser sign-in in status', async () => {
    const { config, connections, inventory, registry, directory } = await setup();
    await connections.setDefaultAuth({ auth: 'browser', confirm: true });
    const db = await openDatabase();
    closers.push(() => db.close());
    await migrate(db);
    const previous = process.env.ALLOW_REAL_UPSTREAM;
    process.env.ALLOW_REAL_UPSTREAM = '1';
    const guard = await RealGuard.acquire(join(directory, 'guard'));
    if (previous === undefined) delete process.env.ALLOW_REAL_UPSTREAM; else process.env.ALLOW_REAL_UPSTREAM = previous;
    closers.push(() => guard.close());
    const app = createGateway({ config, guard, connections, inventory, registry, ledger: new SqlLedger(db), authenticator: devAuthenticator('t') });
    closers.push(() => app.close());
    const status = () => app.inject({ method: 'GET', url: '/portal/api/status', headers: { authorization: 'Bearer t', host: `127.0.0.1:${config.port}` } }).then(r => r.json());
    expect((await status()).signInRequired).toEqual([{ connectionId: 'default', label: expect.any(String), state: 'disconnected', models: ['claude-a'] }]);
    connections.start('default');
    await waitFor(() => connections.list()[0]!.status.state === 'connected');
    expect((await status()).signInRequired).toEqual([]);
  });
});

describe('account-first subscription onboarding', () => {
  async function empty() {
    const directory = await mkdtemp(join(tmpdir(), 'aigateway-onboard-'));
    closers.push(() => rm(directory, { recursive: true, force: true }));
    const config: Config = configSchema.parse({ mode: 'azure', models: [] });
    const fake = arm();
    const discovery = fakeDiscovery();
    const records = new Map<string, unknown>();
    const forgotten: [string, string | null][] = [];
    const persistence: LoginPersistence = { available: true, saveRecord: async (id, r) => { records.set(id, r); }, loadRecord: async () => null, forget: async (id, cache) => { forgotten.push([id, cache]); } };
    const connections = await AzureConnections.load(config, join(directory, 'c.json'), credentials().factory, persistence, { fetcher: fake.fetcher, discovery: discovery.factory });
    const inventory = await InventoryService.load({ config, connections, settingsPath: join(directory, 'i.json'), auditPath: join(directory, 'a.jsonl'), fetcher: fake.fetcher });
    return { config, connections, inventory, discovery, records, forgotten, directory, fake };
  }

  it('starts with no subscriptions and refuses Azure models without a connection when no tenant is configured', async () => {
    const { connections } = await empty();
    expect(connections.all()).toEqual([]);
    expect(() => configSchema.parse({ mode: 'azure', models: [{ id: 'm', baseModel: 'm', version: null, protocol: 'messages', resource: 'r', deployment: 'd', endpoint: 'https://r.services.ai.azure.com/anthropic/v1/messages', capabilities: { tools: true, vision: null, reasoning: null }, limits: { input: null, output: null } }] })).toThrow('tenantId');
    expect(configSchema.parse({ mode: 'azure', models: [{ id: 'm', baseModel: 'm', version: null, protocol: 'messages', resource: 'r', deployment: 'd', endpoint: 'https://r.services.ai.azure.com/anthropic/v1/messages', capabilities: { tools: true, vision: null, reasoning: null }, limits: { input: null, output: null }, connection: 'sub-x' }] }).models).toHaveLength(1);
  });

  it('lists subscriptions from one account login, signs in to an MFA tenant separately, and adds them signed in', async () => {
    const { connections, inventory, records, forgotten } = await empty();
    await connections.setPersistLogins({ enabled: true, confirm: true });
    expect(connections.discoverStart({}).state).toBe('pending');
    await waitFor(() => connections.discoveryView().state === 'ready');
    let view = connections.discoveryView();
    expect(view.account).toBe('user@contoso.example');
    expect(view.tenants.map(t => [t.name, !!t.error])).toEqual([['Contoso', false], ['Fabrikam', true]]);
    expect(view.tenants[1]!.error).toMatch(/登录此租户/);
    expect(view.subscriptions.map(s => [s.name, s.state, s.added])).toEqual([['Old Sub', 'Disabled', false], ['Sub One', 'Enabled', false]]);
    connections.discoverStart({ tenantId: T2 });
    await waitFor(() => connections.discoveryView().state === 'ready');
    view = connections.discoveryView();
    expect(view.tenants.every(t => !t.error)).toBe(true);
    expect(view.subscriptions.map(s => s.name)).toEqual(['Old Sub', 'Sub One', 'Sub Two']);
    await expect(connections.discoverAdd({ subscriptionIds: ['dddddddd-dddd-4ddd-8ddd-dddddddddddd'] })).rejects.toMatchObject({ code: 'subscription_not_discovered' });
    const { added } = await connections.discoverAdd({ subscriptionIds: [S1, S2] });
    expect(added).toHaveLength(2);
    const list = connections.list();
    expect(list.map(c => [c.label, c.tenantId, c.subscriptionId, c.auth, c.status.state, c.loginHint])).toEqual([
      ['Sub One', T1, S1, 'browser', 'connected', 'user@contoso.example'], ['Sub Two', T2, S2, 'browser', 'connected', 'user@contoso.example']]);
    expect(list[0]!.cache).not.toBe(list[1]!.cache);
    expect([...records.keys()].sort()).toEqual(added.sort());
    expect(connections.discoveryView().subscriptions.filter(s => s.added).map(s => s.name)).toEqual(['Sub One', 'Sub Two']);
    expect((await connections.discoverAdd({ subscriptionIds: [S1] })).added).toEqual([]);
    // Each connection reads its own subscription with a token for its own tenant.
    const snapshot = await inventory.sync();
    expect(snapshot.subscriptions.map(s => [s.label, s.status])).toEqual([['Sub One', 'ok'], ['Sub Two', 'ok']]);
    expect(snapshot.accounts.map(a => a.name)).toEqual(['res-a', 'res-b']);
    await connections.remove(added[0]!, () => false);
    expect(forgotten.at(-1)).toEqual([added[0], list[0]!.cache]);
  });

  it('shares one token cache between subscriptions from the same login and keeps it while still used', async () => {
    const { connections, forgotten } = await empty();
    connections.discoverStart({});
    await waitFor(() => connections.discoveryView().state === 'ready');
    const { added } = await connections.discoverAdd({ subscriptionIds: [S1, S3] });
    const [a, b] = connections.list();
    expect(a!.cache).toBe(b!.cache);
    await connections.remove(added[0]!, () => false);
    expect(forgotten.at(-1)).toEqual([added[0], null]);
    await connections.remove(added[1]!, () => false);
    expect(forgotten.at(-1)).toEqual([added[1], b!.cache]);
  });

  it('cancels a pending sign-in and reports Portal status for onboarding', async () => {
    const { config, connections, inventory, directory } = await empty();
    const db = await openDatabase();
    closers.push(() => db.close());
    await migrate(db);
    const previous = process.env.ALLOW_REAL_UPSTREAM;
    process.env.ALLOW_REAL_UPSTREAM = '1';
    const guard = await RealGuard.acquire(join(directory, 'guard'));
    if (previous === undefined) delete process.env.ALLOW_REAL_UPSTREAM; else process.env.ALLOW_REAL_UPSTREAM = previous;
    closers.push(() => guard.close());
    const app = createGateway({ config, guard, connections, inventory, ledger: new SqlLedger(db), authenticator: devAuthenticator('t') });
    closers.push(() => app.close());
    const portal = (method: 'GET' | 'POST', url: string, payload?: object) => app.inject({ method, url, payload, headers: { authorization: 'Bearer t', host: `127.0.0.1:${config.port}`, ...(method === 'POST' ? { origin: `http://127.0.0.1:${config.port}` } : {}) } });
    expect((await portal('GET', '/portal/api/status')).json()).toMatchObject({ connectionsCount: 0, features: { discover: true } });
    expect((await portal('POST', '/portal/api/connections/discover/start', { tenantId: 'nope' })).statusCode).toBe(400);
    expect((await portal('POST', '/portal/api/connections/discover/start', {})).json().state).toBe('pending');
    await waitFor(() => connections.discoveryView().state === 'ready');
    expect((await portal('POST', '/portal/api/connections/discover/add', { subscriptionIds: [S1] })).json().added).toHaveLength(1);
    expect((await portal('GET', '/portal/api/status')).json().connectionsCount).toBe(1);
  });
});
