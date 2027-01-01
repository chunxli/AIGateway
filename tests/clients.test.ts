import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig, type Config } from '../src/config.ts';
import { clientConfigs } from '../src/clients.ts';
import { findJsoncBoolean, syncCli, syncVscode, type ClientTarget } from '../src/client-sync.ts';
import { createGateway, devAuthenticator } from '../src/gateway.ts';
import { clientKey } from '../src/secrets.ts';
import { migrate, openDatabase, SqlLedger } from '../src/db/ledger.ts';
import { ModelOverrides } from '../src/model-overrides.ts';
import { fillFromCatalog, loadCatalog, matchCatalog } from '../src/model-catalog.ts';
import { DOC_SOURCES, ModelCatalogStore, parseModelPage, toCatalog } from '../src/model-docs.ts';

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });

async function config(): Promise<Config> {
  const c = await loadConfig();
  c.models.forEach(m => { m.limits = { input: 1000, output: 100 }; m.capabilities.tools = true; });
  return c;
}
const foreignVscode = { name: 'Other', vendor: 'customendpoint', apiKey: '${input:other}', models: [{ id: 'mock-claude', url: 'http://elsewhere/v1/messages' }] };
const foreignCli = { name: 'other', type: 'anthropic', baseUrl: 'http://elsewhere', apiKey: 'plain-key-kept-as-is' };

