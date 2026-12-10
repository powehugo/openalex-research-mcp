import { describe, it, expect } from 'vitest';
import { SerperKeyPool, serperRequest, serperPaged, serperSearch, serperScholarSearch, SERPER_TOOLS } from '../src/serper.js';

const httpError = (status: number, message = '') =>
  Object.assign(new Error(`HTTP ${status}`), { response: { status, data: { message } } });

describe('serperRequest key rotation', () => {
  it('uses the first key when it works', async () => {
    const pool = new SerperKeyPool(['k1', 'k2']);
    const used: string[] = [];
    const out = await serperRequest('/search', { q: 'x' }, pool, async (_p, _b, k) => { used.push(k); return { ok: k }; });
    expect(out).toEqual({ ok: 'k1' });
    expect(used).toEqual(['k1']);
  });

  it('drops an invalid key (403) and moves on', async () => {
    const pool = new SerperKeyPool(['bad', 'good']);
    const out = await serperRequest('/search', { q: 'x' }, pool, async (_p, _b, k) => {
      if (k === 'bad') throw httpError(403, 'Unauthorized.');
      return { ok: k };
    });
    expect(out).toEqual({ ok: 'good' });
    expect(pool.status()).toMatchObject({ invalid: 1, available: 1 });
  });

  it('parks a key on 429 / out-of-credits and moves on', async () => {
    const pool = new SerperKeyPool(['spent', 'fresh']);
    const out = await serperRequest(
      '/search', { q: 'x' }, pool,
      async (_p, _b, k) => { if (k === 'spent') throw httpError(400, 'Not enough credits'); return { ok: k }; },
      async (p, k) => p.park(k, 60_000, 'out of credits'),
    );
    expect(out).toEqual({ ok: 'fresh' });
    expect(pool.status()).toMatchObject({ parked: 1, available: 1 });
    // Parked key is skipped on the next call.
    const used: string[] = [];
    await serperRequest('/search', { q: 'y' }, pool, async (_p, _b, k) => { used.push(k); return {}; });
    expect(used).toEqual(['fresh']);
  });

  it('fails clearly when every key is unusable', async () => {
    const pool = new SerperKeyPool(['a', 'b']);
    await expect(
      serperRequest('/search', { q: 'x' }, pool, async () => { throw httpError(403); }),
    ).rejects.toThrow(/All configured Serper keys/);
  });

  it('surfaces other API errors without burning keys', async () => {
    const pool = new SerperKeyPool(['a', 'b']);
    await expect(
      serperRequest('/search', { q: 'x' }, pool, async () => { throw httpError(400, 'Query too long'); }),
    ).rejects.toThrow('Serper: Query too long');
    expect(pool.status().available).toBe(2);
  });

  it('is disabled with no keys', async () => {
    await expect(serperRequest('/search', {}, new SerperKeyPool([]))).rejects.toThrow(/SERPER_API_KEYS/);
  });
});

describe('SERPER_TOOLS', () => {
  it('lists web search first and marks all tools read-only', () => {
    expect(SERPER_TOOLS.map(t => t.name)).toEqual(['serper_search', 'serper_scholar_search', 'serper_quota']);
    for (const t of SERPER_TOOLS) expect((t as any).annotations?.readOnlyHint).toBe(true);
  });
});

describe('serper pacing and short rate limits', () => {
  it('spreads a burst over keys but drains the first key when idle', () => {
    const pool = new SerperKeyPool(['k1', 'k2'], 200);
    const now = 1_000_000;
    expect(pool.reserve(now)).toEqual({ key: 'k1', waitMs: 0 });
    expect(pool.reserve(now)).toEqual({ key: 'k2', waitMs: 0 });
    expect(pool.reserve(now)).toEqual({ key: 'k1', waitMs: 200 });
    // Later, when idle again, k1 is first in line.
    expect(pool.reserve(now + 5_000)).toEqual({ key: 'k1', waitMs: 0 });
  });

  it('waits out a per-second 429 instead of failing when every key hits it', async () => {
    const pool = new SerperKeyPool(['k1', 'k2'], 0);
    let calls = 0;
    const out = await serperRequest(
      '/search', { q: 'x' }, pool,
      async (_p, _b, k) => { calls += 1; if (calls <= 2) throw httpError(429); return { ok: k }; },
      async (p, k) => p.cool(k, 50),
    );
    expect(out).toEqual({ ok: 'k1' });
    expect(calls).toBe(3);
    expect(pool.status().available).toBe(2);
  });

  it('gives up with a clear message when the rate limit never clears', async () => {
    const pool = new SerperKeyPool(['k1'], 0);
    await expect(serperRequest(
      '/search', { q: 'x' }, pool,
      async () => { throw httpError(429); },
      async (p, k) => p.cool(k, 30),
      200,
    )).rejects.toThrow(/kept rate-limiting/);
  });

  it('explains the free-plan pattern refusal instead of blaming keys', async () => {
    const pool = new SerperKeyPool(['k1', 'k2'], 0);
    await expect(serperRequest('/scholar', { q: 'a OR b' }, pool, async () => {
      throw httpError(400, 'Query pattern not allowed for free accounts.');
    })).rejects.toThrow(/not a key or quota problem/);
    expect(pool.status().available).toBe(2);
  });
});

