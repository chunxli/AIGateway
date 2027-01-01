// End-to-end Portal check in headless Microsoft Edge over the DevTools protocol, against an isolated
// mock Gateway with synthetic ledger data. Skipped when Edge or the built Portal is unavailable.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createGateway, devAuthenticator } from '../src/gateway.ts';
import { configSchema, loadConfig } from '../src/config.ts';
import { AzureConnections } from '../src/connections.ts';
import { InventoryService } from '../src/inventory.ts';
import { ModelRegistry } from '../src/model-registry.ts';
import { CostMonitor } from '../src/costs.ts';
import { RealGuard } from '../src/real-guard.ts';
import { LedgerMaintenance } from '../src/db/maintenance.ts';
import { CaptureStore } from '../src/capture.ts';
import { fakeArm, fakeCredentials, fakeDiscovery, S2, T1, T2, S1 } from '../src/testkit/azure.ts';
import { migrate, openDatabase, SqlLedger } from '../src/db/ledger.ts';
import { startMock } from '../src/testkit/mock.ts';

const edge = [process.env.EDGE_PATH, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', '/usr/bin/microsoft-edge']
  .find((p): p is string => !!p && existsSync(p));
const runnable = !!edge && existsSync('portal-dist/index.html');
// Locally the suite skips without Edge or a build; in CI a skip would hide a broken Portal.
it.runIf(!!process.env.CI && !runnable)('has Microsoft Edge and a built Portal in CI', () => {
  throw new Error(`Portal end-to-end tests cannot run: ${edge ? 'portal-dist is missing (run npm run build)' : 'Microsoft Edge not found (set EDGE_PATH)'}`);
});
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

class Browser {
  private ws!: WebSocket;
  private id = 0;
  private pending = new Map<number, (m: { result?: Record<string, unknown>; error?: unknown }) => void>();
  readonly exceptions: string[] = [];
  private readonly proc: ChildProcess;
  private readonly profile: string;
  private constructor(proc: ChildProcess, profile: string) { this.proc = proc; this.profile = profile; }
  static async launch(path: string): Promise<Browser> {
    const profile = await mkdtemp(join(tmpdir(), 'aigw-e2e-'));
    const port = 9400 + Math.floor(Math.random() * 500);
    const proc = spawn(path, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--window-size=1440,1000', '--no-first-run', 'about:blank'], { stdio: 'ignore' });
    const b = new Browser(proc, profile);
    let target: { webSocketDebuggerUrl: string } | undefined;
    for (let i = 0; i < 100 && !target; i++) {
      try { target = ((await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; webSocketDebuggerUrl: string }[]).find(t => t.type === 'page'); }
      catch { await sleep(100); }
    }
    if (!target) throw new Error('Edge did not expose a page target');
    b.ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise(resolve => b.ws.addEventListener('open', resolve, { once: true }));
    b.ws.addEventListener('message', e => {
      const m = JSON.parse(String(e.data));
      if (m.method === 'Runtime.exceptionThrown') b.exceptions.push(String(m.params?.exceptionDetails?.exception?.description ?? m.params?.exceptionDetails?.text));
      if (m.id && b.pending.has(m.id)) { b.pending.get(m.id)!(m); b.pending.delete(m.id); }
    });
    await b.send('Runtime.enable');
    await b.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    return b;
  }
  send(method: string, params: Record<string, unknown> = {}) {
    return new Promise<{ result?: Record<string, unknown>; error?: unknown }>(resolve => { const n = ++this.id; this.pending.set(n, resolve); this.ws.send(JSON.stringify({ id: n, method, params })); });
  }
  async eval<T>(expression: string): Promise<T> {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    const result = r.result as { result?: { value?: T }; exceptionDetails?: { text: string } } | undefined;
    if (result?.exceptionDetails) throw new Error(result.exceptionDetails.text);
    return result?.result?.value as T;
  }
  /** Polls until the expression is truthy, so tests do not depend on fixed delays. */
  async until<T>(expression: string, timeout = 8000): Promise<T> {
    const end = Date.now() + timeout;
    while (Date.now() < end) { const v = await this.eval<T>(expression); if (v) return v; await sleep(100); }
    throw new Error(`Timed out waiting for: ${expression}`);
  }
  async close() { try { this.ws.close(); } catch { /* already closed */ } this.proc.kill(); await sleep(300); await rm(this.profile, { recursive: true, force: true }).catch(() => {}); }
}

describe.skipIf(!runnable)('Portal end-to-end (headless Edge)', () => {
  let browser: Browser;
  let base: string;
  let clientDir: string;
  const cleanup: (() => Promise<unknown>)[] = [];
  beforeAll(async () => {
    const mock = await startMock();
    cleanup.push(() => mock.close());
    const config = await loadConfig();
    config.models.forEach(m => { m.endpoint = `${mock.baseUrl}/v1/${m.protocol}`; });
    const db = await openDatabase();
    cleanup.push(() => db.close());
    await migrate(db);
    const ledger = new SqlLedger(db);
    for (let i = 0; i < 45; i++) {
      const ok = i % 4 !== 0;
      await ledger.record({ requestId: randomUUID(), attemptId: randomUUID(), caller: 'dev-local', model: config.models[i % 2]!, status: ok ? 'success' : 'failed', httpStatus: ok ? 200 : 429, errorCode: ok ? null : 'upstream_rate_limited', upstreamRequestId: null,
        ttfbMs: 100 + i, firstContentMs: ok ? 120 + i : null, lastContentMs: ok ? 900 + i : null, durationMs: 1000 + i, completeness: ok ? 'complete' : 'unknown',
        usage: ok ? { input: 10, output: 50, cachedInput: 0, cacheCreation: 0, reasoning: 0 } : { input: null, output: null, cachedInput: null, cacheCreation: null, reasoning: null },
        purpose: 'inference', createdAt: new Date(Date.now() - i * 20 * 60_000).toISOString(),
        upstreamMeta: { servedModel: null, region: 'West US', processedTier: null, billing: { serviceTier: null, inferenceGeo: null, speed: null }, rateLimit: { limitRequests: 100, remainingRequests: 80 - i, limitTokens: 10000, remainingTokens: 9000, resetRequests: '1s', resetTokens: null } } });
    }
    const prices = [{ baseModels: ['mock-claude', 'mock-gpt'], currency: 'USD', unit: 'per_1m_tokens' as const, input: 1, output: 2, cacheRead: null, cacheWrite5m: null, cacheWrite1h: null, cacheWrite30m: null, cacheWrite12h: null, source: 'manual' as const, effectiveFrom: null }];
    clientDir = await mkdtemp(join(tmpdir(), 'aigw-e2e-clients-'));
    cleanup.push(() => rm(clientDir, { recursive: true, force: true }));
    const targets = [{ kind: 'vscode' as const, label: 'VS Code', path: join(clientDir, 'chatLanguageModels.json') }, { kind: 'cli' as const, label: 'GitHub Copilot CLI', path: join(clientDir, 'providers.json') }];
    const app = createGateway({ config, ledger, prices, clientTargets: () => targets, authenticator: devAuthenticator('e2e-secret') });
    await app.listen({ host: '127.0.0.1', port: 0 });
    cleanup.push(() => app.close());
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('no address');
    base = `http://127.0.0.1:${address.port}`;
    browser = await Browser.launch(edge!);
    await browser.send('Page.enable');
    await browser.send('Page.navigate', { url: `${base}/portal/` });
    await browser.until('!!document.querySelector("#credential")');
  }, 60000);
  afterAll(async () => {
    await browser?.close();
    for (const c of cleanup.reverse()) await c();
  });

  it('rejects a wrong credential, then logs in to the overview', async () => {
    const submit = (secret: string) => browser.eval(`(() => { const i = document.querySelector('#credential'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(secret)}); i.dispatchEvent(new Event('input', { bubbles: true })); i.form.requestSubmit(); return true; })()`);
    await submit('wrong');
    expect(await browser.until<string>('document.querySelector(".login-card .error")?.textContent')).toContain('credential');
    await submit('e2e-secret');
    expect(await browser.until<string>('document.querySelector("h1")?.textContent === "工作区概览" && document.querySelector("h1").textContent')).toBe('工作区概览');
    // 24-hour stats and the rate-limit panel come from the seeded ledger.
    expect(await browser.until<string>('[...document.querySelectorAll(".stat strong")].map(s => s.textContent).join("|")')).toMatch(/^\$?[^|]*\|\d+\|/);
    expect(await browser.until<boolean>('[...document.querySelectorAll(".headroom")].length === 2')).toBe(true);
  });
  it('pages and filters requests through the server', async () => {
    await browser.eval('[...document.querySelectorAll(".nav-item")].find(b => b.textContent.includes("请求记录")).click()');
    await browser.until('document.querySelectorAll("tbody tr").length === 20');
    expect(await browser.eval<string>('document.querySelector(".pager span").textContent')).toBe('第 1 / 3 页');
    await browser.eval('[...document.querySelectorAll(".pager button")].find(b => b.textContent === "下一页").click()');
    await browser.until('document.querySelector(".pager span").textContent === "第 2 / 3 页"');
    await browser.eval('[...document.querySelectorAll(".segmented button")].find(b => b.textContent === "失败与中断").click()');
    await browser.until('document.querySelectorAll("tbody tr").length > 0 && !document.querySelector(".pager")');
    const pills = await browser.eval<string[]>('[...document.querySelectorAll("tbody .status-pill")].map(p => p.textContent)');
    expect(pills.length).toBe(12);
    expect(new Set(pills)).toEqual(new Set(['失败']));
  });
  it('opens request details with captured request and response, and explains missing captures', async () => {
    await fetch(`${base}/v1/responses`, { method: 'POST', headers: { authorization: 'Bearer e2e-secret', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'mock-gpt', input: 'e2e-detail-sentinel' }) });
    await browser.eval('[...document.querySelectorAll(".segmented button")].find(b => b.textContent === "全部").click()');
    await browser.eval('document.querySelector(".top-actions .button.small").click()');
    await browser.until('document.querySelector("tbody tr.clickable td:nth-child(2)")?.textContent.includes("mock-gpt") && document.querySelector(".pager span")?.textContent.includes("/ 3")');
    await browser.eval('document.querySelector("tbody tr.clickable").click()');
    await browser.until('document.querySelector("[role=dialog] .request-line code")?.textContent === "POST /v1/responses"');
    expect(await browser.eval<string>('document.querySelector("[role=dialog] .body-pre").textContent')).toContain('e2e-detail-sentinel');
    expect(await browser.eval<string>('document.querySelector("[role=dialog] .header-table").textContent')).toContain('已脱敏');
    await browser.eval('[...document.querySelectorAll("[role=dialog] .segmented button")].find(b => b.textContent === "上游响应").click()');
    await browser.until('document.querySelector("[role=dialog] .request-line code")?.textContent === "HTTP 200"');
    expect(await browser.eval<string>('document.querySelector("[role=dialog] .body-pre").textContent')).toContain('"object": "response"');
    await browser.eval('document.querySelector("[role=dialog] .modal-head button").click()');
    await browser.eval('[...document.querySelectorAll("tbody tr.clickable")].at(-1).click()');
    await browser.until('document.querySelector("[role=dialog] .banner.warn")?.textContent.includes("没有保存")');
    await browser.eval('document.querySelector("[role=dialog] .modal-head button").click()');
    await browser.until('!document.querySelector("[role=dialog]")');
  });
  it('benchmarks all Gateway deployments at once, sequentially, and compares them', async () => {
    const click = (selector: string, text: string) => browser.eval(`[...document.querySelectorAll(${JSON.stringify(selector)})].find(b => b.textContent.includes(${JSON.stringify(text)})).click()`);
    await click('.nav-item', '主动测速');
    await browser.until('document.querySelector("h1")?.textContent === "主动测速"');
    await click('.picker-head button', '全选');
    await browser.until('document.querySelectorAll(".picker-item.on").length === 2 && !!document.querySelector(".mode-row")');
    await click('.mode-row .segmented button', '串行');
    await browser.until('document.querySelector(".estimate")?.textContent.includes("最坏情况合计")');
    expect(await browser.eval<number>('document.querySelectorAll(".picker-item small.cell-muted").length')).toBe(2);
    await browser.eval('document.querySelector("label.check input").click()');
    await browser.until('document.querySelector("label.check")?.textContent.includes("2 个部署串行发起共 6 次")');
    await click('.actions .primary', '开始测速');
    await browser.until('document.querySelectorAll(".suite-card tbody tr").length === 2 && [...document.querySelectorAll(".suite-card .pill")].filter(p => p.textContent === "完成").length === 2', 20000);
    expect(await browser.eval<string>('document.querySelector(".suite-card h2").textContent')).toBe('2 个部署 · 串行测速');
    expect(await browser.eval<number>('document.querySelectorAll(".suite-card .latency-bar").length')).toBe(2);
    if (process.env.E2E_SCREENSHOTS) { const r = await browser.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }); await writeFile(join(process.env.E2E_SCREENSHOTS, 'benchmark-suite.png'), Buffer.from(String(r.result?.data), 'base64')); }
  }, 30000);
  it('configures Copilot CLI in one click and leaves other providers in place', async () => {
    await writeFile(join(clientDir, 'providers.json'), JSON.stringify({ providers: [{ name: 'mine', baseUrl: 'http://elsewhere' }], models: [{ id: 'x', provider: 'mine' }] }));
    await browser.eval('window.confirm = () => true; true');
    await browser.eval('[...document.querySelectorAll(".nav-item")].find(b => b.textContent.includes("客户端接入")).click()');
    await browser.until('document.querySelectorAll(".client-card").length === 2 && document.querySelectorAll(".model-settings tbody tr").length === 2');
    const cli = '[...document.querySelectorAll(".client-card")].find(c => c.textContent.includes("Copilot CLI"))';
    expect(await browser.eval<string>(`${cli}.querySelector(".pill").textContent`)).toBe('有更新');
    await browser.eval(`${cli}.querySelector(".actions .primary").click()`);
    await browser.until(`${cli}.querySelector(".pill").textContent === "已是最新"`);
    expect(await browser.until<string>('document.querySelector(".banner")?.textContent')).toContain('备份');
    const written = JSON.parse(await readFile(join(clientDir, 'providers.json'), 'utf8'));
    expect(written.providers.map((p: { name: string }) => p.name)).toEqual(['mine', 'ai-gateway-messages', 'ai-gateway-responses']);
    expect(written.models.map((m: { provider: string; id: string }) => `${m.provider}/${m.id}`)).toEqual(['mine/x', 'ai-gateway-messages/mock-claude', 'ai-gateway-responses/mock-gpt']);
  });
  it('toggles the theme and remembers it', async () => {
    const theme = () => browser.eval<string | null>('document.documentElement.dataset.theme ?? null');
    const before = await theme();
    await browser.eval('document.querySelector(".top-actions .icon-button").click()');
    await browser.until(`(document.documentElement.dataset.theme ?? null) !== ${JSON.stringify(before)}`);
    expect(await browser.eval<string | null>('localStorage.getItem("aigw-theme")')).toBe(await theme());
  });
  it('shows the new operations pages without script errors', async () => {
    for (const title of ['用量与费用', '性能', '资源盘点', '主动测速', '数据管理', '模型与部署', '模型测试', '总览']) {
      await browser.eval(`[...document.querySelectorAll(".nav-item")].find(b => b.textContent.includes(${JSON.stringify(title)})).click()`);
      await browser.until(`document.querySelector(".crumbs strong").textContent === ${JSON.stringify(title)}`);
    }
    expect(browser.exceptions).toEqual([]);
  });
});

