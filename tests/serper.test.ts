import { describe, it, expect } from 'vitest';
import { SerperKeyPool, serperRequest, SERPER_TOOLS } from '../src/serper.js';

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
