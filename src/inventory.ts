import { appendFile, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Config } from './config.ts';
import type { Database } from './db/ledger.ts';
import { object } from './observation.ts';
import { GatewayError } from './providers.ts';
import { mapLimit } from './map-limit.ts';
import { SerialQueue, writeFileAtomic } from './atomic-file.ts';
import { MANAGEMENT_SCOPE } from './connections.ts';

/** What inventory needs from connections: the local AzureConnections and the online adapter provide it. */
export interface InventoryConnections {
  all(): { id: string; label: string; subscriptionId: string }[];
  get(id: string): unknown;
  token(id: string, scope: string): Promise<string>;
  list(): unknown[];
  warning: string | null;
  persistLogins: boolean;
  persistenceAvailable(): boolean;
}

const ARM = 'https://management.azure.com';
const API = '2024-10-01';

export interface InventoryDeployment {
  name: string; model: string | null; version: string | null; format: string | null;
  sku: string | null; capacity: number | null; state: string | null; versionUpgrade: string | null;
  // The deployment's reported capabilities (e.g. imageGenerations, audioSpeech, videoGenerations).
  capabilities?: Record<string, string>;
  configured: string[];
}
export interface InventoryAccount {
  id: string; name: string; subscriptionId: string; connectionId: string; resourceGroup: string | null; location: string | null; kind: string | null; sku: string | null;
  endpoint: string | null; subdomain: string | null; state: string | null; source: 'subscription' | 'manual';
  deployments: InventoryDeployment[] | null; deploymentsError: string | null;
}
export interface InventoryQuota { connectionId: string; location: string; name: string; current: number | null; limit: number | null; unit: string | null }
export interface SubscriptionResult { connectionId: string; label: string; subscriptionId: string; status: 'ok' | 'partial' | 'failed' | 'skipped'; error: string | null; accounts: number }
export interface InventorySnapshot {
  id: string; syncedAt: string; status: 'ok' | 'partial' | 'failed'; error: string | null;
  subscriptions: SubscriptionResult[]; accounts: InventoryAccount[]; quotas: InventoryQuota[]; unmatchedModels: string[];
}
export interface AccountModel { name: string; version: string; format: string | null; isDefaultVersion: boolean; lifecycle: string | null; deprecation: string | null; skus: { name: string; defaultCapacity: number | null; maxCapacity: number | null }[] }

const resourceIdPattern = /^\/subscriptions\/([0-9a-f-]{36})\/resourceGroups\/[\w.()-]{1,90}\/providers\/Microsoft\.CognitiveServices\/accounts\/[\w-]{2,64}$/i;
const settingsSchema = z.object({
  resources: z.array(z.union([z.string(), z.object({ resourceId: z.string(), connectionId: z.string() }).strict()])).max(100).default([]),
  allowDeploymentWrites: z.boolean().default(false),
}).strict();
type Manual = { resourceId: string; connectionId: string };
const str = (v: unknown) => typeof v === 'string' && v ? v : null;
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : null;
function armError(status: number): string {
  return status === 401 ? '管理面令牌被拒绝（401）' : status === 403 ? '无管理面权限（403）：该账号需要此范围的相应 RBAC 角色；这与模型推理权限无关'
    : status === 404 ? '资源或订阅不存在，或当前账号不可见（404）' : status === 409 ? '与现有资源状态冲突（409）' : status === 429 ? 'Azure 管理 API 限流（429），稍后再试' : `Azure 管理 API 返回 ${status}`;
}

/**
 * Azure Resource Manager inventory across several subscriptions. Each subscription is read with its
 * own connection's credential. Reads run only on request. The single write (creating a deployment) is
 * disabled by default, needs explicit confirmation, targets only discovered accounts, and is audited.
 */
