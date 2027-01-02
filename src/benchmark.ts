import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { isChatProtocol, type Config, type Model } from './config.ts';
import type { Database } from './db/ledger.ts';
import { Observation, object, percentile } from './observation.ts';
import { estimateCost, priceFor, type Price } from './pricing.ts';
import { GatewayError } from './providers.ts';
import { SseParser } from './sse.ts';

/** Fixed synthetic prompts: no user data. Input size is approximate and labelled as such. */
const prompts = {
  short: { text: 'Reply with one short sentence describing what a latency benchmark measures.', approxInputTokens: 30 },
  medium: { text: `Summarise the following note in three bullet points.\n\n${'A gateway records request timing, token usage and estimated cost for each upstream attempt. '.repeat(40)}`, approxInputTokens: 700 },
} as const;
const LIMITS = { maxRequests: 50, maxConcurrency: 4, minOutput: 16, maxOutput: 2048, maxBudget: 50, maxModels: 20 } as const;
const paramsSchema = z.object({
  modelId: z.string().min(1),
  requests: z.number().int().min(1).max(LIMITS.maxRequests),
  concurrency: z.number().int().min(1).max(LIMITS.maxConcurrency),
  maxOutputTokens: z.number().int().min(LIMITS.minOutput).max(LIMITS.maxOutput),
  prompt: z.enum(['short', 'medium']),
  budgetUsd: z.number().positive().max(LIMITS.maxBudget),
  confirm: z.literal(true).optional(),
}).strict();
const suiteSchema = paramsSchema.omit({ modelId: true }).extend({
  modelIds: z.array(z.string().min(1)).min(1).max(LIMITS.maxModels).refine(ids => new Set(ids).size === ids.length, 'duplicate model'),
  mode: z.enum(['parallel', 'sequential']),
}).strict();
export type BenchmarkParams = z.infer<typeof paramsSchema> & { suiteId?: string; suiteMode?: 'parallel' | 'sequential'; suiteBudgetUsd?: number };
type SuiteParams = z.infer<typeof suiteSchema>;
/** Spending shared by every run of one start request, so a suite never exceeds its single budget. */
interface Budget { limit: number; spent: number }
export interface BenchmarkSummary {
  attempts: number; success: number; errors: Record<string, number>; estimatedCost: number; currency: string | null; unknownCost: number;
  ttfbP50: number | null; ttftP50: number | null; ttftP95: number | null; ttltP50: number | null; durationP50: number | null; stopReason: string | null;
}
export interface BenchmarkRun { id: string; createdAt: string; status: 'running' | 'completed' | 'stopped' | 'cancelled' | 'failed'; params: BenchmarkParams; worstCaseUsd: number; summary: BenchmarkSummary; requestIds: string[] }

interface Options {
  config: Config;
  prices: Price[];
  inject: (protocol: Model['protocol'], body: Record<string, unknown>) => Promise<{ status: number; requestId: string | null; body: string }>;
  rows: (since: Date) => Promise<Record<string, unknown>[]>;
  store?: Database;
}

/**
 * Manually started, budget-capped benchmark. One run at a time; never scheduled. Requests go through
 * the normal Gateway path (auth, quota guard, ledger) and are recorded with purpose "benchmark".
 */
export class BenchmarkRunner {
  static readonly limits = LIMITS;
  private readonly o: Options;
  private runs = new Map<string, BenchmarkRun>();
  private active: { runs: BenchmarkRun[]; cancelled: boolean } | null = null;
  constructor(options: Options) { this.o = options; }