describe('client sync rules', () => {
  it('adds, updates, keeps and removes only Gateway-owned VS Code models', async () => {
    const c = await config();
    const g = clientConfigs(c);
    const ids = c.models.map(m => m.id);
    const fresh = syncVscode([foreignVscode], g, ids);
    expect(fresh.changes).toMatchObject({ add: ['mock-claude', 'mock-gpt'], otherProviders: ['Other'] });
    expect(fresh.next[0]).toEqual(foreignVscode);
    const existing = [foreignVscode, { name: 'AI Gateway', vendor: 'customendpoint', apiKey: '${input:chat.lm.secret.mine}', extra: 1,
      models: [{ ...g.vscode[0]!.models[0], maxInputTokens: 5, userNote: 'kept' }, { id: 'retired', url: 'x' }] }];
    const r = syncVscode(existing, g, ids);
    expect(r.changes).toMatchObject({ add: ['mock-gpt'], update: ['mock-claude'], remove: ['retired'], unchanged: [] });
    const provider = r.next[1] as { apiKey: string; extra: number; models: { id: string; maxInputTokens: number; userNote?: string }[] };
    expect(provider).toMatchObject({ apiKey: '${input:chat.lm.secret.mine}', extra: 1 });
    expect(provider.models.map(m => [m.id, m.maxInputTokens, m.userNote])).toEqual([['mock-claude', 1000, 'kept'], ['mock-gpt', 1000, undefined]]);
    expect(syncVscode(r.next, g, ids).changes).toMatchObject({ add: [], update: [], remove: [], unchanged: ['mock-claude', 'mock-gpt'] });
    // A model the Gateway still serves but cannot describe (unknown limits) is left as the user configured it.
    c.models[1]!.limits = { input: null, output: null };
    const partial = syncVscode(r.next, clientConfigs(c), ids);
    expect(partial.changes).toMatchObject({ keptUnknownLimits: ['mock-gpt'], remove: [] });
    expect(() => syncVscode([{ name: 'AI Gateway' }, { name: 'AI Gateway' }], g, ids)).toThrow('More than one');
    expect(() => syncVscode({}, g, ids)).toThrow('array');
  });

  it('only touches ai-gateway-* providers and their models in a CLI providers.json', async () => {
    const c = await config();
    const g = clientConfigs(c);
    const ids = c.models.map(m => m.id);
    const existing = { providers: [foreignCli, { name: 'ai-gateway-messages', type: 'anthropic', baseUrl: 'http://old', headers: { 'x-user': '1' } }],
      models: [{ id: 'm1', provider: 'other' }, { id: 'retired', provider: 'ai-gateway-messages' }], extraKey: true };
    const r = syncCli(existing, g, ids);
    expect(r.changes).toMatchObject({ add: ['mock-claude', 'mock-gpt'], remove: ['retired'], otherProviders: ['other'] });
    expect(r.next.extraKey).toBe(true);
    const providers = r.next.providers as Record<string, unknown>[];
    expect(providers[0]).toEqual(foreignCli);
    expect(providers[1]).toMatchObject({ name: 'ai-gateway-messages', baseUrl: g.cli.providers[0]!.baseUrl, headers: { 'x-user': '1' }, apiKeyCommand: expect.stringContaining('credential.js') });
    expect(providers.map(p => p.name)).toEqual(['other', 'ai-gateway-messages', 'ai-gateway-responses']);
    expect((r.next.models as { id: string; provider: string }[]).map(m => `${m.provider}/${m.id}`)).toEqual(['other/m1', 'ai-gateway-messages/mock-claude', 'ai-gateway-responses/mock-gpt']);
    expect(JSON.stringify(r.next)).not.toMatch(/bearerToken|"apiKey":"(?!plain-key)/);
    expect(syncCli(r.next, g, ids).changes).toMatchObject({ add: [], update: [], remove: [] });
  });
});

describe('Portal client setup', () => {
  async function setup(raw = false) {
    const directory = await mkdtemp(join(tmpdir(), 'aigw-clients-'));
    closers.push(() => rm(directory, { recursive: true, force: true }));
    const c = raw ? await loadConfig() : await config();
    const overrides = await ModelOverrides.load(c, join(directory, 'model-settings.json'));
    const targets: ClientTarget[] = [
      { kind: 'vscode', label: 'VS Code', path: join(directory, 'Code', 'chatLanguageModels.json'), settingsPath: join(directory, 'Code', 'settings.json') },
      { kind: 'cli', label: 'GitHub Copilot CLI', path: join(directory, '.copilot', 'providers.json') },
    ];
    const db = await openDatabase();
    closers.push(() => db.close());
    await migrate(db);
    const app = createGateway({ config: c, ledger: new SqlLedger(db), clientTargets: () => targets, overrides, authenticator: devAuthenticator('t') });
    closers.push(() => app.close());
    const portal = (method: 'GET' | 'POST', url: string, payload?: object) => app.inject({ method, url, payload, headers: { authorization: 'Bearer t', host: `127.0.0.1:${c.port}`, ...(method === 'POST' ? { origin: `http://127.0.0.1:${c.port}` } : {}) } });
    return { directory, targets, portal, config: c };
  }

  it('previews, refuses stale or unconfirmed writes, backs up, and preserves other providers', async () => {
    const { directory, targets, portal } = await setup();
    const plans = (await portal('GET', '/portal/api/clients')).json().clients;
    expect(plans.map((p: { kind: string; exists: boolean; status: string }) => [p.kind, p.exists, p.status])).toEqual([['vscode', false, 'ok'], ['cli', false, 'ok']]);
    expect((await portal('POST', '/portal/api/clients/apply', { kind: 'cli', hash: plans[1].hash })).statusCode).toBe(400);
    const created = (await portal('POST', '/portal/api/clients/apply', { kind: 'cli', hash: plans[1].hash, confirm: true })).json();
    expect(created).toMatchObject({ backup: null, plan: { exists: true, upToDate: true } });
    const vscodeFile = targets[0]!.path;
    await mkdir(join(directory, 'Code'), { recursive: true });
    await writeFile(vscodeFile, JSON.stringify([foreignVscode]));
    await writeFile(targets[0]!.settingsPath!, '{\n  // jsonc\n  "chat.agentHost.byokModels.enabled": true,\n}');
    const plan = (await portal('GET', '/portal/api/clients')).json().clients[0];
    expect(plan).toMatchObject({ exists: true, upToDate: false, byokSetting: true, changes: { add: ['mock-claude', 'mock-gpt'], otherProviders: ['Other'] } });
    await writeFile(vscodeFile, JSON.stringify([foreignVscode, { name: 'Late edit', models: [] }]));
    expect((await portal('POST', '/portal/api/clients/apply', { kind: 'vscode', hash: plan.hash, confirm: true })).json().error.type).toBe('client_file_changed');
    const fresh = (await portal('GET', '/portal/api/clients')).json().clients[0];
    const applied = (await portal('POST', '/portal/api/clients/apply', { kind: 'vscode', hash: fresh.hash, confirm: true })).json();
    expect(applied.plan.upToDate).toBe(true);
    const written = JSON.parse(await readFile(vscodeFile, 'utf8'));
    expect(written.map((p: { name: string }) => p.name)).toEqual(['Other', 'Late edit', 'AI Gateway']);
    expect(JSON.parse(await readFile(applied.backup, 'utf8'))).toEqual([foreignVscode, { name: 'Late edit', models: [] }]);
    expect(JSON.stringify(written)).not.toContain('"t"');
    expect((await readdir(join(directory, 'Code'))).filter(n => n.includes('.tmp'))).toEqual([]);
  });

  it('never writes a key into the VS Code file, keeps its secret reference, and scopes the client key to /v1', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aigw-clientkey-'));
    closers.push(() => rm(directory, { recursive: true, force: true }));
    const c = await config();
    const targets: ClientTarget[] = [{ kind: 'vscode', label: 'VS Code', path: join(directory, 'chatLanguageModels.json'), settingsPath: join(directory, 'settings.json') }];
    const db = await openDatabase();
    closers.push(() => db.close());
    await migrate(db);
    const key = clientKey('t');
    const app = createGateway({ config: c, ledger: new SqlLedger(db), clientTargets: () => targets, overrides: await ModelOverrides.load(c, join(directory, 'm.json')), authenticator: devAuthenticator('t'), clientKey: key });
    closers.push(() => app.close());
    const host = `127.0.0.1:${c.port}`;
    const portal = { authorization: 'Bearer t', host, origin: `http://${host}` };
    const plan = async () => (await app.inject({ method: 'GET', url: '/portal/api/clients', headers: portal })).json().clients[0];
    const apply = async () => app.inject({ method: 'POST', url: '/portal/api/clients/apply', headers: portal, payload: { kind: 'vscode', hash: (await plan()).hash, confirm: true } });
    // A literal key written by an older version resolves to no key in VS Code; it is replaced by the
    // placeholder, and legacy Authorization request headers are dropped.
    await writeFile(targets[0]!.path, JSON.stringify([{ name: 'AI Gateway', vendor: 'customendpoint', apiKey: key, models: [{ id: 'mock-claude', url: 'x', requestHeaders: { Authorization: 'Bearer ${apiKey}' } }] }]));
    expect((await plan()).changes).toMatchObject({ credential: true, update: ['mock-claude'] });
    await apply();
    const written = JSON.parse(await readFile(targets[0]!.path, 'utf8'));
    expect(written[0].apiKey).toBe('${input:aiGatewayLocalKey}');
    expect(JSON.stringify(written)).not.toContain('requestHeaders');
    expect(await plan()).toMatchObject({ upToDate: true, changes: { credential: true } });
    // After the key is stored through VS Code's own editor, its secret reference is kept.
    written[0].apiKey = '${input:chat.lm.secret.-1a2b}';
    await writeFile(targets[0]!.path, JSON.stringify(written));
    expect(await plan()).toMatchObject({ upToDate: true, changes: { credential: false } });
    expect((await app.inject({ method: 'GET', url: '/portal/api/clients/vscode-key', headers: portal })).json()).toEqual({ key });
    const asClient = { authorization: `Bearer ${key}`, host };
    expect((await app.inject({ method: 'GET', url: '/v1/models', headers: asClient })).statusCode).toBe(200);
    // A native x-api-key is enough even next to an unsubstituted Authorization placeholder.
    expect((await app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: 'Bearer ${apiKey}', 'x-api-key': key, host } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/v1/messages', headers: asClient, payload: { model: 'mock-claude', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] } })).statusCode).not.toBe(401);
    expect((await app.inject({ method: 'GET', url: '/portal/api/status', headers: { ...asClient, origin: `http://${host}` } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/portal/api/clients/vscode-key', headers: { ...asClient, origin: `http://${host}` } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/admin/requests', headers: asClient })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: 'Bearer aigw-client-wrong', host } })).statusCode).toBe(401);
  });

  it('enables the VS Code BYOK setting on confirmation, keeping JSONC content and other settings', async () => {
    const { directory, targets, portal } = await setup();
    const settings = targets[0]!.settingsPath!;
    await mkdir(join(directory, 'Code'), { recursive: true });
    expect((await portal('POST', '/portal/api/clients/byok', { kind: 'vscode' })).statusCode).toBe(400);
    const original = '// top comment\n{\n    // keep me\n    "editor.fontSize": 14,\n}\n';
    await writeFile(settings, original);
    expect((await portal('GET', '/portal/api/clients')).json().clients[0].byokSetting).toBe(false);
    const r = (await portal('POST', '/portal/api/clients/byok', { kind: 'vscode', confirm: true })).json();
    expect(r.plan.byokSetting).toBe(true);
    expect(await readFile(settings, 'utf8')).toBe('// top comment\n{\n    "chat.agentHost.byokModels.enabled": true,\n    // keep me\n    "editor.fontSize": 14,\n}\n');
    expect(await readFile(r.backup, 'utf8')).toBe(original);
    await writeFile(settings, '{ "chat.agentHost.byokModels.enabled": false, "a": 1 }');
    await portal('POST', '/portal/api/clients/byok', { kind: 'vscode', confirm: true });
    expect(await readFile(settings, 'utf8')).toBe('{ "chat.agentHost.byokModels.enabled": true, "a": 1 }');
    expect((await portal('POST', '/portal/api/clients/byok', { kind: 'vscode', confirm: true })).json().backup).toBeNull();
    await writeFile(settings, '{}');
    await portal('POST', '/portal/api/clients/byok', { kind: 'vscode', confirm: true });
    expect(JSON.parse(await readFile(settings, 'utf8'))).toEqual({ 'chat.agentHost.byokModels.enabled': true });
    expect((await portal('POST', '/portal/api/clients/byok', { kind: 'cli', confirm: true })).statusCode).toBe(400);
    // A commented-out line is not the setting: the real key is added and the comment left alone.
    await writeFile(settings, '{\r\n  // "chat.agentHost.byokModels.enabled": true,\r\n  "a": 1\r\n}');
    expect((await portal('GET', '/portal/api/clients')).json().clients[0].byokSetting).toBe(false);
    await portal('POST', '/portal/api/clients/byok', { kind: 'vscode', confirm: true });
    expect(await readFile(settings, 'utf8')).toBe('{\r\n  "chat.agentHost.byokModels.enabled": true,\r\n  // "chat.agentHost.byokModels.enabled": true,\r\n  "a": 1\r\n}');
    // Only the newest few backups are kept.
    for (let i = 0; i < 8; i++) { await writeFile(settings, '{ "chat.agentHost.byokModels.enabled": false }'); await portal('POST', '/portal/api/clients/byok', { kind: 'vscode', confirm: true }); await new Promise(r => setTimeout(r, 2)); }
    expect((await readdir(join(directory, 'Code'))).filter(n => n.includes('.ai-gateway.backup-')).length).toBeLessThanOrEqual(5);
  });

  it('finds a top-level JSONC boolean only outside comments, strings and nested objects', () => {
    const key = 'chat.agentHost.byokModels.enabled';
    expect(findJsoncBoolean('{ /* "chat.agentHost.byokModels.enabled": true */ }', key)).toBeNull();
    expect(findJsoncBoolean('{ "x": "\\"chat.agentHost.byokModels.enabled\\": true" }', key)).toBeNull();
    expect(findJsoncBoolean('{ "nested": { "chat.agentHost.byokModels.enabled": true } }', key)).toBeNull();
    const text = '{ "a": [1, {"b": 2}], // c\n "chat.agentHost.byokModels.enabled" /* x */ : false, }';
    const found = findJsoncBoolean(text, key);
    expect(found?.value).toBe(false);
    expect(text.slice(found!.start, found!.end)).toBe('false');
  });

  it('refuses JSONC client files instead of rewriting them', async () => {
    const { directory, targets, portal } = await setup();
    await mkdir(join(directory, 'Code'), { recursive: true });
    await writeFile(targets[0]!.path, '[\n  // my comment\n]');
    const plan = (await portal('GET', '/portal/api/clients')).json().clients[0];
    expect(plan).toMatchObject({ status: 'invalid', error: expect.stringContaining('严格 JSON') });
    expect((await portal('POST', '/portal/api/clients/apply', { kind: 'vscode', hash: plan.hash, confirm: true })).statusCode).toBe(400);
    expect(await readFile(targets[0]!.path, 'utf8')).toBe('[\n  // my comment\n]');
    expect((await portal('POST', '/portal/api/clients/apply', { kind: 'other', hash: 'x', confirm: true })).statusCode).toBe(404);
  });

  it('uses operator-confirmed model settings for client entries, persists them, and can reset to the config values', async () => {
    const { directory, targets, portal, config: c } = await setup(true);
    await mkdir(join(directory, 'Code'), { recursive: true });
    await writeFile(targets[0]!.path, JSON.stringify([{ name: 'AI Gateway', vendor: 'customendpoint', apiKey: '${input:k}', models: [{ id: 'mock-claude', maxInputTokens: 900, maxOutputTokens: 90, toolCalling: true, vision: true, thinking: true }] }]));
    const before = (await portal('GET', '/portal/api/clients')).json().clients[0];
    const original = c.models.find(m => m.id === 'mock-claude')!;
    const originalValues = { limits: { ...original.limits }, capabilities: { ...original.capabilities } };
    expect(before.existing['mock-claude']).toEqual({ input: 900, output: 90, tools: true, vision: true, reasoning: true });
    expect((await portal('POST', '/portal/api/models/mock-claude/client-settings', { limits: { input: -1, output: 1 }, capabilities: { tools: true, vision: null, reasoning: null } })).statusCode).toBe(400);
    expect((await portal('POST', '/portal/api/models/nope/client-settings', { reset: true })).statusCode).toBe(404);
    const saved = (await portal('POST', '/portal/api/models/mock-claude/client-settings', { limits: { input: 900, output: 90 }, capabilities: { tools: true, vision: true, reasoning: true } })).json().model;
    expect(saved).toMatchObject({ limits: { input: 900, output: 90 }, overridden: true });
    const status = (await portal('GET', '/portal/api/status')).json();
    expect(status.models.find((m: { id: string }) => m.id === 'mock-claude')).toMatchObject({ limits: { input: 900, output: 90 }, capabilities: { vision: true }, overridden: true });
    const after = (await portal('GET', '/portal/api/clients')).json().clients[0];
    expect(after.changes.update).toEqual(['mock-claude']);
    const reloaded = await loadConfig();
    await ModelOverrides.load(reloaded, join(directory, 'model-settings.json'));
    expect(reloaded.models.find(m => m.id === 'mock-claude')!.limits).toEqual({ input: 900, output: 90 });
    await portal('POST', '/portal/api/models/mock-claude/client-settings', { reset: true });
    expect({ limits: original.limits, capabilities: original.capabilities }).toEqual(originalValues);
    expect((await portal('GET', '/portal/api/status')).json().models.find((m: { id: string }) => m.id === 'mock-claude').overridden).toBe(false);
  });
});

