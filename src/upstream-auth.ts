import { AzureCliCredential, InteractiveBrowserCredential } from '@azure/identity';
import type { Config, Model } from './config.ts';
import { GatewayError } from './providers.ts';
import { SingleFlight } from './single-flight.ts';

interface Token { token: string; expiresOnTimestamp: number }
interface TokenSource { getToken(scope: string, options: { abortSignal: AbortSignal }): Promise<Token | null> }
export interface PortalCredential extends TokenSource {
  authenticate(scope: string, options: { abortSignal: AbortSignal }): Promise<unknown>;
}
export type PortalCredentialFactory = (config: Config) => PortalCredential;

function publicAuthError(error: unknown, browserLogin = false): string {
  const message = error instanceof Error ? error.message : '';
  const aadsts = /\bAADSTS\d{5,}\b/.exec(message)?.[0];
  const errorCode = typeof error === 'object' && error !== null && 'errorCode' in error && typeof error.errorCode === 'string'
    ? error.errorCode : '';
  const name = error instanceof Error ? error.name : '';
  if (errorCode === 'user_cancelled')
    return 'Microsoft Entra 浏览器登录已取消，可重新发起。';
  if (name === 'AuthenticationRequiredError' || ['interaction_required', 'login_required', 'consent_required', 'invalid_grant'].includes(errorCode))
    return `Entra 登录需要重新交互或管理员同意${aadsts ? `（${aadsts}）` : ''}。请从 Portal 重新登录。`;
  if (aadsts)
    return `Microsoft Entra 登录失败（${aadsts}）。请检查租户策略、应用访问和网络后重试。`;
  return browserLogin
    ? 'Microsoft Entra 浏览器登录失败或未完成。请检查默认浏览器、租户策略和网络后重试。'
    : '无法获取或续期 Foundry 上游令牌。请在 Portal 重新登录，或检查本机 Azure CLI 登录状态。';
}

export function upstreamAuth(config: Config, source?: TokenSource): (model: Model, signal: AbortSignal) => Promise<string | undefined> {
  if (config.mode === 'mock') return async () => undefined;
  const credential = source ?? new AzureCliCredential({
    ...(config.subscriptionId ? { subscription: config.subscriptionId } : { tenantId: config.tenantId }),
    processTimeoutInMs: 30000,
  });
  const cache = new Map<string, Token>();
  const inflight = new SingleFlight<string, Token | null>();
  return async (model, signal) => {
    try {
      signal.throwIfAborted();
      const saved = cache.get(model.scope);
      // One refresh per scope: concurrent requests share it instead of each starting an `az` process.
      const token = saved && saved.expiresOnTimestamp - Date.now() > 60000 ? saved
        : await inflight.run(model.scope, () => credential.getToken(model.scope, { abortSignal: AbortSignal.timeout(60_000) }), signal);
      if (!token || token.expiresOnTimestamp <= Date.now()) throw new Error('Missing valid access token');
      cache.set(model.scope, token);
      return `Bearer ${token.token}`;
    } catch (error) {
      throw new GatewayError(401, 'upstream_login_required', publicAuthError(error));
    }
  };
}

export type UpstreamStatus = {
  state: 'unavailable' | 'cli' | 'pending' | 'connected' | 'failed' | 'disconnected';
  source: 'azure-cli' | 'portal' | 'none';
  message?: string;
};

/** Single-user, local-development upstream identity. Never use as a multi-user server identity. */
export class PortalUpstreamAuth {
  private active?: (model: Model, signal: AbortSignal) => Promise<string | undefined>;
  private pending?: AbortController;
  private generation = 0;
  private fallback = true;
  private rejected = false;
  private lastPortalAuthorization?: string;
  private current: UpstreamStatus;
  private readonly config: Config;
  private readonly factory: PortalCredentialFactory;
  private readonly cli: (model: Model, signal: AbortSignal) => Promise<string | undefined>;

