import { z } from 'zod';
import { GatewayError } from '../providers.ts';
import type { Authenticator } from '../gateway.ts';
import { JwksCache } from './jwks.ts';
import { peek, verifyJwt, type JwtClaims } from './jwt.ts';

// "admin" is reserved for Portal administrators' ledger caller (admin:<object id>).
const appIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).refine(id => id !== 'admin', 'appId "admin" is reserved');
/** Per-app limits; enforced by the usage policy. Omitted means no limit of that kind. */
export const limitsSchema = z.object({
  requestsPerMinute: z.number().int().positive().optional(),
  userRequestsPerMinute: z.number().int().positive().optional(),
  dailyTokens: z.number().int().positive().optional(),
  userDailyTokens: z.number().int().positive().optional(),
  dailyCostUsd: z.number().positive().optional(),
  userDailyCostUsd: z.number().positive().optional(),
  dailyRequests: z.number().int().positive().optional(),
  userDailyRequests: z.number().int().positive().optional(),
}).strict();
const common = {
  appId: appIdSchema,
  label: z.string().max(80).optional(),
  // Platform model IDs this app may call; omitted means every configured model.
  allowedModels: z.array(z.string().min(1)).optional(),
  limits: limitsSchema.default({}),
};
/** A mobile or web app whose own backend signs short-lived tokens for its signed-in users. */
const appIssuerSchema = z.object({
  kind: z.literal('app'), ...common,
  issuer: z.url(),
  jwksUri: z.url().startsWith('https://'),
  audience: z.string().min(1),
  algorithms: z.array(z.enum(['ES256', 'RS256'])).min(1).default(['ES256', 'RS256']),
  maxTokenLifetimeSeconds: z.number().int().min(60).max(3600).default(900),
}).strict();
/** Entra ID tokens for the Gateway's app registration: server workloads (including managed identities). */
const entraIssuerSchema = z.object({
  kind: z.literal('entra'), ...common,
  tenantId: z.guid(),
  audience: z.string().min(1),
  // App roles the token must carry (all of them), e.g. Gateway.Invoke.
  requiredRoles: z.array(z.string().min(1)).default([]),
  maxTokenLifetimeSeconds: z.number().int().min(300).max(86_400).default(86_400),
}).strict();
/**
 * A mobile app whose tokens this Gateway issues itself after Apple App Attest (src/mobile). The
 * issuer, keys and audience follow from the public origin: iss {origin}/mobile/{appId}, JWKS
 * {origin}/mobile/v1/jwks.json, aud {origin}.
 */
const mobileIssuerSchema = z.object({ kind: z.literal('mobile'), ...common }).strict();
export const issuerSchema = z.discriminatedUnion('kind', [appIssuerSchema, entraIssuerSchema, mobileIssuerSchema]);
export const issuersSchema = z.array(issuerSchema).superRefine((list, ctx) => {
  const seen = new Set<string>();
  for (const i of list) { if (seen.has(i.appId)) ctx.addIssue({ code: 'custom', message: `Duplicate appId "${i.appId}"` }); seen.add(i.appId); }
});
export type TrustedIssuer = z.infer<typeof issuerSchema>;

export interface Principal { appId: string; subject: string; kind: TrustedIssuer['kind']; roles: string[] }
/** The ledger caller for a principal; the app ID never contains ':'. */
export const callerFor = (p: Pick<Principal, 'appId' | 'subject'>) => `${p.appId}:${p.subject}`;
export function parseCaller(caller: string): { appId: string; subject: string } | null {
  const i = caller.indexOf(':');
  return i > 0 ? { appId: caller.slice(0, i), subject: caller.slice(i + 1) } : null;
}

export const MOBILE_TOKEN_LIFETIME_MAX = 900;
export const mobileIssuer = (origin: string, appId: string) => `${origin}/mobile/${appId}`;
export const mobileJwksUri = (origin: string) => `${origin}/mobile/v1/jwks.json`;
const entraIssuers = (tenant: string) => [`https://login.microsoftonline.com/${tenant}/v2.0`, `https://sts.windows.net/${tenant}/`];
const entraJwks = (tenant: string) => `https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`;

