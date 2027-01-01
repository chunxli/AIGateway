import { readFile } from 'node:fs/promises';
import { GatewayError } from './providers.ts';
import { writeFileAtomic } from './atomic-file.ts';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { catalogSchema, loadCatalog, type CatalogEntry } from './model-catalog.ts';

/**
 * Microsoft Learn pages that list Foundry model specifications. Only these fixed public pages are
 * read (as Markdown), so nothing user-controlled is fetched.
 */
export const DOC_SOURCES = [
  'https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/models-sold-directly-by-azure',
  'https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/claude-models',
  'https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/models-from-partners',
] as const;
const MAX_PAGE = 4 * 1024 * 1024;

const num = (s: string): number | null => {
  // "1,050,000", "400,000Input…", "1M", "128K"; a unit letter must not start a word ("Input").
  const m = /^\s*(\d[\d,]*(?:\.\d+)?)(?:\s*([KkMm])(?![A-Za-z]))?/.exec(s);
  if (!m) return null;
  const unit = (m[2] ?? '').toLowerCase();
  const n = Number(m[1]!.replace(/,/g, '')) * (unit === 'm' ? 1_000_000 : unit === 'k' ? 1000 : 1);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
};
const plain = (s: string) => s.replace(/<br\s*\/?>/gi, '\n').replace(/\*\*/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\^[^^]*\^/g, '').replace(/&nbsp;/g, ' ').trim();
const slug = (heading: string) => heading.replace(/^#+\s*/, '').toLowerCase().replace(/[^a-z0-9 -]/g, '').trim().replace(/\s+/g, '-');
function field(text: string, label: RegExp): string | null {
  // "- **Label:** value  - **Next:**" (bold removed by plain()) or a value up to the next "- X:" item.
  const m = new RegExp(`${label.source}\\s*:\\s*([^\\n]*?)(?=\\s+-\\s+[A-Z][A-Za-z ()]*:|\\n|$)`, 'i').exec(text);
  return m ? m[1]!.trim() : null;
}

interface Partial { names: string[]; contextWindow: number | null; maxInput: number | null; maxOutput: number | null; tools: boolean | null; vision: boolean | null; reasoning: boolean | null; responsesOnly: boolean; sourceUrl: string }

/** Parses the model tables of one Microsoft Learn page (Markdown). Rows that are not text models are skipped. */
export function parseModelPage(markdown: string, url: string): Partial[] {
  const lines = markdown.split(/\r?\n/);
  const out: Partial[] = [];
  // Several rows for one model on a page are versions, newest first: only the first is used.
  const seen = new Set<string>();
  let anchor = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^#{2,4}\s/.test(line)) { anchor = slug(line); continue; }
    if (!line.startsWith('|') || !/^\|\s*:?-{3,}/.test(lines[i + 1] ?? '')) continue;
    const cells = (l: string) => l.replace(/^\|/, '').replace(/\|\s*$/, '').split('|').map(c => c.trim());
    const header = cells(line).map(h => plain(h).toLowerCase());
    const col = (re: RegExp) => header.findIndex(h => re.test(h));
    const modelCol = col(/^models?( id)?$/), ctxCol = col(/context window/), outCol = col(/^max output/), descCol = col(/description|capabilities/), typeCol = col(/^type/);
    i += 2;
    for (; i < lines.length && lines[i]!.startsWith('|'); i++) {
      if (modelCol < 0) continue;
      const row = cells(lines[i]!);
      const nameCell = row[modelCol] ?? '';
      const name = /`([A-Za-z0-9][A-Za-z0-9._-]*)`/.exec(nameCell)?.[1];
      if (!name || /retired/i.test(nameCell) || seen.has(name.toLowerCase())) continue;
      const desc = plain(row[descCol] ?? '');
      const type = plain(row[typeCol] ?? '');
      const ctxText = plain(row[ctxCol] ?? '');
      const p: Partial = { names: [name], contextWindow: null, maxInput: null, maxOutput: null, tools: null, vision: null, reasoning: null, responsesOnly: false, sourceUrl: anchor ? `${url}#${anchor}` : url };
      // "1,050,000 Input: 922,000Output: 128,000" or "1M / 128K" or "128,000".
      if (ctxText) {
        p.contextWindow = num(ctxText);
        const input = /Input:\s*([\d,]+)/i.exec(ctxText), output = /Output:\s*([\d,]+)/i.exec(ctxText), slash = /\/\s*([\d,.]+\s*[KkMm]?)/.exec(ctxText);
        if (input) p.maxInput = num(input[1]!);
        if (output) p.maxOutput = num(output[1]!);
        else if (slash) p.maxOutput = num(slash[1]!);
      }
      if (outCol >= 0) p.maxOutput = num(plain(row[outCol] ?? '')) ?? p.maxOutput;
      const inputField = field(desc, /Input/), outputField = field(desc, /Output/);
      const ctxField = field(desc, /Context (?:window|length)/);
      if (ctxField && p.contextWindow === null) p.contextWindow = num(ctxField);
      if (outputField) {
        // Only text-producing models belong in a chat/agent catalog (skip images, vectors, audio).
        if (!/text/i.test(outputField)) continue;
        const n = /\(\s*(?:up to\s*)?(\d[\d,.]*\s*[KkMm]?)\s*(?:max\s*)?tokens?/i.exec(outputField);
        if (n && p.maxOutput === null) p.maxOutput = num(n[1]!);
      } else if (/embedding|image generation|text-to-image|rerank|speech|audio|video/i.test(type)) continue;
      if (inputField) {
        const n = /\(\s*([\d,.]+\s*[KkMm]?)\s*tokens?/i.exec(inputField);
        if (n && p.maxInput === null) p.maxInput = num(n[1]!);
        p.vision = /image/i.test(inputField);
      }
      if (/text and images? input|image and text input|text, image|image input|image processing|text and image/i.test(desc)) p.vision = true;
      const tool = field(desc, /Tool calling/);
      if (tool) { p.tools = !/^no\b/i.test(tool); if (/responses api only/i.test(tool)) p.responsesOnly = true; }
      else if (/functions?\s*(,|and|&)\s*tools|function calling|tool use/i.test(desc)) {
        p.tools = true;
        if (/tool calling \(responses api only\)|tools?,? and parallel tool calling \(responses api only\)/i.test(desc)) p.responsesOnly = true;
      }
      if (/reasoning|thinking/i.test(desc) || /reasoning/i.test(type)) p.reasoning = true;
      if (p.contextWindow === null && p.maxInput === null && p.maxOutput === null) continue;
      seen.add(name.toLowerCase());
      out.push(p);
    }
    i--;
  }
  return out;
}

/**
 * Merges rows for the same model across pages and tables: the first value found for each field
 * wins, later rows only fill what is still unknown. Returns catalog entries keyed by model name.
 */
export function toCatalog(rows: Partial[], retrievedAt: string): CatalogEntry[] {
  const byName = new Map<string, Partial>();
  for (const r of rows) {
    const key = r.names[0]!.toLowerCase();
    const cur = byName.get(key);
    if (!cur) { byName.set(key, { ...r, names: [key] }); continue; }
    for (const k of ['contextWindow', 'maxInput', 'maxOutput', 'tools', 'vision', 'reasoning'] as const) if (cur[k] === null && r[k] !== null) (cur as unknown as Record<string, unknown>)[k] = r[k];
    cur.responsesOnly ||= r.responsesOnly;
  }
  const entries: CatalogEntry[] = [];
  for (const [name, r] of byName) {
    const entry = {
      baseModels: [name],
      ...(r.contextWindow !== null ? { contextWindow: r.contextWindow } : {}),
      ...(r.maxInput !== null ? { maxInput: r.maxInput } : {}),
      ...(r.maxOutput !== null ? { maxOutput: r.maxOutput } : {}),
      capabilities: { tools: r.tools, vision: r.vision, reasoning: r.reasoning },
      ...(r.responsesOnly ? { protocols: ['responses' as const] } : {}),
      sourceUrl: r.sourceUrl, retrievedAt, note: 'Parsed from Microsoft Learn.',
    };
    const parsed = catalogSchema.element.safeParse(entry);
    if (parsed.success) entries.push(parsed.data);
  }
  return entries.sort((a, b) => a.baseModels[0]!.localeCompare(b.baseModels[0]!));
}

/** Downloads the fixed Microsoft Learn pages as Markdown and builds catalog entries. */
export async function fetchCatalogFromDocs(fetcher: typeof fetch = fetch, now = new Date()): Promise<{ entries: CatalogEntry[]; pages: { url: string; ok: boolean; models: number }[] }> {
  // The pages are independent: read them at the same time, keeping results in source order.
  const results = await Promise.all(DOC_SOURCES.map(async url => {
    try {
      const r = await fetcher(`${url}?accept=text/markdown`, { headers: { accept: 'text/markdown', 'user-agent': 'AIGateway-model-catalog' }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error(String(r.status));
      const text = await r.text();
      if (text.length > MAX_PAGE) throw new Error('too large');
      const parsed = parseModelPage(text, url);
      return { rows: parsed, page: { url, ok: true, models: parsed.length } };
    } catch { return { rows: [] as Partial[], page: { url, ok: false, models: 0 } }; }
  }));
  const rows = results.flatMap(r => r.rows);
  const pages = results.map(r => r.page);
  return { entries: toCatalog(rows, now.toISOString().slice(0, 10)), pages };
}

/**
 * The bundled catalog (shipped in the repository) plus an optional local catalog refreshed from the
 * documentation in the Portal. Local entries take precedence for the same model name.
 */
export class ModelCatalogStore {
  bundled: CatalogEntry[] = [];
  local: CatalogEntry[] = [];
  updatedAt: string | null = null;
  pages: { url: string; ok: boolean; models: number }[] = [];
  private refreshing: Promise<{ added: string[]; changed: string[] }> | null = null;
  private readonly localPath: string;
  private readonly fetcher: typeof fetch;
  constructor(localPath: string, fetcher: typeof fetch = fetch) { this.localPath = localPath; this.fetcher = fetcher; }
  static async load(bundledPath: string, localPath: string, fetcher?: typeof fetch): Promise<ModelCatalogStore> {
    const s = new ModelCatalogStore(localPath, fetcher);
    s.bundled = await loadCatalog(bundledPath);
    try {
      const saved = JSON.parse(await readFile(localPath, 'utf8')) as { updatedAt?: unknown; entries?: unknown };
      s.local = catalogSchema.parse(saved.entries);
      s.updatedAt = typeof saved.updatedAt === 'string' ? saved.updatedAt : null;
    } catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e; }
    return s;
  }
  entries(): CatalogEntry[] {
    const local = new Set(this.local.flatMap(e => e.baseModels.map(n => n.toLowerCase())));
    return [...this.local, ...this.bundled.filter(e => !e.baseModels.some(n => local.has(n.toLowerCase())))];
  }
  state() { return { bundled: this.bundled.length, local: this.local.length, total: this.entries().length, updatedAt: this.updatedAt, refreshing: !!this.refreshing, sources: [...DOC_SOURCES], pages: this.pages }; }
  /** Reads the documentation and keeps the result locally. Nothing changes unless every page was read. */
  refresh(): Promise<{ added: string[]; changed: string[] }> {
    this.refreshing ??= (async () => {
      const before = new Map(this.entries().map(e => [e.baseModels[0]!.toLowerCase(), JSON.stringify({ ...e, retrievedAt: '', sourceUrl: '', note: '' })]));
      const { entries, pages } = await fetchCatalogFromDocs(this.fetcher);
      this.pages = pages;
      if (pages.some(p => !p.ok) || !entries.length) throw new GatewayError(502, 'catalog_fetch_failed', '无法读取全部 Microsoft Learn 页面（网络或页面变化），目录未更改。');
      const updatedAt = new Date().toISOString();
      try { await writeFileAtomic(this.localPath, JSON.stringify({ updatedAt, entries }, null, 2)); }
      catch { throw new GatewayError(503, 'catalog_persistence_failed', 'Could not save the model catalog; nothing was changed.'); }
      this.local = entries; this.updatedAt = updatedAt;
      const added: string[] = [], changed: string[] = [];
      for (const e of this.entries()) {
        const key = e.baseModels[0]!.toLowerCase();
        const prev = before.get(key);
        if (prev === undefined) added.push(key);
        else if (prev !== JSON.stringify({ ...e, retrievedAt: '', sourceUrl: '', note: '' })) changed.push(key);
      }
      return { added, changed };
    })().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }
}

async function run(): Promise<void> {
  // npm run catalog:update -- rebuilds config/model-catalog.json from the current documentation.
  const target = resolve(process.argv[2] ?? 'config/model-catalog.json');
  const { entries, pages } = await fetchCatalogFromDocs();
  for (const p of pages) console.log(`${p.ok ? 'ok    ' : 'FAILED'} ${p.models.toString().padStart(3)} rows  ${p.url}`);
  if (pages.some(p => !p.ok) || !entries.length) { console.error('Not all pages could be read; the catalog was not changed.'); process.exitCode = 1; return; }
  const before = await readFile(target, 'utf8').then(t => catalogSchema.parse(JSON.parse(t)).length).catch(() => 0);
  await writeFileAtomic(target, JSON.stringify(entries, null, 2) + '\n', 0o644);
  console.log(`Wrote ${entries.length} models (was ${before}) to ${target}.`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await run();
