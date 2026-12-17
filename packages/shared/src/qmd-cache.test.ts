import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * The result cache in qmd.ts had no tests at all.
 *
 * All three of its properties were held in place by comments: that
 * invalidateSearchCache() actually empties it, that a change to the on-disk
 * index drops it (the mechanism that bounds staleness -- "deleted but still
 * quoted" is the wrong default to leave to a ten-minute timer), and that it is
 * bounded in a process documented to run for days.
 *
 * Observing any of them needs to distinguish "served from the cache" from
 * "asked the store again", so these run against a stubbed @tobilu/qmd whose
 * search() counts its calls and returns a different hit each time. The stub is
 * installed with a module-resolution hook rather than by touching production
 * code: qmd.ts, qmd-store.ts and paths.ts all run for real.
 */

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const QMD_MODULE = import.meta.url.replace("qmd-cache.test.ts", "qmd.ts");

const sandboxes: string[] = [];
after(() => {
  for (const s of sandboxes) rmSync(s, { recursive: true, force: true });
});

/** Stands in for the QMD SDK. Counts search() calls; returns a fresh hit each time. */
const STUB_SOURCE = `
let calls = 0;
export function searchCalls() { return calls; }
export async function createStore() {
  return {
    async search() {
      calls += 1;
      return [{
        file: "qmd://memex/hit-" + calls + ".md",
        displayPath: "memex/hit-" + calls + ".md",
        title: "hit " + calls,
        score: 1,
        body: "",
        bestChunk: "",
      }];
    },
    async close() {},
  };
}
`;

const HOOKS_SOURCE = `
let stubUrl;
export function initialize(data) { stubUrl = data.stub; }
export async function resolve(specifier, context, next) {
  if (specifier === "@tobilu/qmd") {
    return { url: stubUrl, shortCircuit: true, format: "module" };
  }
  return next(specifier, context);
}
`;

type Probe = { status: number | null; out: string; err: string };

/**
 * Run `body` in a child process against a sandbox corpus.
 *
 * `q` is qmd.ts, `stub` is the fake SDK, and `INDEX` is the path to the
 * on-disk index whose mtime currentIndexStamp() fingerprints. The file is
 * created up front: with no index at all the stamp reads null, which drops the
 * cache on every single search and would make the cache untestable.
 */
function probe(root: string, body: string): Probe {
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(join(root, "data", "config.json"), JSON.stringify({ timezone: "America/New_York" }));
  mkdirSync(join(root, ".qmd"), { recursive: true });
  writeFileSync(join(root, ".qmd", "index.sqlite"), "");

  writeFileSync(join(root, "stub.mjs"), STUB_SOURCE);
  writeFileSync(join(root, "hooks.mjs"), HOOKS_SOURCE);
  const stubUrl = pathToFileURL(join(root, "stub.mjs")).href;
  writeFileSync(
    join(root, "register.mjs"),
    [
      `import { register } from "node:module";`,
      `register("./hooks.mjs", import.meta.url, { data: { stub: ${JSON.stringify(stubUrl)} } });`,
    ].join("\n"),
  );

  const script = join(root, "probe.mjs");
  writeFileSync(
    script,
    [
      `const q = await import(${JSON.stringify(QMD_MODULE)});`,
      `const stub = await import(${JSON.stringify(stubUrl)});`,
      `const INDEX = ${JSON.stringify(join(root, ".qmd", "index.sqlite"))};`,
      `const fs = await import("node:fs");`,
      `const say = (o) => console.log(JSON.stringify(o));`,
      body,
    ].join("\n"),
  );

  const res = spawnSync(
    process.execPath,
    ["--import", "tsx", "--import", pathToFileURL(join(root, "register.mjs")).href, script],
    { env: { ...process.env, MEMEX_ROOT: root }, encoding: "utf8", cwd: PACKAGE_DIR },
  );
  return { status: res.status, out: res.stdout, err: res.stderr };
}

function run(name: string, body: string): Record<string, unknown> {
  // realpath: on macOS tmpdir() is under the /var -> /private/var symlink, and the
  // resolution hook below short-circuits the default resolver, which is what would
  // normally canonicalise it. Without this the stub loads twice under two URLs and
  // the counter the test reads is not the one the search incremented.
  const root = realpathSync(mkdtempSync(join(tmpdir(), `memex-${name}-`)));
  sandboxes.push(root);
  const res = probe(root, body);
  assert.equal(res.status, 0, res.err);
  return JSON.parse(res.out.trim()) as Record<string, unknown>;
}

/** Populate the cache with one query, then report the call count. */
const WARM = [
  `const first = await q.qmdSearch(["alpha"]);`,
  `const second = await q.qmdSearch(["alpha"]);`,
  `const warmCalls = stub.searchCalls();`,
].join("\n");

test("an identical query is served from the cache rather than re-queried", () => {
  const got = run(
    "qmdcache-hit",
    [
      WARM,
      `say({ warmCalls, first: first.map((h) => h.title), second: second.map((h) => h.title) });`,
    ].join("\n"),
  );
  assert.equal(got.warmCalls, 1, "the second identical search must not reach the store");
  assert.deepEqual(got.first, ["hit 1"]);
  assert.deepEqual(got.second, ["hit 1"], "and must return what the first one got");
});

test("invalidateSearchCache() empties the cache, so the next search re-queries", () => {
  const got = run(
    "qmdcache-invalidate",
    [
      WARM,
      `q.invalidateSearchCache();`,
      `const third = await q.qmdSearch(["alpha"]);`,
      `say({ warmCalls, after: stub.searchCalls(), title: third[0].title });`,
    ].join("\n"),
  );
  assert.equal(got.warmCalls, 1, "precondition: the cache was warm");
  assert.equal(
    got.after,
    2,
    "invalidateSearchCache() must drop the entries -- the sync orchestrator calls it after " +
      "qmd-update precisely so the next search does not quote the pre-update index",
  );
  assert.equal(got.title, "hit 2", "and the caller must see the fresh result, not the stale one");
});

/**
 * The staleness mechanism, not the backstop.
 *
 * `pnpm sync mcp --http` runs for days in its own process, and
 * invalidateSearchCache() runs in the CLI process, so it never reaches the
 * server's Map. What bounds staleness there is the index fingerprint: a purge
 * or a re-index in another process moves the file's mtime, and the server
 * drops everything. Without it a deleted document kept being quoted, title and
 * snippet, for up to the full ten-minute TTL.
 */
test("a re-index in another process drops the cache before the TTL expires", () => {
  const got = run(
    "qmdcache-stamp",
    [
      WARM,
      // What a sync in a second process leaves behind: the same path, a newer mtime.
      `const later = new Date(Date.now() + 5000);`,
      `fs.utimesSync(INDEX, later, later);`,
      `const third = await q.qmdSearch(["alpha"]);`,
      `say({ warmCalls, after: stub.searchCalls(), title: third[0].title });`,
    ].join("\n"),
  );
  assert.equal(got.warmCalls, 1, "precondition: the cache was warm");
  assert.equal(
    got.after,
    2,
    "the index changed on disk, so the cached hits must be dropped -- the ten-minute TTL " +
      "is the backstop, not the mechanism, and `deleted but still quoted` is the wrong default",
  );
  assert.equal(got.title, "hit 2", "and the re-queried result is what the caller sees");
});

test("a write that lands only in the WAL sidecar drops the cache too", () => {
  const got = run(
    "qmdcache-wal",
    [
      WARM,
      // A write reaches the WAL first; the sidecar need not have existed before.
      `fs.writeFileSync(INDEX + "-wal", "x");`,
      `const later = new Date(Date.now() + 5000);`,
      `fs.utimesSync(INDEX + "-wal", later, later);`,
      `const third = await q.qmdSearch(["alpha"]);`,
      `say({ warmCalls, after: stub.searchCalls() });`,
    ].join("\n"),
  );
  assert.equal(got.warmCalls, 1, "precondition: the cache was warm");
  assert.equal(
    got.after,
    2,
    "the fingerprint must span the WAL sidecar: a write lands there first, so an index.sqlite-only " +
      "stamp keeps serving the pre-write corpus until the next checkpoint",
  );
});

test("an index that cannot be stat'd reads as unknown and drops the cache", () => {
  const got = run(
    "qmdcache-unknown",
    [
      WARM,
      `fs.rmSync(INDEX);`,
      `const third = await q.qmdSearch(["alpha"]);`,
      `say({ warmCalls, after: stub.searchCalls() });`,
    ].join("\n"),
  );
  assert.equal(got.warmCalls, 1, "precondition: the cache was warm");
  assert.equal(
    got.after,
    2,
    "an unreadable index is `unknown`, which must drop the cache rather than trust it",
  );
});

/**
 * The cache is bounded.
 *
 * The MCP server is long-lived -- days -- and the key is the query text, so an
 * unbounded Map grows for as long as the process runs. Oldest-inserted goes
 * first, which for a Map is simply its first key.
 */
test("the cache evicts its oldest entry rather than growing without bound", () => {
  // One past the documented 500-entry bound, so entry 0 must be gone.
  const got = run(
    "qmdcache-bound",
    [
      `for (let i = 0; i <= 500; i++) await q.qmdSearch(["q" + i]);`,
      `const filled = stub.searchCalls();`,
      `await q.qmdSearch(["q500"]);`,
      `const afterNewest = stub.searchCalls();`,
      `await q.qmdSearch(["q0"]);`,
      `say({ filled, afterNewest, afterOldest: stub.searchCalls() });`,
    ].join("\n"),
  );
  assert.equal(got.filled, 501, "precondition: 501 distinct queries, each a cache miss");
  assert.equal(
    got.afterNewest,
    501,
    "the most recent query must still be cached -- eviction must not empty the whole Map",
  );
  assert.equal(
    got.afterOldest,
    502,
    "the oldest entry must have been evicted: unbounded, this Map grows for the whole life of " +
      "an MCP server documented to run for days",
  );
});

// --- the cache KEY ----------------------------------------------------------

/**
 * `fresh` must not key the entry, or it refreshes nothing.
 *
 * This is the mutation: drop `delete keyOpts.fresh` and the suite still passes
 * while `{fresh:true}` writes its result under a key no ordinary call can
 * read. The stale entry it was called to replace survives untouched and is
 * served to the next plain search for the rest of CACHE_TTL_MS, and the
 * unreachable entry counts against CACHE_MAX_ENTRIES -- a slow leak in the
 * `pnpm sync mcp --http` process, which is documented to run for days.
 */
test("a `fresh` search overwrites the entry that ordinary searches read", () => {
  const got = run(
    "qmdcache-fresh",
    [
      `const first = await q.qmdSearch(["alpha"]);`,
      `const refreshed = await q.qmdSearch(["alpha"], 10, { fresh: true });`,
      `const plain = await q.qmdSearch(["alpha"]);`,
      `say({ calls: stub.searchCalls(), first: first[0].title, refreshed: refreshed[0].title, plain: plain[0].title });`,
    ].join("\n"),
  );
  assert.equal(got.first, "hit 1");
  assert.equal(got.refreshed, "hit 2", "precondition: `fresh` must bypass the read");
  assert.equal(
    got.plain,
    "hit 2",
    "the plain search after it must see what `fresh` fetched -- keyed on `fresh`, it reads " +
      "the stale entry instead and `fresh` has refreshed nothing",
  );
  assert.equal(got.calls, 2, "and that plain search must be a hit, not a third store call");
});

/** The caller's own options object must come back unchanged. */
test("building the key does not mutate the caller's options", () => {
  const got = run(
    "qmdcache-nomutate",
    [
      `const opts = { fresh: true, rerank: true };`,
      `await q.qmdSearch(["alpha"], 10, opts);`,
      `say({ fresh: opts.fresh, keys: Object.keys(opts) });`,
    ].join("\n"),
  );
  assert.equal(got.fresh, true, "`delete` must land on the spread copy, not on what was passed");
  assert.deepEqual(got.keys, ["fresh", "rerank"]);
});

/**
 * Two spellings of one search must be one cache entry.
 *
 * JSON.stringify walks a plain object in insertion order, so the key was a
 * function of how the CALLER typed the options rather than of what they say.
 * `{rerank, sourceWeights}` from one call site and `{sourceWeights, rerank}`
 * from another are the same search; they got two entries, both counting
 * against CACHE_MAX_ENTRIES, the second always missing and paying for a full
 * hybrid search plus a rerank -- and a `fresh` call refreshing only whichever
 * spelling it used.
 *
 * sourceWeights is reordered too: it is itself an object, so a key that sorts
 * only the top level is still the caller's order one level down.
 */
test("the same search spelled in a different property order is one cache entry", () => {
  const got = run(
    "qmdcache-keyorder",
    [
      `const a = await q.qmdSearch(["alpha"], 10, { rerank: true, sourceWeights: { gmail: 2, drive: 1 } });`,
      `const b = await q.qmdSearch(["alpha"], 10, { sourceWeights: { drive: 1, gmail: 2 }, rerank: true });`,
      `say({ calls: stub.searchCalls(), a: a[0].title, b: b[0].title });`,
    ].join("\n"),
  );
  assert.equal(got.a, "hit 1");
  assert.equal(
    got.calls,
    1,
    "identical options in another order must hit the cache, not open a second entry",
  );
  assert.equal(got.b, "hit 1", "and must return the same hits");
});

/**
 * An unknown index stamp degrades, it does not latch off.
 *
 * `currentIndexStamp()` reads null when neither the index nor its WAL can be
 * stat'd. That still drops the cache -- "I cannot tell" is not "nothing
 * changed", and serving a purged document's title and snippet because a stat
 * failed is the wrong default for this corpus. What it must not do is stay
 * off: on a fresh clone the stamp is null only until createStore() brings
 * index.sqlite into existence, which is during the very first search.
 */
test("caching resumes on its own once the index can be stat'd again", () => {
  const got = run(
    "qmdcache-resume",
    [
      `fs.rmSync(INDEX);`,
      `await q.qmdSearch(["alpha"]);`,
      `await q.qmdSearch(["alpha"]);`,
      `const whileUnknown = stub.searchCalls();`,
      // What createStore() does on a fresh clone, and what a rebuild does later.
      `fs.writeFileSync(INDEX, "");`,
      `await q.qmdSearch(["alpha"]);`,
      `const firstKnown = stub.searchCalls();`,
      `const again = await q.qmdSearch(["alpha"]);`,
      `say({ whileUnknown, firstKnown, settled: stub.searchCalls(), title: again[0].title });`,
    ].join("\n"),
  );
  assert.equal(
    got.whileUnknown,
    2,
    "with no index at all nothing may be served from the cache: an unknown stamp is not a " +
      "promise that the corpus is unchanged",
  );
  assert.equal(got.firstKnown, 3, "the first search after the index appears is still a miss");
  assert.equal(
    got.settled,
    3,
    "but the one after it must be a hit -- the stamp going null must not disable the cache " +
      "for the life of the process",
  );
  assert.equal(got.title, "hit 3");
});
