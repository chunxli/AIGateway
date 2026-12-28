import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { supportsThinkingBinding, type Config, type Model } from './config.ts';
import { type Ledger, type Attempt, type ListOptions, type RateLimit, MAX_LIST, routeKey } from './db/ledger.ts';
import type { LedgerSpool } from './db/spool.ts';
import { toCsv, type LedgerMaintenance } from './db/maintenance.ts';
import { BenchmarkRunner } from './benchmark.ts';
import type { InventoryService } from './inventory.ts';
import type { AzureConnections } from './connections.ts';
import type { ModelRegistry } from './model-registry.ts';
import type { CostMonitor } from './costs.ts';
import { clientConfigs } from './clients.ts';
import { applyClient, defaultClientTargets, enableByokSetting, planClient, type ClientTarget } from './client-sync.ts';
import type { ModelOverrides } from './model-overrides.ts';
import type { ModelCatalogStore } from './model-docs.ts';
import { CaptureStore } from './capture.ts';
import { reconcile } from './reconcile.ts';
import { month as costMonth } from './costs.ts';
import { GatewayError, planThinking, prepare, safeUpstreamError } from './providers.ts';
import { CompatibilitySettings } from './compatibility-settings.ts';
import { estimateCost, type Price } from './pricing.ts';
import { Observation, object } from './observation.ts';
import { SseParser } from './sse.ts';
import { clientKey, validSecret } from './secrets.ts';
import type { RealGuard } from './real-guard.ts';
import { PortalUpstreamAuth } from './upstream-auth.ts';

