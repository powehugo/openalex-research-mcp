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
 *   - Google gives 10 organic results per request; the free plan refuses a
 *     query with operators when num > 10 ("Query pattern not allowed for free
 *     accounts"), so num > 10 is fetched as several 10-result pages.
 * Requests are paced per key (5 req/s per key). On 429 or an out-of-credits
 * message the free /account call tells a spent key (parked 24 h) apart from a
 * momentary rate limit (cooled for 1.5 s, then waited out, not reported).
 */
import axios, { AxiosError } from 'axios';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { interleave, normalizeKey, splitOrQuery, SPLIT_OR_PARAM, type OrSplit } from './or-split.js';

const BASE = process.env.SERPER_BASE_URL || 'https://google.serper.dev';
const TIMEOUT_MS = 30_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Serper allows 5 requests/second per key; keep a little under that. */
const MIN_INTERVAL_MS = Number(process.env.SERPER_MIN_INTERVAL_MS) || 220;
/** Short cooldown after a per-second rate-limit 429 on a key that still has credits. */
const RATE_LIMIT_COOLDOWN_MS = 1_500;
/** How long one request may keep waiting for a key before giving up. */
const MAX_WAIT_MS = 20_000;
/** Google returns at most 10 organic results per request. */
export const PAGE_SIZE = 10;
export const MAX_NUM = 20;

type KeyState = {
  parkedUntil: number;   // long park: out of credits
  coolUntil: number;     // short cooldown: per-second rate limit
  nextSlot: number;      // earliest start time for the next request on this key
  invalid: boolean;
  reason?: string;
};

function parseKeys(): string[] {
  const raw = [process.env.SERPER_API_KEYS || '', process.env.SERPER_API_KEY || ''].join(',');
  return [...new Set(raw.split(/[\s,;]+/).map(k => k.trim()).filter(Boolean))];
}

function mask(key: string): string {
  return `…${key.slice(-4)}`;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export class SerperKeyPool {
  readonly keys: string[];
  readonly minIntervalMs: number;
  private state: Map<string, KeyState>;

  constructor(keys: string[] = parseKeys(), minIntervalMs = MIN_INTERVAL_MS) {
    this.keys = keys;
    this.minIntervalMs = minIntervalMs;
    this.state = new Map(keys.map(k => [k, { parkedUntil: 0, coolUntil: 0, nextSlot: 0, invalid: false }]));
  }

  get size(): number { return this.keys.length; }

  private usable(key: string, now: number): boolean {
    const s = this.state.get(key)!;
    return !s.invalid && s.parkedUntil <= now;
  }

  /** First usable key in order (ignores short cooldowns and pacing). */
  current(now = Date.now()): string | undefined {
    return this.keys.find(k => this.usable(k, now));
  }

  /**
   * Reserve the next request slot. Keys are tried in order, so one account is
   * drained before the next; a later key is only used when the earlier ones
   * are busy (burst) or cooling down. Returns undefined when no key can ever
   * serve (all invalid or out of credits).
   */
  reserve(now = Date.now()): { key: string; waitMs: number } | undefined {
    const candidates = this.keys.filter(k => this.usable(k, now));
    if (!candidates.length) return undefined;
    const readyAt = (k: string) => {
      const s = this.state.get(k)!;
      return Math.max(s.coolUntil, s.nextSlot, now);
    };
    const key = candidates.find(k => readyAt(k) <= now)
      ?? candidates.reduce((best, k) => (readyAt(k) < readyAt(best) ? k : best));
    const start = readyAt(key);
    this.state.get(key)!.nextSlot = start + this.minIntervalMs;
    return { key, waitMs: start - now };
  }

  markInvalid(key: string): void {
    const s = this.state.get(key);
    if (s) { s.invalid = true; s.reason = 'rejected by Serper (401/403)'; }
  }

  park(key: string, ms: number, reason: string): void {
    const s = this.state.get(key);
    if (s) { s.parkedUntil = Date.now() + ms; s.reason = reason; }
  }

  cool(key: string, ms: number): void {
    const s = this.state.get(key);
    if (s) s.coolUntil = Math.max(s.coolUntil, Date.now() + ms);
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
      reason: s.parkedUntil > Date.now() || s.invalid ? (s.reason ?? null) : null,
    };
  }
}

export const serperKeys = new SerperKeyPool();

const http = axios.create({ baseURL: BASE, timeout: TIMEOUT_MS, headers: { 'Content-Type': 'application/json' } });

/** Free call: returns { balance, rateLimit } without spending credits. */
async function accountInfo(key: string): Promise<{ balance?: number; rateLimit?: number }> {
  return (await http.get('/account', { headers: { 'X-API-KEY': key } })).data;
}

/**
 * After a 429 or credit error: a key with no credits left is parked for a
 * day; a key that still has credits only hit the per-second limit and cools
 * down briefly, then serves again.
 */
async function parkAfterQuotaError(pool: SerperKeyPool, key: string): Promise<void> {
  try {
    const info = await accountInfo(key);
    if (Number(info?.balance) <= 0) {
      pool.park(key, DAY, 'out of credits');
      return;
    }
  } catch {
    // Unknown: treat as a momentary rate limit.
  }
  pool.cool(key, RATE_LIMIT_COOLDOWN_MS);
}

/** Serper's refusal of some queries on free accounts is not a key problem. */
export function explainSerperMessage(msg: string): string {
  if (/pattern not allowed/i.test(msg)) {
    return `Serper: ${msg} Serper's free plan refuses a query with operators (OR, quotes, site:, etc.) when more than 10 results are asked for in one request. This is not a key or quota problem. The gateway now requests 10 results at a time, so retry with num of 10 or less, or simplify the operators.`;
  }
  return `Serper: ${msg}`;
}

/**
 * POST one Serper request. Requests are paced per key; keys rotate on auth
 * and quota errors; a short rate limit is waited out rather than reported.
 * `send` and `onQuota` are injectable for tests.
 */
export async function serperRequest(
  path: string,
  body: Record<string, unknown>,
  pool: SerperKeyPool = serperKeys,
  send: (path: string, body: Record<string, unknown>, key: string) => Promise<any> =
    async (p, b, k) => (await http.post(p, b, { headers: { 'X-API-KEY': k } })).data,
  onQuota: (pool: SerperKeyPool, key: string) => Promise<void> = parkAfterQuotaError,
  maxWaitMs = MAX_WAIT_MS,
): Promise<any> {
  if (!pool.size) throw new Error('Serper is disabled until SERPER_API_KEYS is configured');
  const deadline = Date.now() + maxWaitMs;
  const maxAttempts = pool.size * 4 + 2;
  for (let attempt = 0; ; attempt++) {
    const slot = pool.reserve();
    if (!slot) {
      throw new Error('All configured Serper keys are out of credits or invalid. Use serper_quota for details.');
    }
    if (attempt >= maxAttempts || Date.now() + slot.waitMs > deadline) {
      throw new Error(`Serper kept rate-limiting for ${Math.round(maxWaitMs / 1000)} s across ${pool.size} key(s). This is a temporary limit; try again shortly or use serper_quota for details.`);
    }
    if (slot.waitMs > 0) await sleep(slot.waitMs);
    try {
      return await send(path, body, slot.key);
    } catch (error) {
      const status = (error as AxiosError)?.response?.status;
      const msg = String((error as any)?.response?.data?.message ?? '');
      if (status === 401 || status === 403) { pool.markInvalid(slot.key); continue; }
      if (status === 429 || /credit/i.test(msg)) { await onQuota(pool, slot.key); continue; }
      if (msg) throw new Error(explainSerperMessage(msg));
      throw error;
    }
  }
}

/**
 * Fetch `num` organic results starting at result page `page` (in units of
 * `num`), requesting at most 10 per call and merging, since Google returns
 * 10 per page and Serper's free plan refuses larger pages for some queries.
 */
export async function serperPaged(
  path: string,
  base: Record<string, unknown>,
  num: number,
  page: number,
  request: (path: string, body: Record<string, unknown>) => Promise<any> = (p, b) => serperRequest(p, b),
): Promise<{ first: any; organic: any[]; requests: number }> {
  const offset = (page - 1) * num;
  const firstPage = Math.floor(offset / PAGE_SIZE) + 1;
  const lastPage = Math.floor((offset + num - 1) / PAGE_SIZE) + 1;
  const pages = Array.from({ length: lastPage - firstPage + 1 }, (_, i) => firstPage + i);
  const responses = await Promise.all(pages.map(p => request(path, { ...base, num: PAGE_SIZE, page: p })));
  // Scholar can return more than 10 rows; keep exactly one page's worth each.
  const all = responses.flatMap(r => (r?.organic || []).slice(0, PAGE_SIZE));
  const skip = offset - (firstPage - 1) * PAGE_SIZE;
  return { first: responses[0] ?? {}, organic: all.slice(skip, skip + num), requests: pages.length };
}

function int(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(Math.floor(n), max)) : fallback;
}

