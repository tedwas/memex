import { existsSync, readFileSync, statSync } from "node:fs";
import { ENTITIES_PATH, PEOPLE_GRAPH_PATH } from "./paths.js";
import type { Person, TrustTier } from "./types.js";

/**
 * Entity registry: people, clients and initiatives.
 *
 * The people graph is hand-curated and tracked in git — not for backup, but
 * so `git diff` makes unauthorised modification visible. It is an
 * injection-persistence target: whoever can write to it gets a standing
 * instruction that re-applies to every future session.
 *
 * Both files are optional. On a fresh install neither exists, and every
 * function below degrades to an empty registry rather than failing.
 */

export type Client = { name: string; aliases: string[]; status?: string };
export type Initiative = {
  slug: string;
  name: string;
  /** Alternative names, matched when expanding a query. */
  aliases: string[];
  /**
   * Terms that tag a document as belonging to this initiative. Optional —
   * `tagWorkstreams` falls back to the name and aliases, which is usually what
   * you want. Set it when a project is discussed using words that are not its
   * name.
   */
  keywords?: string[];
};

/**
 * How recently a data file was checked for changes, in ms.
 *
 * The MCP server is long-lived: without this, editing `data/entities.json` or
 * `data/people-graph.json` — or creating one after the server started — left it
 * serving the old copy until someone restarted it, with nothing in the output
 * to say so. The window exists because the tagger and the mention extractor are
 * called per document: one stat per sync batch is free, one per document is not.
 */
const RELOAD_RECHECK_MS = 2_000;

let peopleCache: Person[] | null = null;
let peopleBroken = false;
let peopleStamp = "";
let peopleCheckedAt = 0;

function fileStamp(path: string): string {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "";
  }
}

/**
 * Validate one entry from the people graph.
 *
 * `data/people-graph.json` is hand-curated — `pnpm sync draft-graph` proposes
 * it and then you edit it — and it is read per document by
 * `extractPeopleMentioned` inside every sync agent. Casting the parsed array
 * straight to `Person[]` meant a single `null`, a missing `name`, or a `name`
 * that happened to be a number threw `Cannot read properties of null` on the
 * first document and failed all four syncs. Same reasoning as
 * `parseEntityRegistry`: one bad hand-edit should cost you that entry, not the
 * whole corpus.
 */
function toPerson(raw: unknown): Person | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.name !== "string" || !r.name.trim()) return null;
  // Every field, not just `name`. The promise above — one bad hand-edit costs
  // you that entry, not the whole corpus — was only kept for `name`, because
  // everything after the check was a blind cast. Three edits a person would
  // plausibly make broke it:
  //   - `"email": 1234` → extractPeopleMentioned does `person.email
  //     .toLowerCase()` behind a truthiness guard, and that call sits OUTSIDE
  //     the try that wraps exportDocument, so it kills all five agents on
  //     their first document.
  //   - `"initiatives": "Billing Replatform"` (string, not array) → the
  //     relationship pass iterates it and silently writes one `works_on` edge
  //     per CHARACTER.
  //   - `"manages": {}` → throws, and takes the whole post-sync pass with it.
  // Coercing here is the difference between a wrong entry and a dead sync.
  return {
    ...r,
    name: r.name,
    email: typeof r.email === "string" ? r.email : undefined,
    role: typeof r.role === "string" ? r.role : "",
    executive: r.executive === true,
    department: typeof r.department === "string" ? r.department : "",
    reportsTo: typeof r.reportsTo === "string" ? r.reportsTo : "",
    manages: strings(r.manages),
    initiatives: strings(r.initiatives),
    expertise: strings(r.expertise),
    chatSpaces: strings(r.chatSpaces),
    recentTopics: strings(r.recentTopics),
    qmdQueryHints: strings(r.qmdQueryHints),
  } as Person;
}

/**
 * Parse, and say whether the file was UNUSABLE as opposed to empty.
 *
 * "Broken" has to come from the parse, not from the text. The first version
 * of this asked `text.trim().length > 2`, which gets both ends wrong: `{}`
 * is the object-for-array mistake this codebase warns about elsewhere and
 * read as fine, while a valid empty graph written as "[\n]" read as broken
 * because it is three characters. Formatting must not decide it.
 */
export function parsePeopleGraphDetailed(text: string): { people: Person[]; broken: boolean } {
  // A UTF-8 BOM is what a Windows editor, or anything that round-trips
  // through Excel, leaves at the front. JSON.parse throws on it, so a
  // perfectly good graph read as broken and froze the rebuild.
  const body = text.replace(/^\uFEFF/, "");
  // An empty or whitespace-only file is an empty graph, the same as no file
  // at all -- `: >` or a truncated write, not a malformed one. Calling it
  // broken refuses the rebuild over a file with nothing wrong in it.
  if (body.trim() === "") return { people: [], broken: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { people: [], broken: true };
  }
  // A bare array is the shape. An object, a string, a number: somebody wrote
  // the wrong thing, and deriving zero people from it is not a fact about
  // their colleagues.
  if (!Array.isArray(parsed)) return { people: [], broken: true };
  const people = parsed.map(toPerson).filter((p): p is Person => p !== null);
  // An empty array is a legitimately empty graph. Entries that all failed to
  // become people is a malformed file.
  return { people, broken: parsed.length > 0 && people.length === 0 };
}

