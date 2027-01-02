import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config, MediaProtocol, Model } from './config.ts';
import type { AdapterRegistry } from './adapters/index.ts';
import type { Attempt } from './db/ledger.ts';
import type { Usage } from './observation.ts';
import { object } from './observation.ts';
import { GatewayError, safeUpstreamError } from './providers.ts';
import { readBounded } from './http-read.ts';
import type { UsagePolicy } from './usage-policy.ts';

/** What the media routes need from the Gateway. */
export interface MediaContext {
  app: FastifyInstance;
  config: Config;
  adapters: AdapterRegistry;
  callerOf(request: FastifyRequest): string;
  policy?: UsagePolicy;
  persist(attempt: Attempt): void;
  timeoutMs: number;
  maxDurationMs: number;
}

/** Media routes served online (added to the online route allow-list). */
export const MEDIA_ROUTES = [
  'POST /v1/images/generations', 'POST /v1/images/edits', 'POST /v1/audio/speech', 'POST /v1/audio/transcriptions',
] as const;

const MB = 1024 * 1024;
/** Uploads for edits and transcriptions (OpenAI allows 25 MB audio files). */
const MULTIPART_LIMIT = 26 * MB;
/** Image responses carry base64 images; buffered to read their usage. */
const JSON_RESPONSE_LIMIT = 64 * MB;
/** Image and video work can take minutes before the first byte. */
const MEDIA_IDLE_MS = 5 * 60_000;

interface Spec { protocol: MediaProtocol; op: string; request: 'json' | 'multipart'; response: 'text' | 'binary' }

const emptyUsage = (): Usage => ({ input: null, output: null, cachedInput: null, cacheCreation: null, reasoning: null });
/** Token usage reported by image and transcription responses (Responses-style or Chat-style names). */
export function mediaUsage(body: unknown): Usage {
  const u = object(object(body).usage);
  const n = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
  return { input: n(u.input_tokens) ?? n(u.prompt_tokens), output: n(u.output_tokens) ?? n(u.completion_tokens), cachedInput: n(object(u.input_tokens_details).cached_tokens), cacheCreation: null, reasoning: null };
}
const safeId = (v: string | null) => v && /^[A-Za-z0-9._:-]{1,128}$/.test(v) ? v : null;

export function registerMediaRoutes(ctx: MediaContext): void {
  const { app } = ctx;
  // Raw multipart bodies: parsed into FormData per request so the model field can be rewritten.
  app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer', bodyLimit: MULTIPART_LIMIT }, (_request, body, done) => done(null, body));

  const routes: [string, Spec][] = [
    ['/v1/images/generations', { protocol: 'images', op: '/generations', request: 'json', response: 'text' }],
    ['/v1/images/edits', { protocol: 'images', op: '/edits', request: 'multipart', response: 'text' }],
    ['/v1/audio/speech', { protocol: 'speech', op: '', request: 'json', response: 'binary' }],
    ['/v1/audio/transcriptions', { protocol: 'transcription', op: '', request: 'multipart', response: 'text' }],
  ];
  for (const [path, spec] of routes)
    app.post(path, { bodyLimit: spec.request === 'multipart' ? MULTIPART_LIMIT : 8 * MB }, (request, reply) => forward(ctx, request, reply, spec));
}

async function readForm(request: FastifyRequest): Promise<FormData> {
  const type = request.headers['content-type'];
  if (!Buffer.isBuffer(request.body) || typeof type !== 'string' || !type.startsWith('multipart/form-data'))
    throw new GatewayError(400, 'invalid_request', 'Send the request as multipart/form-data');
  try { return await new Request('http://gateway.invalid/', { method: 'POST', headers: { 'content-type': type }, body: new Uint8Array(request.body) }).formData(); }
  catch { throw new GatewayError(400, 'invalid_request', 'The multipart body could not be read'); }
}

/**
 * One media attempt: resolve the model and its API, admit the caller, send the request with the
 * model's credentials (the client's model ID replaced by the deployment name), and return the
 * upstream answer: JSON or text buffered (to read its usage), audio streamed as it arrives.
 */
