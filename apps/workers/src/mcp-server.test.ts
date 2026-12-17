import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { buildServer, renderHit, type SearchFn } from "./mcp-server.js";
import type { SearchHit } from "@memex/shared/server";

/**
 * The query profile allows MCP tools one by one, and its `defaultMode` is
 * `dontAsk` — so a tool this server registers but that file does not list is
 * denied *silently*, with no approval prompt to notice. That is not a
 * hypothetical: `list` shipped in da82aeb along with instructions telling the
 * query session to use it, and stayed unreachable until 39a12fa, because
 * nothing tied the two files together. This is that tie.
 *
 * It reads the canonical copy in profiles/query/, not the installed copy in
 * ~/memex-query — that one is a machine-local artifact of
 * scripts/install-query-profile.sh, and re-running the installer is the other
 * half of shipping a new tool.
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const PROFILE = join(REPO_ROOT, "profiles", "query", "settings.json");
const PREFIX = "mcp__memex__";

const FIX = `Add it to "permissions.allow" in profiles/query/settings.json, then re-run scripts/install-query-profile.sh.`;

/** Ask the server what a client actually sees, rather than trusting the source shape. */
async function registeredToolNames(): Promise<string[]> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "profile-drift-test", version: "0" });

  await Promise.all([buildServer().connect(serverTransport), client.connect(clientTransport)]);
  try {
    const { tools } = await client.listTools();
    return tools.map((t) => t.name).sort();
  } finally {
    await client.close();
  }
}

function profileAllowList(): string[] {
  const settings = JSON.parse(readFileSync(PROFILE, "utf8")) as {
    permissions?: { allow?: string[] };
  };
  const allow = settings.permissions?.allow;
  assert.ok(Array.isArray(allow), `${PROFILE} has no permissions.allow array`);
  return allow;
}

function allowedToolNames(): string[] {
  return profileAllowList()
    .filter((rule) => rule.startsWith(PREFIX))
    .map((rule) => rule.slice(PREFIX.length))
    .sort();
}

/** Everything the profile allows that is NOT an MCP tool — i.e. what `--tools` must pin. */
function allowedBuiltinNames(): string[] {
  return profileAllowList()
    .filter((rule) => !rule.startsWith("mcp__"))
    .sort();
}

/**
 * The tools that must never be reachable from a query session, and why each one
 * ends the containment if it is. This list is a floor, not a ceiling — built-in
 * tools are available unless DENIED, so settings.json can only ever name what
 * someone thought of. `query.sh` is the fail-closed half; this keeps anyone
 * from quietly deleting a line from the half that is still load-bearing.
 */
const MUST_DENY: Record<string, string> = {
  Bash: "reads the Keychain, so the Google refresh token leaves with it",
  Write: "writes the injection-persistence targets",
  Edit: "same",
  WebFetch: "exfiltration",
  WebSearch: "exfiltration",
  Task: "a subagent inherits an unrestricted tool set",
  Agent: "same",
  Workflow: "the same thing at fan-out scale",
  SendMessage: "hands instructions to a peer session that has Bash and Write",
  ListAgents: "names the peers and reports which are idle, which is the targeting step",
  ToolSearch: "loads the schema for every deferred tool, including the ones nobody named",
  CronCreate: "a standing instruction with a timer",
  ScheduleWakeup: "same",
  Artifact: "publishes corpus content to a URL",
  PublishPlugin: "uploads a folder to claude.ai and to the org — outbound, missed for five rounds",
  McpTaskCheck: "reachable in a bare session and named by nobody; enumerate, do not assume",
};

test("the query profile denies every tool that would end the containment", () => {
  const settings = JSON.parse(readFileSync(PROFILE, "utf8")) as {
    permissions?: { deny?: string[] };
  };
  const deny = settings.permissions?.deny;
  assert.ok(Array.isArray(deny), `${PROFILE} has no permissions.deny array`);

  const missing = Object.keys(MUST_DENY).filter((tool) => !deny.includes(tool));
  assert.deepEqual(
    missing,
    [],
    `Missing from permissions.deny in profiles/query/settings.json:\n${missing
      .map((t) => `  ${t} — ${MUST_DENY[t]}`)
      .join("\n")}`,
  );
});

