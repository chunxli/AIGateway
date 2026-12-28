import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

export const credentialDirectory = join(homedir(), '.ai-gateway');
/** Encrypts or decrypts with Windows DPAPI for the current user (Windows only). */
export async function dpapi(value: string, decrypt: boolean): Promise<string> {
  const expression = decrypt
    ? '[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($s),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))'
    : '[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($s),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))';
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $s=[Console]::In.ReadToEnd(); [Console]::Out.Write(${expression})`], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (x: string) => { output += x; });
    child.stderr.resume();
    child.on('error', () => reject(new Error('System credential protection unavailable')));
    child.on('close', code => code === 0 ? resolve(output) : reject(new Error('System credential protection failed')));
    child.stdin.end(value);
  });
}
export async function localSecret(directory = credentialDirectory): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, process.platform === 'win32' ? 'dev-token.dpapi' : 'dev-token');
  try {
    const saved = await readFile(path, 'utf8');
    const token = process.platform === 'win32' ? await dpapi(saved, true) : saved;
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid protected local credential');
    return token;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    const token = randomBytes(32).toString('hex');
    const protectedToken = process.platform === 'win32' ? await dpapi(token, false) : token;
    try { await writeFile(path, protectedToken, { flag: 'wx', mode: 0o600 }); }
    catch (e) {
      if (e instanceof Error && 'code' in e && e.code === 'EEXIST') return localSecret(directory);
      throw e;
    }
    return token;
  }
}
/**
 * Inference-only key for clients that cannot read the protected local key themselves (VS Code custom
 * endpoints cannot run a credential command). Derived from the local key, so it needs no storage and
 * changes with it; it is accepted for /v1 model calls only, never for the Portal or admin APIs.
 */
export function clientKey(secret: string): string {
  return 'aigw-client-' + createHmac('sha256', secret).update('ai-gateway:inference-client:v1').digest('hex');
}
export function validSecret(candidate: string, secret: string): boolean {
  const a = Buffer.from(candidate), b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}
