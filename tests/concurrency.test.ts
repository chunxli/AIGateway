import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SerialQueue, writeFileAtomic } from '../src/atomic-file.ts';
import { SingleFlight } from '../src/single-flight.ts';
import { loadConfig } from '../src/config.ts';
import { ModelOverrides } from '../src/model-overrides.ts';
import { acquirePidLock } from '../src/pid-lock.ts';
import { LedgerSpool } from '../src/db/spool.ts';
import type { Attempt, Ledger } from '../src/db/ledger.ts';
import { spawn } from 'node:child_process';

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
async function temp() { const d = await mkdtemp(join(tmpdir(), 'aigw-conc-')); dirs.push(d); return d; }

describe('atomic file writes', () => {
  it('lets overlapping writes to one path all succeed without leaving temporary files', async () => {
    const dir = await temp();
    const path = join(dir, 'settings.json');
    await Promise.all(Array.from({ length: 20 }, (_, i) => writeFileAtomic(path, JSON.stringify({ i }))));
    expect(JSON.parse(await readFile(path, 'utf8'))).toHaveProperty('i');
    expect(await readdir(dir)).toEqual(['settings.json']);
  });
  it('runs queued tasks one at a time in call order, and a failure does not stop later tasks', async () => {
    const queue = new SerialQueue();
    const order: number[] = [];
    const slow = queue.run(async () => { await new Promise(r => setTimeout(r, 20)); order.push(1); });
    const failing = queue.run(() => { order.push(2); throw new Error('boom'); });
    const last = queue.run(() => { order.push(3); return 'ok'; });
    await slow; await expect(failing).rejects.toThrow('boom');
    expect(await last).toBe('ok');
    expect(order).toEqual([1, 2, 3]);
  });
  it('keeps both of two overlapping model setting saves', async () => {
    const dir = await temp();
    const config = await loadConfig();
    const path = join(dir, 'model-settings.json');
    const overrides = await ModelOverrides.load(config, path);
    const entry = (input: number) => ({ limits: { input, output: 1000 }, capabilities: { tools: true, vision: null, reasoning: null } });
    await Promise.all([overrides.set('mock-claude', entry(1111)), overrides.set('mock-gpt', entry(2222))]);
    const saved = JSON.parse(await readFile(path, 'utf8')) as { models: Record<string, unknown> };
    expect(Object.keys(saved.models).sort()).toEqual(['mock-claude', 'mock-gpt']);
  });
});

describe('single-flight', () => {
  it('shares one in-flight task per key, and one caller giving up does not fail the others', async () => {
    const flight = new SingleFlight<string, string>();
    let calls = 0;
    let release!: (v: string) => void;
    const task = () => { calls++; return new Promise<string>(r => { release = r; }); };
    const quitter = new AbortController();
    const a = flight.run('scope', task, quitter.signal);
    const b = flight.run('scope', task);
    const c = flight.run('scope', task, new AbortController().signal);
    quitter.abort(new Error('gave up'));
    await expect(a).rejects.toThrow('gave up');
    release('token');
    expect(await b).toBe('token');
    expect(await c).toBe('token');
    expect(calls).toBe(1);
    // A settled task is not reused: the next caller starts a fresh one.
    const d = flight.run('scope', task);
    release('fresh');
    expect(await d).toBe('fresh');
    expect(calls).toBe(2);
  });
  it('does not leave an unhandled rejection when every caller gave up', async () => {
    const flight = new SingleFlight<string, string>();
    const quitter = new AbortController();
    const pending = flight.run('k', () => new Promise<string>((_, reject) => setTimeout(() => reject(new Error('late')), 10)), quitter.signal);
    quitter.abort(new Error('gave up'));
    await expect(pending).rejects.toThrow('gave up');
    await new Promise(r => setTimeout(r, 30));
  });
});

describe('PID lock', () => {
  const busy = (pid: number | null) => `busy ${pid}`;
  it('refuses a lock held by a running Node process and reclaims one whose process is gone', async () => {
    const dir = await temp();
    const path = join(dir, 'x.lock');
    await writeFile(path, String(process.ppid));
    await expect(acquirePidLock(path, { reclaimWithoutPid: true, busy })).rejects.toThrow(`busy ${process.ppid}`);
    await writeFile(path, '999999999');
    await acquirePidLock(path, { reclaimWithoutPid: true, busy });
    expect(await readFile(path, 'utf8')).toBe(String(process.pid));
    expect(await readdir(dir)).toEqual(['x.lock']);
  });
  it('treats its own PID in the file as stale only when asked to (reboot, container PID 1)', async () => {
    const dir = await temp();
    const path = join(dir, 'own.lock');
    await writeFile(path, String(process.pid));
    await expect(acquirePidLock(path, { reclaimWithoutPid: true, busy })).rejects.toThrow(`busy ${process.pid}`);
    await acquirePidLock(path, { reclaimWithoutPid: true, ownPidIsStale: true, busy });
    expect(await readFile(path, 'utf8')).toBe(String(process.pid));
  });
  it('keeps a lock without a PID only when asked to', async () => {
    const dir = await temp();
    const path = join(dir, 'y.lock');
    await writeFile(path, '');
    await expect(acquirePidLock(path, { reclaimWithoutPid: false, busy })).rejects.toThrow('busy null');
    await acquirePidLock(path, { reclaimWithoutPid: true, busy });
    expect(await readFile(path, 'utf8')).toBe(String(process.pid));
  });
  it.runIf(process.platform === 'win32')('reclaims a lock whose PID now belongs to another program (PID reuse)', async () => {
    const dir = await temp();
    const path = join(dir, 'z.lock');
    const other = spawn('powershell.exe', ['-NoProfile', '-Command', 'Start-Sleep 20'], { stdio: 'ignore', windowsHide: true });
    try {
      await writeFile(path, String(other.pid));
      await acquirePidLock(path, { reclaimWithoutPid: true, busy });
      expect(await readFile(path, 'utf8')).toBe(String(process.pid));
    } finally { other.kill(); }
  });
});

describe('ledger spool flush', () => {
  const ledger = (fail: (a: Attempt) => unknown): Ledger & { written: string[] } => {
    const written: string[] = [];
    return { written, async record(a) { const e = fail(a); if (e) throw e; written.push(a.attemptId); }, async list() { return []; }, async bind() {}, async affinity() { return undefined; }, async close() {} };
  };
  const row = (id: string) => ({ attemptId: id, requestId: id, createdAt: '2026-01-01T00:00:00.000Z' }) as unknown as Attempt;
  it('keeps a row the database rejects and writes the rest, but stops at a connection failure', async () => {
    const dir = await temp();
    const spool = new LedgerSpool(join(dir, 'spool.jsonl'));
    for (const id of ['a', 'b', 'c']) await spool.append(row(id));
    const bad = ledger(a => a.attemptId === 'a' ? Object.assign(new Error('invalid'), { code: '22P02' }) : null);
    expect(await spool.flush(bad)).toEqual({ written: 2, remaining: 1 });
    expect(bad.written).toEqual(['b', 'c']);
    await spool.append(row('d'));
    const down = ledger(() => Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
    expect(await spool.flush(down)).toEqual({ written: 0, remaining: 2 });
  });
});
