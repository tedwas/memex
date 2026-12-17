import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parsePeopleGraphDetailed,
  buildExpansionQueriesWith,
  addressFromHeader,
  domainFromHeader,
  trustForAddress,
  escapeRegExp,
  initiativeSlugFrom,
  parseEntityRegistry,
  parsePeopleGraph,
} from "./entities.js";
import { floorFromYears, resolveIdentity } from "./paths.js";
import { tagWorkstreamsWith } from "./taxonomy.js";
import type { Client, Initiative } from "./entities.js";
import type { Person } from "./types.js";

// --- parseEntityRegistry ----------------------------------------------------
// The file is hand-edited by whoever installed this, so every malformed shape
// must degrade to "no entities" rather than throwing somewhere downstream.

test("parses a well-formed registry", () => {
  const r = parseEntityRegistry(
    JSON.stringify({
      clients: [{ name: "Northwind", aliases: ["NWT"] }],
      initiatives: [{ slug: "billing", name: "Billing", aliases: [] }],
    }),
  );
  assert.equal(r.clients.length, 1);
  assert.equal(r.initiatives[0]?.slug, "billing");
});

test("an entry written without `aliases` is usable, not a landmine", () => {
  // `aliases` is spread by both the query expander and the workstream tagger,
  // and the tagger runs per document inside every agent. Left undefined it threw
  // "not iterable" on the first document and failed all four syncs — from a
  // registry entry that looked perfectly reasonable to the person who wrote it.
  const r = parseEntityRegistry(
    '{"clients": [{"name": "Northwind"}], "initiatives": [{"slug": "q4", "name": "Q4 Planning"}]}',
  );
  assert.deepEqual(r.clients[0]?.aliases, []);
  assert.deepEqual(r.initiatives[0]?.aliases, []);
  assert.doesNotThrow(() => tagWorkstreamsWith(r.initiatives, "Q4 Planning kickoff", "body"));
  assert.deepEqual(tagWorkstreamsWith(r.initiatives, "Q4 Planning kickoff", "body"), ["q4"]);
});

test("entries missing a required field are dropped, not half-built", () => {
  const r = parseEntityRegistry(
    JSON.stringify({
      clients: [{ name: "Good", aliases: [] }, { aliases: ["no name"] }, { name: "   " }, null, "x"],
      initiatives: [
        { slug: "ok", name: "Fine", aliases: [] },
        { slug: "no-name" },
        { name: "no slug" },
      ],
    }),
  );
  assert.deepEqual(r.clients.map((c) => c.name), ["Good"]);
  assert.deepEqual(r.initiatives.map((i) => i.slug), ["ok"]);
});

test("non-string aliases and keywords are filtered out", () => {
  const r = parseEntityRegistry(
    '{"clients": [{"name": "A", "aliases": ["ok", 7, null, {"a": 1}]}], "initiatives": [{"slug": "s", "name": "N", "aliases": "not-an-array", "keywords": [1, "kw"]}]}',
  );
  assert.deepEqual(r.clients[0]?.aliases, ["ok"]);
  assert.deepEqual(r.initiatives[0]?.aliases, []);
  assert.deepEqual(r.initiatives[0]?.keywords, ["kw"]);
});

test('ignores "//" comment keys, which the shipped examples use', () => {
  const r = parseEntityRegistry(
    '{"//": "a note", "//clients": "another", "clients": [{"name": "A", "aliases": []}], "initiatives": []}',
  );
  assert.equal(r.clients.length, 1);
  assert.equal(r.initiatives.length, 0);
});

for (const [label, text] of [
  ["malformed JSON", "{ not json"],
  ["a JSON array instead of an object", "[]"],
  ["null", "null"],
  ["an object with neither key", "{}"],
  ["clients as a string", '{"clients": "nope", "initiatives": []}'],
  ["initiatives as an object", '{"clients": [], "initiatives": {"a": 1}}'],
] as const) {
  test(`degrades to an empty registry: ${label}`, () => {
    const r = parseEntityRegistry(text);
    assert.deepEqual(r, { clients: [], initiatives: [] });
  });
}

// --- tagWorkstreamsWith -----------------------------------------------------

const BILLING: Initiative = {
  slug: "billing-replatform",
  name: "Billing Replatform",
  aliases: ["Billing V2"],
  keywords: ["billing replatform", "invoicing rewrite"],
};