describe('published model catalog', () => {
  it('loads the shipped catalog and matches deployment-style names to the longest known model', async () => {
    const catalog = await loadCatalog();
    expect(catalog.length).toBeGreaterThan(0);
    expect(matchCatalog(catalog, 'claude-opus-5-5', 'messages')).toMatchObject({ limits: { input: 872000, output: 128000 }, capabilities: { tools: true, vision: true, reasoning: true }, inputDerived: true, matched: 'claude-opus-5-5' });
    expect(matchCatalog(catalog, 'claude-opus-5-5-fast', 'messages')!.matched).toBe('claude-opus-5-5-fast');
    expect(matchCatalog(catalog, 'Claude-Sonnet-5-5', 'messages')!.limits).toEqual({ input: 872000, output: 128000 });
    expect(matchCatalog(catalog, 'gpt-6.3-astra-1', 'responses')).toMatchObject({ limits: { input: 922000, output: 128000 }, capabilities: { tools: true }, inputDerived: false, matched: 'gpt-6.3-astra' });
    expect(matchCatalog(catalog, 'gpt-6.3-astra-2026-12-11', 'responses')!.matched).toBe('gpt-6.3-astra');
    // Capabilities published for the Responses API do not carry over to another protocol.
    expect(matchCatalog(catalog, 'gpt-6.3-astra', 'messages')!.capabilities).toEqual({ tools: null, vision: null, reasoning: null });
    for (const unknownName of ['gpt-6.3', 'gpt-6.3-astra-mini', 'claude-opus-5-5x', 'mock-claude']) expect(matchCatalog(catalog, unknownName, 'responses')).toBeNull();
    expect(catalog.every(e => e.sourceUrl.startsWith('https://learn.microsoft.com/'))).toBe(true);
  });

  it('fills only unknown values, keeps explicit ones, and yields to Portal settings until reset', async () => {
    const catalog = await loadCatalog();
    const c = await loadConfig();
    const m = c.models[0]!;
    Object.assign(m, { baseModel: 'claude-sonnet-5-5', limits: { input: null, output: 500 }, capabilities: { tools: true, vision: null, reasoning: false } });
    const probe = structuredClone(m);
    expect(fillFromCatalog(probe, catalog)).toMatchObject({ fields: ['input', 'vision'], inputDerived: true });
    expect(probe.limits).toEqual({ input: 872000, output: 500 });
    expect(probe.capabilities).toEqual({ tools: true, vision: true, reasoning: false });
    const directory = await mkdtemp(join(tmpdir(), 'aigw-catalog-'));
    closers.push(() => rm(directory, { recursive: true, force: true }));
    const overrides = await ModelOverrides.load(c, join(directory, 's.json'), catalog);
    expect(m.limits.input).toBe(872000);
    expect(overrides.catalogFill(m.id)!.fields).toEqual(['input', 'vision']);
    await overrides.set(m.id, { limits: { input: 1000, output: 100 }, capabilities: { tools: true, vision: false, reasoning: false } });
    expect(overrides.catalogFill(m.id)).toBeNull();
    expect(m.limits).toEqual({ input: 1000, output: 100 });
    await overrides.set(m.id, { reset: true });
    expect(m.limits).toEqual({ input: 872000, output: 500 });
    expect(overrides.catalogFill(m.id)!.fields).toEqual(['input', 'vision']);
    const added = { ...structuredClone(c.models[1]!), id: 'late', baseModel: 'gpt-6.3-astra-1', limits: { input: null, output: null }, capabilities: { tools: null, vision: null, reasoning: null } };
    overrides.adopt(added);
    expect(added).toMatchObject({ limits: { input: 922000, output: 128000 }, capabilities: { tools: true, vision: true, reasoning: true } });
  });
});