export interface AuthOptions { /** Also accept the inference-only client key (model calls under /v1). */ allowClientKey?: boolean }
export interface Authenticator { authenticate(headers: Record<string, unknown>, options?: AuthOptions): Promise<string> }
export function devAuthenticator(secret: string): Authenticator {
  const client = clientKey(secret);
  return { async authenticate(headers, options) {
    // Clients differ in where they put the key (Authorization: Bearer, x-api-key, api-key), and some
    // send several, for example a native x-api-key next to a configured Authorization header whose
    // ${apiKey} placeholder was not substituted. Any one valid key is enough.
    const header = typeof headers.authorization === 'string' ? headers.authorization : '';
    const candidates = [header.startsWith('Bearer ') ? header.slice(7).trim() : '', headers['x-api-key'], headers['api-key']]
      .filter((v): v is string => typeof v === 'string' && v.length > 0);
    if (candidates.some(c => validSecret(c, secret))) return 'dev-local';
    if (options?.allowClientKey && candidates.some(c => validSecret(c, client))) return 'dev-local';
    const fix = 'VS Code: in the Portal (客户端接入) click 复制 VS Code 密钥, then run Chat: Manage Language Models, click the gear next to AI Gateway and paste it as the API key.';
    throw new GatewayError(401, 'unauthorized', !candidates.length
      ? `Local Gateway credential required: no key was sent. ${fix}`
      : candidates.every(c => c.includes('${'))
        ? `Local Gateway credential required: the client sent an unsubstituted placeholder instead of a key. ${fix}`
        : candidates.some(c => c.startsWith('aigw-client-')) && !options?.allowClientKey
          ? 'The VS Code client key only works for model calls (/v1); use the local Portal key here.'
          : `Local Gateway credential required: the key sent does not match this machine's Gateway key (each machine has its own; the key changes when the local key is recreated). ${fix}`);
  } };
}
export interface GatewayOptions {
  config: Config;
  authenticator: Authenticator;
  ledger: Ledger;
  guard?: RealGuard;
  logger?: boolean;
  logStream?: { write: (message: string) => void };
  authorization?: (model: Model, signal: AbortSignal) => Promise<string | undefined>;
  upstreamIdentity?: PortalUpstreamAuth;
  compatibilitySettings?: CompatibilitySettings;
  prices?: Price[];
  /** Reported in the Portal: 'postgresql', 'pglite-file' (durable local folder) or 'ephemeral'. */
  databaseKind?: 'postgresql' | 'pglite-file' | 'ephemeral';
  /** Local fallback for ledger writes that fail or overflow the queue. */
  spool?: LedgerSpool;
  maintenance?: LedgerMaintenance;
  inventory?: InventoryService;
  /** Per-subscription Azure identities; models bound to one use it for inference tokens. */
  connections?: AzureConnections;
  registry?: ModelRegistry;
  costs?: CostMonitor;
  /** Opt-in in-memory request/response capture for the Portal details view. */
  capture?: CaptureStore;
  /** Client configuration files the Portal may update; defaults to the user's VS Code and Copilot CLI files. */
  clientTargets?: () => ClientTarget[];
  /** Operator-confirmed limits and capabilities set from the Portal. */
  overrides?: ModelOverrides;
  /** Bundled and locally refreshed model specifications from official documentation. */
  catalog?: ModelCatalogStore;
  /** Inference-only key written to VS Code by the one-click client setup. */
  clientKey?: string;
}
export function createGateway(options: GatewayOptions) {
  if (process.env.NODE_ENV === 'production') throw new Error('Phase 1 dev authentication must not run in production');
  const { config, ledger } = options;
  // Per-process token for benchmark requests issued through app.inject; it never leaves the process.
  const internalToken = `${randomUUID()}${randomUUID()}`;
  const internal = (headers: Record<string, unknown>) => headers['x-aigw-internal'] === internalToken;
  const authenticator: Authenticator = { authenticate: (headers, opts) => internal(headers) ? Promise.resolve('dev-local') : options.authenticator.authenticate(headers, opts) };
  const modelCall = (path: string) => path === '/v1/messages' || path === '/v1/responses' || path === '/v1/models' || path === '/v1/chat/completions';
  if (config.mode === 'azure' && !options.guard) throw new Error('Azure mode requires an authorized real-call guard');
  const app = Fastify({
    bodyLimit: 8 * 1024 * 1024, logController: new Fastify.LogController({ disableRequestLogging: true }),
    logger: options.logger ? { level: 'info', stream: options.logStream, redact: ['req', 'res', 'err', 'authorization', 'apiKey', 'token', 'body', 'headers'] } : false,
  });
  const identity = options.upstreamIdentity ?? new PortalUpstreamAuth(config);
  const compatibilitySettings = options.compatibilitySettings ?? new CompatibilitySettings();
  const connections = options.connections;
  // Connection-bound models never fall back to the default identity, keeping credentials separate.
  const usesConnection = (model: Model) => !!model.connection && model.connection !== 'default' ||
    !!connections?.all().some(c => c.id === 'default' && c.auth === 'browser');
  const auth = options.authorization ?? ((model: Model, signal: AbortSignal) => usesConnection(model)
    ? connections ? connections.authorize({ ...model, connection: model.connection ?? 'default' }, signal) : Promise.reject(new GatewayError(401, 'connection_login_required', 'This model uses an Azure connection that is not configured.'))
    : identity.authorize(model, signal));
  const prices = options.prices ?? [];
  const capture = options.capture ?? new CaptureStore();
  // Estimates are derived when read, so price corrections apply to history without rewriting the ledger.
  const withEstimates = (rows: Record<string, unknown>[]) => rows.map(row => {
    const model = config.models.find(m => m.id === row.model_id);
    const created = new Date(row.created_at instanceof Date || typeof row.created_at === 'string' ? row.created_at : Date.now());
    return { ...row, estimate: estimateCost(model, object(row.usage), created, prices, object(object(row.upstream_meta).billing)) };
  });
  let queued = 0;
  const writes = new Set<Promise<void>>();
  const spool = options.spool;
  const benchmarks = new BenchmarkRunner({ config, prices, store: options.maintenance?.db,
    inject: async (protocol, body) => {
      const r = await app.inject({ method: 'POST', url: `/v1/${protocol}`, headers: { 'x-aigw-internal': internalToken }, payload: body });
      return { status: r.statusCode, requestId: typeof r.headers['x-gateway-request-id'] === 'string' ? r.headers['x-gateway-request-id'] : null, body: r.body };
    },
    rows: async since => withEstimates(await ledger.list('dev-local', { since, purpose: 'benchmark', limit: MAX_LIST })) });
  app.addHook('onClose', async () => { identity.dispose(); await Promise.all(writes); await capture.flush(); });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof GatewayError) {
      void reply.code(error.status).send({ error: { type: error.code, message: error.message } });
    } else {
      const status = error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number' ? error.statusCode : 500;
      const malformed = status >= 400 && status < 500;
      void reply.code(malformed ? status : 500).send({ error: { type: malformed ? 'invalid_request' : 'internal_error', message: malformed ? 'Invalid JSON request or request size' : 'Gateway internal error' } });
      if (!malformed) app.log.error({ code: 'internal_error' }, 'Gateway request failed');
    }
  });
  app.addHook('onRequest', async (request, reply) => {
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.raw.socket.remoteAddress ?? ''))
      throw new GatewayError(403, 'loopback_required', 'Local development mode only accepts loopback peers');
    const path = request.raw.url?.split('?')[0] ?? '';
    const portal = path.startsWith('/portal/');
    if (portal) {
      reply.header('cache-control', 'no-store');
      const address = app.server.address();
      const port = address && typeof address !== 'string' ? address.port : config.port;
      const authority = `127.0.0.1:${port}`;
      if (request.headers.host !== authority || (request.headers.origin !== undefined && request.headers.origin !== `http://${authority}`))
        throw new GatewayError(403, 'browser_origin_denied', 'Portal requires the exact loopback origin');
      if (request.method === 'GET' && ['/portal/', '/portal/app.js', '/portal/app.css'].includes(path)) return;
      if (request.method !== 'GET' && request.headers.origin !== `http://${authority}`)
        throw new GatewayError(403, 'browser_origin_denied', 'Portal mutations require an exact same-origin browser request');
    } else if (request.headers.origin !== undefined) {
      throw new GatewayError(403, 'browser_origin_denied', 'Browser calls are disabled outside the local Portal');
    }
    await authenticator.authenticate(request.headers, { allowClientKey: !portal && modelCall(path) });
  });
  for (const [route, filename, contentType] of [
    ['/portal/', 'index.html', 'text/html; charset=utf-8'],
    ['/portal/app.js', 'app.js', 'text/javascript; charset=utf-8'],
    ['/portal/app.css', 'app.css', 'text/css; charset=utf-8'],
  ] as const) {
    app.get(route, async (_request, reply) => {
      reply.header('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
      reply.header('x-content-type-options', 'nosniff').header('cache-control', 'no-store');
      try { return reply.type(contentType).send(await readFile(resolve('portal-dist', filename))); }
      catch { throw new GatewayError(503, 'portal_not_built', 'Portal assets are unavailable. Run npm run build.'); }
    });
  }
  app.get('/portal/api/status', async () => ({
    mode: config.mode, database: options.databaseKind ?? (process.env.DATABASE_URL ? 'postgresql' : 'ephemeral'),
    upstreamIdentity: identity.status(),
    defaultConnectionAuth: connections?.all().find(c => c.id === 'default')?.auth,
    connectionsCount: connections ? connections.all().length : null,
    quota: options.guard?.snapshot() ?? null, compatibility: compatibilitySettings.snapshot(), prices,
    features: { paging: true, rateLimit: true, maintenance: !!options.maintenance, inventory: !!options.inventory, benchmark: true, connections: !!connections, discover: !!connections, modelCatalog: !!options.overrides, capture: true, clientSetup: true, reconcile: !!(options.costs && options.inventory), defaultConnectionSwitch: !!connections, quickAdd: !!(options.registry && options.inventory), costs: !!options.costs },
    costAlerts: options.costs?.alerts() ?? [],
    // Browser-login connections that serve models but are not signed in: calls to those models fail with 401.
    signInRequired: (connections?.list() ?? []).filter(c => c.auth === 'browser' && c.status.state !== 'connected')
      .map(c => ({ connectionId: c.id, label: c.label, state: c.status.state, models: config.models.filter(m => (m.connection ?? 'default') === c.id).map(m => m.id) }))
      .filter(c => c.models.length),
    spooled: spool?.pending ?? 0,
    models: config.models.map(m => ({ id: m.id, protocol: m.protocol, baseModel: m.baseModel, version: m.version, deployment: m.deployment, resource: m.resource, capabilities: m.capabilities,     limits: m.limits, stateful: m.stateful, connection: m.connection ?? 'default', source: options.registry?.isAdded(m.id) ? 'portal' : 'config', overridden: !!options.overrides?.has(m.id), catalog: options.overrides?.catalogFill(m.id) ?? null, thinkingBinding: supportsThinkingBinding(m), thinkingRecovery: supportsThinkingBinding(m) && compatibilitySettings.enabledFor(m.id) })),
  }));
      app.post('/portal/api/compatibility', async request => ({ compatibility: await compatibilitySettings.update(request.body, config.models.map(m => m.id)) }));
  app.post('/portal/api/quota', async request => {
    if (!options.guard) throw new GatewayError(409, 'quota_unavailable', 'Quota settings are available only in Azure mode.');
    const body = object(request.body);
    await options.guard.configureLimits(body.limits, body.confirmIncrease === true);
    return { quota: options.guard.snapshot() };
  });
  app.get('/portal/api/upstream-identity', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    return identity.status();
  });
  app.post('/portal/api/upstream-identity/start', async () => { identity.start(); return identity.status(); });
  app.post('/portal/api/upstream-identity/cancel', async () => { identity.cancel(); return identity.status(); });
  app.post('/portal/api/upstream-identity/disconnect', async () => { identity.disconnect(); return identity.status(); });
  app.get('/portal/api/requests', async (request, reply) => {
    const caller = await authenticator.authenticate(request.headers);
    const range = listOptions(request.query);
    try { return { data: withEstimates(await ledger.list(caller, range)), total: ledger.count ? await ledger.count(caller, range) : undefined }; }
    catch { app.log.error({ code: 'ledger_unavailable' }, 'Request records unavailable'); return reply.code(503).send({ error: { type: 'ledger_unavailable', message: 'Ledger unavailable' } }); }
  });
  const clientTargets = options.clientTargets ?? defaultClientTargets;
  const target = (kind: unknown) => {
    const t = clientTargets().find(x => x.kind === kind);
    if (!t) throw new GatewayError(404, 'client_not_found', 'Unknown client.');
    return t;
  };
  app.get('/portal/api/model-catalog/match', async request => {
    const q = object(request.query);
    const protocol = q.protocol === 'messages' || q.protocol === 'responses' ? q.protocol : null;
    if (typeof q.baseModel !== 'string' || !protocol) throw new GatewayError(400, 'invalid_request', 'baseModel and protocol (messages or responses) are required.');
    return { match: options.overrides?.match(q.baseModel, protocol) ?? null };
  });
  const needCatalog = () => { if (!options.catalog || !options.overrides) throw new GatewayError(409, 'catalog_unavailable', 'The model catalog is not configured.'); return { catalog: options.catalog, overrides: options.overrides }; };
  app.get('/portal/api/model-catalog', async () => needCatalog().catalog.state());
  /** Reads the fixed Microsoft Learn pages and applies the result to models whose values were not set by hand. */
  app.post('/portal/api/model-catalog/refresh', async () => {
    const { catalog, overrides } = needCatalog();
    const before = new Map(config.models.map(m => [m.id, JSON.stringify([m.limits, m.capabilities])]));
    const result = await catalog.refresh();
    overrides.setCatalog(catalog.entries());
    const updatedModels = config.models.filter(m => before.get(m.id) !== JSON.stringify([m.limits, m.capabilities])).map(m => m.id);
    const unmatched = config.models.filter(m => !overrides.has(m.id) && !overrides.match(m.baseModel, m.protocol)).map(m => m.id);
    return { ...catalog.state(), ...result, updatedModels, unmatched };
  });
  app.post('/portal/api/models/:id/client-settings', async request => {
    if (!options.overrides) throw new GatewayError(409, 'model_settings_unavailable', 'Model settings are not configured.');
    const m = await options.overrides.set(param(request), request.body);
    return { model: { id: m.id, limits: m.limits, capabilities: m.capabilities, overridden: options.overrides.has(m.id), catalog: options.overrides.catalogFill(m.id) } };
  });
  app.get('/portal/api/clients', async () => ({ clients: await Promise.all(clientTargets().map(t => planClient(t, config))) }));
  app.post('/portal/api/clients/apply', async request => {
    const body = object(request.body);
    if (body.confirm !== true) throw new GatewayError(400, 'confirmation_required', 'Confirm the change to the client configuration file.');
    return await applyClient(target(body.kind), config, body.hash);
  });
  // For pasting into VS Code's Language Models editor once: it is the only writer of VS Code's
  // encrypted secret storage. Inference-only, so it cannot unlock this Portal.
  app.get('/portal/api/clients/vscode-key', async () => {
    if (!options.clientKey) throw new GatewayError(404, 'client_key_unavailable', 'No client key in this mode.');
    return { key: options.clientKey };
  });
  app.post('/portal/api/clients/byok', async request => {
    const body = object(request.body);
    if (body.confirm !== true) throw new GatewayError(400, 'confirmation_required', 'Confirm the change to VS Code settings.');
    const t = target(body.kind);
    const { backup } = await enableByokSetting(t);
    return { plan: await planClient(t, config), backup };
  });
  app.get('/portal/api/capture', async () => await capture.state());
  app.post('/portal/api/capture/settings', async request => {
    const before = capture.settings;
    const next = await capture.update(request.body);
    if (next.retentionDays !== before.retentionDays || next.maxBytes !== before.maxBytes) await capture.cleanup();
    return await capture.state();
  });
  app.post('/portal/api/capture/cleanup', async () => { await capture.cleanup(); return await capture.state(); });
  app.post('/portal/api/capture/clear', async request => {
    if (object(request.body).confirm !== true) throw new GatewayError(400, 'confirmation_required', 'Confirm deletion of all stored request and response bodies.');
    await capture.clear();
    return await capture.state();
  });
  app.get('/portal/api/requests/:id/capture', async request => {
    const caller = await authenticator.authenticate(request.headers);
    return { capture: await capture.get(String(object(request.params).id), caller) };
  });
  app.get('/portal/api/requests.csv', async (request, reply) => {
    const caller = await authenticator.authenticate(request.headers);
    const range = { ...listOptions(request.query), limit: MAX_LIST };
    let rows;
    try { rows = withEstimates(await ledger.list(caller, range)); }
    catch { return reply.code(503).send({ error: { type: 'ledger_unavailable', message: 'Ledger unavailable' } }); }
    return reply.type('text/csv; charset=utf-8').header('content-disposition', `attachment; filename="ai-gateway-requests-${new Date().toISOString().slice(0, 10)}.csv"`).send('\ufeff' + toCsv(rows));
  });
  app.get('/portal/api/ledger', async () => {
    const m = options.maintenance;
    if (!m) throw new GatewayError(409, 'maintenance_unavailable', 'Ledger maintenance is not configured for this database.');
    return { retentionDays: m.retentionDays, lastPurge: m.lastPurge, oldest: await m.ledger.oldest('dev-local'), total: await m.ledger.count('dev-local'), backups: await m.backups(), spooled: spool?.pending ?? 0, database: options.databaseKind ?? null };
  });
  app.post('/portal/api/ledger/retention', async request => {
    if (!options.maintenance) throw new GatewayError(409, 'maintenance_unavailable', 'Ledger maintenance is not configured.');
    return { settings: await options.maintenance.setRetention(object(request.body)) };
  });
  app.post('/portal/api/ledger/purge', async request => {
    if (!options.maintenance) throw new GatewayError(409, 'maintenance_unavailable', 'Ledger maintenance is not configured.');
    if (object(request.body).confirm !== true) throw new GatewayError(400, 'confirmation_required', 'Confirm deletion of records older than the retention period.');
    return { deleted: await options.maintenance.applyRetention() };
  });
  app.post('/portal/api/ledger/backup', async () => {
    if (!options.maintenance) throw new GatewayError(409, 'maintenance_unavailable', 'Ledger maintenance is not configured.');
    return { backup: await options.maintenance.backup() };
  });
  app.post('/portal/api/ledger/flush', async () => {
    if (!spool) throw new GatewayError(409, 'spool_unavailable', 'No local write spool is configured.');
    return await spool.flush(ledger);
  });
  const needInventory = () => {
    if (!options.inventory) throw new GatewayError(409, 'inventory_unavailable', 'Resource inventory needs Azure mode.');
    return options.inventory;
  };
  const needConnections = () => {
    if (!connections) throw new GatewayError(409, 'connections_unavailable', 'Azure connections need Azure mode.');
    return connections;
  };
  const param = (request: { params: unknown }) => String(object(request.params).id);
  app.get('/portal/api/inventory', async () => await needInventory().state());
  app.post('/portal/api/inventory/sync', async request => {
    const id = object(request.body).connectionId;
    return await needInventory().sync(typeof id === 'string' ? id : undefined);
  });
  app.post('/portal/api/inventory/resources', async request => {
    const body = object(request.body);
    return await needInventory().setManual(body.resourceId, body.connectionId, body.action === 'remove' ? 'remove' : 'add');
  });
  app.post('/portal/api/inventory/settings', async request => await needInventory().setWrites(object(request.body).allowDeploymentWrites));
  app.get('/portal/api/inventory/models', async request => ({ models: await needInventory().accountModels(String(object(request.query).accountId ?? '')) }));
  app.post('/portal/api/inventory/deployments', async request => await needInventory().createDeployment(request.body));
  app.get('/portal/api/connections', async () => ({ connections: needConnections().list() }));
  app.post('/portal/api/connections', async request => ({ connections: await needConnections().add(request.body) }));
  app.get('/portal/api/connections/discover', async () => needConnections().discoveryView());
  app.post('/portal/api/connections/discover/start', async request => needConnections().discoverStart(request.body));
  app.post('/portal/api/connections/discover/cancel', async () => needConnections().discoverCancel());
  app.post('/portal/api/connections/discover/add', async request => await needConnections().discoverAdd(request.body));
  app.post('/portal/api/connections/settings', async request => ({ connections: await needConnections().setPersistLogins(request.body), persistLogins: needConnections().persistLogins }));
  app.post('/portal/api/connections/default/auth', async request => ({ connections: await needConnections().setDefaultAuth(request.body) }));
  app.post('/portal/api/connections/:id/remove', async request => ({ connections: await needConnections().remove(param(request), id => !!options.registry?.usesConnection(id) || !!options.inventory?.connectionInUse(id)) }));
  app.post('/portal/api/connections/:id/login', async request => ({ status: needConnections().start(param(request)) }));
  app.post('/portal/api/connections/:id/cancel', async request => ({ status: needConnections().cancel(param(request)) }));
  app.post('/portal/api/connections/:id/disconnect', async request => ({ status: needConnections().disconnect(param(request)) }));
  app.post('/portal/api/models', async request => {
    if (!options.registry) throw new GatewayError(409, 'registry_unavailable', 'Adding models needs Azure mode.');
    const model = await options.registry.addFromInventory(needInventory(), request.body);
    // Limits and capabilities left blank are filled from the official model catalog when known.
    options.overrides?.adopt(model);
    // Client files are not edited from here; the Portal shows entries for the user to merge.
    const generated = clientConfigs({ ...config, models: [model] });
    return { model, clients: { vscode: generated.vscode[0]!.models[0] ?? null, cli: generated.cli.models[0] ?? null, warnings: generated.warnings } };
  });
  app.post('/portal/api/models/:id/remove', async request => {
    if (!options.registry) throw new GatewayError(409, 'registry_unavailable', 'Removing models needs Azure mode.');
    await options.registry.remove(param(request), options.inventory);
    return { removed: param(request) };
  });
  const needCosts = () => { if (!options.costs) throw new GatewayError(409, 'costs_unavailable', 'Cost queries need Azure mode.'); return options.costs; };
  app.get('/portal/api/costs', async () => needCosts().state());
  app.post('/portal/api/costs/refresh', async request => {
    const id = object(request.body).connectionId;
    await needCosts().refresh(typeof id === 'string' ? id : undefined);
    return needCosts().state();
  });
  app.post('/portal/api/costs/threshold', async request => { const b = object(request.body); return await needCosts().setThreshold(String(b.connectionId ?? ''), b.threshold ?? null); });
  app.get('/portal/api/costs/reconcile', async request => {
    const costs = needCosts();
    const connectionId = String(object(request.query).connectionId ?? '');
    needConnections().get(connectionId);
    const month = costMonth();
    const caller = await authenticator.authenticate(request.headers);
    const rows = withEstimates(await ledger.list(caller, { since: new Date(`${month}-01T00:00:00Z`), limit: MAX_LIST }));
    return reconcile({ connectionId, month, cost: costs.result(connectionId), accounts: options.inventory?.snapshot()?.accounts ?? [], models: config.models, rows, ledgerTruncated: rows.length >= MAX_LIST });
  });
  app.post('/portal/api/costs/ack', async request => await needCosts().acknowledge(String(object(request.body).connectionId ?? '')));
  app.get('/portal/api/benchmarks', async () => ({ runs: await benchmarks.list(), limits: BenchmarkRunner.limits }));
  app.post('/portal/api/benchmarks/estimate', async request => benchmarks.estimate(request.body));
  app.post('/portal/api/benchmarks', async request => { const runs = await benchmarks.start(request.body); return { run: runs[0], runs }; });
  app.post('/portal/api/benchmarks/:id/cancel', async request => ({ run: benchmarks.cancel(String(object(request.params).id)) }));
  app.get('/health', async () => ({ status: 'ok', mode: 'dev-local', upstream: config.mode }));
  app.get('/v1/models', async () => ({
    object: 'list',
    data: config.models.map(m => ({ id: m.id, object: 'model', owned_by: 'ai-gateway', protocol: m.protocol, base_model: m.baseModel, version: m.version, capabilities: m.capabilities, limits: m.limits, stateful: m.stateful })),
  }));
  app.get('/admin/requests', async (request, reply) => {
    const caller = await authenticator.authenticate(request.headers);
    const range = listOptions(request.query);
    try { return { data: withEstimates(await ledger.list(caller, range)), total: ledger.count ? await ledger.count(caller, range) : undefined }; }
    catch { app.log.error({ code: 'ledger_unavailable' }, 'Request records unavailable'); return reply.code(503).send({ error: { type: 'ledger_unavailable', message: 'Ledger unavailable' } }); }
  });
  app.post('/v1/chat/completions', async () => { throw new GatewayError(501, 'unsupported_protocol', 'Chat Completions is not implemented'); });

  for (const protocol of ['messages', 'responses'] as const) {
    for (const path of [`/v1/${protocol}`, `/portal/api/${protocol}`]) {
    app.post(path, async (request, reply) => {
      const caller = await authenticator.authenticate(request.headers, { allowClientKey: modelCall(path) });
      const input = request.body;
      const id = input && typeof input === 'object' && 'model' in input ? input.model : undefined;
      const model = config.models.find(m => m.id === id);
      if (!model) throw new GatewayError(400, 'unknown_model', 'Choose a configured platform model ID');
      if (model.protocol !== protocol) throw new GatewayError(400, 'unsupported_protocol', 'Model does not support this protocol');
      const beta = typeof request.headers['anthropic-beta'] === 'string' ? request.headers['anthropic-beta'] : undefined;
      const prepared = prepare(model, input);
      const recovery = planThinking(model, prepared, beta, compatibilitySettings.enabledFor(model.id));
      const body = recovery.body;
      if (body.previous_response_id !== undefined) {
        if (typeof body.previous_response_id !== 'string') throw new GatewayError(400, 'invalid_request', 'previous_response_id must be a string');
        let affinity;
        try { affinity = await ledger.affinity(body.previous_response_id, caller); }
        catch { throw new GatewayError(503, 'affinity_unavailable', 'Cannot safely resolve response affinity'); }
        if (!affinity || affinity.model_id !== model.id || affinity.route_key !== routeKey(model))
          throw new GatewayError(409, 'response_affinity_mismatch', 'Prior response is unknown, expired, belongs to another caller, or uses another deployment');
      }
      const requestId = randomUUID(), attemptId = randomUUID(), start = performance.now();
      const observation = new Observation(protocol, start);
      const cap = capture.start(attemptId, caller, { method: request.method, url: request.url, headers: request.headers, body: input });
      let status = 'failed', errorCode: string | null = null, httpStatus: number | null = null;
      let ttfb: number | null = null, upstreamRequestId: string | null = null;
      let upstreamHeaders: { servedModel: string | null; region: string | null; processedTier: string | null; rateLimit: RateLimit | null } | null = null;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort('timeout'), config.timeoutMs);
      const disconnect = () => { if (!reply.raw.writableEnded) controller.abort('cancelled'); };
      reply.raw.on('close', disconnect);
      request.raw.on('aborted', disconnect);
      const signal = controller.signal;
      try {
        // Credentials can fail without consuming a paid upstream attempt.
        const authorization = await auth(model, signal);
        await options.guard?.reserve(model, body);
        const headers: Record<string, string> = { 'content-type': 'application/json', accept: body.stream ? 'text/event-stream' : 'application/json' };
        if (authorization) headers.authorization = authorization;
        if (protocol === 'messages') {
          headers['anthropic-version'] = typeof request.headers['anthropic-version'] === 'string' ? request.headers['anthropic-version'] : '2023-06-01';
          if (recovery.beta) headers['anthropic-beta'] = recovery.beta;
        }
        const payload = JSON.stringify(body);
        cap?.upstream(model.endpoint, headers, payload);
        const upstream = await fetch(model.endpoint, { method: 'POST', headers, body: payload, signal, redirect: 'error' });
        cap?.response(upstream.status, upstream.headers, upstream.ok && body.stream === true);
        httpStatus = upstream.status;
        upstreamRequestId = safeId(upstream.headers.get('request-id') ?? upstream.headers.get('x-request-id'));
        upstreamHeaders = { servedModel: safeLabel(upstream.headers.get('x-ms-served-model')), region: safeLabel(upstream.headers.get('x-ms-region')), processedTier: safeLabel(upstream.headers.get('azureai-processed-tier')), rateLimit: rateLimit(upstream.headers) };
        reply.header('x-gateway-request-id', requestId).header('x-gateway-attempt-id', attemptId);
        if (upstreamRequestId) reply.header('x-upstream-request-id', upstreamRequestId);
        if (upstream.status === 401) { if (usesConnection(model)) connections?.rejected({ ...model, connection: model.connection ?? 'default' }); else identity.upstreamRejected(authorization); }
        if (!upstream.ok) {
          let value: unknown;
          try { const raw = await readBounded(upstream, 1024 * 1024); cap?.body(raw); value = JSON.parse(raw); }
          catch (e) { if (signal.aborted) throw e; value = null; }
          const error = safeUpstreamError(value, upstream.status, { policy: recovery.policy, clientMode: recovery.clientMode, recoveryEnabled: recovery.recoveryEnabled, supported: supportsThinkingBinding(model) });
          errorCode = error.code;
          const retryAfter = upstream.headers.get('retry-after');
          if (retryAfter && /^\d{1,8}$/.test(retryAfter)) reply.header('retry-after', retryAfter);
          return reply.code(upstream.status).send({ type: 'error', error: { type: error.code, message: error.message } });
        }
        if (body.stream !== true) {
          const text = await readBounded(upstream, 8 * 1024 * 1024, () => { ttfb ??= performance.now() - start; });
          cap?.body(text);
          const parsed: unknown = JSON.parse(text);
          observation.json(parsed);
          await bind();
          status = observation.terminal === 'success' ? 'success' : observation.terminal === 'failed' ? 'failed' : 'upstream_incomplete';
          if (observation.terminal === 'failed') errorCode = 'upstream_response_failed';
          return reply.code(upstream.status).type('application/json').send(text);
        }
        if (!upstream.headers.get('content-type')?.includes('text/event-stream') || !upstream.body)
          throw new GatewayError(502, 'invalid_upstream_stream', 'Upstream did not return SSE');
        const parser = new SseParser(event => observation.event(event));
        reply.hijack();
        const outgoingHeaders: Record<string, string | string[] | number> = {};
        for (const [name, value] of Object.entries(reply.getHeaders())) if (value !== undefined) outgoingHeaders[name] = value;
        reply.raw.writeHead(upstream.status, {
          ...outgoingHeaders, 'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no',
        });
        reply.raw.flushHeaders();
        const reader = upstream.body.getReader();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            ttfb ??= performance.now() - start;
            observation.markRead();
            parser.push(value);
            cap?.body(value);
            if (!reply.raw.write(value)) await once(reply.raw, 'drain', { signal });
          }
          parser.finish();
          if (!observation.terminal) throw new GatewayError(502, 'upstream_stream_truncated', 'Stream ended without a native terminal event');
          await bind();
          status = observation.terminal === 'success' ? 'success' : observation.terminal === 'failed' ? 'failed' : 'upstream_incomplete';
          if (observation.terminal === 'failed') errorCode = 'upstream_response_failed';
          reply.raw.end();
        } finally {
          try { await reader.cancel(); } finally { reader.releaseLock(); }
        }
      } catch (e) {
        if (signal.aborted) {
          status = signal.reason === 'timeout' ? 'timeout' : 'cancelled';
          errorCode = status;
        } else errorCode = e instanceof GatewayError ? e.code : 'upstream_connection_failed';
        controller.abort(errorCode);
        if (reply.raw.headersSent) reply.raw.destroy();
        else if (!reply.raw.destroyed) {
          const code = signal.reason === 'timeout' ? 504 : e instanceof GatewayError ? e.status : 502;
          await reply.code(code).send({ error: { type: errorCode, message: e instanceof GatewayError ? e.message : 'Upstream connection or stream failed; no retry performed' } });
        }
        app.log.warn({ code: errorCode, requestId, attemptId }, 'Inference attempt did not complete');
      } finally {
        clearTimeout(timer);
        cap?.finish();
        reply.raw.off('close', disconnect);
        request.raw.off('aborted', disconnect);
        const attempt: Attempt = { requestId, attemptId, caller, model, status, httpStatus, errorCode, upstreamRequestId, ttfbMs: ttfb, firstContentMs: observation.firstContentMs, durationMs: performance.now() - start, completeness: observation.completeness, usage: observation.usage, purpose: internal(request.headers) ? 'benchmark' : config.mode === 'azure' ? 'acceptance' : 'inference',
          thinking: protocol === 'messages' ? { clientMode: recovery.clientMode, policy: recovery.policy, recoveryEnabled: recovery.recoveryEnabled, droppedThinking: observation.droppedThinking, transformations: observation.transformations } : null,
          lastContentMs: observation.lastContentMs, streamStats: observation.streamStats,
          upstreamMeta: upstreamHeaders ? { ...upstreamHeaders, billing: observation.billing } : null };
        if (queued >= 1000) {
          app.log.error({ code: 'ledger_queue_full', requestId, attemptId }, 'Usage record queued to the local spool');
          void spool?.append(attempt).catch(() => { app.log.error({ code: 'spool_write_failed', requestId, attemptId }, 'Usage record not persisted'); });
        }
        else {
          queued++;
          const write = ledger.record(attempt).catch(async () => {
            if (spool) {
              try { await spool.append(attempt); app.log.warn({ code: 'ledger_write_spooled', requestId, attemptId }, 'Usage record kept in the local spool'); return; }
              catch { /* fall through to the error below */ }
            }
            app.log.error({ code: 'ledger_write_failed', requestId, attemptId }, 'Usage record not persisted');
          }).finally(() => { queued--; writes.delete(write); });
          writes.add(write);
        }
      }
      async function bind(): Promise<void> {
        if (protocol === 'responses' && model!.stateful && body.store !== false && observation.responseId) {
          try { await ledger.bind(observation.responseId, caller, model!.id, routeKey(model!)); }
          catch { throw new GatewayError(503, 'affinity_write_failed', 'Cannot retain response affinity safely'); }
        }
      }
    });
    }
  }
  return app;
}
function listOptions(query: unknown): ListOptions {
  const q = object(query);
  const limit = typeof q.limit === 'string' && /^\d{1,6}$/.test(q.limit) ? Math.min(Number(q.limit), MAX_LIST) : undefined;
  const offset = typeof q.offset === 'string' && /^\d{1,7}$/.test(q.offset) ? Number(q.offset) : undefined;
  const model = typeof q.model === 'string' && q.model && q.model !== 'all' ? q.model.slice(0, 200) : undefined;
  const status: ListOptions['status'] = q.status === 'ok' ? 'ok' : q.status === 'error' ? 'error' : undefined;
  const base = { limit, offset, model, status };
  if (q.since === undefined) return base;
  const since = typeof q.since === 'string' ? new Date(q.since) : new Date(Number.NaN);
  if (Number.isNaN(since.getTime())) throw new GatewayError(400, 'invalid_request', 'since must be an ISO date-time');
  return { ...base, since };
}
function safeId(id: string | null): string | null { return id && /^[a-zA-Z0-9_-]{1,200}$/.test(id) ? id : null; }
function count(value: string | null): number | null { return value && /^\d{1,12}$/.test(value) ? Number(value) : null; }
function rateLimit(h: Headers): RateLimit | null {
  const r: RateLimit = {
    limitRequests: count(h.get('x-ratelimit-limit-requests')), remainingRequests: count(h.get('x-ratelimit-remaining-requests')),
    limitTokens: count(h.get('x-ratelimit-limit-tokens')), remainingTokens: count(h.get('x-ratelimit-remaining-tokens')),
    resetRequests: safeLabel(h.get('x-ratelimit-reset-requests')), resetTokens: safeLabel(h.get('x-ratelimit-reset-tokens')),
  };
  return Object.values(r).some(v => v !== null) ? r : null;
}
function safeLabel(value: string | null): string | null { return value && /^[A-Za-z0-9_.: -]{1,100}$/.test(value) ? value : null; }
async function readBounded(response: Response, limit: number, first?: () => void): Promise<string> {
  if (!response.body) throw new GatewayError(502, 'empty_upstream_body', 'Upstream returned an empty body');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      first?.();
      size += value.length;
      if (size > limit) throw new GatewayError(502, 'upstream_body_too_large', 'Upstream JSON exceeds the non-streaming limit');
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally { try { await reader.cancel(); } finally { reader.releaseLock(); } }
}
