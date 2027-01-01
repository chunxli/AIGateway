// Pure aggregations for the overview. No imports, so the Node-side tests can load this file directly;
// the row types are the structural subset each function reads.

type ThinkingRow = { thinking?: { policy: string; droppedThinking: number | null } | null };
/** Thinking compatibility impact over Messages attempts in the window. */
export function thinkingImpact(rows: readonly ThinkingRow[]) {
  const messages = rows.filter(r => r.thinking);
  const applied = messages.filter(r => r.thinking!.policy === 'gateway_drop_block');
  const affected = applied.filter(r => (r.thinking!.droppedThinking ?? 0) > 0);
  const dropped = affected.reduce((sum, r) => sum + (r.thinking!.droppedThinking ?? 0), 0);
  const unknown = applied.filter(r => r.thinking!.droppedThinking === null).length;
  return { messages: messages.length, applied: applied.length, affected: affected.length, dropped, unknown };
}

type RateRow<R> = { model_id: string; created_at: string; upstream_meta?: { rateLimit?: R | null } | null };
/** Latest reported rate-limit headroom per model (newest attempt that carried the headers). */
export function latestRateLimits<R>(rows: readonly RateRow<R>[]): { model: string; at: string; rateLimit: R }[] {
  const seen = new Map<string, { model: string; at: string; rateLimit: R }>();
  for (const r of rows) {
    const rl = r.upstream_meta?.rateLimit;
    if (!rl) continue;
    const prev = seen.get(r.model_id);
    if (!prev || r.created_at > prev.at) seen.set(r.model_id, { model: r.model_id, at: r.created_at, rateLimit: rl });
  }
  return [...seen.values()];
}

export type ActivityRow = { created_at: string; status: string };
/** Hourly request counts for the last 24 hours, split into successful and other attempts. */
export function hourlyActivity(rows: readonly ActivityRow[], now = Date.now()): { hour: number; ok: number; other: number }[] {
  const buckets = Array.from({ length: 24 }, (_, i) => ({ hour: i, ok: 0, other: 0 }));
  for (const r of rows) {
    const age = now - new Date(r.created_at).getTime();
    if (age < 0 || age >= 24 * 3600_000) continue;
    const bucket = buckets[23 - Math.floor(age / 3600_000)]!;
    if (r.status === 'success') bucket.ok++; else bucket.other++;
  }
  return buckets;
}