/** No `keywords` — the name and aliases must be used instead. */
const ONBOARDING: Initiative = {
  slug: "onboarding-revamp",
  name: "Onboarding Revamp",
  aliases: ["Onboarding Project"],
};

test("tags from explicit keywords", () => {
  assert.deepEqual(
    tagWorkstreamsWith([BILLING], "Notes", "we discussed the invoicing rewrite today"),
    ["billing-replatform"],
  );
});

test("falls back to name and aliases when keywords are absent", () => {
  assert.deepEqual(
    tagWorkstreamsWith([ONBOARDING], "Onboarding Revamp kickoff", ""),
    ["onboarding-revamp"],
  );
  assert.deepEqual(
    tagWorkstreamsWith([ONBOARDING], "Notes", "the Onboarding Project slipped"),
    ["onboarding-revamp"],
  );
});

test("an unrelated document gets no tags", () => {
  assert.deepEqual(tagWorkstreamsWith([BILLING, ONBOARDING], "Lunch", "sandwiches"), []);
});

test("an empty initiative list tags nothing", () => {
  assert.deepEqual(tagWorkstreamsWith([], "Billing Replatform", "invoicing rewrite"), []);
});

test("matches on word boundaries, so a longer word is not a hit", () => {
  const catalog: Initiative = { slug: "catalog", name: "Catalog", aliases: [] };
  assert.deepEqual(tagWorkstreamsWith([catalog], "Notes", "the catalogue is late"), []);
  assert.deepEqual(tagWorkstreamsWith([catalog], "Notes", "the catalog is late"), ["catalog"]);
});

test("regex metacharacters in a keyword are escaped, not interpreted", () => {
  const cpp: Initiative = { slug: "cpp", name: "C++ migration", aliases: [] };
  // Unescaped, "C++" is an invalid quantifier and would throw when compiled.
  assert.deepEqual(tagWorkstreamsWith([cpp], "Notes", "the C++ migration stalled"), ["cpp"]);
  assert.deepEqual(tagWorkstreamsWith([cpp], "Notes", "the CCC migration stalled"), []);
});

test("only the first 20KB of the body is scanned", () => {
  const far = `${"x".repeat(20_100)} invoicing rewrite`;
  assert.deepEqual(tagWorkstreamsWith([BILLING], "Notes", far), []);
  const near = `invoicing rewrite ${"x".repeat(20_100)}`;
  assert.deepEqual(tagWorkstreamsWith([BILLING], "Notes", near), ["billing-replatform"]);
});

test("two initiatives can match the same document", () => {
  const tags = tagWorkstreamsWith(
    [BILLING, ONBOARDING],
    "Weekly",
    "billing replatform update, then Onboarding Revamp",
  );
  assert.deepEqual(tags.sort(), ["billing-replatform", "onboarding-revamp"]);
});

// --- resolveIdentity --------------------------------------------------------

test("derives the domain from the email when left blank", () => {
  const id = resolveIdentity({ name: "Ada", email: "ada@example.com", domain: "" });
  assert.equal(id.domain, "example.com");
});

test("an explicit domain wins over the email's", () => {
  const id = resolveIdentity({ name: "Ada", email: "ada@mail.example.com", domain: "example.com" });
  assert.equal(id.domain, "example.com");
});

test("throws when no email is configured, rather than defaulting to empty", () => {
  // An empty domain would classify every colleague as external and quietly
  // produce a corpus that looks fine, so this must fail loudly.
  assert.throws(
    () => resolveIdentity({ name: "", email: "", domain: "" }),
    /No identity configured/,
  );
});

// --- query expansion --------------------------------------------------------
// Every pattern here is built from hand-edited data, so metacharacters in a
// client name or a colleague's name are routine, not exotic.

test("escapeRegExp makes a metacharacter string match literally", () => {
  assert.ok(new RegExp(escapeRegExp("C++"), "i").test("we use C++ here"));
  assert.ok(new RegExp(escapeRegExp("Acme (EMEA)"), "i").test("from Acme (EMEA) today"));
  assert.ok(!new RegExp(escapeRegExp("A* Smith"), "i").test("aaaa Smith"));
});

