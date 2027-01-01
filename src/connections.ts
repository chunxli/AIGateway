import { AzureCliCredential, InteractiveBrowserCredential, deserializeAuthenticationRecord, serializeAuthenticationRecord, type AuthenticationRecord } from '@azure/identity';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { forgetTokenCache } from './token-cache.ts';
import { z } from 'zod';
import type { Config, Model } from './config.ts';
import { GatewayError } from './providers.ts';
import { SerialQueue, writeFileAtomic } from './atomic-file.ts';
import { SingleFlight } from './single-flight.ts';

export const MANAGEMENT_SCOPE = 'https://management.azure.com/.default';
interface Token { token: string; expiresOnTimestamp: number }
export interface ConnectionCredential {
  getToken(scope: string, options?: { abortSignal?: AbortSignal; tenantId?: string }): Promise<Token | null>;
  authenticate?(scope: string, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
}
/** persist: use the encrypted on-disk token cache; record: the account to resume silently after a restart. */
export interface CredentialOptions { persist: boolean; record?: AuthenticationRecord }
export type CredentialFactory = (c: ConnectionConfig, options?: CredentialOptions) => ConnectionCredential;
/**
 * Keeps browser logins across restarts when the user opts in: the account record (no secrets) per
 * connection, and the token cache encrypted with Windows DPAPI in a separate file per connection.
 */
export interface LoginPersistence {
  available: boolean;
  saveRecord(id: string, record: AuthenticationRecord): Promise<void>;
  loadRecord(id: string): Promise<AuthenticationRecord | null>;
  /** Deletes the saved account record and, when given, the token cache files of that name. */
  forget(id: string, cache: string | null): Promise<void>;
}
export const cacheName = (id: string) => `aigw-${id}`;
export function fileLoginPersistence(recordsDir: string, cacheDir: string, available: boolean): LoginPersistence {
  const file = (id: string) => join(recordsDir, `${id}.json`);
  return {
    available,
    async saveRecord(id, record) { await mkdir(recordsDir, { recursive: true }); await writeFile(file(id), serializeAuthenticationRecord(record), { mode: 0o600 }); },
    async loadRecord(id) {
      try { return deserializeAuthenticationRecord(await readFile(file(id), 'utf8')); }
      catch { return null; }
    },
    async forget(id, cache) { await unlink(file(id)).catch(() => {}); if (cache) await forgetTokenCache(cacheDir, cache); },
  };
}
const noPersistence: LoginPersistence = { available: false, saveRecord: async () => {}, loadRecord: async () => null, forget: async () => {} };

const connectionSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,40}$/),
  label: z.string().trim().min(1).max(60),
  tenantId: z.guid(),
  subscriptionId: z.guid(),
  auth: z.enum(['azure-cli', 'browser']),
  loginHint: z.string().trim().max(200).optional(),
  // Token cache shared by subscriptions added from one account login; defaults to one per connection.
  cache: z.string().regex(/^aigw-[a-z0-9-]{1,60}$/).optional(),
}).strict();
export type ConnectionConfig = z.infer<typeof connectionSchema>;
const defaultOverrideSchema = z.object({ tenantId: z.guid(), subscriptionId: z.guid(), auth: z.literal('browser') }).strict();
const fileSchema = z.object({ connections: z.array(connectionSchema).max(50), defaultOverride: defaultOverrideSchema.optional(), persistLogins: z.boolean().optional() }).strict();
export interface ConnectionStatus { state: 'cli' | 'disconnected' | 'pending' | 'connected' | 'failed'; message?: string }
export type ConnectionView = ConnectionConfig & { builtin: boolean; status: ConnectionStatus };

interface Runtime {
  credential?: ConnectionCredential;
  status: ConnectionStatus;
  pending?: AbortController;
  generation: number;
  cache: Map<string, Token>;
}

