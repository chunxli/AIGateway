import { mkdir, readFile, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { Model } from './config.ts';
import { GatewayError } from './providers.ts';
import { writeFileAtomic } from './atomic-file.ts';
import { acquirePidLock } from './pid-lock.ts';

interface Counts { total: number; opus: number; image: number; reasoning: number }
const countLimit = z.number().int().nonnegative().nullable();
const outputLimit = z.number().int().positive().nullable();
const acceptanceLimitsSchema = z.object({
  total: countLimit,
  opus: countLimit,
  image: countLimit,
  reasoning: countLimit,
  maxOutput: outputLimit,
}).strict();
export type AcceptanceLimits = z.infer<typeof acceptanceLimitsSchema>;
export const acceptanceLimits: AcceptanceLimits = { total: 60, opus: 3, image: 5, reasoning: 5, maxOutput: 512 };
export class RealGuard {
  private counts: Counts = { total: 0, opus: 0, image: 0, reasoning: 0 };
  private limits: AcceptanceLimits = { ...acceptanceLimits };
  private queue: Promise<void> = Promise.resolve();
  private directory: string;
  private constructor(directory: string) { this.directory = directory; }
  snapshot() { return { used: { ...this.counts }, limits: { ...this.limits } }; }
  static async acquire(directory = '.local'): Promise<RealGuard> {
    if (process.env.ALLOW_REAL_UPSTREAM !== '1') throw new Error('Real upstream is disabled; explicit ALLOW_REAL_UPSTREAM=1 required');
    await mkdir(directory, { recursive: true });
    await lock(join(directory, 'real.lock'));
    const guard = new RealGuard(directory);
    try {
      try {
        const raw: unknown = JSON.parse(await readFile(join(directory, 'real-counts.json'), 'utf8'));
        if (!raw || typeof raw !== 'object' || !['total', 'opus', 'image', 'reasoning'].every(k => k in raw && typeof raw[k as keyof typeof raw] === 'number' && Number.isSafeInteger(raw[k as keyof typeof raw]) && Number(raw[k as keyof typeof raw]) >= 0))
          throw new Error('Invalid real-call counter file');
        guard.counts = raw as Counts;
      } catch (e) {
        if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e;
      }
      try {
        guard.limits = acceptanceLimitsSchema.parse(JSON.parse(await readFile(join(directory, 'real-limits.json'), 'utf8')));
      } catch (e) {
        if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e;
      }
    } catch (e) { await guard.close(); throw e; }
    return guard;
  }
  async configureLimits(value: unknown, confirmedIncrease: boolean): Promise<void> {
    const parsed = acceptanceLimitsSchema.safeParse(value);
    if (!parsed.success)
      throw new GatewayError(400, 'invalid_quota_limits', 'Provide nonnegative whole-number limits or null for unlimited; output tokens must be positive or null.');
    const nextLimits = parsed.data;
    const task = this.queue.then(async () => {
      const increased = (Object.keys(this.limits) as (keyof AcceptanceLimits)[])
        .some(key => this.limits[key] !== null && (nextLimits[key] === null || nextLimits[key]! > this.limits[key]!));
      if (increased && !confirmedIncrease)
        throw new GatewayError(409, 'quota_increase_confirmation_required', 'Confirm the cost risk before increasing a limit or setting it to unlimited.');
      try { await writeFileAtomic(join(this.directory, 'real-limits.json'), JSON.stringify(nextLimits)); }
      catch { throw new GatewayError(503, 'quota_persistence_failed', 'Could not save quota limits; active limits were not changed.'); }
      this.limits = nextLimits;
    });
    this.queue = task.catch(() => {});
    return task;
  }
  /** `serialized` is the exact upstream payload when the caller already has it, to avoid a second stringify. */
  async reserve(model: Model, body: Record<string, unknown>, serialized = JSON.stringify(body)): Promise<void> {
    const output = body[model.protocol === 'messages' ? 'max_tokens' : 'max_output_tokens'];
    const opus = model.baseModel.toLowerCase().includes('opus');
    const image = /"type"\s*:\s*"(image|input_image)"/.test(serialized);
    const thinking = body.thinking && typeof body.thinking === 'object' && 'type' in body.thinking ? body.thinking.type : undefined;
    const reasoningEffort = body.reasoning && typeof body.reasoning === 'object' && 'effort' in body.reasoning ? body.reasoning.effort : undefined;
    const reasoning = model.protocol === 'responses'
      ? model.capabilities.reasoning !== false && reasoningEffort !== 'none'
      : thinking !== 'disabled' && (body.thinking !== undefined || model.capabilities.reasoning !== false);
    const task = this.queue.then(async () => {
      const field = model.protocol === 'messages' ? 'max_tokens' : 'max_output_tokens';
      const cap = this.limits.maxOutput;
      // Without a configured cap the upstream applies its own default when the client omits the field.
      if (output === undefined && cap === null) { /* allowed */ }
      else if (typeof output !== 'number' || !Number.isSafeInteger(output) || output < 1 || (cap !== null && output > cap))
        throw new GatewayError(400, 'acceptance_output_limit', output === undefined || typeof output !== 'number'
          ? `The local output cap (${cap} tokens) requires the request to set ${field}. Raise or remove the cap in Portal > 额度设置.`
          : output > (cap ?? Infinity)
            ? `Requested ${field}=${output} exceeds the local output cap of ${cap} tokens. Raise or remove the cap in Portal > 额度设置.`
            : `${field} must be a positive whole number.`);
      const next = { total: this.counts.total + 1, opus: this.counts.opus + Number(opus), image: this.counts.image + Number(image), reasoning: this.counts.reasoning + Number(reasoning) };
      if ((this.limits.total !== null && next.total > this.limits.total) ||
          (this.limits.opus !== null && next.opus > this.limits.opus) ||
          (this.limits.image !== null && next.image > this.limits.image) ||
          (this.limits.reasoning !== null && next.reasoning > this.limits.reasoning))
        throw new GatewayError(429, 'acceptance_budget_exhausted', 'Local request count limit reached. Raise or remove it in Portal > 额度设置.');
      // Atomic: a crash mid-write must not leave a counter file that blocks the next start.
      await writeFileAtomic(join(this.directory, 'real-counts.json'), JSON.stringify(next));
      this.counts = next;
    });
    this.queue = task.catch(() => { /* Rejection is propagated to the caller; subsequent reservations remain possible. */ });
    return task;
  }
  async close(): Promise<void> { await this.queue; held.delete(resolve(this.directory, 'real.lock')); await unlink(join(this.directory, 'real.lock')); }
}

/**
 * One real-upstream Gateway at a time. The lock records its PID; after a crash or power loss a lock
 * whose process is gone is reclaimed, so an automatic start at logon is not blocked. A lock without a
 * PID (older versions) or held by a running process is never taken over.
 */
// Holders in this process are tracked here, so a lock file carrying our own PID is a leftover (after
// a reboot, or a container restart where the Gateway is PID 1 again) and can be reclaimed.
const held = new Set<string>();
async function lock(path: string): Promise<void> {
  const key = resolve(path);
  if (held.has(key)) throw new Error('Another real-upstream Gateway holds the lock');
  await acquirePidLock(path, { reclaimWithoutPid: false, ownPidIsStale: true, busy: () => 'Another real-upstream Gateway holds the lock' });
  held.add(key);
}
