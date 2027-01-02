import { ClientAssertionCredential, ManagedIdentityCredential, type ClientAssertionCredentialOptions } from '@azure/identity';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { isFoundryHost, modelSchema, type Config, type Model } from './config.ts';
import { createGateway, type Authenticator, type GatewayOptions } from './gateway.ts';
import { GatewayError } from './providers.ts';
import { SingleFlight } from './single-flight.ts';
import { TrustedIssuers, callerFor, issuersSchema, mobileIssuer, mobileJwksUri, type TrustedIssuer } from './auth/issuers.ts';
import { MOBILE_ROUTES, MobileTokenService } from './mobile/service.ts';
import { KeyVaultSigner } from './mobile/signer.ts';
import type { MobileApp } from './mobile/settings.ts';
import type { X509Certificate } from 'node:crypto';
import { OnlineSettings, SECTIONS, type OnlineConnection, type Section, type SettingsSnapshot } from './online-settings.ts';
import { JwksCache } from './auth/jwks.ts';
import { CaptureStore } from './capture.ts';
import { InventoryService, type InventoryConnections } from './inventory.ts';
import { MEDIA_ROUTES } from './media.ts';
import { deploymentModelInput, deriveModel } from './model-registry.ts';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppUsagePolicy } from './usage-policy.ts';
import { scheduleRetention } from './retention.ts';
import type { ProviderAdapter } from './adapters/index.ts';
import { CompatibilitySettings } from './compatibility-settings.ts';
import type { Database, Ledger } from './db/ledger.ts';
import type { LedgerSpool } from './db/spool.ts';
import type { Price } from './pricing.ts';

/**
 * Online deployment settings. Nothing here is secret: identities are managed identities referenced
 * by client ID, and the database URL carries no password (the token is fetched per connection).
 */
export const onlineConfigSchema = z.object({
  publicOrigin: z.url().startsWith('https://'),
  port: z.number().int().min(1).max(65535).default(8080),
  timeoutMs: z.number().int().positive().default(120_000),
  maxDurationMs: z.number().int().positive().default(30 * 60_000),
  identity: z.object({
    // User-assigned managed identity for model calls (Foundry data plane).
    inferenceClientId: z.guid(),
    // Identity for the PostgreSQL login; defaults to the inference identity.
    ledgerClientId: z.guid().optional(),
    // Legacy, imported once into the Portal-managed connections: Foundry in other tenants by workload
    // identity federation ({ name: { tenantId, clientId } }).
    federated: z.record(z.string().regex(/^[a-z0-9-]{1,40}$/), z.object({ tenantId: z.guid(), clientId: z.guid() }).strict()).default({}),
  }).strict(),
  // postgresql://<database-role>@<server>.postgres.database.azure.com:5432/<db>?sslmode=verify-full
  databaseUrl: z.string().regex(/^postgres(ql)?:\/\/[^:@/]+@/, 'databaseUrl must name the database role and carry no password'),
  // Legacy, imported once into the Portal-managed settings; afterwards the database is authoritative.
  issuers: issuersSchema.default([]),
  portal: z.object({
    enabled: z.boolean().default(true),
    // App role an administrator needs in the Entra token issued to the built-in authentication.
    adminRole: z.string().min(1).default('Gateway.Admin'),
    // Object IDs of the only accounts that may administer the Gateway (in addition to the role).
    adminObjectIds: z.array(z.guid()).default([]),
  }).strict().default({ enabled: true, adminRole: 'Gateway.Admin', adminObjectIds: [] }),
  // Legacy, imported once into the Portal-managed settings.
  models: z.array(modelSchema).default([]),
  // Request and attempt metadata (never bodies online) is deleted after this many days.
  retention: z.object({ ledgerDays: z.number().int().min(1).max(3650).default(90) }).strict().default({ ledgerDays: 90 }),
}).strict();
export type OnlineConfig = z.infer<typeof onlineConfigSchema>;