  constructor(config: Config, factory?: PortalCredentialFactory) {
    this.config = config;
    this.factory = factory ?? (c => new InteractiveBrowserCredential({
      tenantId: c.tenantId,
      disableAutomaticAuthentication: true,
    }));
    this.cli = upstreamAuth(config);
    this.current = config.mode === 'azure' ? { state: 'cli', source: 'azure-cli' } : { state: 'unavailable', source: 'none' };
  }
  status(): UpstreamStatus { return { ...this.current }; }
  async authorize(model: Model, signal: AbortSignal): Promise<string | undefined> {
    if (this.config.mode === 'mock') return undefined;
    signal.throwIfAborted();
    if (this.active) {
      if (this.rejected)
        throw new GatewayError(401, 'upstream_token_rejected', 'Foundry rejected the last Entra token. Sign in again from the Portal; no inference retry was performed.');
      try {
        const authorization = await this.active(model, signal);
        this.lastPortalAuthorization = authorization;
        if (this.current.state === 'failed') this.current = { state: 'connected', source: 'portal' };
        return authorization;
      } catch (error) {
        if (!signal.aborted && !this.pending)
          this.current = { state: 'failed', source: 'portal', message: publicAuthError(error) };
        throw error;
      }
    }
    if (this.fallback) {
      try { return await this.cli(model, signal); }
      catch (error) {
        if (!signal.aborted && !this.pending)
          this.current = { state: 'failed', source: 'azure-cli', message: publicAuthError(error) };
        throw error;
      }
    }
    throw new GatewayError(401, 'upstream_login_required', 'Upstream identity disconnected. Sign in again in the local Portal.');
  }
  start(): void {
    if (this.config.mode !== 'azure') throw new GatewayError(400, 'upstream_auth_unavailable', 'Upstream login is unavailable in mock mode.');
    if (this.pending) throw new GatewayError(409, 'upstream_login_in_progress', 'An upstream login is already in progress.');
    const controller = new AbortController();
    const generation = ++this.generation;
    this.pending = controller;
    const source = this.active ? 'portal' : this.fallback ? 'azure-cli' : 'none';
    this.current = { state: 'pending', source, message: '已打开系统默认浏览器，请完成 Microsoft Entra 登录后返回此页。' };
    const timer = setTimeout(() => {
      if (generation !== this.generation) return;
      this.generation++;
      this.pending = undefined;
      controller.abort();
      this.current = { state: 'failed', source: 'portal', message: 'Entra 浏览器登录等待超时，请重新发起。' };
    }, 10 * 60 * 1000);
    timer.unref();
    void (async () => {
      try {
        const credential = this.factory(this.config);
        const scope = this.config.models[0]?.scope ?? 'https://ai.azure.com/.default';
        await credential.authenticate(scope, { abortSignal: controller.signal });
        controller.signal.throwIfAborted();
        const token = await credential.getToken(scope, { abortSignal: controller.signal });
        if (!token || !token.token || token.expiresOnTimestamp <= Date.now()) throw new Error('Missing valid access token');
        if (generation !== this.generation || controller.signal.aborted) return;
        this.active = upstreamAuth(this.config, credential);
        this.lastPortalAuthorization = undefined;
        this.rejected = false;
        this.fallback = false;
        this.current = { state: 'connected', source: 'portal' };
      } catch (error) {
        if (generation === this.generation)
          this.current = { state: 'failed', source: 'portal', message: publicAuthError(error, true) };
      } finally {
        clearTimeout(timer);
        if (generation === this.generation) this.pending = undefined;
      }
    })();
  }
  cancel(): void {
    if (!this.pending) return;
    this.generation++;
    this.pending.abort();
    this.pending = undefined;
    this.current = this.active
      ? this.rejected
        ? { state: 'failed', source: 'portal', message: 'Foundry rejected the last Entra token. Sign in again from the Portal.' }
        : { state: 'connected', source: 'portal' }
      : this.fallback
        ? { state: 'cli', source: 'azure-cli' }
        : { state: 'disconnected', source: 'none' };
  }
  upstreamRejected(authorization: string | undefined): void {
    if (!this.active || !authorization || authorization !== this.lastPortalAuthorization) return;
    this.rejected = true;
    this.current = { state: 'failed', source: 'portal', message: 'Foundry rejected the Entra access token (HTTP 401). Reauthenticate; no automatic retry was made.' };
  }
  disconnect(): void {
    this.cancel();
    this.active = undefined;
    this.lastPortalAuthorization = undefined;
    this.rejected = false;
    this.fallback = false;
    this.current = { state: 'disconnected', source: 'none' };
  }
  dispose(): void {
    this.cancel();
    this.active = undefined;
    this.lastPortalAuthorization = undefined;
  }
}