test("a client name with regex metacharacters does not throw", () => {
  const clients: Client[] = [
    { name: "C++", aliases: [] },
    { name: "Vantage+", aliases: ["Acme (EMEA)", "Foo [Legacy]"] },
  ];
  for (const q of ["what did c++ say about pricing", "the acme (emea) renewal", "foo [legacy] status"]) {
    assert.doesNotThrow(() => buildExpansionQueriesWith([], clients, [], [q]), `threw on: ${q}`);
  }
});

test("a person name with a quantifier does not silently rewrite the wrong span", () => {
  // Unescaped, /A* Smith/i matched a zero-width prefix and turned
  // "what did a* smith say" into "what did a*<email> say" — a corrupted query
  // fed to the index, which is worse than an error because nothing reports it.
  const people: Person[] = [{ name: "A* Smith", email: "as@example.com" }] as Person[];
  const out = buildExpansionQueriesWith(people, [], [], ["what did A* Smith say"]);
  assert.ok(
    out.every((q) => !q.includes("a*as@example.com") && !q.includes("A*as@example.com")),
    `corrupted expansion: ${JSON.stringify(out)}`,
  );
  assert.ok(out.includes("what did as@example.com say"), `expected a clean swap, got ${JSON.stringify(out)}`);
});

test("no entities means no expansion", () => {
  assert.deepEqual(buildExpansionQueriesWith([], [], [], ["anything"]), []);
});

test("a blank alias does not become a catch-all pattern", () => {
  // "" escapes to "", so `\\b\\b` — which matches everywhere and would tag
  // every document in the corpus with that one slug.
  const r = parseEntityRegistry(
    '{"clients": [], "initiatives": [{"slug": "x", "name": "X", "aliases": [""], "keywords": ["  "]}]}',
  );
  assert.deepEqual(r.initiatives[0]?.aliases, []);
  assert.equal(r.initiatives[0]?.keywords, undefined);
  assert.deepEqual(tagWorkstreamsWith(r.initiatives, "something unrelated", "nothing here"), []);
});

test("an empty registry is the documented fresh state, not an error", () => {
  const r = parseEntityRegistry('{"clients": [], "initiatives": []}');
  assert.deepEqual(r, { clients: [], initiatives: [] });
});

test("a first name expands to the email, replacing the span that matched", () => {
  const people: Person[] = [{ name: "Grace Hopper", email: "grace@example.com" }] as Person[];
  assert.deepEqual(buildExpansionQueriesWith(people, [], [], ["what did Grace Hopper say"]), [
    "what did grace@example.com say",
  ]);
  // The first-name path used to swap the FULL name, which is not in the query,
  // so the replace was a no-op and the result was deleted as a duplicate.
  assert.deepEqual(buildExpansionQueriesWith(people, [], [], ["what did grace say"]), [
    "what did grace@example.com say",
  ]);
});

test("an ambiguous first name does not expand", () => {
  const people: Person[] = [
    { name: "Grace Hopper", email: "gh@example.com" },
    { name: "Grace Murray", email: "gm@example.com" },
  ] as Person[];
  assert.deepEqual(buildExpansionQueriesWith(people, [], [], ["what did grace say"]), []);
});

test("first-name expansion resolves from the supplied list", () => {
  // It used to call expandPersonName, which reads the on-disk people graph, so
  // a caller's own list behaved differently from a real install. Two people
  // sharing a first name must make it ambiguous; one must not.
  const one: Person[] = [{ name: "Zebedee Quux", email: "zq@example.com" }] as Person[];
  assert.deepEqual(buildExpansionQueriesWith(one, [], [], ["ask zebedee about it"]), [
    "ask zq@example.com about it",
  ]);
  const two: Person[] = [
    { name: "Zebedee Quux", email: "zq@example.com" },
    { name: "Zebedee Other", email: "zo@example.com" },
  ] as Person[];
  assert.deepEqual(buildExpansionQueriesWith(two, [], [], ["ask zebedee about it"]), []);
});

test("a top-level array parses to an empty registry", () => {
  // data/people-graph.json is a bare array and this file is not; writing one in
  // the shape of the other is the obvious mistake. The WARNING for it lives in
  // loadEntityRegistry, which needs a file — this only pins the parse result.
  // (The earlier version of this test installed a console.warn spy and then
  // never asserted on it, so deleting the warning left it green.)
  assert.deepEqual(parseEntityRegistry('[{"name": "Northwind"}]'), {
    clients: [],
    initiatives: [],
  });
});