export function parsePeopleGraph(text: string): Person[] {
  return parsePeopleGraphDetailed(text).people;
}

export function loadPeopleGraph(force = false): Person[] {
  const now = Date.now();
  if (peopleCache && !force) {
    if (now - peopleCheckedAt < RELOAD_RECHECK_MS) return peopleCache;
    peopleCheckedAt = now;
    if (fileStamp(PEOPLE_GRAPH_PATH) === peopleStamp) return peopleCache;
  }
  peopleCheckedAt = now;
  peopleStamp = fileStamp(PEOPLE_GRAPH_PATH);
  if (!peopleStamp) {
    // No file at all is a fresh install, not a broken one. Clearing the flag
    // matters because this is module state in a process that can live for
    // days: break the graph, then delete it, and a sticky flag would make
    // every later post-sync refuse to rebuild until the process restarted.
    peopleBroken = false;
    peopleCache = [];
    return peopleCache;
  }
  let text: string;
  try {
    text = readFileSync(PEOPLE_GRAPH_PATH, "utf8");
  } catch (err) {
    console.warn(`[entities] cannot read ${PEOPLE_GRAPH_PATH}: ${(err as Error).message}`);
    // Unreadable is not "parsed to nothing" -- the callers that refuse on
    // `broken` would be refusing on a permission error, which no amount of
    // fixing the JSON clears.
    peopleBroken = false;
    peopleCache = [];
    return peopleCache;
  }
  const { people, broken } = parsePeopleGraphDetailed(text);
  peopleBroken = broken;
  if (broken) {
    console.warn(`[entities] ${PEOPLE_GRAPH_PATH} yielded no usable entries — ignoring it.`);
  }
  peopleCache = people;
  return peopleCache;
}

/**
 * The graph file is there and has content, but parsed to nothing.
 *
 * parsePeopleGraph degrades to [] rather than throwing, which is right for a
 * search path -- one trailing comma in a hand-edited file should not take the
 * sync down. It is wrong for the two passes that REPLACE a whole table from
 * the graph. Measured: add a trailing comma to data/people-graph.json and the
 * next post-sync run derived profiles for the clients and initiatives (which
 * come from entities.json, a different file) and zero people, so the
 * non-empty guard on replaceAllEntityProfiles never fired and every person
 * dossier was deleted. buildRelationships went the same way, and with an
 * empty nameByEmail every `attended` edge was re-keyed from display name back
 * to raw address -- the collapse canonicalParticipant exists to prevent.
 *
 * Callers that rewrite a table wholesale must ask this first and skip instead.
 * Rebuildable, so not a disaster -- but it happens unattended on the
 * 15-minute scheduler, which is where silent beats loud.
 */
export function peopleGraphIsBroken(): boolean {
  loadPeopleGraph();
  return peopleBroken;
}

/**
 * Clients, partners and initiatives you track.
 *
 * Data, not source: these live in `data/entities.json` so adding a project or a
 * client never means editing TypeScript and rebuilding. The file ships with
 * worked examples. An empty registry is valid — it simply turns off entity
 * expansion and workstream tagging, which is the correct behaviour on a fresh
 * install where nothing is known yet.
 */
/**
 * Escape a string for literal use inside a RegExp.
 *
 * Every pattern built here comes from hand-edited data — a client name, an
 * alias, a colleague's name — so the metacharacters are not hypothetical.
 * "Vantage+" and "Acme (EMEA)" threw `Nothing to repeat` and
 * `Unterminated group` out of query expansion, and a name like "A* Smith"
 * was worse: it did not throw, it matched a zero-width prefix and silently
 * rewrote the query into something that retrieves the wrong person's work.
 */
export function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export type EntityRegistry = { clients: Client[]; initiatives: Initiative[] };

/**
 * A fresh empty registry each time. Not a shared constant: every path that
 * gives up — missing file, unreadable file, bad JSON — returns one of these
 * and hands it straight to callers (and caches it), so a single mutation by a
 * caller would poison every later "empty" result for the life of the process.
 * The MCP server is exactly where that would never be noticed.
 */
function emptyRegistry(): EntityRegistry {
  return { clients: [], initiatives: [] };
}

/**
 * Parse a registry document. Pure, so the shape rules are testable without a
 * filesystem.
 *
 * Every failure degrades to an empty list rather than throwing. The file is
 * hand-edited by whoever installed this, and a typo in it should cost you query
 * expansion for the session, not every sync until you notice.
 */