describe('serperPaged', () => {
  const fake = () => {
    const pages: number[] = [];
    const request = async (_p: string, body: Record<string, unknown>) => {
      expect(body.num).toBe(10);
      const page = Number(body.page);
      pages.push(page);
      // 12 rows, like Scholar sometimes sends; only 10 should count.
      return { organic: Array.from({ length: 12 }, (_, i) => ({ n: (page - 1) * 10 + i + 1 })) };
    };
    return { pages, request };
  };

  it('fetches one page for num <= 10', async () => {
    const f = fake();
    const r = await serperPaged('/scholar', { q: 'x' }, 10, 1, f.request);
    expect(f.pages).toEqual([1]);
    expect(r.organic.map((o: any) => o.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('fetches two pages of 10 for num = 15 and keeps exact offsets', async () => {
    const f = fake();
    const r = await serperPaged('/scholar', { q: 'x' }, 15, 1, f.request);
    expect(f.pages.sort()).toEqual([1, 2]);
    expect(r.organic.map((o: any) => o.n)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    const g = fake();
    const r2 = await serperPaged('/scholar', { q: 'x' }, 15, 2, g.request);
    expect(g.pages.sort()).toEqual([2, 3]);
    expect(r2.organic.map((o: any) => o.n)).toEqual(Array.from({ length: 15 }, (_, i) => i + 16));
  });
});

describe('OR splitting in serper tools', () => {
  it('runs one request per alternative and tags matches', async () => {
    const seen: string[] = [];
    const paged = async (_p: string, base: Record<string, unknown>) => {
      seen.push(String(base.q));
      const rows = String(base.q).includes('dry-wet')
        ? [{ title: 'DWAA', link: 'https://x/dwaa' }, { title: 'Both', link: 'https://x/both' }]
        : [{ title: 'DFAA', link: 'https://x/dfaa' }, { title: 'Both', link: 'https://x/both/' }];
      return { first: {}, organic: rows, requests: 1 };
    };
    const out: any = await serperSearch({ query: '"drought-flood" OR "dry-wet" health' }, paged);
    expect(seen).toEqual(['"drought-flood" health', '"dry-wet" health']);
    expect(out.results.map((r: any) => r.title)).toEqual(['DFAA', 'DWAA', 'Both']);
    expect(out.results[2].matched_queries).toHaveLength(2);
    expect(out.split_or.applied).toBe(true);
  });

  it('sends the query unchanged when split_or is false', async () => {
    const seen: string[] = [];
    const paged = async (_p: string, base: Record<string, unknown>) => { seen.push(String(base.q)); return { first: {}, organic: [], requests: 1 }; };
    await serperScholarSearch({ query: 'a OR b', split_or: false }, paged);
    expect(seen).toEqual(['a OR b']);
  });

  it('returns the surviving sub-queries when one fails', async () => {
    const paged = async (_p: string, base: Record<string, unknown>) => {
      if (String(base.q) === 'b') throw new Error('boom');
      return { first: {}, organic: [{ title: 'A', link: 'https://a' }], requests: 1 };
    };
    const out: any = await serperSearch({ query: 'a OR b' }, paged);
    expect(out.results).toHaveLength(1);
    expect(out.split_or.sub_queries[1]).toEqual({ query: 'b', error: 'boom' });
  });
});