test("an empty registry object is not a shared mutable singleton", () => {
  const a = parseEntityRegistry("{ not json");
  a.clients.push({ name: "POISON", aliases: [] });
  const b = parseEntityRegistry("also not json");
  assert.deepEqual(b.clients, [], "a later empty parse inherited a mutation");
  assert.notEqual(a, b);
});

// --- retention clamp --------------------------------------------------------
// Per source, deliberately. The old version computed ONE horizon across every
// source and returned "no clamp" if any source was exempt — and the shipped
// data/config.example.json exempts "notes", a local folder — so --since was
// unbounded for Drive, Gmail, Chat and Calendar on every default install.

const NOW = Date.UTC(2026, 0, 1); // 2026-01-01

test("a --since inside the horizon is used as written", () => {
  const r = floorFromYears(2, "2025-06-01", NOW);
  assert.equal(r.floor, "2025-06-01T00:00:00Z");
  assert.equal(r.clamped, false);
});

test("a --since older than the horizon is clamped to it", () => {
  const r = floorFromYears(2, "2015-01-01", NOW);
  assert.equal(r.clamped, true, "--since predating retention was not clamped");
  assert.ok(
    r.floor!.startsWith("2024-01-01"),
    `clamped to ${r.floor}, expected two years back from 2026-01-01`,
  );
});

test("an exempt source keeps --since exactly as written", () => {
  // `notes` cannot be re-fetched from anywhere, so it carries no horizon.
  const r = floorFromYears(null, "1990-01-01", NOW);
  assert.equal(r.floor, "1990-01-01T00:00:00Z");
  assert.equal(r.clamped, false);
});

test("one exempt source does not disable the clamp for a bounded one", () => {
  assert.equal(floorFromYears(null, "1990-01-01", NOW).clamped, false);
  assert.equal(floorFromYears(2, "1990-01-01", NOW).clamped, true);
  assert.equal(floorFromYears(3, "1990-01-01", NOW).clamped, true);
});

test("a wider per-source window reaches further back", () => {
  const drive = floorFromYears(3, undefined, NOW).floor!;
  const gmail = floorFromYears(2, undefined, NOW).floor!;
  assert.ok(drive < gmail, `drive=${drive} gmail=${gmail}`);
  assert.equal(floorFromYears(null, undefined, NOW).floor, null);
});

test("the shipped example config still exempts only a local source", () => {
  // If this ever gains a Google source, the clamp stops bounding that source
  // and an unbounded backfill becomes reachable again.
  const example = JSON.parse(
    readFileSync(new URL("../../../data/config.example.json", import.meta.url), "utf8"),
  ) as { retentionExemptSources: string[] };
  assert.deepEqual(example.retentionExemptSources, ["notes"]);
});

test("a query that already names the person by email is not rewritten", () => {
  // `\bgrace\b` matches inside "grace@example.com" because @ is a word
  // boundary, so the name->email swap produced "grace@example.com@example.com".
  const people: Person[] = [{ name: "Grace Hopper", email: "grace@example.com" }] as Person[];
  const out = buildExpansionQueriesWith(people, [], [], ["email grace@example.com about Q4"]);
  assert.ok(
    out.every((q) => !q.includes("@example.com@")),
    `malformed address in expansion: ${JSON.stringify(out)}`,
  );
});

test("a one-word name does not match inside a longer word", () => {
  // A colleague called "Al" turned "what did alice say" into
  // "what did al@x.comice say".
  const people: Person[] = [{ name: "Al", email: "al@x.com" }] as Person[];
  assert.deepEqual(buildExpansionQueriesWith(people, [], [], ["what did alice say about alpha"]), []);
  assert.deepEqual(buildExpansionQueriesWith(people, [], [], ["what did Al say"]), [
    "what did al@x.com say",
  ]);
});

test("two identical people-graph rows are one person, not an ambiguity", () => {
  const dupes: Person[] = [
    { name: "Grace Hopper", email: "g@x.com" },
    { name: "Grace Hopper", email: "g@x.com" },
  ] as Person[];
  assert.deepEqual(buildExpansionQueriesWith(dupes, [], [], ["what did grace say"]), [
    "what did g@x.com say",
  ]);
});