function strings(value: unknown): string[] {
  // Blank entries are dropped, not kept: an empty alias compiles to /\b\b/i,
  // which matches every document and tags the whole corpus with one slug.
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : [];
}

function toClient(raw: unknown): Client | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.name !== "string" || !r.name.trim()) return null;
  return {
    name: r.name,
    aliases: strings(r.aliases),
    ...(typeof r.status === "string" ? { status: r.status } : {}),
  };
}

function toInitiative(raw: unknown): Initiative | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.slug !== "string" || !r.slug.trim()) return null;
  if (typeof r.name !== "string" || !r.name.trim()) return null;
  const keywords = strings(r.keywords);
  return {
    slug: r.slug,
    name: r.name,
    aliases: strings(r.aliases),
    ...(keywords.length > 0 ? { keywords } : {}),
  };
}

export function parseEntityRegistry(text: string): EntityRegistry {
  let parsed: Partial<EntityRegistry>;
  try {
    parsed = JSON.parse(text) as Partial<EntityRegistry>;
  } catch {
    return emptyRegistry();
  }
  if (typeof parsed !== "object" || parsed === null) return emptyRegistry();
  // Normalise rather than trust. `aliases` is spread by both the query expander
  // and the workstream tagger, and the tagger runs per document inside every
  // agent — so one entry written without it (easy to do: the field is obvious
  // only once you have seen an example) would otherwise throw "not iterable" on
  // the first document and fail all four syncs.
  return {
    clients: (Array.isArray(parsed.clients) ? parsed.clients : [])
      .map(toClient)
      .filter((c): c is Client => c !== null),
    initiatives: (Array.isArray(parsed.initiatives) ? parsed.initiatives : [])
      .map(toInitiative)
      .filter((i): i is Initiative => i !== null),
  };
}

let registryCache: EntityRegistry | null = null;
let registryStamp = "";
let registryCheckedAt = 0;

export function loadEntityRegistry(force = false): EntityRegistry {
  const now = Date.now();
  if (registryCache && !force) {
    if (now - registryCheckedAt < RELOAD_RECHECK_MS) return registryCache;
    registryCheckedAt = now;
    if (fileStamp(ENTITIES_PATH) === registryStamp) return registryCache;
  }
  registryCheckedAt = now;
  registryStamp = fileStamp(ENTITIES_PATH);
  if (!registryStamp) {
    registryCache = emptyRegistry();
    return registryCache;
  }
  let text: string;
  try {
    text = readFileSync(ENTITIES_PATH, "utf8");
  } catch (err) {
    // Unreadable is the same class of problem as unparseable: warn, carry on
    // without expansion. Throwing here would take down every sync.
    console.warn(`[entities] cannot read ${ENTITIES_PATH}: ${(err as Error).message}`);
    registryCache = emptyRegistry();
    return registryCache;
  }
  const parsed = parseEntityRegistry(text);
  // Warn only when entries were actually discarded. `{"clients":[],"initiatives":[]}`
  // is the documented fresh-install state, and warning on it every single run
  // trains people to ignore the one message that means something.
  let raw: unknown;
  let valid = true;
  try {
    raw = JSON.parse(text);
  } catch {
    console.warn(`[entities] ${ENTITIES_PATH} is not valid JSON — ignoring it.`);
    valid = false;
  }
  if (valid) {
    const obj = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : null;
    // A key that is PRESENT but not an array is the same mistake one level
    // down — `"clients": {...}` instead of `"clients": [...]` — and it used to
    // pass this check whenever the other key happened to be a valid array.
    const badlyTyped = obj
      ? (["clients", "initiatives"] as const).filter(
          (k) => k in obj && !Array.isArray(obj[k]),
        )
      : [];
    const hasEitherKey =
      obj !== null && (Array.isArray(obj.clients) || Array.isArray(obj.initiatives));
    if (badlyTyped.length > 0) {
      console.warn(
        `[entities] ${ENTITIES_PATH}: ${badlyTyped.map((k) => `"${k}"`).join(" and ")} ` +
          `must be an array — everything under it was ignored.`,
      );
    }
    if (!hasEitherKey) {
      // The commonest mistake is writing this file in the shape of its
      // neighbour: data/people-graph.json is a top-level array, this one is an
      // object with "clients" and "initiatives". Silently returning an empty
      // registry for that made two perfectly good entries vanish without a word.
      console.warn(
        `[entities] ${ENTITIES_PATH} has no "clients" or "initiatives" array at the top ` +
          `level — expected {"clients": [...], "initiatives": [...]}. Ignoring it. ` +
          `(data/people-graph.json is the one that is a bare array.)`,
      );
    } else {
      const rawCount =
        (Array.isArray(obj!.clients) ? (obj!.clients as unknown[]).length : 0) +
        (Array.isArray(obj!.initiatives) ? (obj!.initiatives as unknown[]).length : 0);
      const kept = parsed.clients.length + parsed.initiatives.length;
      if (kept < rawCount) {
        console.warn(
          `[entities] ${ENTITIES_PATH}: ignored ${rawCount - kept} of ${rawCount} entries ` +
            `(a client needs a "name"; an initiative needs a "slug" and a "name").`,
        );
      }
    }
  }
  registryCache = parsed;
  return registryCache;
}