describe.skipIf(!runnable)('Portal end-to-end: subscriptions, quick add and cost alerts (headless Edge, fake Azure)', () => {
  let browser: Browser;
  const cleanup: (() => Promise<unknown>)[] = [];
  const click = (selector: string, text: string) => browser.eval(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(b => b.textContent.includes(${JSON.stringify(text)})); if (!el) return false; el.click(); return true; })()`);
  const type = (selector: string, value: string) => browser.eval(`(() => { const i = document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(value)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  // Optional screenshots for manual review: set E2E_SCREENSHOTS to a folder.
  const shot = async (name: string) => {
    if (!process.env.E2E_SCREENSHOTS) return;
    const r = await browser.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    await writeFile(join(process.env.E2E_SCREENSHOTS, `${name}.png`), Buffer.from(String(r.result?.data), 'base64'));
  };
  beforeAll(async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aigw-e2e-azure-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const config = configSchema.parse({
      mode: 'azure', tenantId: T1, subscriptionId: S1,
      models: [{ id: 'claude-a', baseModel: 'claude-sonnet-5-5', version: null, protocol: 'messages', resource: 'res-a', deployment: 'claude-a', endpoint: 'https://res-a-sub.services.ai.azure.com/anthropic/v1/messages', capabilities: { tools: true, vision: null, reasoning: true }, limits: { input: null, output: null } }],
    });
    const { factory } = fakeCredentials();
    const fake = fakeArm();
    const connections = await AzureConnections.load(config, join(directory, 'connections.json'), factory);
    const inventory = await InventoryService.load({ config, connections, settingsPath: join(directory, 'inventory.json'), auditPath: join(directory, 'audit.jsonl'), fetcher: fake.fetcher });
    const registry = await ModelRegistry.load(config, join(directory, 'models.json'));
    const costs = await CostMonitor.load(connections, join(directory, 'costs.json'), fake.fetcher);
    await costs.setThreshold('default', 100);
    await costs.refresh();
    const previous = process.env.ALLOW_REAL_UPSTREAM;
    process.env.ALLOW_REAL_UPSTREAM = '1';
    const guard = await RealGuard.acquire(join(directory, 'guard'));
    if (previous === undefined) delete process.env.ALLOW_REAL_UPSTREAM; else process.env.ALLOW_REAL_UPSTREAM = previous;
    cleanup.push(() => guard.close());
    const db = await openDatabase();
    cleanup.push(() => db.close());
    await migrate(db);
    const sqlLedger = new SqlLedger(db);
    const maintenance = await LedgerMaintenance.load({ db, ledger: sqlLedger, settingsPath: join(directory, 'ledger.json'), backupDir: join(directory, 'backups'), label: 'e2e' });
    const capture = await CaptureStore.load({ db, settingsPath: join(directory, 'capture.json') });
    const app = createGateway({ config, guard, connections, inventory, registry, costs, maintenance, capture, ledger: sqlLedger, clientTargets: () => [{ kind: 'cli', label: 'GitHub Copilot CLI', path: join(directory, 'providers.json') }], authenticator: devAuthenticator('e2e-secret') });
    await app.listen({ host: '127.0.0.1', port: 0 });
    cleanup.push(() => app.close());
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('no address');
    browser = await Browser.launch(edge!);
    await browser.send('Page.enable');
    await browser.send('Page.navigate', { url: `http://127.0.0.1:${address.port}/portal/` });
    await browser.until('!!document.querySelector("#credential")');
    await browser.eval(`(() => { const i = document.querySelector('#credential'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'e2e-secret'); i.dispatchEvent(new Event('input', { bubbles: true })); i.form.requestSubmit(); return true; })()`);
    await browser.until('document.querySelector("h1")?.textContent === "工作区概览"');
    await browser.eval('window.confirm = () => true; true');
  }, 60000);
  afterAll(async () => {
    await browser?.close();
    for (const c of cleanup.reverse()) await c();
  });

  it('pops up a cost alert once and remembers the acknowledgement', async () => {
    const text = await browser.until<string>('document.querySelector("[role=alertdialog]")?.textContent');
    expect(text).toContain('USD 120.75');
    await shot('cost-alert');
    await click('.modal-actions button', '知道了');
    await browser.until('!document.querySelector("[role=alertdialog]")');
    await click('.top-actions button', '刷新');
    await sleep(500);
    expect(await browser.eval<boolean>('!!document.querySelector("[role=alertdialog]")')).toBe(false);
  });

  it('adds a subscription with its own login, syncs all and quick-adds a deployment', async () => {
    await click('.nav-item', '资源盘点');
    await browser.until('document.querySelector("h1")?.textContent === "资源盘点"');
    await click('button', '添加订阅');
    // The account sign-in dialog opens first; this test covers the manual fallback.
    await browser.until('!!document.querySelector("[role=dialog]")');
    await click('[role=dialog] button', '手动输入租户与订阅 ID');
    await browser.until('!!document.querySelector(".inset-form")');
    await type('.inset-form input[placeholder="例如：生产订阅"]', '第二订阅');
    const inputs = ['.inset-form label:nth-child(2) input', '.inset-form label:nth-child(3) input'];
    await type(inputs[0]!, T2);
    await type(inputs[1]!, S2);
    await click('.inset-form button', '添加');
    await browser.until('[...document.querySelectorAll("tbody tr")].some(r => r.textContent.includes("第二订阅") && r.textContent.includes("未登录"))');
    await browser.eval('[...document.querySelectorAll("tbody tr")].find(r => r.textContent.includes("第二订阅")).querySelector("button").click()');
    await browser.until('[...document.querySelectorAll("tbody tr")].some(r => r.textContent.includes("第二订阅") && r.textContent.includes("已登录"))');
    await click('.heading button', '同步全部订阅');
    await browser.until('document.querySelectorAll(".inventory-group").length === 2');
    expect(await browser.eval<string[]>('[...document.querySelectorAll(".group-title")].map(g => g.textContent)')).toEqual([expect.stringContaining('默认'), expect.stringContaining('第二订阅')]);
    await shot('inventory');
    await click('td button', '加入 Gateway');
    await browser.until('!!document.querySelector("[role=dialog]")');
    await type('[role=dialog] label:nth-child(3) input', '1000');
    await type('[role=dialog] label:nth-child(4) input', '100');
    await shot('quick-add');
    await click('[role=dialog] .modal-actions button', '加入 Gateway');
    const snippet = await browser.until<string>('document.querySelector("[role=dialog] .code-block")?.textContent');
    expect(JSON.parse(snippet)).toMatchObject({ id: 'gpt-a', apiType: 'responses', maxInputTokens: 1000 });
    await click('[role=dialog] .modal-actions button', '完成');
    await browser.until('[...document.querySelectorAll(".pill.ok")].some(p => p.textContent === "gpt-a")');
  });

  it('filters resources and deployments by text, subscription and Gateway status', async () => {
    const select = (label: string, value: string) => browser.eval(`(() => { const s = document.querySelector('select[aria-label="${label}"]'); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    const visible = () => browser.eval<string>('[...document.querySelectorAll(".inventory-group tbody tr td:first-child")].map(td => td.textContent).join(",")');
    expect(await visible()).toBe('claude-a,gpt-a,gpt-b');
    await browser.eval(`(() => { const i = document.querySelector('.filter-search'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'astra'); i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await browser.until('document.querySelector(".toolbar-count").textContent.includes("2 / 3 个部署")');
    expect(await visible()).toBe('gpt-a,gpt-b');
    await select('订阅', 'default');
    await browser.until('document.querySelector(".toolbar-count").textContent.includes("1 / 2 个资源")');
    await select('订阅', '');
    await select('Gateway 接入', 'available');
    await browser.until('document.querySelector(".toolbar-count").textContent.includes("1 / 3 个部署")');
    expect(await visible()).toBe('gpt-b');
    await shot('inventory-filter');
    await click('.filter-row button', '清除筛选');
    await browser.until('document.querySelector(".toolbar-count").textContent.includes("3 / 3 个部署")');
    expect(await browser.eval<string>('document.querySelector(".filter-search").value')).toBe('');
  });
  it('creates deployments only after enabling writes and confirming in the dialog', async () => {
    expect(await browser.eval<boolean>('[...document.querySelectorAll("button")].some(b => b.textContent.includes("新建部署"))')).toBe(false);
    await click('.filter-row label', '允许创建部署');
    await browser.until('[...document.querySelectorAll("button")].some(b => b.textContent.includes("新建部署"))');
    await click('button', '新建部署');
    await browser.until('document.querySelectorAll("[role=dialog] select option").length > 1');
    await browser.eval(`(() => { const s = document.querySelectorAll('[role=dialog] select')[0]; s.value = s.options[1].value; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await browser.until('document.querySelector("[role=dialog] .primary.danger")?.disabled === true && document.querySelectorAll("[role=dialog] select")[1].value === "GlobalStandard"');
    await shot('create-deployment');
    await browser.eval('document.querySelector("[role=dialog] .confirm-row input").click()');
    await browser.until('document.querySelector("[role=dialog] .primary.danger")?.disabled === false');
    await click('[role=dialog] .modal-actions button', '取消');
  });

  it('switches the default subscription to browser login and back without changing the other connection', async () => {
    await click('button', '切换浏览器登录');
    await browser.until('[...document.querySelectorAll("tbody tr")].some(r => r.textContent.includes("默认") && r.textContent.includes("未登录"))');
    await browser.eval('[...document.querySelectorAll("tbody tr")].find(r => r.textContent.includes("默认")).querySelector(".row-actions button").click()');
    await browser.until('[...document.querySelectorAll("tbody tr")].some(r => r.textContent.includes("默认") && r.textContent.includes("已登录"))');
    expect(await browser.eval<boolean>('[...document.querySelectorAll("tbody tr")].some(r => r.textContent.includes("第二订阅") && r.textContent.includes("已登录"))')).toBe(true);
    await click('button', '切回 Azure CLI');
    await browser.until('[...document.querySelectorAll("tbody tr")].some(r => r.textContent.includes("默认") && r.textContent.includes("Azure CLI"))');
  });

  it('shows saved-body storage with its own retention, and the opt-in to keep logins', async () => {
    expect(await browser.eval<boolean>('!!document.querySelector(".panel-title .row-actions input[type=checkbox]")')).toBe(true);
    await click('.nav-item', '数据管理');
    await browser.until('!!document.querySelector(".capture-storage")');
    expect(await browser.eval<string>('document.querySelector("[aria-label=正文保留天数]").value')).toBe('7');
    expect(await browser.eval<string>('document.querySelector("[aria-label=正文空间上限]").value')).toBe('2');
    await shot('capture-storage');
    await click('.nav-item', '资源盘点');
    await browser.until('document.querySelector("h1")?.textContent === "资源盘点"');
  });

  it('shows per-subscription cost with threshold progress', async () => {
    await click('.nav-item', '订阅费用');
    await browser.until('document.querySelectorAll(".cost-card").length === 2');
    expect(await browser.eval<string>('document.querySelector(".cost-card.over .cost-total strong").textContent')).toBe('USD 120.75');
    await browser.until('!!document.querySelector(".reconcile .empty")');
    await browser.eval('document.querySelector(".reconcile .check input").click()');
    await browser.until('[...document.querySelectorAll(".reconcile tbody tr")].map(r => r.textContent).join("|").includes("res-a")');
    expect(await browser.eval<string>('[...document.querySelectorAll(".reconcile tbody tr")][0].textContent')).toContain('USD 60.50');
    await shot('reconcile');
    await shot('costs');
    expect(browser.exceptions).toEqual([]);
  });
});

describe.skipIf(!runnable)('Portal end-to-end: first run with no subscription (headless Edge, fake Azure)', () => {
  let browser: Browser;
  const cleanup: (() => Promise<unknown>)[] = [];
  const shot = async (name: string) => {
    if (!process.env.E2E_SCREENSHOTS) return;
    const r = await browser.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(process.env.E2E_SCREENSHOTS, `${name}.png`), Buffer.from(String(r.result?.data), 'base64'));
  };
  beforeAll(async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aigw-e2e-first-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const config = configSchema.parse({ mode: 'azure', models: [] });
    const fake = fakeArm();
    const connections = await AzureConnections.load(config, join(directory, 'connections.json'), fakeCredentials().factory, undefined, { fetcher: fake.fetcher, discovery: fakeDiscovery().factory });
    const inventory = await InventoryService.load({ config, connections, settingsPath: join(directory, 'inventory.json'), auditPath: join(directory, 'audit.jsonl'), fetcher: fake.fetcher });
    const registry = await ModelRegistry.load(config, join(directory, 'models.json'));
    const previous = process.env.ALLOW_REAL_UPSTREAM;
    process.env.ALLOW_REAL_UPSTREAM = '1';
    const guard = await RealGuard.acquire(join(directory, 'guard'));
    if (previous === undefined) delete process.env.ALLOW_REAL_UPSTREAM; else process.env.ALLOW_REAL_UPSTREAM = previous;
    cleanup.push(() => guard.close());
    const db = await openDatabase();
    cleanup.push(() => db.close());
    await migrate(db);
    const app = createGateway({ config, guard, connections, inventory, registry, ledger: new SqlLedger(db), clientTargets: () => [], authenticator: devAuthenticator('e2e-secret') });
    await app.listen({ host: '127.0.0.1', port: 0 });
    cleanup.push(() => app.close());
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('no address');
    browser = await Browser.launch(edge!);
    await browser.send('Page.enable');
    await browser.send('Page.navigate', { url: `http://127.0.0.1:${address.port}/portal/` });
    await browser.until('!!document.querySelector("#credential")');
    await browser.eval(`(() => { const i = document.querySelector('#credential'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'e2e-secret'); i.dispatchEvent(new Event('input', { bubbles: true })); i.form.requestSubmit(); return true; })()`);
  }, 60000);
  afterAll(async () => {
    await browser?.close();
    for (const c of cleanup.reverse()) await c();
  });

  it('asks to add a subscription right away, signs in once, lists subscriptions and syncs', async () => {
    const dialog = 'document.querySelector("[role=dialog][aria-label=\'添加 Azure 订阅\']")';
    await browser.until(`!!${dialog}`);
    await shot('onboarding');
    await browser.eval(`[...${dialog}.querySelectorAll("button")].find(b => b.textContent.includes("登录 Azure 账号")).click()`);
    await browser.until(`${dialog}?.querySelectorAll(".tenant-block").length === 2`, 10000);
    // Enabled subscriptions are preselected; the MFA tenant offers its own sign-in.
    expect(await browser.eval<string>(`${dialog}.querySelector(".modal-actions .primary").textContent`)).toBe('添加所选（1）');
    expect(await browser.eval<string>(`${dialog}.textContent`)).toContain('登录此租户');
    await browser.eval(`[...${dialog}.querySelectorAll(".tenant-head button")].find(b => b.textContent === "登录此租户").click()`);
    await browser.until(`!${dialog}.textContent.includes("登录此租户") && [...${dialog}.querySelectorAll(".picker-item")].length === 3`, 10000);
    await browser.eval(`[...${dialog}.querySelectorAll(".picker-item")].find(l => l.textContent.includes("Sub Two")).querySelector("input").click()`);
    await shot('onboarding-list');
    await browser.eval(`${dialog}.querySelector(".modal-actions .primary").click()`);
    await browser.until(`${dialog}?.textContent.includes("已添加 2 个订阅")`);
    await browser.eval(`[...${dialog}.querySelectorAll("button")].find(b => b.textContent.includes("同步资源")).click()`);
    await browser.until('document.querySelector("h1")?.textContent === "资源盘点" && document.querySelectorAll(".inventory-group").length === 2', 10000);
    expect(await browser.eval<string[]>('[...document.querySelectorAll(".group-title")].map(g => g.firstChild.textContent.trim())')).toEqual(['Sub One', 'Sub Two']);
    expect(await browser.eval<boolean>('!!document.querySelector(".signin-banner")')).toBe(false);
    expect(browser.exceptions).toEqual([]);
  }, 30000);
});
