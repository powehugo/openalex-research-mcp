/**
 * Split a search query on its OR alternatives so each alternative can be run
 * as its own query and the results merged.
 *
 * Why: Google (web and Scholar) accepts OR but ranks the more common
 * alternative first, so the rarer one is crowded out of the top results.
 * Semantic Scholar's relevance search and Crossref ignore Boolean operators
 * altogether. Running one query per alternative fixes both.
 *
 * Grammar (Google-style):
 *   - a token is a word, a quoted phrase (optionally with a prefix such as
 *     author:"X Ma" or -"x"), or a parenthesised group;
 *   - `OR` or `|` between two tokens makes them alternatives; OR binds only
 *     the tokens next to it, so `"a" OR "b" mental health` means
 *     ("a" OR "b") mental health;
 *   - a parenthesised group whose top level contains OR is a list of
 *     alternatives, each of which may be several words:
 *     (extreme precipitation OR heavy rainfall) depression;
 *   - a bare uppercase AND is dropped (it is implicit).
 * A query whose alternatives multiply out to more than `max` sub-queries is
 * left unsplit, as is anything the grammar does not cover (nested OR groups).
 */

export interface OrSplit {
  /** The queries to run: the original query alone when not split. */
  queries: string[];
  split: boolean;
  /** Why a query with OR was not split. */
  reason?: string;
}

export const DEFAULT_MAX_SUBQUERIES = 4;

/** Break a query into top-level tokens, keeping quotes and parentheses intact. */
export function tokenize(query: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const n = query.length;
  while (i < n) {
    while (i < n && /\s/.test(query[i])) i++;
    if (i >= n) break;
    const start = i;
    if (query[i] === '(') {
      let depth = 0;
      while (i < n) {
        const c = query[i];
        if (c === '"') {
          i++;
          while (i < n && query[i] !== '"') i++;
        } else if (c === '(') {
          depth++;
        } else if (c === ')') {
          depth--;
          if (depth === 0) { i++; break; }
        }
        i++;
      }
    } else {
      while (i < n && !/\s/.test(query[i])) {
        if (query[i] === '"') {
          i++;
          while (i < n && query[i] !== '"') i++;
        }
        i++;
      }
    }
    tokens.push(query.slice(start, i));
  }
  return tokens;
}

const isOr = (t: string) => t === 'OR' || t === '|';
const isAnd = (t: string) => t === 'AND' || t === '&&';
const isGroup = (t: string) => t.startsWith('(') && t.endsWith(')');

/**
 * Alternatives written inside one parenthesised group, or null when the group
 * has no top-level OR. Throws on nested groups that themselves hold OR.
 */
function groupAlternatives(token: string): string[] | null {
  const inner = tokenize(token.slice(1, -1));
  if (!inner.some(isOr)) return null;
  const alternatives: string[] = [];
  let current: string[] = [];
  for (const t of inner) {
    if (isOr(t)) {
      if (current.length) alternatives.push(current.join(' '));
      current = [];
    } else if (isAnd(t)) {
      continue;
    } else {
      if (isGroup(t) && groupAlternatives(t)) throw new Error('nested OR groups');
      current.push(isGroup(t) ? t.slice(1, -1).trim() : t);
    }
  }
  if (current.length) alternatives.push(current.join(' '));
  return alternatives;
}

export function splitOrQuery(query: string, max = DEFAULT_MAX_SUBQUERIES): OrSplit {
  const original = query.trim();
  const tokens = tokenize(original);
  const hasOr = tokens.some(t => isOr(t) || (isGroup(t) && tokenize(t.slice(1, -1)).some(isOr)));
  if (!hasOr) return { queries: [original], split: false };

  // Each group is a list of alternatives; groups are ANDed in order.
  const groups: string[][] = [];
  let pendingOr = false;
  try {
    for (const t of tokens) {
      if (isOr(t)) { pendingOr = groups.length > 0; continue; }
      if (isAnd(t)) continue;
      let alternatives: string[];
      if (isGroup(t)) {
        alternatives = groupAlternatives(t) ?? [t.slice(1, -1).trim()];
      } else {
        alternatives = [t];
      }
      alternatives = alternatives.filter(Boolean);
      if (!alternatives.length) { pendingOr = false; continue; }
      if (pendingOr) groups[groups.length - 1].push(...alternatives);
      else groups.push(alternatives);
      pendingOr = false;
    }
  } catch (error) {
    return { queries: [original], split: false, reason: (error as Error).message };
  }

  const deduped = groups.map(g => [...new Set(g)]);
  const count = deduped.reduce((product, g) => product * g.length, 1);
  if (count <= 1) return { queries: [deduped.map(g => g[0]).join(' ')], split: false };
  if (count > max) {
    return { queries: [original], split: false, reason: `${count} alternative combinations exceed the limit of ${max}` };
  }

  let combos: string[][] = [[]];
  for (const g of deduped) combos = combos.flatMap(prefix => g.map(alt => [...prefix, alt]));
  return { queries: combos.map(c => c.join(' ')), split: true };
}

/**
 * Merge per-query result lists: round-robin so every sub-query is represented
 * near the top, de-duplicated by `key`. Each merged item records which
 * sub-queries (by index) returned it.
 */
export function interleave<T>(
  lists: T[][],
  key: (item: T) => string | undefined,
): Array<{ item: T; matched: number[] }> {
  const out: Array<{ item: T; matched: number[] }> = [];
  const byKey = new Map<string, { item: T; matched: number[] }>();
  const longest = Math.max(0, ...lists.map(l => l.length));
  for (let i = 0; i < longest; i++) {
    lists.forEach((list, q) => {
      if (i >= list.length) return;
      const item = list[i];
      const k = key(item);
      const seen = k ? byKey.get(k) : undefined;
      if (seen) {
        if (!seen.matched.includes(q)) seen.matched.push(q);
        return;
      }
      const entry = { item, matched: [q] };
      out.push(entry);
      if (k) byKey.set(k, entry);
    });
  }
  return out;
}

/** Normalise a URL or DOI for de-duplication. */
export function normalizeKey(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  return value.trim().toLowerCase()
    .replace(/^https?:\/\/(dx\.)?doi\.org\//, '')
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '');
}

/** Description text shared by the tools that split OR queries. */
export const SPLIT_OR_PARAM = {
  type: 'boolean',
  description: `Default true. A query with OR alternatives (A OR B, A | B, or (A OR B)) is run as one sub-query per alternative, at most ${DEFAULT_MAX_SUBQUERIES}, in parallel; results are interleaved, de-duplicated and tagged with matched_queries. Set false to send the query unchanged.`,
} as const;
