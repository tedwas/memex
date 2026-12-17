import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureSharedIsBuilt } from "../testing/shared-build.js";
import type { gmailClient, getOwnAddress } from "../google.js";

// The walk reads the retention window through getConfig(), which resolves
// from PROJECT_ROOT. Without this the result depends on whether the machine
// running the tests happens to have a data/config.json.
const sandbox = mkdtempSync(join(tmpdir(), "memex-gmail-test-"));
mkdirSync(join(sandbox, "data"), { recursive: true });
writeFileSync(
  join(sandbox, "data", "config.json"),
  JSON.stringify({
    timezone: "America/New_York",
    retentionYears: 50,
    retentionYearsBySource: {},
    retentionExemptSources: ["notes"],
  }),
);
process.env.MEMEX_ROOT = sandbox;

// @memex/shared/server resolves to dist, so a direct `node --test` run would
// otherwise test the last build rather than the working tree.
ensureSharedIsBuilt();

const { GmailAgent, gmailFloor, splitAddressList, stripHtml } = await import("./gmail.js");
const { addressFromHeader } = await import("@memex/shared/server");

after(() => rmSync(sandbox, { recursive: true, force: true }));

const OVERLAP = 5 * 60;
/** 2026-06-15T00:00:00Z */
const CURSOR = 1781481600;

test("no cursor falls back to the retention horizon", () => {
  const horizon = "2024-12-14T00:00:00.000Z";
  assert.equal(gmailFloor(null, horizon), Math.floor(Date.parse(horizon) / 1000));
});

test("no cursor and no horizon means no floor", () => {
  assert.equal(gmailFloor(null, null), null);
});

test("a cursor later than the horizon wins, pulled back by the overlap", () => {
  assert.equal(gmailFloor(String(CURSOR), "2024-12-14T00:00:00.000Z"), CURSOR - OVERLAP);
});

test("the retention horizon wins over an older cursor", () => {
  // `--since 2014-12-31` becomes a cursor. Honouring it would walk a decade
  // of mail straight into a purge, while the run printed "clamped".
  const horizon = "2024-12-14T00:00:00.000Z";
  const old = String(Math.floor(Date.parse("2014-12-31T00:00:00Z") / 1000));
  assert.equal(gmailFloor(old, horizon), Math.floor(Date.parse(horizon) / 1000));
});

test("a cursor with no horizon is still honoured", () => {
  assert.equal(gmailFloor(String(CURSOR), null), CURSOR - OVERLAP);
});

test("the overlap never pushes the floor below zero", () => {
  assert.equal(gmailFloor("10", null), 0);
});

/**
 * `--since` overrides the stored cursor in either direction. Starting a run
 * AFTER the stored position leaves a gap that committing the run's cursor
 * would seal permanently, so the real agent has to recognise it.
 */
class GmailProbe extends GmailAgent {
  covers(runCursor: string | null, stored: string | null): boolean {
    return this.coversStored(runCursor, stored);
  }

  /** What the base class would commit, given how the walk ended. */
  endOfRun(opts: { armed: number | null; lastSeen: string | null }): string | null {
    this.endSeconds = opts.armed;
    return this.finalCursor(opts.lastSeen);
  }
}

/** Drives the REAL walk against a Gmail that returns nothing. */
class GmailWalkProbe extends GmailAgent {
  readonly queries: string[] = [];

  protected override gmail(): ReturnType<typeof gmailClient> {
    const fake = {
      users: {
        threads: {
          list: async (params: { q?: string }) => {
            this.queries.push(params.q ?? "");
            return { data: { threads: [] } };
          },
          get: async () => ({ data: {} }),
        },
      },
    };
    return Promise.resolve(fake as unknown as Awaited<ReturnType<typeof gmailClient>>);
  }

  protected override ownAddress(): ReturnType<typeof getOwnAddress> {
    return Promise.resolve({ email: "me@example.com", domain: "example.com" } as Awaited<
      ReturnType<typeof getOwnAddress>
    >);
  }

  async walk(cursor: string | null): Promise<string | null> {
    for await (const _ of this.fetchDocuments(cursor, {})) {
      // the fake yields nothing
    }
    return this.finalCursor(null);
  }
}

test("a window with no new mail re-commits the SAME cursor", async () => {
  const probe = new GmailWalkProbe();
  const committed = await probe.walk(String(CURSOR));

  // The 5-minute overlap is a fetch-side margin, so the query reaches back
  // past the cursor...
  assert.ok(probe.queries[0]?.includes(`after:${CURSOR - OVERLAP}`));
  // ...but what gets STORED must not move backwards, or the next run
  // subtracts another 5 minutes from that and an idle mailbox walks the
  // cursor steadily back to the retention horizon, re-reading more each time.
  assert.equal(committed, String(CURSOR));
});

