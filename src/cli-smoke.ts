import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadConfig } from './config.ts';
import { startMock } from './testkit/mock.ts';
import { createGateway, devAuthenticator } from './gateway.ts';
import { openDatabase, migrate, SqlLedger } from './db/ledger.ts';
import { localSecret } from './secrets.ts';
import { clientConfigs } from './clients.ts';
import { runCopilot } from './client-runner.ts';

const directory = resolve('.local', 'cli-acceptance');
await mkdir(resolve(directory, 'project'), { recursive: true });
await mkdir(resolve(directory, 'home'), { recursive: true });
let calls = 0;
const fixture = resolve(directory, 'project', 'fixture.txt');
const tools = process.env.CLI_TOOLS === '1';
const toolNames = new Set<string>();
const mock = await startMock({ toolMode: 'none', cliFixture: tools ? fixture : undefined, onRequest: (_path, body) => {
  calls++;
  if (Array.isArray(body.tools)) for (const t of body.tools) {
    if (t && typeof t === 'object' && 'name' in t && typeof t.name === 'string') toolNames.add(t.name);
  }
} });
const config = await loadConfig('config/gateway.example.json');
config.models.forEach(m => { m.endpoint = `${mock.baseUrl}/v1/${m.protocol}`; });
const db = await openDatabase();
const app = createGateway({ config, ledger: new SqlLedger(db), authenticator: devAuthenticator(await localSecret()) });
try {
  await migrate(db);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('Gateway port unavailable');
  config.port = address.port;
  const providerPath = resolve(directory, 'providers.json');
  await writeFile(providerPath, JSON.stringify(clientConfigs(config).cli, null, 2));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('COPILOT_PROVIDER_') && !k.startsWith('GITHUB_') && !k.startsWith('GH_')));
  Object.assign(env, { COPILOT_HOME: resolve(directory, 'home'), COPILOT_PROVIDERS_CONFIG: providerPath, COPILOT_OFFLINE: 'true' });
  for (const model of ['ai-gateway-messages/mock-claude', 'ai-gateway-responses/mock-gpt']) {
    await writeFile(fixture, 'before\n');
    const before = calls;
      const { code, output } = await runCopilot(model, resolve(directory, 'project'), env, tools, tools ? 'Read fixture.txt and replace before with after. Only modify this test file.' : 'Reply with a short greeting without using tools.');
      const modified = (await readFile(fixture, 'utf8')) === 'after\n';
      console.log(JSON.stringify({ client: 'Copilot CLI', model, exitCode: code, upstreamRequests: calls - before, answerObserved: output.includes('Mock answer'), fixtureModified: modified, toolNames: [...toolNames] }));
      if (code !== 0 || !output.includes('Mock answer') || tools && !modified) {
        console.error('Isolated mock CLI acceptance failed; no credentials or raw diagnostics printed.');
        process.exitCode = 2;
        break;
      }
  }
} finally { await app.close(); await db.close(); await mock.close(); }