function authError(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  const aadsts = /\bAADSTS\d{5,}\b/.exec(message)?.[0];
  if (/az login|Please run 'az login'|not logged in/i.test(message)) return '本机 Azure CLI 未登录该租户/订阅：请运行 az login --tenant <租户>，或改用浏览器登录方式。';
  if (/subscription/i.test(message) && /not found|doesn't exist|could not be found/i.test(message)) return 'Azure CLI 中找不到该订阅：请用拥有该订阅的账号运行 az login。';
  return aadsts ? `Microsoft Entra 登录失败（${aadsts}）。` : '无法获取该连接的访问令牌，请重新登录。';
}

/**
 * Azure identities per subscription. Each connection has its own credential instance and token cache,
 * so signing in, failing or disconnecting one never changes another. The built-in "default" connection
 * mirrors the Gateway's configured tenant and subscription. Tokens stay in memory unless the user opts in
 * to keeping browser logins, which stores them encrypted with DPAPI, one file per connection.
 */
export class AzureConnections {
  private readonly config: Config;
  private readonly path: string;
  private readonly factory: CredentialFactory;
  private custom: ConnectionConfig[] = [];
  private defaultOverride?: z.infer<typeof defaultOverrideSchema>;
  /** Non-fatal configuration problem found at load, shown in the Portal. */
  warning: string | null = null;
  private runtime = new Map<string, Runtime>();
  private readonly serial = new SerialQueue();
  private readonly refreshing = new SingleFlight<string, Token | null>();
  private readonly persistence: LoginPersistence;
  /** Opt-in: keep browser logins across restarts. Off by default. */
  persistLogins = false;
  private readonly fetcher: typeof fetch;
  private readonly discoveryFactory: DiscoveryFactory;
  private discovery = newDiscovery();
  constructor(config: Config, path: string, factory?: CredentialFactory, persistence: LoginPersistence = noPersistence, extras: ConnectionExtras = {}) {
    this.config = config; this.path = path; this.persistence = persistence;
    this.factory = factory ?? ((c, o) => c.auth === 'azure-cli'
      // az rejects --tenant together with --subscription; the subscription determines its tenant.
      ? new AzureCliCredential({ subscription: c.subscriptionId, processTimeoutInMs: 30000 })
      : new InteractiveBrowserCredential({ tenantId: c.tenantId, loginHint: c.loginHint, disableAutomaticAuthentication: true,
        ...(o?.persist ? { tokenCachePersistenceOptions: { enabled: true, name: c.cache ?? cacheName(c.id) }, ...(o.record ? { authenticationRecord: o.record } : {}) } : {}) }));
    this.fetcher = extras.fetcher ?? fetch;
    this.discoveryFactory = extras.discovery ?? (o => new InteractiveBrowserCredential({ ...(o.tenantId ? { tenantId: o.tenantId } : {}), additionallyAllowedTenants: ['*'], disableAutomaticAuthentication: true,
      ...(o.persist ? { tokenCachePersistenceOptions: { enabled: true, name: o.cache } } : {}) }));
  }
  static async load(config: Config, path: string, factory?: CredentialFactory, persistence?: LoginPersistence, extras?: ConnectionExtras): Promise<AzureConnections> {
    const c = new AzureConnections(config, path, factory, persistence, extras);
    try {
      const saved = fileSchema.parse(JSON.parse(await readFile(path, 'utf8')));
      c.custom = saved.connections;
      c.persistLogins = !!saved.persistLogins && c.persistence.available;
      const o = saved.defaultOverride;
      // A switch saved for another tenant/subscription is ignored (default stays on Azure CLI) instead of blocking startup.
      if (o && (o.tenantId.toLowerCase() !== config.tenantId?.toLowerCase() || o.subscriptionId.toLowerCase() !== config.subscriptionId?.toLowerCase()))
        c.warning = '默认订阅的浏览器登录设置是为另一个租户/订阅保存的，已忽略，默认订阅暂用 Azure CLI。在资源盘点页重新切换即可覆盖。';
      else c.defaultOverride = o;
    }
    catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e; }
    return c;
  }

  private builtin(): ConnectionConfig | null {
    if (!this.config.tenantId || !this.config.subscriptionId) return null;
    return { id: 'default', label: '默认（Gateway 配置）', tenantId: this.config.tenantId, subscriptionId: this.config.subscriptionId, auth: this.defaultOverride ? 'browser' : 'azure-cli' };
  }
  all(): ConnectionConfig[] { const b = this.builtin(); return [...(b ? [b] : []), ...this.custom]; }
  get(id: string): ConnectionConfig {
    const c = this.all().find(x => x.id === id);
    if (!c) throw new GatewayError(404, 'connection_not_found', 'Unknown Azure connection.');
    return c;
  }
  private state(c: ConnectionConfig): Runtime {
    let r = this.runtime.get(c.id);
    if (!r) {
      r = { status: c.auth === 'azure-cli' ? { state: 'cli' } : { state: 'disconnected', message: '尚未登录：点击“登录”在浏览器中完成 Microsoft Entra 登录。' }, generation: 0, cache: new Map() };
      if (c.auth === 'azure-cli') r.credential = this.factory(c);
      this.runtime.set(c.id, r);
    }
    return r;
  }
  list(): ConnectionView[] { return this.all().map(c => ({ ...c, builtin: c.id === 'default', status: { ...this.state(c).status } })); }

  setDefaultAuth(value: unknown): Promise<ConnectionView[]> { return this.serial.run(() => this.setDefaultAuthNow(value)); }
  private async setDefaultAuthNow(value: unknown): Promise<ConnectionView[]> {
    const parsed = z.object({ auth: z.enum(['browser', 'azure-cli']), confirm: z.literal(true) }).strict().safeParse(value);
    if (!parsed.success) throw new GatewayError(400, 'invalid_connection', 'Choose an authentication method and confirm the identity change.');
    const current = this.get('default');
    const next = parsed.data.auth === 'browser' ? { tenantId: current.tenantId, subscriptionId: current.subscriptionId, auth: 'browser' as const } : null;
    await this.save(this.custom, next);
    this.warning = null;
    this.dispose('default');
    await this.persistence.forget('default', cacheName('default'));
    return this.list();
  }

  add(value: unknown): Promise<ConnectionView[]> { return this.serial.run(() => this.addNow(value)); }
  private async addNow(value: unknown): Promise<ConnectionView[]> {
    const input = z.object({ label: z.string(), tenantId: z.string(), subscriptionId: z.string(), auth: z.string(), loginHint: z.string().optional() }).safeParse(value);
    const base = input.success ? { ...input.data, loginHint: input.data.loginHint?.trim() || undefined } : null;
    const id = base ? `sub-${base.subscriptionId.slice(0, 8)}-${randomUUID().slice(0, 4)}` : '';
    const parsed = connectionSchema.safeParse({ ...base, id });
    if (!parsed.success) throw new GatewayError(400, 'invalid_connection', 'Provide a label, tenant ID and subscription ID (GUIDs) and an auth method of azure-cli or browser.');
    if (this.all().some(c => c.subscriptionId.toLowerCase() === parsed.data.subscriptionId.toLowerCase() && c.tenantId.toLowerCase() === parsed.data.tenantId.toLowerCase()))
      throw new GatewayError(409, 'connection_exists', 'This tenant and subscription already have a connection.');
    await this.save([...this.custom, parsed.data]);
    return this.list();
  }
  remove(id: string, inUse: (id: string) => boolean): Promise<ConnectionView[]> { return this.serial.run(() => this.removeNow(id, inUse)); }
  private async removeNow(id: string, inUse: (id: string) => boolean): Promise<ConnectionView[]> {
    if (id === 'default') throw new GatewayError(400, 'connection_builtin', 'The default connection comes from the Gateway configuration and cannot be removed.');
    const c = this.get(id);
    if (inUse(id)) throw new GatewayError(409, 'connection_in_use', 'Gateway models still use this connection. Remove those models first.');
    this.dispose(id);
    await this.forgetLogin(c);
    await this.save(this.custom.filter(c => c.id !== id));
    return this.list();
  }

  /** Starts an isolated browser login for one connection; other connections keep their tokens. */
  start(id: string): ConnectionStatus {
    const c = this.get(id);
    if (c.auth !== 'browser') throw new GatewayError(400, 'connection_uses_cli', 'This connection uses the local Azure CLI login; run az login for its tenant instead.');
    const r = this.state(c);
    if (r.pending) throw new GatewayError(409, 'connection_login_in_progress', 'A login for this connection is already in progress.');
    const controller = new AbortController();
    const generation = ++r.generation;
    r.pending = controller;
    r.status = { state: 'pending', message: '已打开系统默认浏览器，请用该订阅对应的账号完成登录。' };
    const timer = setTimeout(() => { if (generation === r.generation) { r.generation++; r.pending = undefined; controller.abort(); r.status = { state: 'failed', message: '浏览器登录等待超时，请重新发起。' }; } }, 10 * 60_000);
    timer.unref();
    void (async () => {
      try {
        // A new credential per login keeps each connection's MSAL cache separate.
        const persist = this.persistLogins;
        if (persist) await this.forgetLogin(c);
        const credential = this.factory(c, { persist });
        const record = await credential.authenticate?.(MANAGEMENT_SCOPE, { abortSignal: controller.signal });
        const token = await credential.getToken(MANAGEMENT_SCOPE, { abortSignal: controller.signal });
        if (!token?.token) throw new Error('Missing access token');
        if (generation !== r.generation) return;
        r.credential = credential; r.cache.clear(); r.status = { state: 'connected' };
        if (persist && isRecord(record)) await this.persistence.saveRecord(c.id, record).catch(() => {});
      } catch (error) {
        if (generation === r.generation) r.status = { state: 'failed', message: authError(error) };
      } finally {
        clearTimeout(timer);
        if (generation === r.generation) r.pending = undefined;
      }
    })();
    return { ...r.status };
  }
  cancel(id: string): ConnectionStatus {
    const r = this.state(this.get(id));
    if (r.pending) { r.generation++; r.pending.abort(); r.pending = undefined; r.status = r.credential ? { state: 'connected' } : { state: 'disconnected' }; }
    return { ...r.status };
  }
  disconnect(id: string): ConnectionStatus {
    const c = this.get(id);
    const r = this.state(c);
    this.cancel(id);
    if (c.auth === 'browser') { r.credential = undefined; r.status = { state: 'disconnected', message: '已断开，需要重新登录。' }; void this.forgetLogin(c); }
    r.cache.clear();
    return { ...r.status };
  }
  private dispose(id: string) { const r = this.runtime.get(id); if (r) { r.generation++; r.pending?.abort(); } this.runtime.delete(id); }

  /**
   * Resumes saved browser logins after a restart without opening a browser. A connection whose
   * saved login no longer works is left signed out and its saved data is removed.
   */
  async restore(): Promise<number> {
    if (!this.persistLogins) return 0;
    let restored = 0;
    await Promise.all(this.all().filter(c => c.auth === 'browser').map(async c => {
      const record = await this.persistence.loadRecord(c.id);
      if (!record) return;
      const r = this.state(c);
      if (r.credential || r.pending) return;
      const generation = ++r.generation;
      r.status = { state: 'pending', message: '正在恢复上次的浏览器登录…' };
      try {
        const credential = this.factory(c, { persist: true, record });
        const token = await credential.getToken(MANAGEMENT_SCOPE, { abortSignal: AbortSignal.timeout(30000) });
        if (!token?.token) throw new Error('Missing access token');
        if (generation !== r.generation) return;
        r.credential = credential; r.cache.set(MANAGEMENT_SCOPE, token); r.status = { state: 'connected', message: '已恢复上次的登录。' };
        restored++;
      } catch {
        if (generation !== r.generation) return;
        r.status = { state: 'disconnected', message: '上次保存的登录已过期或失效，请重新登录。' };
        await this.forgetLogin(c);
      }
    }));
    return restored;
  }
  /** Turning it off deletes every saved login; turning it on applies to logins made afterwards. */
  setPersistLogins(value: unknown): Promise<ConnectionView[]> { return this.serial.run(() => this.setPersistLoginsNow(value)); }
  private async setPersistLoginsNow(value: unknown): Promise<ConnectionView[]> {
    const parsed = z.object({ enabled: z.boolean(), confirm: z.literal(true).optional() }).strict().safeParse(value);
    if (!parsed.success) throw new GatewayError(400, 'invalid_setting', 'enabled must be true or false.');
    if (parsed.data.enabled && !this.persistence.available) throw new GatewayError(400, 'persistence_unavailable', 'Keeping logins across restarts needs Windows DPAPI and is not available here.');
    if (parsed.data.enabled && parsed.data.confirm !== true) throw new GatewayError(400, 'confirmation_required', 'Confirm that sign-in tokens will be stored encrypted on this machine.');
    await this.save(this.custom, this.defaultOverride ?? null, parsed.data.enabled);
    if (!parsed.data.enabled) for (const c of this.all()) await this.persistence.forget(c.id, c.cache ?? cacheName(c.id));
    return this.list();
  }
  persistenceAvailable(): boolean { return this.persistence.available; }
  /** Deletes a connection's saved login; a token cache shared with other connections is kept. */
  private async forgetLogin(c: ConnectionConfig): Promise<void> {
    const cache = c.cache ?? cacheName(c.id);
    const shared = this.all().some(o => o.id !== c.id && (o.cache ?? cacheName(o.id)) === cache);
    await this.persistence.forget(c.id, shared ? null : cache);
  }

  /**
   * Account-first onboarding: one browser login lists the tenants and subscriptions that account can
   * see (read-only ARM calls), and the chosen subscriptions become browser connections that reuse that
   * login. Tenants that need their own sign-in (MFA, conditional access) can be signed in separately.
   */
  discoveryView(): DiscoveryView {
    const d = this.discovery;
    const existing = new Set(this.all().map(c => `${c.tenantId}/${c.subscriptionId}`.toLowerCase()));
    const tenants = [...d.tenants.values()].sort((a, b) => (a.name ?? a.tenantId).localeCompare(b.name ?? b.tenantId));
    return {
      state: d.state, message: d.message, account: d.username, tenants,
      subscriptions: [...d.subscriptions.values()].map(sub => ({ ...sub, tenantName: d.tenants.get(sub.tenantId)?.name ?? null, added: existing.has(`${sub.tenantId}/${sub.subscriptionId}`.toLowerCase()) }))
        .sort((a, b) => (a.tenantName ?? a.tenantId).localeCompare(b.tenantName ?? b.tenantId) || a.name.localeCompare(b.name)),
    };
  }
  discoverStart(value: unknown): DiscoveryView {
    const parsed = z.object({ tenantId: z.guid().optional() }).strict().safeParse(value ?? {});
    if (!parsed.success) throw new GatewayError(400, 'invalid_tenant', 'tenantId must be a GUID.');
    const d = this.discovery;
    if (d.pending) throw new GatewayError(409, 'discovery_in_progress', 'A sign-in is already in progress.');
    const tenantId = parsed.data.tenantId?.toLowerCase();
    if (!tenantId) { d.accounts.clear(); d.tenants.clear(); d.subscriptions.clear(); d.username = null; }
    const controller = new AbortController();
    const generation = ++d.generation;
    d.pending = controller;
    d.state = 'pending';
    d.message = tenantId ? '已打开浏览器，请登录该租户。' : '已打开系统默认浏览器，请用你的 Azure 账号登录。';
    const timer = setTimeout(() => { if (generation === d.generation) { d.generation++; d.pending = undefined; controller.abort(); d.state = 'failed'; d.message = '浏览器登录等待超时，请重新发起。'; } }, 10 * 60_000);
    timer.unref();
    void (async () => {
      const signal = controller.signal;
      try {
        const persist = this.persistLogins;
        const cache = `aigw-acct-${randomUUID().slice(0, 8)}`;
        const credential = this.discoveryFactory({ tenantId, persist, cache });
        const record = await credential.authenticate?.(MANAGEMENT_SCOPE, { abortSignal: signal });
        const account: DiscoveryAccount = { credential, record: isRecord(record) ? record : null, cache, username: isRecord(record) ? record.username ?? null : null };
        const first = await credential.getToken(MANAGEMENT_SCOPE, { abortSignal: signal, ...(tenantId ? { tenantId } : {}) });
        if (!first?.token) throw new Error('Missing access token');
        // For a single-tenant sign-in the tenant list only supplies its display name.
        const tenantRows = tenantId ? await this.armList(first.token, '/tenants?api-version=2022-12-01', signal).catch(() => []) : await this.armList(first.token, '/tenants?api-version=2022-12-01', signal);
        const listed = tenantRows.map(t => ({
          tenantId: String(t.tenantId ?? '').toLowerCase(), name: typeof t.displayName === 'string' ? t.displayName : null, domain: typeof t.defaultDomain === 'string' ? t.defaultDomain : null,
        })).filter(t => t.tenantId);
        const targets = tenantId ? [listed.find(t => t.tenantId === tenantId) ?? d.tenants.get(tenantId) ?? { tenantId, name: null, domain: null }] : listed;
        const key = tenantId ?? 'home';
        d.accounts.set(key, account);
        for (const t of targets) {
          try {
            const token = t.tenantId === (account.record?.tenantId ?? '').toLowerCase() || t.tenantId === tenantId ? first : await credential.getToken(MANAGEMENT_SCOPE, { abortSignal: signal, tenantId: t.tenantId });
            if (!token?.token) throw new Error('Missing access token');
            const subs = await this.armList(token.token, '/subscriptions?api-version=2022-12-01', signal);
            for (const sub of subs) {
              const sid = String(sub.subscriptionId ?? '').toLowerCase();
              const tid = String(sub.tenantId ?? t.tenantId).toLowerCase();
              if (!sid || tid !== t.tenantId) continue;
              d.subscriptions.set(sid, { subscriptionId: sid, tenantId: tid, name: typeof sub.displayName === 'string' && sub.displayName ? sub.displayName : sid, state: typeof sub.state === 'string' ? sub.state : null });
            }
            d.tenants.set(t.tenantId, { ...t, error: null, account: key });
          } catch (error) {
            if (signal.aborted) throw error;
            const previous = d.tenants.get(t.tenantId);
            if (!previous || previous.error) d.tenants.set(t.tenantId, { ...t, error: tenantError(error), account: null });
          }
        }
        if (generation !== d.generation) return;
        d.username ??= account.username;
        d.state = 'ready';
        d.message = undefined;
      } catch (error) {
        if (generation === d.generation) { d.state = 'failed'; d.message = signal.aborted ? '已取消。' : error instanceof GatewayError ? error.message : authError(error); }
      } finally {
        clearTimeout(timer);
        if (generation === d.generation) d.pending = undefined;
      }
    })();
    return this.discoveryView();
  }
  discoverCancel(): DiscoveryView {
    const d = this.discovery;
    if (d.pending) { d.generation++; d.pending.abort(); d.pending = undefined; d.state = d.subscriptions.size ? 'ready' : 'idle'; d.message = undefined; }
    return this.discoveryView();
  }
  /** Adds the chosen discovered subscriptions as browser connections already signed in with that account. */
  discoverAdd(value: unknown): Promise<{ connections: ConnectionView[]; added: string[] }> { return this.serial.run(() => this.discoverAddNow(value)); }
  private async discoverAddNow(value: unknown): Promise<{ connections: ConnectionView[]; added: string[] }> {
    const parsed = z.object({ subscriptionIds: z.array(z.guid()).min(1).max(50) }).strict().safeParse(value);
    if (!parsed.success) throw new GatewayError(400, 'invalid_subscriptions', 'Choose at least one subscription.');
    const d = this.discovery;
    const plans: { config: ConnectionConfig; account: DiscoveryAccount }[] = [];
    for (const raw of parsed.data.subscriptionIds) {
      const sub = d.subscriptions.get(raw.toLowerCase());
      const tenant = sub ? d.tenants.get(sub.tenantId) : undefined;
      const account = tenant?.account ? d.accounts.get(tenant.account) : undefined;
      if (!sub || !account) throw new GatewayError(400, 'subscription_not_discovered', 'This subscription is not in the latest sign-in result. Sign in again.');
      if (this.all().some(c => c.tenantId.toLowerCase() === sub.tenantId && c.subscriptionId.toLowerCase() === sub.subscriptionId)) continue;
      const config = connectionSchema.parse({ id: `sub-${sub.subscriptionId.slice(0, 8)}-${randomUUID().slice(0, 4)}`, label: sub.name.slice(0, 60).trim() || sub.subscriptionId, tenantId: sub.tenantId, subscriptionId: sub.subscriptionId, auth: 'browser', ...(account.username ? { loginHint: account.username.slice(0, 200) } : {}), cache: account.cache });
      plans.push({ config, account });
    }
    if (plans.length) await this.save([...this.custom, ...plans.map(p => p.config)]);
    for (const { config: c, account } of plans) {
      const r = this.state(c);
      const tenantId = c.tenantId;
      r.credential = { getToken: (scope, o) => account.credential.getToken(scope, { ...o, tenantId }) };
      r.status = { state: 'connected', message: account.username ? `已用 ${account.username} 登录` : undefined };
      if (this.persistLogins && account.record) await this.persistence.saveRecord(c.id, account.record).catch(() => {});
    }
    return { connections: this.list(), added: plans.map(p => p.config.id) };
  }
  private async armList(token: string, path: string, signal: AbortSignal): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    let url: string | null = `https://management.azure.com${path}`;
    for (let page = 0; url && page < 10; page++) {
      const r: Response = await this.fetcher(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) });
      if (!r.ok) throw new GatewayError(502, 'arm_list_failed', r.status === 403 ? '没有列出订阅的权限（403）。' : `Azure 资源管理器返回 ${r.status}。`);
      const body = await r.json() as { value?: unknown; nextLink?: unknown };
      if (Array.isArray(body.value)) items.push(...body.value.filter((v): v is Record<string, unknown> => !!v && typeof v === 'object'));
      url = typeof body.nextLink === 'string' && body.nextLink.startsWith('https://management.azure.com/') ? body.nextLink : null;
    }
    return items;
  }

  /** Bearer token for one connection and scope. Errors never fall back to another connection. */
  async token(id: string, scope: string, signal?: AbortSignal): Promise<string> {
    const c = this.get(id);
    const r = this.state(c);
    if (!r.credential) throw new GatewayError(401, 'connection_login_required', `Azure connection "${c.label}" is not signed in. Sign in from the Portal resource inventory page.`);
    const saved = r.cache.get(scope);
    if (saved && saved.expiresOnTimestamp - Date.now() > 60_000) return saved.token;
    const credential = r.credential;
    try {
      // Concurrent requests share one refresh per connection and scope.
      // Keyed by the credential object too: after a sign-in switch, a request must not join a refresh
      // still running for the previous identity.
      const t = await this.refreshing.run(`${id}\n${scope}\n${credentialId(credential)}`, () => credential.getToken(scope, { abortSignal: AbortSignal.timeout(60_000) }), signal);
      if (!t?.token) throw new Error('Missing access token');
      // A sign-in switch during the refresh must not cache the previous identity's token.
      if (r.credential === credential) r.cache.set(scope, t);
      if (r.status.state === 'failed') r.status = c.auth === 'azure-cli' ? { state: 'cli' } : { state: 'connected' };
      return t.token;
    } catch (error) {
      if (signal?.aborted) throw error;
      r.status = { state: 'failed', message: authError(error) };
      throw new GatewayError(401, 'connection_login_required', `Azure connection "${c.label}": ${authError(error)}`);
    }
  }
  /** Inference authorization for models bound to a non-default connection. */
  async authorize(model: Model, signal: AbortSignal): Promise<string> {
    if (!model.connection) throw new GatewayError(500, 'internal_error', 'Model has no connection');
    return `Bearer ${await this.token(model.connection, model.scope, signal)}`;
  }
  rejected(model: Model): void {
    if (!model.connection) return;
    const r = this.runtime.get(model.connection);
    if (r) { r.cache.delete(model.scope); r.status = { state: 'failed', message: 'Foundry 拒绝了该连接的令牌（401）：请确认账号有该资源的推理权限，必要时重新登录。' }; }
  }

  private async save(next: ConnectionConfig[], defaultOverride: z.infer<typeof defaultOverrideSchema> | null = this.defaultOverride ?? null, persistLogins = this.persistLogins): Promise<void> {
    try { await writeFileAtomic(this.path, JSON.stringify({ connections: next, defaultOverride: defaultOverride ?? undefined, persistLogins: persistLogins || undefined }, null, 2)); }
    catch { throw new GatewayError(503, 'connection_persistence_failed', 'Could not save Azure connections; nothing was changed.'); }
    this.custom = next;
    this.defaultOverride = defaultOverride ?? undefined;
    this.persistLogins = persistLogins;
  }
}