/** Reads GATEWAY_CONFIG_JSON (inline, e.g. from a Container Apps secret) or the GATEWAY_CONFIG file. */
export async function loadOnlineConfig(env: NodeJS.ProcessEnv = process.env): Promise<OnlineConfig> {
  const text = env.GATEWAY_CONFIG_JSON ?? (env.GATEWAY_CONFIG ? await readFile(env.GATEWAY_CONFIG, 'utf8') : undefined);
  if (!text) throw new Error('Set GATEWAY_CONFIG_JSON or GATEWAY_CONFIG for the online Gateway');
  return onlineConfigSchema.parse(JSON.parse(text));
}

/**
 * The Gateway configuration the shared request pipeline expects, checked with the online rules
 * (the local Azure-mode rules about CLI tenants do not apply to a managed identity). Foundry models
 * must use HTTPS Foundry endpoints; only tests, in code, may point them at a local mock upstream.
 */
export function gatewayConfig(online: OnlineConfig, options: { allowLocalUpstream?: boolean } = {}): Config {
  checkModels(online.models, options);
  // The values were validated by onlineConfigSchema; configSchema's Azure-mode rules are local ones.
  return { mode: 'azure', port: online.port, timeoutMs: online.timeoutMs, maxDurationMs: online.maxDurationMs, models: online.models };
}

/** Online model rules: unique IDs, clean endpoints, HTTPS Foundry hosts (tests may allow a local mock). */
export function checkModels(models: readonly Model[], options: { allowLocalUpstream?: boolean } = {}): void {
  const ids = new Set<string>();
  for (const m of models) {
    if (ids.has(m.id)) throw new Error(`Duplicate platform model ID "${m.id}"`);
    ids.add(m.id);
    const u = new URL(m.endpoint);
    if (u.username || u.password || u.search || u.hash) throw new Error(`Model "${m.id}": endpoint must not contain credentials, query or fragment`);
    const local = options.allowLocalUpstream && u.protocol === 'http:' && u.hostname === '127.0.0.1';
    if (m.provider === 'foundry' && !local && (u.protocol !== 'https:' || !isFoundryHost(u.hostname)))
      throw new Error(`Model "${m.id}": Foundry endpoints must use HTTPS on services.ai.azure.com or openai.azure.com`);
  }
}

interface AccessToken { token: string; expiresOnTimestamp: number }
export interface TokenCredential { getToken(scope: string, options?: { abortSignal?: AbortSignal }): Promise<AccessToken | null> }

/** Tokens per scope from a credential, cached until shortly before expiry, one refresh at a time. */
export function managedIdentityTokens(credential: TokenCredential, source = 'The Gateway managed identity'): (scope: string, signal?: AbortSignal) => Promise<string> {
  const cache = new Map<string, AccessToken>();
  const flight = new SingleFlight<string, AccessToken | null>();
  return async (scope, signal) => {
    const saved = cache.get(scope);
    if (saved && saved.expiresOnTimestamp - Date.now() > 5 * 60_000) return saved.token;
    let token: AccessToken | null;
    try { token = await flight.run(scope, () => credential.getToken(scope, { abortSignal: AbortSignal.timeout(30_000) }), signal); }
    catch (e) {
      if (signal?.aborted) throw e;
      throw new GatewayError(502, 'upstream_identity_unavailable', `${source} could not get a token`);
    }
    if (!token?.token) throw new GatewayError(502, 'upstream_identity_unavailable', `${source} returned no token`);
    cache.set(scope, token);
    return token.token;
  };
}

/** Audience of managed identity tokens used as federated client assertions. */
export const TOKEN_EXCHANGE_SCOPE = 'api://AzureADTokenExchange/.default';

/**
 * Cross-tenant upstream by workload identity federation: the managed identity's token for the token
 * exchange audience is the client assertion of the app registration, and the resource tenant issues
 * the Foundry token to that app's service principal.
 */
