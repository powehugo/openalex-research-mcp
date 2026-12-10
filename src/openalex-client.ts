import { openAlexKeys } from './openalex-keys.js';
import axios, { AxiosInstance, AxiosError } from 'axios';
import { CONFIG, debug } from './config.js';
import { resolveNameFilters } from './name-resolver.js';

export interface OpenAlexConfig {
  email?: string;
  apiKey?: string;
  baseUrl?: string;
  enableCache?: boolean;
}

export interface FilterOptions {
  [key: string]: string | number | boolean;
}

interface CacheEntry<T> {
  data: T;
  timestamp: number;
}

class SimpleCache<T> {
  private cache: Map<string, CacheEntry<T>>;
  private maxSize: number;
  private ttl: number;

  constructor(maxSize: number, ttl: number) {
    this.cache = new Map();
    this.maxSize = maxSize;
    this.ttl = ttl;
  }

  get(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry) return null;

    if (Date.now() - entry.timestamp > this.ttl) {
      this.cache.delete(key);
      return null;
    }

    return entry.data;
  }

  set(key: string, value: T): void {
    if (this.cache.size >= this.maxSize) {
      const firstKey = this.cache.keys().next().value;
      if (firstKey) {
        this.cache.delete(firstKey);
      }
    }
    this.cache.set(key, { data: value, timestamp: Date.now() });
  }

  clear(): void {
    this.cache.clear();
  }

  get size(): number {
    return this.cache.size;
  }
}

export interface SearchOptions {
  search?: string;
  filter?: FilterOptions;
  sort?: string;
  page?: number;
  perPage?: number;
  select?: string[];
  groupBy?: string;
  sample?: number;
}

export interface OpenAlexResponse<T> {
  meta: {
    count: number;
    db_response_time_ms: number;
    page: number;
    per_page: number;
  };
  results: T[];
  group_by?: any[];
}

export class OpenAlexClient {
  private client: AxiosInstance;
  private email?: string;
  private explicitApiKey?: string;
  private cache: SimpleCache<any>;
  private enableCache: boolean;

