import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The corpus database is not "just metadata".
 *
 * `documents.title` is email subject lines, Drive filenames and Chat space
 * names; `documents.author` and `unified_meetings.participants` are people;
 * `entity_mentions.snippet` is literal excerpts of corpus text. SQLite creates
 * the file with 0666 & ~umask, which is 0644 on a default macOS umask — so on
 * any clone outside a 0700 directory, every other local account could read the
 * whole lot. The README's security section states that every file this project
 * writes is 0600; this is the test that keeps that sentence true.
 */

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const sandboxes: string[] = [];
after(() => {
  for (const s of sandboxes) rmSync(s, { recursive: true, force: true });
});

/**
 * A child process, not an import. PROJECT_ROOT resolves when this module
 * loads, so MEMEX_ROOT has to be set before node starts for the sandbox to
 * take effect at all.
 */
function openDbIn(root: string): {
  status: number | null;
  stderr: string;
  /** Sidecar modes read INSIDE the probe, as octal strings, or null if absent. */
  sidecars: Record<string, string | null>;
} {
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(
    join(root, "data", "config.json"),
    JSON.stringify({ timezone: "America/New_York" }),
  );
  const script = join(root, "probe.mjs");
  writeFileSync(
    script,
    [
      // A LOOSE umask, deliberately, and set before the database is opened.
      // SQLite creates the file 0666 & ~umask and copies those bits onto the
      // sidecars; under a tight umask (077) every file here is born 0600 and
      // all three assertions below hold with tighten() deleted — measured.
      // Pinning 022 is what makes this a test of getDB() rather than a test of
      // whoever ran it. (qmd-store.test.ts inherits the runner's umask on
      // purpose, for the opposite reason: there the modes come from explicit
      // mode: arguments, so a tight umask cannot mask their absence.)
      "process.umask(0o022);",
      `const s = await import(${JSON.stringify(import.meta.url.replace("sqlite.test.ts", "sqlite.ts"))});`,
      "const db = s.getDB();",
      // A write, so WAL actually creates its sidecars.
      "s.upsertDocument({ id: 'd1', source_type: 'notes', source_id: 'n1', title: 't',",
      "  url: null, author: null, content_hash: 'h', doc_date: null, metadata: null });",
      // The sidecars are read HERE, with the connection still open, because
      // they do not survive this process. better-sqlite3 finalizes at exit,
      // which checkpoints the WAL and unlinks both files — so a parent-side
      // `if (existsSync(side))` was never true and the two mode assertions
      // inside it never ran. Reading them from in-process is the only way the
      // 0600 check lands on the real files; the parent still owns the
      // assertion, this just fetches the facts.
      "const fs = await import('node:fs');",
      `const base = ${JSON.stringify(join(root, "memex.db"))};`,
      "const out = {};",
      "for (const side of ['-wal', '-shm']) {",
      "  const p = base + side;",
      "  out[side] = fs.existsSync(p) ? (fs.statSync(p).mode & 0o777).toString(8) : null;",
      "}",
      "process.stdout.write(JSON.stringify(out));",
      "void db;",
    ].join("\n"),
  );
  const res = spawnSync(process.execPath, ["--import", "tsx", script], {
    env: { ...process.env, MEMEX_ROOT: root },
    encoding: "utf8",
    cwd: PACKAGE_DIR,
  });
  let sidecars: Record<string, string | null> = {};
  try {
    sidecars = JSON.parse(res.stdout) as Record<string, string | null>;
  } catch {
    // Left empty: the test below reports it as a missing reading rather than
    // as a pass, so a probe that died before printing cannot read as green.
  }
  return { status: res.status, stderr: res.stderr, sidecars };
}

const mode = (p: string) => statSync(p).mode & 0o777;

test("the corpus database is created 0600, not 0644", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-sqlite-mode-"));
  sandboxes.push(root);
  const res = openDbIn(root);
  assert.equal(res.status, 0, res.stderr);

  const db = join(root, "memex.db");
  assert.ok(existsSync(db), "the database should exist");
  assert.equal(
    mode(db).toString(8),
    "600",
    "SQLite's own 0666 & ~umask would leave this 644 on a default macOS umask",
  );

  // WAL writes two sidecars with the same contents and the same default mode,
  // and SQLite creates them from the database file's permissions AT THAT
  // MOMENT — which is before tighten() has run on it. So they start 0644 on a
  // default macOS umask and only the two tighten() calls in getDB() bring them
  // down; nothing else does.
  //
  // These readings come from inside the probe, with the connection open,
  // because a sidecar does not reliably outlive the process that made it:
  // better-sqlite3's finalizer checkpoints and unlinks both on a clean exit.
  // That is why `if (existsSync(side))` out here asserted nothing — it was
  // never true, and the version with it passed with both tighten() calls
  // deleted. (An unclean exit CAN leave them behind, so their absence is not
  // something to assert on either; only their modes are ours to guarantee.)
  for (const side of ["-wal", "-shm"]) {
    const got = res.sidecars[side];
    assert.notEqual(
      got,
      undefined,
      `the probe printed no reading for ${db}${side} — it died or wrote something else to ` +
        `stdout, so these modes were never checked. stderr: ${res.stderr}`,
    );
    assert.notEqual(
      got,
      null,
      `the probe found no ${db}${side} at all while the connection was open, so WAL no longer ` +
        "creates it and this assertion has quietly stopped covering anything",
    );
    assert.equal(
      got,
      "600",
      `${db}${side} must not be world-readable either — it holds the same corpus text as the ` +
        `database, and only tighten() in getDB() brings it down from ${got}`,
    );
  }
});

// --- relationships is derived, so it must be REPLACED, not accumulated ------
// Upserting on top of the previous run only ever adds. Nothing else deletes
// from this table except purge, which matches on source_doc_id and so cannot
// reach a people-graph edge (those carry null). Every re-keying — the three
// spellings canonicalParticipant collapses, the labels initiativeSlug
// resolves — therefore left its old rows behind permanently, and so did
// removing somebody from an initiative in the people graph.

