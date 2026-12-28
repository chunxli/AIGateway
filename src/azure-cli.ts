import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadConfig } from './config.ts';
import { createGateway, devAuthenticator } from './gateway.ts';
import { migrate, openDatabase, SqlLedger } from './db/ledger.ts';
import { localSecret } from './secrets.ts';
import { RealGuard } from './real-guard.ts';
import { upstreamAuth } from './upstream-auth.ts';
import { GatewayError } from './providers.ts';
import { clientConfigs } from './clients.ts';
import { runCopilot } from './client-runner.ts';

const config = await loadConfig();
const model = config.models.find(m => m.protocol === 'responses');
const effort = process.env.CLI_REASONING_EFFORT ?? 'none';
if (effort !== 'none' && effort !== 'low') throw new Error('This bounded acceptance supports only explicit none or low effort');
if (config.mode !== 'azure' || !model) throw new Error('Select an explicit Azure config with a Responses deployment');
const guard = await RealGuard.acquire();
let db: Awaited<ReturnType<typeof openDatabase>> | undefined;
let app: ReturnType<typeof createGateway> | undefined;
try {
  db = await openDatabase();
  await migrate(db);
  const ledger = new SqlLedger(db);
  const auth = upstreamAuth(config);
  let attempts = 0;
  app = createGateway({
    config, guard, ledger, authenticator: devAuthenticator(await localSecret()),
    authorization: async (m, signal) => {
      if (++attempts > 6) throw new GatewayError(429, 'acceptance_case_limit', 'Synthetic CLI case is limited to six attempts');
      return auth(m, signal);
    },
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('Gateway port unavailable');
  const directory = resolve('.local', 'azure-cli-acceptance'), project = resolve(directory, 'project');
  await mkdir(project, { recursive: true });
  await mkdir(resolve(directory, 'home'), { recursive: true });
  const fixture = resolve(project, 'fixture.txt');
  await writeFile(fixture, 'before\n');
  // Synthetic-client operating budgets, not claims about unknown deployment limits.
  // Offering a tool here is a capability probe; the native upstream validates support.
  const trial = clientConfigs({ ...config, port: address.port, models: [{
    ...model, capabilities: { tools: true, vision: false, reasoning: true },
    limits: { input: 32768, output: 512 },
  }] }).cli;
  const providerPath = resolve(directory, 'providers.json');
  trial.models[0]!.capabilities.supports = { ...trial.models[0]!.capabilities.supports, reasoning_effort: [effort] };
  await writeFile(providerPath, JSON.stringify(trial, null, 2));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('COPILOT_PROVIDER_') && !k.startsWith('GITHUB_') && !k.startsWith('GH_')));
  Object.assign(env, { COPILOT_HOME: resolve(directory, 'home'), COPILOT_PROVIDERS_CONFIG: providerPath, COPILOT_OFFLINE: 'true' });
  const result = await runCopilot(`ai-gateway-responses/${model.id}`, project, env, true, 'Use view to read fixture.txt. Then use edit to replace before with after, preserving the newline. Only modify fixture.txt; do not use shell or other tools. After both tools succeed, reply Done.', effort);
  await app.close();
  const records = await ledger.list('dev-local');
  const modified = (await readFile(fixture, 'utf8')) === 'after\n';
  const report = { client: 'Copilot CLI', protocol: 'responses', reasoningEffort: effort, exitCode: result.code, upstreamAttempts: records.length, httpStatuses: records.map(r => r.http_status), errorCodes: records.map(r => r.error_code), upstreamRequestIds: records.map(r => r.upstream_request_id), nativeTerminals: records.map(r => r.status), fixtureModified: modified, finalAnswerObserved: result.output.includes('Done'), attempts: records.map(r => ({ requestId: r.request_id, attemptId: r.attempt_id, upstreamRequestId: r.upstream_request_id, status: r.status, usage: r.usage, completeness: r.completeness })) };
  await writeFile(resolve(directory, `evidence-${effort}.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  if (result.code !== 0 || !modified || records.length < 3) process.exitCode = 2;
} finally {
  try { await app?.close(); } finally { try { await db?.close(); } finally { await guard.close(); } }
}