  constructor(config: OpenAlexConfig = {}) {
    this.email = config.email || process.env.OPENALEX_EMAIL;
    this.explicitApiKey = config.apiKey?.trim() || undefined;
    this.enableCache = config.enableCache ?? true;

    const baseUrl = config.baseUrl || CONFIG.API.BASE_URL;

    this.client = axios.create({
      baseURL: baseUrl,
      timeout: CONFIG.API.TIMEOUT,
      headers: {
        'User-Agent': this.email
          ? `OpenAlexMCP/1.0 (mailto:${this.email})`
          : 'OpenAlexMCP/1.0',
      },
    });

    this.cache = new SimpleCache<any>(CONFIG.CACHE.MAX_SIZE, CONFIG.CACHE.TTL_MS);

    // Pace requests per key so parallel tool calls do not trip the burst limit.
    this.client.interceptors.request.use(async (config) => {
      const key: string | undefined = (config as any)?.params?.api_key;
      const waitMs = openAlexKeys.reserveSlot(key);
      if (waitMs > 0) await this.sleep(waitMs);
      return config;
    });

    // Add response interceptor for 429 rate-limit handling with bounded retry
    this.client.interceptors.response.use(
      (response) => {
        openAlexKeys.markSuccess((response.config as any)?.params?.api_key);
        return response;
      },
      async (error: AxiosError) => {
        const status = Number(error.response?.status);
        const config = error.config as any;
        const usedKey: string | undefined = config?.params?.api_key;
        const pooled = !!usedKey && usedKey !== this.explicitApiKey;

        if ([401, 403].includes(status) && config && usedKey) {
          if (pooled) openAlexKeys.markInvalid(usedKey);
          else this.explicitApiKey = undefined;
          const next = this.apiKey;
          config._keyRotations = (config._keyRotations || 0) + 1;
          if (next && next !== usedKey && config._keyRotations <= openAlexKeys.size + 1) {
            debug('OpenAlex rejected an API key; retrying with the next configured key.');
            config.params.api_key = next;
            return this.client.request(config);
          }
          if (!config._openAlexPublicRetry) {
            config._openAlexPublicRetry = true;
            delete config.params.api_key;
            if (this.email) config.params.mailto = this.email;
            debug('No usable OpenAlex API key left; retrying through the public API.');
            return this.client.request(config);
          }
        }

        if (status === 429 && config) {
          if (pooled) {
            const parkedForDay = openAlexKeys.markRateLimited(usedKey!, error.response?.data);
            const next = openAlexKeys.current();
            config._keyRotations = (config._keyRotations || 0) + 1;
            if (next && next !== usedKey && config._keyRotations <= openAlexKeys.size * 2) {
              debug(`OpenAlex 429 on one key (${parkedForDay ? 'parked until UTC midnight' : 'short cooldown'}); switching key.`);
              config.params.api_key = next;
              return this.client.request(config);
            }
            if (!next) {
              delete config.params.api_key;
              if (this.email) config.params.mailto = this.email;
            }
          }
          config._429RetryCount = (config._429RetryCount || 0) + 1;
          if (config._429RetryCount > CONFIG.API.RETRY.MAX_429_RETRIES) {
            const err = new Error(`OpenAlex is still rate-limiting after trying ${openAlexKeys.size || 'no'} API key(s) and ${CONFIG.API.RETRY.MAX_429_RETRIES} waits. This limit is temporary and affects OpenAlex only: semantic_scholar_search, crossref_search and serper_scholar_search still work, and the same OpenAlex query can be retried in a minute.`);
            (err as any).isRateLimitExhausted = true;
            throw err;
          }
          const retryAfter = parseInt(error.response!.headers['retry-after'] || '5', 10);
          const delayMs = Math.min(retryAfter * 1000, CONFIG.API.RETRY.MAX_DELAY_MS);
          debug(`429 rate limited (attempt ${config._429RetryCount}/${CONFIG.API.RETRY.MAX_429_RETRIES}) — sleeping ${delayMs}ms`);
          await this.sleep(delayMs);
          return this.client.request(config);
        }
        throw error;
      }
    );
  }

  /** Key for the next request: an explicit constructor key, else the first usable pooled key. */
  private get apiKey(): string | undefined {
    return this.explicitApiKey ?? openAlexKeys.current();
  }

