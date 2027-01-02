import { afterEach, describe, expect, it } from 'vitest';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { startMock, MOCK_AUDIO, MOCK_VIDEO } from '../src/testkit/mock.ts';
import { loadConfig, type Model } from '../src/config.ts';
import { migrate, openDatabase, SqlLedger } from '../src/db/ledger.ts';
import { JwksCache } from '../src/auth/jwks.ts';
import { createOnlineGateway, onlineConfigSchema } from '../src/online-app.ts';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of closers.splice(0).reverse()) await c(); });

const key = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = { ...key.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'ES256' };
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
function token(sub = 'user-1') {
  const now = Math.floor(Date.now() / 1000);
  const h = b64({ alg: 'ES256', kid: 'k1', typ: 'JWT' });
  const p = b64({ iss: 'https://auth.chat.example', aud: 'aigw', sub, iat: now, exp: now + 600 });
  return `${h}.${p}.${sign('sha256', Buffer.from(`${h}.${p}`), { key: key.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

async function setup(allowedModels?: string[]) {
  const seen: { path: string; body: Record<string, unknown>; headers: Record<string, unknown> }[] = [];
  const mock = await startMock({ onRequest: (path, body, headers) => seen.push({ path, body, headers }) });
  closers.push(() => mock.close());
  const base = (await loadConfig()).models[1]!;
  const media = (id: string, protocol: Model['protocol'], path: string): Model => ({ ...base, id, protocol, deployment: `${id}-deployment`, baseModel: id, endpoint: `${mock.baseUrl}${path}`, capabilities: { tools: false, vision: null, reasoning: false } });
  const online = onlineConfigSchema.parse({
    publicOrigin: 'https://aigw.example.com', identity: { inferenceClientId: '00000000-0000-0000-0000-000000000001' },
    databaseUrl: 'postgresql://aigw@db.example:5432/aigw?sslmode=verify-full',
    issuers: [{ kind: 'app', appId: 'chat-app', issuer: 'https://auth.chat.example', jwksUri: 'https://auth.chat.example/jwks', audience: 'aigw', ...(allowedModels ? { allowedModels } : {}) }],
    models: [
      { ...base, endpoint: `${mock.baseUrl}/v1/responses` },
      media('gpt-image-2', 'images', '/openai/v1/images'),
      media('tts', 'speech', '/openai/v1/audio/speech'),
      media('stt', 'transcription', '/openai/deployments/stt-deployment/audio/transcriptions'),
      { ...media('kling', 'video', '/providers/falai/kling/v3/pro'), baseModel: 'Fal-Kling-V3-Pro', scope: 'https://cognitiveservices.azure.com/.default' },
      { ...media('ltx', 'video', '/providers/falai/lightricks/ltx-2.5'), baseModel: 'Fal-LTX-2.5-Pro', routeSuffix: '/pro', scope: 'https://cognitiveservices.azure.com/.default' },
    ],
  });
  const db = await openDatabase();
  closers.push(() => db.close().catch(() => {}));
  await migrate(db);
  const ledger = new SqlLedger(db);
  const credential = { async getToken(scope: string) { return { token: `mi:${scope}`, expiresOnTimestamp: Date.now() + 3600_000 }; } };
  const jwks = new JwksCache({ fetcher: (async () => new Response(JSON.stringify({ keys: [jwk] }))) as unknown as typeof fetch });
  const { app } = await createOnlineGateway(online, { db, ledger, credential, jwks, allowLocalUpstream: true });
  closers.push(() => app.close());
  const auth = { host: 'aigw.example.com', authorization: `Bearer ${token()}` };
  const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url, headers: auth, payload: payload as Record<string, unknown> });
  return { app, seen, ledger, auth, post, get: (url: string, sub = 'user-1') => app.inject({ method: 'GET', url, headers: { host: 'aigw.example.com', authorization: `Bearer ${token(sub)}` } }) };
}

describe('media APIs', () => {
  it('generates images with the deployment name and the managed identity, recording token usage', async () => {
    const { post, seen, ledger } = await setup();
    const r = await post('/v1/images/generations', { model: 'gpt-image-2', prompt: 'a cat', size: '1024x1024', n: 1 });
    expect(r.statusCode).toBe(200);
    expect(r.json().data[0].b64_json).toBe('aW1hZ2U=');
    expect(seen[0]).toMatchObject({ path: '/openai/v1/images/generations', body: { model: 'gpt-image-2-deployment', prompt: 'a cat', size: '1024x1024' } });
    expect(seen[0]!.headers.authorization).toBe('Bearer mi:https://ai.azure.com/.default');
    await new Promise(resolve => setTimeout(resolve, 50));
    const [row] = await ledger.list('chat-app:user-1');
    expect(row).toMatchObject({ model_id: 'gpt-image-2', protocol: 'images', status: 'success', usage: { input: 12, output: 272 } });
  });

  it('streams synthesized speech back byte for byte', async () => {
    const { post, seen } = await setup();
    const r = await post('/v1/audio/speech', { model: 'tts', input: 'Hello', voice: 'alloy' });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('audio/mpeg');
    expect(Buffer.compare(r.rawPayload, MOCK_AUDIO)).toBe(0);
    expect(seen[0]?.body.model).toBe('tts-deployment');
  });

  it('keeps chat and media models on their own APIs, and applies the app allow-list', async () => {
    const { post } = await setup(['gpt-image-2']);
    expect((await post('/v1/responses', { model: 'gpt-image-2', input: 'x' })).json().error.type).toBe('unsupported_protocol');
    expect((await post('/v1/images/generations', { model: 'mock-gpt', prompt: 'x' })).json().error.type).toBe('unsupported_protocol');
    expect((await post('/v1/images/generations', { model: 'gpt-image-2', prompt: 'x' })).statusCode).toBe(200);
    const denied = await post('/v1/audio/speech', { model: 'tts', input: 'x', voice: 'alloy' });
    expect([denied.statusCode, denied.json().error.type]).toEqual([403, 'model_not_allowed']);
    expect((await post('/v1/images/generations', { model: 'nope', prompt: 'x' })).json().error.type).toBe('unknown_model');
  });

  it('refuses media calls without a valid token', async () => {
    const { app } = await setup();
    const r = await app.inject({ method: 'POST', url: '/v1/images/generations', headers: { host: 'aigw.example.com' }, payload: { model: 'gpt-image-2', prompt: 'x' } });
    expect(r.statusCode).toBe(401);
  });

  describe('multipart uploads', () => {
    async function multipart(fields: Record<string, string>, file: { field: string; name: string; type: string; bytes: Uint8Array<ArrayBuffer> }) {
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) form.set(k, v);
      form.set(file.field, new File([file.bytes], file.name, { type: file.type }));
      const encoded = new Response(form);
      return { payload: Buffer.from(await encoded.arrayBuffer()), type: encoded.headers.get('content-type')! };
    }
    const audio = new Uint8Array(Array.from({ length: 200_000 }, (_, i) => (i * 7) % 256));
    const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

    it('transcribes an upload: the file reaches the upstream unchanged and the model is the deployment', async () => {
      const { app, auth, seen, ledger } = await setup();
      const { payload, type } = await multipart({ model: 'stt', response_format: 'json' }, { field: 'file', name: 'clip.mp3', type: 'audio/mpeg', bytes: audio });
      const r = await app.inject({ method: 'POST', url: '/v1/audio/transcriptions', headers: { ...auth, 'content-type': type }, payload });
      expect(r.statusCode).toBe(200);
      expect(r.json().text).toBe('mock transcript');
      expect(seen[0]).toMatchObject({ path: '/openai/deployments/stt-deployment/audio/transcriptions?api-version=2025-04-01-preview', body: { model: 'stt-deployment', fileBytes: audio.length, fileSha: sha(audio), fileName: 'clip.mp3' } });
      await new Promise(resolve => setTimeout(resolve, 50));
      expect((await ledger.list('chat-app:user-1'))[0]).toMatchObject({ model_id: 'stt', protocol: 'transcription', usage: { input: 40, output: 3 } });
    });

    it('edits an image upload', async () => {
      const { app, auth, seen } = await setup();
      const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, ...Array.from({ length: 5000 }, (_, i) => i % 256)]);
      const { payload, type } = await multipart({ model: 'gpt-image-2', prompt: 'add a hat' }, { field: 'image', name: 'cat.png', type: 'image/png', bytes: png });
      const r = await app.inject({ method: 'POST', url: '/v1/images/edits', headers: { ...auth, 'content-type': type }, payload });
      expect(r.statusCode).toBe(200);
      expect(seen[0]).toMatchObject({ path: '/openai/v1/images/edits', body: { model: 'gpt-image-2-deployment', fileBytes: png.length, fileSha: sha(png) } });
    });

    it('refuses uploads over 26 MB and requests that are not multipart', async () => {
      const { app, auth, seen } = await setup();
      const big = await multipart({ model: 'stt' }, { field: 'file', name: 'big.wav', type: 'audio/wav', bytes: new Uint8Array(27 * 1024 * 1024) });
      expect((await app.inject({ method: 'POST', url: '/v1/audio/transcriptions', headers: { ...auth, 'content-type': big.type }, payload: big.payload })).statusCode).toBe(413);
      const json = await app.inject({ method: 'POST', url: '/v1/audio/transcriptions', headers: auth, payload: { model: 'stt' } });
      expect([json.statusCode, json.json().error.type]).toEqual([400, 'invalid_request']);
      expect(seen).toHaveLength(0);
    });
  });

  describe('fal.ai video jobs', () => {
    it('submits, polls and downloads a video for the submitting caller only', async () => {
      const { post, get, seen, ledger } = await setup();
      const submitted = await post('/v1/video/generations/text-to-video', { model: 'kling', prompt: 'a fox in snow', duration: 5, aspect_ratio: '16:9' });
      expect(submitted.statusCode).toBe(202);
      expect(submitted.json()).toEqual({ id: 'req-1', model: 'kling', status: 'IN_QUEUE' });
      expect(seen[0]).toMatchObject({ path: '/providers/falai/kling/v3/pro/text-to-video', body: { model: 'kling-deployment', prompt: 'a fox in snow', duration: 5 } });
      expect(seen[0]!.headers.authorization).toBe('Bearer mi:https://cognitiveservices.azure.com/.default');

      expect((await get('/v1/video/generations/req-1')).json()).toMatchObject({ id: 'req-1', status: 'IN_PROGRESS' });
      const done = (await get('/v1/video/generations/req-1')).json();
      expect(done).toEqual({ id: 'req-1', model: 'kling', status: 'COMPLETED', video: { content_url: '/v1/video/generations/req-1/content', content_type: 'video/mp4', file_name: 'out.mp4', file_size: MOCK_VIDEO.length } });
      expect(JSON.stringify(done)).not.toContain('/videos/');

      const content = await get('/v1/video/generations/req-1/content');
      expect(content.statusCode).toBe(200);
      expect(content.headers['content-type']).toBe('video/mp4');
      expect(Buffer.compare(content.rawPayload, MOCK_VIDEO)).toBe(0);
      // Same origin as the Foundry endpoint: the download carries the model's credentials.
      expect(seen.find(x => x.path.startsWith('/videos/'))?.headers.authorization).toBe('Bearer mi:https://cognitiveservices.azure.com/.default');

      // Another user of the same app cannot see or download the job.
      expect((await get('/v1/video/generations/req-1', 'user-2')).statusCode).toBe(404);
      expect((await get('/v1/video/generations/req-1/content', 'user-2')).statusCode).toBe(404);
      expect((await get('/v1/video/generations/nope')).statusCode).toBe(404);

      await new Promise(resolve => setTimeout(resolve, 50));
      expect((await ledger.list('chat-app:user-1')).find(r => r.model_id === 'kling')).toMatchObject({ protocol: 'video', status: 'success', upstream_request_id: 'req-1' });
    });

    it('uses the tier suffix, and refuses modes the model does not offer', async () => {
      const { post, seen } = await setup();
      expect((await post('/v1/video/generations/image-to-video', { model: 'ltx', prompt: 'x', image_url: 'https://example.com/a.png' })).statusCode).toBe(202);
      expect(seen[0]?.path).toBe('/providers/falai/lightricks/ltx-2.5/image-to-video/pro');
      const bad = await post('/v1/video/generations/reference-to-video', { model: 'kling', prompt: 'x' });
      expect([bad.statusCode, bad.json().error.type]).toEqual([400, 'unsupported_mode']);
      expect((await post('/v1/video/generations/text-to-video', { model: 'tts', prompt: 'x' })).json().error.type).toBe('unsupported_protocol');
    });
  });
});
