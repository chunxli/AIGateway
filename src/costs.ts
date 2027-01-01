import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { object } from './observation.ts';
import { GatewayError } from './providers.ts';
import { SerialQueue, writeFileAtomic } from './atomic-file.ts';
import { MANAGEMENT_SCOPE, type AzureConnections } from './connections.ts';

const ARM = 'https://management.azure.com';
const API = '2023-11-01';
export interface CostResult {
  connectionId: string; subscriptionId: string; month: string; queriedAt: string;
  status: 'ok' | 'failed'; error: string | null;
  total: number | null; currency: string | null; byService: { service: string; cost: number }[];
  /** Foundry / Cognitive Services accounts only, keyed by lower-case ARM resource ID. */
  byResource?: { resourceId: string; cost: number }[];
  /** Set when the latest refresh failed but an earlier successful result for the same month is kept. */
  refreshError?: { at: string; error: string } | null;
}
export interface CostAlert { connectionId: string; label: string; month: string; total: number; threshold: number; currency: string | null }
const settingsSchema = z.object({
  thresholds: z.record(z.string(), z.number().positive().max(1e9)).default({}),
  // Acknowledged "<month>:<threshold>" per connection, so a new month or a new threshold alerts again.
  acknowledged: z.record(z.string(), z.string()).default({}),
  results: z.record(z.string(), z.unknown()).default({}),
}).strict();
// Cost Management reports by UTC date, so months are UTC calendar months.
export const month = (d = new Date()) => d.toISOString().slice(0, 7);
const round2 = (n: number) => Math.round(n * 100) / 100;
const round4 = (n: number) => Math.round(n * 1e4) / 1e4;

/**
 * Month-to-date Azure cost per subscription from the Cost Management query API (a read-only POST),
 * with optional thresholds. Cost data lags by hours and is not invoice-final; amounts are shown as
 * reported, in the subscription's billing currency.
 */
