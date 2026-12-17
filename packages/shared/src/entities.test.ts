import assert from "node:assert/strict";
import { test } from "node:test";
import { buildExpansionQueriesWith, extractPeopleMentionedFrom } from "./entities.js";
import type { Client, Initiative } from "./entities.js";
import type { Person } from "./types.js";

/**
 * Boundary matching for entity names.
 *
 * Every test here is a mutation guard. Three reversions have to turn at least
 * one of them red, because all three were live in this file at once and the
 * suite stayed green:
 *
 *   1. the lookarounds in `wholeTokenRe` back to `\b`
 *   2. `matchesWholeToken` / `matchesEmailToken` back to `includes`
 *   3. `emailTokenRe` back to `\w` lookarounds
 *
 * (1) and (3) are the ones a word-boundary intuition gets wrong in opposite
 * directions: `\b` is too strict for a name that ends in punctuation, and `\w`
 * is too loose for an address, which is mostly punctuation.
 */

// --- entities whose last character is not a word character ------------------
// `\b` asserts a word character on the INSIDE edge, so `\bVantage\+\b` can
// never match: the character before the boundary is `+`. These are the shapes
// the conversion to lookarounds exists for. The names are invented, but the
// shapes are not -- company names really do end in `+`, `!`, `)` and `.`, and
// every one of them was silently unmatchable before.

const endsInPunctuation: Array<[string, Client, string, string]> = [
  [
    "+",
    { name: "Vantage Global", aliases: ["Vantage+"] },
    "how did Vantage+ do in Q4",
    "how did Vantage Global do in Q4",
  ],
  [
    "!",
    { name: "Tamarind Inc", aliases: ["Tamarind!"] },
    "is Tamarind! still a client",
    "is Tamarind Inc still a client",
  ],
  [
    ")",
    { name: "Acme Europe", aliases: ["Acme (EMEA)"] },
    "revenue for Acme (EMEA) last quarter",
    "revenue for Acme Europe last quarter",
  ],
];

for (const [char, client, query, expected] of endsInPunctuation) {
  test(`a client alias ending in "${char}" still matches`, () => {
    assert.deepEqual(buildExpansionQueriesWith([], [client], [], [query]), [expected]);
  });
}

test("an initiative alias ending in a bracket still matches", () => {
  const initiatives: Initiative[] = [
    { slug: "emea-rollout", name: "EMEA Rollout", aliases: ["Acme (EMEA)"] },
  ];
  assert.deepEqual(buildExpansionQueriesWith([], [], initiatives, ["plan for Acme (EMEA)"]), [
    "EMEA Rollout plan for Acme (EMEA)",
  ]);
});

test("a person whose name ends in a dot can be matched at all", () => {
  // `\bMarcus Avery Jr\.\b` matches nothing, ever. Before the fix this person
  // fell through to FIRST-name matching, which replaced the wrong span and
  // produced "met mav@x.com Avery Jr. yesterday" -- so asserting the exact
  // string matters, not just that something came back.
  const people: Person[] = [{ name: "Marcus Avery Jr.", email: "mav@x.com" }];
  assert.deepEqual(buildExpansionQueriesWith(people, [], [], ["met Marcus Avery Jr. yesterday"]), [
    "met mav@x.com yesterday",
  ]);
});

test("a name ending in a dot is extracted from a document body", () => {
  const people: Person[] = [{ name: "Marcus Avery Jr.", email: "mav@x.com" }];
  assert.deepEqual(extractPeopleMentionedFrom(people, "met Marcus Avery Jr. yesterday"), [
    "Marcus Avery Jr.",
  ]);
});

// --- non-matches that must stay non-matches ---------------------------------
// The other half of the bargain: loosening the boundary must not turn a
// prefix into a hit. These are the cases a bare `includes` gets wrong.

test("Q42 does not match an initiative aliased Q4", () => {
  const initiatives: Initiative[] = [{ slug: "q4", name: "Q4 Planning", aliases: ["Q4"] }];
  assert.deepEqual(buildExpansionQueriesWith([], [], initiatives, ["Q42 is the ticket"]), []);
});

test("Acmelabs does not match a client aliased Acme", () => {
  const clients: Client[] = [{ name: "Acme Corp", aliases: ["Acme"] }];
  assert.deepEqual(buildExpansionQueriesWith([], clients, [], ["Acmelabs shipped a thing"]), []);
});