/** Run `body` against a real database in a sandbox, and return its stdout. */
function probe(root: string, body: string): { status: number | null; out: string; err: string } {
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(
    join(root, "data", "config.json"),
    JSON.stringify({ timezone: "America/New_York" }),
  );
  const script = join(root, "rel-probe.mjs");
  writeFileSync(
    script,
    [
      `const s = await import(${JSON.stringify(import.meta.url.replace("sqlite.test.ts", "sqlite.ts"))});`,
      body,
    ].join("\n"),
  );
  const res = spawnSync(process.execPath, ["--import", "tsx", script], {
    env: { ...process.env, MEMEX_ROOT: root },
    encoding: "utf8",
    cwd: PACKAGE_DIR,
  });
  return { status: res.status, out: res.stdout, err: res.stderr };
}

const edge = (subject: string, relation = "attended", object = "m1") =>
  `{ subject_type: 'person', subject_id: ${JSON.stringify(subject)}, relation: ${JSON.stringify(relation)}, ` +
  `object_type: 'meeting', object_id: ${JSON.stringify(object)}, confidence: 0.9, last_seen: '2026-01-01' }`;

test("a rebuild drops edges the new run did not derive", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-rel-replace-"));
  sandboxes.push(root);
  const res = probe(
    root,
    [
      // First run: the old spelling of one person, plus a people-graph edge
      // with no source_doc_id, which purge could never have removed.
      `s.replaceAllRelationships([${edge("ada@corp.com")}, ${edge("Ada Okafor", "works_on", "billing")}]);`,
      // Second run: the same person, canonicalised, and off the initiative.
      `s.replaceAllRelationships([${edge("Ada Okafor")}]);`,
      "const rows = s.getRelationships();",
      "console.log(JSON.stringify(rows.map((r) => [r.subject_id, r.relation])));",
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.err);
  assert.deepEqual(JSON.parse(res.out.trim()), [["Ada Okafor", "attended"]]);
});

test("an empty derivation leaves a populated table alone", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-rel-empty-"));
  sandboxes.push(root);
  const res = probe(
    root,
    [
      `s.replaceAllRelationships([${edge("Ada Okafor")}]);`,
      // Zero edges is what an upstream failure looks like, not an empty corpus.
      "s.replaceAllRelationships([]);",
      "console.log(JSON.stringify(s.getRelationships().map((r) => r.subject_id)));",
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.err);
  assert.deepEqual(JSON.parse(res.out.trim()), ["Ada Okafor"]);
  assert.match(res.err, /derived 0 edges/);
});


/**
 * entity_profiles was the one table with an upsert and no delete.
 *
 * It holds a per-person dossier — name, email, role, reporting line, and the
 * most recent mention snippets quoted out of the corpus. Nothing removed a
 * row: take someone out of data/people-graph.json and their profile stayed in
 * memex.db forever, and `purge` did not reach it either, because purge sweeps
 * documents by age and nothing cascades here.
 */

const profile = (id: string) =>
  `{ entity_type: 'person', entity_id: '${id}', display_name: '${id}',` +
  ` summary_json: '{}', last_rebuilt: '2026-01-01' }`;

test("a person dropped from the graph loses their stored profile", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-profiles-"));
  sandboxes.push(root);
  const res = probe(
    root,
    [
      `s.replaceAllEntityProfiles([${profile("ada")}, ${profile("sam")}]);`,
      // Second rebuild: Sam has been removed from data/people-graph.json.
      `s.replaceAllEntityProfiles([${profile("ada")}]);`,
      "console.log(JSON.stringify(s.getEntityProfiles().map((p) => p.entity_id)));",
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.err);
  assert.deepEqual(
    JSON.parse(res.out.trim()),
    ["ada"],
    "sam's dossier should be gone, not merely un-refreshed",
  );
});

test("an empty rebuild keeps the profiles it would have wiped", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-profiles-empty-"));
  sandboxes.push(root);
  const res = probe(
    root,
    [
      `s.replaceAllEntityProfiles([${profile("ada")}, ${profile("sam")}]);`,
      // An empty derivation is what an upstream failure looks like.
      "const n = s.replaceAllEntityProfiles([]);",
      "console.log(JSON.stringify([n, s.getEntityProfiles().map((p) => p.entity_id)]));",
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.err);
  assert.deepEqual(JSON.parse(res.out.trim()), [0, ["ada", "sam"]]);
  assert.match(res.err, /derived 0 profiles/);
});

test("a fractional limit does not reach SQLite as `LIMIT 25.5`", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-limit-"));
  sandboxes.push(root);
  const res = probe(
    root,
    [
      // THREE documents, so a limit of 1 is distinguishable from the default.
      "for (const id of ['d1', 'd2', 'd3'])",
      "  s.upsertDocument({ id, source_type: 'notes', source_id: id, title: 't',",
      "    url: null, author: null, content_hash: 'h', doc_date: '2026-01-01', metadata: null });",
      // The MCP tool zod-validates `.int()`; nothing else does. null and
      // undefined both mean UNSET -- Number(null) is 0, which is finite and
      // clamps to 1, so an explicit null used to return a single row.
      "const seen = [25.5, null, undefined, NaN, '50', Infinity, -5, 2]",
      "  .map((l) => s.listDocuments({ limit: l }).documents.length);",
      "console.log(JSON.stringify(seen));",
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.err);
  // 25.5 truncates to 25, null/undefined/NaN/Infinity fall back to 25, "50"
  // parses, and all of those exceed the three rows that exist. -5 clamps to 1
  // and an explicit 2 is honoured -- those two are what make this able to tell
  // a working limit from a broken one.
  assert.deepEqual(JSON.parse(res.out.trim()), [3, 3, 3, 3, 3, 3, 1, 2]);
});

