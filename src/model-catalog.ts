import { isChatProtocol } from './config.ts';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { Model } from './config.ts';

const flag = z.boolean().nullable();
const entrySchema = z.object({
  baseModels: z.array(z.string().min(1)).min(1),
  contextWindow: z.number().int().positive().optional(),
  // Published separately for some models; otherwise derived as context window minus max output.
  maxInput: z.number().int().positive().optional(),
  maxOutput: z.number().int().positive().optional(),
  capabilities: z.object({ tools: flag, vision: flag, reasoning: flag }).strict(),
  // Protocols on which the published capabilities hold (for example, tools only on Responses).
  protocols: z.array(z.enum(['messages', 'responses'])).optional(),
  sourceUrl: z.url(),
  retrievedAt: z.iso.date(),
  note: z.string().max(500).optional(),
}).strict();
export type CatalogEntry = z.infer<typeof entrySchema>;
export const catalogSchema = z.array(entrySchema);

export interface CatalogValues {
  limits: Model['limits']; capabilities: Model['capabilities'];
  inputDerived: boolean; sourceUrl: string; retrievedAt: string; note: string | null; matched: string;
}
export interface CatalogFill { fields: string[]; sourceUrl: string; retrievedAt: string; inputDerived: boolean; matched: string }

export async function loadCatalog(path = process.env.GATEWAY_MODEL_CATALOG ?? 'config/model-catalog.json'): Promise<CatalogEntry[]> {
  try { return catalogSchema.parse(JSON.parse(await readFile(path, 'utf8'))); }
  catch (e) { if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return []; throw e; }
}

/**
 * Finds the published specification for a base model. A deployment-style suffix ("-1", "-2026-12-11")
 * after a known name still matches; the longest known name wins, so "claude-opus-5-5-fast" never
 * falls back to "claude-opus-5-5" and "gpt-6.3-astra" never matches "gpt-6.3".
 */
export function matchCatalog(catalog: readonly CatalogEntry[], baseModel: string, protocol: Model['protocol']): CatalogValues | null {
  // The catalog covers chat models; media models have no token limits or chat capabilities to fill.
  if (!isChatProtocol(protocol)) return null;
  const name = baseModel.toLowerCase();
  let best: { entry: CatalogEntry; key: string } | null = null;
  for (const entry of catalog) for (const key of entry.baseModels.map(k => k.toLowerCase())) {
    const fits = name === key || (name.startsWith(`${key}-`) && /^[0-9][0-9-]*$/.test(name.slice(key.length + 1)));
    if (fits && (!best || key.length > best.key.length)) best = { entry, key };
  }
  if (!best) return null;
  const e = best.entry;
  // Published capabilities apply only on the listed protocols; elsewhere they stay unknown.
  const applies = !e.protocols || e.protocols.includes(protocol);
  return {
    limits: { input: e.maxInput ?? (e.contextWindow && e.maxOutput && e.contextWindow > e.maxOutput ? e.contextWindow - e.maxOutput : null), output: e.maxOutput ?? null },
    capabilities: applies ? { ...e.capabilities } : { tools: null, vision: null, reasoning: null },
    inputDerived: e.maxInput === undefined && !!e.contextWindow && !!e.maxOutput, sourceUrl: e.sourceUrl, retrievedAt: e.retrievedAt, note: e.note ?? null, matched: best.key,
  };
}

/** Fills only the unknown (null) limits and capabilities of a model from the catalog. Returns what was filled. */
export function fillFromCatalog(model: Model, catalog: readonly CatalogEntry[]): CatalogFill | null {
  const v = matchCatalog(catalog, model.baseModel, model.protocol);
  if (!v) return null;
  const fields: string[] = [];
  for (const k of ['input', 'output'] as const) if (model.limits[k] === null && v.limits[k] !== null) { model.limits = { ...model.limits, [k]: v.limits[k] }; fields.push(k); }
  for (const k of ['tools', 'vision', 'reasoning'] as const) if (model.capabilities[k] === null && v.capabilities[k] !== null) { model.capabilities = { ...model.capabilities, [k]: v.capabilities[k] }; fields.push(k); }
  return fields.length ? { fields, sourceUrl: v.sourceUrl, retrievedAt: v.retrievedAt, inputDerived: v.inputDerived && fields.includes('input'), matched: v.matched } : null;
}
