import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { Config } from './config.ts';
import { clientConfigs } from './clients.ts';
import { object } from './observation.ts';
import { GatewayError } from './providers.ts';
import { writeFileAtomic } from './atomic-file.ts';

export type ClientKind = 'vscode' | 'vscode-insiders' | 'cli';
export interface ClientTarget { kind: ClientKind; label: string; path: string; settingsPath?: string }
export interface ClientChanges { add: string[]; update: string[]; remove: string[]; unchanged: string[]; keptUnknownLimits: string[]; otherProviders: string[]; omitted: string[]; /** VS Code: no key is stored for the provider yet; the user must paste it once in VS Code. */ credential: boolean }
export interface ClientPlan {
  kind: ClientKind; label: string; path: string; exists: boolean; status: 'ok' | 'invalid'; error: string | null;
  hash: string; upToDate: boolean; changes: ClientChanges; preview: unknown; byokSetting: boolean | null;
  /** Values currently in the client's own Gateway entries, so the user can choose to import them. */
  existing: Record<string, { input: number | null; output: number | null; tools: boolean | null; vision: boolean | null; reasoning: boolean | null }>;
}
type Generated = ReturnType<typeof clientConfigs>;
const VSCODE_PROVIDER = 'AI Gateway';
const CLI_PROVIDERS = ['ai-gateway-messages', 'ai-gateway-responses'];
const sha = (text: string | null) => text === null ? 'missing' : createHash('sha256').update(text).digest('hex');
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const emptyChanges = (): ClientChanges => ({ add: [], update: [], remove: [], unchanged: [], keptUnknownLimits: [], otherProviders: [], omitted: [], credential: false });


/** Fixed client files only: the Portal can never choose an arbitrary path to write. */
export function defaultClientTargets(): ClientTarget[] {
  const appData = process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming');
  const targets: ClientTarget[] = [{ kind: 'vscode', label: 'VS Code', path: join(appData, 'Code', 'User', 'chatLanguageModels.json'), settingsPath: join(appData, 'Code', 'User', 'settings.json') }];
  if (existsSync(join(appData, 'Code - Insiders', 'User')))
    targets.push({ kind: 'vscode-insiders', label: 'VS Code Insiders', path: join(appData, 'Code - Insiders', 'User', 'chatLanguageModels.json'), settingsPath: join(appData, 'Code - Insiders', 'User', 'settings.json') });
  targets.push({ kind: 'cli', label: 'GitHub Copilot CLI', path: process.env.COPILOT_PROVIDERS_CONFIG || join(homedir(), '.copilot', 'providers.json') });
  return targets;
}

/**
 * Brings the "AI Gateway" provider in a VS Code chatLanguageModels.json in line with the Gateway.
 * Other providers and unknown keys are kept; the provider's apiKey (a secret input reference) is kept.
 * A model is removed only when the Gateway no longer has it; models the Gateway cannot describe
 * (unknown limits) are left as the user configured them.
 */
const isSecretReference = (v: unknown) => typeof v === 'string' && /^\$\{input:chat\.lm\.secret\.[^}]+\}$/.test(v);
export function syncVscode(existing: unknown, generated: Generated, gatewayIds: string[]): { next: unknown[]; changes: ClientChanges } {
  if (existing !== null && !Array.isArray(existing)) throw new GatewayError(400, 'client_file_invalid', 'chatLanguageModels.json must be a JSON array.');
  const list = (existing ?? []) as unknown[];
  const changes = emptyChanges();
  const want = generated.vscode[0]!;
  const ours = list.filter(p => object(p).name === VSCODE_PROVIDER);
  if (ours.length > 1) throw new GatewayError(409, 'client_file_ambiguous', `More than one "${VSCODE_PROVIDER}" provider exists; merge them by hand first.`);
  changes.otherProviders = list.filter(p => object(p).name !== VSCODE_PROVIDER).map(p => String(object(p).name ?? '(unnamed)'));
  const current = ours[0] ? object(ours[0]) : null;
  // Older versions added requestHeaders { Authorization: 'Bearer ${apiKey}' }. VS Code sends the key in
  // the protocol's own header anyway, and request headers keep the Copilot harness from calling the
  // endpoint directly, so they are removed.
  const legacy = (m: unknown) => {
    const o = object(m);
    if (!same(o.requestHeaders, { Authorization: 'Bearer ${apiKey}' })) return m;
    const rest = { ...o };
    delete rest.requestHeaders;
    return rest;
  };
  const currentModels = Array.isArray(current?.models) ? current.models : [];
  const models = syncModels(currentModels.map(legacy), want.models, m => String(object(m).id), gatewayIds, changes);
  for (const m of currentModels) {
    const id = String(object(m).id);
    if (legacy(m) !== m && changes.unchanged.includes(id)) { changes.unchanged = changes.unchanged.filter(x => x !== id); changes.update.push(id); }
  }
  // VS Code reads a provider key only from its own encrypted secret storage, through a
  // ${input:chat.lm.secret.<id>} reference that its Language Models editor writes; a literal value or
  // any other input name resolves to no key. Such a reference is kept; anything else (including a
  // literal key written by an older version) becomes the placeholder until the user stores the key.
  const key = isSecretReference(current?.apiKey) ? current!.apiKey : want.apiKey;
  changes.credential = !isSecretReference(key);
  const provider = current ? { ...current, models, apiKey: key } : { ...want, models, apiKey: key };
  const next = current ? list.map(p => p === ours[0] ? provider : p) : [...list, provider];
  return { next, changes };
}