test("a truncated walk commits no cursor at all", () => {
  // threads.list returns NEWEST first, so a truncated run holds the newest N
  // threads and nothing older. Any cursor committed here claims the older
  // mailbox is synced. A --limit 5 run once left 5 threads as the corpus.
  assert.equal(new GmailProbe().endOfRun({ armed: null, lastSeen: null }), null);
});

test("a truncated walk ignores a per-document cursor even if one appears", () => {
  // Gmail documents carry cursor: null today, which is the only reason the
  // old `?? lastSeen` fallback was harmless. It should not depend on that.
  assert.equal(new GmailProbe().endOfRun({ armed: null, lastSeen: "1797168614" }), null);
});

test("a completed walk commits the newest timestamp it armed", () => {
  // The other direction: if this fails the guard has stopped Gmail syncing.
  assert.equal(new GmailProbe().endOfRun({ armed: 1797168614, lastSeen: null }), "1797168614");
});

const JUNE = String(Math.floor(Date.parse("2026-06-01T00:00:00Z") / 1000));
const DEC = String(Math.floor(Date.parse("2026-12-01T00:00:00Z") / 1000));

test("a --since AFTER the stored cursor does not cover it", () => {
  // Stored at June, `--since 2026-12-01`: June to December is fetched by
  // neither this run nor any later one if the cursor moves to December.
  assert.equal(new GmailProbe().covers(DEC, JUNE), false);
});

test("a --since BEFORE the stored cursor covers it", () => {
  assert.equal(new GmailProbe().covers(JUNE, DEC), true);
});

test("an ordinary run covers the stored cursor", () => {
  assert.equal(new GmailProbe().covers(JUNE, JUNE), true);
});

test("a first sync has nothing to cover", () => {
  assert.equal(new GmailProbe().covers(DEC, null), true);
});

test("the comparison is numeric, not lexicographic", () => {
  // "9999999999" > "10000000000" as strings, but is 300 years earlier.
  assert.equal(new GmailProbe().covers("9999999999", "10000000000"), true);
});

test("an empty stored cursor holds no position", () => {
  // Number("") is 0, so testing `stored === null` alone read an empty cursor
  // as epoch zero and called every real cursor a regression off it — the
  // first run after a reset could never commit.
  assert.equal(new GmailProbe().covers("1781481600", ""), true);
});

test("a stored cursor that does not parse is not worth protecting", () => {
  // Refusing on it wedges the source: no later run could ever overwrite the
  // bad value with a good one.
  assert.equal(new GmailProbe().covers("1781481600", "not-a-number"), true);
});

test("a run cursor that does not parse never overwrites a good stored one", () => {
  assert.equal(new GmailProbe().covers("not-a-number", "1781481600"), false);
});

test("a corrupt stored cursor does not become the string \"NaN\"", async () => {
  // Math.max with a NaN operand is NaN, so the walk committed "NaN" and then
  // queried `after:NaN` on every later run. Nothing downstream could overwrite
  // it, because the next run read the same bad value back.
  const committed = await new GmailWalkProbe().walk("not-a-number");

  assert.notEqual(committed, "NaN");
  assert.ok(
    committed === null || /^\d+$/.test(committed),
    `expected epoch seconds or null, got ${committed}`,
  );
});

test("an unparseable cursor falls back to the retention horizon", () => {
  const horizon = "2024-12-14T00:00:00.000Z";
  assert.equal(gmailFloor("not-a-number", horizon), Math.floor(Date.parse(horizon) / 1000));
  assert.equal(gmailFloor("not-a-number", null), null);
});

// --- HTML entities, and why they are a redaction problem ---------------------

test("numeric HTML entities are decoded before redaction sees the text", () => {
  // Every URL redaction rule needs a literal `?` or `&` immediately before
  // the parameter name. A link written with `&#x26;` between parameters
  // reaches redact() with `;code=...` and matches nothing, so the value goes
  // into the export verbatim with hits reporting zero.
  assert.equal(stripHtml("<p>a&#x26;b</p>"), "a&b");
  assert.equal(stripHtml("<p>a&#38;b</p>"), "a&b");
  assert.equal(stripHtml("<p>caf&#xe9;</p>"), "café");
});

test("a malformed numeric entity is left alone rather than thrown on", () => {
  // String.fromCodePoint throws RangeError past 0x10FFFF and on a surrogate
  // half. Inbound mail is exactly where a malformed entity comes from, and a
  // throw in here takes down the whole sync run.
  assert.equal(stripHtml("<p>&#x110000;</p>"), "&#x110000;");
  assert.equal(stripHtml("<p>&#xD800;</p>"), "&#xD800;");
  assert.equal(stripHtml("<p>&#99999999999;</p>"), "&#99999999999;");
});