test("Q42 does not count as a mention of Q4", () => {
  assert.deepEqual(extractPeopleMentionedFrom([{ name: "Q4" }], "Q42 is the ticket"), []);
});

test("Acmelabs does not count as a mention of Acme", () => {
  assert.deepEqual(extractPeopleMentionedFrom([{ name: "Acme" }], "Acmelabs shipped a thing"), []);
});

test("a short name is not found inside a longer word", () => {
  const people: Person[] = [{ name: "Al" }, { name: "Art" }];
  assert.deepEqual(extractPeopleMentionedFrom(people, "we always ship the article on Friday"), []);
  assert.deepEqual(extractPeopleMentionedFrom(people, "Al wrote it, Art reviewed it"), ["Al", "Art"]);
});

// --- email boundaries -------------------------------------------------------
// An address is mostly punctuation, so `\w` lookarounds are the wrong
// predicate: they reject `pal@x.com` and accept `bob.al@x.com` and
// `al@x.com.au`, each of which is a DIFFERENT real person's address.

// Two personas over the SAME address, run through the same cases.
//
// "Alberta Jones" isolates the email boundary: the name shares no span with
// the address, so only emailTokenRe can produce a match.
//
// "Al" is the hard one, and the reason the name boundary had to learn about
// addresses too. The first name IS a substring of every address containing
// "al", so before the fix `bob.al@x.com` and `al@x.company` matched on the
// NAME and got rewritten -- `mail bob.al@x.com@x.com today` -- regardless of
// what the email predicate said.
const ALBERTA: Person = { name: "Alberta Jones", email: "al@x.com", qmdQueryHints: ["al hint"] };
const AL: Person = { name: "Al", email: "al@x.com", qmdQueryHints: ["al hint"] };

const emailCases: Array<[string, string, boolean]> = [
  ["bare address", "mail al@x.com today", true],
  ["sentence-final dot", "mail al@x.com.", true],
  ["angle brackets", "write to <al@x.com> please", true],
  ["followed by a comma", "mail al@x.com, thanks", true],
  ["longer local part, word char", "mail pal@x.com today", false],
  ["longer local part, dotted", "mail bob.al@x.com today", false],
  ["longer domain, dotted", "mail al@x.com.au today", false],
  ["longer domain, word char", "mail al@x.company today", false],
];

for (const person of [ALBERTA, AL]) {
  for (const [label, text, shouldMatch] of emailCases) {
    test(`${person.name} / email boundary: ${label}`, () => {
      assert.deepEqual(
        extractPeopleMentionedFrom([person], text),
        shouldMatch ? [person.name] : [],
        text,
      );
    });

    test(`${person.name} / email boundary in query expansion: ${label}`, () => {
      // The hint is the tell. A wrong email match adds no rewritten query --
      // `byEmail` suppresses that -- but it does pull in the person's query
      // hints and initiative expansions, which is how the wrong colleague's
      // work gets retrieved. A wrong NAME match is louder still: it rewrites
      // the span, so the expansion carries a mangled address.
      assert.deepEqual(
        buildExpansionQueriesWith([person], [], [], [text]),
        shouldMatch ? ["al hint"] : [],
        text,
      );
    });
  }
}

// --- a name must not match inside an email address --------------------------
// The reverse direction of the email boundary. `@` and `.` are not word
// characters, so a bounded NAME pattern still matched fragments of an address
// and the expansion rewrote them.

const insideAnAddress: Array<[string, string]> = [
  ["tail of the local part", "mail bob.al@x.com today"],
  ["whole local part, longer domain", "mail al@x.company today"],
  ["plus-addressed local part", "mail bob+al@x.com today"],
  ["the domain itself", "mail x@al.com today"],
  ["a label inside the domain", "mail x@sub.al.com today"],
];

for (const [label, text] of insideAnAddress) {
  test(`a name in the ${label} is not a mention`, () => {
    assert.deepEqual(extractPeopleMentionedFrom([{ name: "Al" }], text), []);
  });

  test(`a name in the ${label} is not expanded`, () => {
    // Before the fix this produced a rewritten query with a mangled address
    // in it -- "mail bob.al@x.com@x.com today" -- which goes to qmdSearch as a
    // real lexical and vector sub-query.
    const out = buildExpansionQueriesWith([AL], [], [], [text]);
    assert.deepEqual(out, [], text);
    assert.ok(
      out.every((q) => !q.includes("@x.com@")),
      `malformed address in expansion: ${JSON.stringify(out)}`,
    );
  });
}