export function federatedCredential(tenantId: string, clientId: string, managedIdentity: (scope: string) => Promise<string>, options?: ClientAssertionCredentialOptions): TokenCredential {
  return new ClientAssertionCredential(tenantId, clientId, () => managedIdentity(TOKEN_EXCHANGE_SCOPE), options);
}

/**
 * Administrators reach the Portal through Azure Container Apps built-in authentication (Entra).
 * The platform verifies the sign-in and passes the principal in x-ms-client-principal, removing any
 * client-supplied copy, so this is trusted only because the Portal is enabled together with that
 * authentication. The administrator must hold the configured app role.
 */
export function builtInAuthAdmin(adminRole: string, adminObjectIds: readonly string[] = []): Authenticator {
  return {
    async authenticate(headers) {
      const raw = headers['x-ms-client-principal'];
      if (typeof raw !== 'string' || headers['x-ms-client-principal-idp'] !== 'aad')
        throw new GatewayError(401, 'unauthorized', 'Sign in to the Portal with your organisation account');
      let principal: { claims?: { typ?: unknown; val?: unknown }[]; role_typ?: unknown };
      try { principal = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) as typeof principal; }
      catch { throw new GatewayError(401, 'unauthorized', 'Invalid sign-in information'); }
      const claims = Array.isArray(principal.claims) ? principal.claims : [];
      const value = (...types: string[]) => claims.filter(c => typeof c.typ === 'string' && types.includes(c.typ)).map(c => String(c.val));
      const roleTypes = ['roles', 'http://schemas.microsoft.com/ws/2008/06/identity/claims/role', ...(typeof principal.role_typ === 'string' ? [principal.role_typ] : [])];
      if (!value(...roleTypes).includes(adminRole)) throw new GatewayError(403, 'forbidden', `The Portal requires the ${adminRole} app role`);
      const oid = value('http://schemas.microsoft.com/identity/claims/objectidentifier', 'oid')[0];
      if (!oid) throw new GatewayError(401, 'unauthorized', 'Sign-in information has no object ID');
      // When an allow-list is configured, the role alone is not enough.
      if (adminObjectIds.length && !adminObjectIds.some(id => id.toLowerCase() === oid.toLowerCase()))
        throw new GatewayError(403, 'forbidden', 'This account is not a Gateway administrator');
      return `admin:${oid}`;
    },
  };
}

export interface OnlineDependencies {
  db: Database;
  ledger: Ledger;
  /** Defaults to the inference user-assigned managed identity. */
  credential?: TokenCredential;
  /** Test hook: builds the credential for a federated (cross-tenant) upstream. */
  federatedCredential?: typeof federatedCredential;
  jwks?: JwksCache;
  prices?: Price[];
  spool?: LedgerSpool;
  logger?: boolean;
  /** Adapters for non-Foundry providers (see docs/online-deployment.md). */
  adapters?: ProviderAdapter[];
  /** Test hook: extra gateway options (for example a log stream). */
  extra?: Partial<GatewayOptions>;
  /** Test hook: allow Foundry models on a local http mock upstream. Never set from configuration. */
  allowLocalUpstream?: boolean;
  /** Test hook: clock for rate limits and daily budgets. */
  now?: () => number;
  /** Test hook: Azure Resource Manager requests for the Foundry inventory. */
  armFetch?: typeof fetch;
  /** Test hook: Key Vault requests of the mobile token signer. */
  keyVaultFetch?: typeof fetch;
  /** Test hook: App Attest root other than Apple's. */
  attestRoot?: X509Certificate;
}

/**
 * Trusted issuers that can be replaced while running (the Portal edits them). Callers and the usage
 * policy always see one consistent set; JWKS stay cached across replacements.
 */