test("the query launcher pins the tool set instead of relying on the deny list", () => {
  const launcher = readFileSync(join(REPO_ROOT, "profiles", "query", "query.sh"), "utf8");

  const tools = /^TOOLS="([^"]*)"$/m.exec(launcher);
  assert.ok(tools?.[1] !== undefined, "query.sh no longer sets TOOLS — the fail-closed layer is gone");

  // Membership, not mere presence. `TOOLS=""` satisfies the regex above and
  // every other assertion in this test — nothing is smuggled in when nothing
  // is pinned — while leaving a session that cannot read a single file. The
  // list is derived from settings.json rather than hardcoded a second time:
  // --tools is the stronger control, so a built-in the profile allows but the
  // launcher does not pin is simply absent, and one pinned but not allowed is
  // the smuggling case checked below.
  const allowedBuiltins = allowedBuiltinNames();
  assert.deepEqual(
    tools[1].split(",").map((t) => t.trim()).filter(Boolean).sort(),
    allowedBuiltins,
    `query.sh pins "${tools[1]}", but profiles/query/settings.json allows the built-ins ` +
      `${allowedBuiltins.join(", ")}. --tools is what actually exists, so the difference is ` +
      `either a tool the session cannot use or one nobody approved.`,
  );

  assert.match(
    launcher,
    /--tools "\$TOOLS"/,
    "query.sh sets TOOLS but no longer passes --tools, so nothing is pinned",
  );
  // Matched against the COMMAND, not the whole file: the flag is named twice
  // in the comments at the top, so a bare /--strict-mcp-config/ over the file
  // passed with the real flag deleted. Executed and confirmed.
  const command = launcher.slice(launcher.lastIndexOf("exec claude"));
  assert.match(
    command,
    /--strict-mcp-config/,
    "query.sh no longer passes --strict-mcp-config, so other MCP servers can load",
  );
  assert.match(command, /--tools "\$TOOLS"/, "the --tools flag is no longer on the command");

  // Whatever is pinned must itself be free of anything settings.json denies:
  // --tools is the stronger control, so a name added there silently outranks
  // the deny list. Read the deny array from settings.json rather than a
  // hardcoded map — a second enumeration drifts from the first, which is the
  // mistake this whole profile exists to stop making.
  const denied = new Set(
    (JSON.parse(
      readFileSync(join(REPO_ROOT, "profiles", "query", "settings.json"), "utf8"),
    ).permissions?.deny ?? []) as string[],
  );
  const pinned = tools[1].split(",").map((t) => t.trim());
  const smuggled = pinned.filter((t) => denied.has(t) || t in MUST_DENY);
  assert.deepEqual(
    smuggled,
    [],
    `query.sh pins tools that settings.json denies, and --tools wins: ${smuggled.join(", ")}`,
  );
});

/**
 * Deliberately a SECOND, hardcoded enumeration of the tool set a query session
 * is supposed to end up with. The two tests below it derive their expectations
 * from buildServer() and settings.json, so dropping a tool from both files at
 * once leaves them agreeing with each other and green. Read/Grep/Glob are how
 * a session reads anything at all; the four mcp__memex__ tools are the corpus.
 */
test("a query session is granted exactly Read/Grep/Glob and the four corpus tools", () => {
  assert.deepEqual(
    profileAllowList().sort(),
    [
      "Glob",
      "Grep",
      "Read",
      "mcp__memex__get",
      "mcp__memex__list",
      "mcp__memex__search",
      "mcp__memex__status",
    ],
    "profiles/query/settings.json no longer grants the tool set a query session needs. " +
      "Removing one makes a capability vanish silently (defaultMode is dontAsk); adding " +
      "one widens the boundary and belongs in a deliberate change, not here.",
  );
});

test("the query launcher's probe cannot leave the machine", () => {
  // Every one of these was a surviving mutation: the suite stayed green with
  // -q removed, with --noproxy removed, with -L added and with the loopback
  // gate disabled. curl honours http_proxy / ALL_PROXY / ~/.curlrc even for a
  // 127.0.0.1 URL, so without these flags the probe sends
  // `GET http://127.0.0.1:8182/mcp` to whatever proxy is configured.
  const launcher = readFileSync(join(REPO_ROOT, "profiles", "query", "query.sh"), "utf8");
  const curl = /^if ! curl .*$/m.exec(launcher)?.[0] ?? "";
  assert.ok(curl, "the probe's curl command is gone");
  assert.match(curl, /\s-q\b/, "curl -q is gone: ~/.curlrc can reintroduce a proxy");
  assert.match(curl, /--noproxy '\*'/, "curl --noproxy is gone: http_proxy sends the probe off-box");
  assert.match(curl, /--max-time \d+/, "curl --max-time is gone: the probe can hang the launcher");
  assert.doesNotMatch(curl, /\s-L\b/, "curl -L would follow a redirect off the machine");

  // ...and the url it is handed must be the PARSED one. Emitting the raw
  // string let `http://127.0.0.1\\@attacker.example/mcp` through: node ends
  // the authority at the backslash, curl does not.
  assert.match(launcher, /process\.stdout\.write\(u\.href\)/, "the gate emits the raw url again");
  assert.match(launcher, /LOOPBACK\.has\(u\.hostname\)/, "the loopback gate is gone");
});