test("a client alias inside an address is not matched either", () => {
  // Same defect, same fix: "Acme" sitting in a mailing-list address used to
  // rewrite to "blast to news+Acme Corp@mailer.com".
  const clients: Client[] = [{ name: "Acme Corp", aliases: ["Acme"] }];
  assert.deepEqual(
    buildExpansionQueriesWith([], clients, [], ["blast to news+acme@mailer.com"]),
    [],
  );
});

// --- ordinary punctuation around a name must keep working -------------------
// The guard above must cost nothing in prose. An `@` elsewhere in the text is
// not enough: the run of address characters stops at the first space.

const stillMatches: Array<[string, string]> = [
  ["a trailing comma", "Al, can you review this"],
  ["parentheses", "(Al) owns it"],
  ["a possessive", "Al's draft is up"],
  ["a sentence-final dot", "Al. How are you?"],
  ["the whole string", "Al"],
  ["the end of the string", "ask Al"],
  ["a missing space after a full stop", "the meeting ended.Al will follow up"],
  ["an unrelated address elsewhere in the text", "mail bob@x.com and tell Al"],
];

for (const [label, text] of stillMatches) {
  test(`a name next to ${label} still matches`, () => {
    assert.deepEqual(extractPeopleMentionedFrom([{ name: "Al" }], text), ["Al"]);
  });
}

test("a name that legitimately contains a dot is unaffected by the address guard", () => {
  const people: Person[] = [{ name: "Marcus Avery Jr." }];
  assert.deepEqual(extractPeopleMentionedFrom(people, "Marcus Avery Jr."), [
    "Marcus Avery Jr.",
  ]);
  assert.deepEqual(extractPeopleMentionedFrom(people, "cc Marcus Avery Jr., please"), [
    "Marcus Avery Jr.",
  ]);
  assert.deepEqual(extractPeopleMentionedFrom(people, "mav@x.com is Marcus Avery Jr."), [
    "Marcus Avery Jr.",
  ]);
});

// --- the compiled-pattern cache ---------------------------------------------

test("a cached pattern carries no state between calls", () => {
  // The matchers are memoised and handed out as shared RegExp instances. That
  // is only safe while none of them uses `g` or `y`, where `lastIndex`
  // persists and the second `.test()` of the same string returns false.
  const people: Person[] = [{ name: "Marcus Avery Jr.", email: "mav@x.com" }];
  const clients: Client[] = [{ name: "Vantage Global", aliases: ["Vantage+"] }];
  const text = "Marcus Avery Jr. asked about Vantage+";
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(extractPeopleMentionedFrom(people, text), ["Marcus Avery Jr."], `run ${i}`);
    assert.deepEqual(
      buildExpansionQueriesWith([], clients, [], ["how did Vantage+ do"]),
      ["how did Vantage Global do"],
      `run ${i}`,
    );
  }
});

test("a hostile run of address characters does not stall the scan", () => {
  // The address guard uses a lookbehind. Written with an open quantifier
  // (`@[addr]*`) it walks the whole address-character run back from every
  // position the name matches, which is quadratic in the run. Gmail and Chat
  // bodies are adversary-writable and this function is handed the whole body,
  // once per person -- so that is a sync-stopping input anybody could send.
  // The RFC 5321 bounds make it linear.
  const hostile = "@" + "al.".repeat(70_000); // 210 KB, one unbroken run
  const people: Person[] = [{ name: "Al" }];
  const started = Date.now();
  extractPeopleMentionedFrom(people, hostile);
  const elapsed = Date.now() - started;
  // Measured on this input: ~0.04 ms bounded, 3,257 ms with the bounds removed.
  //
  // The threshold used to be 2,000 ms, with a comment claiming the unbounded
  // form "takes minutes". It does not, and that mattered: 2,000 against a real
  // 3,257 is a 1.6x margin, so a machine twice as fast as this one would have
  // run the BROKEN regex inside the limit and passed. 500 ms sits an order of
  // magnitude under the broken value and four orders over the correct one, so
  // it discriminates in both directions instead of one.
  //
  // If you are tempted to raise this because CI is slow, re-measure the
  // unbounded form first -- the number above is the one that sets the ceiling.
  assert.ok(elapsed < 500, `took ${elapsed}ms -- the quantifier bounds are gone`);
});