/**
 * `listDocuments` filters, ordering and flagged count.
 *
 * Everything below this line was held in place by comments only: the single
 * existing test for this function covers the limit clamp and nothing else, so
 * deleting the `after`/`author`/`title` where clauses, inverting the sort, or
 * counting flagged documents across the whole corpus instead of the filtered
 * set all left the suite green.
 */

/** `add(id, patch)` — one document, with only the fields a test cares about. */
const SEED_HELPER = [
  "const add = (id, patch) => s.upsertDocument({ id, source_type: 'notes', source_id: id,",
  "  title: id, url: null, author: null, content_hash: 'h', doc_date: null, metadata: null,",
  "  ...patch });",
  "const ids = (f) => s.listDocuments(f).documents.map((d) => d.id);",
].join("\n");

test("listDocuments applies the after, before, author and title filters", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-list-filters-"));
  sandboxes.push(root);
  const res = probe(
    root,
    [
      SEED_HELPER,
      "add('d1', { title: 'Alpha report', author: 'ada@corp.com', doc_date: '2026-01-01T09:00:00Z' });",
      "add('d2', { title: 'Beta memo',    author: 'sam@corp.com', doc_date: '2026-06-01T09:00:00Z' });",
      "add('d3', { title: 'Gamma notes',  author: 'ada@corp.com', doc_date: '2026-12-01T09:00:00Z' });",
      "console.log(JSON.stringify({",
      "  after: ids({ after: '2026-06-01' }),",
      "  before: ids({ before: '2026-06-01' }),",
      "  author: ids({ author: 'ada' }),",
      "  title: ids({ title: 'Gamma' }),",
      "  totalForTitle: s.listDocuments({ title: 'Gamma' }).total,",
      "  unfiltered: s.listDocuments({}).total,",
      "}));",
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.err);
  const got = JSON.parse(res.out.trim());

  assert.equal(got.unfiltered, 3, "precondition: three documents exist");
  assert.deepEqual(
    got.after,
    ["d3", "d2"],
    "`after` must drop documents dated before the bound, not return the whole corpus",
  );
  assert.deepEqual(
    got.before,
    ["d2", "d1"],
    "`before` must be inclusive of its whole day and drop documents dated after it",
  );
  assert.deepEqual(
    got.author,
    ["d3", "d1"],
    "`author` must match a substring of author and exclude the documents that do not",
  );
  assert.deepEqual(
    got.title,
    ["d3"],
    "`title` must match a substring of title and exclude the documents that do not",
  );
  assert.equal(
    got.totalForTitle,
    1,
    "`total` is the count of the FILTERED set -- a caller quotes it as the size of the space",
  );
});

test("listDocuments is newest-first, and a limited page holds the most RECENT rows", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-list-order-"));
  sandboxes.push(root);
  const res = probe(
    root,
    [
      SEED_HELPER,
      "add('d1', { doc_date: '2026-01-01T09:00:00Z' });",
      "add('d2', { doc_date: '2026-06-01T09:00:00Z' });",
      "add('d3', { doc_date: '2026-12-01T09:00:00Z' });",
      "console.log(JSON.stringify({",
      "  byDefault: ids({}),",
      "  page: ids({ limit: 2 }),",
      "  oldestFirst: ids({ oldestFirst: true }),",
      "}));",
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.err);
  const got = JSON.parse(res.out.trim());

  assert.deepEqual(
    got.byDefault,
    ["d3", "d2", "d1"],
    "`list` is documented newest-first and sold for `what is the most recent...`",
  );
  assert.deepEqual(
    got.page,
    ["d3", "d2"],
    "a limited page must be the NEWEST rows: inverted, `list` shows the oldest 25 of a " +
      "340-document space under a header saying only 25 of 340 are shown",
  );
  assert.deepEqual(
    got.oldestFirst,
    ["d1", "d2", "d3"],
    "`oldestFirst` must still reverse it -- the order has to be the caller's, not a constant",
  );
});

/**
 * The flagged count spans the FILTER, not the page.
 *
 * Asked what a 340-document Chat space contained, a session read the most
 * recent 25, saw no flags among them, and reported "no results carried a
 * suspicious flag" -- true of its sample, false of the space, which held
 * three. Counting the whole corpus instead is the opposite failure and just as
 * wrong: it attributes another source's flags to the space being read.
 */
test("the flagged count covers the whole filtered set and nothing outside it", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-list-flagged-"));
  sandboxes.push(root);
  const flagged = `metadata: '{"suspicious":["instruction-override"]}'`;
  const res = probe(
    root,
    [
      SEED_HELPER,
      // Three flagged Chat days, all older than the page a default read shows.
      `add('c1', { source_type: 'google-chat', doc_date: '2026-01-01T09:00:00Z', ${flagged} });`,
      `add('c2', { source_type: 'google-chat', doc_date: '2026-02-01T09:00:00Z', ${flagged} });`,
      `add('c3', { source_type: 'google-chat', doc_date: '2026-03-01T09:00:00Z', ${flagged} });`,
      // Two clean ones, newer, so they are what a limited read actually sees.
      "add('c4', { source_type: 'google-chat', doc_date: '2026-11-01T09:00:00Z' });",
      "add('c5', { source_type: 'google-chat', doc_date: '2026-12-01T09:00:00Z' });",
      // Flagged documents in a DIFFERENT source: in scope for the corpus,
      // out of scope for this filter.
      `add('g1', { source_type: 'gmail', doc_date: '2026-12-02T09:00:00Z', ${flagged} });`,
      `add('g2', { source_type: 'gmail', doc_date: '2026-12-03T09:00:00Z', ${flagged} });`,
      "const r = s.listDocuments({ sources: ['google-chat'], limit: 2 });",
      "console.log(JSON.stringify({ total: r.total, flagged: r.flagged,",
      "  shown: r.documents.map((d) => d.id) }));",
    ].join("\n"),
  );
  assert.equal(
    res.status,
    0,
    "the flagged count must be computed over the filtered set, with the filter's " +
      `own bound parameters: ${res.err}`,
  );
  const got = JSON.parse(res.out.trim());

  assert.deepEqual(got.shown, ["c5", "c4"], "precondition: the page holds the two clean rows");
  assert.equal(got.total, 5, "precondition: the filter matches five documents");
  assert.equal(
    got.flagged,
    3,
    "the warning must count the three flagged rows that fall OUTSIDE the page (not 0), " +
      "and must not reach the two flagged gmail documents outside the filter (not 5)",
  );
});

