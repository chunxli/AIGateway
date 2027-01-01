import { ClientAssertionCredential, ManagedIdentityCredential, type ClientAssertionCredentialOptions } from '@azure/identity';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { modelSchema, type Config, type Model } from './config.ts';
import { createGateway, type Authenticator, type GatewayOptions } from './gateway.ts';
import { GatewayError } from './providers.ts';
import { SingleFlight } from './single-flight.ts';
import { TrustedIssuers, issuersSchema } from './auth/issuers.ts';
import { JwksCache } from './auth/jwks.ts';
import { CaptureStore } from './capture.ts';
import { AppUsagePolicy } from './usage-policy.ts';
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
    // Foundry in other tenants, by workload identity federation: the inference identity is a federated
    // credential of a multi-tenant app registration, whose service principal in the resource tenant
    // holds the Foundry role. Models select one with "connection": "<name>". No secrets involved.
    federated: z.record(z.string().regex(/^[a-z0-9-]{1,40}$/), z.object({ tenantId: z.guid(), clientId: z.guid() }).strict()).default({}),
  }).strict(),
  // postgresql://<database-role>@<server>.postgres.database.azure.com:5432/<db>?sslmode=verify-full
  databaseUrl: z.string().regex(/^postgres(ql)?:\/\/[^:@/]+@/, 'databaseUrl must name the database role and carry no password'),
  issuers: issuersSchema.refine(list => list.length > 0, 'At least one trusted issuer is required'),
  portal: z.object({
    enabled: z.boolean().default(true),
    // App role an administrator needs in the Entra token issued to the built-in authentication.
    adminRole: z.string().min(1).default('Gateway.Admin'),
  }).strict().default({ enabled: true, adminRole: 'Gateway.Admin' }),
  models: z.array(modelSchema).min(1),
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
  const ids = new Set<string>();
  for (const m of online.models) {
    if (ids.has(m.id)) throw new Error(`Duplicate platform model ID "${m.id}"`);
    ids.add(m.id);
    const u = new URL(m.endpoint);
    if (u.username || u.password || u.search || u.hash) throw new Error(`Model "${m.id}": endpoint must not contain credentials, query or fragment`);
    const local = options.allowLocalUpstream && u.protocol === 'http:' && u.hostname === '127.0.0.1';
    if (m.provider === 'foundry' && !local && (u.protocol !== 'https:' || !u.hostname.endsWith('.services.ai.azure.com')))
      throw new Error(`Model "${m.id}": Foundry endpoints must use HTTPS on services.ai.azure.com`);
  }
  // The values were validated by onlineConfigSchema; configSchema's Azure-mode rules are local ones.
  return { mode: 'azure', port: online.port, timeoutMs: online.timeoutMs, maxDurationMs: online.maxDurationMs, models: online.models };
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
export function builtInAuthAdmin(adminRole: string): Authenticator {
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
}

/** Assembles the online Gateway: trusted-issuer callers, managed identity upstream, no local state. */
export function createOnlineGateway(online: OnlineConfig, deps: OnlineDependencies) {
  const config = gatewayConfig(online, { allowLocalUpstream: deps.allowLocalUpstream === true });
  const credential = deps.credential ?? new ManagedIdentityCredential({ clientId: online.identity.inferenceClientId });
  const tokens = managedIdentityTokens(credential);
  // One cached token source per federated upstream; models choose it with "connection".
  const makeFederated = deps.federatedCredential ?? federatedCredential;
  const federated = new Map(Object.entries(online.identity.federated).map(([name, f]) =>
    [name, managedIdentityTokens(makeFederated(f.tenantId, f.clientId, scope => tokens(scope)), `The federated credential "${name}"`)]));
  for (const m of config.models)
    if (m.connection && m.connection !== 'default' && !federated.has(m.connection))
      throw new Error(`Model "${m.id}" uses connection "${m.connection}", which is not in identity.federated`);
  const issuers = new TrustedIssuers(online.issuers, deps.jwks ? { jwks: deps.jwks } : {});
  const policy = new AppUsagePolicy(issuers, { db: deps.db, ...(deps.now ? { now: deps.now } : {}), onError: () => console.error(JSON.stringify({ code: 'usage_counter_write_failed' })) });
  // Request bodies of end users are not stored online.
  const capture = new CaptureStore();
  capture.settings = { ...capture.settings, enabled: false };
  const app = createGateway({
    config, ledger: deps.ledger, authenticator: issuers,
    authorization: async (model: Model, signal: AbortSignal) => {
      const source = model.connection && model.connection !== 'default' ? federated.get(model.connection)! : tokens;
      return `Bearer ${await source(model.scope, signal)}`;
    },
    network: { kind: 'online', publicOrigin: online.publicOrigin, ...(online.portal.enabled ? { portalAuthenticator: builtInAuthAdmin(online.portal.adminRole) } : {}) },
    ready: async () => { await deps.db.query('SELECT 1'); return true; },
    compatibilitySettings: new CompatibilitySettings(),
    capture, databaseKind: 'postgresql', policy,
    onlineApps: async () => {
      const today = await policy.today().catch(() => []);
      return issuers.apps().map(a => ({
        appId: a.appId, label: a.label ?? null, kind: a.kind, issuer: a.kind === 'app' ? a.issuer : `Entra ${a.tenantId}`, audience: a.audience,
        allowedModels: a.allowedModels ?? null, limits: a.limits, maxTokenLifetimeSeconds: a.maxTokenLifetimeSeconds,
        ...(a.kind === 'entra' ? { requiredRoles: a.requiredRoles } : {}),
        today: today.find(t => t.appId === a.appId) ?? { requests: 0, tokens: 0, costUsd: 0, users: 0 },
      }));
    },
    ...(deps.prices ? { prices: deps.prices } : {}), ...(deps.spool ? { spool: deps.spool } : {}),
    ...(deps.logger ? { logger: true } : {}),
    ...(deps.adapters ? { adapters: deps.adapters } : {}),
    ...deps.extra,
  });
  return { app, config, issuers, policy };
}
