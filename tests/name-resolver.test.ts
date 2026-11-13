import { describe, it, expect, beforeEach, vi } from 'vitest';
import { resolveNameFilters, clearNameResolverCache } from '../src/name-resolver.js';
import { buildFilter } from '../src/filter.js';

const fakeLookup = vi.fn(async (entity: string, name: string) => {
  const table: Record<string, { id: string; display_name: string }> = {
    'institutions:harvard university': { id: 'https://openalex.org/I136199984', display_name: 'Harvard University' },
    'institutions:stanford university': { id: 'https://openalex.org/I97018004', display_name: 'Stanford University' },
    'sources:nature': { id: 'https://openalex.org/S137773608', display_name: 'Nature' },
  };
  return table[`${entity}:${name.toLowerCase()}`] ?? null;
});

describe('resolveNameFilters', () => {
  beforeEach(() => {
    clearNameResolverCache();
    fakeLookup.mockClear();
  });

  it('rewrites institution names on works to lineage IDs (OR-joined)', async () => {
    const { filter, resolved } = await resolveNameFilters(
      'works',
      { 'authorships.institutions.display_name': 'Harvard University|Stanford University', publication_year: '>2019' },
      fakeLookup,
    );
    expect(filter).toEqual({
      'authorships.institutions.lineage': 'I136199984|I97018004',
      publication_year: '>2019',
    });
    expect(resolved[0].resolutions.map(r => r.matched_name)).toEqual(['Harvard University', 'Stanford University']);
  });

  it('rewrites source name search to source ID', async () => {
    const { filter } = await resolveNameFilters(
      'works',
      { 'primary_location.source.display_name.search': 'Nature' },
      fakeLookup,
    );
    expect(filter).toEqual({ 'primary_location.source.id': 'S137773608' });
  });

  it('uses the authors-endpoint key for author institution filters', async () => {
    const { filter } = await resolveNameFilters('authors', { 'institutions.display_name': 'Harvard University' }, fakeLookup);
    expect(filter).toEqual({ 'affiliations.institution.lineage': 'I136199984' });
  });

  it('passes IDs through without a lookup', async () => {
    const { filter } = await resolveNameFilters(
      'works',
      { 'authorships.institutions.display_name': 'I136199984|https://openalex.org/I97018004' },
      fakeLookup,
    );
    expect(filter).toEqual({ 'authorships.institutions.lineage': 'I136199984|I97018004' });
    expect(fakeLookup).not.toHaveBeenCalled();
  });

  it('caches successful lookups', async () => {
    const f = { 'authorships.institutions.display_name': 'Harvard University' };
    await resolveNameFilters('works', f, fakeLookup);
    await resolveNameFilters('works', f, fakeLookup);
    expect(fakeLookup).toHaveBeenCalledTimes(1);
  });

  it('drops unmatched names but keeps matched ones', async () => {
    const { filter, resolved } = await resolveNameFilters(
      'works',
      { 'authorships.institutions.display_name': 'Harvard University|Nowhere Institute' },
      fakeLookup,
    );
    expect(filter).toEqual({ 'authorships.institutions.lineage': 'I136199984' });
    expect(resolved[0].resolutions[1].id).toBeNull();
  });

  it('throws instead of silently dropping the filter when nothing matches', async () => {
    await expect(
      resolveNameFilters('works', { 'authorships.institutions.display_name': 'Nowhere Institute' }, fakeLookup),
    ).rejects.toThrow(/Could not find any OpenAlex institution/);
  });

  it('leaves endpoints and keys without rules untouched', async () => {
    const f = { 'institutions.display_name': 'x', country_code: 'US' };
    const { filter, resolved } = await resolveNameFilters('sources', f, fakeLookup);
    expect(filter).toBe(f);
    expect(resolved).toEqual([]);
  });
});

describe('buildFilter author params', () => {
  it('maps author name to raw_author_name.search', () => {
    expect(buildFilter({ author: 'Xifei Ma' })['raw_author_name.search']).toBe('Xifei Ma');
  });

  it('prefers author_id over author name', () => {
    const f = buildFilter({ author: 'Xifei Ma', author_id: 'A123' });
    expect(f['authorships.author.id']).toBe('A123');
    expect(f['raw_author_name.search']).toBeUndefined();
  });

  it('preprints_only sets type:preprint', () => {
    expect(buildFilter({ preprints_only: true })['type']).toBe('preprint');
  });
});
