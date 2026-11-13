// name-resolver — OpenAlex no longer accepts filtering by institution or
// source *names* (e.g. `authorships.institutions.display_name` returns
// HTTP 400 "is not a valid field"). Filters must use OpenAlex IDs.
//
// Tools still accept human-readable names. Before a request is sent, any
// name-based filter key is rewritten to its ID-based equivalent by looking
// each name up once (cached for the life of the process).

import { debug } from './config.js';

export type FilterValue = string | number | boolean;
export type Filter = Record<string, FilterValue>;

export interface Resolution {
  input: string;
  id: string | null;
  matched_name: string | null;
}

export interface ResolvedFilterInfo {
  filter_key: string;
  replaced_by: string;
  resolutions: Resolution[];
}

type Lookup = (entity: 'institutions' | 'sources', name: string) =>
  Promise<{ id: string; display_name: string } | null>;

// Name-based key (per endpoint) -> [ID-based key, entity to look the name up in]
const REWRITES: Record<string, Record<string, [string, 'institutions' | 'sources']>> = {
  works: {
    'authorships.institutions.display_name': ['authorships.institutions.lineage', 'institutions'],
    'institutions.display_name': ['authorships.institutions.lineage', 'institutions'],
    'primary_location.source.display_name.search': ['primary_location.source.id', 'sources'],
    'primary_location.source.display_name': ['primary_location.source.id', 'sources'],
  },
  authors: {
    'institutions.display_name': ['affiliations.institution.lineage', 'institutions'],
    'last_known_institutions.display_name': ['last_known_institutions.lineage', 'institutions'],
  },
};

const ID_PATTERN: Record<'institutions' | 'sources', RegExp> = {
  institutions: /^(?:https?:\/\/openalex\.org\/)?(I\d+)$/i,
  sources: /^(?:https?:\/\/openalex\.org\/)?(S\d+)$/i,
};

const cache = new Map<string, Resolution>();

export function clearNameResolverCache(): void {
  cache.clear();
}

async function resolveOne(entity: 'institutions' | 'sources', raw: string, lookup: Lookup): Promise<Resolution> {
  const name = raw.trim();
  const idMatch = name.match(ID_PATTERN[entity]);
  if (idMatch) return { input: name, id: idMatch[1].toUpperCase(), matched_name: null };

  const key = `${entity}:${name.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const found = await lookup(entity, name);
  const res: Resolution = {
    input: name,
    id: found ? found.id.replace(/^https?:\/\/openalex\.org\//, '') : null,
    matched_name: found?.display_name ?? null,
  };
  // Only cache successful lookups so a transient failure can be retried.
  if (res.id) cache.set(key, res);
  debug('name-resolver', entity, name, '->', res.id, res.matched_name);
  return res;
}

/**
 * Rewrite name-based filter keys to ID-based ones.
 * Returns the new filter plus a record of what was resolved, so the caller
 * can show the user which institution/journal a name was matched to.
 * Throws if none of the names in a filter could be resolved (sending the
 * request without the filter would silently return unfiltered results).
 */
export async function resolveNameFilters(
  endpoint: string,
  filter: Filter | undefined,
  lookup: Lookup,
): Promise<{ filter: Filter | undefined; resolved: ResolvedFilterInfo[] }> {
  const rules = REWRITES[endpoint];
  if (!filter || !rules) return { filter, resolved: [] };

  const out: Filter = {};
  const resolved: ResolvedFilterInfo[] = [];

  for (const [k, v] of Object.entries(filter)) {
    const rule = rules[k];
    if (!rule || typeof v !== 'string') {
      out[k] = v;
      continue;
    }
    const [newKey, entity] = rule;
    const names = v.split('|').map(s => s.trim()).filter(Boolean);
    const resolutions = await Promise.all(names.map(n => resolveOne(entity, n, lookup)));
    const ids = [...new Set(resolutions.map(r => r.id).filter((x): x is string => !!x))];

    if (ids.length === 0) {
      throw new Error(
        `Could not find any OpenAlex ${entity === 'institutions' ? 'institution' : 'journal/venue'} matching: ${names.join(', ')}. ` +
        `Try the full official name, or look up the ID with ${entity === 'institutions' ? 'search_institutions' : 'search_sources'} and pass it instead.`,
      );
    }
    // Merge with an ID filter already present on the same key (AND semantics would be wrong; OR them).
    const existing = out[newKey];
    out[newKey] = existing ? `${existing}|${ids.join('|')}` : ids.join('|');
    resolved.push({ filter_key: k, replaced_by: newKey, resolutions });
  }

  return { filter: out, resolved };
}