export function knownClients(): Client[] {
  return loadEntityRegistry().clients;
}

export function knownInitiatives(): Initiative[] {
  return loadEntityRegistry().initiatives;
}

/**
 * First name -> full name, with priority resolution. When two colleagues share
 * a first name the map holds no entry: guessing is worse than not expanding,
 * because a wrong expansion silently retrieves the wrong person's work.
 */
export function firstNameToFull(): Map<string, string> {
  return firstNameToFullFrom(loadPeopleGraph());
}

/** Unambiguous first names within one list. Shared by the file-backed version. */
export function firstNameToFullFrom(people: Person[]): Map<string, string> {
  const byFirst = new Map<string, Set<string>>();
  for (const person of people) {
    const first = person.name.split(/\s+/)[0]?.toLowerCase();
    if (!first) continue;
    // A Set, so two identical rows — easy to end up with after `draft-graph`
    // plus a hand edit — count as one person rather than silently making the
    // first name "ambiguous" and turning expansion off for them.
    const names = byFirst.get(first) ?? new Set<string>();
    names.add(person.name);
    byFirst.set(first, names);
  }
  const resolved = new Map<string, string>();
  for (const [first, names] of byFirst) {
    const only = names.size === 1 ? [...names][0] : undefined;
    if (only) resolved.set(first, only);
  }
  return resolved;
}

export function expandPersonName(name: string): string {
  return firstNameToFull().get(name.trim().toLowerCase()) ?? name;
}

export type TrackedEntity = { entity: string; entityType: "person" | "client" | "initiative" };

export function buildTrackedEntities(): TrackedEntity[] {
  return [
    ...loadPeopleGraph().map((p) => ({ entity: p.name, entityType: "person" as const })),
    ...knownClients().map((c) => ({ entity: c.name, entityType: "client" as const })),
    ...knownInitiatives().map((i) => ({ entity: i.name, entityType: "initiative" as const })),
  ];
}

/**
 * Extra sub-queries derived from entities named in the query. Returns [] when
 * nothing is recognised, which is the case on a fresh install with no
 * people graph or entity registry.
 */
export function buildExpansionQueries(queries: string[]): string[] {
  return buildExpansionQueriesWith(
    loadPeopleGraph(),
    knownClients(),
    knownInitiatives(),
    queries,
  );
}

/**
 * The expansion itself, taking its entities as arguments so the matching rules
 * are testable without a filesystem — the same split as `tagWorkstreamsWith`.
 * `expandPersonName` still reads the graph; that lookup is a no-op when the
 * people list passed here is empty, which is the case every test uses.
 */