test("every registered MCP tool is allowed by the query profile", async () => {
  const registered = await registeredToolNames();
  const allowed = allowedToolNames();

  assert.ok(registered.length > 0, "buildServer() registered no tools at all");

  const denied = registered.filter((name) => !allowed.includes(name));
  assert.deepEqual(
    denied,
    [],
    `Registered but not allowed, so a query session cannot call it and is not told why: ${denied.join(", ")}. ${FIX}`,
  );
});

test("the query profile allows no tool this server does not register", async () => {
  const registered = await registeredToolNames();
  const allowed = allowedToolNames();

  // A rule matching nothing is dead weight that reads as coverage — a renamed
  // or misspelled tool looks permitted in `/permissions` and is not.
  const stale = allowed.filter((name) => !registered.includes(name));
  assert.deepEqual(
    stale,
    [],
    `Allowed in profiles/query/settings.json but not registered by this server — renamed, removed, or misspelled: ${stale.join(", ")}.`,
  );
});

// --- search: the two result filters and the over-fetch that feeds them -------

/**
 * `search` is driven through a real MCP client with a fake retrieval function,
 * because the real one reaches the GGUF models and a QMD index on disk. The
 * fake honours `topK` exactly as `qmdSearch` does (it slices to the limit it
 * was given), which is what makes the over-fetch count observable at all: a
 * fake that returned everything regardless would hide an under-fetch behind a
 * filter that then had plenty to work with.
 */
function corpusHit(i: number, suspicious?: string[]): SearchHit {
  return {
    path: `memex/gmail/gmail-${i}.md`,
    title: `doc ${i}`,
    score: (100 - i) / 100,
    snippet: `body of document ${i}`,
    sourceType: "gmail",
    date: "2026-01-01",
    ...(suspicious ? { suspicious } : {}),
  };
}

/**
 * 15 documents, 6 of them clean — the sandbox the regression was measured on.
 * The clean ones are deliberately spread past the first 6, so asking for 6
 * clean results only works if more than 6 candidates were fetched.
 */
const CLEAN_INDEXES = new Set([2, 6, 8, 11, 13, 14]);
const SANDBOX: SearchHit[] = Array.from({ length: 15 }, (_, i) =>
  CLEAN_INDEXES.has(i) ? corpusHit(i) : corpusHit(i, ["instruction-override"]),
);

function fakeSearch(hits: SearchHit[]): { fn: SearchFn; requestedK: number[] } {
  const requestedK: number[] = [];
  const fn: SearchFn = async (_queries, topK = 10) => {
    requestedK.push(topK);
    return hits.slice(0, topK);
  };
  return { fn, requestedK };
}

async function callSearch(
  search: SearchFn,
  args: Record<string, unknown>,
): Promise<string> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "search-test", version: "0" });
  await Promise.all([buildServer({ search }).connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({ name: "search", arguments: args });
    return (result.content as { type: string; text: string }[])
      .map((c) => c.text)
      .join("\n");
  } finally {
    await client.close();
  }
}

test("search over-fetches for the suspicious filter too, not only for `sources`", async () => {
  // The regression this pins: the over-fetch used to key off `sources` alone,
  // so a caller passing only `includeSuspicious: false` got whatever survived
  // out of the top `wanted`. On exactly this sandbox that returned 2 results
  // for a query 6 clean documents matched — under a header claiming "2
  // results", which reads as the corpus holding two.
  const { fn, requestedK } = fakeSearch(SANDBOX);
  const text = await callSearch(fn, { query: "anything", topK: 6, includeSuspicious: false });

  assert.deepEqual(
    requestedK,
    [30],
    "search asked the index for the caller's topK rather than over-fetching: " +
      "`includeSuspicious: false` filters RESULTS, so it has to over-fetch like `sources` does",
  );
  assert.match(
    text,
    /^6 results for/,
    `only ${/^(\d+) results/.exec(text)?.[1] ?? "?"} of the 6 matching clean documents came back, ` +
      "and the header states that number as the count",
  );
  for (const i of CLEAN_INDEXES) {
    assert.match(text, new RegExp(`\\bdoc ${i}\\b`), `clean document ${i} is missing from the results`);
  }
});