  /** Worst case assumes every request uses the full output cap at the configured list price. */
  estimate(value: unknown): { worstCaseUsd: number; perRequestUsd: number; price?: Price; models?: { modelId: string; worstCaseUsd: number; perRequestUsd: number }[] } {
    if (isSuite(value)) {
      const suite = this.parseSuite(value);
      const models = suite.modelIds.map(modelId => ({ modelId, ...this.estimateOne({ ...suite, modelId }) }));
      return { worstCaseUsd: round(models.reduce((n, m) => n + m.worstCaseUsd, 0)), perRequestUsd: round(models.reduce((n, m) => n + m.perRequestUsd, 0)), models: models.map(({ modelId, worstCaseUsd, perRequestUsd }) => ({ modelId, worstCaseUsd, perRequestUsd })) };
    }
    return this.estimateOne(this.parse(value));
  }
  private estimateOne(params: z.infer<typeof paramsSchema>): { worstCaseUsd: number; perRequestUsd: number; price: Price } {
    const model = this.model(params.modelId);
    const price = priceFor(this.o.prices, model.baseModel, new Date());
    if (!price) throw new GatewayError(400, 'benchmark_no_price', `${model.id} has no configured price, so a budget cannot be enforced. Add it to config/prices.json first, or leave it out.`);
    if (price.currency !== 'USD') throw new GatewayError(400, 'benchmark_currency', 'Benchmark budgets are in USD; the configured price uses another currency.');
    const perRequestUsd = (prompts[params.prompt].approxInputTokens * price.input + params.maxOutputTokens * price.output) / 1_000_000;
    return { worstCaseUsd: round(perRequestUsd * params.requests), perRequestUsd, price };
  }

  /** Starts one model, or a suite over several models run in parallel or one after another. */
  async start(value: unknown): Promise<BenchmarkRun[]> {
    const suite: SuiteParams = isSuite(value) ? this.parseSuite(value) : (() => { const p = this.parse(value); const { modelId, ...rest } = p; return { ...rest, modelIds: [modelId], mode: 'sequential' as const }; })();
    if (suite.confirm !== true) throw new GatewayError(400, 'confirmation_required', 'Confirm that this benchmark makes paid upstream requests.');
    if (this.active) throw new GatewayError(409, 'benchmark_running', 'Another benchmark is running. Cancel it or wait for it to finish.');
    const plans = suite.modelIds.map(modelId => ({ modelId, ...this.estimateOne({ ...suite, modelId, confirm: undefined }) }));
    const worstCase = round(plans.reduce((n, p) => n + p.worstCaseUsd, 0));
    if (worstCase > suite.budgetUsd) throw new GatewayError(400, 'benchmark_over_budget', `Worst-case estimate $${worstCase.toFixed(4)} exceeds the budget $${suite.budgetUsd}. Reduce models, requests or output tokens, or raise the budget.`);
    const multi = suite.modelIds.length > 1;
    const suiteId = multi ? randomUUID() : undefined;
    const createdAt = new Date().toISOString();
    const runs: BenchmarkRun[] = plans.map(p => ({
      id: randomUUID(), createdAt, status: 'running', worstCaseUsd: p.worstCaseUsd, requestIds: [], summary: emptySummary(),
      params: { modelId: p.modelId, requests: suite.requests, concurrency: suite.concurrency, maxOutputTokens: suite.maxOutputTokens, prompt: suite.prompt, budgetUsd: multi ? p.worstCaseUsd : suite.budgetUsd,
        ...(multi ? { suiteId, suiteMode: suite.mode, suiteBudgetUsd: suite.budgetUsd } : {}) },
    }));
    const job = { runs, cancelled: false };
    this.active = job;
    for (const run of runs) { this.runs.set(run.id, run); await this.persist(run); }
    const budget: Budget = { limit: suite.budgetUsd, spent: 0 };
    const perRequest = new Map(plans.map(p => [p.modelId, p.perRequestUsd]));
    const one = (run: BenchmarkRun) => this.execute(run, perRequest.get(run.params.modelId)!, budget, job)
      .catch(() => { run.status = 'failed'; run.summary.stopReason = 'internal_error'; })
      .finally(() => this.persist(run));
    void (async () => {
      if (suite.mode === 'parallel') await Promise.all(runs.map(one));
      else for (const run of runs) {
        // Later models in a sequential suite are skipped once the suite is cancelled or out of budget.
        if (job.cancelled || budget.spent + perRequest.get(run.params.modelId)! > budget.limit) {
          run.status = job.cancelled ? 'cancelled' : 'stopped'; run.summary.stopReason = job.cancelled ? 'cancelled' : 'budget';
          await this.persist(run);
          continue;
        }
        await one(run);
      }
    })().finally(() => { this.active = null; });
    return runs;
  }