export class IssuerDirectory implements Authenticator {
  private current: TrustedIssuers;
  private readonly jwks: JwksCache;
  private readonly origin: string | undefined;
  /** Called for every mobile principal, e.g. to refuse blocked installations. */
  onMobile: ((subject: string) => Promise<void>) | undefined;
  constructor(apps: readonly TrustedIssuer[], jwks = new JwksCache(), origin?: string) {
    this.jwks = jwks; this.origin = origin;
    this.current = new TrustedIssuers(apps, { jwks, ...(origin ? { origin } : {}) });
  }
  replace(apps: readonly TrustedIssuer[]): void { this.current = new TrustedIssuers(apps, { jwks: this.jwks, ...(this.origin ? { origin: this.origin } : {}) }); }
  app(appId: string) { return this.current.app(appId); }
  apps() { return this.current.apps(); }
  async authenticate(headers: Record<string, unknown>) {
    const principal = await this.current.principal(headers);
    if (principal.kind === 'mobile' && this.onMobile) await this.onMobile(principal.subject);
    return callerFor(principal);
  }
}

/** Legacy deployment settings, imported once when the database has no settings yet. */
function legacySeed(online: OnlineConfig): Partial<Record<Section, unknown>> {
  return {
    connections: Object.entries(online.identity.federated).map(([id, f]) => ({ id, label: id, kind: 'federated', tenantId: f.tenantId, clientId: f.clientId })),
    models: online.models,
    apps: online.issuers,
  };
}