/**
 * `%` and `_` in a caller's filter are literal text.
 *
 * Unescaped they are LIKE wildcards, and the values these filters receive --
 * document ids, exported filenames, email local parts -- contain `_` all the
 * time. `list({ title: "_" })` reported "4 of 4 documents" as though that were
 * a real filter.
 */
test("a % or _ in an author, title or person filter matches literally", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-list-like-escape-"));
  sandboxes.push(root);
  const res = probe(
    root,
    [
      SEED_HELPER,
      "add('u1', { title: 'a_b', author: 'ada_okafor@corp.com' });",
      "add('u2', { title: 'axb', author: 'adaxokafor@corp.com' });",
      "add('p1', { title: '100% done' });",
      "add('p2', { title: '100x done' });",
      `add('b1', { title: ${JSON.stringify("c:\\path")} });`,
      `add('b2', { title: ${JSON.stringify("c:path")} });`,
      "s.insertEntityMentionsBatch([",
      "  { entity: 'Ada_Okafor', entity_type: 'person', document_id: 'u1',",
      "    mention_date: '2026-01-01', snippet: null },",
      "  { entity: 'AdaxOkafor', entity_type: 'person', document_id: 'u2',",
      "    mention_date: '2026-01-01', snippet: null },",
      "]);",
      "console.log(JSON.stringify({",
      "  underscoreTitle: ids({ title: 'a_b' }),",
      "  percentTitle: ids({ title: '100%' }),",
      `  backslashTitle: ids({ title: ${JSON.stringify("c:\\path")} }),`,
      "  underscoreAuthor: ids({ author: 'ada_okafor' }),",
      "  underscorePerson: ids({ person: 'Ada_Okafor' }),",
      "  bareUnderscoreTotal: s.listDocuments({ title: '_' }).total,",
      "  corpus: s.listDocuments({}).total,",
      "}));",
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.err);
  const got = JSON.parse(res.out.trim());

  assert.equal(got.corpus, 6, "precondition: six documents exist");
  assert.deepEqual(
    got.underscoreTitle,
    ["u1"],
    "a literal `_` must not match the `x` in `axb` -- unescaped it is a single-character wildcard",
  );
  assert.deepEqual(
    got.percentTitle,
    ["p1"],
    "a literal `%` must match a `%` -- unescaped it matches any run of characters, so `100x done` came back too",
  );
  assert.deepEqual(
    got.backslashTitle,
    ["b1"],
    "a literal backslash must be escaped too: under ESCAPE '\\\\' an unescaped `\\\\p` matches a bare `p`, " +
      "so the filter found `c:path` and missed the document the caller asked for",
  );
  assert.deepEqual(
    got.underscoreAuthor,
    ["u1"],
    "the author filter needs the same escaping -- email local parts contain `_` routinely",
  );
  assert.deepEqual(
    got.underscorePerson,
    ["u1"],
    "so does the person filter, which runs over entity_mentions.entity",
  );
  assert.equal(
    got.bareUnderscoreTotal,
    1,
    "`list({ title: '_' })` must match only the one title containing a literal `_`, " +
      "not report `6 of 6` as though that were a real filter",
  );
});


/**
 * Pending removals exist because a Drive removal is spent the moment it is
 * read: changes.list reports it exactly once from the token it is asked
 * about, and the walk commits that token. If the delete that should follow
 * never lands, Drive will not offer it again. These tests pin the ordering
 * that makes a failed purge retryable rather than permanent.
 */
test("a recorded removal survives to be read back, and recording is idempotent", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-pending-record-"));
  sandboxes.push(root);
  const res = probe(
    root,
    [
      "s.recordPendingRemovals('google-drive', ['a', 'b']);",
      // Same ids again, as a retry would -- must collapse, not queue twice.
      "s.recordPendingRemovals('google-drive', ['a', 'b', 'c']);",
      "console.log(JSON.stringify(s.pendingRemovals('google-drive')));",
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.err);
  assert.deepEqual(
    JSON.parse(res.out.trim()),
    ["a", "b", "c"],
    "a removal re-read across a retry must collapse onto its primary key, not queue a duplicate",
  );
});

test("clearing drops only the ids applied, and leaves the rest queued", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-pending-clear-"));
  sandboxes.push(root);
  const res = probe(
    root,
    [
      "s.recordPendingRemovals('google-drive', ['a', 'b', 'c']);",
      "s.clearPendingRemovals('google-drive', ['a', 'c']);",
      "console.log(JSON.stringify(s.pendingRemovals('google-drive')));",
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.err);
  assert.deepEqual(
    JSON.parse(res.out.trim()),
    ["b"],
    "an id that was not applied must stay queued for the next run",
  );
});

test("pending removals are per source, and one source cannot clear another's", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-pending-scope-"));
  sandboxes.push(root);
  const res = probe(
    root,
    [
      "s.recordPendingRemovals('google-drive', ['shared-id']);",
      "s.recordPendingRemovals('gmail', ['shared-id']);",
      // Same id, different source. Clearing one must not clear the other.
      "s.clearPendingRemovals('gmail', ['shared-id']);",
      "console.log(JSON.stringify([",
      "  s.pendingRemovals('google-drive'),",
      "  s.pendingRemovals('gmail'),",
      "  s.pendingRemovalCounts(),",
      "]));",
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.err);
  const [drive, gmail, counts] = JSON.parse(res.out.trim()) as [string[], string[], Record<string, number>];
  assert.deepEqual(drive, ["shared-id"], "clearing gmail must not touch Drive's queue");
  assert.deepEqual(gmail, []);
  assert.deepEqual(counts, { "google-drive": 1 }, "the status count must cover only what is still queued");
});

