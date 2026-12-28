import { readFile, unlink } from 'node:fs/promises';
import { z } from 'zod';
import type { Model } from '../config.ts';
import type { Attempt, Ledger } from './ledger.ts';

const nullableCount = z.number().int().nonnegative().nullable();
const label = z.string().regex(/^[A-Za-z0-9_.: -]{1,100}$/).nullable();
const snapshotSchema = z.array(z.object({
  request_id: z.uuid(),
  attempt_id: z.uuid(),
  model_id: z.string().min(1),
  resource: z.string().min(1),
  deployment: z.string().min(1),
  model_version: z.string().nullable(),
  protocol: z.enum(['messages', 'responses']),
  status: z.string().min(1),
  http_status: z.number().int().nullable(),
  error_code: z.string().nullable(),
  upstream_request_id: z.string().nullable(),
  ttfb_ms: z.number().nonnegative().nullable(),
  first_content_ms: z.number().nonnegative().nullable(),
  duration_ms: z.number().nonnegative(),
  completeness: z.enum(['complete', 'partial', 'unknown']),
  usage: z.object({
    input: nullableCount,
    output: nullableCount,
    cachedInput: nullableCount,
    cacheCreation: nullableCount,
    reasoning: nullableCount,
    cacheWrite5m: nullableCount.optional(),
    cacheWrite1h: nullableCount.optional(),
    cacheWrite30m: nullableCount.optional(),
    cacheWrite12h: nullableCount.optional(),
  }).strict(),
  purpose: z.enum(['inference', 'acceptance', 'benchmark']),
  created_at: z.iso.datetime(),
  thinking: z.object({
    clientMode: z.string().max(64).nullable(),
    policy: z.enum(['gateway_drop_block', 'client', 'none']),
    recoveryEnabled: z.boolean(),
    droppedThinking: nullableCount,
    transformations: z.record(z.string().regex(/^[a-z_]{1,64}:[a-z_]{1,64}$/), z.number().int().nonnegative()).nullable(),
  }).strict().nullable().optional(),
  last_content_ms: z.number().nonnegative().nullable().optional(),
  stream_stats: z.object({
    contentEvents: z.number().int().nonnegative(),
    contentReads: z.number().int().nonnegative().optional(),
    gapP50Ms: z.number().nonnegative().nullable(),
    gapP95Ms: z.number().nonnegative().nullable(),
    gapMaxMs: z.number().nonnegative().nullable(),
  }).strict().nullable().optional(),
  upstream_meta: z.object({
    servedModel: label, region: label, processedTier: label,
    billing: z.object({ serviceTier: label, inferenceGeo: label, speed: label }).strict(),
    rateLimit: z.object({
      limitRequests: nullableCount, remainingRequests: nullableCount, limitTokens: nullableCount, remainingTokens: nullableCount,
      resetRequests: label, resetTokens: label,
    }).strict().nullable().optional(),
  }).strict().nullable().optional(),
  // Derived by the requests API from prices; recomputed after restore, never trusted from the file.
  estimate: z.unknown().optional(),
}).strict()).max(100);

export async function restoreRequestSnapshot(path: string, ledger: Ledger, models: Model[]): Promise<number> {
  let contents: string;
  try { contents = await readFile(path, 'utf8'); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return 0;
    throw error;
  }
  const rows = snapshotSchema.parse(JSON.parse(contents));
  const attempts: Attempt[] = rows.map(row => {
    const model = models.find(candidate => candidate.id === row.model_id);
    if (!model || model.resource !== row.resource || model.deployment !== row.deployment ||
        model.version !== row.model_version || model.protocol !== row.protocol)
      throw new Error('Request snapshot does not match the current local model configuration');
    return {
      requestId: row.request_id,
      attemptId: row.attempt_id,
      caller: 'dev-local',
      model,
      status: row.status,
      httpStatus: row.http_status,
      errorCode: row.error_code,
      upstreamRequestId: row.upstream_request_id,
      ttfbMs: row.ttfb_ms,
      firstContentMs: row.first_content_ms,
      durationMs: row.duration_ms,
      completeness: row.completeness,
      usage: row.usage,
      purpose: row.purpose,
      createdAt: row.created_at,
      thinking: row.thinking ?? null,
      lastContentMs: row.last_content_ms ?? null,
      streamStats: row.stream_stats ?? null,
      upstreamMeta: row.upstream_meta ?? null,
    };
  });
  for (const attempt of attempts) await ledger.record(attempt);
  await unlink(path);
  return attempts.length;
}
