/**
 * Google Scholar and Google web search via Serper (google.serper.dev),
 * with a pool of API keys.
 *
 * Keys: SERPER_API_KEYS (comma, semicolon, whitespace or newline separated)
 * plus the single SERPER_API_KEY. Keys are used in order, so one account is
 * drained before the next is touched.
 *
 * Serper behaviour (checked against the live API, Nov 2026):
 *   - auth via X-API-KEY header; a bad key answers 403 "Unauthorized."
 *   - GET /account is free and returns { balance, rateLimit } (rateLimit = req/s)
 *   - /scholar honours as_ylo / as_yhi; it may return more rows than `num`
 * On 429 or an out-of-credits message the free /account call tells a spent
 * key (parked 24 h) apart from a momentary rate limit (parked 60 s).
 */
import axios, { AxiosError } from 'axios';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';

const BASE = process.env.SERPER_BASE_URL || 'https://google.serper.dev';
const TIMEOUT_MS = 30_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

type KeyState = { parkedUntil: number; invalid: boolean; reason?: string };

function parseKeys(): string[] {
  const raw = [process.env.SERPER_API_KEYS || '', process.env.SERPER_API_KEY || ''].join(',');
  return [...new Set(raw.split(/[\s,;]+/).map(k => k.trim()).filter(Boolean))];
}

function mask(key: string): string {
  return `…${key.slice(-4)}`;
}

export class SerperKeyPool {
  readonly keys: string[];
  private state: Map<string, KeyState>;

  constructor(keys: string[] = parseKeys()) {
    this.keys = keys;
    this.state = new Map(keys.map(k => [k, { parkedUntil: 0, invalid: false }]));
  }

  get size(): number { return this.keys.length; }

  current(now = Date.now()): string | undefined {
    return this.keys.find(k => {
      const s = this.state.get(k)!;
      return !s.invalid && s.parkedUntil <= now;
    });
  }

  markInvalid(key: string): void {
    const s = this.state.get(key);
    if (s) { s.invalid = true; s.reason = 'rejected by Serper (401/403)'; }
  }

  park(key: string, ms: number, reason: string): void {
    const s = this.state.get(key);
    if (s) { s.parkedUntil = Date.now() + ms; s.reason = reason; }
  }

  status(now = Date.now()): { configured: number; available: number; invalid: number; parked: number } {
    let invalid = 0, parked = 0;
    for (const s of this.state.values()) {
      if (s.invalid) invalid += 1;
      else if (s.parkedUntil > now) parked += 1;
    }
    return { configured: this.keys.length, available: this.keys.length - invalid - parked, invalid, parked };
  }

  describe(key: string): { invalid: boolean; parkedUntil: string | null; reason: string | null } {
    const s = this.state.get(key)!;
    return {
      invalid: s.invalid,
      parkedUntil: s.parkedUntil > Date.now() ? new Date(s.parkedUntil).toISOString() : null,
      reason: s.reason ?? null,
    };
  }
}

export const serperKeys = new SerperKeyPool();

const http = axios.create({ baseURL: BASE, timeout: TIMEOUT_MS, headers: { 'Content-Type': 'application/json' } });

/** Free call: returns { balance, rateLimit } without spending credits. */
async function accountInfo(key: string): Promise<{ balance?: number; rateLimit?: number }> {
  return (await http.get('/account', { headers: { 'X-API-KEY': key } })).data;
}

async function parkAfterQuotaError(pool: SerperKeyPool, key: string): Promise<void> {
  try {
    const info = await accountInfo(key);
    if (Number(info?.balance) <= 0) {
      pool.park(key, DAY, 'out of credits');
      return;
    }
  } catch {
    // Unknown: fall through to a short cooldown.
  }
  pool.park(key, MINUTE, 'rate limited');
}

/**
 * POST one Serper request, rotating keys on auth and quota errors.
 * `send` is injectable for tests.
 */
export async function serperRequest(
  path: string,
  body: Record<string, unknown>,
  pool: SerperKeyPool = serperKeys,
  send: (path: string, body: Record<string, unknown>, key: string) => Promise<any> =
    async (p, b, k) => (await http.post(p, b, { headers: { 'X-API-KEY': k } })).data,
  onQuota: (pool: SerperKeyPool, key: string) => Promise<void> = parkAfterQuotaError,
): Promise<any> {
  if (!pool.size) throw new Error('Serper is disabled until SERPER_API_KEYS is configured');
  const tried = new Set<string>();
  for (;;) {
    const key = pool.current();
    if (!key || tried.has(key)) {
      throw new Error('All configured Serper keys are out of credits, rate-limited, or invalid. Use serper_quota for details.');
    }
    tried.add(key);
    try {
      return await send(path, body, key);
    } catch (error) {
      const status = (error as AxiosError)?.response?.status;
      const msg = String((error as any)?.response?.data?.message ?? '');
      if (status === 401 || status === 403) { pool.markInvalid(key); continue; }
      if (status === 429 || /credit/i.test(msg)) { await onQuota(pool, key); continue; }
      if (msg) throw new Error(`Serper: ${msg}`);
      throw error;
    }
  }
}

function int(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(Math.floor(n), max)) : fallback;
}

function requireQuery(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('query is required');
  return value.trim();
}

