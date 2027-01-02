import type { Database } from './db/ledger.ts';

export interface RetentionOptions {
  /** Request and attempt records (metadata only online) are kept this many days. */
  ledgerDays: number;
  /** Daily usage counters are kept this many days (budgets only read today's). */
  counterDays?: number;
  now?: () => number;
}

/**
 * Deletes online records past their retention. Every statement is idempotent, so replicas may run
 * it at the same time. Administrator audit entries and attested app keys are kept.
 */
export async function purgeExpired(db: Database, options: RetentionOptions): Promise<Record<string, number>> {
  const now = options.now?.() ?? Date.now();
  const cutoff = new Date(now - options.ledgerDays * 86_400_000);
  const counterCutoff = new Date(now - (options.counterDays ?? 35) * 86_400_000).toISOString().slice(0, 10);
  const run = async (name: string, sql: string, params: unknown[]) => [name, (await db.query(`WITH gone AS (${sql} RETURNING 1) SELECT count(*)::int AS n FROM gone`, params)).rows[0]?.n as number ?? 0] as const;
  return Object.fromEntries([
    await run('attempts', 'DELETE FROM attempts WHERE created_at < $1', [cutoff]),
    await run('requests', 'DELETE FROM requests r WHERE created_at < $1 AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.request_id = r.request_id)', [cutoff]),
    await run('captures', 'DELETE FROM request_captures WHERE created_at < $1', [cutoff]),
    await run('videoJobs', 'DELETE FROM video_jobs WHERE created_at < $1', [cutoff]),
    await run('affinity', 'DELETE FROM response_affinity WHERE expires_at < $1', [new Date(now)]),
    await run('counters', 'DELETE FROM usage_counters WHERE day < $1', [counterCutoff]),
    await run('challenges', 'DELETE FROM attest_challenges WHERE expires_at < $1', [new Date(now - 3600_000)]),
  ]);
}

/** Runs the purge shortly after start and then every `intervalMs`; errors are reported and retried next time. */
export function scheduleRetention(db: Database, options: RetentionOptions, onError: (error: unknown) => void, intervalMs = 6 * 3600_000): () => void {
  const tick = () => { void purgeExpired(db, options).catch(onError); };
  const first = setTimeout(tick, 60_000 + Math.floor(Math.random() * 60_000));
  const timer = setInterval(tick, intervalMs);
  first.unref(); timer.unref();
  return () => { clearTimeout(first); clearInterval(timer); };
}