/** Assembles the online Gateway: trusted-issuer callers, managed identity upstream, settings in the database. */
export async function createOnlineGateway(online: OnlineConfig, deps: OnlineDependencies) {
  const allowLocalUpstream = deps.allowLocalUpstream === true;
  const adapterIds = new Set(['foundry', ...(deps.adapters ?? []).map(a => a.id)]);
  const validate = (candidate: SettingsSnapshot) => {
    checkModels(candidate.models, { allowLocalUpstream });
    const connections = new Set(candidate.connections.map(c => c.id));
    for (const m of candidate.models) {
      if (!adapterIds.has(m.provider)) throw new GatewayError(400, 'invalid_settings', `Model "${m.id}" uses provider "${m.provider}", which has no adapter`);
      if (m.connection && m.connection !== 'default' && !connections.has(m.connection))
        throw new GatewayError(409, 'connection_in_use', `Model "${m.id}" uses connection "${m.connection}", which does not exist; remove or move the model first`);
    }
    const models = new Set(candidate.models.map(m => m.id));
    for (const app of candidate.apps)
      for (const id of app.allowedModels ?? [])
        if (!models.has(id)) throw new GatewayError(400, 'invalid_settings', `App "${app.appId}" allows model "${id}", which is not configured`);
    for (const mobile of candidate.mobileApps)
      for (const env of [mobile.environments.production, mobile.environments.development])
        if (env && candidate.apps.find(a => a.appId === env.appId)?.kind !== 'mobile')
          throw new GatewayError(409, 'invalid_settings', `Mobile app "${mobile.id}" issues tokens for "${env.appId}", which must be an app of kind "mobile"`);
  };
  const settings = await OnlineSettings.load(deps.db, legacySeed(online), validate);
  const initial = settings.snapshot();
  // Settings seeded from an older deployment configuration get the same checks as Portal edits.
  validate(initial);
  const config: Config = { mode: 'azure', port: online.port, timeoutMs: online.timeoutMs, maxDurationMs: online.maxDurationMs, models: initial.models };
  const credential = deps.credential ?? new ManagedIdentityCredential({ clientId: online.identity.inferenceClientId });
  const tokens = managedIdentityTokens(credential);
  const makeFederated = deps.federatedCredential ?? federatedCredential;
  // Token sources per connection; an unchanged connection keeps its source (and cached tokens).
  let sources = new Map<string, { key: string; tokens: (scope: string, signal?: AbortSignal) => Promise<string> }>();
  const applyConnections = (connections: readonly OnlineConnection[]) => {
    const next = new Map<string, { key: string; tokens: (scope: string, signal?: AbortSignal) => Promise<string> }>();
    for (const c of connections) {
      const key = JSON.stringify([c.kind, c.tenantId, c.clientId ?? null]);
      const kept = sources.get(c.id);
      next.set(c.id, kept && kept.key === key ? kept : {
        key,
        tokens: c.kind === 'managed-identity' ? tokens
          : managedIdentityTokens(makeFederated(c.tenantId, c.clientId!, scope => tokens(scope)), `The federated credential "${c.id}"`),
      });
    }
    sources = next;
  };
  applyConnections(initial.connections);
  const jwks = deps.jwks ?? new JwksCache();
  const issuers = new IssuerDirectory(initial.apps, jwks, online.publicOrigin);
  // Mobile token service: App Attest, tokens signed in Key Vault, verified by the "mobile" issuers.
  let mobileApps: readonly MobileApp[] = initial.mobileApps;
  const signers = new Map<string, KeyVaultSigner>();
  const signer = (keyUrl: string) => {
    let s = signers.get(keyUrl);
    if (!s) signers.set(keyUrl, s = new KeyVaultSigner(keyUrl, scope => tokens(scope), { ...(deps.keyVaultFetch ? { fetcher: deps.keyVaultFetch } : {}), ...(deps.now ? { now: deps.now } : {}) }));
    return s;
  };
  const mobile = new MobileTokenService({ db: deps.db, origin: online.publicOrigin, apps: () => mobileApps, signer, ...(deps.now ? { now: deps.now } : {}), ...(deps.attestRoot ? { attestRoot: deps.attestRoot } : {}) });
  jwks.serveLocally(mobileJwksUri(online.publicOrigin), () => mobile.jwks());
  issuers.onMobile = subject => mobile.checkSubject(subject);
  settings.onChange(snapshot => {
    applyConnections(snapshot.connections);
    issuers.replace(snapshot.apps);
    mobileApps = snapshot.mobileApps;
    // In place: the request pipeline looks models up by ID on every request.
    config.models.splice(0, config.models.length, ...snapshot.models);
  });
  /** Bearer token for a connection (or the inference identity when none), for any scope. */
  const connectionToken = async (connectionId: string | undefined, scope: string, signal?: AbortSignal) => {
    if (!connectionId || connectionId === 'default') return tokens(scope, signal);
    const source = sources.get(connectionId);
    if (!source) throw new GatewayError(502, 'unknown_connection', `Connection "${connectionId}" is not configured`);
    return source.tokens(scope, signal);
  };
  // Foundry inventory through the Portal-managed connections (management-plane tokens, read only).
  const inventoryConnections: InventoryConnections = {
    all: () => settings.snapshot().connections.filter(c => c.subscriptionId).map(c => ({ id: c.id, label: c.label, subscriptionId: c.subscriptionId! })),
    get: id => {
      const c = settings.snapshot().connections.find(x => x.id === id);
      if (!c) throw new GatewayError(404, 'connection_not_found', 'Unknown Foundry connection');
      return c;
    },
    token: (id, scope) => connectionToken(id, scope),
    list: () => settings.snapshot().connections,
    warning: null, persistLogins: false, persistenceAvailable: () => false,
  };
  // No local settings file online: deployment writes stay off and there are no manual resources.
  const scratch = join(tmpdir(), `aigw-inventory-${randomUUID()}`);
  const inventory = await InventoryService.load({ config, connections: inventoryConnections, db: deps.db, settingsPath: `${scratch}.json`, auditPath: `${scratch}.jsonl`, ...(deps.armFetch ? { fetcher: deps.armFetch } : {}) });
  settings.onChange(() => inventory.refreshMatches());
  const policy = new AppUsagePolicy(issuers, { db: deps.db, ...(deps.now ? { now: deps.now } : {}), onError: () => console.error(JSON.stringify({ code: 'usage_counter_write_failed' })) });
  // Request bodies of end users are not stored online.
  const capture = new CaptureStore();
  capture.settings = { ...capture.settings, enabled: false };
  const admin = online.portal.enabled ? builtInAuthAdmin(online.portal.adminRole, online.portal.adminObjectIds) : undefined;
  const app = createGateway({
    config, ledger: deps.ledger, authenticator: issuers,
    authorization: async (model: Model, signal: AbortSignal) => `Bearer ${await connectionToken(model.connection, model.scope, signal)}`,
    media: true, mediaDb: deps.db,
    network: { kind: 'online', publicOrigin: online.publicOrigin, routes: [...ADMIN_ROUTES, ...MEDIA_ROUTES, ...MOBILE_ROUTES], publicRoutes: MOBILE_ROUTES, ...(admin ? { portalAuthenticator: admin } : {}) },
    ready: async () => { await deps.db.query('SELECT 1'); return true; },
    compatibilitySettings: new CompatibilitySettings(),
    capture, databaseKind: 'postgresql', policy,
    onlineApps: async () => {
      const today = await policy.today().catch(() => []);
      return issuers.apps().map(a => ({
        appId: a.appId, label: a.label ?? null, kind: a.kind,
        issuer: a.kind === 'app' ? a.issuer : a.kind === 'mobile' ? mobileIssuer(online.publicOrigin, a.appId) : `Entra ${a.tenantId}`,
        audience: a.kind === 'mobile' ? online.publicOrigin : a.audience,
        allowedModels: a.allowedModels ?? null, limits: a.limits, maxTokenLifetimeSeconds: a.kind === 'mobile' ? null : a.maxTokenLifetimeSeconds,
        ...(a.kind === 'entra' ? { requiredRoles: a.requiredRoles } : {}),
        today: today.find(t => t.appId === a.appId) ?? { requests: 0, tokens: 0, costUsd: 0, users: 0 },
      }));
    },
    ...(deps.prices ? { prices: deps.prices } : {}), ...(deps.spool ? { spool: deps.spool } : {}),
    ...(deps.logger ? { logger: true } : {}),
    ...(deps.adapters ? { adapters: deps.adapters } : {}),
    ...deps.extra,
  });
  mobile.register(app);
  const stopRetention = scheduleRetention(deps.db, { ledgerDays: online.retention.ledgerDays, ...(deps.now ? { now: deps.now } : {}) }, () => console.error(JSON.stringify({ code: 'retention_purge_failed' })));
  app.addHook('onClose', async () => stopRetention());
  if (admin) registerAdminRoutes(app, settings, admin, online, inventory, mobile);
  return { app, config, issuers, policy, settings, connectionToken, inventory, mobile };
}