export class CostMonitor {
  private readonly connections: AzureConnections;
  private readonly path: string;
  private readonly fetcher: typeof fetch;
  private settings: z.infer<typeof settingsSchema> = { thresholds: {}, acknowledged: {}, results: {} };
  private running = new Map<string, Promise<CostResult>>();
  private readonly serial = new SerialQueue();
  constructor(connections: AzureConnections, path: string, fetcher?: typeof fetch) { this.connections = connections; this.path = path; this.fetcher = fetcher ?? fetch; }
  static async load(connections: AzureConnections, path: string, fetcher?: typeof fetch): Promise<CostMonitor> {
    const m = new CostMonitor(connections, path, fetcher);
    try { m.settings = settingsSchema.parse(JSON.parse(await readFile(path, 'utf8'))); }
    catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e; }
    return m;
  }

  state() {
    return {
      month: month(),
      subscriptions: this.connections.list().map(c => ({
        connectionId: c.id, label: c.label, subscriptionId: c.subscriptionId, connectionState: c.status.state,
        threshold: this.settings.thresholds[c.id] ?? null, result: (this.settings.results[c.id] as CostResult | undefined) ?? null,
      })),
      alerts: this.alerts(),
    };
  }
  alerts(): CostAlert[] {
    const now = month();
    const out: CostAlert[] = [];
    for (const c of this.connections.list()) {
      const threshold = this.settings.thresholds[c.id];
      const r = this.settings.results[c.id] as CostResult | undefined;
      if (!threshold || !r || r.status !== 'ok' || r.month !== now || r.total === null || r.total < threshold) continue;
      if (this.settings.acknowledged[c.id] === `${now}:${threshold}`) continue;
      out.push({ connectionId: c.id, label: c.label, month: now, total: r.total, threshold, currency: r.currency });
    }
    return out;
  }

  /** Latest stored result for one connection, or null. */
  result(connectionId: string): CostResult | null { return (this.settings.results[connectionId] as CostResult | undefined) ?? null; }

  setThreshold(connectionId: string, value: unknown) { return this.serial.run(() => this.setThresholdNow(connectionId, value)); }
  private async setThresholdNow(connectionId: string, value: unknown) {
    this.connections.get(connectionId);
    if (value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1e9))
      throw new GatewayError(400, 'invalid_threshold', 'Threshold must be a positive amount in the billing currency, or null to remove it.');
    const thresholds = { ...this.settings.thresholds };
    if (value === null) delete thresholds[connectionId]; else thresholds[connectionId] = value;
    await this.save({ ...this.settings, thresholds });
    return this.state();
  }
  acknowledge(connectionId: string) { return this.serial.run(() => this.acknowledgeNow(connectionId)); }
  private async acknowledgeNow(connectionId: string) {
    const threshold = this.settings.thresholds[connectionId];
    if (!threshold) return this.state();
    await this.save({ ...this.settings, acknowledged: { ...this.settings.acknowledged, [connectionId]: `${month()}:${threshold}` } });
    return this.state();
  }

  /** Refreshes one subscription, or every subscription that has a threshold when no id is given. */
  async refresh(connectionId?: string): Promise<CostResult[]> {
    const ids = connectionId ? [connectionId] : Object.keys(this.settings.thresholds).filter(id => this.connections.all().some(c => c.id === id));
    const results: CostResult[] = [];
    for (const id of ids) {
      let task = this.running.get(id);
      if (!task) { task = this.query(id).finally(() => this.running.delete(id)); this.running.set(id, task); }
      results.push(await task);
    }
    // Built inside the queue so a threshold saved meanwhile is kept.
    if (results.length) await this.serial.run(() => this.save({ ...this.settings, results: { ...this.settings.results, ...Object.fromEntries(results.map(r => [r.connectionId, this.merge(r)])) } }));
    return results;
  }
  /** A failed refresh keeps the last successful figure of the same month, so totals and alerts are not lost. */
  private merge(next: CostResult): CostResult {
    const previous = this.settings.results[next.connectionId] as CostResult | undefined;
    if (next.status === 'ok' || !previous || previous.status !== 'ok' || previous.month !== next.month) return { ...next, refreshError: null };
    return { ...previous, refreshError: { at: next.queriedAt, error: next.error ?? '刷新失败' } };
  }

  private async query(connectionId: string): Promise<CostResult> {
    const c = this.connections.get(connectionId);
    const base: CostResult = { connectionId, subscriptionId: c.subscriptionId, month: month(), queriedAt: new Date().toISOString(), status: 'failed', error: null, total: null, currency: null, byService: [] };
    let token: string;
    try { token = await this.connections.token(connectionId, MANAGEMENT_SCOPE); }
    catch (e) { return { ...base, error: e instanceof GatewayError ? e.message : '无法获取管理面令牌' }; }
    try {
      // ServiceName plus ResourceId in one query: per-service totals and per-resource figures for reconciliation.
      const body = JSON.stringify({ type: 'ActualCost', timeframe: 'MonthToDate', dataset: { granularity: 'None', aggregation: { totalCost: { name: 'Cost', function: 'Sum' } }, grouping: [{ type: 'Dimension', name: 'ServiceName' }, { type: 'Dimension', name: 'ResourceId' }] } });
      let url: string | null = `${ARM}/subscriptions/${c.subscriptionId}/providers/Microsoft.CostManagement/query?api-version=${API}`;
      let columns: string[] = [];
      const rows: unknown[][] = [];
      for (let page = 0; url && page < 10; page++) {
        const r: Response = await this.fetcher(url, {
          method: 'POST', signal: AbortSignal.timeout(30000),
          // A named client type gets its own Cost Management throttling bucket instead of the shared default.
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ClientType: 'AIGateway' }, body,
        });
        if (!r.ok) {
          const error = r.status === 403 ? '无费用读取权限（403）：需要该订阅的 Cost Management Reader 或 Reader 角色'
            : r.status === 429 ? `Cost Management 限流（429），请约 ${Number(r.headers.get('x-ms-ratelimit-microsoft.costmanagement-clienttype-retry-after') ?? r.headers.get('retry-after')) || 60} 秒后再刷新` : r.status === 401 ? '管理面令牌被拒绝（401）' : `Cost Management 返回 ${r.status}`;
          return { ...base, error };
        }
        const props = object(object(await r.json()).properties);
        if (!columns.length && Array.isArray(props.columns)) columns = props.columns.map(col => String(object(col).name).toLowerCase());
        if (Array.isArray(props.rows)) rows.push(...props.rows.filter(Array.isArray) as unknown[][]);
        url = typeof props.nextLink === 'string' && props.nextLink.startsWith(`${ARM}/`) ? props.nextLink : null;
      }
      // A total built from some of the pages would understate the month and could miss an alert.
      if (url) return { ...base, error: '费用明细超过 10 页，合计不完整，本次未更新' };
      const ci = columns.indexOf('cost') >= 0 ? columns.indexOf('cost') : columns.findIndex(n => n.includes('cost'));
      const si = columns.indexOf('servicename'), ri = columns.indexOf('resourceid'), cu = columns.indexOf('currency');
      if (ci < 0) return { ...base, error: 'Cost Management 返回的数据中没有费用列' };
      const sum = (key: (row: unknown[]) => string | null) => {
        const m = new Map<string, number>();
        for (const row of rows) { const k = key(row); if (k !== null) m.set(k, (m.get(k) ?? 0) + (Number(row[ci]) || 0)); }
        return m;
      };
      const byService = [...sum(row => si >= 0 ? String(row[si] || '未知') : '合计')].map(([service, cost]) => ({ service, cost: round2(cost) }))
        .filter(x => x.cost !== 0).sort((a, b) => b.cost - a.cost);
      const byResource = ri < 0 ? [] : [...sum(row => { const id = String(row[ri] ?? '').toLowerCase(); return id.includes('/providers/microsoft.cognitiveservices/accounts/') ? id : null; })]
        .map(([resourceId, cost]) => ({ resourceId, cost: round4(cost) })).sort((a, b) => b.cost - a.cost);
      const total = round2(rows.reduce((n, row) => n + (Number(row[ci]) || 0), 0));
      const currency = cu >= 0 && rows[0] ? String(rows[0][cu]) : null;
      return { ...base, status: 'ok', total, currency, byService: byService.slice(0, 12), byResource };
    } catch { return { ...base, error: '无法连接 Cost Management（网络或超时）' }; }
  }

  private async save(next: z.infer<typeof settingsSchema>): Promise<void> {
    try { await writeFileAtomic(this.path, JSON.stringify(next, null, 2)); }
    catch { throw new GatewayError(503, 'cost_persistence_failed', 'Could not save cost settings; nothing was changed.'); }
    this.settings = next;
  }
}