export function buildExpansionQueriesWith(
  people: Person[],
  clients: Client[],
  initiatives: Initiative[],
  queries: string[],
): string[] {
  if (people.length === 0 && clients.length === 0 && initiatives.length === 0) {
    return [];
  }

  // Resolved from the list passed in, not from the people graph on disk. The
  // old code called `expandPersonName`, which reads the module-global graph —
  // so this function's behaviour depended on a file it does not take as an
  // argument, and a test supplying its own people got first-name matching
  // silently turned off.
  const firstNames = firstNameToFullFrom(people);

  const out = new Set<string>();
  for (const query of queries) {
    const lower = query.toLowerCase();

    for (const person of people) {
      const first = person.name.split(/\s+/)[0]?.toLowerCase();
      // Bounded, all three of them. A bare `includes` matched a one-word name
      // inside a longer word — a colleague called "Al" turned "what did alice
      // say" into "what did al@x.comice say".
      //
      // `wholeTokenRe`, not `\b`: this loop was written with `\b` and left
      // that way when the client and initiative loops below were converted, so
      // a colleague recorded as "Marcus Avery Jr." could not be matched at
      // all — `\b` wants a word character on the inside edge and the name ends
      // in a dot. The email gets its own boundary; see emailTokenRe for why
      // `\w` is the wrong one for an address.
      const fullNameRe = wholeTokenRe(person.name);
      const byFullName = fullNameRe.test(query);
      const byFirstName =
        !!first &&
        wholeTokenRe(first).test(query) &&
        firstNames.get(first) === person.name;
      const byEmail = !!person.email && matchesEmailToken(lower, person.email);
      if (!byFullName && !byFirstName && !byEmail) continue;

      // Only rewrite a name into an address when the address is not already
      // there. The name pattern for "grace" used to match inside
      // "grace@example.com" — `@` is not a word character, so neither `\b` nor
      // bare lookarounds stop at it — and expanding a query that already named
      // the person by email produced "grace@example.com@example.com".
      //
      // `wholeTokenRe` now refuses to match inside an address at all, so this
      // guard is belt-and-braces for that case. It still earns its keep for
      // the one it was never about: a person reached by `byEmail` alone, where
      // there is no name span in the query to replace.
      if (person.email && !byEmail) {
        // Replace the span that actually matched. Swapping the FULL name when
        // only the first name was written is a no-op, and the unchanged query
        // is then dropped by the de-duplication below — so "what did grace say"
        // produced no expansion at all.
        const needle = byFullName ? fullNameRe : wholeTokenRe(first ?? person.name);
        out.add(query.replace(needle, person.email));
      }
      for (const hint of person.qmdQueryHints ?? []) out.add(hint);
      for (const initiative of person.initiatives ?? []) out.add(`${person.name} ${initiative}`);
    }

    for (const client of clients) {
      for (const alias of [client.name, ...client.aliases]) {
        // Bounded, exactly like the person loop above. A bare `includes` plus
        // an UNBOUNDED replace turned "maximum revenue this quarter" into
        // "Maxwell Corpimum revenue this quarter" for a client aliased "Max".
        // That string survives the dedup below and goes to qmdSearch as a real
        // lexical AND vector sub-query, so it polluted BM25 and RRF for every
        // query containing "maximum", "maximise", etc.
        //
        // Lookarounds rather than `\b` so a client called "Vantage+" or
        // "Tamarind!" still matches -- see wholeTokenRe, and patternsFor() in
        // taxonomy.ts.
        const re = wholeTokenRe(alias);
        if (re.test(query)) out.add(query.replace(re, client.name));
      }
    }

    for (const initiative of initiatives) {
      for (const alias of [initiative.name, initiative.slug, ...initiative.aliases]) {
        // Same rule: a slug as short as "art" otherwise fired on "article"
        // and prefixed an unrelated initiative onto the query.
        if (wholeTokenRe(alias).test(query)) {
          out.add(`${initiative.name} ${query}`);
        }
      }
    }
  }

  for (const query of queries) out.delete(query);
  return [...out];
}

/**
 * Compiled matchers, keyed by the literal they match.
 *
 * `extractPeopleMentioned` runs once per document inside every sync agent, and
 * bounding it turned a single `includes` scan into one `RegExp` construction
 * per person per document. Measured on a 400-person graph that is 800
 * constructions a document — 0.24 ms, or roughly 5 s of pure compilation
 * across a 21,000-document re-export. Small, but entirely wasted: the needles
 * are the hand-curated people graph and entity registry, so the same few
 * hundred patterns are rebuilt from scratch for every document.
 *
 * Keyed by the literal and not by the `Person` object, because the graph is
 * re-parsed whenever its mtime changes and that hands back fresh objects for
 * identical names.
 *
 * Handing out a SHARED RegExp instance is only safe because nothing here uses
 * the `g` or `y` flag: those are the flags that make `lastIndex` persist
 * between calls, which would make `.test()` stateful across documents. If a
 * pattern below ever needs `g`, it must not come from this cache.
 */
const tokenPatterns = new Map<string, RegExp>();

/**
 * Cap on the pattern cache. The keys are entity names and addresses, so in
 * every real case the map is bounded by the size of two hand-edited files.
 * The cap exists only so a pathological registry cannot grow it without limit
 * inside an MCP server that stays up for days. Clearing wholesale rather than
 * evicting an LRU: a cache this small either fits or is being misused.
 */
const MAX_TOKEN_PATTERNS = 4_096;

function cachedPattern(key: string, build: () => RegExp): RegExp {
  const hit = tokenPatterns.get(key);
  if (hit) return hit;
  if (tokenPatterns.size >= MAX_TOKEN_PATTERNS) tokenPatterns.clear();
  const built = build();
  tokenPatterns.set(key, built);
  return built;
}

/** The characters an email address is built from, as a character-class body. */
const ADDRESS_CHARS = "A-Za-z0-9._%+\\-";