function requireQuery(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('query is required');
  return value.trim();
}

const NUM_DESCRIPTION = `Results per query, 1-${MAX_NUM} (default 10). Google gives 10 per request, so 11-${MAX_NUM} fetches two pages and costs 2 credits.`;

export const SERPER_TOOLS: Tool[] = [
  {
    name: 'serper_search',
    description: 'Google web search through Serper — the general-purpose search tool. Use it for anything on the open web: current facts and news, official/government pages, company and product information, documentation, people and lab homepages, CVs, working papers, preprint pages, datasets, policy documents. Returns Google organic results plus the answer box / knowledge graph when Google shows one. Each Google request spends one Serper credit; OR alternatives are split into separate requests (see split_or).',
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query. Google operators work, e.g. site:gov.cn, filetype:pdf, "exact phrase", -exclude, A OR B.' },
        num: { type: 'number', description: NUM_DESCRIPTION },
        page: { type: 'number', description: 'Page number, starting at 1 (pages are num results long)' },
        country: { type: 'string', description: 'Country code, e.g. us or cn (default us)' },
        language: { type: 'string', description: 'Interface language code, e.g. en or zh-cn' },
        time_range: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: 'Only results from the past day/week/month/year' },
        split_or: { ...SPLIT_OR_PARAM, description: `${SPLIT_OR_PARAM.description} Google ranks the more common alternative first and crowds out the rarer one, which splitting avoids. Each sub-query costs its own credit.` },
      },
      required: ['query'],
    },
  },
  {
    name: 'serper_scholar_search',
    description: 'Search Google Scholar through Serper. Cheaper and faster than google_scholar_search (SerpApi) and good at very recent preprints (Research Square, SSRN, preprints.org) that OpenAlex has not indexed yet. Each Google request spends one Serper credit, so prefer the free OpenAlex/Crossref/Semantic Scholar tools for bulk work. OR alternatives are split into separate requests (see split_or). Returns title, link, PDF link, publication info, year, cited-by count and Google Scholar cluster id. Does not support cited-by lists or author profiles — use google_scholar_search / google_scholar_author for those.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query. Google Scholar operators work, e.g. author:"X Ma", source:"Lancet", "exact phrase", A OR B.' },
        year_from: { type: 'number', description: 'Earliest publication year' },
        year_to: { type: 'number', description: 'Latest publication year' },
        num: { type: 'number', description: NUM_DESCRIPTION },
        page: { type: 'number', description: 'Page number, starting at 1 (pages are num results long)' },
        language: { type: 'string', description: 'Interface language code, e.g. en or zh-cn' },
        split_or: { ...SPLIT_OR_PARAM, description: `${SPLIT_OR_PARAM.description} Google Scholar ranks the more common alternative first and crowds out the rarer one, which splitting avoids. Each sub-query costs its own credit.` },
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

