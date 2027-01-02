import { supportsThinkingBinding, type Model } from './config.ts';
import { object } from './observation.ts';

export class GatewayError extends Error {
  readonly status: number;
  readonly code: string;
  /** Seconds a client should wait before retrying (sent as retry-after). */
  readonly retryAfter: number | undefined;
  constructor(status: number, code: string, message: string, details: { retryAfter?: number } = {}) {
    super(message); this.status = status; this.code = code; this.retryAfter = details.retryAfter;
  }
}
export const THINKING_BETA = 'thinking-binding-controls-2026-08-01';
export type ThinkingPolicy = 'gateway_drop_block' | 'client' | 'none';
export interface ThinkingPlan {
  body: Record<string, unknown>;
  beta: string | undefined;
  policy: ThinkingPolicy;
  clientMode: string | null;
  recoveryEnabled: boolean;
}
const thinkingModes = ['adaptive', 'enabled', 'disabled', 'between_tools'];
export function thinkingMode(model: Model, body: Record<string, unknown>): string | null {
  if (model.protocol !== 'messages') return null;
  if (body.thinking === undefined) return 'omitted';
  const type = object(body.thinking).type;
  return typeof type === 'string' && thinkingModes.includes(type) ? type : 'other';
}
function withBeta(beta: string | undefined): string {
  const betas = beta?.split(',').map(value => value.trim()).filter(Boolean) ?? [];
  if (!betas.includes(THINKING_BETA)) betas.push(THINKING_BETA);
  return betas.join(',');
}
// Runs after prepare(), so explicit client policies are already validated for this deployment.
export function planThinking(model: Model, body: Record<string, unknown>, beta: string | undefined, recoveryEnabled: boolean): ThinkingPlan {
  const clientMode = thinkingMode(model, body);
  const thinking = object(body.thinking);
  if (thinking.block_binding !== undefined)
    return { body, beta: withBeta(beta), policy: 'client', clientMode, recoveryEnabled };
  if (!recoveryEnabled || !supportsThinkingBinding(model) || (clientMode !== 'omitted' && clientMode !== 'adaptive'))
    return { body, beta, policy: 'none', clientMode, recoveryEnabled };
  return {
    body: { ...body, thinking: { ...thinking, type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } } },
    beta: withBeta(beta), policy: 'gateway_drop_block', clientMode, recoveryEnabled,
  };
}
export function prepare(model: Model, value: unknown): Record<string, unknown> {
  const body = object(value);
  if (!Object.keys(body).length) throw new GatewayError(400, 'invalid_request', 'A JSON request object is required');
  if (body.stream !== undefined && typeof body.stream !== 'boolean')
    throw new GatewayError(400, 'invalid_request', 'stream must be a boolean');
  if (model.protocol === 'messages' && (!Array.isArray(body.messages) || body.messages.length === 0))
    throw new GatewayError(400, 'invalid_request', 'messages must be a nonempty array');
  if (model.protocol === 'responses' && body.input === undefined && body.previous_response_id === undefined)
    throw new GatewayError(400, 'invalid_request', 'input or previous_response_id is required');
  if (body.tools !== undefined && model.capabilities.tools === false)
    throw new GatewayError(400, 'unsupported_capability', 'This deployment does not support tools');
  const thinking = object(body.thinking);
  if ((body.reasoning !== undefined && object(body.reasoning).effort !== 'none' || (body.thinking !== undefined && thinking.type !== 'disabled')) && model.capabilities.reasoning === false)
    throw new GatewayError(400, 'unsupported_capability', 'This deployment does not support reasoning');
  if (hasImage(body) && model.capabilities.vision === false)
    throw new GatewayError(400, 'unsupported_capability', 'This deployment does not support image input');
  if (body.background === true) throw new GatewayError(400, 'unsupported_parameter', 'Background Responses are not supported in phase 1');
  if (body.conversation !== undefined) throw new GatewayError(400, 'unsupported_parameter', 'Responses conversation objects are not supported in phase 1');
  if (model.protocol === 'responses' && !model.stateful && (body.previous_response_id !== undefined || body.store === true))
    throw new GatewayError(400, 'unsupported_parameter', 'This deployment is configured stateless; send full history and store:false');
  if (thinking.block_binding !== undefined) {
    const behavior = object(thinking.block_binding).prefix_mismatch_behavior;
    if (!supportsThinkingBinding(model))
      throw new GatewayError(400, 'unsupported_parameter', 'Thinking binding controls are not supported for this deployment; set thinkingBinding to supported only after verifying it');
    if (!['error', 'drop_block'].includes(String(behavior)) || thinking.type !== 'adaptive')
      throw new GatewayError(400, 'invalid_request', 'Binding controls require adaptive thinking and error or drop_block');
  }
  // Native fields are preserved. Unknown upstream parameters are rejected by the native API.
  // Stateless Responses deployments: the upstream stores responses unless told not to.
  const store = model.protocol === 'responses' && !model.stateful && body.store === undefined ? { store: false } : {};
  return { ...body, ...store, model: model.deployment };
}
function hasImage(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasImage);
  const v = object(value);
  if (v.type === 'image' || v.type === 'input_image') return true;
  return Object.values(v).some(x => typeof x === 'object' && x !== null && hasImage(x));
}
export interface UpstreamErrorContext { policy: ThinkingPolicy; clientMode: string | null; recoveryEnabled: boolean; supported: boolean }
function bindingMismatchMessage(context: UpstreamErrorContext | undefined): string {
  const base = 'Signed thinking does not match the conversation prefix. The request was not retried.';
  if (!context) return `${base} Start a new conversation.`;
  if (context.policy !== 'none')
    return `${base} A ${context.policy === 'client' ? 'client' : 'Gateway'} binding policy was sent, but upstream still rejected the block: the deployment may not support thinking binding controls, or the anthropic-beta header did not reach it. Start a new conversation, or set this deployment's thinkingBinding to unsupported.`;
  if (!context.supported) return `${base} This deployment is not configured for thinking binding controls. Start a new conversation.`;
  if (!context.recoveryEnabled) return `${base} Claude thinking compatibility is off for this model; enable it in the Portal overview or start a new conversation.`;
  return `${base} Compatibility recovery only applies to adaptive or omitted thinking; this request used "${context.clientMode ?? 'unknown'}". Start a new conversation.`;
}
export function safeUpstreamError(value: unknown, status: number, context?: UpstreamErrorContext): { code: string; message: string } {
  const e = object(object(value).error);
  if (typeof e.message === 'string' && e.message.includes('The block is bound to a different conversation'))
    return { code: 'thinking_binding_mismatch', message: bindingMismatchMessage(context) };
  if (typeof e.message === 'string' && e.message.includes('block_binding') && e.message.includes('Extra inputs are not permitted'))
    return { code: 'thinking_binding_unsupported', message: 'Upstream rejected thinking binding controls (header missing, thinking off, or unsupported deployment). Turn off Claude thinking compatibility for this model or set its thinkingBinding to unsupported. The request was not retried.' };
  const knownCode = typeof e.code === 'string' && ['unsupported_parameter', 'unsupported_value', 'invalid_value', 'context_length_exceeded', 'model_not_found', 'DeploymentNotFound', 'content_filter'].includes(e.code) ? e.code : undefined;
  const root = typeof e.param === 'string' ? e.param.split('.')[0] : undefined;
  const parameter = root && ['reasoning', 'max_output_tokens', 'service_tier', 'model', 'input', 'tools', 'parallel_tool_calls', 'prompt_cache_key', 'prompt_cache_retention', 'store', 'include', 'metadata', 'temperature', 'top_p', 'truncation', 'previous_response_id', 'safety_identifier', 'stream'].includes(root) ? root : undefined;
  if (status === 400 && (knownCode || parameter))
    return { code: `${knownCode ? `upstream_${knownCode}` : 'upstream_invalid_parameter'}${parameter ? `_${parameter}` : ''}`, message: `Upstream rejected the request${knownCode ? ` (${knownCode})` : ''}${parameter ? `; parameter: ${parameter}` : ''}. No retry performed. Refer to the upstream request ID and the deployment's native parameter support.` };
  return {
    code: status === 401 ? 'upstream_authentication_failed' : status === 403 ? 'upstream_forbidden' : status === 429 ? 'upstream_rate_limited' : 'upstream_request_failed',
    message: `Upstream returned HTTP ${status}. No retry was performed. Use the upstream request ID for diagnosis.`,
  };
}