test("recording and clearing an empty list are both no-ops", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-pending-empty-"));
  sandboxes.push(root);
  const res = probe(
    root,
    [
      "s.recordPendingRemovals('google-drive', []);",
      "s.clearPendingRemovals('google-drive', []);",
      "console.log(JSON.stringify(s.pendingRemovalCounts()));",
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.err);
  assert.deepEqual(JSON.parse(res.out.trim()), {});
});

/**
 * A document's id is DERIVED from its source id, and the derivation has
 * already changed once: `makeDocumentId` grew a hash tail after two notes
 * whose filenames differed only by a character that slugged to `-` silently
 * overwrote each other.
 *
 * That left a sharp edge. A row's identity is `UNIQUE(source_type,
 * source_id)`, but the upsert resolves on `ON CONFLICT(id)` -- different keys.
 * So the first sync after a derivation change inserts a NEW id against an
 * EXISTING source_id, collides on an index the conflict clause does not cover,
 * and the constraint failure takes the whole batch transaction down with it.
 * Measured before the fix, on the agent path:
 *
 *   UNIQUE constraint failed: documents.source_type, documents.source_id
 *
 * `pnpm sync:all` after an ordinary `git pull` is enough to reach it, and it
 * does not heal on a retry -- the next run derives the same id and fails
 * identically. These tests are what keep the re-key in place.
 */