/**
 * `needle` matched only where it is a token in prose, and not a fragment of an
 * email address.
 *
 * Two separate things, and they pull in opposite directions.
 *
 * **Lookarounds rather than `\b`**, because `\b` asserts that the character on
 * the INSIDE edge is a word character — so a needle that begins or ends with
 * punctuation can never match. `\bVantage+\b`, `\bTamarind!\b`, `\bAcme
 * (EMEA)\b` and a colleague recorded as `Marcus Avery Jr.` all fail that way,
 * silently and in the one place it matters. See patternsFor() in taxonomy.ts.
 *
 * **Not inside an address**, because loosening the edge the way above is not
 * enough on its own: `@` and `.` are not word characters either, so
 * `(?<!\w)al(?!\w)` happily matches the "al" in `bob.al@x.com`, and the
 * expansion then rewrites that span — `mail bob.al@x.com today` became `mail
 * bob.al@x.com@x.com today`, which survives the dedup and goes to qmdSearch as
 * a real lexical AND vector sub-query. `\b` did exactly the same, so this is
 * its own defect rather than fallout from the conversion.
 *
 * The predicate is NOT the mirror of emailTokenRe. That one asks "is this the
 * whole address", and its answer is a character class. The question here is
 * "is this span part of SOME address", and an address is `local@domain`, so
 * the span is part of one exactly when the unbroken run of address characters
 * around it also contains an `@`. Which side the `@` falls on says where the
 * span sits:
 *
 *   - followed by `[addr]*@`  -> the span is in the local part
 *     (`bob.al@x.com`, `al@x.company`, `bob+al@x.com`)
 *   - preceded by `@[addr]*`  -> the span is in the domain
 *     (`x@al.com`, `x@sub.al.com`)
 *
 * Stated that way it costs nothing in prose, because the run stops at the
 * first space. `mail bob@x.com and tell Al` still matches "Al": there is an
 * `@` to the left, but spaces break the run before it. A character class would
 * not have managed that — forbidding a preceding `.` outright would also have
 * dropped "the meeting ended.Al will follow up".
 *
 * Ordinary punctuation is untouched, each one a test: `Al, can you`, `(Al)`,
 * `Al's`, `Al. How are you?`, `Al` alone, `ask Al` at the end of a string, and
 * a name that legitimately carries a dot, `Marcus Avery Jr.`.
 *
 * One consequence worth knowing: a person whose graph entry has NO email, but
 * whose name turns up inside an address, is no longer reported as mentioned.
 * That is the intended reading — an address is matched by emailTokenRe, which
 * knows whose it is; a bare name next to an `@` does not.
 *
 * Not covered, deliberately: a bare hostname with no `@`, so `visit Al.com`
 * still matches "Al". That is a URL, not an address, and telling the two apart
 * needs more than a boundary.
 *
 * The two quantifiers are BOUNDED, and that is not tidiness. Written open —
 * `@[addr]*` and `[addr]*@` — the lookbehind walks the whole address-character
 * run back from every position the literal matches, which is quadratic in the
 * length of that run. Measured on one unbroken run of `al.` prefixed with
 * `@`: 8 KB took 4.5 ms, 40 KB took 113 ms, and 200 KB did not finish inside
 * two minutes. Gmail and Chat bodies are adversary-writable by anyone who can
 * send mail, `extractPeopleMentioned` is handed the whole body with no size
 * cap, and it runs once per person — so that is a sync-stopping input someone
 * could post. The bounds are RFC 5321 §4.5.3.1: a local part is at most 64
 * octets and a domain at most 255, so a run longer than that is not an address
 * and declining to search it is the correct answer, not an approximation.
 * Bounded, the same inputs are flat at 0.011 ms.
 */
export function wholeTokenRe(needle: string): RegExp {
  return cachedPattern(
    `w:${needle}`,
    () =>
      new RegExp(
        `(?<!@[${ADDRESS_CHARS}]{0,255})(?<!\\w)${escapeRegExp(needle)}` +
          `(?!\\w)(?![${ADDRESS_CHARS}]{0,64}@)`,
        "i",
      ),
  );
}

/**
 * `email` matched only where it is the WHOLE address.
 *
 * `\w` lookarounds are the right boundary for a name and the wrong one for an
 * address, because `.` is not a word character and an address is full of them.
 * `(?<!\w)al@x.com(?!\w)` rejects `pal@x.com`, which is the case that gets
 * quoted, and accepts two that are just as wrong:
 *
 *   - `bob.al@x.com` ends with the literal `al@x.com`, and the character in
 *     front of it is `.`, which `(?<!\w)` allows.
 *   - `al@x.com.au` starts with the literal `al@x.com`, and the character
 *     after it is `.`, which `(?!\w)` allows.
 *
 * Both attach a document to a different real person. So the predicate has to
 * be "not adjacent to anything an address is made of", and that alphabet is
 * `[A-Za-z0-9._%+-]` plus `@` — not `\w`.
 *
 * The one place that is not simply "add `.` to the class" is a TRAILING dot,
 * because "mail al@x.com." is a sentence and `al@x.com.au` is a different
 * address. What tells them apart is the character after the dot: a dot inside
 * an address is always followed by more address. Hence the second lookahead,
 * `(?!\.[A-Za-z0-9])` — it rejects `al@x.com.au` and still matches a
 * sentence-final `al@x.com.`. A leading dot needs no such care: an address
 * never begins at a dot, so `.` can stay in the left-hand class outright.
 *
 * Worked cases, each one a test in entities.test.ts:
 *
 *   mail al@x.com            match     (end of text)
 *   mail al@x.com.           match     (sentence-final dot)
 *   mail <al@x.com>          match
 *   mail al@x.com, thanks    match
 *   mail pal@x.com           no match  (left: word char)
 *   mail bob.al@x.com        no match  (left: dot, inside a longer local part)
 *   mail al@x.com.au         no match  (right: dot then more address)
 *   mail al@x.company        no match  (right: word char)
 */
