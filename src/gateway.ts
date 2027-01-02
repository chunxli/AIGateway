import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { supportsThinkingBinding, type Config, type Model } from './config.ts';
import { type Database, type Ledger, type Attempt, type ListOptions, type RateLimit, MAX_LIST, routeKey } from './db/ledger.ts';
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
import { CaptureStore, type CaptureHandle } from './capture.ts';
import { readBounded } from './http-read.ts';
import { registerMediaRoutes } from './media.ts';
import type { UsagePolicy } from './usage-policy.ts';
import { AdapterRegistry, foundryAdapter, type Protocol, type ProviderAdapter } from './adapters/index.ts';
import { reconcile } from './reconcile.ts';
import { month as costMonth } from './costs.ts';
import { GatewayError, planThinking, prepare, safeUpstreamError, type ThinkingPlan } from './providers.ts';
import { CompatibilitySettings } from './compatibility-settings.ts';
import { estimateCost, type Price } from './pricing.ts';
import { Observation, object } from './observation.ts';
import { SseParser } from './sse.ts';
import { clientKey, validSecret } from './secrets.ts';
import type { RealGuard } from './real-guard.ts';
import { PortalUpstreamAuth } from './upstream-auth.ts';

export interface AuthOptions { /** Also accept the inference-only client key (model calls under /v1). */ allowClientKey?: boolean }
export interface Authenticator { authenticate(headers: Record<string, unknown>, options?: AuthOptions): Promise<string> }
/**
 * Online deployment behind a TLS-terminating ingress: any peer may connect, API callers are verified
 * by the configured authenticator, and the Portal (when enabled) accepts only its public origin and
 * the administrator identity from `portalAuthenticator`.
 */