/** Same rules for a Copilot CLI providers.json: only the ai-gateway-* providers and their models change. */
export function syncCli(existing: unknown, generated: Generated, gatewayIds: string[]): { next: Record<string, unknown>; changes: ClientChanges } {
  if (existing !== null && (typeof existing !== 'object' || Array.isArray(existing))) throw new GatewayError(400, 'client_file_invalid', 'providers.json must be a JSON object with providers and models arrays.');
  const file = (existing ?? {}) as Record<string, unknown>;
  for (const key of ['providers', 'models']) if (file[key] !== undefined && file[key] !== null && !Array.isArray(file[key])) throw new GatewayError(400, 'client_file_invalid', `providers.json "${key}" must be an array.`);
  const providers = (file.providers ?? []) as unknown[];
  const models = (file.models ?? []) as unknown[];
  const changes = emptyChanges();
  const ours = (p: unknown) => CLI_PROVIDERS.includes(String(object(p).name));
  changes.otherProviders = providers.filter(p => !ours(p)).map(p => String(object(p).name ?? '(unnamed)'));
  const nextModels = syncModels(models.filter(m => CLI_PROVIDERS.includes(String(object(m).provider))), generated.cli.models, m => String(object(m).id), gatewayIds, changes);
  const referenced = new Set(nextModels.map(m => String(object(m).provider)));
  const nextProviders: unknown[] = [];
  for (const p of providers) {
    if (!ours(p)) { nextProviders.push(p); continue; }
    const want = generated.cli.providers.find(g => g.name === object(p).name);
    if (want) nextProviders.push({ ...object(p), ...want });
    else if (referenced.has(String(object(p).name))) nextProviders.push(p);
  }
  for (const want of generated.cli.providers) if (!providers.some(p => object(p).name === want.name)) nextProviders.push(want);
  return { next: { ...file, providers: nextProviders, models: [...models.filter(m => !CLI_PROVIDERS.includes(String(object(m).provider))), ...nextModels] }, changes };
}

function syncModels(current: unknown[], wanted: object[], key: (m: unknown) => string, gatewayIds: string[], changes: ClientChanges): unknown[] {
  const out: unknown[] = [];
  for (const m of current) {
    const id = key(m);
    const want = wanted.find(w => key(w) === id);
    if (want) {
      // Generated fields win; extra keys the user added are kept.
      const merged = { ...object(m), ...want };
      (same(merged, m) ? changes.unchanged : changes.update).push(id);
      out.push(merged);
    } else if (gatewayIds.includes(id)) { changes.keptUnknownLimits.push(id); out.push(m); }
    else changes.remove.push(id);
  }
  for (const w of wanted) if (!current.some(m => key(m) === key(w))) { changes.add.push(key(w)); out.push(w); }
  return out;
}

