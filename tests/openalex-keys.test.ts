import { describe, it, expect } from 'vitest';
import { OpenAlexKeyPool } from '../src/openalex-keys.js';

describe('OpenAlexKeyPool', () => {
  it('does not park a key for the day because of one burst of parallel 429s', () => {
    const pool = new OpenAlexKeyPool(['k1', 'k2'], 0);
    const now = 1_000_000;
    // Five requests from the same burst all come back 429.
    const dayParks = [0, 1, 2, 3, 4].map(() => pool.markRateLimited('k1', { error: 'Too many requests' }, now));
    expect(dayParks.every(p => p === false)).toBe(true);
    expect(pool.status(now).parkedForDay).toBe(0);
    // Back after the cooldown.
    expect(pool.current(now + 61_000)).toBe('k1');
  });

  it('still parks for the day on repeated 429s after cooldowns', () => {
    const pool = new OpenAlexKeyPool(['k1'], 0);
    let t = 1_000_000;
    expect(pool.markRateLimited('k1', {}, t)).toBe(false);
    t += 61_000;
    expect(pool.markRateLimited('k1', {}, t)).toBe(false);
    t += 61_000;
    expect(pool.markRateLimited('k1', {}, t)).toBe(true);
  });

  it('parks for the day at once when the budget is spent', () => {
    const pool = new OpenAlexKeyPool(['k1'], 0);
    expect(pool.markRateLimited('k1', { message: 'daily budget exhausted' }, 1_000_000)).toBe(true);
  });

  it('spaces requests on the same key', () => {
    const pool = new OpenAlexKeyPool(['k1'], 100);
    const now = 5_000;
    expect(pool.reserveSlot('k1', now)).toBe(0);
    expect(pool.reserveSlot('k1', now)).toBe(100);
    expect(pool.reserveSlot('k1', now)).toBe(200);
    expect(pool.reserveSlot(undefined, now)).toBe(0);
  });
});
