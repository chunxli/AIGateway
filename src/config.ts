import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { join } from 'node:path';

const capability = z.boolean().nullable();
/** Native chat APIs, served locally and online. */
export const CHAT_PROTOCOLS = ['messages', 'responses'] as const;
/** Media APIs (images, speech, transcription, fal.ai video), served by the online Gateway. */
export const MEDIA_PROTOCOLS = ['images', 'speech', 'transcription', 'video'] as const;
export type ChatProtocol = (typeof CHAT_PROTOCOLS)[number];
export type MediaProtocol = (typeof MEDIA_PROTOCOLS)[number];
export const isChatProtocol = (p: string): p is ChatProtocol => (CHAT_PROTOCOLS as readonly string[]).includes(p);
/** The upstream path an endpoint must end with (or contain, for fal.ai) for its protocol. */
export function endpointMatchesProtocol(pathname: string, protocol: string): boolean {
  switch (protocol) {
    case 'images': return pathname.endsWith('/v1/images');
    case 'speech': return pathname.endsWith('/v1/audio/speech');
    // Foundry serves transcription deployments on the deployment-scoped path (the v1 path answers
    // DeploymentNotFound for them); the v1 form is accepted for other providers.
    case 'transcription': return pathname.endsWith('/v1/audio/transcriptions') || /\/openai\/deployments\/[^/]+\/audio\/transcriptions$/.test(pathname);
    case 'video': return pathname.startsWith('/providers/falai/');
    default: return pathname.endsWith(`/v1/${protocol}`);
  }
}
export const modelSchema = z.object({
  id: z.string().min(1),
  baseModel: z.string().min(1),
  version: z.string().nullable(),
  protocol: z.enum([...CHAT_PROTOCOLS, ...MEDIA_PROTOCOLS]),
  // fal.ai video: tier suffix after the mode route (e.g. "/pro" for LTX 2.5 Pro).
  routeSuffix: z.string().regex(/^(\/[a-z0-9.-]+)+$/).max(40).optional(),
  // Provider adapter id (src/adapters). Checked against the registered adapters at startup.
  provider: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).default('foundry'),
  resource: z.string().min(1),
  deployment: z.string().min(1),
  endpoint: z.url(),
  scope: z.string().default('https://ai.azure.com/.default'),
  capabilities: z.object({ tools: capability, vision: capability, reasoning: capability }),
  limits: z.object({ input: z.number().int().positive().nullable(), output: z.number().int().positive().nullable() }),
  stateful: z.boolean().default(false),
  verifiedThinkingBinding: z.boolean().default(false),
  // auto follows the documented preserved-thinking model list; override per deployment when verified otherwise.
  thinkingBinding: z.enum(['auto', 'supported', 'unsupported']).default('auto'),
  // Azure connection used for inference tokens; omitted means the default Gateway identity.
  connection: z.string().regex(/^[a-z0-9-]{1,40}$/).optional(),
}).strict();
export const configSchema = z.object({
  mode: z.enum(['mock', 'azure']).default('mock'),
  port: z.number().int().min(1).max(65535).default(4317),
  // Idle timeout: waiting for response headers, or for the next chunk of a response body.
  timeoutMs: z.number().int().positive().default(120000),
  // Hard cap on one attempt, so long agent streams are not cut off by the idle timeout.
  maxDurationMs: z.number().int().positive().default(30 * 60_000),
  tenantId: z.uuid().optional(),
  subscriptionId: z.uuid().optional(),
  // Azure mode may start with no models; they are added from the Portal's resource inventory.
  models: z.array(modelSchema),
}).strict().superRefine((c, ctx) => {
  if (c.mode === 'mock' && !c.models.length)
    ctx.addIssue({ code: 'custom', message: 'Mock mode needs at least one model' });
  if (new Set(c.models.map(m => m.id)).size !== c.models.length)
    ctx.addIssue({ code: 'custom', message: 'Duplicate platform model ID' });
  // Without a tenant, Azure mode starts empty; subscriptions are added in the Portal and models bind to them.
  if (c.mode === 'azure' && !c.tenantId && c.models.some(m => !m.connection || m.connection === 'default'))
    ctx.addIssue({ code: 'custom', message: 'Azure models without a Portal connection need an explicit tenantId' });
  if (c.mode === 'mock' && new Set(c.models.map(m => new URL(m.endpoint).origin)).size !== 1)
    ctx.addIssue({ code: 'custom', message: 'Local mock models must share one upstream origin' });
  for (const m of c.models) {
    const u = new URL(m.endpoint);
    if (u.username || u.password || u.search || u.hash)
      ctx.addIssue({ code: 'custom', message: 'Endpoint must not contain credentials, query, or fragment' });
    if (c.mode === 'mock' && (u.protocol !== 'http:' || u.hostname !== '127.0.0.1'))
      ctx.addIssue({ code: 'custom', message: 'Mock endpoints must use HTTP on 127.0.0.1' });
    if (c.mode === 'azure' && (u.protocol !== 'https:' || !isFoundryHost(u.hostname)))
      ctx.addIssue({ code: 'custom', message: 'Azure endpoints must use HTTPS on services.ai.azure.com or openai.azure.com' });
    if (!endpointMatchesProtocol(u.pathname, m.protocol))
      ctx.addIssue({ code: 'custom', message: 'Endpoint path must match its native protocol' });
  }
});
export type Model = z.infer<typeof modelSchema>;
/** Foundry (AI Services) and classic Azure OpenAI endpoint hosts. */
export const isFoundryHost = (host: string) => host.endsWith('.services.ai.azure.com') || host.endsWith('.openai.azure.com');
export type Config = z.infer<typeof configSchema>;
// Claude models whose thinking blocks are bound to the prompt prefix. The one list for the whole
// Gateway: thinking compatibility and the default capabilities of Portal-added models both use it.
const preservedThinkingModels = /^claude-(?:(?:opus|sonnet)-5-[56]|haiku-5-5|(?:fable|mythos)-5-[12])$/i;
export function isPreservedThinkingModel(baseModel: string): boolean { return preservedThinkingModels.test(baseModel); }
export function supportsThinkingBinding(model: Model): boolean {
  if (model.protocol !== 'messages' || model.capabilities.reasoning === false || model.thinkingBinding === 'unsupported') return false;
  return model.thinkingBinding === 'supported' || model.verifiedThinkingBinding || isPreservedThinkingModel(model.baseModel);
}
export async function loadConfig(path = process.env.GATEWAY_CONFIG ?? join('config', 'gateway.example.json')): Promise<Config> {
  return configSchema.parse(JSON.parse(await readFile(path, 'utf8')));
}