const num = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null;
const bool = (v: unknown) => typeof v === 'boolean' ? v : null;
function existingValues(kind: ClientKind, parsed: unknown): ClientPlan['existing'] {
  const out: ClientPlan['existing'] = {};
  if (kind === 'cli') {
    for (const m of (Array.isArray(object(parsed).models) ? object(parsed).models as unknown[] : []).map(object).filter(m => CLI_PROVIDERS.includes(String(m.provider)))) {
      const s = object(object(m.capabilities).supports);
      out[String(m.id)] = { input: num(m.maxPromptTokens), output: num(m.maxOutputTokens), tools: bool(s.tool_calls), vision: bool(s.vision), reasoning: null };
    }
    return out;
  }
  const provider = Array.isArray(parsed) ? parsed.map(object).find(p => p.name === VSCODE_PROVIDER) : undefined;
  for (const m of (Array.isArray(provider?.models) ? provider.models : []).map(object))
    out[String(m.id)] = { input: num(m.maxInputTokens), output: num(m.maxOutputTokens), tools: bool(m.toolCalling), vision: bool(m.vision), reasoning: bool(m.thinking) };
  return out;
}

async function readText(path: string): Promise<string | null> {
  try { return await readFile(path, 'utf8'); }
  catch (e) { if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return null; throw new GatewayError(503, 'client_file_unreadable', 'The client configuration file cannot be read.'); }
}
async function byokSetting(target: ClientTarget): Promise<boolean | null> {
  if (!target.settingsPath) return null;
  const text = await readText(target.settingsPath).catch(() => null);
  if (text === null) return false;
  return findJsoncBoolean(text, BYOK_NAME)?.value ?? false;
}

/**
 * Finds a top-level boolean property in JSONC text, skipping comments and strings, so a commented-out
 * line or the same text inside a string value is never taken for the setting.
 */
export function findJsoncBoolean(text: string, name: string): { start: number; end: number; value: boolean } | null {
  let depth = 0;
  let i = 0;
  const skip = () => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i]!)) i++;
      if (text.startsWith('//', i)) { const n = text.indexOf('\n', i); i = n < 0 ? text.length : n + 1; }
      else if (text.startsWith('/*', i)) { const n = text.indexOf('*/', i + 2); i = n < 0 ? text.length : n + 2; }
      else return;
    }
  };
  const string = (): string | null => {
    const start = i++;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i++;
    try { return JSON.parse(text.slice(start, i)) as string; } catch { return null; }
  };
  while (i < text.length) {
    skip();
    const c = text[i];
    if (c === undefined) break;
    if (c === '"') {
      const key = string();
      if (depth !== 1 || key !== name) continue;
      skip();
      if (text[i] !== ':') continue;
      i++;
      skip();
      const m = /^(true|false)\b/.exec(text.slice(i, i + 6));
      if (m) return { start: i, end: i + m[1]!.length, value: m[1] === 'true' };
      continue;
    }
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
    i++;
  }
  return null;
}

/** Keeps the newest few Gateway backups of a client file; older ones are deleted. */
async function pruneBackups(path: string, keep = 5): Promise<void> {
  const prefix = `${basename(path)}.ai-gateway.backup-`;
  const names = (await readdir(dirname(path)).catch(() => [] as string[])).filter(n => n.startsWith(prefix)).sort();
  for (const name of names.slice(0, Math.max(0, names.length - keep))) await unlink(join(dirname(path), name)).catch(() => {});
}
async function backupAndWrite(path: string, original: string | null, next: string, mode: number): Promise<string | null> {
  await mkdir(dirname(path), { recursive: true });
  let backup: string | null = null;
  // The backup is the exact text the change was planned against, not whatever is on disk by now.
  if (original !== null) { backup = `${path}.ai-gateway.backup-${new Date().toISOString().replace(/[:.]/g, '-')}`; await writeFile(backup, original, { mode }); }
  await writeFileAtomic(path, next, mode);
  await pruneBackups(path);
  return backup;
}

const BYOK_NAME = 'chat.agentHost.byokModels.enabled';
const BYOK_KEY = JSON.stringify(BYOK_NAME);
/**
 * Turns on chat.agentHost.byokModels.enabled in the VS Code user settings, on explicit confirmation.
 * settings.json is JSONC (comments, trailing commas), so it is edited as text: an existing value is
 * flipped in place, otherwise the key is inserted right after the opening brace. Nothing else changes;
 * the original file is backed up first.
 */
