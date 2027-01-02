import type { Model } from './config.ts';
import type { Database } from './db/ledger.ts';
import type { Usage } from './observation.ts';
import { GatewayError } from './providers.ts';
import { parseCaller, type TrustedIssuers } from './auth/issuers.ts';

/** Admission and accounting for callers of the online Gateway. */
export interface UsagePolicy {
  /** Before an attempt: 403 for a model the app may not use, 429 over a rate or daily limit. */
  admit(caller: string, model: Model): Promise<void>;
  /** After an attempt, with its usage and USD cost estimate (null when unknown). Never throws. */
  settle(caller: string, model: Model, usage: Usage, costUsd: number | null): void;
}

const day = (now: number) => new Date(now).toISOString().slice(0, 10);
const secondsToMidnightUtc = (now: number) => { const d = new Date(now); return Math.max(1, Math.ceil((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - now) / 1000)); };
/**
 * Tokens processed by one attempt. Messages report cache reads and writes apart from input;
 * Responses (and the OpenAI media APIs) report them as parts of input, so adding them would count
 * those tokens twice.
 */
export const tokensOf = (u: Usage, model: Pick<Model, 'protocol'>) =>
  (u.input ?? 0) + (u.output ?? 0) + (model.protocol === 'messages' ? (u.cacheCreation ?? 0) + (u.cachedInput ?? 0) : 0);

/** Requests per minute as a token bucket: bursts up to the limit, refilled continuously. */
export class Buckets {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  take(key: string, perMinute: number, now: number): number {
    const b = this.buckets.get(key) ?? { tokens: perMinute, at: now };
    b.tokens = Math.min(perMinute, b.tokens + (now - b.at) * perMinute / 60_000);
    b.at = now;
    this.buckets.set(key, b);
    if (b.tokens >= 1) { b.tokens -= 1; return 0; }
    return Math.ceil((1 - b.tokens) * 60 / perMinute);
  }
  /** Drops idle buckets so the map does not grow with every user ever seen. */
  sweep(now: number): void { for (const [k, b] of this.buckets) if (now - b.at > 10 * 60_000) this.buckets.delete(k); }
}

/**
 * Limits from each trusted issuer's configuration. Rate limits are per replica (approximate when
 * scaled out); daily budgets are counted in PostgreSQL, shared by all replicas. A counter write
 * that fails is logged by the caller's logger and does not affect the response. Callers that are
 * not app principals (Portal administrators) are not limited.
 */
export class AppUsagePolicy implements UsagePolicy {
  private readonly buckets = new Buckets();
  private readonly issuers: Pick<TrustedIssuers, 'app'>;
  private readonly db: Database | undefined;
  private readonly now: () => number;
  private readonly onError: (error: unknown) => void;
  private lastSweep = 0;
  constructor(issuers: Pick<TrustedIssuers, 'app'>, options: { db?: Database; now?: () => number; onError?: (error: unknown) => void } = {}) {
    this.issuers = issuers;
    this.db = options.db;
    this.now = options.now ?? Date.now;
    this.onError = options.onError ?? (() => {});
  }

  async admit(caller: string, model: Model): Promise<void> {
    const who = parseCaller(caller);
    const app = who ? this.issuers.app(who.appId) : undefined;
    if (!who || !app) return;
    if (app.allowedModels && !app.allowedModels.includes(model.id))
      throw new GatewayError(403, 'model_not_allowed', 'This app is not allowed to use the requested model');
    const now = this.now();
    if (now - this.lastSweep > 60_000) { this.buckets.sweep(now); this.lastSweep = now; }
    const { limits } = app;
    // The user bucket goes first, so one user hitting their limit does not use up the app's.
    for (const [key, perMinute] of [[`u:${caller}`, limits.userRequestsPerMinute], [`a:${who.appId}`, limits.requestsPerMinute]] as const) {
      if (!perMinute) continue;
      const wait = this.buckets.take(key, perMinute, now);
      if (wait) throw new GatewayError(429, 'rate_limited', 'Too many requests; retry later', { retryAfter: wait });
    }
    const budgets = limits.dailyTokens || limits.userDailyTokens || limits.dailyCostUsd || limits.userDailyCostUsd || limits.dailyRequests || limits.userDailyRequests;
    if (!budgets || !this.db) return;
    const rows = (await this.db.query('SELECT subject, requests, tokens, cost_usd FROM usage_counters WHERE day = $1 AND app_id = $2 AND subject IN ($3, $4)', [day(now), who.appId, '', who.subject])).rows;
    const of = (subject: string) => { const r = rows.find(x => x.subject === subject); return { requests: Number(r?.requests ?? 0), tokens: Number(r?.tokens ?? 0), cost: Number(r?.cost_usd ?? 0) }; };
    const appUsed = of(''), userUsed = of(who.subject);
    const over = (limit: number | undefined, used: number) => limit !== undefined && used >= limit;
    // Counters move when an attempt settles, so concurrent requests can pass a limit by a few.
    if (over(limits.dailyTokens, appUsed.tokens) || over(limits.dailyCostUsd, appUsed.cost) || over(limits.dailyRequests, appUsed.requests)
      || over(limits.userDailyTokens, userUsed.tokens) || over(limits.userDailyCostUsd, userUsed.cost) || over(limits.userDailyRequests, userUsed.requests))
      throw new GatewayError(429, 'daily_budget_exhausted', 'The daily usage budget is used up; it resets at 00:00 UTC', { retryAfter: secondsToMidnightUtc(now) });
  }

  settle(caller: string, model: Model, usage: Usage, costUsd: number | null): void {
    const who = parseCaller(caller);
    if (!who || !this.issuers.app(who.appId) || !this.db) return;
    const tokens = tokensOf(usage, model), cost = costUsd ?? 0, today = day(this.now());
    const sql = `INSERT INTO usage_counters (day, app_id, subject, requests, tokens, cost_usd) VALUES ($1, $2, $3, 1, $4, $5)
      ON CONFLICT (day, app_id, subject) DO UPDATE SET requests = usage_counters.requests + 1, tokens = usage_counters.tokens + $4, cost_usd = usage_counters.cost_usd + $5`;
    const db = this.db;
    void (async () => {
      await db.query(sql, [today, who.appId, '', tokens, cost]);
      await db.query(sql, [today, who.appId, who.subject, tokens, cost]);
    })().catch(this.onError);
  }

  /** Today's counters per app (for the Portal). */
  async today(): Promise<{ appId: string; requests: number; tokens: number; costUsd: number; users: number }[]> {
    if (!this.db) return [];
    const rows = (await this.db.query(`SELECT app_id, sum(requests) FILTER (WHERE subject = '') AS requests, sum(tokens) FILTER (WHERE subject = '') AS tokens,
      sum(cost_usd) FILTER (WHERE subject = '') AS cost, count(*) FILTER (WHERE subject <> '') AS users FROM usage_counters WHERE day = $1 GROUP BY app_id`, [day(this.now())])).rows;
    return rows.map(r => ({ appId: String(r.app_id), requests: Number(r.requests ?? 0), tokens: Number(r.tokens ?? 0), costUsd: Number(r.cost ?? 0), users: Number(r.users ?? 0) }));
  }
}
