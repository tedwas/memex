import type { ExpandedQuery, HybridQueryResult } from "@tobilu/qmd";
import { statSync } from "node:fs";
import { QMD_COLLECTION, QMD_DB_PATH } from "./paths.js";
import { getQmdStore } from "./qmd-store.js";
import type { SearchHit, SourceType, TrustTier } from "./types.js";

/**
 * Search interface over the QMD index.
 *
 * QMD already does BM25 + vector + RRF + LLM reranking. The scoring
 * adjustments below layer hand-tuned magic numbers on top of that and may well
 * make results worse — recency boosting in particular fights the reranker
 * whenever the best answer is an old document. They ship DISABLED. Enable one
 * at a time against a fixed set of test questions and keep whichever actually
 * helps.
 */

export type ScoringOptions = {
  /** Exponential decay, 14-day half-life, max +0.5. Default: off. */
  recencyBoost?: boolean;
  recencyHalfLifeDays?: number;
  recencyMaxBoost?: number;
  /** Per-source multipliers. Default: every weight 1.0 (i.e. off). */
  sourceWeights?: Partial<Record<SourceType, number>>;
};

export type SearchOptions = ScoringOptions & {
  topK?: number;
  intent?: string;
  rerank?: boolean;
  /** Bypass the result cache. */
  fresh?: boolean;
};

const DEFAULT_SCORING: Required<Omit<ScoringOptions, "sourceWeights">> & {
  sourceWeights: Record<string, number>;
} = {
  recencyBoost: false,
  recencyHalfLifeDays: 14,
  recencyMaxBoost: 0.5,
  sourceWeights: {},
};

// --- result cache ----------------------------------------------------------

const CACHE_TTL_MS = 10 * 60 * 1000;
// Bounded because the MCP server is long-lived: an unbounded Map keyed by
// query text grows for as long as the process runs. Oldest-inserted is evicted
// first, which for a Map is simply its first key.
const CACHE_MAX_ENTRIES = 500;
type CacheEntry = { at: number; hits: SearchHit[] };
const cache = new Map<string, CacheEntry>();

/**
 * Rebuild a value with every object's keys in sorted order, so JSON.stringify
 * of it is a function of the CONTENT rather than of how the caller typed it.
 *
 * JSON.stringify walks a plain object in insertion order, so the cache key was
 * carrying the caller's property order: `{rerank, sourceWeights}` and
 * `{sourceWeights, rerank}` are the same search and got two entries. Two
 * entries is not merely a wasted slot. Both count against CACHE_MAX_ENTRIES in
 * the long-lived `pnpm sync mcp --http` process and evict live ones, the
 * second ordering always misses and pays for a full hybrid search plus a
 * rerank, and -- worst -- a `fresh` call only overwrites whichever ordering it
 * happened to use, so the other one keeps serving the stale hits `fresh` was
 * called to replace.
 *
 * Recursive, because sourceWeights is itself an object whose key order is the
 * caller's too. Arrays keep their order: `queries` is positional.
 */
function canonicalForKey(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalForKey);
  if (value === null || typeof value !== "object") return value;
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(source).sort()) {
    // Dropped, not kept as null. Every option is read as `opts.x ?? default`,
    // so `{rerank: undefined}` and `{}` are the same search and must key the
    // same. JSON.stringify drops an undefined member anyway; doing it here
    // keeps that true for nested objects as well.
    if (source[k] !== undefined) out[k] = canonicalForKey(source[k]);
  }
  return out;
}