async function forward(ctx: MediaContext, request: FastifyRequest, reply: FastifyReply, spec: Spec) {
  const caller = ctx.callerOf(request);
  let json: Record<string, unknown> | undefined;
  let form: FormData | undefined;
  if (spec.request === 'json') {
    json = object(request.body);
    if (!Object.keys(json).length) throw new GatewayError(400, 'invalid_request', 'A JSON request object is required');
  } else form = await readForm(request);
  const id = json ? json.model : form!.get('model');
  const model = ctx.config.models.find(m => m.id === id);
  if (!model) throw new GatewayError(400, 'unknown_model', 'Choose a configured platform model ID');
  if (model.protocol !== spec.protocol) throw new GatewayError(400, 'unsupported_protocol', 'Model does not support this API');
  await ctx.policy?.admit(caller, model);

  const requestId = randomUUID(), attemptId = randomUUID(), start = performance.now();
  const controller = new AbortController();
  const idle = setTimeout(() => controller.abort('timeout'), Math.max(ctx.timeoutMs, MEDIA_IDLE_MS));
  const deadline = setTimeout(() => controller.abort('timeout'), Math.max(ctx.maxDurationMs, ctx.timeoutMs));
  const touch = () => { idle.refresh(); };
  const disconnect = () => { if (!reply.raw.writableEnded) controller.abort('cancelled'); };
  reply.raw.on('close', disconnect);
  const signal = controller.signal;
  let status = 'failed', errorCode: string | null = null, httpStatus: number | null = null, ttfb: number | null = null;
  let usage = emptyUsage(), upstreamRequestId: string | null = null;
  try {
    const target = await ctx.adapters.get(model).target(model, { protocol: spec.protocol, stream: false, clientHeaders: request.headers, signal });
    const headers: Record<string, string> = {};
    if (target.headers.authorization) headers.authorization = target.headers.authorization;
    let body: string | FormData;
    if (json) { body = JSON.stringify({ ...json, model: model.deployment }); headers['content-type'] = 'application/json'; }
    else { form!.set('model', model.deployment); body = form!; } // fetch writes the multipart boundary
    const upstream = await fetch(`${target.url}${spec.op}`, { method: 'POST', headers, body, signal, redirect: 'error' });
    httpStatus = upstream.status;
    upstreamRequestId = safeId(upstream.headers.get('apim-request-id') ?? upstream.headers.get('x-request-id'));
    reply.header('x-gateway-request-id', requestId).header('x-gateway-attempt-id', attemptId);
    if (!upstream.ok) {
      let value: unknown = null;
      try { value = JSON.parse(await readBounded(upstream, MB)); } catch (e) { if (signal.aborted) throw e; }
      const error = safeUpstreamError(value, upstream.status);
      errorCode = error.code;
      const retryAfter = upstream.headers.get('retry-after');
      if (retryAfter && /^\d{1,8}$/.test(retryAfter)) reply.header('retry-after', retryAfter);
      return reply.code(upstream.status).send({ error: { type: error.code, message: error.message } });
    }
    const type = upstream.headers.get('content-type') ?? (spec.response === 'binary' ? 'application/octet-stream' : 'application/json');
    if (spec.response === 'text') {
      const text = await readBounded(upstream, JSON_RESPONSE_LIMIT, () => { ttfb ??= performance.now() - start; touch(); });
      if (type.includes('json')) { try { usage = mediaUsage(JSON.parse(text)); } catch { /* text formats carry no usage */ } }
      status = 'success';
      return reply.code(upstream.status).type(type).send(text);
    }
    if (!upstream.body) throw new GatewayError(502, 'empty_upstream_body', 'Upstream returned an empty body');
    // Audio: forwarded as it arrives, with backpressure.
    reply.hijack();
    const outgoing: Record<string, string | string[] | number> = {};
    for (const [name, value] of Object.entries(reply.getHeaders())) if (value !== undefined) outgoing[name] = value;
    reply.raw.writeHead(upstream.status, { ...outgoing, 'content-type': type, 'cache-control': 'no-store' });
    const reader = upstream.body.getReader();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        ttfb ??= performance.now() - start;
        touch();
        if (!reply.raw.write(value)) { await once(reply.raw, 'drain', { signal }); touch(); }
      }
      status = 'success';
      reply.raw.end();
    } finally { try { await reader.cancel(); } finally { reader.releaseLock(); } }
  } catch (e) {
    if (signal.aborted) { status = signal.reason === 'timeout' ? 'timeout' : 'cancelled'; errorCode = status; }
    else errorCode = e instanceof GatewayError ? e.code : 'upstream_connection_failed';
    controller.abort(errorCode);
    if (reply.raw.headersSent) reply.raw.destroy();
    else if (!reply.raw.destroyed) {
      const code = signal.reason === 'timeout' ? 504 : e instanceof GatewayError ? e.status : 502;
      return reply.code(code).send({ error: { type: errorCode, message: e instanceof GatewayError ? e.message : 'Upstream connection failed; no retry performed' } });
    }
  } finally {
    clearTimeout(idle); clearTimeout(deadline);
    reply.raw.off('close', disconnect);
    ctx.persist(mediaAttempt({ caller, model, requestId, attemptId, start, status, errorCode, httpStatus, ttfb, usage, upstreamRequestId }));
  }
}

export function mediaAttempt(a: { caller: string; model: Model; requestId: string; attemptId: string; start: number; status: string; errorCode: string | null; httpStatus: number | null; ttfb: number | null; usage: Usage; upstreamRequestId: string | null }): Attempt {
  const known = a.usage.input !== null && a.usage.output !== null;
  return {
    createdAt: new Date().toISOString(), requestId: a.requestId, attemptId: a.attemptId, caller: a.caller, model: a.model,
    status: a.status, httpStatus: a.httpStatus, errorCode: a.errorCode, upstreamRequestId: a.upstreamRequestId,
    ttfbMs: a.ttfb, firstContentMs: a.ttfb, durationMs: performance.now() - a.start,
    completeness: known ? (a.status === 'success' ? 'complete' : 'partial') : 'unknown', usage: a.usage, purpose: 'inference',
    thinking: null, lastContentMs: null, streamStats: null, upstreamMeta: null,
  };
}
