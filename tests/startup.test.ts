import { expect, it } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../src/config.ts';

it('releases its mock listener when Gateway startup fails', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aigateway-startup-'));
  const busy = createServer(), probe = createServer();
  let child: ReturnType<typeof spawn> | undefined;
  try {
    busy.listen(0, '127.0.0.1'); probe.listen(0, '127.0.0.1');
    await Promise.all([once(busy, 'listening'), once(probe, 'listening')]);
    const b = busy.address(), p = probe.address();
    if (!b || typeof b === 'string' || !p || typeof p === 'string') throw new Error('Address missing');
    const upstreamPort = p.port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const config = await loadConfig();
    config.port = b.port;
    config.models.forEach(m => { m.endpoint = `http://127.0.0.1:${upstreamPort}/v1/${m.protocol}`; });
    const path = join(directory, 'config.json');
    await writeFile(path, JSON.stringify(config));
    child = spawn(process.execPath, [resolve('src', 'main.ts')], { env: { ...process.env, DATABASE_URL: '', GATEWAY_DATA_DIR: 'memory', GATEWAY_CONFIG: path, NODE_ENV: 'development' }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.resume(); child.stderr?.resume();
    const timer = setTimeout(() => child?.kill(), 15000);
    const code = await new Promise<number | null>((resolve, reject) => { child!.on('error', reject); child!.on('close', resolve); });
    clearTimeout(timer);
    expect(code).toBe(1);
    probe.listen(upstreamPort, '127.0.0.1');
    await once(probe, 'listening');
  } finally {
    if (child && child.exitCode === null) child.kill();
    await Promise.all([busy, probe].map(s => new Promise<void>(resolve => s.close(() => resolve()))));
    await rm(directory, { recursive: true });
  }
});
