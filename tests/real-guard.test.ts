import { expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../src/config.ts';
import { RealGuard } from '../src/real-guard.ts';

it('requires confirmation to increase or remove limits and persists changes without resetting usage', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigateway-real-limits-'));
  const previous = process.env.ALLOW_REAL_UPSTREAM;
  process.env.ALLOW_REAL_UPSTREAM = '1';
  let guard: RealGuard | undefined;
  try {
    guard = await RealGuard.acquire(directory);
    const model = (await loadConfig()).models[0]!;
    await guard.reserve(model, { max_tokens: 1, thinking: { type: 'disabled' } });
    const current = guard.snapshot();
    const unlimited = { ...current.limits, total: null, maxOutput: null };
    await expect(guard.configureLimits(unlimited, false)).rejects.toMatchObject({ code: 'quota_increase_confirmation_required' });
    expect(guard.snapshot().limits).toEqual(current.limits);
    await guard.configureLimits(unlimited, true);
    expect(guard.snapshot()).toMatchObject({ used: { total: 1 }, limits: { total: null, maxOutput: null } });
    await guard.close();
    guard = undefined;
    guard = await RealGuard.acquire(directory);
    expect(guard.snapshot()).toMatchObject({ used: { total: 1 }, limits: { total: null, maxOutput: null } });
    await guard.reserve(model, { max_tokens: 100000, thinking: { type: 'disabled' } });
    expect(guard.snapshot().used.total).toBe(2);
  } finally {
    await guard?.close();
    if (previous === undefined) delete process.env.ALLOW_REAL_UPSTREAM; else process.env.ALLOW_REAL_UPSTREAM = previous;
    await rm(directory, { recursive: true });
  }
});

it('reclaims a lock left by a process that no longer exists, but never one held by a live process or without a PID', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigateway-real-lock-'));
  const previous = process.env.ALLOW_REAL_UPSTREAM;
  process.env.ALLOW_REAL_UPSTREAM = '1';
  try {
    await writeFile(join(directory, 'real.lock'), '');
    await expect(RealGuard.acquire(directory)).rejects.toThrow('holds the lock');
    await writeFile(join(directory, 'real.lock'), String(process.ppid));
    await expect(RealGuard.acquire(directory)).rejects.toThrow('holds the lock');
    await writeFile(join(directory, 'real.lock'), '2147483646');
    const guard = await RealGuard.acquire(directory);
    expect(await readFile(join(directory, 'real.lock'), 'utf8')).toBe(String(process.pid));
    await expect(RealGuard.acquire(directory)).rejects.toThrow();
    await guard.close();
  } finally {
    if (previous === undefined) delete process.env.ALLOW_REAL_UPSTREAM; else process.env.ALLOW_REAL_UPSTREAM = previous;
    await rm(directory, { recursive: true });
  }
});