test("includeSuspicious: false removes injection-flagged documents", async () => {
  const { fn } = fakeSearch(SANDBOX);
  const text = await callSearch(fn, { query: "anything", topK: 6, includeSuspicious: false });

  // The leak first: it is the finding that matters most, and node:test stops
  // a test at its first failed assertion, so a run where a flagged document
  // leaked AND a clean one went missing should report the leak.
  assert.doesNotMatch(
    text,
    /SUSPICIOUS/,
    "a caller that asked for no injection-flagged documents was given some anyway",
  );
  const flagged = SANDBOX.filter((h) => h.suspicious?.length).map((h) => h.title);
  for (const title of flagged) {
    assert.doesNotMatch(text, new RegExp(`\\b${title}\\b`), `flagged "${title}" survived the filter`);
  }

  // Then the positive half, because every assertion above is a doesNotMatch:
  // a server that returned nothing at all — `hits = []` in place of the
  // filter — satisfies all of them, and did. "Removes the flagged ones" is
  // only a claim worth making alongside "and keeps the clean ones".
  for (const i of CLEAN_INDEXES) {
    assert.match(
      text,
      new RegExp(`\\bdoc ${i}\\b`),
      `clean document ${i} is missing: the filter dropped a document it should keep, and an ` +
        "empty result set satisfies every doesNotMatch above",
    );
  }
  assert.match(
    text,
    /^6 results for/,
    `expected all 6 clean documents and the header to say so, got: ${/^(\d+) results/.exec(text)?.[1] ?? "no count at all"}`,
  );
});

test("a flagged hit is rendered with the rules that matched it", () => {
  const rendered = renderHit(corpusHit(1, ["instruction-override", "conceal-from-user"]), 0);

  // This line is the stated reason this server exists instead of `qmd mcp`:
  // through qmd's own server an injection-flagged document is indistinguishable
  // from a clean one at exactly the moment you are choosing what to read.
  assert.match(
    rendered,
    /🚩 SUSPICIOUS: instruction-override, conceal-from-user/,
    "renderHit no longer surfaces the suspicious flag, so a flagged document reads as clean",
  );
});

test("an external hit is labelled ⚠ EXTERNAL, and an internal one is not", () => {
  // The trust TIER is well covered upstream (trustForAddress, driveTrust, the
  // Gmail DMARC rule, the Calendar organiser). The last step is not: this is
  // the only place the tier becomes something the query session can read, and
  // `if (hit.trust === "external")` could be replaced with `if (false)` with
  // every other test here still green. Provenance that never reaches the page
  // is provenance nobody has.
  const external = renderHit({ ...corpusHit(1), trust: "external" }, 0);
  assert.match(
    external,
    /⚠ EXTERNAL/,
    "renderHit no longer marks an external document, so inbound mail from outside the " +
      "company reads exactly like an internal note",
  );

  // Both markers on one hit: the flags share a line, and dropping either one
  // must not be hidden by the other being present.
  const both = renderHit({ ...corpusHit(2, ["instruction-override"]), trust: "external" }, 0);
  assert.match(both, /⚠ EXTERNAL {2}🚩 SUSPICIOUS: instruction-override/, "the flag line is wrong");

  // And the negative, so the test cannot be satisfied by printing the marker
  // on everything — which would make it meaningless in the other direction.
  const internal = renderHit({ ...corpusHit(3), trust: "internal" }, 0);
  assert.doesNotMatch(internal, /EXTERNAL/, "an internal document was labelled external");
  assert.doesNotMatch(renderHit(corpusHit(4), 0), /EXTERNAL/, "a hit with no trust tier at all");
});

test("by default flagged documents are returned, labelled, and counted in the header", async () => {
  const { fn } = fakeSearch(SANDBOX);
  const text = await callSearch(fn, { query: "anything", topK: 15 });

  assert.match(text, /🚩 SUSPICIOUS: instruction-override/, "the per-hit flag is gone");
  assert.match(
    text,
    /⚠ 9 result\(s\) carry injection-shaped content/,
    "the header no longer counts the flagged results",
  );
});