const azurePage = [
  '## GPT-9', '', '### Capabilities', '',
  '| Model ID | Description | Context Window | Max Output Tokens | Training Data (up to) |', '| --- | --- | --- | --- | --- |',
  '| `gpt-9-zeta` (2027-01-01) | - Reasoning - Text and image input with text output.  - Functions, tools, and parallel tool calling (Responses API only). | 1,050,000 Input: 922,000Output: 128,000 | 128,000 | May 2026 |',
  '| `gpt-9-zeta` (2026-06-01) | - Older version. | 128,000 Input: 111,616  Output: 16,384 | 16,384 | 2025 |',
  '| `gpt-9-mini` (2027-01-01) | - Chat Completions API.  - Functions, tools, and parallel tool calling. | 400,000Input: 272,000Output: 128,000 | 128,000 | May 2026 |',
  '| `gpt-8-old` (2026-01-01)**Retired June 29, 2026** | Historical specifications. | 128,000 | 16,384 | 2025 |',
  '', '## DeepSeek models sold by Azure', '',
  '| Model | Type | Capabilities |', '| --- | --- | --- |',
  '| `DeepSeek-V9` | chat-completion  (with reasoning content) | - **Input:** text (1,000,000 tokens)  - **Output:** text (384,000 tokens)  - **Languages:**`en` - **Tool calling:** Yes  - **Response formats:** Text |',
  '| `embed-v-9` | embeddings | - **Input:** text (512 tokens)  - **Output:** Vector (1024 dim.) |',
  '| `FLUX.9` | **Image generation** | - **Input:** text (5,000 tokens)  - **Output:** One Image  - **Tool calling:** No |',
  '| `Llama-9` | chat-completion | - **Input:** text and images (1M tokens)  - **Output:** text (1M tokens)  - **Tool calling:** No |',
].join('\n');
const claudePage = [
  '## Available Claude models', '',
  '| Model | Availability | Context window / Max output | Key capabilities | Best for |', '| --- | --- | --- | --- | --- |',
  '| `claude-zeta-9` | - Hosted on Azure: GA | 1M / 128K | - Adaptive thinking<br>- Coding | - Agents |',
].join('\n');
const partnerPage = [
  '## Anthropic', '',
  '| Model | Type | Capabilities | Offer availability region |', '| --- | --- | --- | --- |',
  '| `claude-zeta-9` | Messages | - **Input:** text, image, and code  - **Output:** text (128,000 max tokens)  - **Context window:** 1,000,000  - **Tool calling:** Yes (file search) | Regions |',
  '', '| **Model** | **Version** | **eastus** |', '| --- | --- | --- |', '| claude-zeta-9 | 1 | ✅ |',
].join('\n');
const docsFetcher = (pages: Record<string, string>, failing?: string) => (async (input: string | URL | Request) => {
  const url = String(input).replace('?accept=text/markdown', '');
  if (url === failing) return new Response('down', { status: 503 });
  return new Response(pages[url] ?? '', { status: pages[url] ? 200 : 404 });
}) as typeof fetch;
const allPages = { [DOC_SOURCES[0]]: azurePage, [DOC_SOURCES[1]]: claudePage, [DOC_SOURCES[2]]: partnerPage };

