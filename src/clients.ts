import { readFile, writeFile, copyFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, type Config } from './config.ts';
import { object } from './observation.ts';

export function clientConfigs(config: Config) {
  const unsupportedEffort: string[] = [];
  const base = `http://127.0.0.1:${config.port}`;
  const known = config.models.filter(m => m.capabilities.tools === true && m.limits.input !== null && m.limits.output !== null);
  const credentialCommand = `"${process.execPath}" "${resolve('dist', 'src', 'credential.js')}"`;
  return {
    warnings: config.models.filter(m => !known.includes(m)).map(m => `${m.id}: tools/limits need confirmation; omitted rather than inventing capabilities`),
    vscode: [{
      name: 'AI Gateway', vendor: 'customendpoint', apiKey: '${input:aiGatewayLocalKey}',
      models: known.map(m => ({
        id: m.id, name: m.id, url: `${base}/v1/${m.protocol}`, apiType: m.protocol,
        toolCalling: true, vision: m.capabilities.vision === true, thinking: m.capabilities.reasoning === true,
        maxInputTokens: m.limits.input, maxOutputTokens: m.limits.output,
        statefulResponses: m.stateful,
        requestHeaders: { Authorization: 'Bearer ${apiKey}' },
      })),
    }],
    cli: {
      providers: (['messages', 'responses'] as const).filter(p => known.some(m => m.protocol === p)).map(p => ({
        name: `ai-gateway-${p}`, type: p === 'messages' ? 'anthropic' : 'openai',
        baseUrl: p === 'messages' ? base : `${base}/v1`,
        ...(p === 'responses' ? { wireApi: 'responses' } : {}),
        apiKeyCommand: credentialCommand,
      })),
      models: known.map(m => ({ id: m.id, provider: `ai-gateway-${m.protocol}`, wireModel: m.id,
        maxPromptTokens: m.limits.input, maxOutputTokens: m.limits.output,
        capabilities: { supports: {
          tool_calls: true, streaming: true, vision: m.capabilities.vision === true,
          ...(m.capabilities.reasoning === false ? { reasoning_effort: unsupportedEffort, adaptive_thinking: 'unsupported' } : {}),
        } } })),
    },
  };
}
export function mergeClient(kind: 'vscode' | 'cli', existing: unknown, generated: ReturnType<typeof clientConfigs>): unknown {
  if (kind === 'vscode') {
    if (!Array.isArray(existing)) throw new Error('VS Code provider file must be a JSON array');
    if (existing.some(v => object(v).name === 'AI Gateway')) throw new Error('AI Gateway already exists; refusing to overwrite');
    return [...existing, ...generated.vscode];
  }
  const v = object(existing);
  if (!Array.isArray(v.providers) || !Array.isArray(v.models)) throw new Error('CLI provider file must contain providers and models arrays');
  if (v.providers.some(p => generated.cli.providers.some(g => object(p).name === g.name))) throw new Error('Gateway provider already exists; refusing to overwrite');
  return { ...v, providers: [...v.providers, ...generated.cli.providers], models: [...v.models, ...generated.cli.models] };
}
async function run(): Promise<void> {
  const generated = clientConfigs(await loadConfig());
  const args = process.argv.slice(2);
  if (!args.length) { console.log(JSON.stringify(generated, null, 2)); return; }
  const [kind, path, confirmation] = args;
  if ((kind !== 'vscode' && kind !== 'cli') || !path || (confirmation && confirmation !== '--confirm'))
    throw new Error('Usage: npm run clients -- vscode|cli <existing-file> [--confirm]. Preview first; JSONC edits are not supported.');
  const before = await readFile(path, 'utf8');
  const merged = JSON.stringify(mergeClient(kind, JSON.parse(before), generated), null, 2) + '\n';
  if (!confirmation) {
    console.log(`Preview only. Existing entries retained without printing their credentials. New ${kind} entries:\n${JSON.stringify(generated[kind === 'vscode' ? 'vscode' : 'cli'], null, 2)}`);
    return;
  }
  if (await readFile(path, 'utf8') !== before) throw new Error('Provider file changed during preview');
  await copyFile(path, `${path}.ai-gateway.backup-${Date.now()}`);
  await writeFile(path, merged);
  console.log('Provider entries merged; backup retained. No credential saved.');
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await run();