type Paged = (path: string, base: Record<string, unknown>, num: number, page: number) => Promise<{ first: any; organic: any[]; requests: number }>;

/**
 * Run a query, split on OR unless split_or is false, and merge the results.
 * `map` turns a raw organic row into the tool's result shape; `key` gives the
 * de-duplication key of a mapped result.
 */
async function runQuery(
  params: any,
  path: string,
  base: Record<string, unknown>,
  num: number,
  page: number,
  map: (row: any) => Record<string, unknown>,
  key: (row: Record<string, unknown>) => string | undefined,
  paged: Paged,
): Promise<{ first: any; results: Record<string, unknown>[]; split?: Record<string, unknown> }> {
  const q = String(base.q);
  const plan = params.split_or === false ? { queries: [q], split: false } as OrSplit : splitOrQuery(q);
  if (!plan.split) {
    const { first, organic } = await paged(path, base, num, page);
    const out: { first: any; results: Record<string, unknown>[]; split?: Record<string, unknown> } = { first, results: organic.map(map) };
    if (plan.reason) out.split = { applied: false, reason: `${plan.reason}; sent to Google unchanged` };
    return out;
  }
  const settled = await Promise.allSettled(plan.queries.map(sub => paged(path, { ...base, q: sub }, num, page)));
  const ok = settled.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<Paged>>> => r.status === 'fulfilled');
  if (!ok.length) throw (settled[0] as PromiseRejectedResult).reason;
  const lists = settled.map(r => (r.status === 'fulfilled' ? r.value.organic.map(map) : []));
  const merged = interleave(lists, key).map(({ item, matched }) => ({
    ...item,
    matched_queries: matched.map(i => plan.queries[i]),
  }));
  return {
    first: ok[0].value.first,
    results: merged,
    split: {
      applied: true,
      note: 'Each OR alternative was searched separately (up to num results each); results are interleaved and de-duplicated.',
      sub_queries: settled.map((r, i) => (r.status === 'fulfilled'
        ? { query: plan.queries[i], results: r.value.organic.length }
        : { query: plan.queries[i], error: String((r.reason as Error)?.message ?? r.reason) })),
    },
  };
}