  cancel(id: string): BenchmarkRun {
    const run = this.runs.get(id);
    if (!run) throw new GatewayError(404, 'benchmark_not_found', 'Unknown benchmark run.');
    // Cancelling any run of a suite cancels the whole suite.
    if (this.active?.runs.some(r => r.id === id)) this.active.cancelled = true;
    return run;
  }

  async list(): Promise<BenchmarkRun[]> {
    const stored = new Map<string, BenchmarkRun>();
    if (this.o.store) {
      try {
        for (const r of (await this.o.store.query('SELECT run_id, created_at, status, params, summary FROM benchmark_runs ORDER BY created_at DESC LIMIT 60')).rows) {
          const s = object(r.summary);
          stored.set(String(r.run_id), { id: String(r.run_id), createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at), status: r.status as BenchmarkRun['status'], params: r.params as BenchmarkParams, worstCaseUsd: Number(s.worstCaseUsd ?? 0), requestIds: [], summary: { ...emptySummary(), ...(object(s.summary) as Partial<BenchmarkSummary>) } });
        }
      } catch { /* the in-memory list still works */ }
    }
    for (const r of this.runs.values()) stored.set(r.id, r);
    return [...stored.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 60);
  }

  private async execute(run: BenchmarkRun, perRequestUsd: number, budget: Budget, job: { cancelled: boolean }): Promise<void> {
    const model = this.model(run.params.modelId);
    const prompt = prompts[run.params.prompt].text;
    // Low reasoning effort where the deployment supports reasoning; nothing is sent where it does not.
    const reasoning = model.capabilities.reasoning !== false;
    const body: Record<string, unknown> = model.protocol === 'messages'
      ? { model: model.id, max_tokens: run.params.maxOutputTokens, stream: true, ...(reasoning ? { thinking: { type: 'adaptive' }, output_config: { effort: 'low' } } : {}), messages: [{ role: 'user', content: prompt }] }
      : { model: model.id, max_output_tokens: run.params.maxOutputTokens, stream: true, store: false, ...(reasoning ? { reasoning: { effort: 'low' } } : {}), input: prompt };
    const started = new Date(Date.now() - 1000);
    let issued = 0, consecutiveErrors = 0, stop: string | null = null;
    const next = async (): Promise<void> => {
      while (!stop) {
        if (job.cancelled) { stop = 'cancelled'; break; }
        if (issued >= run.params.requests) break;
        // Never start a request whose worst case could push spending over the budget.
        if (budget.spent + perRequestUsd > budget.limit) { stop = 'budget'; break; }
        issued++;
        budget.spent += perRequestUsd;
        const result = await this.o.inject(model.protocol, body);
        if (result.requestId) run.requestIds.push(result.requestId);
        const actual = this.actualCost(model, result.body);
        if (actual !== null) budget.spent += actual - perRequestUsd;
        run.summary.attempts++;
        if (result.status === 200 && actual !== null) { run.summary.success++; consecutiveErrors = 0; }
        else {
          const key = result.status === 200 ? 'stream_incomplete' : String(result.status);
          run.summary.errors[key] = (run.summary.errors[key] ?? 0) + 1;
          consecutiveErrors++;
          // Authentication, authorisation, quota and rate-limit failures will not improve by retrying.
          if ([401, 403, 429].includes(result.status)) stop = `http_${result.status}`;
          else if (consecutiveErrors >= 2) stop = 'consecutive_errors';
        }
      }
    };
    await Promise.all(Array.from({ length: run.params.concurrency }, () => next()));
    run.summary.stopReason = stop;
    run.status = stop === 'cancelled' ? 'cancelled' : stop ? 'stopped' : 'completed';
    await this.summarise(run, started);
  }

  private actualCost(model: Model, sse: string): number | null {
    const observation = new Observation(model.protocol, performance.now());
    try { const parser = new SseParser(e => observation.event(e)); parser.push(Buffer.from(sse)); parser.finish(); }
    catch { return null; }
    if (observation.terminal !== 'success') return null;
    return estimateCost(model, observation.usage, new Date(), this.o.prices, observation.billing).amount;
  }

  // Final numbers come from the ledger so they match what the Portal shows for these attempts.
  private async summarise(run: BenchmarkRun, since: Date): Promise<void> {
    let rows: Record<string, unknown>[] = [];
    try { rows = (await this.o.rows(since)).filter(r => run.requestIds.includes(String(r.request_id))); } catch { return; }
    const ok = rows.filter(r => r.status === 'success');
    const pick = (k: string) => ok.map(r => r[k]).filter((v): v is number => typeof v === 'number').sort((a, b) => a - b);
    let cost = 0, unknown = 0, currency: string | null = null;
    for (const r of rows) { const e = object(r.estimate); if (typeof e.amount === 'number') { cost += e.amount; currency ??= typeof e.currency === 'string' ? e.currency : null; } else unknown++; }
    Object.assign(run.summary, {
      estimatedCost: Math.round(cost * 1e8) / 1e8, currency, unknownCost: unknown,
      ttfbP50: percentile(pick('ttfb_ms'), 50), ttftP50: percentile(pick('first_content_ms'), 50), ttftP95: percentile(pick('first_content_ms'), 95),
      ttltP50: percentile(pick('last_content_ms'), 50), durationP50: percentile(pick('duration_ms'), 50),
    });
  }

  private async persist(run: BenchmarkRun): Promise<void> {
    if (!this.o.store) return;
    try {
      await this.o.store.query(`INSERT INTO benchmark_runs(run_id, status, params, summary) VALUES ($1,$2,$3,$4)
        ON CONFLICT (run_id) DO UPDATE SET status = EXCLUDED.status, summary = EXCLUDED.summary`,
      [run.id, run.status, JSON.stringify(run.params), JSON.stringify({ worstCaseUsd: run.worstCaseUsd, summary: run.summary })]);
    } catch { /* runs remain visible in memory */ }
  }
  private parse(value: unknown): BenchmarkParams {
    const parsed = paramsSchema.safeParse(value);
    if (!parsed.success) throw new GatewayError(400, 'invalid_benchmark', `Invalid benchmark: requests 1-${LIMITS.maxRequests}, concurrency 1-${LIMITS.maxConcurrency}, output ${LIMITS.minOutput}-${LIMITS.maxOutput} tokens, budget up to $${LIMITS.maxBudget}.`);
    return parsed.data;
  }
  private parseSuite(value: unknown): SuiteParams {
    const parsed = suiteSchema.safeParse(value);
    if (!parsed.success) throw new GatewayError(400, 'invalid_benchmark', `Invalid benchmark: 1-${LIMITS.maxModels} distinct models, mode parallel or sequential, requests 1-${LIMITS.maxRequests} and concurrency 1-${LIMITS.maxConcurrency} per model, output ${LIMITS.minOutput}-${LIMITS.maxOutput} tokens, total budget up to ${LIMITS.maxBudget}.`);
    for (const id of parsed.data.modelIds) this.model(id);
    return parsed.data;
  }
  private model(id: string): Model {
    const model = this.o.config.models.find(m => m.id === id);
    if (!model) throw new GatewayError(400, 'unknown_model', 'Choose a configured platform model ID');
    if (!isChatProtocol(model.protocol)) throw new GatewayError(400, 'unsupported_protocol', 'Benchmarks measure chat models only');
    return model;
  }
}
const round = (n: number) => Math.round(n * 1e6) / 1e6;
const isSuite = (value: unknown) => !!value && typeof value === 'object' && 'modelIds' in value;
function emptySummary(): BenchmarkSummary {
  return { attempts: 0, success: 0, errors: {}, estimatedCost: 0, currency: null, unknownCost: 0, ttfbP50: null, ttftP50: null, ttftP95: null, ttltP50: null, durationP50: null, stopReason: null };
}
