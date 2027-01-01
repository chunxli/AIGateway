import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { Model } from './config.ts';
import type { BillingContext, Usage } from './observation.ts';

const rate = z.number().nonnegative().nullable().default(null);
export const priceSchema = z.object({
  baseModels: z.array(z.string().min(1)).min(1),
  currency: z.string().regex(/^[A-Z]{3}$/),
  unit: z.literal('per_1m_tokens'),
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: rate,
  cacheWrite5m: rate,
  cacheWrite1h: rate,
  cacheWrite30m: rate,
  cacheWrite12h: rate,
  source: z.enum(['public', 'manual', 'contract']),
  sourceUrl: z.url().optional(),
  // null means the effective date is unknown; the price is then assumed for every request.
  effectiveFrom: z.iso.date().nullable(),
  retrievedAt: z.iso.date().optional(),
  note: z.string().max(500).optional(),
}).strict();
export type Price = z.infer<typeof priceSchema>;
export const pricesSchema = z.array(priceSchema);

export async function loadPrices(path = process.env.GATEWAY_PRICES ?? 'config/prices.json'): Promise<Price[]> {
  try { return pricesSchema.parse(JSON.parse(await readFile(path, 'utf8'))); }
  catch (e) { if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return []; throw e; }
}

// Per price table: entries for each base model, latest effectiveFrom first (undated last).
const indexes = new WeakMap<readonly Price[], Map<string, Price[]>>();
function index(prices: readonly Price[]): Map<string, Price[]> {
  let byModel = indexes.get(prices);
  if (!byModel) {
    byModel = new Map();
    for (const p of prices) for (const m of p.baseModels) { const list = byModel.get(m); if (list) list.push(p); else byModel.set(m, [p]); }
    // Stable sort keeps file order among entries with the same date, as before.
    for (const list of byModel.values()) list.sort((a, b) => (b.effectiveFrom ?? '').localeCompare(a.effectiveFrom ?? ''));
    indexes.set(prices, byModel);
  }
  return byModel;
}
export function priceFor(prices: readonly Price[], baseModel: string, at: Date): Price | null {
  const day = at.toISOString().slice(0, 10);
  // Latest dated entry in effect wins; an undated entry is only a fallback.
  return index(prices).get(baseModel)?.find(p => p.effectiveFrom === null || p.effectiveFrom <= day) ?? null;
}

export interface CostEstimate {
  status: 'estimated' | 'partial' | 'unknown_usage' | 'no_price';
  amount: number | null;
  currency: string | null;
  source: Price['source'] | null;
  notes: string[];
}

const perToken = (tokens: number, ratePerMillion: number) => tokens * ratePerMillion / 1_000_000;

/** Request-level estimate from native usage and a configured price. Not an Azure invoice amount. */
export function estimateCost(model: Pick<Model, 'baseModel' | 'protocol'> | undefined, usage: Partial<Usage>, createdAt: Date, prices: readonly Price[], billing?: Partial<BillingContext> | null): CostEstimate {
  const empty = (status: CostEstimate['status'], notes: string[] = []): CostEstimate => ({ status, amount: null, currency: null, source: null, notes });
  if (!model) return empty('no_price', ['模型已不在当前配置中']);
  const price = priceFor(prices, model.baseModel, createdAt);
  if (!price) return empty('no_price');
  if (usage.input == null && usage.output == null) return { ...empty('unknown_usage'), currency: price.currency, source: price.source };
  const notes: string[] = [];
  let partial = usage.input == null || usage.output == null;
  if (partial) notes.push('输入或输出用量缺失');
  const n = (v: number | null | undefined) => v ?? 0;
  const priced = (tokens: number, value: number | null, label: string) => {
    if (tokens <= 0) return 0;
    if (value === null) { partial = true; notes.push(`${label}未配置价格`); return 0; }
    return perToken(tokens, value);
  };
  let amount = perToken(n(usage.output), price.output);
  if (model.protocol === 'messages') {
    amount += perToken(n(usage.input), price.input) + priced(n(usage.cachedInput), price.cacheRead, '缓存读取');
    const w5 = n(usage.cacheWrite5m), w1 = n(usage.cacheWrite1h);
    amount += priced(w5, price.cacheWrite5m, '5 分钟缓存写入') + priced(w1, price.cacheWrite1h, '1 小时缓存写入');
    const unclassified = n(usage.cacheCreation) - w5 - w1;
    if (unclassified > 0) { partial = true; notes.push('部分缓存写入未区分 TTL，未计价'); }
    if (billing?.inferenceGeo && billing.inferenceGeo !== 'global') notes.push(`推理地域为 ${billing.inferenceGeo}，地域溢价未计入`);
    if (billing?.speed && billing.speed !== 'standard') notes.push(`速度档位为 ${billing.speed}，加价未计入`);
  } else {
    const cached = n(usage.cachedInput), w30 = n(usage.cacheWrite30m), w12 = n(usage.cacheWrite12h);
    const uncached = n(usage.input) - cached - w30 - w12;
    if (uncached < 0) { partial = true; notes.push('缓存明细超过输入总量，无法拆分'); }
    else amount += perToken(uncached, price.input);
    amount += priced(cached, price.cacheRead, '缓存读取') + priced(w30, price.cacheWrite30m, '30 分钟缓存写入') + priced(w12, price.cacheWrite12h, '12 小时缓存写入');
    const unclassified = n(usage.cacheCreation) - w30 - w12;
    if (unclassified > 0) { partial = true; notes.push('部分缓存写入未区分 TTL，未计价'); }
  }
  if (billing?.serviceTier && !['standard', 'default', 'auto'].includes(billing.serviceTier)) notes.push(`服务层级为 ${billing.serviceTier}，价格差异未计入`);
  return { status: partial ? 'partial' : 'estimated', amount: Math.round(amount * 1e8) / 1e8, currency: price.currency, source: price.source, notes };
}