  private async sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  private async retryWithBackoff<T>(
    fn: () => Promise<T>,
    context: string
  ): Promise<T> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < CONFIG.API.RETRY.MAX_RETRIES; attempt++) {
      try {
        return await fn();
      } catch (error: any) {
        lastError = error instanceof Error ? error : new Error(String(error));

        // Don't retry rate-limit exhaustion (already retried by the 429 interceptor)
        if (error?.isRateLimitExhausted) {
          throw lastError;
        }

        // Don't retry non-retryable client errors (4xx except 429, which the interceptor handles)
        const status = error?.response?.status;
        if (status && status >= 400 && status < 500 && status !== 429) {
          throw lastError;
        }

        if (attempt < CONFIG.API.RETRY.MAX_RETRIES - 1) {
          const delay = Math.min(
            CONFIG.API.RETRY.INITIAL_DELAY_MS * Math.pow(CONFIG.API.RETRY.BACKOFF_FACTOR, attempt),
            CONFIG.API.RETRY.MAX_DELAY_MS
          );
          debug(`${context}: Attempt ${attempt + 1} failed, retrying in ${delay}ms...`);
          await this.sleep(delay);
        }
      }
    }

    throw new Error(`${context}: Failed after ${CONFIG.API.RETRY.MAX_RETRIES} attempts. Last error: ${lastError?.message}`);
  }

  clearCache(): void {
    this.cache.clear();
  }

  getCacheSize(): number {
    return this.cache.size;
  }

  /**
   * Build query parameters from search options
   */
  private buildQueryParams(options: SearchOptions = {}): Record<string, string> {
    const params: Record<string, string> = {};

    if (this.email && !this.apiKey) {
      params.mailto = this.email;
    }
    if (this.apiKey) {
      params.api_key = this.apiKey;
    }

    if (options.search) {
      params.search = options.search;
    }

    if (options.filter) {
      const filters: string[] = [];
      for (const [key, value] of Object.entries(options.filter)) {
        filters.push(`${key}:${value}`);
      }
      if (filters.length > 0) {
        params.filter = filters.join(',');
      }
    }

    if (options.sort) {
      // "relevance_score" without a suffix causes 400 errors from OpenAlex
      // (only :desc is valid for relevance_score). Default to :desc when omitted.
      const sort = options.sort;
      params.sort = sort.includes(':') ? sort : `${sort}:desc`;
    }

    if (options.page) {
      params.page = options.page.toString();
    }

    if (options.perPage) {
      // OpenAlex rejects per_page > 100 with HTTP 400; clamp instead of failing.
      params.per_page = Math.min(Math.max(1, options.perPage), 100).toString();
    }

    if (options.select && options.select.length > 0) {
      params.select = options.select.join(',');
    }

    if (options.groupBy) {
      params.group_by = options.groupBy;
    }

    if (options.sample) {
      params.sample = options.sample.toString();
    }

    return params;
  }

  /**
   * Normalize an entity ID for use in API requests.
   * - Bare DOIs (e.g. "10.1234/foo") are prefixed with "doi:" so the slash
   *   is not misinterpreted as a path separator.
   * - Full URLs (e.g. "https://doi.org/...") are percent-encoded so axios
   *   does not treat them as absolute URLs.
   * - OpenAlex IDs (e.g. "W2741809807") and prefixed IDs (e.g. "doi:...")
   *   are returned as-is.
   */
  private normalizeId(id: string): string {
    // Bare DOI: starts with "10." and contains a slash
    if (/^10\.\d{4,9}\//.test(id)) {
      return `doi:${id}`;
    }
    // Full URL: encode so axios keeps it as a path segment, not an absolute URL
    if (/^https?:\/\//i.test(id)) {
      return encodeURIComponent(id);
    }
    return id;
  }

  /**
   * Get a single entity by ID
   */
  async getEntity(entityType: string, id: string): Promise<any> {
    const cacheKey = `${entityType}/${id}`;

    if (this.enableCache) {
      const cached = this.cache.get(cacheKey);
      if (cached) {
        return cached;
      }
    }

    const normalizedId = this.normalizeId(id);
    const result = await this.retryWithBackoff(async () => {
      const params: Record<string, string> = {};
      if (this.email && !this.apiKey) params.mailto = this.email;
      if (this.apiKey) params.api_key = this.apiKey;

      const response = await this.client.get(`/${entityType}/${normalizedId}`, { params });
      return response.data;
    }, `getEntity(${entityType}, ${id})`);

    if (this.enableCache) {
      this.cache.set(cacheKey, result);
    }

    return result;
  }

  /**
   * Search/list entities with filters
   */
  async searchEntities<T = any>(
    entityType: string,
    options: SearchOptions = {}
  ): Promise<OpenAlexResponse<T>> {
    // Rewrite institution/source *name* filters (rejected by OpenAlex with 400)
    // into ID-based filters before building the request.
    const { filter: resolvedFilter, resolved } = await resolveNameFilters(
      entityType,
      options.filter,
      (entity, name) => this.lookupByName(entity, name),
    );
    if (resolved.length > 0) options = { ...options, filter: resolvedFilter };

    const params = this.buildQueryParams(options);
    // Key the cache on the query only, not on which API key sent it, so a
    // key rotation does not turn identical queries into paid cache misses.
    const { api_key: _omitKey, mailto: _omitMail, ...cacheParams } = params;
    const cacheKey = `${entityType}?${JSON.stringify(cacheParams)}`;

    const withResolutions = (r: any) =>
      resolved.length > 0 ? { ...r, meta: { ...r.meta, resolved_filters: resolved } } : r;

    if (this.enableCache) {
      const cached = this.cache.get(cacheKey);
      if (cached) {
        return withResolutions(cached);
      }
    }

    const result = await this.retryWithBackoff(async () => {
      debug('searchEntities', entityType, JSON.stringify(cacheParams));
      const response = await this.client.get(`/${entityType}`, { params });
      return response.data;
    }, `searchEntities(${entityType})`);

    if (this.enableCache) {
      this.cache.set(cacheKey, result);
    }

    return withResolutions(result);
  }

  /**
   * Look up the best-matching institution or source for a name.
   * Used by the name resolver; results are cached there.
   */
  private async lookupByName(
    entity: 'institutions' | 'sources',
    name: string,
  ): Promise<{ id: string; display_name: string } | null> {
    const res = await this.searchEntities(entity, {
      search: name,
      perPage: 1,
      select: ['id', 'display_name'],
    });
    const top = res.results?.[0];
    return top ? { id: top.id, display_name: top.display_name } : null;
  }

  /**
   * Get autocomplete suggestions
   */
  async autocomplete(entityType: string, query: string): Promise<any> {
    const cacheKey = `autocomplete/${entityType}?q=${query}`;

    if (this.enableCache) {
      const cached = this.cache.get(cacheKey);
      if (cached) {
        return cached;
      }
    }

    const result = await this.retryWithBackoff(async () => {
      const params: Record<string, string> = { q: query };
      if (this.email && !this.apiKey) params.mailto = this.email;
      if (this.apiKey) params.api_key = this.apiKey;

      const response = await this.client.get(`/autocomplete/${entityType}`, { params });
      return response.data;
    }, `autocomplete(${entityType}, ${query})`);

    if (this.enableCache) {
      this.cache.set(cacheKey, result);
    }

    return result;
  }

  /**
   * Get random sample of entities
   */
  async randomSample<T = any>(
    entityType: string,
    count: number,
    filter?: FilterOptions
  ): Promise<OpenAlexResponse<T>> {
    return this.searchEntities<T>(entityType, {
      sample: count,
      filter,
    });
  }

  /**
   * Get works with pagination
   */
  async getWorks(options: SearchOptions = {}): Promise<OpenAlexResponse<any>> {
    return this.searchEntities('works', options);
  }

  /**
   * Get a single work by ID or DOI
   */
  async getWork(id: string): Promise<any> {
    return this.getEntity('works', id);
  }

  /**
   * Get authors
   */
  async getAuthors(options: SearchOptions = {}): Promise<OpenAlexResponse<any>> {
    return this.searchEntities('authors', options);
  }

  /**
   * Get a single author
   */
  async getAuthor(id: string): Promise<any> {
    return this.getEntity('authors', id);
  }

  /**
   * Get sources (journals)
   */
  async getSources(options: SearchOptions = {}): Promise<OpenAlexResponse<any>> {
    return this.searchEntities('sources', options);
  }

  /**
   * Get institutions
   */
  async getInstitutions(options: SearchOptions = {}): Promise<OpenAlexResponse<any>> {
    return this.searchEntities('institutions', options);
  }

  /**
   * Get topics
   */
  async getTopics(options: SearchOptions = {}): Promise<OpenAlexResponse<any>> {
    return this.searchEntities('topics', options);
  }

  /**
   * Get publishers
   */
  async getPublishers(options: SearchOptions = {}): Promise<OpenAlexResponse<any>> {
    return this.searchEntities('publishers', options);
  }

  /**
   * Get funders
   */
  async getFunders(options: SearchOptions = {}): Promise<OpenAlexResponse<any>> {
    return this.searchEntities('funders', options);
  }
}
