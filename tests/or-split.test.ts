import { describe, it, expect } from 'vitest';
import { splitOrQuery, tokenize, interleave, normalizeKey } from '../src/or-split.js';

describe('tokenize', () => {
  it('keeps quoted phrases, prefixed phrases and groups whole', () => {
    expect(tokenize('author:"X Ma" "dry-wet abrupt" (a OR "b c") -"x y" word'))
      .toEqual(['author:"X Ma"', '"dry-wet abrupt"', '(a OR "b c")', '-"x y"', 'word']);
  });
});

describe('splitOrQuery', () => {
  it('leaves a query without OR alone', () => {
    expect(splitOrQuery('drought mental health')).toEqual({ queries: ['drought mental health'], split: false });
  });

  it('ignores lowercase "or" as an ordinary word', () => {
    expect(splitOrQuery('drought or flood').split).toBe(false);
  });

  it('splits quoted alternatives', () => {
    expect(splitOrQuery('"drought-flood abrupt alternation" OR "dry-wet abrupt alternation"').queries)
      .toEqual(['"drought-flood abrupt alternation"', '"dry-wet abrupt alternation"']);
  });

  it('binds OR to adjacent tokens only and keeps the remaining terms', () => {
    const q = '"precipitation whiplash" OR "wet-dry" OR "drought-flood abrupt" OR "hydroclimate whiplash" mental health depression suicide';
    expect(splitOrQuery(q).queries).toEqual([
      '"precipitation whiplash" mental health depression suicide',
      '"wet-dry" mental health depression suicide',
      '"drought-flood abrupt" mental health depression suicide',
      '"hydroclimate whiplash" mental health depression suicide',
    ]);
  });

  it('treats a parenthesised OR group as multi-word alternatives', () => {
    expect(splitOrQuery('(extreme precipitation OR heavy rainfall) depression').queries)
      .toEqual(['extreme precipitation depression', 'heavy rainfall depression']);
  });

  it('expands two groups as a product and drops bare AND', () => {
    expect(splitOrQuery('(adolescent OR youth) AND (flood | drought) depression').queries).toEqual([
      'adolescent flood depression',
      'adolescent drought depression',
      'youth flood depression',
      'youth drought depression',
    ]);
  });

  it('does not split when the product exceeds the limit', () => {
    const r = splitOrQuery('(SPEI OR SPI OR "standardized precipitation") AND (depression OR "mental health" OR suicide)');
    expect(r.split).toBe(false);
    expect(r.reason).toMatch(/9 alternative combinations exceed the limit of 4/);
    expect(r.queries).toHaveLength(1);
  });

  it('does not split nested OR groups', () => {
    const r = splitOrQuery('((a OR b) OR c) d');
    expect(r.split).toBe(false);
    expect(r.reason).toMatch(/nested/);
  });

  it('ignores stray leading or trailing OR and duplicate alternatives', () => {
    expect(splitOrQuery('OR a OR a b').split).toBe(false);
    expect(splitOrQuery('a OR b OR').queries).toEqual(['a', 'b']);
  });

  it('keeps operators such as site: intact', () => {
    expect(splitOrQuery('site:gov.cn 干旱 OR 洪涝').queries).toEqual(['site:gov.cn 干旱', 'site:gov.cn 洪涝']);
  });
});

describe('interleave', () => {
  it('alternates between lists, de-duplicates and records matches', () => {
    const out = interleave([['a', 'b', 'c'], ['x', 'a']], s => s);
    expect(out.map(o => o.item)).toEqual(['a', 'x', 'b', 'c']);
    expect(out[0].matched).toEqual([0, 1]);
    expect(out[1].matched).toEqual([1]);
  });

  it('keeps items without a key', () => {
    expect(interleave([[1, 2], [3]], () => undefined)).toHaveLength(3);
  });
});

describe('normalizeKey', () => {
  it('normalises DOIs and URLs', () => {
    expect(normalizeKey('https://doi.org/10.1/ABC')).toBe('10.1/abc');
    expect(normalizeKey('https://www.Example.com/a/?x=1')).toBe('example.com/a');
    expect(normalizeKey('')).toBeUndefined();
  });
});