test("HTML entities are decoded in one pass, not fed to each other", () => {
  // Sequential .replace() calls double-decoded: `&amp;` ran before `&lt;`, so
  // the literal text `&amp;lt;` came out as `<` rather than `&lt;`, and the
  // decimal pass fed the hex pass. One regex over every entity fixes both.
  assert.equal(stripHtml("&amp;lt;"), "&lt;");
  assert.equal(stripHtml("&#38;#x3C;script&#38;#x3E;"), "&#x3C;script&#x3E;");
  // ...while every entity still decodes on its own.
  assert.equal(stripHtml("&lt;b&gt;"), "<b>");
  assert.equal(stripHtml("a&nbsp;b"), "a b");
  assert.equal(stripHtml("&quot;q&quot;"), '"q"');
  assert.equal(stripHtml("&#x26;"), "&");
  assert.equal(stripHtml("&#128512;"), "\u{1F600}");
  // The guard still holds: surrogates and out-of-range pass through.
  assert.equal(stripHtml("&#xD800;"), "&#xD800;");
  assert.equal(stripHtml("&#x110000;"), "&#x110000;");
});

test("a body full of unterminated tags does not go quadratic", () => {
  // `/<[^>]+>/g` was clean n-squared on many `<` with no `>`: 320KB took 1.8s
  // and a 1MB body extrapolated to ~17s of blocked sync, on text an attacker
  // chooses. The bounded form caps the backtracking per start position.
  const body = "<a href='xxxxxxxxxx'".repeat(320000 / 20);
  const started = Date.now();
  stripHtml(body);
  const ms = Date.now() - started;
  assert.ok(ms < 1000, `320KB of unterminated tags took ${ms}ms`);
});

/**
 * Drives the REAL walk against one thread with headers we choose, so the trust
 * tier is read off an actual RawDocument rather than a reimplementation.
 */
class GmailTrustProbe extends GmailAgent {
  constructor(private readonly headers: Record<string, string>[]) {
    super();
  }

  protected override gmail(): ReturnType<typeof gmailClient> {
    const messages = this.headers.map((h, i) => ({
      id: `m${i}`,
      threadId: "t1",
      internalDate: "1781481600000",
      payload: {
        headers: Object.entries(h).map(([name, value]) => ({ name, value })),
        mimeType: "text/plain",
        body: { data: Buffer.from("hello").toString("base64url") },
      },
    }));
    const fake = {
      users: {
        threads: {
          list: async () => ({ data: { threads: [{ id: "t1" }] } }),
          get: async () => ({ data: { id: "t1", messages } }),
        },
      },
    };
    return Promise.resolve(fake as unknown as Awaited<ReturnType<typeof gmailClient>>);
  }

  protected override ownAddress(): ReturnType<typeof getOwnAddress> {
    return Promise.resolve({ email: "me@example.com", domain: "example.com" } as Awaited<
      ReturnType<typeof getOwnAddress>
    >);
  }

  async trust(): Promise<string | undefined> {
    for await (const doc of this.fetchDocuments(null, {})) return doc.trust;
    return undefined;
  }
}

test("mail genuinely from the own domain is internal", async () => {
  const probe = new GmailTrustProbe([{ From: "colleague@example.com", Subject: "Hi" }]);
  assert.equal(await probe.trust(), "internal");
});

test("an absent Authentication-Results header changes nothing", async () => {
  // Mail that never leaves the Workspace often carries no verdict at all.
  // Requiring a pass would relabel most internal mail external and make the
  // ⚠ EXTERNAL marker meaningless, so absence must stay neutral.
  const probe = new GmailTrustProbe([{ From: "colleague@example.com" }]);
  assert.equal(await probe.trust(), "internal");
});

test("a From claiming the own domain that FAILED authentication is external", async () => {
  const probe = new GmailTrustProbe([
    {
      From: "colleague@example.com",
      "Authentication-Results": "mx.google.com; spf=fail; dkim=none; dmarc=fail",
    },
  ]);
  assert.equal(await probe.trust(), "external");
});

test("a single mechanism failure with dmarc=pass stays internal", async () => {
  // DMARC passes when either SPF or DKIM aligns, so this is the ordinary shape
  // of forwarded and mailing-list mail — not a forgery.
  for (const results of [
    "mx.google.com; dkim=pass header.i=@example.com; spf=softfail smtp.mailfrom=example.com; dmarc=pass",
    "mx.google.com; dkim=pass; spf=fail smtp.mailfrom=example.com; dmarc=pass header.from=example.com",
  ]) {
    const probe = new GmailTrustProbe([
      { From: "colleague@example.com", "Authentication-Results": results },
    ]);
    assert.equal(await probe.trust(), "internal", results);
  }
});

