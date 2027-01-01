import type { Model } from './config.ts';
import type { CostResult } from './costs.ts';
import type { InventoryAccount } from './inventory.ts';
import { object } from './observation.ts';

export interface ReconcileRow {
  resourceId: string; name: string | null; location: string | null;
  /** Month-to-date cost reported by Cost Management; null when the resource has no reported cost yet. */
  azureCost: number | null;
  /** Gateway estimate from request-level usage and the price table; only calls that went through the Gateway. */
  gatewayEstimate: number; requests: number; unpriced: number; models: string[];
  /** Reported minus estimated, only when both use the same currency. */
  difference: number | null;
}
export interface Reconciliation {
  connectionId: string; month: string; currency: string | null; gatewayCurrency: string | null; queriedAt: string | null;
  rows: ReconcileRow[];
  /** Gateway calls in this month whose resource is not in the inventory of any subscription. */
  unmatched: { requests: number; estimate: number };
  ledgerTruncated: boolean;
}

const host = (url: string | null | undefined) => { try { return url ? new URL(url).hostname.split('.')[0]!.toLowerCase() : null; } catch { return null; } };

/**
 * Lines up Azure-reported month-to-date cost per Foundry resource with the Gateway's request-level
 * estimates for the same UTC month. The two are expected to differ: reporting lag, calls that did
 * not go through the Gateway, fixed or provisioned charges, discounts and price-table accuracy.
 */
export function reconcile(input: {
  connectionId: string; month: string; cost: CostResult | null; accounts: InventoryAccount[]; models: Model[];
  rows: Record<string, unknown>[]; ledgerTruncated: boolean;
}): Reconciliation {
  const mine = input.accounts.filter(a => a.connectionId === input.connectionId);
  // Lookup tables built once: this runs for up to MAX_LIST ledger rows.
  const byKey = new Map<string, InventoryAccount>();
  for (const a of input.accounts)
    for (const k of [a.name, a.subdomain, host(a.endpoint)]) if (k && !byKey.has(k.toLowerCase())) byKey.set(k.toLowerCase(), a);
  const modelHost = new Map(input.models.map(m => [m.id, host(m.endpoint)?.toLowerCase() ?? null]));
  const owner = (row: Record<string, unknown>): InventoryAccount | null => {
    const resource = typeof row.resource === 'string' ? byKey.get(row.resource.toLowerCase()) : undefined;
    if (resource) return resource;
    const h = modelHost.get(String(row.model_id));
    return (h && byKey.get(h)) || null;
  };
  const cost = input.cost && input.cost.status === 'ok' && input.cost.month === input.month ? input.cost : null;
  const out = new Map<string, ReconcileRow>();
  const line = (resourceId: string, account: InventoryAccount | null): ReconcileRow => {
    const id = resourceId.toLowerCase();
    let r = out.get(id);
    if (!r) {
      r = { resourceId: account?.id ?? resourceId, name: account?.name ?? resourceId.split('/').pop() ?? null, location: account?.location ?? null, azureCost: null, gatewayEstimate: 0, requests: 0, unpriced: 0, models: [], difference: null };
      out.set(id, r);
    }
    return r;
  };
  for (const c of cost?.byResource ?? []) {
    if (!c.resourceId.includes(`/subscriptions/${(mine[0]?.subscriptionId ?? input.cost?.subscriptionId ?? '').toLowerCase()}/`)) continue;
    line(c.resourceId, mine.find(a => a.id.toLowerCase() === c.resourceId) ?? null).azureCost = c.cost;
  }
  let gatewayCurrency: string | null = null;
  const unmatched = { requests: 0, estimate: 0 };
  for (const row of input.rows) {
    const account = owner(row);
    const e = object(row.estimate);
    const amount = typeof e.amount === 'number' ? e.amount : null;
    if (amount !== null && typeof e.currency === 'string') gatewayCurrency ??= e.currency;
    if (!account) { unmatched.requests++; unmatched.estimate += amount ?? 0; continue; }
    if (account.connectionId !== input.connectionId) continue;
    const r = line(account.id, account);
    r.requests++;
    if (amount === null) r.unpriced++; else r.gatewayEstimate += amount;
    if (typeof row.model_id === 'string' && !r.models.includes(row.model_id)) r.models.push(row.model_id);
  }
  const currency = cost?.currency ?? null;
  for (const r of out.values()) {
    r.gatewayEstimate = Math.round(r.gatewayEstimate * 1e4) / 1e4;
    if (r.azureCost !== null && currency && currency === gatewayCurrency) r.difference = Math.round((r.azureCost - r.gatewayEstimate) * 1e4) / 1e4;
  }
  return {
    connectionId: input.connectionId, month: input.month, currency, gatewayCurrency, queriedAt: cost?.queriedAt ?? null,
    rows: [...out.values()].sort((a, b) => (b.azureCost ?? 0) + b.gatewayEstimate - (a.azureCost ?? 0) - a.gatewayEstimate),
    unmatched: { requests: unmatched.requests, estimate: Math.round(unmatched.estimate * 1e4) / 1e4 }, ledgerTruncated: input.ledgerTruncated,
  };
}