export async function serperScholarSearch(params: any, paged: Paged = serperPaged): Promise<unknown> {
  const num = int(params.num, 10, 1, MAX_NUM);
  const page = int(params.page, 1, 1, 100);
  const base: Record<string, unknown> = { q: requireQuery(params.query) };
  if (params.year_from) base.as_ylo = int(params.year_from, 0, 1000, 3000);
  if (params.year_to) base.as_yhi = int(params.year_to, 0, 1000, 3000);
  if (params.language) base.hl = String(params.language);
  const { results, split } = await runQuery(params, '/scholar', base, num, page, (r: any) => ({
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
  }), r => (r.cluster_id ? `c:${r.cluster_id}` : normalizeKey(r.link) ?? normalizeKey(r.title)), paged);
  return {
    query: { q: base.q, year_from: base.as_ylo ?? null, year_to: base.as_yhi ?? null, page, num },
    ...(split ? { split_or: split } : {}),
    results,
  };
}

const TBS: Record<string, string> = { day: 'qdr:d', week: 'qdr:w', month: 'qdr:m', year: 'qdr:y' };

export async function serperSearch(params: any, paged: Paged = serperPaged): Promise<unknown> {
  const num = int(params.num, 10, 1, MAX_NUM);
  const page = int(params.page, 1, 1, 100);
  const base: Record<string, unknown> = { q: requireQuery(params.query) };
  if (params.country) base.gl = String(params.country).toLowerCase();
  if (params.language) base.hl = String(params.language);
  if (params.time_range && TBS[params.time_range]) base.tbs = TBS[params.time_range];
  const { first, results, split } = await runQuery(params, '/search', base, num, page, (r: any) => ({
    position: r.position ?? null,
    title: r.title,
    link: r.link,
    snippet: r.snippet ?? null,
    date: r.date ?? null,
  }), r => normalizeKey(r.link), paged);
  return {
    query: { q: base.q, page, num, time_range: params.time_range ?? null },
    ...(split ? { split_or: split } : {}),
    answer_box: first.answerBox ?? undefined,
    knowledge_graph: first.knowledgeGraph ? { title: first.knowledgeGraph.title, type: first.knowledgeGraph.type, description: first.knowledgeGraph.description, website: first.knowledgeGraph.website } : undefined,
    results,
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