function rekeyProbe(root: string, body: string): { status: number | null; stdout: string; stderr: string } {
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(join(root, "data", "config.json"), JSON.stringify({ timezone: "America/New_York" }));
  const script = join(root, "rekey-probe.mjs");
  writeFileSync(
    script,
    [
      `const s = await import(${JSON.stringify(import.meta.url.replace("sqlite.test.ts", "sqlite.ts"))});`,
      "s.initSchema();",
      "const db = s.getDB();",
      body,
    ].join("\n"),
  );
  const res = spawnSync(process.execPath, ["--import", "tsx", script], {
    env: { ...process.env, MEMEX_ROOT: root },
    encoding: "utf8",
    cwd: PACKAGE_DIR,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

/** Seeds one document under `oldId` plus an entity_mention hanging off it. */
const NEW = "google-chat_spaces-AAAAcd288-2026-03-12-d3372ebeb44ee1df8a8236a2";

const SEED = [
  "const SRC = 'spaces/AAAAcd288/2026-03-12';",
  "const oldId = 'google-chat_spaces-AAAAcd288-2026-03-12';",
  "db.prepare('INSERT INTO documents (id, source_type, source_id, title, synced_at, doc_date)'",
  "  + ' VALUES (?,?,?,?,?,?)').run(oldId, 'google-chat', SRC, 'Engineering',",
  "  '2026-03-12T00:00:00Z', '2026-03-12T00:00:00Z');",
  "db.prepare('INSERT INTO entity_mentions (entity, entity_type, document_id, mention_date, snippet)'",
  "  + ' VALUES (?,?,?,?,?)').run('Northwind', 'client', oldId, '2026-03-12', '...');",
  // The other three tables that carry a documents.id and declare NO foreign
  // key, so they orphan in silence rather than erroring.
  "db.prepare('INSERT INTO relationships (subject_type, subject_id, relation, object_type,'",
  "  + ' object_id, last_seen, source_doc_id) VALUES (?,?,?,?,?,?,?)')",
  "  .run('person', 'p1', 'works_with', 'person', 'p2', '2026-03-12', oldId);",
  "db.prepare('INSERT INTO daily_activity (date, node_type, node_id, title, source_type)'",
  "  + ' VALUES (?,?,?,?,?)').run('2026-03-12', 'chat', oldId, 'Engineering', 'google-chat');",
  "db.prepare('INSERT INTO unified_meetings (meeting_id, title, transcript_doc_id)'",
  "  + ' VALUES (?,?,?)').run('m1', 'Standup', oldId);",
].join("\n");

const REPORT = [
  "const docs = db.prepare('SELECT id FROM documents').all();",
  "const mentions = db.prepare('SELECT document_id FROM entity_mentions').all();",
  "process.stdout.write(JSON.stringify({ threw, docs: docs.map(d => d.id),",
  "  mentions: mentions.map(m => m.document_id),",
  "  rels: db.prepare('SELECT source_doc_id FROM relationships').all().map(r => r.source_doc_id),",
  "  activity: db.prepare('SELECT node_id FROM daily_activity').all().map(r => r.node_id),",
  "  meetings: db.prepare('SELECT transcript_doc_id FROM unified_meetings').all()",
  "    .map(r => r.transcript_doc_id),",
  "  fk: db.pragma('foreign_keys', { simple: true }) }));",
].join("\n");

test("a changed id derivation re-keys the existing row instead of aborting the batch", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-rekey-"));
  sandboxes.push(root);
  const res = rekeyProbe(
    root,
    [
      SEED,
      "const newId = oldId + '-d3372ebeb44ee1df8a8236a2';",
      "let threw = null;",
      "try {",
      "  s.commitBatchWithCursor('google-chat', [{ id: newId, source_type: 'google-chat',",
      "    source_id: SRC, title: 'Engineering', url: null, author: null,",
      "    content_hash: 'abc', doc_date: '2026-03-12T00:00:00Z', metadata: '{}' }], 'cursor-1');",
      "} catch (e) { threw = e.message; }",
      REPORT,
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout) as {
    threw: string | null;
    docs: string[];
    mentions: string[];
    rels: string[];
    activity: string[];
    meetings: string[];
    fk: number;
  };
  // Guards the guard: with foreign_keys OFF the re-key would pass trivially
  // and prove nothing about the deferral.
  assert.equal(out.fk, 1, "foreign_keys must be ON for this test to mean anything");
  assert.equal(out.threw, null, `the batch must not abort, got: ${out.threw}`);
  // One row, not two: re-keyed in place rather than inserted alongside.
  assert.deepEqual(out.docs, ["google-chat_spaces-AAAAcd288-2026-03-12-d3372ebeb44ee1df8a8236a2"]);
  // The FK child moved with its parent; an orphan here would mean the mention
  // silently stops resolving to any document.
  assert.deepEqual(out.mentions, [
    "google-chat_spaces-AAAAcd288-2026-03-12-d3372ebeb44ee1df8a8236a2",
  ]);
  // No foreign key protects these three, so a miss here is silent in
  // production: the row simply stops pointing at anything that exists.
  assert.deepEqual(out.rels, [NEW], "relationships.source_doc_id orphaned");
  assert.deepEqual(out.activity, [NEW], "daily_activity.node_id orphaned");
  assert.deepEqual(out.meetings, [NEW], "unified_meetings.transcript_doc_id orphaned");
});

test("an unchanged id derivation re-keys nothing and still upserts", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-rekey-noop-"));
  sandboxes.push(root);
  const res = rekeyProbe(
    root,
    [
      SEED,
      "let threw = null;",
      "try {",
      "  s.commitBatchWithCursor('google-chat', [{ id: oldId, source_type: 'google-chat',",
      "    source_id: SRC, title: 'Engineering renamed', url: null, author: null,",
      "    content_hash: 'def', doc_date: '2026-03-12T00:00:00Z', metadata: '{}' }], 'cursor-2');",
      "} catch (e) { threw = e.message; }",
      "const title = db.prepare('SELECT title FROM documents WHERE id = ?').get(oldId).title;",
      "process.stdout.write(JSON.stringify({ threw, title,",
      "  docs: db.prepare('SELECT id FROM documents').all().map(d => d.id),",
      "  mentions: db.prepare('SELECT document_id FROM entity_mentions').all().map(m => m.document_id) }));",
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout) as {
    threw: string | null;
    title: string;
    docs: string[];
    mentions: string[];
  };
  assert.equal(out.threw, null);
  assert.deepEqual(out.docs, ["google-chat_spaces-AAAAcd288-2026-03-12"]);
  assert.deepEqual(out.mentions, ["google-chat_spaces-AAAAcd288-2026-03-12"]);
  assert.equal(out.title, "Engineering renamed", "the ordinary upsert must still apply");
});

/**
 * `scannedDocumentIds` is what makes a post-sync a REBUILD rather than an
 * append.
 *
 * Without it the delete covers only documents that produced a mention on this
 * pass, so a document that used to match an entity and no longer does — the
 * taxonomy dropped the keyword, the alias changed, the body was re-exported
 * with a redaction — keeps its old mention row forever. Nothing ever revisits
 * it, because the only thing that would clear it is a mention it no longer
 * generates. The entity then reads as present in a document whose text does
 * not contain it, and `list`-by-person returns a document that does not
 * mention that person.
 *
 * The empty case is the sharp one: a pass that finds NO mentions at all in a
 * scanned document still has to clear that document, which is why the early
 * return tests `scannedDocumentIds` as well as `mentions`.
 */
const SEED_TWO_DOCS = [
  "for (const id of ['d1', 'd2']) {",
  "  db.prepare('INSERT INTO documents (id, source_type, source_id, title, synced_at)'",
  "    + ' VALUES (?,?,?,?,?)').run(id, 'notes', 'src-' + id, 't', '2026-03-12T00:00:00Z');",
  "  db.prepare('INSERT INTO entity_mentions (entity, entity_type, document_id, mention_date, snippet)'",
  "    + ' VALUES (?,?,?,?,?)').run('Northwind', 'client', id, '2026-03-12', 'stale');",
  "}",
].join("\n");

test("a scanned document that no longer matches loses its stale mention", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-mentions-"));
  sandboxes.push(root);
  const res = rekeyProbe(
    root,
    [
      SEED_TWO_DOCS,
      // d1 still matches; d2 was scanned and matched nothing.
      "s.insertEntityMentionsBatch([{ entity: 'Northwind', entity_type: 'client',",
      "  document_id: 'd1', mention_date: '2026-03-12', snippet: 'fresh' }], ['d1', 'd2']);",
      "const rows = db.prepare('SELECT document_id, snippet FROM entity_mentions ORDER BY document_id').all();",
      "process.stdout.write(JSON.stringify(rows));",
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.stderr);
  const rows = JSON.parse(res.stdout) as { document_id: string; snippet: string }[];
  assert.deepEqual(
    rows,
    [{ document_id: "d1", snippet: "fresh" }],
    "d2 was scanned and matched nothing, so its stale row must be gone",
  );
});

test("a scan that matches nothing at all still clears the documents it read", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-mentions-empty-"));
  sandboxes.push(root);
  const res = rekeyProbe(
    root,
    [
      SEED_TWO_DOCS,
      // No mentions whatsoever. The early return must not swallow this.
      "const n = s.insertEntityMentionsBatch([], ['d1', 'd2']);",
      "const rows = db.prepare('SELECT document_id FROM entity_mentions').all();",
      "process.stdout.write(JSON.stringify({ n, rows: rows.map(r => r.document_id) }));",
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout) as { n: number; rows: string[] };
  assert.equal(out.n, 0, "nothing was inserted");
  assert.deepEqual(out.rows, [], "but both scanned documents were cleared");
});

/**
 * Two separate claims about `getDocumentsSince`, and reverting either one
 * left the whole suite green before these existed.
 *
 * 1. It compares LOCAL DAYS, not instants. A caller handing it a full
 *    timestamp must still get that entire local day, or the 30-day activity
 *    window opens partway through its first day and everything before that
 *    clock time silently drops out.
 * 2. It keeps `idx_documents_doc_date` usable. Wrapping the column in
 *    `substr()` is the obvious way to write claim 1 and is equally correct —
 *    it just turns the rebuild into a full scan of `documents` selecting `*`
 *    on every post-sync. Correctness tests cannot see that difference, so the
 *    query plan is asserted directly.
 */
test("getDocumentsSince takes the whole local day, however the caller spells it", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-since-"));
  sandboxes.push(root);
  const res = rekeyProbe(
    root,
    [
      "const rows = [",
      "  ['a', '2026-03-11T23:59:00-05:00'],", // day before — must be excluded
      "  ['b', '2026-03-12T00:30:00-05:00'],", // same day, before the caller's clock time
      "  ['c', '2026-03-12T18:00:00-05:00'],", // same day, after it
      "  ['d', '2026-03-13T09:00:00-05:00'],", // day after
      "];",
      "for (const [id, d] of rows) {",
      "  db.prepare('INSERT INTO documents (id, source_type, source_id, title, synced_at, doc_date)'",
      "    + ' VALUES (?,?,?,?,?,?)').run(id, 'notes', 'src-' + id, 't', '2026-03-12T00:00:00Z', d);",
      "}",
      // A document with no date at all must not sneak in either.
      "db.prepare('INSERT INTO documents (id, source_type, source_id, title, synced_at, doc_date)'",
      "  + ' VALUES (?,?,?,?,?,?)').run('undated', 'notes', 'src-undated', 't', '2026-03-12T00:00:00Z', null);",
      // The caller passes a bare day today, but the contract is the local DAY,
      // so a full timestamp must behave identically.
      "const byDay = s.getDocumentsSince('2026-03-12').map(d => d.id).sort();",
      "const byStamp = s.getDocumentsSince('2026-03-12T14:00:00-05:00').map(d => d.id).sort();",
      // The REAL statement, not a copy of it pasted here: explaining a copy
      // asserted nothing about the function, and a mutation that put the
      // column back inside substr() passed this test untouched.
      "const plan = db.prepare('EXPLAIN QUERY PLAN ' + s.DOCUMENTS_SINCE_SQL).all('2026-03-12')",
      "  .map(r => r.detail).join(' | ');",
      "process.stdout.write(JSON.stringify({ byDay, byStamp, plan }));",
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout) as { byDay: string[]; byStamp: string[]; plan: string };

  assert.deepEqual(out.byDay, ["b", "c", "d"], "the bare-day form picked the wrong window");
  assert.deepEqual(
    out.byStamp,
    ["b", "c", "d"],
    "a timestamped argument dropped documents from earlier in its own local day — " +
      "the window is being read as an instant rather than a day",
  );
  // SEARCH, not SCAN, and the predicate has to appear in the plan. Matching
  // the index NAME alone is not enough and was the first version of this
  // assertion: SQLite uses the index to satisfy `ORDER BY doc_date` whichever
  // way the WHERE is written, so `SCAN documents USING INDEX
  // idx_documents_doc_date` contains that name too. Measured, both forms:
  //   sargable -> SEARCH documents USING INDEX idx_documents_doc_date (doc_date>?)
  //   wrapped  -> SCAN   documents USING INDEX idx_documents_doc_date
  // Only the first one narrows the rows read.
  assert.match(
    out.plan,
    /SEARCH documents USING INDEX idx_documents_doc_date \(doc_date>\?\)/,
    `doc_date is not being used to NARROW the read — the index may still be ` +
      `ordering the output while every row is scanned, which is a full pass over ` +
      `documents selecting * on every post-sync. Plan was: ${out.plan}`,
  );
});

/**
 * The export the re-key leaves behind.
 *
 * A document's exported markdown is named for its id: `qmd-store/<source>/
 * <id>.md`. Re-keying the ROW does not rename the FILE, so the old file is
 * still on disk under the old id -- and QMD indexes the collection DIRECTORY,
 * not SQLite (`store.update()` walks `files`). An exported `.md` with no row
 * behind it stays indexed and keeps returning its full body from searches.
 *
 * Nothing else collects it either. `purge` unlinks by the id it finds in
 * `documents`, which is now the NEW one; `reap` would find it, but reap is a
 * hand-run command with a dry run by default. So without this the corpus
 * grows a permanently searchable duplicate of every re-keyed document, and
 * the search layer has no way to tell which of the two is current.
 *
 * The unlink is deliberately OUTSIDE the transaction, after the commit. On
 * the inside, a rollback would leave the row at its old id with no file -- and
 * `base.ts` skips a document whose content hash is unchanged, so nothing
 * would ever re-export it. A stale file is recoverable; a missing one is not.
 */
test("re-keying a document unlinks the markdown left under its old id", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-rekey-export-"));
  sandboxes.push(root);
  const storeDir = join(root, "data", "qmd-store", "google-chat");
  mkdirSync(storeDir, { recursive: true });
  const oldExport = join(storeDir, "google-chat_spaces-AAAAcd288-2026-03-12.md");
  const newExport = join(storeDir, `${NEW}.md`);
  writeFileSync(oldExport, "---\ntitle: Engineering\n---\n\nbody\n");
  writeFileSync(newExport, "---\ntitle: Engineering\n---\n\nbody\n");

  const res = rekeyProbe(
    root,
    [
      SEED,
      "const newId = oldId + '-d3372ebeb44ee1df8a8236a2';",
      "let threw = null;",
      "try {",
      "  s.commitBatchWithCursor('google-chat', [{ id: newId, source_type: 'google-chat',",
      "    source_id: SRC, title: 'Engineering', url: null, author: null,",
      "    content_hash: 'abc', doc_date: '2026-03-12T00:00:00Z', metadata: '{}' }], 'cursor-1');",
      "} catch (e) { threw = e.message; }",
      REPORT,
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout) as { threw: string | null; docs: string[] };
  assert.equal(out.threw, null, `the batch must not abort, got: ${out.threw}`);
  assert.deepEqual(out.docs, [NEW], "precondition: the row really was re-keyed");

  assert.equal(
    existsSync(oldExport),
    false,
    "the markdown under the old id must go: QMD indexes the directory, so leaving it " +
      "behind keeps a full-text duplicate searchable forever with no row to retire it",
  );
  assert.equal(existsSync(newExport), true, "and the current document's export must survive");
});

/** The other direction: no re-key, no unlink. */
test("an upsert that re-keys nothing leaves the exported markdown alone", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-rekey-export-noop-"));
  sandboxes.push(root);
  const storeDir = join(root, "data", "qmd-store", "google-chat");
  mkdirSync(storeDir, { recursive: true });
  const sameExport = join(storeDir, "google-chat_spaces-AAAAcd288-2026-03-12.md");
  writeFileSync(sameExport, "---\ntitle: Engineering\n---\n\nbody\n");

  const res = rekeyProbe(
    root,
    [
      SEED,
      "let threw = null;",
      "try {",
      "  s.commitBatchWithCursor('google-chat', [{ id: oldId, source_type: 'google-chat',",
      "    source_id: SRC, title: 'Engineering renamed', url: null, author: null,",
      "    content_hash: 'def', doc_date: '2026-03-12T00:00:00Z', metadata: '{}' }], 'cursor-2');",
      "} catch (e) { threw = e.message; }",
      REPORT,
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout) as { threw: string | null; docs: string[] };
  assert.equal(out.threw, null, `the batch must not abort, got: ${out.threw}`);
  assert.deepEqual(out.docs, ["google-chat_spaces-AAAAcd288-2026-03-12"]);

  assert.equal(
    existsSync(sameExport),
    true,
    "an ordinary content update must not delete the document's own export -- unlinking " +
      "unconditionally would blank the corpus one re-synced document at a time",
  );
});

/**
 * The orphan unlink has to survive another document TAKING the id it frees.
 *
 * `rekeyStaleIds` moves A off `oldId` and records `oldId` as an orphan to
 * unlink. If the same batch also carries a document B whose NEWLY derived id
 * is exactly `oldId`, B inserts into the slot A just vacated -- no UNIQUE
 * violation, because A is no longer there -- and `base.ts` writes B's markdown
 * to the very path the orphan list is about to delete.
 *
 * This is reachable on the upgrade this release ships, not in theory. Adding
 * `slug === sourceId` to `makeDocumentId` gives every substituted source id a
 * hash tail, and salting `contentHash` with EXPORT_VERSION means nothing is
 * skipped as unchanged on the first run after. Two notes whose paths used to
 * collapse onto one id -- `2026/q1.md` and `2026-q1.md` -- are exactly this
 * shape: the one with a row re-keys away, the one without takes its place.
 *
 * The failure is silent and permanent. B keeps a row with a stored
 * content_hash, so `base.ts` skips it as unchanged for ever; QMD indexes the
 * directory, so B vanishes from search; and `reap` deletes files with no row,
 * which is the opposite problem. On `notes`, the one source that cannot be
 * re-fetched, that is the user's own writing gone.
 */
test("an orphan whose id another document took in the same batch is not unlinked", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-rekey-reuse-"));
  sandboxes.push(root);

  const OLD = "notes_2026-q1.md";
  const MOVED = `${OLD}-68465f43e767a90be5f598c7`;
  const dir = join(root, "data", "qmd-store", "notes");
  mkdirSync(dir, { recursive: true });
  // One path, two owners over time: A's export before the batch, B's after.
  writeFileSync(join(dir, `${OLD}.md`), "# B, the note that took the id\n");
  writeFileSync(join(dir, `${MOVED}.md`), "# A, the note that moved\n");

  const res = rekeyProbe(
    root,
    [
      "db.prepare('INSERT INTO documents (id, source_type, source_id, title, synced_at, doc_date)'",
      "  + ' VALUES (?,?,?,?,?,?)').run('notes_2026-q1.md', 'notes', '2026/q1.md', 'Q1',",
      "  '2026-03-12T00:00:00Z', '2026-03-12T00:00:00Z');",
      "let threw = null;",
      "try {",
      "  s.commitBatchWithCursor('notes', [",
      "    { id: 'notes_2026-q1.md-68465f43e767a90be5f598c7', source_type: 'notes',",
      "      source_id: '2026/q1.md', title: 'Q1', url: null, author: null,",
      "      content_hash: 'aaa', doc_date: '2026-03-12T00:00:00Z', metadata: '{}' },",
      "    { id: 'notes_2026-q1.md', source_type: 'notes',",
      "      source_id: '2026-q1.md', title: 'Q1 flat', url: null, author: null,",
      "      content_hash: 'bbb', doc_date: '2026-03-12T00:00:00Z', metadata: '{}' },",
      "  ], 'cursor-1');",
      "} catch (e) { threw = e.message; }",
      REPORT,
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout) as { threw: string | null; docs: string[] };
  assert.equal(out.threw, null, `the batch must not abort, got: ${out.threw}`);
  assert.equal(out.docs.length, 2, "both notes must end up with rows");

  assert.equal(
    existsSync(join(dir, `${MOVED}.md`)),
    true,
    "the re-keyed document keeps the export written under its new id",
  );
  assert.equal(
    existsSync(join(dir, `${OLD}.md`)),
    true,
    "the freed id now belongs to a LIVE document, so its markdown must survive -- " +
      "deleting it leaves a row with a content_hash and no file, which base.ts skips " +
      "as unchanged for ever and QMD stops returning",
  );
});