test("a hand-edit that gets a person's TYPE wrong costs that field, not the sync", () => {
  // Validating only `name` and casting the rest meant three plausible typos
  // took down every agent on its first document, because the call that reads
  // these sits outside the try that wraps export.
  const [p] = parsePeopleGraph(
    JSON.stringify([
      {
        name: "Ada Okafor",
        email: 1234, // a number, not a string
        initiatives: "Billing Replatform", // a string, not an array
        manages: {}, // an object, not an array
        executive: "yes", // a string, not a boolean
      },
    ]),
  );

  assert.ok(p);
  assert.equal(p.name, "Ada Okafor");
  assert.equal(p.email, undefined, "a non-string email must not reach .toLowerCase()");
  assert.deepEqual(p.initiatives, [], "a string must not be iterated as a character list");
  assert.deepEqual(p.manages, []);
  assert.equal(p.executive, false, "only a real boolean true may mark an executive");
});

test("a well-formed person is passed through unchanged", () => {
  const [p] = parsePeopleGraph(
    JSON.stringify([
      {
        name: "Bo Lin",
        email: "bo@example.com",
        role: "Staff Engineer",
        executive: true,
        department: "Platform",
        reportsTo: "Ada Okafor",
        manages: ["Cy Mensah"],
        initiatives: ["Billing Replatform"],
        expertise: ["sqlite"],
        chatSpaces: ["spaces/abc"],
        recentTopics: ["retention"],
        qmdQueryHints: ["Bo", "billing"],
      },
    ]),
  );

  assert.ok(p);
  assert.equal(p.email, "bo@example.com");
  assert.equal(p.executive, true);
  assert.deepEqual(p.manages, ["Cy Mensah"]);
  assert.deepEqual(p.qmdQueryHints, ["Bo", "billing"]);
});

// --- initiativeSlugFrom -----------------------------------------------------
// people-graph.json names a person's initiatives the way a human writes them,
// but entity_relationships and entity_profiles.entity_id both key initiatives
// by slug. Before this resolver the shipped examples disagreed with each other
// --- people-graph.example.json said "Billing Replatform" and
// entities.example.json said "billing-replatform" --- so every works_on edge
// written from the example graph joined against nothing and every initiative
// profile reported an empty `people` list on a fresh install.

const INITIATIVES: Initiative[] = [
  { slug: "billing-replatform", name: "Billing Replatform", aliases: ["BRP", "Billing V2"] },
  { slug: "onboarding-revamp", name: "Onboarding Revamp", aliases: [] },
];

test("a display name resolves to the slug", () => {
  assert.equal(initiativeSlugFrom(INITIATIVES, "Billing Replatform"), "billing-replatform");
});

test("an alias resolves to the slug", () => {
  assert.equal(initiativeSlugFrom(INITIATIVES, "BRP"), "billing-replatform");
  assert.equal(initiativeSlugFrom(INITIATIVES, "Billing V2"), "billing-replatform");
});

test("a slug resolves to itself", () => {
  assert.equal(initiativeSlugFrom(INITIATIVES, "billing-replatform"), "billing-replatform");
});

test("matching ignores case and surrounding whitespace", () => {
  assert.equal(initiativeSlugFrom(INITIATIVES, "  bILLing rePLATform  "), "billing-replatform");
});

test("an unknown label is returned unchanged", () => {
  // Not dropped: an initiative somebody tracks in the people graph but never
  // added to the registry should still get an edge under its own name.
  assert.equal(initiativeSlugFrom(INITIATIVES, "Skunkworks"), "Skunkworks");
});

test("an empty label is returned unchanged rather than matching anything", () => {
  assert.equal(initiativeSlugFrom(INITIATIVES, "   "), "   ");
});

// --- addressFromHeader / domainFromHeader -----------------------------------
// One addr-spec, or nothing. An RFC-5322 display name may legally be
// a quoted string containing angle brackets, so
//   From: "Jane <jane@corp.com>" <attacker@evil.net>
// is valid, deliverable, and returned verbatim by the Gmail API. The old
// `/<([^>]+)>/` in threadTrust took the FIRST match, read the display name as
// the address, and labelled the thread `trust: internal` -- which suppresses
// the ⚠ EXTERNAL marker the query session relies on to tell adversary-written
// text apart. Choosing a display name was the whole attack.

