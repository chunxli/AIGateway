import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config, MediaProtocol, Model } from './config.ts';
import type { AdapterRegistry } from './adapters/index.ts';
import type { Attempt, Database } from './db/ledger.ts';
import { FAL_MODES, falRoute, type FalMode } from './fal-models.ts';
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
  /** fal.ai video job ownership (video routes are registered only with a database). */
  db?: Database;
}

/** Media routes served online (added to the online route allow-list). */
export const MEDIA_ROUTES = [
  'POST /v1/images/generations', 'POST /v1/images/edits', 'POST /v1/audio/speech', 'POST /v1/audio/transcriptions',
  'POST /v1/video/generations/:mode', 'GET /v1/video/generations/:id', 'GET /v1/video/generations/:id/content',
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
/** API version for Foundry's deployment-scoped OpenAI paths (used for transcription). */
export const DEPLOYMENT_API_VERSION = '2025-04-01-preview';
/** The upstream URL: deployment-scoped paths take an api-version; v1 paths do not. */
export function mediaUrl(endpoint: string, op: string): string {
  const url = `${endpoint}${op}`;
  return /\/openai\/deployments\//.test(endpoint) ? `${url}?api-version=${DEPLOYMENT_API_VERSION}` : url;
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
  if (ctx.db) registerVideoRoutes(ctx, ctx.db);
}

/** Calls a fal.ai route of a video model with its credentials; JSON in, JSON out (bounded). */
async function falCall(ctx: MediaContext, model: Model, request: FastifyRequest, path: string, init: { method: 'GET' | 'POST'; body?: Record<string, unknown> }, signal: AbortSignal) {
  const target = await ctx.adapters.get(model).target(model, { protocol: 'video', stream: false, clientHeaders: request.headers, signal });
  const headers: Record<string, string> = { accept: 'application/json' };
  if (target.headers.authorization) headers.authorization = target.headers.authorization;
  if (init.body) headers['content-type'] = 'application/json';
  const upstream = await fetch(`${target.url}${path}`, { method: init.method, headers, ...(init.body ? { body: JSON.stringify(init.body) } : {}), signal, redirect: 'error' });
  let value: unknown = null;
  try { value = JSON.parse(await readBounded(upstream, MB)); } catch (e) { if (signal.aborted) throw e; }
  if (!upstream.ok) {
    const error = safeUpstreamError(value, upstream.status);
    throw new GatewayError(upstream.status >= 500 ? 502 : upstream.status, error.code, error.message);
  }
  return { value: object(value), status: upstream.status, target };
}

/**
 * fal.ai video generation (asynchronous): submit a job, poll its status, download the result.
 * Jobs belong to the caller that submitted them; anyone else gets 404. The temporary result URL is
 * never returned: the Gateway downloads and streams the video, sending the model's credentials only
 * to the Foundry origin itself.
 */
function registerVideoRoutes(ctx: MediaContext, db: Database): void {
  const { app } = ctx;
  const jobModel = async (request: FastifyRequest) => {
    const id = String((request.params as { id?: unknown }).id ?? '');
    if (!/^[A-Za-z0-9._:-]{1,200}$/.test(id)) throw new GatewayError(404, 'job_not_found', 'Unknown video job');
    const caller = ctx.callerOf(request);
    const row = (await db.query('SELECT model_id FROM video_jobs WHERE request_id = $1 AND caller = $2', [id, caller])).rows[0];
    const model = row ? ctx.config.models.find(m => m.id === row.model_id && m.protocol === 'video') : undefined;
    if (!model) throw new GatewayError(404, 'job_not_found', 'Unknown video job');
    return { id, model };
  };
  const timeout = () => AbortSignal.timeout(Math.max(ctx.timeoutMs, MEDIA_IDLE_MS));

  app.post('/v1/video/generations/:mode', async (request, reply) => {
    const caller = ctx.callerOf(request);
    const mode = String((request.params as { mode?: unknown }).mode) as FalMode;
    const json = object(request.body);
    const model = ctx.config.models.find(m => m.id === json.model);
    if (!model) throw new GatewayError(400, 'unknown_model', 'Choose a configured platform model ID');
    if (model.protocol !== 'video') throw new GatewayError(400, 'unsupported_protocol', 'Model does not support this API');
    const modes = falRoute(model.baseModel)?.modes ?? FAL_MODES;
    if (!modes.includes(mode)) throw new GatewayError(400, 'unsupported_mode', `This model supports: ${modes.join(', ')}`);
    await ctx.policy?.admit(caller, model);
    const requestId = randomUUID(), attemptId = randomUUID(), start = performance.now();
    let status = 'failed', errorCode: string | null = null, httpStatus: number | null = null, jobId: string | null = null;
    try {
      const r = await falCall(ctx, model, request, `/${mode}${model.routeSuffix ?? ''}`, { method: 'POST', body: { ...json, model: model.deployment } }, timeout());
      httpStatus = r.status;
      jobId = typeof r.value.request_id === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(r.value.request_id) ? r.value.request_id : null;
      if (!jobId) throw new GatewayError(502, 'invalid_upstream_response', 'The video service did not return a job ID');
      const upstreamStatus = typeof r.value.status === 'string' ? r.value.status : 'IN_QUEUE';
      await db.query('INSERT INTO video_jobs (request_id, model_id, caller, mode, status) VALUES ($1, $2, $3, $4, $5)', [jobId, model.id, caller, mode, upstreamStatus]);
      status = 'success';
      return reply.code(202).header('x-gateway-request-id', requestId).send({ id: jobId, model: model.id, status: upstreamStatus });
    } catch (e) {
      errorCode = e instanceof GatewayError ? e.code : 'upstream_connection_failed';
      throw e instanceof GatewayError ? e : new GatewayError(502, 'upstream_connection_failed', 'Upstream connection failed; no retry performed');
    } finally {
      ctx.persist(mediaAttempt({ caller, model, requestId, attemptId, start, status, errorCode, httpStatus, ttfb: null, usage: emptyUsage(), upstreamRequestId: jobId }));
    }
  });

  app.get('/v1/video/generations/:id', async request => {
    const { id, model } = await jobModel(request);
    const s = await falCall(ctx, model, request, `/requests/${encodeURIComponent(id)}/status`, { method: 'GET' }, timeout());
    const state = typeof s.value.status === 'string' ? s.value.status.toUpperCase() : 'UNKNOWN';
    const done = state === 'COMPLETED';
    const failed = ['FAILED', 'CANCELED', 'CANCELLED', 'ERROR'].includes(state);
    await db.query(`UPDATE video_jobs SET status = $2, completed_at = CASE WHEN $3 THEN now() ELSE completed_at END WHERE request_id = $1`, [id, state, done || failed]);
    if (!done) return { id, model: model.id, status: state, ...(typeof s.value.queue_position === 'number' ? { queue_position: s.value.queue_position } : {}) };
    const result = await falCall(ctx, model, request, `/requests/${encodeURIComponent(id)}`, { method: 'GET' }, timeout());
    const video = object(result.value.video);
    return {
      id, model: model.id, status: state,
      video: {
        content_url: `/v1/video/generations/${encodeURIComponent(id)}/content`,
        ...(typeof video.content_type === 'string' ? { content_type: video.content_type } : {}),
        ...(typeof video.file_name === 'string' ? { file_name: video.file_name } : {}),
        ...(typeof video.file_size === 'number' ? { file_size: video.file_size } : {}),
      },
    };
  });

  app.get('/v1/video/generations/:id/content', async (request, reply) => {
    const { id, model } = await jobModel(request);
    const controller = new AbortController();
    const idle = setTimeout(() => controller.abort('timeout'), Math.max(ctx.timeoutMs, MEDIA_IDLE_MS));
    const disconnect = () => { if (!reply.raw.writableEnded) controller.abort('cancelled'); };
    reply.raw.on('close', disconnect);
    try {
      const result = await falCall(ctx, model, request, `/requests/${encodeURIComponent(id)}`, { method: 'GET' }, controller.signal);
      const raw = object(result.value.video).url;
      let url: URL;
      try { url = new URL(String(raw)); } catch { throw new GatewayError(409, 'video_not_ready', 'The video is not available yet'); }
      const sameOrigin = url.origin === new URL(result.target.url).origin;
      // Credentials go only to the Foundry origin; other hosts must be HTTPS (signed links).
      if (!sameOrigin && url.protocol !== 'https:') throw new GatewayError(502, 'invalid_upstream_response', 'The video link is not HTTPS');
      const headers: Record<string, string> = {};
      if (sameOrigin && result.target.headers.authorization) headers.authorization = result.target.headers.authorization;
      const upstream = await fetch(url, { headers, signal: controller.signal, redirect: 'follow' });
      if (!upstream.ok || !upstream.body) throw new GatewayError(502, 'video_download_failed', `The video download failed (${upstream.status})`);
      reply.hijack();
      const length = upstream.headers.get('content-length');
      reply.raw.writeHead(200, { 'content-type': upstream.headers.get('content-type') ?? 'video/mp4', 'cache-control': 'no-store', ...(length && /^\d+$/.test(length) ? { 'content-length': length } : {}) });
      const reader = upstream.body.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          idle.refresh();
          if (!reply.raw.write(value)) { await once(reply.raw, 'drain', { signal: controller.signal }); idle.refresh(); }
        }
        reply.raw.end();
      } finally { try { await reader.cancel(); } finally { reader.releaseLock(); } }
    } catch (e) {
      if (reply.raw.headersSent) { reply.raw.destroy(); return; }
      if (controller.signal.aborted) throw new GatewayError(504, 'timeout', 'The video download timed out');
      throw e;
    } finally {
      clearTimeout(idle);
      reply.raw.off('close', disconnect);
    }
  });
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
    const upstream = await fetch(mediaUrl(target.url, spec.op), { method: 'POST', headers, body, signal, redirect: 'error' });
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
