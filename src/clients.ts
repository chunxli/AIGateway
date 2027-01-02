import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isChatProtocol, loadConfig, type Config } from './config.ts';

export function clientConfigs(config: Config) {
  const unsupportedEffort: string[] = [];
  const base = `http://127.0.0.1:${config.port}`;
  // Coding clients use the chat APIs only; media models (images, audio, video) are not listed.
  const chat = config.models.filter(m => isChatProtocol(m.protocol));
  const known = chat.filter(m => m.capabilities.tools === true && m.limits.input !== null && m.limits.output !== null);
  const credentialCommand = `"${process.execPath}" "${resolve('dist', 'src', 'credential.js')}"`;
  return {
    warnings: chat.filter(m => !known.includes(m)).map(m => `${m.id}: tools/limits need confirmation; omitted rather than inventing capabilities`),
    vscode: [{
      name: 'AI Gateway', vendor: 'customendpoint', apiKey: '${input:aiGatewayLocalKey}',
      models: known.map(m => ({
        id: m.id, name: m.id, url: `${base}/v1/${m.protocol}`, apiType: m.protocol,
        toolCalling: true, vision: m.capabilities.vision === true, thinking: m.capabilities.reasoning === true,
        maxInputTokens: m.limits.input, maxOutputTokens: m.limits.output,
        statefulResponses: m.stateful,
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
async function run(): Promise<void> {
  const config = await loadConfig();
  const generated = clientConfigs(config);
  const args = process.argv.slice(2);
  if (!args.length) { console.log(JSON.stringify(generated, null, 2)); return; }
  const [kind, path, confirmation] = args;
  if ((kind !== 'vscode' && kind !== 'cli') || !path || (confirmation && confirmation !== '--confirm'))
    throw new Error('Usage: npm run clients -- vscode|cli <existing-file> [--confirm]. Preview first; JSONC edits are not supported.');
  // Same merge, backup and atomic write as the Portal's one-click setup.
  const { planClient, applyClient } = await import('./client-sync.ts');
  const target = { kind, label: kind, path: resolve(path) } as const;
  const plan = await planClient(target, config);
  if (plan.status !== 'ok') throw new Error(plan.error ?? 'The client file cannot be updated automatically.');
  if (!confirmation) {
    console.log(`Preview only; no credentials are printed. Changes: ${JSON.stringify({ add: plan.changes.add, update: plan.changes.update, remove: plan.changes.remove, omitted: plan.changes.omitted })}`);
    return;
  }
  const { backup } = await applyClient(target, config, plan.hash);
  console.log(`Provider entries merged${backup ? `; backup at ${backup}` : ''}. No credential saved.`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await run();
