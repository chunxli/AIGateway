import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { object } from './observation.ts';

let local: Record<string, unknown>;
try { local = object(JSON.parse(await readFile('config/gateway.local.json', 'utf8'))); }
catch (e) {
  if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e;
  local = {};
}
const secrets = [local.tenantId, local.subscriptionId, ...(Array.isArray(local.models) ? local.models.map(m => new URL(String(object(m).endpoint)).hostname) : [])].filter((v): v is string => typeof v === 'string' && v.length > 0);
const names = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
for (const path of names) {
  const content = await readFile(path, 'utf8');
  if (secrets.some(s => content.includes(s))) throw new Error(`Private deployment configuration found in repository candidate: ${path}`);
}
console.log('Private deployment values absent from tracked and non-ignored candidate files');
