import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { CHAT_PROTOCOLS, MEDIA_PROTOCOLS, configSchema, isChatProtocol, isPreservedThinkingModel, modelSchema, type Config, type Model } from './config.ts';
import { falRoute } from './fal-models.ts';
import { GatewayError } from './providers.ts';
import { SerialQueue, writeFileAtomic } from './atomic-file.ts';
import type { InventoryService } from './inventory.ts';

const fileSchema = z.object({ models: z.array(modelSchema) }).strict();

/** Entra scope of classic Azure OpenAI endpoints (openai.azure.com). */
export const AZURE_OPENAI_SCOPE = 'https://cognitiveservices.azure.com/.default';

/** Optional choices when adding a discovered deployment as a Gateway model. */
export const deploymentModelInput = z.object({
  accountId: z.string(), deployment: z.string(),
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/).optional(),
  protocol: z.enum([...CHAT_PROTOCOLS, ...MEDIA_PROTOCOLS]).optional(),
  limits: z.object({ input: z.number().int().positive().nullable(), output: z.number().int().positive().nullable() }).strict().optional(),
  capabilities: z.object({ tools: z.boolean().nullable(), vision: z.boolean().nullable(), reasoning: z.boolean().nullable() }).strict().optional(),
}).strict();

/**
 * Builds a Gateway model from a deployment in the latest inventory: endpoint from the account's
 * custom subdomain, protocol from the model format, capability defaults, and the account's
 * connection. Used by the local registry and by the online Portal.
 */
export function deriveModel(inventory: Pick<InventoryService, 'account'>, p: z.infer<typeof deploymentModelInput>, takenIds: readonly string[]): Model {
  const account = inventory.account(p.accountId);
  const d = (account.deployments ?? []).find(x => x.name === p.deployment);
  if (!d) throw new GatewayError(404, 'deployment_not_found', 'This deployment is not in the latest inventory. Sync first.');
  if (d.configured.length) throw new GatewayError(409, 'deployment_already_added', `This deployment is already served as ${d.configured.join(', ')}.`);
  if (!account.subdomain) throw new GatewayError(400, 'no_endpoint', 'The account has no custom subdomain, so a Foundry endpoint cannot be derived.');
  const baseModel = d.model ?? d.name;
  // The deployment's own capabilities name its API; chat models fall back to the model format.
  const caps = d.capabilities ?? {};
  const has = (k: string) => caps[k] === 'true';
  const protocol: Model['protocol'] | undefined = p.protocol
    ?? (/fal\.ai/i.test(d.format ?? '') || has('videoGenerations') ? 'video'
      : has('imageGenerations') || has('imageEdits') ? 'images'
      : has('audioSpeech') ? 'speech'
      : has('audioTranscriptions') ? 'transcription'
      : /^claude-/i.test(baseModel) || /anthropic/i.test(d.format ?? '') ? 'messages' : d.format === 'OpenAI' ? 'responses' : undefined);
  if (!protocol) throw new GatewayError(400, 'protocol_required', 'Cannot infer the API for this model format; choose messages or responses.');
  const id = p.id ?? d.name;
  if (takenIds.includes(id)) throw new GatewayError(409, 'model_id_exists', `Platform model ID "${id}" is already used; choose another.`);
  // Classic Azure OpenAI accounts (kind OpenAI) are served on openai.azure.com, with the Azure OpenAI
  // token scope, and only speak the OpenAI APIs.
  const classic = account.kind === 'OpenAI';
  if (classic && (protocol === 'messages' || protocol === 'video')) throw new GatewayError(400, 'protocol_unsupported', `Classic Azure OpenAI accounts do not serve the ${protocol === 'messages' ? 'Messages' : 'fal.ai video'} API.`);
  const fal = protocol === 'video' ? falRoute(baseModel) : undefined;
  if (protocol === 'video' && !fal) throw new GatewayError(400, 'unknown_fal_model', `No Foundry route is known for the fal.ai model "${baseModel}"; add it to src/fal-models.ts.`);
  const host = classic ? `https://${account.subdomain}.openai.azure.com` : `https://${account.subdomain}.services.ai.azure.com`;
  const path = { messages: '/anthropic/v1/messages', responses: '/openai/v1/responses', images: '/openai/v1/images', speech: '/openai/v1/audio/speech', transcription: `/openai/deployments/${encodeURIComponent(d.name)}/audio/transcriptions`, video: `/providers/falai/v1/${fal?.root}` }[protocol];
  const chat = isChatProtocol(protocol);
  return modelSchema.parse({
    id, baseModel, version: d.version, protocol, resource: account.name, deployment: d.name,
    endpoint: `${host}${path}`,
    ...(fal?.suffix ? { routeSuffix: fal.suffix } : {}),
    // fal.ai routes take Cognitive Services tokens, like classic Azure OpenAI.
    ...(classic || protocol === 'video' ? { scope: AZURE_OPENAI_SCOPE } : {}),
    capabilities: p.capabilities ?? (chat
      ? { tools: true, vision: null, reasoning: protocol === 'messages' && isPreservedThinkingModel(baseModel) ? true : null }
      : { tools: false, vision: null, reasoning: false }),
    limits: p.limits ?? { input: null, output: null }, stateful: false,
    ...(account.connectionId !== 'default' ? { connection: account.connectionId } : {}),
  });
}

