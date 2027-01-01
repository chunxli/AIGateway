import { afterEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { localSecret } from '../src/secrets.ts';
import { copilotArgs, runCopilot } from '../src/client-runner.ts';

const run = promisify(execFile);
const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
async function temp() { const d = await mkdtemp(join(tmpdir(), 'aigw-tools-')); dirs.push(d); return d; }

describe('credential command', () => {
  it('prints only the local key, with no newline or other output, for client credential commands', async () => {
    const home = await temp();
    // homedir() follows USERPROFILE on Windows and HOME elsewhere, so the real key is never touched.
    const env = { ...process.env, USERPROFILE: home, HOME: home };
    const { stdout, stderr } = await run(process.execPath, [resolve('src/credential.ts')], { env });
    expect(stdout).toMatch(/^[a-f0-9]{64}$/);
    expect(stderr).toBe('');
    expect(stdout).toBe(await localSecret(join(home, '.ai-gateway')));
    expect((await run(process.execPath, [resolve('src/credential.ts')], { env })).stdout).toBe(stdout);
  });
});

describe('Copilot CLI runner', () => {
  it('disables instructions, MCPs and telemetry, and allows file tools only when asked', () => {
    const plain = copilotArgs('m', false, 'hi');
    expect(plain).toEqual(expect.arrayContaining(['--no-custom-instructions', '--disable-builtin-mcps', '--disable-client-telemetry', '--no-auto-update']));
    expect(plain).not.toContain('--allow-tool');
    expect(plain.slice(-2)).toEqual(['-p', 'hi']);
    expect(plain[plain.indexOf('--excluded-tools') + 1]).toBe('powershell');
    const tools = copilotArgs('m', true, 'hi', 'low');
    expect(tools).toEqual(expect.arrayContaining(['--allow-tool', 'read', 'write', '--reasoning-effort', 'low']));
  });
  it('captures stdout and the exit code, and kills a run that exceeds its time limit', async () => {
    const project = await temp();
    const echo = await runCopilot('m', project, process.env, false, 'hello', undefined,
      { command: process.execPath, prefixArgs: ['-e', 'process.stdout.write(process.argv.slice(1).join(" ")); process.exitCode = 3', '--'] });
    expect(echo.code).toBe(3);
    expect(echo.output).toContain('--model m');
    expect(echo.output).toContain('-p hello');
    const started = Date.now();
    const slow = await runCopilot('m', project, process.env, false, 'x', undefined,
      { command: process.execPath, prefixArgs: ['-e', 'setTimeout(() => {}, 30000)', '--'], timeoutMs: 300 });
    expect(slow.code).toBeNull();
    expect(Date.now() - started).toBeLessThan(10000);
  });
});