/** Administration API of the online Portal; the request hook admits only administrators, same-origin. */
const ADMIN_ROUTES = [
  'GET /portal/api/online/settings', 'POST /portal/api/online/settings/:section', 'GET /portal/api/online/audit',
  'GET /portal/api/online/inventory', 'POST /portal/api/online/inventory/sync', 'POST /portal/api/online/models/from-deployment',
  'GET /portal/api/online/mobile/installations', 'POST /portal/api/online/mobile/block',
] as const;

/** Which entries were added, removed or changed, by ID: the audit summary, never the values. */
function describeChange(before: readonly { id?: string; appId?: string }[], after: readonly { id?: string; appId?: string }[]): string {
  const key = (x: { id?: string; appId?: string }) => x.id ?? x.appId ?? '?';
  const was = new Map(before.map(x => [key(x), JSON.stringify(x)]));
  const now = new Map(after.map(x => [key(x), JSON.stringify(x)]));
  const added = [...now.keys()].filter(k => !was.has(k));
  const removed = [...was.keys()].filter(k => !now.has(k));
  const changed = [...now.keys()].filter(k => was.has(k) && was.get(k) !== now.get(k));
  return [added.length && `added ${added.join(', ')}`, removed.length && `removed ${removed.join(', ')}`, changed.length && `changed ${changed.join(', ')}`].filter(Boolean).join('; ') || 'no change';
}