export const SERPER_TOOLS: Tool[] = [
  {
    name: 'serper_search',
    description: 'Google web search through Serper — the general-purpose search tool. Use it for anything on the open web: current facts and news, official/government pages, company and product information, documentation, people and lab homepages, CVs, working papers, preprint pages, datasets, policy documents. Returns Google organic results plus the answer box / knowledge graph when Google shows one. Each call spends one Serper credit.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query. Google operators work, e.g. site:gov.cn, filetype:pdf, "exact phrase", -exclude.' },
        num: { type: 'number', description: 'Results to return, 1-20 (default 10)' },
        page: { type: 'number', description: 'Page number, starting at 1' },
        country: { type: 'string', description: 'Country code, e.g. us or cn (default us)' },
        language: { type: 'string', description: 'Interface language code, e.g. en or zh-cn' },
        time_range: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: 'Only results from the past day/week/month/year' },
      },
      required: ['query'],
    },
  },
  {
    name: 'serper_scholar_search',
    description: 'Search Google Scholar through Serper. Cheaper and faster than google_scholar_search (SerpApi) and good at very recent preprints (Research Square, SSRN, preprints.org) that OpenAlex has not indexed yet. Each call spends one Serper credit, so prefer the free OpenAlex/Crossref/Semantic Scholar tools for bulk work. Returns title, link, PDF link, publication info, year, cited-by count and Google Scholar cluster id. Does not support cited-by lists or author profiles — use google_scholar_search / google_scholar_author for those.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query. Google Scholar operators work, e.g. author:"X Ma" or source:"Lancet".' },
        year_from: { type: 'number', description: 'Earliest publication year' },
        year_to: { type: 'number', description: 'Latest publication year' },
        num: { type: 'number', description: 'Results to return, 1-20 (default 10)' },
        page: { type: 'number', description: 'Page number, starting at 1' },
        language: { type: 'string', description: 'Interface language code, e.g. en or zh-cn' },
      },
      required: ['query'],
    },
  },
  {
    name: 'serper_quota',
    description: 'Show remaining Serper credits and rate limit for each configured key (keys masked). Uses the free Serper account endpoint and spends no credits.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: { type: 'object', properties: {} },
  },
];

export async function serperScholarSearch(params: any): Promise<unknown> {
  const num = int(params.num, 10, 1, 20);
  const body: Record<string, unknown> = { q: requireQuery(params.query), num, page: int(params.page, 1, 1, 100) };
  if (params.year_from) body.as_ylo = int(params.year_from, 0, 1000, 3000);
  if (params.year_to) body.as_yhi = int(params.year_to, 0, 1000, 3000);
  if (params.language) body.hl = String(params.language);
  const data = await serperRequest('/scholar', body);
  return {
    query: { q: body.q, year_from: body.as_ylo ?? null, year_to: body.as_yhi ?? null, page: body.page },
    // Serper can return more rows than requested; honour `num`.
    results: (data.organic || []).slice(0, num).map((r: any) => ({
      position: r.position ?? null,
      title: r.title,
      link: r.link ?? null,
      pdf_url: r.pdfUrl ?? null,
      html_url: r.htmlUrl ?? null,
      publication_info: r.publicationInfo ?? null,
      year: r.year ?? null,
      cited_by: r.citedBy ?? null,
      versions: r.versions ?? null,
      snippet: r.snippet ?? null,
      result_id: r.id ?? null,
      cluster_id: r.clusterId ?? null,
    })),
  };
}

const TBS: Record<string, string> = { day: 'qdr:d', week: 'qdr:w', month: 'qdr:m', year: 'qdr:y' };

export async function serperSearch(params: any): Promise<unknown> {
  const num = int(params.num, 10, 1, 20);
  const body: Record<string, unknown> = { q: requireQuery(params.query), num, page: int(params.page, 1, 1, 100) };
  if (params.country) body.gl = String(params.country).toLowerCase();
  if (params.language) body.hl = String(params.language);
  if (params.time_range && TBS[params.time_range]) body.tbs = TBS[params.time_range];
  const data = await serperRequest('/search', body);
  return {
    query: { q: body.q, page: body.page, time_range: params.time_range ?? null },
    answer_box: data.answerBox ?? undefined,
    knowledge_graph: data.knowledgeGraph ? { title: data.knowledgeGraph.title, type: data.knowledgeGraph.type, description: data.knowledgeGraph.description, website: data.knowledgeGraph.website } : undefined,
    results: (data.organic || []).slice(0, num).map((r: any) => ({
      position: r.position ?? null,
      title: r.title,
      link: r.link,
      snippet: r.snippet ?? null,
      date: r.date ?? null,
    })),
  };
}

export async function serperQuota(): Promise<unknown> {
  const keys = await Promise.all(serperKeys.keys.map(async key => {
    try {
      const info = await accountInfo(key);
      return { key: mask(key), balance: info.balance ?? null, rate_limit_per_second: info.rateLimit ?? null, ...serperKeys.describe(key) };
    } catch (error) {
      return { key: mask(key), error: `account lookup failed (${(error as AxiosError)?.response?.status ?? 'network'})`, ...serperKeys.describe(key) };
    }
  }));
  const total = keys.reduce((sum, k: any) => sum + (Number(k.balance) || 0), 0);
  return { total_credits_left: total, keys };
}

export function serperStatus(): Record<string, unknown> {
  return { enabled: serperKeys.size > 0, apiKeys: serperKeys.status() };
}