export class InventoryService {
  private readonly config: Config;
  private readonly connections: InventoryConnections;
  private readonly serial = new SerialQueue();
  private readonly db: Database | undefined;
  private readonly settingsPath: string;
  private readonly auditPath: string;
  private readonly fetcher: typeof fetch;
  private manual: Manual[] = [];
  private writes = false;
  private latest: InventorySnapshot | null = null;
  private running: { scope: string; task: Promise<InventorySnapshot> } | null = null;
  static readonly keepSnapshots = 20;
  constructor(o: { config: Config; connections: InventoryConnections; db?: Database; settingsPath: string; auditPath: string; fetcher?: typeof fetch }) {
    this.config = o.config; this.connections = o.connections; this.db = o.db; this.settingsPath = o.settingsPath; this.auditPath = o.auditPath; this.fetcher = o.fetcher ?? fetch;
  }
  static async load(o: ConstructorParameters<typeof InventoryService>[0]): Promise<InventoryService> {
    const s = new InventoryService(o);
    try {
      const parsed = settingsSchema.parse(JSON.parse(await readFile(o.settingsPath, 'utf8')));
      // Older settings stored bare resource IDs; they belong to the default connection.
      s.manual = parsed.resources.map(r => typeof r === 'string' ? { resourceId: r, connectionId: 'default' } : r);
      s.writes = parsed.allowDeploymentWrites;
    } catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e; }
    if (o.db) {
      try {
        const row = (await o.db.query('SELECT data FROM inventory_snapshots ORDER BY synced_at DESC LIMIT 1')).rows[0];
        if (row && Array.isArray(object(row.data).subscriptions)) s.latest = row.data as InventorySnapshot;
      } catch { /* no stored snapshot yet */ }
    }
    return s;
  }
  snapshot(): InventorySnapshot | null { return this.latest; }
  async state() {
    return { snapshot: this.latest, manualResources: [...this.manual], connections: this.connections.list(), allowDeploymentWrites: this.writes, syncing: !!this.running, syncingScope: this.running?.scope ?? null, connectionWarning: this.connections.warning, persistLogins: this.connections.persistLogins, persistenceAvailable: this.connections.persistenceAvailable() };
  }

  setManual(resourceId: unknown, connectionId: unknown, action: 'add' | 'remove') { return this.serial.run(() => this.setManualNow(resourceId, connectionId, action)); }
  private async setManualNow(resourceId: unknown, connectionId: unknown, action: 'add' | 'remove') {
    if (typeof resourceId !== 'string' || !resourceIdPattern.test(resourceId))
      throw new GatewayError(400, 'invalid_resource_id', 'Provide a full ARM resource ID: /subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.CognitiveServices/accounts/<name>.');
    const conn = typeof connectionId === 'string' ? connectionId : 'default';
    if (action === 'add') this.connections.get(conn);
    const rest = this.manual.filter(r => r.resourceId.toLowerCase() !== resourceId.toLowerCase());
    await this.saveSettings(action === 'add' ? [...rest, { resourceId, connectionId: conn }] : rest, this.writes);
    return this.state();
  }
  setWrites(enabled: unknown) { return this.serial.run(() => this.setWritesNow(enabled)); }
  private async setWritesNow(enabled: unknown) {
    if (typeof enabled !== 'boolean') throw new GatewayError(400, 'invalid_setting', 'allowDeploymentWrites must be true or false.');
    await this.saveSettings(this.manual, enabled);
    return this.state();
  }
  connectionInUse(id: string): boolean { return this.manual.some(r => r.connectionId === id); }

  /** A request for the scope already syncing joins it; a different scope is refused rather than silently answered with another sync. */
  sync(connectionId?: string): Promise<InventorySnapshot> {
    const scope = connectionId ?? '*';
    if (this.running) {
      if (this.running.scope === scope) return this.running.task;
      throw new GatewayError(409, 'inventory_sync_running', this.running.scope === '*' ? 'All subscriptions are being synced; try again when it finishes.' : 'Another subscription is being synced; try again when it finishes.');
    }
    const task = this.collect(connectionId).finally(() => { this.running = null; });
    this.running = { scope, task };
    return task;
  }

  private async arm(connectionId: string, path: string, init?: { method: 'GET' | 'PUT'; body?: unknown }) {
    let token: string;
    try { token = await this.connections.token(connectionId, MANAGEMENT_SCOPE); }
    catch (e) { return { ok: false as const, status: 0, error: e instanceof GatewayError ? e.message : '无法获取管理面令牌' }; }
    const url = path.startsWith('/') ? `${ARM}${path}` : path;
    // nextLink comes from the response; the management token must never go to another host.
    if (!url.startsWith(`${ARM}/`)) return { ok: false as const, status: 0, error: 'Azure 返回的分页地址不在管理 API 域名下，已停止读取' };
    try {
      const r = await this.fetcher(url, {
        method: init?.method ?? 'GET', signal: AbortSignal.timeout(30000),
        headers: { authorization: `Bearer ${token}`, ...(init?.body ? { 'content-type': 'application/json' } : {}) },
        ...(init?.body ? { body: JSON.stringify(init.body) } : {}),
      });
      if (r.ok) return { ok: true as const, status: r.status, value: object(await r.json().catch(() => ({}))) };
      const detail = str(object(object(await r.json().catch(() => ({}))).error).message);
      return { ok: false as const, status: r.status, error: armError(r.status) + (detail && r.status !== 401 && r.status !== 403 ? `：${detail.slice(0, 300)}` : '') };
    } catch { return { ok: false as const, status: 0, error: '无法连接 Azure 管理 API（网络或超时）' }; }
  }
  private async list(connectionId: string, path: string) {
    const items: Record<string, unknown>[] = [];
    let next: string | null = path;
    for (let page = 0; next && page < MAX_PAGES; page++) {
      const r = await this.arm(connectionId, next);
      if (!r.ok) return { items, error: r.error };
      if (Array.isArray(r.value.value)) items.push(...r.value.value.map(object));
      next = str(r.value.nextLink);
    }
    // Hitting the page cap must show as a partial result, not as a complete but shorter list.
    return { items, error: next ? `结果超过 ${MAX_PAGES} 页，只读取了前 ${MAX_PAGES} 页` : null };
  }

  private async collect(only?: string): Promise<InventorySnapshot> {
    const connections = this.connections.all().filter(c => !only || c.id === only);
    if (only && !connections.length) throw new GatewayError(404, 'connection_not_found', 'Unknown Azure connection.');
    // A single-connection sync keeps the other subscriptions from the previous snapshot.
    const previous = only && this.latest ? this.latest : null;
    const snapshot: InventorySnapshot = {
      id: randomUUID(), syncedAt: new Date().toISOString(), status: 'ok', error: null,
      subscriptions: previous ? previous.subscriptions.filter(s => s.connectionId !== only) : [],
      accounts: previous ? previous.accounts.filter(a => a.connectionId !== only) : [],
      quotas: previous ? previous.quotas.filter(q => q.connectionId !== only) : [], unmatchedModels: [],
    };
    if (!connections.length) snapshot.error = '尚未配置任何 Azure 连接（订阅）。';
    for (const c of connections) {
      const result: SubscriptionResult = { connectionId: c.id, label: c.label, subscriptionId: c.subscriptionId, status: 'ok', error: null, accounts: 0 };
      const raw: { value: Record<string, unknown>; source: InventoryAccount['source'] }[] = [];
      const listed = await this.list(c.id, `/subscriptions/${c.subscriptionId}/providers/Microsoft.CognitiveServices/accounts?api-version=${API}`);
      if (listed.error) { result.status = listed.items.length ? 'partial' : 'failed'; result.error = listed.error; }
      raw.push(...listed.items.map(value => ({ value, source: 'subscription' as const })));
      for (const m of this.manual.filter(r => r.connectionId === c.id)) {
        if (raw.some(r => String(r.value.id).toLowerCase() === m.resourceId.toLowerCase())) continue;
        const r = await this.arm(c.id, `${m.resourceId}?api-version=${API}`);
        if (r.ok) raw.push({ value: r.value, source: 'manual' });
        else {
          if (result.status === 'ok') result.status = 'partial';
          snapshot.accounts.push({ id: m.resourceId, name: m.resourceId.split('/').pop() ?? m.resourceId, subscriptionId: resourceIdPattern.exec(m.resourceId)?.[1] ?? c.subscriptionId, connectionId: c.id, resourceGroup: null, location: null, kind: null, sku: null, endpoint: null, subdomain: null, state: null, source: 'manual', deployments: null, deploymentsError: r.error });
        }
      }
      const locations = new Set<string>();
      // Accounts are read a few at a time: one slow account no longer holds up all the others.
      const accounts = await mapLimit(raw, 6, async ({ value: a, source }) => {
        const props = object(a.properties);
        const id = String(a.id ?? '');
        const endpoint = str(props.endpoint);
        const account: InventoryAccount = {
          id, name: str(a.name) ?? id, subscriptionId: resourceIdPattern.exec(id)?.[1] ?? c.subscriptionId, connectionId: c.id,
          resourceGroup: /resourceGroups\/([^/]+)/i.exec(id)?.[1] ?? null, location: str(a.location), kind: str(a.kind), sku: str(object(a.sku).name),
          endpoint, subdomain: str(props.customSubDomainName) ?? subdomainOf(endpoint), state: str(props.provisioningState), source, deployments: null, deploymentsError: null,
        };
        const deployments = await this.list(c.id, `${id}/deployments?api-version=${API}`);
        if (deployments.error) { account.deploymentsError = deployments.error; if (result.status === 'ok') result.status = 'partial'; }
        account.deployments = deployments.items.map(d => {
          const p = object(d.properties), model = object(p.model), sku = object(d.sku);
          const name = str(d.name) ?? '';
          return { name, model: str(model.name), version: str(model.version), format: str(model.format), sku: str(sku.name), capacity: num(sku.capacity), state: str(p.provisioningState), versionUpgrade: str(p.versionUpgradeOption), capabilities: stringValues(p.capabilities), configured: this.configuredFor(account, name) };
        });
        return account;
      });
      for (const account of accounts) {
        if (account.location) locations.add(account.location);
        snapshot.accounts.push(account);
        result.accounts++;
      }
      await mapLimit([...locations], 6, async location => {
        const wanted = new Set(snapshot.accounts.filter(a => a.connectionId === c.id && a.location === location)
          .flatMap(a => (a.deployments ?? []).map(d => d.model && d.sku ? `.${d.sku}.${d.model}`.toLowerCase() : '')).filter(Boolean));
        const usages = await this.list(c.id, `/subscriptions/${c.subscriptionId}/providers/Microsoft.CognitiveServices/locations/${encodeURIComponent(location)}/usages?api-version=${API}`);
        for (const u of usages.items) {
          const name = str(object(u.name).value) ?? '';
          if ([...wanted].some(n => name.toLowerCase().endsWith(n))) snapshot.quotas.push({ connectionId: c.id, location, name, current: num(u.currentValue), limit: num(u.limit), unit: str(u.unit) });
        }
      });
      snapshot.subscriptions.push(result);
    }
    const statuses = snapshot.subscriptions.map(s => s.status);
    snapshot.status = statuses.length && statuses.every(s => s === 'failed') ? 'failed' : statuses.some(s => s !== 'ok') ? 'partial' : 'ok';
    this.refreshMatches(snapshot);
    return this.save(snapshot);
  }

  /** Recomputes which discovered deployments are served by configured Gateway models. */
  refreshMatches(snapshot = this.latest): void {
    if (!snapshot) return;
    for (const a of snapshot.accounts) for (const d of a.deployments ?? []) d.configured = this.configuredFor(a, d.name);
    const matched = new Set(snapshot.accounts.flatMap(a => (a.deployments ?? []).flatMap(d => d.configured)));
    snapshot.unmatchedModels = this.config.models.map(m => m.id).filter(id => !matched.has(id));
  }
  private configuredFor(account: Pick<InventoryAccount, 'name' | 'subdomain' | 'endpoint'>, deployment: string): string[] {
    const hosts = [account.name, account.subdomain, account.endpoint ? new URL(account.endpoint).hostname.split('.')[0] : null].filter(Boolean).map(h => h!.toLowerCase());
    return this.config.models.filter(m => m.deployment === deployment && hosts.includes(new URL(m.endpoint).hostname.split('.')[0]!.toLowerCase())).map(m => m.id);
  }
  /** Looks up a discovered account; writes and quick-add only target accounts from a real sync. */
  account(accountId: string): InventoryAccount {
    const a = this.latest?.accounts.find(x => x.id.toLowerCase() === String(accountId).toLowerCase());
    if (!a) throw new GatewayError(404, 'account_not_found', 'This account is not in the latest inventory. Sync first.');
    return a;
  }

  async accountModels(accountId: string): Promise<AccountModel[]> {
    const a = this.account(accountId);
    const r = await this.list(a.connectionId, `${a.id}/models?api-version=${API}`);
    if (r.error) throw new GatewayError(502, 'account_models_failed', `读取可部署模型失败：${r.error}`);
    return r.items.map(m => ({
      name: str(m.name) ?? '', version: str(m.version) ?? '', format: str(m.format), isDefaultVersion: m.isDefaultVersion === true,
      lifecycle: str(m.lifecycleStatus), deprecation: str(object(m.deprecation).inference),
      skus: Array.isArray(m.skus) ? m.skus.map(object).map(s => ({ name: str(s.name) ?? '', defaultCapacity: num(object(s.capacity).default), maxCapacity: num(object(s.capacity).maximum) })).filter(s => s.name) : [],
    })).filter(m => m.name && m.version).sort((x, y) => x.name.localeCompare(y.name) || y.version.localeCompare(x.version));
  }

  /** The only Azure write: create one model deployment on a discovered account. Disabled by default. */
  async createDeployment(value: unknown): Promise<{ deployment: string; state: string | null }> {
    if (!this.writes) throw new GatewayError(403, 'deployment_writes_disabled', 'Creating deployments is disabled. Enable it on the resource inventory page first.');
    const input = z.object({
      accountId: z.string(), name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/),
      model: z.object({ name: z.string().min(1), version: z.string().min(1), format: z.string().min(1) }).strict(),
      sku: z.object({ name: z.string().min(1), capacity: z.number().int().min(1).max(100000) }).strict(),
      confirm: z.literal(true),
    }).strict().safeParse(value);
    if (!input.success) throw new GatewayError(400, 'invalid_deployment', 'Provide account, deployment name (letters, digits, . _ -), model name/version/format, SKU and capacity, and confirm the paid change.');
    const p = input.data;
    const account = this.account(p.accountId);
    if ((account.deployments ?? []).some(d => d.name.toLowerCase() === p.name.toLowerCase())) throw new GatewayError(409, 'deployment_exists', 'A deployment with this name already exists on the account; updates are not supported here.');
    const available = await this.accountModels(account.id);
    const model = available.find(m => m.name === p.model.name && m.version === p.model.version && (m.format ?? p.model.format) === p.model.format);
    if (!model) throw new GatewayError(400, 'model_not_available', 'This model version is not offered for this account.');
    const sku = model.skus.find(s => s.name === p.sku.name);
    if (!sku) throw new GatewayError(400, 'sku_not_available', 'This deployment type is not offered for this model on this account.');
    if (sku.maxCapacity !== null && p.sku.capacity > sku.maxCapacity) throw new GatewayError(400, 'capacity_too_high', `Capacity exceeds the maximum ${sku.maxCapacity}.`);
    const r = await this.arm(account.connectionId, `${account.id}/deployments/${encodeURIComponent(p.name)}?api-version=${API}`, { method: 'PUT', body: { sku: p.sku, properties: { model: p.model } } });
    await appendFile(this.auditPath, JSON.stringify({ at: new Date().toISOString(), action: 'create_deployment', connectionId: account.connectionId, accountId: account.id, deployment: p.name, model: p.model, sku: p.sku, result: r.ok ? r.status : `error ${r.status}` }) + '\n', { mode: 0o600 }).catch(() => {});
    if (!r.ok) throw new GatewayError(r.status === 403 ? 403 : 502, 'deployment_create_failed', `创建部署失败：${r.error}`);
    const state = str(object(r.value.properties).provisioningState);
    account.deployments = [...(account.deployments ?? []), { name: p.name, model: p.model.name, version: p.model.version, format: p.model.format, sku: p.sku.name, capacity: p.sku.capacity, state, versionUpgrade: null, configured: [] }];
    if (this.latest) await this.save(this.latest);
    return { deployment: p.name, state };
  }

  private async saveSettings(manual: Manual[], writes: boolean) {
    try { await writeFileAtomic(this.settingsPath, JSON.stringify({ resources: manual, allowDeploymentWrites: writes })); }
    catch { throw new GatewayError(503, 'inventory_persistence_failed', 'Could not save inventory settings; nothing was changed.'); }
    this.manual = manual; this.writes = writes;
  }
  private async save(snapshot: InventorySnapshot): Promise<InventorySnapshot> {
    this.latest = snapshot;
    if (this.db) {
      try {
        await this.db.query('INSERT INTO inventory_snapshots(snapshot_id, subscription_id, status, data) VALUES ($1,$2,$3,$4)', [randomUUID(), null, snapshot.status, JSON.stringify(snapshot)]);
        await this.db.query('DELETE FROM inventory_snapshots WHERE snapshot_id NOT IN (SELECT snapshot_id FROM inventory_snapshots ORDER BY synced_at DESC LIMIT $1)', [InventoryService.keepSnapshots]);
      }
      catch { /* the in-memory snapshot still serves the Portal */ }
    }
    return snapshot;
  }
}
const MAX_PAGES = 20;
function subdomainOf(endpoint: string | null): string | null {
  if (!endpoint) return null;
  try { return new URL(endpoint).hostname.split('.')[0] ?? null; } catch { return null; }
}
/** String-valued entries only (deployment capabilities are reported as "true"/"false" strings). */
function stringValues(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(object(value))) if (typeof v === 'string' && k.length <= 60) out[k] = v.slice(0, 60);
  return out;
}
