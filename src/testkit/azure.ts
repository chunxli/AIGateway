// Fake Entra credentials and Azure Resource Manager for tests and the Portal end-to-end check. No network access.
import type { ConnectionConfig, ConnectionCredential, DiscoveryFactory } from '../connections.ts';

export const T1 = '11111111-1111-4111-8111-111111111111', T2 = '22222222-2222-4222-8222-222222222222';
export const S1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', S2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const S3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const tenantOf: Record<string, string> = { [S1]: T1, [S2]: T2, [S3]: T1 };
export const accountId = (sub: string, name: string) => `/subscriptions/${sub}/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/${name}`;

/** Credentials whose tokens name their connection; browser logins succeed unless the login hint says "fail". */
export function fakeCredentials() {
  const issued: string[] = [];
  const factory = (c: ConnectionConfig): ConnectionCredential => {
    let signedIn = c.auth === 'azure-cli';
    return {
      authenticate: async () => { if (c.loginHint === 'fail') throw new Error('AADSTS50020 user not in tenant'); signedIn = true; },
      getToken: async scope => {
        if (!signedIn) throw new Error('not signed in');
        issued.push(`${c.id} ${scope}`);
        return { token: `tok-${c.subscriptionId}-${scope.includes('management') ? 'arm' : 'ai'}`, expiresOnTimestamp: Date.now() + 3600_000 };
      },
    };
  };
  return { factory, issued };
}

/** A fake Resource Manager that only accepts the token issued for the subscription in the URL. */
export function fakeArm() {
  const calls: { method: string; url: string; auth: string; body: unknown }[] = [];
  const deployments: Record<string, unknown[]> = {
    [accountId(S1, 'res-a')]: [{ name: 'claude-a', sku: { name: 'GlobalStandard', capacity: 10 }, properties: { provisioningState: 'Succeeded', model: { name: 'claude-sonnet-5-5', version: '1', format: 'Anthropic' } } },
      { name: 'gpt-a', sku: { name: 'GlobalStandard', capacity: 10 }, properties: { provisioningState: 'Succeeded', model: { name: 'gpt-6.3-astra-1', version: '2026-12-11', format: 'OpenAI' } } }],
    [accountId(S2, 'res-b')]: [{ name: 'gpt-b', sku: { name: 'GlobalStandard', capacity: 50 }, properties: { provisioningState: 'Succeeded', model: { name: 'gpt-6.3-astra-1', version: '2026-12-11', format: 'OpenAI' } } }],
  };
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    calls.push({ method, url: url.pathname, auth, body: init?.body ? JSON.parse(String(init.body)) : null });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const sub = /\/subscriptions\/([0-9a-f-]{36})/.exec(url.pathname)?.[1];
    // Account-level discovery: tenants of the account, and the subscriptions of the token's tenant.
    if (url.pathname === '/tenants') return [T1, T2].some(t => auth === `Bearer tok-${t}-arm`) ? json(200, { value: [{ tenantId: T1, displayName: 'Contoso', defaultDomain: 'contoso.example' }, { tenantId: T2, displayName: 'Fabrikam', defaultDomain: 'fabrikam.example' }] }) : json(401, {});
    if (url.pathname === '/subscriptions') {
      const tenant = [T1, T2].find(t => auth === `Bearer tok-${t}-arm`);
      if (!tenant) return json(401, {});
      return json(200, { value: tenant === T1 ? [{ subscriptionId: S1, tenantId: T1, displayName: 'Sub One', state: 'Enabled' }, { subscriptionId: S3, tenantId: T1, displayName: 'Old Sub', state: 'Disabled' }] : [{ subscriptionId: S2, tenantId: T2, displayName: 'Sub Two', state: 'Enabled' }] });
    }
    // Either the per-subscription token or a token for the subscription's tenant from an account login.
    if (auth !== `Bearer tok-${sub}-arm` && auth !== `Bearer tok-${tenantOf[sub ?? '']}-arm`) return json(403, { error: { message: 'wrong identity' } });
    const p = url.pathname;
    if (p.endsWith('/providers/Microsoft.CostManagement/query')) {
      // Two pages: Foundry rows first (one account in the inventory, one not), then a non-Foundry row.
      const columns = [{ name: 'Cost' }, { name: 'ServiceName' }, { name: 'ResourceId' }, { name: 'Currency' }];
      const own = sub === S1 ? 'res-a' : 'res-b';
      if (url.searchParams.get('$skiptoken') === '2') return json(200, { properties: { columns, rows: [[40.25, 'Storage', `/subscriptions/${sub}/resourcegroups/rg/providers/microsoft.storage/storageaccounts/st`, 'USD']], nextLink: null } });
      return json(200, { properties: { columns, nextLink: `https://management.azure.com${p}?api-version=2023-11-01&$skiptoken=2`,
        rows: [[60.5, 'Foundry Models', accountId(sub!, own).toLowerCase(), 'USD'], [20, 'Foundry Models', accountId(sub!, 'res-z').toLowerCase(), 'USD']] } });
    }
    if (p === `/subscriptions/${sub}/providers/Microsoft.CognitiveServices/accounts`) {
      const name = sub === S1 ? 'res-a' : 'res-b';
      return json(200, { value: [{ id: accountId(sub!, name), name, location: 'westus', kind: 'AIServices', sku: { name: 'S0' }, properties: { provisioningState: 'Succeeded', customSubDomainName: `${name}-sub`, endpoint: `https://${name}-sub.cognitiveservices.azure.com/` } }] });
    }
    if (p.endsWith('/usages')) return json(200, { value: [] });
    const deploymentPut = /^(.*)\/deployments\/([^/]+)$/.exec(p);
    if (method === 'PUT' && deploymentPut) return json(201, { name: deploymentPut[2], properties: { provisioningState: 'Creating' } });
    if (p.endsWith('/deployments')) return json(200, { value: deployments[p.slice(0, -'/deployments'.length)] ?? [] });
    if (p.endsWith('/models')) return json(200, { value: [{ name: 'gpt-6.3-astra-1', version: '2026-12-11', format: 'OpenAI', isDefaultVersion: true, skus: [{ name: 'GlobalStandard', capacity: { default: 10, maximum: 100 } }] }] });
    return json(404, {});
  }) as typeof fetch;
  return { fetcher, calls };
}


/**
 * Account login for subscription discovery. The home tenant is T1; T2 needs its own sign-in (MFA)
 * unless mfa is false. Tokens name the tenant they were issued for.
 */
export function fakeDiscovery(options: { mfa?: boolean } = {}) {
  const created: { tenantId?: string; persist: boolean; cache: string }[] = [];
  const factory: DiscoveryFactory = o => {
    created.push(o);
    let signedIn = false;
    const home = o.tenantId ?? T1;
    return {
      authenticate: async () => { signedIn = true; return { homeAccountId: 'acct', tenantId: home, username: 'user@contoso.example', authority: 'a', clientId: 'c' }; },
      getToken: async (_scope, opts) => {
        if (!signedIn) throw new Error('AuthenticationRequiredError');
        const tenant = opts?.tenantId ?? home;
        if (tenant !== home && tenant === T2 && options.mfa !== false) throw new Error('AADSTS50076: MFA required');
        return { token: `tok-${tenant}-arm`, expiresOnTimestamp: Date.now() + 3600_000 };
      },
    };
  };
  return { factory, created };
}