export interface OnlineNetwork {
  kind: 'online'; publicOrigin: string; portalAuthenticator?: Authenticator;
  /** Additional "METHOD /route" pairs served online, registered by the online assembly. */
  routes?: readonly string[];
  /** Of those, routes that take no credentials (they authenticate the request themselves). */
  publicRoutes?: readonly string[];
}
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
  /** Graceful stop requested by the installer (full local key only), so queued ledger writes are kept. */
  onShutdown?: () => void;
  /** Extra provider adapters; Foundry is built in. Every configured model must have one. */
  adapters?: ProviderAdapter[];
  /** Local (default): loopback peers and the local key. Online: see OnlineNetwork. */
  network?: OnlineNetwork;
  /** Online readiness check for /readyz, e.g. a database ping. */
  ready?: () => Promise<boolean>;
  /** Online per-app admission (allowed models, rate limits, budgets) and usage accounting. */
  policy?: UsagePolicy;
  /** Online: image, speech, transcription and video APIs (src/media.ts). */
  media?: boolean;
  /** Database for video job ownership; video routes need it. */
  mediaDb?: Database;
  /** Online: trusted issuers with their limits and today's usage, for the Portal's read-only view. */
  onlineApps?: () => Promise<unknown[]>;
}
export function createGateway(options: GatewayOptions) {
  const online = options.network?.kind === 'online' ? options.network : undefined;
  if (process.env.NODE_ENV === 'production' && !online) throw new Error('Phase 1 dev authentication must not run in production');
  const { config, ledger } = options;
  // Per-process token for benchmark requests issued through app.inject; it never leaves the process.
  const internalToken = `${randomUUID()}${randomUUID()}`;
  const internal = (headers: Record<string, unknown>) => headers['x-aigw-internal'] === internalToken;
  const authenticator: Authenticator = { authenticate: (headers, opts) => internal(headers) ? Promise.resolve('dev-local') : options.authenticator.authenticate(headers, opts) };
  // Online, Portal routes use the administrator identity from the hosting platform instead.
  const portalAuthenticator: Authenticator = online
    ? { authenticate: headers => online.portalAuthenticator ? online.portalAuthenticator.authenticate(headers) : Promise.reject(new GatewayError(404, 'not_found', 'The Portal is not enabled')) }
    : authenticator;
  // The caller is resolved once per request by the onRequest hook and read by the routes.
  const callers = new WeakMap<FastifyRequest, string>();
  const callerOf = (request: FastifyRequest): string => {
    const caller = callers.get(request);
    if (!caller) throw new GatewayError(401, 'unauthorized', 'Authentication required');
    return caller;
  };
  const modelCall = (path: string) => path === '/v1/messages' || path === '/v1/responses' || path === '/v1/models' || path === '/v1/chat/completions';
  // Locally, real calls need the acceptance guard; online, per-app limits take its place.
  if (config.mode === 'azure' && !options.guard && !online) throw new Error('Azure mode requires an authorized real-call guard');
  const app = Fastify({
    // Room for several base64 images in one request (Responses input_image data URLs).
    bodyLimit: 16 * 1024 * 1024, logController: new Fastify.LogController({ disableRequestLogging: true }),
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
  const adapters = new AdapterRegistry([
    foundryAdapter({
      authorize: auth,
      rejected: (model, authorization) => { if (usesConnection(model)) connections?.rejected({ ...model, connection: model.connection ?? 'default' }); else identity.upstreamRejected(authorization); },
    }),
    ...(options.adapters ?? []),
  ]);
  adapters.check(config.models);
  const prices = options.prices ?? [];
  const capture = options.capture ?? new CaptureStore();
  // Estimates are derived when read, so price corrections apply to history without rewriting the ledger.
  const withEstimates = (rows: Record<string, unknown>[]) => {
    // One lookup table per call: lists and exports can hold up to MAX_LIST rows.
    const byId = new Map(config.models.map(m => [m.id, m]));
    return rows.map(row => withEstimate(row, byId.get(String(row.model_id))));
  };
  const withEstimate = (row: Record<string, unknown>, model: Model | undefined) => {
    const created = new Date(row.created_at instanceof Date || typeof row.created_at === 'string' ? row.created_at : Date.now());
    return { ...row, estimate: estimateCost(model, object(row.usage), created, prices, object(object(row.upstream_meta).billing)) };
  };
  let queued = 0;
  const writes = new Set<Promise<void>>();
  const spool = options.spool;
  const benchmarks = new BenchmarkRunner({ config, prices, store: options.maintenance?.db,
    inject: async (protocol, body) => {
      const r = await app.inject({ method: 'POST', url: `/v1/${protocol}`, headers: { 'x-aigw-internal': internalToken }, payload: body });
      return { status: r.statusCode, requestId: typeof r.headers['x-gateway-request-id'] === 'string' ? r.headers['x-gateway-request-id'] : null, body: r.body };
    },
    // Pending ledger writes are awaited so the summary counts every attempt of the run.
    rows: async since => { await Promise.all([...writes]); return withEstimates(await ledger.list('dev-local', { since, purpose: 'benchmark', limit: MAX_LIST })); } });
  app.addHook('onClose', async () => { identity.dispose(); await Promise.all(writes); await capture.flush(); });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof GatewayError) {
      if (error.retryAfter !== undefined) reply.header('retry-after', String(error.retryAfter));
      void reply.code(error.status).send({ error: { type: error.code, message: error.message } });
    } else {
      const status = error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number' ? error.statusCode : 500;
      const malformed = status >= 400 && status < 500;
      void reply.code(malformed ? status : 500).send({ error: { type: malformed ? 'invalid_request' : 'internal_error', message: malformed ? 'Invalid JSON request or request size' : 'Gateway internal error' } });
      if (!malformed) app.log.error({ code: 'internal_error' }, 'Gateway request failed');
    }
  });
  app.addHook('onRequest', async (request, reply) => {
    if (!online && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.raw.socket.remoteAddress ?? ''))
      throw new GatewayError(403, 'loopback_required', 'Local development mode only accepts loopback peers');
    // Decide by the route Fastify matched, not the raw URL: the router decodes percent-escapes, so
    // a raw check would let /%70ortal/... reach Portal handlers without the Portal's origin rules.
    const raw = request.raw.url?.split('?')[0] ?? '';
    const path = request.routeOptions.url ?? decodedPath(raw);
    if (online) {
      // Only routes that make sense for a shared deployment exist online; local features that write
      // local files, start interactive sign-ins or store request bodies are never reachable.
      const key = `${request.method} ${path}`;
      if (!ONLINE_ROUTES.has(key) && !online.routes?.includes(key)) throw new GatewayError(404, 'not_found', 'Not found');
      // Liveness and readiness probes: no credentials, no details in the answer. The site root
      // only redirects to the Portal (after sign-in the platform may return the browser to "/").
      if (path === '/healthz' || path === '/readyz' || path === '/' || path === '/portal') return;
      if (online.publicRoutes?.includes(key)) return;
    }
    const portal = path.startsWith('/portal/');
    if (portal) {
      reply.header('cache-control', 'no-store');
      let origin: string;
      if (online) origin = online.publicOrigin;
      else {
        const address = app.server.address();
        origin = `http://127.0.0.1:${address && typeof address !== 'string' ? address.port : config.port}`;
      }
      if (request.headers.host !== new URL(origin).host || (request.headers.origin !== undefined && request.headers.origin !== origin))
        throw new GatewayError(403, 'browser_origin_denied', 'Portal requires its exact origin');
      if (request.method === 'GET' && ['/portal/', '/portal/app.js', '/portal/app.css'].includes(path)) return;
      if (request.method !== 'GET' && request.headers.origin !== origin)
        throw new GatewayError(403, 'browser_origin_denied', 'Portal mutations require an exact same-origin browser request');
    } else if (request.headers.origin !== undefined) {
      throw new GatewayError(403, 'browser_origin_denied', 'Browser calls are disabled outside the Portal');
    }
    callers.set(request, portal
      ? await portalAuthenticator.authenticate(request.headers)
      : await authenticator.authenticate(request.headers, { allowClientKey: modelCall(path) }));
  });
  if (online) {
    app.get('/healthz', async () => ({ status: 'ok' }));
    app.get('/', async (_request, reply) => reply.redirect('/portal/', 302));
    app.get('/portal', async (_request, reply) => reply.redirect('/portal/', 302));
    app.get('/readyz', async (_request, reply) => (await options.ready?.().catch(() => false) ?? true) ? { status: 'ready' } : reply.code(503).send({ status: 'not_ready' }));
  }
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
  const localStatus = () => ({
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
  });
  // Online: no local identity, quota, subscriptions or client setup; the Portal session comes from
  // the platform's sign-in and settings are managed by deployment, so the Portal is read-only.
  app.get('/portal/api/status', async () => online
    ? { ...localStatus(), online: true, auth: 'entra', database: 'postgresql', upstreamIdentity: undefined, defaultConnectionAuth: undefined, connectionsCount: null, quota: null, costAlerts: [], signInRequired: [], features: { paging: true, rateLimit: true, online: true } }
    : localStatus());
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
  // The Portal and local scripts read the same request list.
  const listRequests = async (request: FastifyRequest, reply: FastifyReply) => {
    const caller = callerOf(request);
    const range = scopeFor(caller, request.query);
    try { return { data: withEstimates(await ledger.list(caller, range)), total: ledger.count ? await ledger.count(caller, range) : undefined }; }
    catch { app.log.error({ code: 'ledger_unavailable' }, 'Request records unavailable'); return reply.code(503).send({ error: { type: 'ledger_unavailable', message: 'Ledger unavailable' } }); }
  };
  app.get('/portal/api/requests', listRequests);
  // Online administrators see every caller's records (optionally one app's); everyone else their own.
  function scopeFor(caller: string, query: unknown): ListOptions {
    const range = listOptions(query);
    if (!online || !caller.startsWith('admin:')) return range;
    const app = object(query).app;
    if (app !== undefined && (typeof app !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(app))) throw new GatewayError(400, 'invalid_request', 'app must be an app ID');
    return { ...range, allCallers: true, ...(typeof app === 'string' ? { app } : {}) };
  }
  app.get('/portal/api/apps', async () => {
    if (!options.onlineApps) throw new GatewayError(404, 'not_found', 'Not found');
    return { apps: await options.onlineApps() };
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
    const caller = callerOf(request);
    return { capture: await capture.get(String(object(request.params).id), caller) };
  });
  app.get('/portal/api/requests.csv', async (request, reply) => {
    const caller = callerOf(request);
    const range = { ...scopeFor(caller, request.query), limit: MAX_LIST };
    let rows, total;
    try { rows = withEstimates(await ledger.list(caller, range)); total = rows.length < MAX_LIST ? rows.length : await ledger.count?.(caller, range); }
    catch { return reply.code(503).send({ error: { type: 'ledger_unavailable', message: 'Ledger unavailable' } }); }
    // The export holds at most MAX_LIST rows; the Portal tells the user when more matched.
    if (total !== undefined && total > rows.length) reply.header('x-aigw-truncated', String(rows.length));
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
    const caller = callerOf(request);
    const rows = withEstimates(await ledger.list(caller, { since: new Date(`${month}-01T00:00:00Z`), limit: MAX_LIST }));
    return reconcile({ connectionId, month, cost: costs.result(connectionId), accounts: options.inventory?.snapshot()?.accounts ?? [], models: config.models, rows, ledgerTruncated: rows.length >= MAX_LIST });
  });
  app.post('/portal/api/costs/ack', async request => await needCosts().acknowledge(String(object(request.body).connectionId ?? '')));
  app.get('/portal/api/benchmarks', async () => ({ runs: await benchmarks.list(), limits: BenchmarkRunner.limits }));
  app.post('/portal/api/benchmarks/estimate', async request => benchmarks.estimate(request.body));
  app.post('/portal/api/benchmarks', async request => { const runs = await benchmarks.start(request.body); return { run: runs[0], runs }; });
  app.post('/portal/api/benchmarks/:id/cancel', async request => ({ run: benchmarks.cancel(String(object(request.params).id)) }));
  app.get('/health', async () => ({ status: 'ok', mode: 'dev-local', upstream: config.mode }));
  app.post('/admin/shutdown', async (_request, reply) => {
    if (!options.onShutdown) throw new GatewayError(404, 'not_found', 'Shutdown is not available in this process');
    await reply.code(202).send({ status: 'stopping' });
    setImmediate(options.onShutdown);
  });
  app.get('/v1/models', async () => ({
    object: 'list',
    data: config.models.map(m => ({ id: m.id, object: 'model', owned_by: 'ai-gateway', protocol: m.protocol, base_model: m.baseModel, version: m.version, capabilities: m.capabilities, limits: m.limits, stateful: m.stateful })),
  }));
  app.get('/admin/requests', listRequests);
  app.post('/v1/chat/completions', async () => { throw new GatewayError(501, 'unsupported_protocol', 'Chat Completions is not implemented'); });

  /** Validates the client request and resolves its model, thinking plan and response affinity. */
  async function resolveInference(protocol: Protocol, request: FastifyRequest) {
    const caller = callerOf(request);
    const input = request.body;
    const id = input && typeof input === 'object' && 'model' in input ? input.model : undefined;
    const model = config.models.find(m => m.id === id);
    if (!model) throw new GatewayError(400, 'unknown_model', 'Choose a configured platform model ID');
    if (model.protocol !== protocol) throw new GatewayError(400, 'unsupported_protocol', 'Model does not support this protocol');
    const beta = typeof request.headers['anthropic-beta'] === 'string' ? request.headers['anthropic-beta'] : undefined;
    const recovery = planThinking(model, prepare(model, input), beta, compatibilitySettings.enabledFor(model.id));
    const body = recovery.body;
    if (body.previous_response_id !== undefined) {
      if (typeof body.previous_response_id !== 'string') throw new GatewayError(400, 'invalid_request', 'previous_response_id must be a string');
      let affinity;
      try { affinity = await ledger.affinity(body.previous_response_id, caller); }
      catch { throw new GatewayError(503, 'affinity_unavailable', 'Cannot safely resolve response affinity'); }
      if (!affinity || affinity.model_id !== model.id || affinity.route_key !== routeKey(model))
        throw new GatewayError(409, 'response_affinity_mismatch', 'Prior response is unknown, expired, belongs to another caller, or uses another deployment');
    }
    return { caller, model, input, recovery, body };
  }

  /** Sends the one upstream attempt (never retried) and records its identifying headers. */
  async function callUpstream(run: Run, request: FastifyRequest, reply: FastifyReply): Promise<Response> {
    const { model, body, recovery, signal } = run;
    const adapter = adapters.get(model);
    // Credentials can fail without consuming a paid upstream attempt.
    const target = await adapter.target(model, { protocol: run.protocol, stream: body.stream === true, clientHeaders: request.headers, ...(recovery.beta ? { beta: recovery.beta } : {}), signal });
    const payload = JSON.stringify(body);
    await options.guard?.reserve(model, body, payload);
    run.cap?.upstream(target.url, target.headers, payload);
    const upstream = await fetch(target.url, { method: 'POST', headers: target.headers, body: payload, signal, redirect: 'error' });
    run.cap?.response(upstream.status, upstream.headers, upstream.ok && body.stream === true);
    run.httpStatus = upstream.status;
    run.upstreamRequestId = safeId(upstream.headers.get('request-id') ?? upstream.headers.get('x-request-id'));
    run.upstreamHeaders = { servedModel: safeLabel(upstream.headers.get('x-ms-served-model')), region: safeLabel(upstream.headers.get('x-ms-region')), processedTier: safeLabel(upstream.headers.get('azureai-processed-tier')), rateLimit: rateLimit(upstream.headers) };
    reply.header('x-gateway-request-id', run.requestId).header('x-gateway-attempt-id', run.attemptId);
    if (run.upstreamRequestId) reply.header('x-upstream-request-id', run.upstreamRequestId);
    if (upstream.status === 401) adapter.rejected?.(model, target);
    return upstream;
  }

  /** Upstream error: a sanitized error with the upstream status; the raw body goes only to the capture. */
  async function forwardError(run: Run, upstream: Response, reply: FastifyReply) {
    let value: unknown;
    try { const raw = await readBounded(upstream, 1024 * 1024); run.cap?.body(raw); value = JSON.parse(raw); }
    catch (e) { if (run.signal.aborted) throw e; value = null; }
    const { recovery } = run;
    const error = safeUpstreamError(value, upstream.status, { policy: recovery.policy, clientMode: recovery.clientMode, recoveryEnabled: recovery.recoveryEnabled, supported: supportsThinkingBinding(run.model) });
    run.errorCode = error.code;
    const retryAfter = upstream.headers.get('retry-after');
    if (retryAfter && /^\d{1,8}$/.test(retryAfter)) reply.header('retry-after', retryAfter);
    return reply.code(upstream.status).send({ type: 'error', error: { type: error.code, message: error.message } });
  }

  async function forwardJson(run: Run, upstream: Response, reply: FastifyReply) {
    const text = await readBounded(upstream, 8 * 1024 * 1024, () => { run.ttfb ??= performance.now() - run.start; run.touch(); });
    run.cap?.body(text);
    let parsed: unknown;
    try { parsed = JSON.parse(text); }
    catch { throw new GatewayError(502, 'invalid_upstream_json', 'Upstream returned a successful response that is not valid JSON'); }
    run.observation.json(parsed);
    await bindAffinity(run);
    settle(run);
    return reply.code(upstream.status).type('application/json').send(text);
  }

  /** Forwards SSE bytes unchanged with backpressure while observing usage and the terminal event. */
  async function forwardStream(run: Run, upstream: Response, reply: FastifyReply): Promise<void> {
    if (!upstream.headers.get('content-type')?.includes('text/event-stream') || !upstream.body)
      throw new GatewayError(502, 'invalid_upstream_stream', 'Upstream did not return SSE');
    const { observation, requestId, attemptId, signal } = run;
    // The parser only observes; a parse failure must never change or stop the forwarded bytes.
    // An event it cannot read is skipped (framing continues, so the terminal event is still seen);
    // a framing failure stops observation for the rest of the stream.
    let unreadable = 0, observed = true;
    const parser = new SseParser(event => { try { observation.event(event); } catch { unreadable++; } });
    const observe = (step: () => void) => {
      if (!observed) return;
      try { step(); }
      catch { observed = false; app.log.warn({ code: 'stream_observation_failed', requestId, attemptId }, 'Stream forwarded without observation'); }
    };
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
        run.ttfb ??= performance.now() - run.start;
        run.touch();
        observation.markRead();
        observe(() => parser.push(value));
        run.cap?.body(value);
        if (!reply.raw.write(value)) { await once(reply.raw, 'drain', { signal }); run.touch(); }
      }
      if (!observed) {
        // Every byte reached the client; only the Gateway's own accounting is incomplete.
        run.status = 'failed'; run.errorCode = 'stream_observation_failed';
        reply.raw.end();
        return;
      }
      // EOF in the middle of an event is a truncated stream, not an observation problem.
      try { parser.finish(); }
      catch { throw new GatewayError(502, 'upstream_stream_truncated', 'Stream ended inside an event'); }
      if (unreadable) app.log.warn({ code: 'stream_event_unreadable', requestId, attemptId, count: unreadable }, 'Stream events skipped by observation');
      if (!observation.terminal) throw new GatewayError(502, 'upstream_stream_truncated', 'Stream ended without a native terminal event');
      settle(run);
      if (unreadable && observation.terminal !== 'failed') run.errorCode = 'stream_event_unreadable';
      try { await bindAffinity(run); }
      catch (e) {
        // The complete response was already delivered; ending abnormally would invite a paid retry.
        run.errorCode = e instanceof GatewayError ? e.code : 'affinity_write_failed';
        app.log.error({ code: run.errorCode, requestId, attemptId }, 'Response delivered but affinity was not retained');
      }
      reply.raw.end();
    } finally {
      try { await reader.cancel(); } finally { reader.releaseLock(); }
    }
  }

  /** Status from the native terminal event. */
  function settle(run: Run): void {
    const terminal = run.observation.terminal;
    run.status = terminal === 'success' ? 'success' : terminal === 'failed' ? 'failed' : 'upstream_incomplete';
    if (terminal === 'failed') run.errorCode = 'upstream_response_failed';
  }

  async function bindAffinity(run: Run): Promise<void> {
    const { protocol, model, body, observation, caller } = run;
    if (protocol === 'responses' && model.stateful && body.store !== false && observation.responseId) {
      try { await ledger.bind(observation.responseId, caller, model.id, routeKey(model)); }
      catch { throw new GatewayError(503, 'affinity_write_failed', 'Cannot retain response affinity safely'); }
    }
  }

  /** Maps a failed attempt to a client error, or breaks a stream whose headers were already sent. */
  async function failAttempt(run: Run, error: unknown, controller: AbortController, reply: FastifyReply): Promise<void> {
    const { signal } = run;
    if (signal.aborted) {
      run.status = signal.reason === 'timeout' ? 'timeout' : 'cancelled';
      run.errorCode = run.status;
    } else run.errorCode = error instanceof GatewayError ? error.code : 'upstream_connection_failed';
    controller.abort(run.errorCode);
    if (reply.raw.headersSent) reply.raw.destroy();
    else if (!reply.raw.destroyed) {
      const code = signal.reason === 'timeout' ? 504 : error instanceof GatewayError ? error.status : 502;
      await reply.code(code).send({ error: { type: run.errorCode, message: error instanceof GatewayError ? error.message : 'Upstream connection or stream failed; no retry performed' } });
    }
    app.log.warn({ code: run.errorCode, requestId: run.requestId, attemptId: run.attemptId }, 'Inference attempt did not complete');
  }

  /** Queues the attempt's ledger record; failures and overflow go to the local spool. */
  function recordAttempt(run: Run, request: FastifyRequest): void {
    const { observation, recovery, requestId, attemptId } = run;
    const attempt: Attempt = {
      createdAt: new Date().toISOString(), requestId, attemptId, caller: run.caller, model: run.model, status: run.status, httpStatus: run.httpStatus, errorCode: run.errorCode,
      upstreamRequestId: run.upstreamRequestId, ttfbMs: run.ttfb, firstContentMs: observation.firstContentMs, durationMs: performance.now() - run.start,
      completeness: observation.completeness, usage: observation.usage, purpose: internal(request.headers) ? 'benchmark' : config.mode === 'azure' ? 'acceptance' : 'inference',
      thinking: run.protocol === 'messages' ? { clientMode: recovery.clientMode, policy: recovery.policy, recoveryEnabled: recovery.recoveryEnabled, droppedThinking: observation.droppedThinking, transformations: observation.transformations } : null,
      lastContentMs: observation.lastContentMs, streamStats: observation.streamStats,
      upstreamMeta: run.upstreamHeaders ? { ...run.upstreamHeaders, billing: observation.billing } : null,
    };
    persistAttempt(attempt, observation.billing);
  }

  /** Settles usage with the policy and queues the ledger record; failures and overflow go to the spool. */
  function persistAttempt(attempt: Attempt, billing?: Parameters<typeof estimateCost>[4]): void {
    const { requestId, attemptId } = attempt;
    if (options.policy) {
      const estimate = estimateCost(attempt.model, attempt.usage, new Date(), prices, billing);
      options.policy.settle(attempt.caller, attempt.model, attempt.usage, estimate.currency === 'USD' ? estimate.amount : null);
    }
    if (queued >= 1000) {
      app.log.error({ code: 'ledger_queue_full', requestId, attemptId }, 'Usage record queued to the local spool');
      void spool?.append(attempt).catch(() => { app.log.error({ code: 'spool_write_failed', requestId, attemptId }, 'Usage record not persisted'); });
      return;
    }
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

  if (options.media) registerMediaRoutes({ app, config, adapters, callerOf, ...(options.policy ? { policy: options.policy } : {}), persist: attempt => persistAttempt(attempt), timeoutMs: config.timeoutMs, maxDurationMs: config.maxDurationMs, ...(options.mediaDb ? { db: options.mediaDb } : {}) });

  for (const protocol of ['messages', 'responses'] as const) {
    for (const path of [`/v1/${protocol}`, `/portal/api/${protocol}`]) {
      app.post(path, async (request, reply) => {
        const resolved = await resolveInference(protocol, request);
        // Refused before any attempt starts: no upstream call, nothing billed.
        await options.policy?.admit(resolved.caller, resolved.model);
        const controller = new AbortController();
        const start = performance.now();
        const attemptId = randomUUID();
        // Idle timer: reset by every upstream chunk and every completed client drain; plus a hard cap.
        const timer = setTimeout(() => controller.abort('timeout'), config.timeoutMs);
        const deadline = setTimeout(() => controller.abort('timeout'), Math.max(config.maxDurationMs, config.timeoutMs));
        const run: Run = {
          ...resolved, protocol, requestId: randomUUID(), attemptId, start,
          observation: new Observation(protocol, start),
          cap: capture.start(attemptId, resolved.caller, { method: request.method, url: request.url, headers: request.headers, body: resolved.input }),
          signal: controller.signal, touch: () => { timer.refresh(); },
          status: 'failed', errorCode: null, httpStatus: null, ttfb: null, upstreamRequestId: null, upstreamHeaders: null,
        };
        const disconnect = () => { if (!reply.raw.writableEnded) controller.abort('cancelled'); };
        reply.raw.on('close', disconnect);
        request.raw.on('aborted', disconnect);
        try {
          const upstream = await callUpstream(run, request, reply);
          if (!upstream.ok) return await forwardError(run, upstream, reply);
          if (run.body.stream !== true) return await forwardJson(run, upstream, reply);
          await forwardStream(run, upstream, reply);
        } catch (e) {
          await failAttempt(run, e, controller, reply);
        } finally {
          clearTimeout(timer);
          clearTimeout(deadline);
          run.cap?.finish();
          reply.raw.off('close', disconnect);
          request.raw.off('aborted', disconnect);
          recordAttempt(run, request);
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
/** Mutable state of one inference attempt, shared by the steps of the handler. */
interface Run {
  protocol: Protocol; caller: string; model: Model; input: unknown; recovery: ThinkingPlan; body: ThinkingPlan['body'];
  requestId: string; attemptId: string; start: number; observation: Observation; cap: CaptureHandle | null;
  signal: AbortSignal; touch: () => void;
  status: string; errorCode: string | null; httpStatus: number | null; ttfb: number | null; upstreamRequestId: string | null;
  upstreamHeaders: { servedModel: string | null; region: string | null; processedTier: string | null; rateLimit: RateLimit | null } | null;
}
/** Method and route pairs served by the online Gateway; everything else answers 404 there. */
const ONLINE_ROUTES = new Set([
  'GET /healthz', 'GET /readyz', 'GET /', 'GET /portal',
  'POST /v1/messages', 'POST /v1/responses', 'GET /v1/models', 'POST /v1/chat/completions',
  'GET /portal/', 'GET /portal/app.js', 'GET /portal/app.css',
  'GET /portal/api/status', 'GET /portal/api/requests', 'GET /portal/api/requests.csv',
  'POST /portal/api/messages', 'POST /portal/api/responses', 'GET /portal/api/apps',
]);
function decodedPath(raw: string): string {
  try { return decodeURIComponent(raw); } catch { return raw; }
}
