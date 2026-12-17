import { knownInitiatives, wholeTokenRe, type Initiative } from "./entities.js";

/**
 * Workstream tagger.
 *
 * A document is tagged with every initiative whose keywords appear in its title
 * or body. Initiatives come from `data/entities.json` — the same list the entity
 * expander reads, so a project is defined once rather than kept in step in two
 * places.
 *
 * Keyword-based and deliberately simple. Tags are metadata, not a retrieval
 * gate: an untagged document is still fully searchable, so a missed tag costs
 * nothing a user would notice.
 */

/**
 * Terms that tag a document for an initiative. Falls back to the name and
 * aliases when `keywords` is absent, which is the common case — a project's own
 * name is usually the phrase appearing in documents about it.
 */
function keywordsFor(initiative: Initiative): string[] {
  if (initiative.keywords?.length) return initiative.keywords;
  return [initiative.name, ...initiative.aliases];
}

/**
 * Compiled patterns, keyed by slug *and* keywords rather than slug alone, so a
 * registry reloaded with `loadEntityRegistry(true)` cannot be matched against
 * patterns compiled from the previous contents of the file.
 */
const compiled = new Map<string, RegExp[]>();

function patternsFor(initiative: Initiative): RegExp[] {
  const keywords = keywordsFor(initiative);
  const key = `${initiative.slug}\u0000${keywords.join("|")}`;
  const cached = compiled.get(key);
  if (cached) return cached;
  // `(?<!\\w)...(?!\\w)`, not `\\b...\\b`. A `\\b` is a boundary between a word
  // and a non-word character, so a trailing one after a keyword ENDING in
  // punctuation can never be satisfied: in "Renewal for Vantage+ today" the
  // `+` and the following space are both non-word, so there is no boundary
  // between them and the pattern never fired. Registry values like
  // "Vantage+" and "Acme (EMEA)" -- the ones escapeRegExp exists for, see
  // entities.ts -- therefore matched NOTHING, silently, forever: every
  // document about that initiative got `workstreams: []` with nothing logged.
  // The lookarounds assert "not glued to a word character" instead, which is
  // what was actually meant, and still refuse a mid-word hit ("Q4" in "Q42").
  // Shared with entities.ts rather than spelled again here. Besides the
  // lookarounds above it also refuses a hit INSIDE an email address, which
  // this site needs for the same reason: a keyword like "Acme" otherwise tags
  // every document containing `sales@acme.com` with that workstream.
  const patterns = keywords.map((kw) => wholeTokenRe(kw));
  compiled.set(key, patterns);
  return patterns;
}

/**
 * Match a document against an explicit list. Pure: separating which initiatives
 * exist from how they are matched is what makes the matching testable.
 */
export function tagWorkstreamsWith(
  initiatives: Initiative[],
  title: string,
  body: string,
): string[] {
  if (initiatives.length === 0) return [];
  // Cap the scanned body: tagging is a heuristic, not worth a full-document
  // regex sweep on a 200KB thread.
  const haystack = `${title}\n${body.slice(0, 20_000)}`;
  return initiatives
    .filter((i) => patternsFor(i).some((re) => re.test(haystack)))
    .map((i) => i.slug);
}

export function tagWorkstreams(title: string, body: string): string[] {
  return tagWorkstreamsWith(knownInitiatives(), title, body);
}