function registerAdminRoutes(app: ReturnType<typeof createGateway>, settings: OnlineSettings, admin: Authenticator, online: OnlineConfig, inventory: InventoryService, mobile: MobileTokenService): void {
  app.get('/portal/api/online/mobile/installations', async request => {
    const search = (request.query as { search?: unknown }).search;
    return { installations: await mobile.list(typeof search === 'string' && search.trim() ? search.trim().slice(0, 200) : undefined) };
  });
  app.post('/portal/api/online/mobile/block', async request => {
    const body = request.body && typeof request.body === 'object' ? request.body as { target?: unknown; blocked?: unknown; reason?: unknown } : {};
    if (typeof body.target !== 'string' || !body.target.trim() || typeof body.blocked !== 'boolean') throw new GatewayError(400, 'invalid_request', 'target (key ID or sub) and blocked are required');
    const who = await admin.authenticate(request.headers);
    const reason = typeof body.reason === 'string' ? body.reason : '';
    if (!await mobile.setBlocked(body.target.trim(), body.blocked, reason)) throw new GatewayError(404, 'not_found', 'No installation has this key ID or sub');
    await settings.record(who, body.blocked ? 'mobile_block' : 'mobile_unblock', body.target.trim(), reason).catch(() => {});
    return { installations: await mobile.list(body.target.trim()) };
  });
  app.get('/portal/api/online/settings', async () => ({
    ...settings.snapshot(),
    // For setting up federated connections: the federated credential trusts this identity.
    identity: { inferenceClientId: online.identity.inferenceClientId },
  }));
  app.post('/portal/api/online/settings/:section', async request => {
    const section = String((request.params as { section?: unknown }).section);
    if (!(SECTIONS as readonly string[]).includes(section)) throw new GatewayError(404, 'not_found', 'Unknown settings section');
    const body = request.body && typeof request.body === 'object' ? request.body as { value?: unknown; version?: unknown } : {};
    if (typeof body.version !== 'number' || !Number.isSafeInteger(body.version)) throw new GatewayError(400, 'invalid_request', 'version is required');
    const who = await admin.authenticate(request.headers);
    const before = settings.snapshot()[section as Section] as { id?: string; appId?: string }[];
    const after = Array.isArray(body.value) ? body.value as { id?: string; appId?: string }[] : [];
    const snapshot = await settings.update(section as Section, body.value, body.version, who, describeChange(before, after));
    return { ...snapshot, identity: { inferenceClientId: online.identity.inferenceClientId } };
  });
  app.get('/portal/api/online/audit', async () => ({ entries: await settings.audit() }));

  app.get('/portal/api/online/inventory', async () => ({ snapshot: inventory.snapshot() }));
  app.post('/portal/api/online/inventory/sync', async request => {
    const body = request.body && typeof request.body === 'object' ? request.body as { connectionId?: unknown } : {};
    const connectionId = typeof body.connectionId === 'string' ? body.connectionId : undefined;
    const who = await admin.authenticate(request.headers);
    const snapshot = await inventory.sync(connectionId);
    await settings.record(who, 'inventory_sync', connectionId ?? 'all', `status ${snapshot.status}; ${snapshot.accounts.length} accounts`).catch(() => {});
    return { snapshot };
  });
  app.post('/portal/api/online/models/from-deployment', async request => {
    const body = request.body && typeof request.body === 'object' ? { ...request.body as Record<string, unknown> } : {};
    const version = body.version;
    delete body.version;
    if (typeof version !== 'number' || !Number.isSafeInteger(version)) throw new GatewayError(400, 'invalid_request', 'version is required');
    const input = deploymentModelInput.safeParse(body);
    if (!input.success) throw new GatewayError(400, 'invalid_model', 'Provide accountId and deployment; id may use letters, digits, . _ -; limits must be positive whole numbers or null.');
    const who = await admin.authenticate(request.headers);
    const models = settings.snapshot().models;
    const model = deriveModel(inventory, input.data, models.map(m => m.id));
    const account = inventory.account(input.data.accountId);
    const snapshot = await settings.update('models', [...models, model], version, who, `added ${model.id} from ${account.name}/${input.data.deployment}`);
    return { ...snapshot, model, identity: { inferenceClientId: online.identity.inferenceClientId } };
  });
}
