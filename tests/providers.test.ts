import { expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { planThinking, prepare, THINKING_BETA, safeUpstreamError } from '../src/providers.ts';
import { clientConfigs, mergeClient } from '../src/clients.ts';

it('preserves system, signed thinking, tool IDs and results across native turns', async () => {
  const config = await loadConfig();
  const model = { ...config.models[0]!, deployment: 'azure-deployment', capabilities: { tools: true, vision: true, reasoning: true } };
  const body = { model: model.id, system: [{ type: 'text', text: 'fixed system' }], max_tokens: 12, messages: [
    { role: 'user', content: 'read' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'opaque', signature: 'signed-original' }, { type: 'tool_use', id: 'call-1', name: 'read', input: { path: 'fixture' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'file content' }] },
  ] };
  expect(prepare(model, body)).toEqual({ ...body, model: 'azure-deployment' });
});
it('applies one binding-control eligibility rule to client and Gateway policies', async () => {
  const m = { ...(await loadConfig()).models[0]!, capabilities: { tools: true, vision: true, reasoning: true } };
  const body = { messages: [{ role: 'user', content: 'x' }], thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } } };
  expect(() => prepare(m, body)).toThrow('not supported');
  for (const supported of [{ ...m, verifiedThinkingBinding: true }, { ...m, thinkingBinding: 'supported' as const }, { ...m, baseModel: 'claude-sonnet-5-6' }]) {
    expect(prepare(supported, body)).toEqual({ ...body, model: m.deployment });
    // A client policy without the beta header gets it added, because the API ignores the field otherwise.
    expect(planThinking(supported, body, undefined, false)).toMatchObject({ policy: 'client', beta: THINKING_BETA });
  }
  expect(() => prepare({ ...m, baseModel: 'claude-opus-5-5', thinkingBinding: 'unsupported' }, body)).toThrow('not supported');
  expect(() => prepare({ ...m, verifiedThinkingBinding: true }, { ...body, thinking: { ...body.thinking, type: 'disabled' } })).toThrow('adaptive');
});
it('adds recovery only for eligible Claude requests without changing explicit policies or histories', async () => {
  const m = { ...(await loadConfig()).models[0]!, baseModel: 'claude-opus-5-5', capabilities: { tools: true, vision: true, reasoning: true } };
  const messages = [{ role: 'assistant', content: [{ type: 'thinking', signature: 'opaque' }, { type: 'tool_use', id: 'tool1' }] }];
  const body = { messages, tools: [{ name: 'read' }] };
  expect(planThinking(m, body, 'other-beta', true)).toEqual({
    body: { ...body, thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } } },
    beta: `other-beta,${THINKING_BETA}`, policy: 'gateway_drop_block', clientMode: 'omitted', recoveryEnabled: true,
  });
  const adaptive = { ...body, thinking: { type: 'adaptive', display: 'summarized' } };
  expect(planThinking(m, adaptive, THINKING_BETA, true).body.thinking).toEqual({ type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'drop_block' } });
  for (const [thinking, mode] of [[{ type: 'disabled' }, 'disabled'], [{ type: 'enabled', budget_tokens: 1000 }, 'enabled'], [{ type: 'between_tools' }, 'between_tools']] as const) {
    const explicit = { ...body, thinking };
    expect(planThinking(m, explicit, undefined, true)).toEqual({ body: explicit, beta: undefined, policy: 'none', clientMode: mode, recoveryEnabled: true });
  }
  const clientPolicy = { ...body, thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'error' } } };
  expect(planThinking(m, clientPolicy, undefined, true)).toMatchObject({ body: clientPolicy, policy: 'client' });
  expect(planThinking(m, body, undefined, false)).toMatchObject({ body, beta: undefined, policy: 'none' });
  expect(planThinking({ ...m, baseModel: 'other' }, body, undefined, true)).toMatchObject({ body, policy: 'none' });
  expect(planThinking({ ...m, baseModel: 'claude-opus-5-6' }, body, undefined, true).policy).toBe('gateway_drop_block');
});
it('explains binding failures according to the policy that was sent', () => {
  const value = { error: { message: 'messages.1.content.0: Invalid signature. The block is bound to a different conversation. private-secret' } };
  const context = { policy: 'none' as const, clientMode: 'adaptive', recoveryEnabled: false, supported: true };
  expect(safeUpstreamError(value, 400, context).message).toContain('enable it in the Portal');
  expect(safeUpstreamError(value, 400, { ...context, recoveryEnabled: true, clientMode: 'enabled' }).message).toContain('"enabled"');
  expect(safeUpstreamError(value, 400, { ...context, policy: 'gateway_drop_block' }).message).toContain('still rejected');
  expect(safeUpstreamError(value, 400, { ...context, supported: false }).message).toContain('not configured');
  for (const c of [context, undefined]) expect(safeUpstreamError(value, 400, c).message).not.toContain('private-secret');
  expect(safeUpstreamError({ error: { message: 'thinking.block_binding: Extra inputs are not permitted' } }, 400).code).toBe('thinking_binding_unsupported');
});
it('rejects unsupported capabilities and stateful requests explicitly', async () => {
  const config = await loadConfig();
  expect(() => prepare(config.models[0]!, { messages: [{}], thinking: { type: 'adaptive' } })).toThrow('reasoning');
  expect(() => prepare(config.models[1]!, { previous_response_id: 'r' })).toThrow('stateless');
  expect(() => prepare(config.models[0]!, { messages: [{ content: [{ type: 'image', source: {} }] }] })).toThrow('image');
});
it('generates distinct client protocols and merges without overwriting providers', async () => {
  const g = clientConfigs(await loadConfig());
  expect(g.vscode[0]!.models.map(m => m.apiType)).toEqual(['messages', 'responses']);
  expect(g.cli.providers.find(p => p.type === 'openai')?.wireApi).toBe('responses');
  const other = { name: 'existing', apiKey: 'do-not-overwrite' };
  expect(mergeClient('vscode', [other], g)).toEqual([other, ...g.vscode]);
  expect(() => mergeClient('vscode', g.vscode, g)).toThrow('already');
  const merged = mergeClient('cli', { providers: [other], models: [], custom: 1 }, g);
  expect(merged).toMatchObject({ custom: 1, providers: [other, ...g.cli.providers] });
});
it('accepts explicit reasoning:none and sanitizes unsupported native parameters', async () => {
  const m = { ...(await loadConfig()).models[1]!, capabilities: { tools: true, vision: false, reasoning: false } };
  expect(prepare(m, { input: 'x', reasoning: { effort: 'none' } }).reasoning).toEqual({ effort: 'none' });
  expect(() => prepare(m, { input: 'x', reasoning: { effort: 'low' } })).toThrow('reasoning');
  const error = safeUpstreamError({ error: { code: 'unsupported_value', param: 'reasoning.effort', message: 'private-conversation-token' } }, 400);
  expect(error.code).toBe('upstream_unsupported_value_reasoning');
  expect(error.message).not.toContain('private-conversation-token');
});

it('lets Azure mode start without models but still requires models in mock mode', async () => {
  const { configSchema } = await import('../src/config.ts');
  const azure = configSchema.parse({ mode: 'azure', tenantId: '11111111-1111-4111-8111-111111111111', subscriptionId: '22222222-2222-4222-8222-222222222222', models: [] });
  expect(azure.models).toEqual([]);
  expect(() => configSchema.parse({ mode: 'mock', models: [] })).toThrow('at least one model');
});