/**
 * Verifies bearer tokens from the configured issuers. The issuer is chosen by the token's `iss`
 * (unverified, used only to pick the keys), then the token is fully verified against that issuer.
 */
export class TrustedIssuers implements Authenticator {
  private readonly byIssuer = new Map<string, TrustedIssuer>();
  private readonly byApp = new Map<string, TrustedIssuer>();
  private readonly jwks: JwksCache;
  private readonly now?: () => number;
  private readonly origin: string | undefined;
  constructor(issuers: readonly TrustedIssuer[], options: { jwks?: JwksCache; now?: () => number; /** Needed for mobile issuers. */ origin?: string } = {}) {
    this.origin = options.origin;
    for (const i of issuers) {
      this.byApp.set(i.appId, i);
      if (i.kind === 'mobile' && !this.origin) throw new Error(`Mobile app "${i.appId}" needs the Gateway's public origin`);
      for (const iss of i.kind === 'app' ? [i.issuer] : i.kind === 'mobile' ? [mobileIssuer(this.origin!, i.appId)] : entraIssuers(i.tenantId)) {
        if (this.byIssuer.has(iss)) throw new Error(`Two trusted issuers share the issuer ${iss}`);
        this.byIssuer.set(iss, i);
      }
    }
    this.jwks = options.jwks ?? new JwksCache();
    if (options.now) this.now = options.now;
  }
  app(appId: string): TrustedIssuer | undefined { return this.byApp.get(appId); }
  apps(): TrustedIssuer[] { return [...this.byApp.values()]; }

  async principal(headers: Record<string, unknown>): Promise<Principal> {
    const header = typeof headers.authorization === 'string' ? headers.authorization : '';
    if (!header.startsWith('Bearer ')) throw new GatewayError(401, 'unauthorized', 'A bearer token is required');
    const token = header.slice(7).trim();
    const iss = peek(token).claims.iss;
    const trusted = typeof iss === 'string' ? this.byIssuer.get(iss) : undefined;
    if (!trusted || typeof iss !== 'string') throw new GatewayError(401, 'invalid_token', 'Token issuer not accepted');
    const url = trusted.kind === 'app' ? trusted.jwksUri : trusted.kind === 'mobile' ? mobileJwksUri(this.origin!) : entraJwks(trusted.tenantId);
    const claims: JwtClaims = await verifyJwt(token, () => this.jwks.keys(url), {
      issuer: iss, audience: trusted.kind === 'mobile' ? this.origin! : trusted.audience,
      algorithms: trusted.kind === 'app' ? trusted.algorithms : trusted.kind === 'mobile' ? ['ES256'] : ['RS256'],
      maxLifetimeSeconds: trusted.kind === 'mobile' ? MOBILE_TOKEN_LIFETIME_MAX : trusted.maxTokenLifetimeSeconds,
      ...(this.now ? { now: Math.floor(this.now() / 1000) } : {}),
    }, () => this.jwks.refresh(url));
    const roles = Array.isArray(claims.roles) ? claims.roles.filter((r): r is string => typeof r === 'string') : [];
    if (trusted.kind === 'entra') {
      if (claims.tid !== undefined && claims.tid !== trusted.tenantId) throw new GatewayError(401, 'invalid_token', 'Token tenant not accepted');
      const missing = trusted.requiredRoles.filter(r => !roles.includes(r));
      if (missing.length) throw new GatewayError(403, 'forbidden', 'The token lacks a required app role');
    }
    // Entra: the object ID is stable for a managed identity or user; `sub` is per application.
    const subject = trusted.kind === 'entra' && typeof claims.oid === 'string' ? claims.oid : claims.sub;
    return { appId: trusted.appId, subject, kind: trusted.kind, roles };
  }
  async authenticate(headers: Record<string, unknown>): Promise<string> { return callerFor(await this.principal(headers)); }
}