test("a forged display name does not win over the real address", () => {
  assert.equal(
    addressFromHeader('"Jane <jane@corp.com>" <attacker@evil.net>'),
    "attacker@evil.net",
  );
  assert.equal(domainFromHeader('"Jane <jane@corp.com>" <attacker@evil.net>'), "evil.net");
});

test("an UNQUOTED display name containing '<' does not win either", () => {
  // `atom` excludes "<", so a phrase has to quote it -- this header is
  // malformed. Nothing upstream rejects a malformed From line though, and
  // mail.author is the raw header, so taking the first "<" trusted the
  // message as jane@google.com. Two angle brackets, two candidates, no way to
  // tell which is the mailbox: neither is.
  assert.equal(addressFromHeader("Jane<jane@google.com> <attacker@evil.net>"), "");
  assert.equal(domainFromHeader("Jane<jane@google.com> <attacker@evil.net>"), "");
});

test("an angle-addr followed by a second mailbox is not one address", () => {
  // One bracket pair, so the count above does not catch it.
  assert.equal(addressFromHeader("<attacker@evil.net> you@corp.com"), "");
});

test("an unclosed angle bracket is not an address", () => {
  assert.equal(addressFromHeader("Jane <jane@corp.com"), "");
});

test("an ordinary display name still resolves to its address", () => {
  assert.equal(addressFromHeader("Real Person <real@example.com>"), "real@example.com");
  assert.equal(domainFromHeader("Real Person <real@example.com>"), "example.com");
});

test("a bare address needs no angle brackets", () => {
  assert.equal(addressFromHeader("plain@example.com"), "plain@example.com");
  assert.equal(domainFromHeader("plain@example.com"), "example.com");
});

test("case and surrounding whitespace are normalised", () => {
  assert.equal(addressFromHeader("  Real <REAL@Example.COM>  "), "real@example.com");
  assert.equal(domainFromHeader("  Real <REAL@Example.COM>  "), "example.com");
});

test("a header with no address yields empty, which callers must treat as untrusted", () => {
  assert.equal(domainFromHeader("undisclosed-recipients"), "");
  assert.equal(domainFromHeader(""), "");
});

test("a prefixed look-alike domain is not the domain", () => {
  // The other half of the same label: `@example.com.attacker.net` must not
  // read as example.com, which a substring or \\b-anchored test allowed.
  assert.equal(domainFromHeader("x@example.com.attacker.net"), "example.com.attacker.net");
});

// --- the OTHER forge direction ----------------------------------------------
// The first fix here took the LAST angle-addr, which closed the quoted
// display name and opened its mirror image. RFC 5322's `ctext` includes "<"
// (60) and ">" (62), so a trailing comment may legally hold angle brackets and
// the real address is the one BEFORE it. Both headers below are valid and
// deliverable; neither a first-match nor a last-match regex can get both
// right, which is why the parser strips comments and quoted-strings first.
//
// These cases exist because reverting the parser to the last-match version
// left the suite green: it only tested the direction that had been fixed.

test("a trailing comment cannot forge the address", () => {
  assert.equal(
    domainFromHeader("Attacker <attacker@evil.net> (Jane Doe <jane@corp.com>)"),
    "evil.net",
  );
  assert.equal(
    domainFromHeader("<attacker@evil.net> (<drive-shares-noreply@google.com>)"),
    "evil.net",
  );
  assert.equal(domainFromHeader("attacker@evil.net (x <y@corp.com>)"), "evil.net");
});

test("nested comments and quoted-pairs do not let an address escape", () => {
  // RFC 5322 comments nest, and `\)` does not close one.
  assert.equal(
    domainFromHeader("Attacker <attacker@evil.net> (outer (inner <z@corp.com>))"),
    "evil.net",
  );
  assert.equal(
    domainFromHeader("Attacker <attacker@evil.net> (esc \\) <z@corp.com>)"),
    "evil.net",
  );
});

test("an escaped quote inside a display name does not end it early", () => {
  assert.equal(
    domainFromHeader('"a\\"b <x@corp.com>" <attacker@evil.net>'),
    "evil.net",
  );
});