export async function enableByokSetting(target: ClientTarget): Promise<{ backup: string | null }> {
  if (!target.settingsPath) throw new GatewayError(400, 'client_kind_invalid', 'This client has no VS Code settings file.');
  const text = await readText(target.settingsPath);
  let next: string;
  if (text === null || !text.trim()) next = `{\n  ${BYOK_KEY}: true\n}\n`;
  else {
    const existing = findJsoncBoolean(text, BYOK_NAME);
    if (existing?.value === true) return { backup: null };
    if (existing) next = text.slice(0, existing.start) + 'true' + text.slice(existing.end);
    else {
      // The top-level object must open after nothing but whitespace and comments.
      const open = /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*\{/.exec(text);
      if (!open) throw new GatewayError(400, 'client_file_invalid', 'settings.json does not start with a JSON object; add the setting manually.');
      const at = open[0].length;
      const empty = /^\s*\}/.test(text.slice(at));
      const indent = /\n([ \t]+)"/.exec(text.slice(at))?.[1] ?? '  ';
      const eol = text.includes('\r\n') ? '\r\n' : '\n';
      next = text.slice(0, at) + `${eol}${indent}${BYOK_KEY}: true${empty ? '' : ','}` + text.slice(at);
    }
  }
  try { return { backup: await backupAndWrite(target.settingsPath, text, next, 0o644) }; }
  catch { throw new GatewayError(503, 'client_file_write_failed', 'Could not write VS Code settings; the original file was not changed.'); }
}

export async function planClient(target: ClientTarget, config: Config): Promise<ClientPlan> {
  return (await planFrom(target, config, await readText(target.path))).plan;
}
async function planFrom(target: ClientTarget, config: Config, text: string | null): Promise<{ plan: ClientPlan; next: unknown }> {
  const generated = clientConfigs(config);
  const ids = config.models.map(m => m.id);
  const base = { kind: target.kind, label: target.label, path: target.path, exists: text !== null, hash: sha(text), byokSetting: await byokSetting(target), existing: {} as ClientPlan['existing'] };
  let parsed: unknown = null;
  if (text !== null && text.trim()) {
    try { parsed = JSON.parse(text); base.existing = existingValues(target.kind, parsed); }
    catch { return { next: null, plan: { ...base, status: 'invalid', error: '文件不是严格 JSON（可能含注释或尾随逗号），无法在保留原内容的前提下自动修改，请手动合并。', upToDate: false, changes: emptyChanges(), preview: null } }; }
  }
  try {
    const { next, changes } = target.kind === 'cli' ? syncCli(parsed, generated, ids) : syncVscode(parsed, generated, ids);
    changes.omitted = generated.warnings;
    const preview = target.kind === 'cli'
      ? { providers: (next as { providers: unknown[] }).providers.filter(p => CLI_PROVIDERS.includes(String(object(p).name))), models: (next as { models: unknown[] }).models.filter(m => CLI_PROVIDERS.includes(String(object(m).provider))) }
      : (next as unknown[]).find(p => object(p).name === VSCODE_PROVIDER);
    const upToDate = text !== null && !changes.add.length && !changes.update.length && !changes.remove.length && same(JSON.parse(text), next);
    return { next, plan: { ...base, status: 'ok', error: null, upToDate, changes, preview } };
  } catch (e) {
    return { next: null, plan: { ...base, status: 'invalid', error: e instanceof GatewayError ? e.message : '无法解析该文件。', upToDate: false, changes: emptyChanges(), preview: null } };
  }
}

/** Writes the planned file after a timestamped backup. Refuses when the file changed since the preview. */
export async function applyClient(target: ClientTarget, config: Config, expectedHash: unknown): Promise<{ plan: ClientPlan; backup: string | null }> {
  // One read: the hash check, the merge and the backup all use the same text.
  const text = await readText(target.path);
  const { plan, next } = await planFrom(target, config, text);
  if (plan.status !== 'ok') throw new GatewayError(400, 'client_file_invalid', plan.error ?? 'The client file cannot be updated automatically.');
  if (typeof expectedHash !== 'string' || expectedHash !== plan.hash) throw new GatewayError(409, 'client_file_changed', 'The file changed since the preview. Review the new preview and confirm again.');
  let backup: string | null;
  try { backup = await backupAndWrite(target.path, text, JSON.stringify(next, null, 2) + '\n', 0o600); }
  catch { throw new GatewayError(503, 'client_file_write_failed', 'Could not write the client configuration; the original file was not changed.'); }
  return { plan: await planClient(target, config), backup };
}