test("dmarc=none is not read as a failure", async () => {
  // It means the sender publishes no policy — a fact about their DNS, not a
  // verdict on the message.
  const probe = new GmailTrustProbe([
    {
      From: "colleague@example.com",
      "Authentication-Results": "mx.google.com; spf=pass; dkim=pass; dmarc=none",
    },
  ]);
  assert.equal(await probe.trust(), "internal");
});

test("an off-domain sender is external regardless of authentication", async () => {
  const probe = new GmailTrustProbe([
    {
      From: "stranger@evil.net",
      "Authentication-Results": "mx.google.com; spf=pass; dkim=pass; dmarc=pass",
    },
  ]);
  assert.equal(await probe.trust(), "external");
});

/**
 * `splitAddressList` feeds `addressFromHeader`, and the whole value of
 * splitting correctly is that every fragment it emits is one the parser agrees
 * is a single address. So these assert BOTH halves: the fragment count, and
 * what the parser makes of each fragment. A split that looks plausible but
 * hands the parser something it refuses puts a junk participant in the people
 * graph and loses the real person, which is the bug the function exists for.
 */
test("a comma inside a quoted display name does not split", () => {
  assert.deepEqual(splitAddressList('"Doe, Jane" <jane@corp.com>'), ['"Doe, Jane" <jane@corp.com>']);
});

test("a comma inside an RFC-5322 comment does not split", () => {
  // The sendmail-style form. It used to break into `jane@corp.com (Doe` and
  // `Jane)` -- two participants, neither of which parses, so the people graph
  // gained junk and never matched Jane.
  const parts = splitAddressList("jane@corp.com (Doe, Jane)");
  assert.deepEqual(parts, ["jane@corp.com (Doe, Jane)"]);
  assert.equal(addressFromHeader(parts[0]!), "jane@corp.com");
});

test("commented and quoted addresses still split from each other", () => {
  const parts = splitAddressList('jane@corp.com (Doe, Jane), "Roe, Sam" <sam@corp.com>, bo@corp.com');
  assert.deepEqual(parts, [
    "jane@corp.com (Doe, Jane)",
    '"Roe, Sam" <sam@corp.com>',
    "bo@corp.com",
  ]);
  assert.deepEqual(parts.map((p) => addressFromHeader(p)), [
    "jane@corp.com",
    "sam@corp.com",
    "bo@corp.com",
  ]);
});

test("comments nest, and a comma in an inner one does not split either", () => {
  // RFC 5322 comments nest, and `addressFromHeader` counts depth. If this
  // function stopped at the first `)` the two parsers would disagree about
  // where the comment ends, which is the split-through-the-middle bug again.
  //
  // The comma has to come AFTER the inner comment closes and while the outer
  // one is still open, or the case proves nothing: with a trailing nested
  // `))` a depth-blind splitter lands on the same answer by accident, because
  // the surplus `)` is simply copied through and the split still happens at
  // the same comma.
  const parts = splitAddressList("jane@corp.com (Doe (nee Roe), Jane), sam@corp.com");
  assert.deepEqual(parts, ["jane@corp.com (Doe (nee Roe), Jane)", "sam@corp.com"]);
  assert.equal(addressFromHeader(parts[0]!), "jane@corp.com");
});

test("parens inside a quoted string are text, and quotes inside a comment are text", () => {
  // qtext admits "(" and ")"; ctext admits '"'. Letting either flip the other
  // state desynchronises this from addressFromHeader, which treats them as
  // exclusive.
  assert.deepEqual(splitAddressList('"Doe (Jane" <jane@corp.com>, sam@corp.com'), [
    '"Doe (Jane" <jane@corp.com>',
    "sam@corp.com",
  ]);
  // If the `"` opened a quoted string here, the comment would never close and
  // the whole header would come back as one fragment.
  assert.deepEqual(splitAddressList('jane@corp.com (Doe " Jane), sam@corp.com'), [
    'jane@corp.com (Doe " Jane)',
    "sam@corp.com",
  ]);
});

test("an escaped paren does not close the comment", () => {
  assert.deepEqual(splitAddressList("jane@corp.com (Doe\\), Jane), sam@corp.com"), [
    "jane@corp.com (Doe\\), Jane)",
    "sam@corp.com",
  ]);
});

test("an unterminated comment swallows the rest rather than splitting it", () => {
  // The conservative direction for a malformed header: one fragment the parser
  // refuses and the caller keeps verbatim, not several junk ones. Same as what
  // an unterminated quote already did.
  assert.deepEqual(splitAddressList("jane@corp.com (Doe, Jane"), ["jane@corp.com (Doe, Jane"]);
});