describe('reading model specifications from Microsoft Learn', () => {
  it('parses the different table layouts, skips non-text and retired models, and merges rows per model', () => {
    const rows = [...parseModelPage(azurePage, DOC_SOURCES[0]), ...parseModelPage(claudePage, DOC_SOURCES[1]), ...parseModelPage(partnerPage, DOC_SOURCES[2])];
    const catalog = toCatalog(rows, '2027-01-02');
    const by = Object.fromEntries(catalog.map(e => [e.baseModels[0], e]));
    expect(Object.keys(by).sort()).toEqual(['claude-zeta-9', 'deepseek-v9', 'gpt-9-mini', 'gpt-9-zeta', 'llama-9']);
    expect(by['gpt-9-zeta']).toMatchObject({ contextWindow: 1050000, maxInput: 922000, maxOutput: 128000, capabilities: { tools: true, vision: true, reasoning: true }, protocols: ['responses'], sourceUrl: `${DOC_SOURCES[0]}#capabilities`, retrievedAt: '2027-01-02' });
    expect(by['gpt-9-mini']).toMatchObject({ contextWindow: 400000, maxInput: 272000, maxOutput: 128000, capabilities: { tools: true, vision: null, reasoning: null } });
    expect(by['gpt-9-mini']!.protocols).toBeUndefined();
    expect(by['deepseek-v9']).toMatchObject({ maxInput: 1000000, maxOutput: 384000, capabilities: { tools: true, vision: false, reasoning: true } });
    expect(by['llama-9']).toMatchObject({ maxInput: 1000000, maxOutput: 1000000, capabilities: { tools: false, vision: true } });
    // The Claude page gives limits and thinking; the partner page adds image input.
    expect(by['claude-zeta-9']).toMatchObject({ contextWindow: 1000000, maxOutput: 128000, capabilities: { tools: true, vision: true, reasoning: true } });
    expect(matchCatalog(catalog, 'claude-zeta-9', 'messages')!.limits).toEqual({ input: 872000, output: 128000 });
  });

  it('refreshes from the docs into a local catalog that wins over the bundled one, and changes nothing on failure', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aigw-docs-'));
    closers.push(() => rm(directory, { recursive: true, force: true }));
    await writeFile(join(directory, 'bundled.json'), JSON.stringify([{ baseModels: ['gpt-9-zeta'], contextWindow: 100, maxOutput: 10, capabilities: { tools: null, vision: null, reasoning: null }, sourceUrl: 'https://learn.microsoft.com/x', retrievedAt: '2026-01-01' }]));
    const failing = await ModelCatalogStore.load(join(directory, 'bundled.json'), join(directory, 'local.json'), docsFetcher(allPages, DOC_SOURCES[1]));
    await expect(failing.refresh()).rejects.toMatchObject({ code: 'catalog_fetch_failed' });
    expect(failing.state()).toMatchObject({ local: 0, updatedAt: null });
    const store = await ModelCatalogStore.load(join(directory, 'bundled.json'), join(directory, 'local.json'), docsFetcher(allPages));
    const result = await store.refresh();
    expect(result.added.sort()).toEqual(['claude-zeta-9', 'deepseek-v9', 'gpt-9-mini', 'llama-9']);
    expect(result.changed).toEqual(['gpt-9-zeta']);
    expect(matchCatalog(store.entries(), 'gpt-9-zeta-1', 'responses')!.limits).toEqual({ input: 922000, output: 128000 });
    const reloaded = await ModelCatalogStore.load(join(directory, 'bundled.json'), join(directory, 'local.json'));
    expect(reloaded.state()).toMatchObject({ bundled: 1, local: 5, total: 5 });
  });

  it('applies a refresh to models from the Portal, leaving hand-set values alone', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aigw-docs-gw-'));
    closers.push(() => rm(directory, { recursive: true, force: true }));
    const c = await loadConfig();
    Object.assign(c.models[0]!, { baseModel: 'claude-zeta-9', limits: { input: null, output: null }, capabilities: { tools: true, vision: null, reasoning: null } });
    Object.assign(c.models[1]!, { baseModel: 'gpt-9-zeta-1', limits: { input: null, output: null }, capabilities: { tools: null, vision: null, reasoning: null } });
    await writeFile(join(directory, 'bundled.json'), '[]');
    const catalog = await ModelCatalogStore.load(join(directory, 'bundled.json'), join(directory, 'local.json'), docsFetcher(allPages));
    const overrides = await ModelOverrides.load(c, join(directory, 's.json'), catalog.entries());
    await overrides.set('mock-gpt', { limits: { input: 5, output: 5 }, capabilities: { tools: true, vision: false, reasoning: false } });
    const db = await openDatabase();
    closers.push(() => db.close());
    await migrate(db);
    const app = createGateway({ config: c, ledger: new SqlLedger(db), overrides, catalog, clientTargets: () => [], authenticator: devAuthenticator('t') });
    closers.push(() => app.close());
    const portal = (method: 'GET' | 'POST', url: string) => app.inject({ method, url, headers: { authorization: 'Bearer t', host: `127.0.0.1:${c.port}`, ...(method === 'POST' ? { origin: `http://127.0.0.1:${c.port}` } : {}) } });
    expect((await portal('GET', '/portal/api/model-catalog')).json()).toMatchObject({ total: 0, local: 0 });
    const r = (await portal('POST', '/portal/api/model-catalog/refresh')).json();
    expect(r).toMatchObject({ total: 5, updatedModels: ['mock-claude'], unmatched: [] });
    const models = (await portal('GET', '/portal/api/status')).json().models;
    expect(models.find((m: { id: string }) => m.id === 'mock-claude')).toMatchObject({ limits: { input: 872000, output: 128000 }, capabilities: { vision: true, reasoning: true }, catalog: { fields: ['input', 'output', 'vision', 'reasoning'] } });
    expect(models.find((m: { id: string }) => m.id === 'mock-gpt')).toMatchObject({ limits: { input: 5, output: 5 }, overridden: true });
  });
});