function emailTokenRe(email: string): RegExp {
  return cachedPattern(
    `e:${email}`,
    () =>
      new RegExp(
        `(?<![A-Za-z0-9._%+\\-@])${escapeRegExp(email)}(?![A-Za-z0-9_%+\\-@])(?!\\.[A-Za-z0-9])`,
        "i",
      ),
  );
}

/** True when `needle` appears in `haystack` not glued to a word character. */
function matchesWholeToken(haystack: string, needle: string): boolean {
  if (needle.length === 0) return false;
  return wholeTokenRe(needle).test(haystack);
}

/** True when `email` appears in `haystack` as a complete address. */
function matchesEmailToken(haystack: string, email: string): boolean {
  if (email.length === 0) return false;
  return emailTokenRe(email).test(haystack);
}

/** Names mentioned in a document body. Keyword-based, deliberately simple. */
export function extractPeopleMentioned(text: string): string[] {
  return extractPeopleMentionedFrom(loadPeopleGraph(), text);
}

/**
 * The extraction itself, taking its people as an argument so the matching
 * rules are testable without a filesystem — the same split as
 * `buildExpansionQueriesWith` and `tagWorkstreamsWith`.
 */
export function extractPeopleMentionedFrom(people: Person[], text: string): string[] {
  if (people.length === 0) return [];
  const found = new Set<string>();
  const lower = text.toLowerCase();
  for (const person of people) {
    // Bounded, for the third time in this file -- see the person loop in
    // buildExpansionQueries. A bare `includes` made a colleague named "Al",
    // "Ed" or "Art" "mentioned" by every document containing "always",
    // "educate" or "article". Unlike the query-expansion case this one
    // PERSISTS: the result goes into metadata.peopleMentioned, the exported
    // frontmatter and the entity graph, so the wrong answer is then read back
    // as fact by everything downstream.
    //
    // The email check is bounded by the ADDRESS alphabet, not by `\w`: the
    // `\w` version rejects `pal@x.com` but accepts `bob.al@x.com` and
    // `al@x.com.au`, both of which are somebody else. See emailTokenRe.
    if (matchesWholeToken(lower, person.name)) found.add(person.name);
    else if (person.email && matchesEmailToken(lower, person.email)) found.add(person.name);
  }
  return [...found];
}

/**
 * Resolve a free-text initiative label to its registry slug.
 *
 * `people-graph.json` lists each person's initiatives the way a human writes
 * them — usually the display name ("Billing Replatform"), sometimes an alias.
 * `entity_relationships` and `entity_profiles.entity_id` both key initiatives
 * by slug, so an unresolved label writes an edge that no profile lookup will
 * ever join against, and the initiative silently shows nobody working on it.
 *
 * Falls back to the input unchanged when nothing matches, so a label for an
 * initiative that is not in the registry still produces a usable edge.
 */
export function initiativeSlug(label: string): string {
  return initiativeSlugFrom(knownInitiatives(), label);
}

/** Resolve against a supplied list. Shared by the file-backed version. */
export function initiativeSlugFrom(initiatives: Initiative[], label: string): string {
  const want = label.trim().toLowerCase();
  if (!want) return label;
  for (const initiative of initiatives) {
    if (initiative.slug.toLowerCase() === want) return initiative.slug;
    if (initiative.name.toLowerCase() === want) return initiative.slug;
    if (initiative.aliases.some((a) => a.toLowerCase() === want)) return initiative.slug;
  }
  return label;
}

/**
 * The real address from an RFC-5322 `From` header, lowercased.
 *
 * Strips RFC-5322 comments and quoted-strings, takes the one angle-addr that
 * remains, and returns "" unless what it found is a SINGLE addr-spec.
 *
 * Every simpler rule here has been forgeable. A first-match regex reads a
 * quoted display name as the address; a last-match regex reads a trailing
 * comment as the address; and stripping both but trusting the result lets a
 * plain `mailbox-list` through -- `From: attacker@evil.net, you@corp.com` is
 * legal RFC 5322 with no angle brackets at all, and taking the text after the
 * last "@" hands back the victim's domain.
 *
 * Each of those labelled an external sender `trust: internal`, which drops the
 * `⚠ EXTERNAL` marker the query session uses to tell adversary-written text
 * apart. So the rule is: one address, or nothing.
 *
 * Returns "" when there is no address to find, which every caller must treat
 * as untrusted rather than as a match.
 */