const isRecord = (v: unknown): v is AuthenticationRecord => !!v && typeof v === 'object' && 'homeAccountId' in v && 'tenantId' in v;

export type DiscoveryFactory = (o: { tenantId?: string; persist: boolean; cache: string }) => ConnectionCredential;
export interface ConnectionExtras { fetcher?: typeof fetch; discovery?: DiscoveryFactory }
interface DiscoveryAccount { credential: ConnectionCredential; record: AuthenticationRecord | null; cache: string; username: string | null }
export interface DiscoveredTenant { tenantId: string; name: string | null; domain: string | null; error: string | null; account: string | null }
export interface DiscoveredSubscription { subscriptionId: string; tenantId: string; name: string; state: string | null }
export interface DiscoveryView {
  state: 'idle' | 'pending' | 'ready' | 'failed'; message?: string; account: string | null;
  tenants: DiscoveredTenant[]; subscriptions: (DiscoveredSubscription & { tenantName: string | null; added: boolean })[];
}
function newDiscovery() {
  return {
    state: 'idle' as DiscoveryView['state'], message: undefined as string | undefined, generation: 0, pending: undefined as AbortController | undefined,
    accounts: new Map<string, DiscoveryAccount>(), tenants: new Map<string, DiscoveredTenant>(), subscriptions: new Map<string, DiscoveredSubscription>(), username: null as string | null,
  };
}
function tenantError(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  const code = /\bAADSTS\d{5,}\b/.exec(message)?.[0];
  if (/AADSTS(50076|50079|50158|53003|50072)|interaction_required|AuthenticationRequired/i.test(message))
    return `该租户需要额外验证（MFA 或条件访问）${code ? `，${code}` : ''}：点击“登录此租户”单独登录。`;
  if (error instanceof GatewayError) return error.message;
  return code ? `无法访问该租户（${code}）。` : '无法访问该租户。';
}
const credentialIds = new WeakMap<object, number>();
let nextCredentialId = 0;
function credentialId(credential: object): number {
  let id = credentialIds.get(credential);
  if (id === undefined) { id = ++nextCredentialId; credentialIds.set(credential, id); }
  return id;
}
