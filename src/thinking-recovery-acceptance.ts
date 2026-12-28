// Paid, bounded check that the running Gateway's default drop_block policy recovers a changed prefix.
// At most two upstream requests per selected model; records metadata only (no text or signatures).
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig } from './config.ts';
import { localSecret } from './secrets.ts';
import { object } from './observation.ts';

if (process.env.ALLOW_REAL_UPSTREAM !== '1') throw new Error('Paid check: set ALLOW_REAL_UPSTREAM=1 explicitly');
const config = await loadConfig();
if (config.mode !== 'azure') throw new Error('Select an Azure local configuration explicitly');
const selected = (process.env.THINKING_MODELS ?? 'claude-sonnet-5-5').split(',').map(s => s.trim()).filter(Boolean);
const unknown = selected.filter(id => !config.models.some(m => m.id === id && m.protocol === 'messages'));
if (unknown.length) throw new Error(`Not configured Messages models: ${unknown.join(', ')}`);
const base = `http://127.0.0.1:${config.port}`;
const secret = await localSecret();
const headers = { authorization: `Bearer ${secret}`, 'content-type': 'application/json' };

async function call(body: Record<string, unknown>) {
  const response = await fetch(`${base}/v1/messages`, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(300000) });
  const value: unknown = await response.json().catch(() => ({}));
  return { status: response.status, requestId: response.headers.get('x-gateway-request-id'), value: object(value) };
}
async function ledgerThinking(requestId: string | null) {
  if (!requestId) return null;
  const response = await fetch(`${base}/portal/api/requests`, { headers: { authorization: `Bearer ${secret}` } });
  if (!response.ok) return null;
  const rows = object(await response.json()).data;
  return Array.isArray(rows) ? object(rows.map(object).find(r => r.request_id === requestId)).thinking ?? null : null;
}

const question = { role: 'user', content: 'How many positive integers n <= 3000 make n^2 + n + 41 divisible by 43 or 47? Reason carefully, then give only the final count.' };
const common = { max_tokens: 8192, thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'high' } };
const evidence: Record<string, unknown>[] = [];
for (const model of selected) {
  const first = await call({ ...common, model, system: 'You are a careful number theory assistant.', messages: [question] });
  const content = Array.isArray(first.value.content) ? first.value.content : [];
  const signed = content.map(object).filter(b => b.type === 'thinking' && typeof b.signature === 'string').length;
  const record: Record<string, unknown> = { model, first: { status: first.status, requestId: first.requestId, signedThinkingBlocks: signed, ledger: await ledgerThinking(first.requestId) } };
  if (first.status === 200 && signed > 0) {
    // Changing system after the thinking was produced is exactly the prefix mismatch clients cause.
    const second = await call({ ...common, model, system: 'You are a careful number theory assistant. Be brief.', messages: [question, { role: 'assistant', content }, { role: 'user', content: 'Double-check the count once.' }] });
    const transformations = Array.isArray(second.value.input_transformations) ? second.value.input_transformations.map(object) : [];
    record.second = {
      status: second.status, requestId: second.requestId,
      errorType: object(second.value.error).type ?? null,
      droppedPrefixMismatch: transformations.filter(t => t.type === 'thinking_dropped' && t.reason === 'prefix_binding_mismatch').length,
      ledger: await ledgerThinking(second.requestId),
    };
  } else record.stopped = 'No signed thinking block was returned; the changed-prefix request was not sent.';
  evidence.push(record);
  console.log(JSON.stringify(record));
}
await mkdir('.local', { recursive: true });
await writeFile(join('.local', 'thinking-recovery-evidence.json'), JSON.stringify({ at: new Date().toISOString(), evidence }, null, 2), { mode: 0o600 });
const passed = evidence.every(e => object(e.second).status === 200 && Number(object(e.second).droppedPrefixMismatch) > 0);
if (!passed) process.exitCode = 2;