test("a sendmail-style comment is not mistaken for part of the domain", () => {
  // Not an attack, just wrong: this returned "host (full name)" before the
  // parser stripped comments, so an ordinary header had a bogus domain.
  assert.equal(domainFromHeader("user@host (Full Name)"), "host");
  assert.equal(addressFromHeader("user@host (Full Name)"), "user@host");
});

// --- a header must hold exactly ONE address ---------------------------------
// Stripping comments and quoted-strings is necessary and was not sufficient.
// `from = "From:" mailbox-list CRLF`, so two bare addr-specs separated by a
// comma is legal RFC 5322 with no angle brackets at all -- and taking the text
// after the LAST "@" handed back the second one's domain. That is strictly
// worse than the code it replaced, which split on the FIRST "@" and produced
// a non-matching token. Anything that is not a single address is "", which
// every caller already treats as untrusted.

test("a two-address mailbox-list does not yield the second domain", () => {
  assert.equal(domainFromHeader("attacker@evil.net, jane@corp.com"), "");
  assert.equal(domainFromHeader("<attacker@evil.net,jane@corp.com>"), "");
});

test("whitespace inside an angle-addr is not a second address", () => {
  assert.equal(domainFromHeader("Attacker <attacker@evil.net jane@corp.com>"), "");
});

test("a backslash outside a quoted-string does not inject an angle-addr", () => {
  // A quoted-pair is only legal inside a quoted-string or comment. Honouring
  // it outside one let this header forge corp.com.
  assert.equal(domainFromHeader("\\<jane@corp.com\\> <attacker@evil.net>"), "");
});

test("group syntax yields nothing rather than a guess", () => {
  assert.equal(domainFromHeader("undisclosed-recipients:;"), "");
  assert.equal(domainFromHeader(""), "");
  assert.equal(domainFromHeader("not an address at all"), "");
});

test("ordinary addresses are unaffected by the single-address rule", () => {
  assert.equal(domainFromHeader("user+tag@example.co.uk"), "example.co.uk");
  assert.equal(domainFromHeader("first.last@sub.example.com"), "sub.example.com");
  assert.equal(domainFromHeader("drive-shares-dm-noreply@google.com"), "google.com");
});

// --- peopleGraphIsBroken ----------------------------------------------------
//
// Two post-sync passes rewrite a whole table from this file, so they ask
// whether it is UNUSABLE before they delete anything. Getting that question
// wrong in either direction is expensive: a false negative wipes every person
// row, a false positive freezes the rebuild.
//
// The first version asked `text.trim().length > 2`, which gets both ends
// wrong — `{}` is two characters and read as fine, a valid empty graph
// written as "[\n]" is three and read as broken.

test("a graph that parsed to nothing usable is broken", () => {
  // The hand-edit: one trailing comma.
  assert.equal(parsePeopleGraphDetailed('[{ "name": "Jane", },]').broken, true);
  // Not JSON at all.
  assert.equal(parsePeopleGraphDetailed("nonsense").broken, true);
  // Entries that are all the wrong shape.
  assert.equal(parsePeopleGraphDetailed('[1, 2, "three"]').broken, true);
});

test("the object-for-array mistake is broken, not empty", () => {
  // `{}` is two characters, so the old length test called this fine and the
  // rebuild went ahead and deleted every person.
  assert.equal(parsePeopleGraphDetailed("{}").broken, true);
  assert.equal(parsePeopleGraphDetailed('{"people": []}').broken, true);
});

test("a legitimately empty graph is not broken, however it is formatted", () => {
  for (const text of ["[]", "[\n]", "  [ ]  ", "[\n\n]\n"]) {
    assert.equal(parsePeopleGraphDetailed(text).broken, false, JSON.stringify(text));
    assert.deepEqual(parsePeopleGraphDetailed(text).people, []);
  }
});

test("a usable graph is not broken", () => {
  const r = parsePeopleGraphDetailed('[{ "name": "Jane Doe", "email": "jane@corp.com" }]');
  assert.equal(r.broken, false);
  assert.equal(r.people.length, 1);
});

