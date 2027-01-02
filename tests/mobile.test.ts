import { afterEach, describe, expect, it } from 'vitest';
import { startMock } from '../src/testkit/mock.ts';
import { loadConfig } from '../src/config.ts';
import { migrate, openDatabase, SqlLedger } from '../src/db/ledger.ts';
import { createOnlineGateway, onlineConfigSchema } from '../src/online-app.ts';
import { attestKit, fakeKeyVault } from '../src/testkit/app-attest.ts';
import { KeyVaultSigner } from '../src/mobile/signer.ts';
import { verifyJwt } from '../src/auth/jwt.ts';
import { purgeExpired } from '../src/retention.ts';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of closers.splice(0).reverse()) await c(); });

const ORIGIN = 'https://aigw.example.com';
const APP = 'ABCDE12345.com.example.health';
const KEY_URL = 'https://kv-test.vault.azure.net/keys/mobile-jwt';
const principal = (oid = 'admin-oid') => Buffer.from(JSON.stringify({
  auth_typ: 'aad', claims: [{ typ: 'roles', val: 'Gateway.Admin' }, { typ: 'http://schemas.microsoft.com/identity/claims/objectidentifier', val: oid }],
})).toString('base64');

async function setup(options: { environments?: Record<string, { appId: string }>; limits?: Record<string, number>; logs?: string[] } = {}) {
  const upstream: Record<string, unknown>[] = [];
  const mock = await startMock({ onRequest: (_p, body) => upstream.push(body) });
  closers.push(() => mock.close());
  const local = await loadConfig();
  const online = onlineConfigSchema.parse({
    publicOrigin: ORIGIN,
    identity: { inferenceClientId: '00000000-0000-0000-0000-000000000001' },
    databaseUrl: 'postgresql://aigw-ledger@db.example:5432/aigw?sslmode=require',
    issuers: [
      { kind: 'mobile', appId: 'health-ios', allowedModels: ['mock-gpt'], limits: options.limits ?? {} },
      { kind: 'mobile', appId: 'health-ios-dev', allowedModels: ['mock-gpt'] },
    ],
    models: local.models.map(m => ({ ...m, capabilities: { ...m.capabilities, vision: true }, endpoint: `${mock.baseUrl}/v1/${m.protocol}` })),
  });
  const db = await openDatabase();
  closers.push(() => db.close().catch(() => {}));
  await migrate(db);
  const kit = attestKit(APP);
  const vault = fakeKeyVault(KEY_URL, [{ id: 'v1', ageSeconds: 3600 }]);
  const credential = { async getToken() { return { token: 'mi-token', expiresOnTimestamp: Date.now() + 3600_000 }; } };
  const gw = await createOnlineGateway(online, { db, ledger: new SqlLedger(db), credential, allowLocalUpstream: true, keyVaultFetch: vault.fetcher, attestRoot: kit.root.cert,
    ...(options.logs ? { logger: true, extra: { logStream: { write: (m: string) => { options.logs!.push(m); } } } } : {}) });
  closers.push(() => gw.app.close());
  await gw.settings.update('mobileApps', [{ id: 'health', appIdentifier: APP, environments: options.environments ?? { production: { appId: 'health-ios' } }, keyVaultKeyId: KEY_URL }], gw.settings.snapshot().versions.mobileApps, 'admin:test', 'test');
  const call = (method: 'GET' | 'POST', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    gw.app.inject({ method, url, headers: { host: 'aigw.example.com', ...headers }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  const challenge = async () => (await call('POST', '/mobile/v1/app-attest/challenge')).json().challenge as string;
  const register = async (environment: 'production' | 'development' = 'production') => {
    const c = await challenge();
    const { device, attestation } = kit.attest(c, { environment });
    const r = await call('POST', '/mobile/v1/app-attest/register', { keyId: device.keyIdText, attestation: attestation.toString('base64'), challenge: c });
    return { device, response: r, attestation, challenge: c };
  };
  const token = async (device: ReturnType<typeof kit.attest>['device'], c?: string) => {
    const ch = c ?? await challenge();
    return call('POST', '/mobile/v1/token', { keyId: device.keyIdText, assertion: kit.assert(device, Buffer.from(ch)).toString('base64'), challenge: ch });
  };
  return { ...gw, db, kit, vault, call, challenge, register, token, upstream };
}

describe('mobile token service', () => {
  it('registers an attested installation and issues tokens the Gateway accepts', async () => {
    const { call, register, token, db, upstream } = await setup();
    const c = await call('POST', '/mobile/v1/app-attest/challenge');
    expect(c.json()).toMatchObject({ expiresIn: 300 });
    expect(c.json().challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const { device, response } = await register();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ registered: true });
    const t = await token(device);
    expect(t.statusCode).toBe(200);
    const { token: jwt, expiresAt } = t.json() as { token: string; expiresAt: string };
    const [header, claims] = jwt.split('.').slice(0, 2).map(p => JSON.parse(Buffer.from(p!, 'base64url').toString()));
    expect(header).toEqual({ alg: 'ES256', typ: 'JWT', kid: 'v1' });
    expect(claims).toMatchObject({ iss: `${ORIGIN}/mobile/health-ios`, aud: ORIGIN, client: 'health' });
    expect(claims.sub).toMatch(/^install_/);
    expect(claims.exp - claims.iat).toBe(600);
    expect(Date.parse(expiresAt)).toBe(claims.exp * 1000);
    const jwks = await call('GET', '/mobile/v1/jwks.json');
    expect(jwks.json().keys).toEqual([expect.objectContaining({ kid: 'v1', kty: 'EC', crv: 'P-256', alg: 'ES256' })]);

    const auth = { authorization: `Bearer ${jwt}` };
    const image = `data:image/jpeg;base64,${Buffer.alloc(1024 * 1024, 1).toString('base64')}`;
    const r = await call('POST', '/v1/responses', { model: 'mock-gpt', input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }, { type: 'input_image', image_url: image }] }] }, auth);
    expect(r.statusCode).toBe(200);
    expect(JSON.stringify(upstream.at(-1))).toContain(image.slice(0, 200));
    expect((await call('POST', '/v1/messages', { model: 'mock-claude', messages: [{ role: 'user', content: 'x' }] }, auth)).statusCode).toBe(403);
    const keys = (await db.query('SELECT counter, sub FROM attest_keys')).rows;
    expect(keys).toEqual([{ counter: 1, sub: claims.sub }]);
  });

  it('enforces single-use challenges, registration once and increasing counters', async () => {
    const { call, register, token, challenge, kit } = await setup();
    const { device, attestation, challenge: used } = await register();
    const again = await call('POST', '/mobile/v1/app-attest/register', { keyId: device.keyIdText, attestation: attestation.toString('base64'), challenge: used });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.type).toBe('challenge_used');
    const fresh = await challenge();
    const twice = kit.attest(fresh);
    twice.device.keyIdText = device.keyIdText;
    expect((await call('POST', '/mobile/v1/app-attest/register', { keyId: device.keyIdText, attestation: twice.attestation.toString('base64'), challenge: fresh })).json().error.type).toBe('attestation_invalid');
    const c = await challenge();
    expect((await token(device, c)).statusCode).toBe(200);
    expect((await token(device, c)).statusCode).toBe(409);
    const replay = await challenge();
    const stale = kit.assert(device, Buffer.from(replay), { counter: 1 });
    const r = await call('POST', '/mobile/v1/token', { keyId: device.keyIdText, assertion: stale.toString('base64'), challenge: replay });
    expect(r.statusCode).toBe(401);
    expect(r.json().error.type).toBe('assertion_invalid');
    expect((await call('POST', '/mobile/v1/token', { keyId: device.keyIdText, assertion: 'AAAA', challenge: 'x' })).statusCode).toBe(400);
    expect((await call('POST', '/mobile/v1/token', { keyId: device.keyIdText, assertion: 'AAAA', challenge: 'A'.repeat(43) })).statusCode).toBe(401);
    const unknown = kit.attest(await challenge()).device;
    expect((await token(unknown)).json().error.type).toBe('key_not_registered');
  });

  it('accepts only configured environments and routes development to its own app', async () => {
    const prodOnly = await setup();
    const dev = await prodOnly.register('development');
    expect(dev.response.statusCode).toBe(401);
    expect(dev.response.json().error.type).toBe('environment_not_allowed');

    const both = await setup({ environments: { production: { appId: 'health-ios' }, development: { appId: 'health-ios-dev' } } });
    const d = await both.register('development');
    expect(d.response.statusCode).toBe(200);
    const t = await both.token(d.device);
    const claims = JSON.parse(Buffer.from((t.json().token as string).split('.')[1]!, 'base64url').toString());
    expect(claims.iss).toBe(`${ORIGIN}/mobile/health-ios-dev`);
  });

  it('blocks installations by key ID or sub, for tokens and inference', async () => {
    const { call, register, token, mobile } = await setup();
    const { device } = await register();
    const jwt = (await token(device)).json().token as string;
    const auth = { authorization: `Bearer ${jwt}` };
    expect((await call('POST', '/v1/responses', { model: 'mock-gpt', input: 'x' }, auth)).statusCode).toBe(200);
    const sub = JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString()).sub as string;
    const admin = { 'x-ms-client-principal': principal(), 'x-ms-client-principal-idp': 'aad', origin: ORIGIN };
    const blocked = await call('POST', '/portal/api/online/mobile/block', { target: sub, blocked: true, reason: 'abuse' }, admin);
    expect(blocked.statusCode).toBe(200);
    expect(blocked.json().installations[0]).toMatchObject({ sub, banReason: 'abuse' });
    expect((await call('POST', '/v1/responses', { model: 'mock-gpt', input: 'x' }, auth)).json().error.type).toBe('installation_blocked');
    expect((await token(device)).statusCode).toBe(403);
    await mobile.setBlocked(device.keyIdText, false, '');
    expect((await call('POST', '/v1/responses', { model: 'mock-gpt', input: 'x' }, auth)).statusCode).toBe(200);
    expect((await call('GET', '/portal/api/online/mobile/installations', undefined, admin)).json().installations).toHaveLength(1);
    expect((await call('POST', '/portal/api/online/mobile/block', { target: 'nobody', blocked: true }, admin)).statusCode).toBe(404);
  });

  it('rate limits token requests per key', async () => {
    const { register, token } = await setup();
    const { device } = await register();
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) codes.push((await token(device)).statusCode);
    expect(codes.slice(0, 10).every(c => c === 200)).toBe(true);
    const last = await token(device);
    expect(last.statusCode).toBe(429);
    expect(Number(last.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('requires mobile app environments to point at mobile apps', async () => {
    const { settings } = await setup();
    const snapshot = settings.snapshot();
    await expect(settings.update('mobileApps', [{ id: 'x', appIdentifier: 'ZZZZZ12345.com.x', environments: { production: { appId: 'missing' } }, keyVaultKeyId: KEY_URL }], snapshot.versions.mobileApps, 'admin:test', '')).rejects.toThrow(/kind "mobile"/);
    await expect(settings.update('mobileApps', [{ id: 'x', appIdentifier: 'bad', environments: { production: { appId: 'health-ios' } }, keyVaultKeyId: KEY_URL }], snapshot.versions.mobileApps, 'admin:test', '')).rejects.toThrow(/Team ID/);
  });
});

describe('Key Vault signer', () => {
  it('publishes every version but signs with one published long enough', async () => {
    const vault = fakeKeyVault(KEY_URL, [{ id: 'new', ageSeconds: 60 }, { id: 'old', ageSeconds: 3600 }]);
    const signer = new KeyVaultSigner(KEY_URL, async () => 'kv-token', { fetcher: vault.fetcher });
    const keys = await signer.keys();
    expect(keys.map(k => k.kid).sort()).toEqual(['new', 'old']);
    const now = Math.floor(Date.now() / 1000);
    const jwt = await signer.sign({ iss: 'i', aud: 'a', sub: 's', iat: now, exp: now + 600 });
    expect(vault.signed).toEqual(['old']);
    await expect(verifyJwt(jwt, async () => keys, { issuer: 'i', audience: 'a', algorithms: ['ES256'], maxLifetimeSeconds: 900 })).resolves.toMatchObject({ sub: 's' });
  });

  it('uses a brand-new first key at once and reports an unusable vault as unavailable', async () => {
    const vault = fakeKeyVault(KEY_URL, [{ id: 'only', ageSeconds: 5 }]);
    const signer = new KeyVaultSigner(KEY_URL, async () => 'kv-token', { fetcher: vault.fetcher });
    await signer.sign({ sub: 's' });
    expect(vault.signed).toEqual(['only']);
    const broken = new KeyVaultSigner(KEY_URL, async () => 'kv-token', { fetcher: (async () => new Response('no', { status: 403 })) as unknown as typeof fetch });
    await expect(broken.sign({})).rejects.toMatchObject({ status: 503, code: 'signing_unavailable' });
  });
});

describe('mobile app requests', () => {
  const signedIn = async (options: Parameters<typeof setup>[0] = {}) => {
    const gw = await setup(options);
    const { device } = await gw.register();
    const jwt = (await gw.token(device)).json().token as string;
    return { ...gw, auth: { authorization: `Bearer ${jwt}` } };
  };
  const settle = () => new Promise(r => setTimeout(r, 50));

  it('stops a user at the daily request limit with daily_budget_exhausted', async () => {
    const { call, auth } = await signedIn({ limits: { userDailyRequests: 2, userRequestsPerMinute: 6 } });
    for (let i = 0; i < 2; i++) { expect((await call('POST', '/v1/responses', { model: 'mock-gpt', input: 'x' }, auth)).statusCode).toBe(200); await settle(); }
    const r = await call('POST', '/v1/responses', { model: 'mock-gpt', input: 'x' }, auth);
    expect(r.statusCode).toBe(429);
    expect(r.json().error.type).toBe('daily_budget_exhausted');
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('forwards large image requests and asks the upstream not to store responses', async () => {
    const { call, auth, upstream } = await signedIn();
    const image = `data:image/jpeg;base64,${Buffer.alloc(10 * 1024 * 1024, 2).toString('base64')}`;
    const r = await call('POST', '/v1/responses', { model: 'mock-gpt', input: [{ role: 'user', content: [{ type: 'input_image', image_url: image }] }] }, auth);
    expect(r.statusCode).toBe(200);
    const sent = upstream.at(-1)!;
    expect(sent.store).toBe(false);
    expect(((sent.input as { content: { image_url: string }[] }[])[0]!.content[0]!.image_url).length).toBe(image.length);
    await call('POST', '/v1/responses', { model: 'mock-gpt', input: 'x', store: false }, auth);
    expect(upstream.at(-1)!.store).toBe(false);
    expect((await call('POST', '/v1/responses', { model: 'mock-gpt', input: 'x', store: true }, auth)).statusCode).toBe(400);
    const tooBig = await call('POST', '/v1/responses', { model: 'mock-gpt', input: 'x'.repeat(17 * 1024 * 1024) }, auth);
    expect(tooBig.statusCode).toBe(413);
  });

  it('keeps prompts and outputs out of logs and the ledger', async () => {
    const logs: string[] = [];
    const { call, auth, db } = await signedIn({ logs });
    const marker = 'PATIENT-MARKER-7f3a';
    expect((await call('POST', '/v1/responses', { model: 'mock-gpt', input: marker }, auth)).statusCode).toBe(200);
    await call('POST', '/v1/responses', { model: 'mock-gpt', input: marker, background: true }, auth);
    await call('POST', '/v1/responses', `{"model":"mock-gpt","input":"${marker}"`, { ...auth, 'content-type': 'application/json' });
    await settle();
    expect(logs.join('\n')).not.toContain(marker);
    const rows = (await db.query('SELECT * FROM attempts')).rows;
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toContain(marker);
  });

  it('purges records past retention', async () => {
    const { call, auth, db } = await signedIn();
    await call('POST', '/v1/responses', { model: 'mock-gpt', input: 'x' }, auth);
    await settle();
    expect((await purgeExpired(db, { ledgerDays: 90 })).attempts).toBe(0);
    const later = await purgeExpired(db, { ledgerDays: 90, now: () => Date.now() + 91 * 86_400_000 });
    expect(later.attempts).toBeGreaterThan(0);
    expect(later.requests).toBeGreaterThan(0);
    expect(later.counters).toBeGreaterThan(0);
    expect(later.challenges).toBeGreaterThan(0);
    expect((await db.query('SELECT count(*)::int AS n FROM attest_keys')).rows[0]!.n).toBe(1);
  });
});