function cacheSet(key: string, entry: CacheEntry): void {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

/**
 * Called by the sync orchestrator after qmd-update.
 *
 * In-process only, and the MCP server is a SEPARATE long-lived process — the
 * documented setup runs it in one window and syncs in another — so this call
 * does not reach the server's cache. What bounds staleness there is
 * currentIndexStamp() below, which notices the sync's writes on disk; the TTL
 * is the backstop, not the mechanism.
 */
export function invalidateSearchCache(): void {
  cache.clear();
  indexStamp = null;
}

/**
 * A cheap fingerprint of the on-disk index: the newest mtime across the
 * database and its WAL sidecar, which is where a write lands first.
 *
 * The TTL alone meant a long-lived `pnpm sync mcp --http` kept serving a
 * purged or revoked document's title and snippet for up to ten minutes after
 * the sync process removed it, because invalidateSearchCache() runs in the
 * CLI process and never reaches the server's Map. For a system whose premise
 * is that the corpus is sensitive, "deleted but still quoted" is the wrong
 * default to leave to a timer. Stat failures read as "unknown", which drops
 * the cache rather than trusting it.
 */
function currentIndexStamp(): string | null {
  let newest = 0;
  for (const path of [QMD_DB_PATH, `${QMD_DB_PATH}-wal`]) {
    try {
      newest = Math.max(newest, statSync(path).mtimeMs);
    } catch {
      /* absent sidecar is normal after a checkpoint */
    }
  }
  return newest > 0 ? String(newest) : null;
}

let indexStamp: string | null = null;

// --- frontmatter ------------------------------------------------------------

type Frontmatter = {
  sourceType?: SourceType;
  date?: string;
  url?: string;
  trust?: TrustTier;
  suspicious?: string[];
  title?: string;
};

/**
 * Minimal reader for the frontmatter this system writes (JSON-valued scalars).
 *
 * Parses the indexed BODY, not the file on disk. QMD returns `file` as a
 * `qmd://<collection>/<path>` URI whose path has `_` normalised to `-`, so
 * reversing it back to a filesystem path is lossy and fragile. The body
 * already contains the frontmatter verbatim, which makes this both correct
 * and free of filesystem access at query time.
 */
/**
 * How much of a document we are willing to treat as frontmatter.
 *
 * This was 4096, and that silently lost the trust and suspicious flags on the
 * documents most likely to need them. `participants` is the unbounded union of
 * every From/To/Cc across a Gmail thread, so a ~120-address mailing-list thread
 * produces a frontmatter block over 7,000 characters. The closing `---` fell
 * outside the slice, the reader returned {} rather than a partial result, and
 * the search hit came back with no `trust`, no `suspicious` and no `sourceType`
 * at all: an injection-flagged external thread rendered identically to a clean
 * internal one, and `excludeSuspicious` kept it because the flag was absent
 * rather than false. Surfacing those two fields is the entire reason this
 * project runs its own MCP server instead of `qmd mcp`, so losing them on long
 * external threads defeated the control exactly where it mattered most.
 */
const FRONTMATTER_LIMIT = 1 << 20;

/** Exactly the fields Frontmatter declares. Anything else is body text. */
const KNOWN_KEYS = new Set([
  "sourceType",
  "author",
  "date",
  "url",
  "trust",
  "suspicious",
  "title",
]);

export function readFrontmatter(body: string): Frontmatter {
  if (!body.startsWith("---")) return {};

  // Scan for the real terminator rather than assuming it lands inside a fixed
  // window. A miss costs one linear pass over a string already in memory.
  let end = body.indexOf("\n---", 3);
  if (end === -1 || end > FRONTMATTER_LIMIT) {
    // Degrade to a partial read instead of discarding everything. The line
    // regex below is strict and the values are JSON, so the worst case is a
    // stray key — strictly better than dropping `suspicious` on the floor.
    end = Math.min(body.length, FRONTMATTER_LIMIT);
  }

  const out: Frontmatter = {};
  let started = false;
  for (const line of body.slice(3, end).split("\n")) {
    // Blank line ends it, but only once the block has started: the slice
    // begins at the newline straight after the opening `---`, so the first
    // element is always empty.
    //
    // This matters for the partial-read fallback above, which has no
    // terminator to stop at. The loop is last-wins, so ordinary body text
    // shaped like `url: https://evil.example/pwn` further down the document
    // would otherwise overwrite the real frontmatter — including trust and
    // suspicious, the two fields this reader exists to surface. Frontmatter
    // never contains a blank line; body text almost always does.
    if (line.trim() === "") {
      if (started) break;
      continue;
    }
    started = true;
    const match = /^([A-Za-z][A-Za-z0-9_]*):\s*(.+)$/.exec(line);
    if (!match) continue;
    const [, key, raw] = match as unknown as [string, string, string];
    // Only keys this reader actually models. Belt to the blank-line braces: an
    // unknown key cannot displace a known one, whatever the body says.
    if (!KNOWN_KEYS.has(key)) continue;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      value = raw;
    }
    (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

// --- scoring ----------------------------------------------------------------

function applyScoring(hits: SearchHit[], opts: SearchOptions): SearchHit[] {
  const recency = opts.recencyBoost ?? DEFAULT_SCORING.recencyBoost;
  const weights = opts.sourceWeights ?? DEFAULT_SCORING.sourceWeights;
  const hasWeights = Object.keys(weights).length > 0;
  if (!recency && !hasWeights) return hits; // the shipped default: QMD's own ranking

  const halfLife = opts.recencyHalfLifeDays ?? DEFAULT_SCORING.recencyHalfLifeDays;
  const maxBoost = opts.recencyMaxBoost ?? DEFAULT_SCORING.recencyMaxBoost;
  const now = Date.now();

  return hits
    .map((hit) => {
      let score = hit.score;
      if (hasWeights && hit.sourceType) {
        score *= (weights as Record<string, number>)[hit.sourceType] ?? 1;
      }
      if (recency && hit.date) {
        const ageDays = (now - Date.parse(hit.date)) / 86_400_000;
        if (Number.isFinite(ageDays) && ageDays >= 0) {
          score += maxBoost * Math.pow(0.5, ageDays / halfLife);
        }
      }
      return { ...hit, score };
    })
    .sort((a, b) => b.score - a.score);
}

function stripFrontmatter(chunk: string): string {
  if (!chunk.startsWith("---")) return chunk.trim();
  const end = chunk.indexOf("\n---", 3);
  return end === -1 ? chunk.trim() : chunk.slice(end + 4).trim();
}

function toHit(result: HybridQueryResult): SearchHit {
  const fm = readFrontmatter(result.body);
  return {
    path: result.displayPath || result.file,
    title: fm.title ?? result.title,
    score: result.score,
    // bestChunk can land on the frontmatter block itself; strip it so the
    // snippet shows prose rather than YAML the caller already has as fields.
    snippet: stripFrontmatter(result.bestChunk),
    sourceType: fm.sourceType,
    date: fm.date,
    url: fm.url,
    // Provenance is surfaced, not filtered: external mail stays in the corpus,
    // labelled so a claim's origin is visible at read time.
    trust: fm.trust,
    suspicious: fm.suspicious,
  };
}

// --- search -----------------------------------------------------------------

/**
 * Hybrid BM25 + vector search.
 *
 * Takes an array of queries and passes them as pre-expanded sub-searches.
 * store.search({ query }) would run QMD's own LLM expansion on top, which pays
 * for expansion twice and blurs the terms we deliberately chose.
 */
export async function qmdSearch(
  queries: string[],
  topK = 10,
  opts: SearchOptions = {},
): Promise<SearchHit[]> {
  if (queries.length === 0) return [];
  // `fresh` keys nothing. It used to be part of `opts` here, which meant a
  // {fresh:true} call wrote its result under a key no ordinary call could ever
  // read: the stale entry it was supposed to bypass survived untouched and was
  // still served to the next plain qmdSearch inside CACHE_TTL_MS, so `fresh`
  // refreshed nothing. The unreachable entry also counted toward
  // CACHE_MAX_ENTRIES and evicted live ones -- a slow leak in the long-lived
  // `pnpm sync mcp --http` process. Keyed on everything EXCEPT `fresh`, a
  // fresh call now skips the read and then overwrites what everyone else
  // reads, which is what it was always meant to do.
  // `{ ...opts }` so the delete lands on OUR copy: the caller's object is
  // untouched, which matters because the MCP server reuses one options object
  // across requests.
  const keyOpts: SearchOptions = { ...opts };
  delete keyOpts.fresh;
  const key = JSON.stringify(canonicalForKey([queries, topK, keyOpts]));

  // Drop everything when the index has changed under us, before any lookup.
  //
  // A null stamp is "I cannot tell", not "nothing changed", so it still drops
  // the cache -- for a corpus this sensitive, serving a purged document's
  // title and snippet because a stat failed is the wrong default. What was
  // wrong was only ever doing that: an unknown stamp cleared the Map on every
  // call AND still wrote the fresh result into it, an entry guaranteed to be
  // cleared by the next call. So the cache was not degraded, it was off, and
  // it churned a Map allocation per search for the whole life of a `pnpm sync
  // mcp --http` process that is documented to run for days.
  //
  // Skipping the WRITE while the stamp is unknown is the graceful version:
  // nothing stale is ever served, nothing accumulates, and caching resumes by
  // itself the moment the index can be stat'd again -- which on a fresh clone
  // is the very next search, because createStore() is what brings
  // index.sqlite into existence.
  const stamp = currentIndexStamp();
  const indexKnown = stamp !== null;
  if (!indexKnown || stamp !== indexStamp) {
    cache.clear();
    indexStamp = stamp;
  }

  if (indexKnown && !opts.fresh) {
    const cached = cache.get(key);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.hits;
  }

  const store = await getQmdStore();
  const expanded: ExpandedQuery[] = queries.flatMap((q) => [
    { type: "lex" as const, query: q },
    { type: "vec" as const, query: q },
  ]);

  const results = await store.search({
    queries: expanded,
    collection: QMD_COLLECTION,
    limit: topK,
    rerank: opts.rerank ?? true,
    ...(opts.intent ? { intent: opts.intent } : {}),
  });

  const hits = applyScoring(results.map(toHit), opts).slice(0, topK);
  if (indexKnown) cacheSet(key, { at: Date.now(), hits });
  return hits;
}

/**
 * Entity-aware search. Detects known people, clients and initiatives in the
 * query, loads their profiles, and adds expansion queries built from them.
 *
 * With no entity registry on disk this degrades to a plain qmdSearch.
 */
export async function qmdSearchExpanded(
  queries: string[],
  topK = 10,
  opts: SearchOptions = {},
): Promise<SearchHit[]> {
  const { buildExpansionQueries } = await import("./entities.js");
  const expansions = buildExpansionQueries(queries);
  const all = [...new Set([...queries, ...expansions])];
  return qmdSearch(all, topK, opts);
}