export function addressFromHeader(from: string): string {
  // Strip RFC-5322 comments and quoted-strings FIRST, then take the angle-addr
  // from what structurally remains. Neither a first-match nor a last-match
  // regex can be right, because both a quoted display name and a trailing
  // comment may legally contain angle brackets:
  //
  //   "Jane <jane@corp.com>" <attacker@evil.net>     first-match forges Jane
  //   Attacker <attacker@evil.net> (<jane@corp.com>) last-match forges Jane
  //
  // Both are valid RFC 5322 -- `ctext` includes "<" (60) and ">" (62) -- and
  // both are deliverable. Taking the last angle-addr closed the first and
  // opened the second; this closes both. It also fixes the ordinary
  // sendmail-style `user@host (Full Name)`, whose domain previously came back
  // as "host (full name)" because the comment was never removed.
  let out = "";
  let depth = 0; // comment nesting -- RFC 5322 comments nest
  let quoted = false;
  for (let i = 0; i < from.length; i++) {
    const ch = from[i];
    // A quoted-pair is only legal INSIDE a quoted-string or a comment. Outside
    // one, the backslash is an ordinary character -- honouring it there let
    // `\<jane@corp.com\> <attacker@evil.net>` inject a "<" and win the
    // angle-addr. Left literal, the token carries a backslash and fails the
    // single-address check below.
    if (ch === "\\" && i + 1 < from.length && (quoted || depth > 0)) {
      i++;
      continue;
    }
    if (quoted) {
      if (ch === '"') quoted = false;
      continue; // the display name itself is never the address
    }
    if (depth > 0) {
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      continue;
    }
    if (ch === "(") {
      depth++;
      continue;
    }
    out += ch;
  }

  // ONE angle-addr in what structurally remains, or none.
  //
  // Taking the FIRST "<" was forgeable by an unquoted phrase containing one:
  //
  //   Jane<jane@google.com> <attacker@evil.net>
  //
  // That is malformed RFC 5322 -- `atom` excludes "<", so a phrase has to
  // quote it -- but nothing upstream rejects a malformed header, and
  // `mail.author` is the raw From line. The first "<" won and the message was
  // trusted as jane@google.com.
  //
  // Two rules, and it is the SECOND that closes the case above: nothing but
  // whitespace may follow the angle-addr, so a second mailbox after it is
  // refused whether or not it brought its own bracket. The count is the
  // cheaper half -- it rejects a doubled or nested bracket before the slice
  // produces a candidate that the addr-spec check below would have to catch.
  // Neither re-opens the last-match hole, because neither picks: more than
  // one candidate means no way to tell which is the mailbox, so none is.
  if ((out.match(/</g) ?? []).length > 1) return "";
  const open = out.indexOf("<");
  let candidate: string;
  if (open !== -1) {
    const close = out.indexOf(">", open + 1);
    if (close === -1) return "";
    if (out.slice(close + 1).trim() !== "") return "";
    candidate = out.slice(open + 1, close);
  } else {
    candidate = out;
  }
  candidate = candidate.trim().toLowerCase();

  // ONE addr-spec or nothing. No whitespace, no comma or semicolon, no
  // backslash or stray bracket, exactly one "@". A `mailbox-list` with two
  // addresses, a group (`undisclosed-recipients:;`), or a mangled token all
  // land here and return "" -- which every caller already treats as untrusted.
  return SINGLE_ADDRESS.test(candidate) ? candidate : "";
}

/** Exactly one addr-spec: no whitespace, no list separators, one "@". */
const SINGLE_ADDRESS = /^[^\s<>()[\],;:@\\"]+@[^\s<>()[\],;:@\\"]+$/;

/** The domain of an RFC-5322 `From` header, or "" when there is none. */
export function domainFromHeader(from: string): string {
  const address = addressFromHeader(from);
  const at = address.lastIndexOf("@");
  if (at === -1) return "";
  return address.slice(at + 1).trim();
}

/**
 * The trust tier for a document authored by one address.
 *
 * Shared because three sources were each deciding this separately and two of
 * them were not deciding it at all: Calendar and Drive wrote a literal
 * `trust: "internal"`. Anyone on the internet can put an event on your primary
 * calendar by sending an invite, and anyone can share a Doc with you, so both
 * carried fully third-party-authored text — title, description, organiser
 * name — with no `⚠ EXTERNAL` marker. The marker's absence reads as a positive
 * claim that the text came from inside the domain, which for those documents
 * was false.
 *
 * Fails closed: no own-domain configured, no parseable address, or a
 * look-alike domain all return "external". Exact match, never endsWith, so
 * `notexample.com` cannot pass as `example.com`.
 */
export function trustForAddress(from: string | null | undefined, ownDomain: string): TrustTier {
  const own = ownDomain.trim().toLowerCase();
  if (!own) return "external";
  const domain = domainFromHeader(from ?? "").toLowerCase();
  return domain && domain === own ? "internal" : "external";
}