/**
 * Models added from the Portal. They live in a separate local file and are merged into the running
 * configuration, so the hand-written config is never rewritten. Removing only affects these models.
 */
export class ModelRegistry {
  private readonly config: Config;
  private readonly path: string;
  private added: Model[] = [];
  private readonly serial = new SerialQueue();
  constructor(config: Config, path: string) { this.config = config; this.path = path; }

  /** Loads the overlay and merges it into config.models; invalid or clashing entries stop startup. */
  static async load(config: Config, path: string): Promise<ModelRegistry> {
    const r = new ModelRegistry(config, path);
    try { r.added = fileSchema.parse(JSON.parse(await readFile(path, 'utf8'))).models; }
    catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e; }
    configSchema.parse({ ...config, models: [...config.models, ...r.added] });
    config.models.push(...r.added);
    return r;
  }
  ids(): string[] { return this.added.map(m => m.id); }
  isAdded(id: string): boolean { return this.added.some(m => m.id === id); }
  usesConnection(connectionId: string): boolean { return this.config.models.some(m => m.connection === connectionId); }

  /** Builds a model from a discovered deployment; the caller may override id, protocol, limits and capabilities. */
  addFromInventory(inventory: InventoryService, value: unknown): Promise<Model> { return this.serial.run(() => this.addFromInventoryNow(inventory, value)); }
  private async addFromInventoryNow(inventory: InventoryService, value: unknown): Promise<Model> {
    const input = deploymentModelInput.safeParse(value);
    if (!input.success) throw new GatewayError(400, 'invalid_model', 'Provide accountId and deployment; id may use letters, digits, . _ -; limits must be positive whole numbers or null.');
    const model = deriveModel(inventory, input.data, this.config.models.map(m => m.id));
    if (!isChatProtocol(model.protocol)) throw new GatewayError(400, 'media_online_only', 'Image, audio and video models are served by the online Gateway only.');
    const parsed = configSchema.safeParse({ ...this.config, models: [...this.config.models, model] });
    if (!parsed.success) throw new GatewayError(400, 'invalid_model', 'The derived model does not satisfy the Gateway configuration rules.');
    await this.save([...this.added, model]);
    this.config.models.push(model);
    inventory.refreshMatches();
    return model;
  }

  remove(id: string, inventory?: InventoryService): Promise<void> { return this.serial.run(() => this.removeNow(id, inventory)); }
  private async removeNow(id: string, inventory?: InventoryService): Promise<void> {
    if (!this.isAdded(id)) throw new GatewayError(400, 'model_not_removable', 'Only models added from the Portal can be removed here; edit the configuration file for others.');
    await this.save(this.added.filter(m => m.id !== id));
    const index = this.config.models.findIndex(m => m.id === id);
    if (index >= 0) this.config.models.splice(index, 1);
    inventory?.refreshMatches();
  }

  private async save(next: Model[]): Promise<void> {
    try { await writeFileAtomic(this.path, JSON.stringify({ models: next }, null, 2)); }
    catch { throw new GatewayError(503, 'model_persistence_failed', 'Could not save added models; nothing was changed.'); }
    this.added = next;
  }
}