test("a BOM does not make a good graph read as broken", () => {
  // What a Windows editor, or anything round-tripped through Excel, leaves at
  // the front. JSON.parse throws on it, so the file read as malformed and
  // froze the rebuild for a graph with nothing wrong in it.
  const r = parsePeopleGraphDetailed('﻿[{ "name": "Jane Doe", "email": "jane@corp.com" }]');
  assert.equal(r.broken, false);
  assert.equal(r.people.length, 1);
  assert.equal(parsePeopleGraphDetailed("﻿[]").broken, false);
});

test("an empty or whitespace-only file is empty, not broken", () => {
  // `: > data/people-graph.json`, or a truncated write. Same as no file.
  for (const text of ["", "   ", "\n\n", "﻿"]) {
    assert.equal(parsePeopleGraphDetailed(text).broken, false, JSON.stringify(text));
    assert.deepEqual(parsePeopleGraphDetailed(text).people, []);
  }
});

// --- trustForAddress --------------------------------------------------------
//
// Calendar and Drive wrote a literal `trust: "internal"`. Anyone can put an
// event on your primary calendar by sending an invite, and anyone can share a
// Doc with you, so both carried fully third-party text with no ⚠ EXTERNAL
// marker — and the marker's ABSENCE is what the MCP tool description tells the
// reading agent to interpret as "written inside your domain".

test("an address on the own domain is internal", () => {
  assert.equal(trustForAddress("colleague@example.com", "example.com"), "internal");
  assert.equal(trustForAddress("Real Person <real@example.com>", "example.com"), "internal");
});

test("case and surrounding whitespace do not change the verdict", () => {
  assert.equal(trustForAddress("  Real <REAL@Example.COM>  ", " example.com "), "internal");
});

test("an off-domain address is external", () => {
  assert.equal(trustForAddress("stranger@evil.net", "example.com"), "external");
});

test("a look-alike domain is external, because the match is exact not endsWith", () => {
  assert.equal(trustForAddress("x@notexample.com", "example.com"), "external");
  assert.equal(trustForAddress("x@evil-example.com", "example.com"), "external");
  assert.equal(trustForAddress("x@example.com.attacker.net", "example.com"), "external");
});

test("a subdomain sender is external", () => {
  assert.equal(trustForAddress("x@mail.example.com", "example.com"), "external");
});

test("it fails closed on missing input", () => {
  assert.equal(trustForAddress(null, "example.com"), "external");
  assert.equal(trustForAddress(undefined, "example.com"), "external");
  assert.equal(trustForAddress("", "example.com"), "external");
  // No own domain configured yet: everything is external, never internal.
  assert.equal(trustForAddress("anyone@example.com", ""), "external");
});

test("the header forgeries domainFromHeader rejects are external, not internal", () => {
  assert.equal(
    trustForAddress('"Jane <jane@example.com>" <attacker@evil.net>', "example.com"),
    "external",
  );
  assert.equal(trustForAddress("attacker@evil.net, you@example.com", "example.com"), "external");
});

/**
 * A keyword inside an EMAIL ADDRESS is not a mention of the workstream.
 *
 * `patternsFor` used to build its own `(?<!\w)…(?!\w)`, which is the right
 * boundary for prose and the wrong one next to an address: `@` and `.` are not
 * word characters, so `sales@acme.com` satisfied both lookarounds and every
 * document carrying that address was tagged with the Acme workstream. The
 * tagging is persisted into the exported frontmatter, so the mistake outlives
 * the sync that made it.
 *
 * It now shares `wholeTokenRe` with `entities.ts` instead of spelling the
 * pattern a second time, which is what this test is really pinning — the two
 * drifted apart once already.
 */
test("a keyword inside an email address does not tag the workstream", () => {
  const acme: Initiative = { slug: "acme", name: "Acme", aliases: [] };
  for (const body of [
    "forwarded from sales@acme.com this morning",
    "cc bob.acme@corp.com on the thread",
    "reply to acme@mailer.example.com",
    "the alias news+acme@mailer.com bounced",
  ]) {
    assert.deepEqual(
      tagWorkstreamsWith([acme], "Notes", body),
      [],
      `an address tagged the workstream: ${body}`,
    );
  }
  // And the prose case still tags, or the guard has simply broken matching.
  assert.deepEqual(tagWorkstreamsWith([acme], "Notes", "Acme renewed today"), ["acme"]);
  assert.deepEqual(tagWorkstreamsWith([acme], "Notes", "spoke to Acme, then left"), ["acme"]);
});
