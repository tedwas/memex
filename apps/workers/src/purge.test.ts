import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The probe children run `--import tsx`, and tsx only resolves from this
// package. Inheriting the developer's cwd meant running the suite from the
// repo root died with "Cannot find package 'tsx'" — naming nothing useful.
const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
import { ensureSharedIsBuilt } from "./testing/shared-build.js";

/**
 * The refusal is the last thing between a config a reasonable person writes
 * and `DELETE FROM documents`. It had no test at all: replacing the condition
 * with `if (false)` left the whole suite green.
 *
 * Each case runs in its own PROCESS. PROJECT_ROOT is resolved when
 * @memex/shared loads and getConfig() caches, so a cache-busting query on
 * ./purge.js still reads the first sandbox's config — which silently made
 * every case here test the same one.
 */
// These reach @memex/shared, which resolves to dist — so a direct
// `node --test` run would test the last build, not this edit.
ensureSharedIsBuilt();

const sandboxes: string[] = [];
after(() => {
  for (const s of sandboxes) rmSync(s, { recursive: true, force: true });
});

type Run = { out: string; threw: string | null; remaining: number; files: number };

function purgeWith(
  // A raw string writes config.json verbatim, so a case can hand the parser
  // something it cannot read.
  config: Record<string, unknown> | string,
  commit: boolean,
  docs = 1,
): Run {
  const root = mkdtempSync(join(tmpdir(), "memex-purge-test-"));
  sandboxes.push(root);
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(
    join(root, "data", "config.json"),
    typeof config === "string" ? config : JSON.stringify(config),
  );

  const purgeUrl = import.meta.url.replace("purge.test.ts", "purge.ts");
  // Resolved HERE, not in the child: the probe lives in the sandbox, and a
  // bare specifier there resolves against /tmp, where no node_modules exists.
  const sharedUrl = import.meta.resolve("@memex/shared/server");
  const script = join(root, "probe.mjs");
  // Four years old: inside a 5-year global window, outside a 3-year one.
  const year = new Date().getUTCFullYear() - 4;
  writeFileSync(
    script,
    [
      `const shared = await import(${JSON.stringify(sharedUrl)});`,
      "shared.initSchema();",
      // One transaction, not 17,000 — better-sqlite3 fsyncs per statement
      // otherwise, which took this file from 3s to 50s.
      "shared.getDB().transaction(() => {",
      `  for (let i = 0; i < ${docs}; i++) {`,
      "    shared.upsertDocument({",
      '      id: "d" + i, source_type: "google-drive", source_id: "f" + i,',
      '      title: "A report from four years ago", url: null, author: null,',
      `      content_hash: "h", doc_date: "${year}-06-15T12:00:00-04:00", metadata: null,`,
      "    });",
      "  }",
      "})();",
      // The exported markdown too, or `removeExportedDocument` has nothing to
      // unlink and deleting that whole step passes the suite.
      "const { mkdirSync, writeFileSync, existsSync } = await import('node:fs');",
      "const { join } = await import('node:path');",
      `const dir = join(${JSON.stringify(root)}, "data", "qmd-store", "google-drive");`,
      "mkdirSync(dir, { recursive: true });",
      // Only for the small cases. The bind-limit case needs 17,000 ROWS, not
      // 17,000 files on disk, and writing them was most of its runtime.
      `const withFiles = ${docs} <= 100;`,
      `if (withFiles) for (let i = 0; i < ${docs}; i++) writeFileSync(join(dir, "d" + i + ".md"), "x");`,
      "const lines = [];",
      "console.log = (...a) => void lines.push(a.join(' '));",
      "console.warn = (...a) => void lines.push(a.join(' '));",
      `const { purge } = await import(${JSON.stringify(purgeUrl)});`,
      "let threw = null;",
      `try { await purge({ dryRun: ${commit ? "false" : "true"} }); }`,
      "catch (e) { threw = e instanceof Error ? e.message : String(e); }",
      "const n = shared.getDB().prepare('SELECT COUNT(*) AS n FROM documents').get().n;",
      `let files = 0; if (withFiles) for (let i = 0; i < ${docs}; i++) if (existsSync(join(dir, "d" + i + ".md"))) files++;`,
      "process.stderr.write('RESULT:' + JSON.stringify({ out: lines.join('\\n'), threw, remaining: n, files }));",
    ].join("\n"),
  );

  const res = spawnSync(process.execPath, ["--import", "tsx", script], {
    env: { ...process.env, MEMEX_ROOT: root },
    encoding: "utf8",
    cwd: PACKAGE_DIR,
  });
  const marker = res.stderr.lastIndexOf("RESULT:");
  assert.ok(marker >= 0, `child failed: ${res.stderr}${res.stdout}`);
  return JSON.parse(res.stderr.slice(marker + 7)) as Run;
}

const BASE = { timezone: "America/New_York", retentionExemptSources: ["notes"] };
const INHERITED = { ...BASE, retentionYears: 5, retentionYearsBySource: {} };
// The config `pnpm bootstrap` actually produces, read from the shipped
// example rather than retyped — the fixture above tested a state no installed
// machine was in, because the example used to ship `google-drive: 3` and
// setup copied it verbatim, which marked the source "explicit" and switched
// the refusal off on every wizard-installed machine.
const EXAMPLE = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "data", "config.example.json"), "utf8"),
) as Record<string, unknown>;
const AS_SHIPPED = { ...EXAMPLE, ...BASE, retentionYears: 5 };
const DELIBERATE = { ...BASE, retentionYears: 5, retentionYearsBySource: { "google-drive": 3 } };
const ORDINARY = { ...BASE, retentionYears: 2, retentionYearsBySource: {} };

test("--commit is REFUSED when a source inherited a narrower window", () => {
  // The config a reasonable person writes: widen retention to 5 years, leave
  // the per-source map alone. The built-in google-drive: 3 is merged back in,
  // and without the refusal this purge hard-deletes years 3-5 of Drive.
  const run = purgeWith(INHERITED, true);

  assert.match(run.threw ?? "", /refusing to purge/, `expected a refusal, got: ${run.out}`);
  assert.equal(run.remaining, 1, "the document must still be there");
});

test("a narrow window the user WROTE is not refused", () => {
  // Naming the source in config.json is asking for it. Refusing here would
  // leave someone with a deliberate 3-year Drive window unable to purge.
  const run = purgeWith(DELIBERATE, false);

  assert.equal(run.threw, null, run.out);
  assert.ok(!run.out.includes("REFUSED"), `should not threaten a refusal:\n${run.out}`);
  assert.ok(run.out.includes("Re-run with --commit"), run.out);
  // A dry run DELETES NOTHING. This test used to assert only on `threw` and
  // on output strings, so the `return` guarding the dry-run block could be
  // deleted and this case printed "Re-run with --commit", deleted the
  // document, and still passed.
  assert.equal(run.remaining, 1, `a dry run must not delete:\n${run.out}`);
  assert.equal(run.files, 1, `a dry run must not unlink the markdown:\n${run.out}`);
});

test("the dry run says up front that --commit will be refused", () => {
  // Printing "Re-run with --commit to actually purge" and then throwing on
  // that exact command is worse than not warning at all.
  const run = purgeWith(INHERITED, false);

  assert.ok(run.out.includes("REFUSED"), `the dry run must say so:\n${run.out}`);
  assert.ok(run.out.includes("google-drive"), run.out);
  // Warn, and then stop. Without the dry-run `return` this config falls into
  // the narrower-than-global refusal and THROWS, which is not what a dry run
  // promises either.
  assert.equal(run.threw, null, `a dry run must not throw:\n${run.out}`);
  assert.equal(run.remaining, 1, `a dry run must not delete:\n${run.out}`);
  assert.equal(run.files, 1, `a dry run must not unlink the markdown:\n${run.out}`);
});

test("an ordinary config is not refused and still finds the old document", () => {
  const run = purgeWith(ORDINARY, false);

  assert.equal(run.threw, null, run.out);
  assert.ok(!run.out.includes("REFUSED"), run.out);
  assert.ok(run.out.includes("DRY RUN"), run.out);
  // "DRY RUN — nothing deleted" has to be true, not just printed.
  assert.equal(run.remaining, 1, `a dry run must not delete:\n${run.out}`);
  assert.equal(run.files, 1, `a dry run must not unlink the markdown:\n${run.out}`);
});

// --- the delete path itself -------------------------------------------------

test("--commit on an ordinary config actually deletes the rows", () => {
  // Every case above stops before `DELETE FROM documents`: three are dry runs
  // and the fourth is the refusal. So the thing purge exists to do had no
  // test at all — `deleteAll` could have been a no-op and the suite stayed
  // green.
  const run = purgeWith(ORDINARY, true);

  assert.equal(run.threw, null, run.out);
  assert.equal(run.remaining, 0, `the row should be gone:\n${run.out}`);
  assert.equal(run.files, 0, "the exported markdown must be unlinked too");
  assert.ok(run.out.includes("deleted 1 documents"), run.out);
});

test("--commit deletes past the SQLite bind limit", () => {
  // Measured, not assumed: this build of better-sqlite3 refuses at 32767
  // binds. The unified_meetings statement binds the id list TWICE, so the
  // real ceiling for one statement is 16383 documents — which a two-year
  // Gmail purge clears easily. Unchunked, this throws "too many SQL
  // variables" after the markdown files are already unlinked and QMD has
  // already dropped the vectors, leaving the rows behind with nothing on
  // disk behind them.
  const run = purgeWith(ORDINARY, true, 17000);

  assert.equal(run.threw, null, run.out);
  assert.equal(run.remaining, 0, `all 17000 should be gone:\n${run.out}`);
  assert.ok(run.out.includes("deleted 17000 documents"), run.out);
});

test("the shipped example config does not switch the refusal off", () => {
  // Blocker: `explicitRetentionSources` is the keys of retentionYearsBySource,
  // and the example used to ship `{"google-drive": 3}`. Setup copied it
  // verbatim, so `isNarrowerThanGlobal` read the TEMPLATE's opinion as the
  // user's and never warned. Widen retentionYears to 5 on such a machine and
  // `purge --commit` hard-deleted every Drive document aged 3-5, silently.
  const run = purgeWith(AS_SHIPPED, true);

  assert.match(run.threw ?? "", /refusing to purge/, `expected a refusal, got: ${run.out}`);
  assert.equal(run.remaining, 1, "the document must still be there");
});

// --- the pinned guarantee ---------------------------------------------------
// "Pin anything that must survive regardless of age" is the loudest promise in
// the design, and it had NO test: both `pinned = 0` clauses in purge.ts could
// be deleted and this whole suite stayed green. It is also the promise with no
// recovery -- `pinned` is hand-curated and has no upstream source, so a purge
// that ignores it destroys something a re-sync cannot rebuild. Covers both
// paths that delete: the age sweep and the Drive revocation cascade.

type PinRun = { survivors: string[]; files: string[] };

function purgePinned(): PinRun {
  const root = mkdtempSync(join(tmpdir(), "memex-purge-pin-"));
  sandboxes.push(root);
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(
    join(root, "data", "config.json"),
    JSON.stringify({ ...BASE, retentionYears: 2, retentionYearsBySource: {} }),
  );

  const purgeUrl = import.meta.url.replace("purge.test.ts", "purge.ts");
  const sharedUrl = import.meta.resolve("@memex/shared/server");
  const script = join(root, "probe.mjs");
  const old = `${new Date().getUTCFullYear() - 4}-06-15T12:00:00-04:00`;
  const recent = new Date().toISOString();

  writeFileSync(
    script,
    [
      `const shared = await import(${JSON.stringify(sharedUrl)});`,
      "shared.initSchema();",
      // Four rows across both delete paths and both pin states.
      "const rows = [",
      `  ['aged_pinned',   'gmail',        'g1', ${JSON.stringify(old)},    1],`,
      `  ['aged_unpinned', 'gmail',        'g2', ${JSON.stringify(old)},    0],`,
      `  ['revk_pinned',   'google-drive', 'f1', ${JSON.stringify(recent)}, 1],`,
      `  ['revk_unpinned', 'google-drive', 'f2', ${JSON.stringify(recent)}, 0],`,
      "];",
      "shared.getDB().transaction(() => {",
      "  for (const [id, st, sid, date] of rows) {",
      "    shared.upsertDocument({",
      "      id, source_type: st, source_id: sid, title: 'doc ' + id,",
      "      url: null, author: null, content_hash: 'h', doc_date: date, metadata: null,",
      "    });",
      "  }",
      "})();",
      // Pin AFTER upsert: UPSERT_DOCUMENT_SQL deliberately does not touch
      // `pinned` on conflict, which is what lets a pin survive a re-sync.
      "const pin = shared.getDB().prepare('UPDATE documents SET pinned = 1 WHERE id = ?');",
      "for (const [id, , , , p] of rows) if (p) pin.run(id);",
      "const { mkdirSync, writeFileSync, existsSync } = await import('node:fs');",
      "const { join } = await import('node:path');",
      "for (const [id, st] of rows) {",
      `  const dir = join(${JSON.stringify(root)}, 'data', 'qmd-store', st);`,
      "  mkdirSync(dir, { recursive: true });",
      "  writeFileSync(join(dir, id + '.md'), 'x');",
      "}",
      "console.log = () => {}; console.warn = () => {};",
      `const { purge } = await import(${JSON.stringify(purgeUrl)});`,
      // --commit, and the revocation cascade naming BOTH Drive files. Nothing
      // here is a dry run: this asserts what survives a real delete.
      "let threw = null;",
      "try { await purge({ dryRun: false, removedDriveIds: ['f1', 'f2'] }); }",
      "catch (e) { threw = e instanceof Error ? e.message : String(e); }",
      "const survivors = shared.getDB()",
      "  .prepare('SELECT id FROM documents ORDER BY id').all().map((r) => r.id);",
      "const files = [];",
      "for (const [id, st] of rows) {",
      `  const dir = join(${JSON.stringify(root)}, 'data', 'qmd-store', st);`,
      "  if (existsSync(join(dir, id + '.md'))) files.push(id);",
      "}",
      "process.stderr.write('RESULT:' + JSON.stringify({ survivors, files, threw }));",
    ].join("\n"),
  );

  const res = spawnSync(process.execPath, ["--import", "tsx", script], {
    env: { ...process.env, MEMEX_ROOT: root },
    encoding: "utf8",
    cwd: PACKAGE_DIR,
  });
  const marker = res.stderr.lastIndexOf("RESULT:");
  assert.ok(marker >= 0, `child failed: ${res.stderr}${res.stdout}`);
  const parsed = JSON.parse(res.stderr.slice(marker + 7)) as PinRun & { threw: string | null };
  assert.equal(parsed.threw, null, `purge threw: ${parsed.threw}`);
  return parsed;
}

test("a pinned document survives both the age sweep and the revocation cascade", () => {
  const { survivors } = purgePinned();
  assert.deepEqual(
    survivors,
    ["aged_pinned", "revk_pinned"],
    "exactly the pinned rows must remain: the unpinned ones were due for deletion",
  );
});

test("a pinned document's exported markdown is not unlinked", () => {
  // The row surviving is not enough. purge unlinks the markdown BEFORE it
  // deletes rows, so a pin honoured in SQL but not in the file sweep would
  // leave a row whose document can never be read again.
  const { files } = purgePinned();
  assert.deepEqual(files.sort(), ["aged_pinned", "revk_pinned"]);
});

// --- an unreadable config must not become a licence to delete ----------------

/**
 * getConfig() falls back to DEFAULTS when config.json will not parse. That is
 * fine for reads and catastrophic for deletes: a user who widened
 * retentionYears to 10 and then left a trailing comma would silently get the
 * built-in 2, and `purge --commit` would delete eight years of corpus AND the
 * exported markdown, which is the only local copy of every document body.
 * isNarrowerThanGlobal cannot catch it, because after the fallback nothing
 * looks narrower.
 */
const BROKEN = '{\n  "timezone": "America/New_York",\n  "retentionYears": 10,\n}';

test("a commit purge refuses outright when config.json will not parse", () => {
  const r = purgeWith(BROKEN, true);
  assert.match(String(r.threw), /refusing to purge/i);
  assert.match(String(r.threw), /not valid JSON/i);
  assert.equal(r.remaining, 1, "the document must still be there");
  assert.equal(r.files, 1, "the exported markdown must still be there");
});

test("a dry run on an unparseable config is still allowed", () => {
  // It deletes nothing, and seeing the horizons is useful while fixing the file.
  const r = purgeWith(BROKEN, false);
  assert.equal(r.threw, null);
  assert.equal(r.remaining, 1);
});

test("a valid config still purges, so the refusal is not blanket", () => {
  const r = purgeWith({ ...BASE, retentionYears: 2, retentionYearsBySource: {} }, true);
  assert.equal(r.threw, null);
  assert.equal(r.remaining, 0);
});

// --- the retention window itself --------------------------------------------
//
// Every fixture above is four years old, so it is outside EVERY configured
// window. That makes the whole suite blind to the date: replacing the age
// sweep's `doc_date < horizon` with `OR 1=1` deletes the entire unpinned
// corpus and nothing here notices. The window is the only thing deciding
// which documents get irreversibly deleted, and these three cases are the
// ones production actually has to get right -- in-window mail survives,
// Drive's wider window is honoured, and an exempt source is never swept.

type Doc = {
  id: string;
  source: string;
  /** Drive's revocation cascade matches source_id, not id. */
  sourceId?: string;
  /**
   * Age in days. A case using this sits months away from its boundary on
   * purpose: doc_date is compared as a LOCAL date against a horizon converted
   * to the configured zone, so a fixture a day either side of the line would
   * pass or fail on the timezone rather than on the behaviour under test.
   *
   * Use `onHorizonDay` instead for a case where the boundary IS the thing
   * under test.
   */
  daysOld?: number;
  /**
   * Whole days from this source's own horizon, as LOCAL calendar days in the
   * configured zone: -1 is the day before the horizon, 0 the horizon day
   * itself, +1 the day after. Computed inside the probe, because the horizon
   * is `now - years * 365.25 days` and the parent process cannot know which
   * local day that lands on at the instant the child runs.
   */
  onHorizonDay?: number;
  /**
   * Time of day on that local day. "noon" keeps the UTC and local dates the
   * same; "late" is 21:00/22:00 US/Eastern, which is already the NEXT day in
   * UTC -- the case that tells a local-date comparison from a UTC one.
   *
   * "earliest" is 00:00:01/01:00:01 US/Eastern, the very start of that local
   * day. It exists because "noon" and "late" only discriminate for SOME
   * horizon times-of-day: the horizon is `now - years x 365.25 days`, so its
   * UTC clock tracks the wall clock of the run, and reverting the date-prefix
   * comparison to a raw string compare was INVISIBLE to both of them between
   * 17:00 and 23:59 UTC -- i.e. the entire US working day, which is when CI
   * would run. A document at the start of the horizon local day is spared by
   * the correct comparison (its local date IS the horizon date) and deleted by
   * the string compare (its ISO sorts below the horizon instant) for every
   * horizon time except a one-second window, so it discriminates whenever the
   * suite happens to run. 05:00:01Z is 00:00:01 EST / 01:00:01 EDT, so it is
   * on the right local day either way and never inside the 02:00 DST hour.
   */
  hour?: "noon" | "late" | "earliest";
  /**
   * Pin the document AFTER the upsert, the way `pnpm sync restore-pinned`
   * does. UPSERT_DOCUMENT_SQL deliberately leaves `pinned` alone on conflict,
   * which is what lets a pin survive a re-sync.
   */
  pinned?: boolean;
};

type CorpusRun = {
  out: string;
  threws: (string | null)[];
  survivors: string[];
  files: string[];
  /** doc_date as the probe wrote it, per id. Boundary cases assert on this. */
  dates: Record<string, string>;
  /** Each source's horizon, as the local calendar day the sweep compares to. */
  horizonDays: Record<string, string>;
  /** What each purge call RETURNED, in call order; null where it threw. */
  results: ({ pinnedRevokedSpared: number } | null)[];
};

const SHARED_URL = import.meta.resolve("@memex/shared/server");
const PURGE_URL = import.meta.url.replace("purge.test.ts", "purge.ts");

/** A fresh MEMEX_ROOT with just data/config.json in it. */
function sandbox(config: Record<string, unknown> | string, prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  sandboxes.push(root);
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(
    join(root, "data", "config.json"),
    typeof config === "string" ? config : JSON.stringify(config),
  );
  return root;
}

/** Run a probe in its own process and return its RESULT payload. */
function runProbe(root: string, body: string[]): string {
  const script = join(root, "probe.mjs");
  writeFileSync(script, body.join("\n"));
  const res = spawnSync(process.execPath, ["--import", "tsx", script], {
    env: { ...process.env, MEMEX_ROOT: root },
    encoding: "utf8",
    cwd: PACKAGE_DIR,
  });
  const marker = res.stderr.lastIndexOf("RESULT:");
  assert.ok(marker >= 0, `child failed: ${res.stderr}${res.stdout}`);
  return res.stderr.slice(marker + 7);
}

/**
 * Seed an arbitrary corpus, run purge one or more times, and report what is
 * left in SQLite AND on disk.
 *
 * Both halves matter: purge unlinks the exported markdown before it touches a
 * row, and that markdown is the only local copy of a document body. A window
 * honoured in SQL but not in the file sweep leaves a row nobody can read.
 */
function purgeCorpus(
  config: Record<string, unknown> | string,
  docs: Doc[],
  calls: Record<string, unknown> | Record<string, unknown>[],
): CorpusRun {
  const root = sandbox(config, "memex-purge-window-");
  const payload = runProbe(root, [
    `const shared = await import(${JSON.stringify(SHARED_URL)});`,
    "shared.initSchema();",
    `const docs = ${JSON.stringify(docs)};`,
    "const ZONE = shared.getConfig().timezone;",
    // Whole CALENDAR days, not +/- 86400000ms: an instant arithmetic step
    // across a DST change lands an hour either side of local midnight and
    // silently names the wrong day, which is the exact class of bug these
    // fixtures exist to catch.
    "const dayPlus = (day, n) => { const d = new Date(day + 'T00:00:00Z');",
    "  d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };",
    // The horizon as the sweep sees it: the same arithmetic purge.ts uses,
    // reduced to a local calendar day. Computed in the CHILD because it moves
    // with Date.now().
    "const horizonDays = {};",
    "for (const d of docs) {",
    "  if (horizonDays[d.source] !== undefined) continue;",
    "  const years = shared.retentionYearsFor(d.source);",
    "  horizonDays[d.source] = years === null",
    "    ? null : shared.toZonedDate(shared.floorFromYears(years).floor, ZONE);",
    "}",
    // doc_date in PRODUCTION shape: toZone() output, carrying the zone offset,
    // because that is what base.ts writes and what substr(doc_date,1,10) is
    // read as. 17:00Z is 12:00/13:00 local and 02:00Z is 21:00/22:00 local the
    // day before -- neither can fall in a DST transition hour (02:00 local).
    "const docDate = (d) => {",
    "  if (d.onHorizonDay === undefined) {",
    "    return new Date(Date.now() - d.daysOld * 86400000).toISOString();",
    "  }",
    "  const day = dayPlus(horizonDays[d.source], d.onHorizonDay);",
    "  if (d.hour === 'late') return shared.toZone(dayPlus(day, 1) + 'T02:00:00Z', ZONE);",
    "  if (d.hour === 'earliest') return shared.toZone(day + 'T05:00:01Z', ZONE);",
    "  return shared.toZone(day + 'T17:00:00Z', ZONE);",
    "};",
    "const dates = {};",
    "for (const d of docs) dates[d.id] = docDate(d);",
    "shared.getDB().transaction(() => {",
    "  for (const d of docs) shared.upsertDocument({",
    "    id: d.id, source_type: d.source, source_id: d.sourceId ?? d.id,",
    "    title: 'doc ' + d.id, url: null, author: null, content_hash: 'h',",
    "    doc_date: dates[d.id],",
    "    metadata: null,",
    "  });",
    "})();",
    "const pin = shared.getDB().prepare('UPDATE documents SET pinned = 1 WHERE id = ?');",
    "for (const d of docs) if (d.pinned) pin.run(d.id);",
    "const { mkdirSync, writeFileSync, existsSync } = await import('node:fs');",
    "const { join } = await import('node:path');",
    `const store = join(${JSON.stringify(root)}, 'data', 'qmd-store');`,
    "for (const d of docs) {",
    "  mkdirSync(join(store, d.source), { recursive: true });",
    "  writeFileSync(join(store, d.source, d.id + '.md'), 'x');",
    "}",
    "const lines = [];",
    "console.log = (...a) => void lines.push(a.join(' '));",
    "console.warn = (...a) => void lines.push(a.join(' '));",
    `const { purge } = await import(${JSON.stringify(PURGE_URL)});`,
    "const threws = [];",
    "const results = [];",
    `for (const o of ${JSON.stringify(Array.isArray(calls) ? calls : [calls])}) {`,
    "  try { results.push(await purge(o)); threws.push(null); }",
    "  catch (e) { results.push(null); threws.push(e instanceof Error ? e.message : String(e)); }",
    "}",
    "const survivors = shared.getDB()",
    "  .prepare('SELECT id FROM documents ORDER BY id').all().map((r) => r.id);",
    "const files = [];",
    "for (const d of docs) if (existsSync(join(store, d.source, d.id + '.md'))) files.push(d.id);",
    "files.sort();",
    "process.stderr.write('RESULT:' + JSON.stringify({ out: lines.join('\\n'), threws, survivors, files, dates, horizonDays, results }));",
  ]);
  return JSON.parse(payload) as CorpusRun;
}

test("the age sweep spares a document INSIDE the retention window", () => {
  // The property every other fixture in this file is blind to. With a
  // two-year window, mail from last month is not expired -- and purge has to
  // consult doc_date to know that. `AND substr(doc_date, 1, 10) < ?` is the
  // whole of that check; widen it by one `OR` and --commit deletes every
  // unpinned document in the corpus, irreversibly, with the run log still
  // reading as an ordinary purge.
  const run = purgeCorpus(ORDINARY, [
    { id: "recent", source: "gmail", daysOld: 30 },
    { id: "expired", source: "gmail", daysOld: 4 * 365 },
  ], { dryRun: false });

  assert.equal(run.threws[0], null, run.out);
  assert.deepEqual(run.survivors, ["recent"], `only the expired document may go:\n${run.out}`);
  assert.deepEqual(run.files, ["recent"], "the in-window markdown must still be on disk");
});

test("Drive keeps its WIDER window: a 30-month-old Drive document survives", () => {
  // retentionYears is 2, google-drive inherits the built-in 3. A Drive
  // document aged between the two is the only thing that can tell those
  // apart. Collapse the per-source horizon onto the global one and the whole
  // suite stays green while --commit silently deletes Drive's third year --
  // the exact loss `isNarrowerThanGlobal` exists to refuse, arriving through
  // the horizon instead of through the config.
  const run = purgeCorpus(ORDINARY, [
    { id: "drive30mo", source: "google-drive", daysOld: 912 },
    { id: "mail30mo", source: "gmail", daysOld: 912 },
  ], { dryRun: false });

  assert.equal(run.threws[0], null, run.out);
  assert.deepEqual(
    run.survivors,
    ["drive30mo"],
    `Drive's 3-year window must spare it while gmail's 2-year window does not:\n${run.out}`,
  );
  assert.deepEqual(run.files, ["drive30mo"]);
  // The per-source horizon is what did it, not a global one that happened to
  // be wide enough.
  assert.ok(run.out.includes("google-drive"), run.out);
});

test("an EXEMPT source is never swept, however old the document", () => {
  // data/notes is the one source that cannot be re-fetched from Google, and
  // retentionExemptSources is the only thing standing between a ten-year-old
  // note and `DELETE FROM documents`. retentionHorizon() returns null for an
  // exempt source and the sweep skips it; return any date instead and the
  // notes go, with no upstream to restore them from.
  const run = purgeCorpus(ORDINARY, [
    { id: "ancient-note", source: "notes", daysOld: 10 * 365 },
    { id: "ancient-mail", source: "gmail", daysOld: 10 * 365 },
  ], { dryRun: false });

  assert.equal(run.threws[0], null, run.out);
  assert.deepEqual(
    run.survivors,
    ["ancient-note"],
    `an exempt source has no horizon at all:\n${run.out}`,
  );
  assert.deepEqual(run.files, ["ancient-note"], "the note's markdown is the only copy of it");
  // No horizon printed for it, because it does not have one.
  assert.ok(!run.out.includes("notes              horizon"), run.out);
});

// --- the day boundary itself ------------------------------------------------
//
// The two cases above sit months from their horizons on purpose, which leaves
// the LINE untested: shift the horizon by a day in either direction and every
// fixture in this file still falls on the same side of it. One day early is
// the irreversible direction -- the SQLite row AND the exported markdown go,
// and that markdown is the only local copy of the document body.
//
// What the sweep compares is `substr(doc_date, 1, 10) < toZonedDate(horizon)`:
// doc_date is a toZone() timestamp carrying the configured zone's offset, so
// its first ten characters are a LOCAL calendar day, and the horizon is
// reduced to a local calendar day as well. Strictly less than: the horizon day
// is INSIDE the window.

/** Whole days from `a` to `b`, both bare YYYY-MM-DD. */
const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** The local day the probe put `id` on, and the UTC day the same instant is. */
function days(run: CorpusRun, id: string): { local: string; utc: string } {
  const date = run.dates[id];
  assert.ok(date, `the probe recorded no doc_date for ${id}: ${JSON.stringify(run.dates)}`);
  return { local: date.slice(0, 10), utc: new Date(date).toISOString().slice(0, 10) };
}

/** The local day this source's horizon fell on, as the sweep compared it. */
function horizonOf(run: CorpusRun, source: string): string {
  const day = run.horizonDays[source];
  assert.ok(day, `no horizon recorded for ${source}: ${JSON.stringify(run.horizonDays)}`);
  return day;
}

test("the age sweep deletes the day BEFORE the horizon and spares the horizon day", () => {
  // Three documents one local day apart across the line. Shift the horizon a
  // day later and `on` goes with `before`; shift it a day earlier and
  // `before` survives; relax `<` to `<=` and `on` goes. Each of those is a
  // day of the corpus deleted early or kept late, and nothing else in this
  // file can tell any of them from correct behaviour.
  const run = purgeCorpus(
    ORDINARY,
    [
      { id: "before", source: "gmail", onHorizonDay: -1, hour: "noon" },
      { id: "on", source: "gmail", onHorizonDay: 0, hour: "noon" },
      { id: "after", source: "gmail", onHorizonDay: 1, hour: "noon" },
    ],
    { dryRun: false },
  );

  assert.equal(run.threws[0], null, run.out);

  // The fixture is only worth anything if it really straddles the line, so
  // check that before trusting what survived.
  const horizon = horizonOf(run, "gmail");
  assert.equal(days(run, "on").local, horizon, `fixture off the horizon:\n${run.out}`);
  assert.equal(daysBetween(days(run, "before").local, horizon), 1, JSON.stringify(run.dates));
  assert.equal(daysBetween(horizon, days(run, "after").local), 1, JSON.stringify(run.dates));

  assert.deepEqual(
    run.survivors,
    ["after", "on"],
    `only the day before the horizon is expired:\n${run.out}`,
  );
  assert.deepEqual(run.files, ["after", "on"], "and the markdown follows the row");
});

test("a late-evening Eastern document is judged on its LOCAL day, not its UTC day", () => {
  // 21:00 in New York is already tomorrow in UTC. So a document sent on the
  // evening of the day before the horizon carries a UTC date ON the horizon,
  // and a comparison that reaches UTC -- `date(doc_date)` in SQLite does
  // exactly that, silently -- spares it for an extra day. The mirror case is
  // the one that costs: the evening of the horizon day is inside the window,
  // and reading it as the next UTC day is still safe, but the same confusion
  // at the other end of the day deletes live documents a day early.
  //
  // Both fixtures are written the way base.ts writes doc_date -- toZone(),
  // offset included -- so this is the production shape, not a contrived one.
  const run = purgeCorpus(
    ORDINARY,
    [
      { id: "eve-before", source: "gmail", onHorizonDay: -1, hour: "late" },
      { id: "eve-on", source: "gmail", onHorizonDay: 0, hour: "late" },
    ],
    { dryRun: false },
  );

  assert.equal(run.threws[0], null, run.out);

  const horizon = horizonOf(run, "gmail");
  const before = days(run, "eve-before");
  const on = days(run, "eve-on");
  // The divergence has to be real or the case tests nothing: local day before
  // the horizon, UTC day ON it.
  assert.equal(daysBetween(before.local, horizon), 1, run.out);
  assert.equal(
    before.utc,
    horizon,
    `the fixture must be the next day in UTC, or nothing is being tested: ${JSON.stringify(run.dates)}`,
  );
  assert.equal(on.local, horizon, run.out);
  assert.equal(daysBetween(horizon, on.utc), 1, JSON.stringify(run.dates));

  assert.deepEqual(
    run.survivors,
    ["eve-on"],
    `the local day decides, not the UTC day:\n${run.out}`,
  );
  assert.deepEqual(run.files, ["eve-on"], "and the markdown follows the row");
});

test("the horizon day is spared whatever time of day the suite runs", () => {
  // The guard the two tests above do NOT provide.
  //
  // Reverting purge.ts to the documented bug -- `AND doc_date < ?` against the
  // raw horizon instead of `substr(doc_date,1,10) < ?` against its local date
  // -- left all 29 purge tests green when run in the afternoon UTC. The
  // horizon is `now - years x 365.25 days`, so its UTC time-of-day follows the
  // wall clock of the run, and the "noon" and "late" fixtures only straddle
  // the string comparison for some of those times. Measured: the mutation was
  // caught at 00:00-16:59 UTC and invisible at 17:00-23:59 UTC, which is noon
  // to 7pm Eastern. CI running in US business hours would never have seen it,
  // on the code path that DELETES.
  //
  // A document at the very start of the horizon local day decides it either
  // way round. Its local date IS the horizon date, so the correct comparison
  // spares it. Its full ISO sorts below the horizon instant -- the horizon's
  // UTC date is never earlier than its local date, and within the same date
  // its clock is past 00:00:01 -- so a raw string comparison deletes it.
  const run = purgeCorpus(
    ORDINARY,
    [{ id: "dawn-on", source: "gmail", onHorizonDay: 0, hour: "earliest" }],
    { dryRun: false },
  );

  assert.equal(run.threws[0], null, run.out);

  // The fixture has to be ON the horizon local day or this proves nothing.
  const horizon = horizonOf(run, "gmail");
  assert.equal(
    days(run, "dawn-on").local,
    horizon,
    `fixture must sit on the horizon local day: ${JSON.stringify(run.dates)}`,
  );

  assert.deepEqual(
    run.survivors,
    ["dawn-on"],
    `a document on the horizon day survives regardless of its clock time:\n${run.out}`,
  );
  assert.deepEqual(run.files, ["dawn-on"], "and the markdown follows the row");
});

// --- the broken-config refusal must not swallow a revocation ----------------

test("an unparseable config refuses the age sweep but still runs a revocation", () => {
  // The gate is `opts.agedOut !== false`, and it is load-bearing in BOTH
  // directions.
  //
  // `cascadeRemovals` calls purge({ dryRun: false, removedDriveIds, agedOut:
  // false }) to delete documents Drive reported as unshared. That is a delete
  // BY ID -- it never consults the retention window -- so an unreadable
  // config cannot make it delete the wrong thing. Refusing there lost the
  // revocation permanently: the agent commits the new changes.list page token
  // in its own transaction and changes.list reports a removal exactly once,
  // so the throw left a document the user no longer has access to sitting in
  // the corpus, searchable, for the rest of the window. Under `schedule` the
  // throw goes into a log nobody reads.
  //
  // And the refusal still has to fire on the age sweep, which does read the
  // window. Drop the gate and the first half breaks; drop the whole refusal
  // and the second half does.
  const run = purgeCorpus(
    BROKEN,
    [
      { id: "unshared", source: "google-drive", sourceId: "f1", daysOld: 10 },
      { id: "keeper", source: "google-drive", sourceId: "f2", daysOld: 10 },
    ],
    [
      { dryRun: false, agedOut: false, removedDriveIds: ["f1"] },
      { dryRun: false },
    ],
  );

  assert.equal(
    run.threws[0],
    null,
    `a revocation must not be refused on a broken config:\n${run.out}`,
  );
  assert.deepEqual(
    run.survivors,
    ["keeper"],
    `the revoked document must be gone; the other must not be:\n${run.out}`,
  );
  assert.deepEqual(run.files, ["keeper"], "the revoked document's markdown must be unlinked");
  assert.match(
    String(run.threws[1]),
    /refusing to purge/i,
    "the age sweep still reads the window, so it must still refuse",
  );
  assert.match(String(run.threws[1]), /not valid JSON/i);
});

// --- what the revocation cascade REPORTS -------------------------------------
//
// Two separate defects, both of them reporting rather than deleting, and both
// invisible in a log that looks ordinary.

test("a revoked document that is PINNED is reported, not silently spared", () => {
  // `pinned = 0` in the revoked query is a defensible policy -- a pin means
  // keep it regardless -- but it was completely silent, and the id is spent
  // either way: changes.list reports a removal exactly once and the walk has
  // already committed the page token. So without this line nobody ever learns
  // that a document they no longer have access to upstream is still in the
  // corpus, still exported, still searchable, and that no later run will
  // mention it again. "forever if pinned" is how the rest of this codebase
  // describes that outcome.
  const run = purgeCorpus(
    ORDINARY,
    [
      // In-window on purpose: only the cascade can touch these, so nothing
      // here depends on the age sweep.
      { id: "kept_pin", source: "google-drive", sourceId: "f1", daysOld: 10, pinned: true },
      { id: "gone", source: "google-drive", sourceId: "f2", daysOld: 10 },
    ],
    { dryRun: false, agedOut: false, removedDriveIds: ["f1", "f2"] },
  );

  assert.equal(run.threws[0], null, run.out);
  // The policy itself is unchanged: the pin still wins.
  assert.deepEqual(run.survivors, ["kept_pin"], `the pin must still spare it:\n${run.out}`);
  assert.deepEqual(run.files, ["kept_pin"], "and its markdown stays on disk");

  // But it must SAY so, and say all three things: how many, that access was
  // revoked upstream, and that the local copy is kept on purpose.
  assert.match(
    run.out,
    /1 revoked Drive document\(s\) are PINNED and were NOT\s+deleted/,
    `the spared pin was not reported at all:\n${run.out}`,
  );
  assert.match(run.out, /revoked upstream/i, `it must say the access is gone:\n${run.out}`);
  assert.match(
    run.out,
    /KEPT DELIBERATELY/,
    `it must say the local copy is kept on purpose, not missed:\n${run.out}`,
  );
  assert.ok(
    run.out.includes("kept_pin"),
    `the message must name the document that was kept:\n${run.out}`,
  );
  // And the unpinned one is not swept into the same message.
  assert.ok(
    !/kept: gone/.test(run.out),
    `only the spared document belongs in that list:\n${run.out}`,
  );

  // The count is returned as well as printed, so a caller can act on it.
  assert.deepEqual(run.results[0], { pinnedRevokedSpared: 1 }, `returned: ${JSON.stringify(run.results)}`);
});

test("a cascade with nothing pinned says nothing about pins", () => {
  // The warning has to be conditional, or every ordinary cascade carries a
  // scary paragraph about documents it did not spare, and the real one stops
  // meaning anything.
  const run = purgeCorpus(
    ORDINARY,
    [{ id: "gone", source: "google-drive", sourceId: "f1", daysOld: 10 }],
    { dryRun: false, agedOut: false, removedDriveIds: ["f1"] },
  );

  assert.equal(run.threws[0], null, run.out);
  assert.deepEqual(run.survivors, [], run.out);
  assert.ok(!/PINNED/.test(run.out), `nothing was pinned here:\n${run.out}`);
  assert.deepEqual(run.results[0], { pinnedRevokedSpared: 0 }, JSON.stringify(run.results));
});

test("the revocation cascade does not print a retention report it never ran", () => {
  // `agedOut: false` skips the age sweep entirely, but the summary block
  // printed the retention window, the per-source horizons and the global
  // "pinned, spared" tally regardless. A cascade that deleted two unshared
  // files then read in the log exactly like a weekly retention purge -- which
  // matters because this one runs unattended off the 15-minute timer, and the
  // log is the only place it is ever visible.
  const run = purgeCorpus(
    ORDINARY,
    [
      { id: "gone", source: "google-drive", sourceId: "f1", daysOld: 10 },
      { id: "old_mail", source: "gmail", sourceId: "g1", daysOld: 4 * 365 },
    ],
    { dryRun: false, agedOut: false, removedDriveIds: ["f1"] },
  );

  assert.equal(run.threws[0], null, run.out);
  // The sweep really did not run: the four-year-old mail is untouched.
  assert.deepEqual(run.survivors, ["old_mail"], `only the revoked id may go:\n${run.out}`);

  assert.ok(!/^retention: /m.test(run.out), `no retention window was consulted:\n${run.out}`);
  assert.ok(!/horizon \d{4}-/.test(run.out), `no horizons were computed:\n${run.out}`);
  assert.ok(!/aged out:/.test(run.out), `nothing aged out, because nothing was swept:\n${run.out}`);
  assert.ok(!/pinned, spared:/.test(run.out), `that tally belongs to the sweep:\n${run.out}`);

  // What it says instead, plus the line index.test.ts asserts on.
  assert.match(run.out, /drive revocation cascade: 1 id\(s\)/, run.out);
  assert.match(run.out, /No retention sweep ran/, run.out);
  assert.match(run.out, /drive revoked:\s+1/, `index.ts's cascade test reads this line:\n${run.out}`);
  assert.ok(run.out.includes("deleted 1 documents"), run.out);
});

test("the age sweep still prints its retention report", () => {
  // The other side of the suppression. Dropping those lines outright would
  // pass every assertion above and leave the weekly purge reporting nothing
  // about the window it just deleted against.
  const run = purgeCorpus(
    ORDINARY,
    [{ id: "old_mail", source: "gmail", sourceId: "g1", daysOld: 4 * 365 }],
    { dryRun: true },
  );

  assert.equal(run.threws[0], null, run.out);
  assert.match(run.out, /^retention: 2 years default/m, run.out);
  assert.match(run.out, /gmail\s+horizon \d{4}-\d{2}-\d{2}/, run.out);
  assert.match(run.out, /aged out:\s+1/, run.out);
  assert.match(run.out, /pinned, spared:\s+0/, run.out);
});

// --- reapOrphans ------------------------------------------------------------
//
// `pnpm sync reap --commit` unlinks exported markdown, and it had no test
// anywhere: the proportional refusal could be deleted outright and the suite
// stayed green.

type ReapRun = {
  out: string;
  result: number;
  /** The FIRST source directory's surviving .md files. */
  files: string[];
  /** Every source directory's surviving .md files, keyed by directory name. */
  byDir: Record<string, string[]>;
  threw: string | null;
};

/** One exported source directory: `rows` files with a row, `orphans` without. */
type ReapSource = {
  name: string;
  rows?: number;
  orphans?: number;
  /** Keeps ids unique across directories. Empty for the single-source cases. */
  prefix?: string;
};

/**
 * Seed `rows` documents (each with its exported markdown) plus `orphans`
 * markdown files with no row, then reap.
 *
 * `sources` spreads that across several source directories; omitted, it is one
 * `gmail` directory, which is what the single-source cases below use.
 *
 * `makeStore: false` leaves data/qmd-store absent — the fresh-clone state.
 */
function reapWith(opts: {
  rows?: number;
  orphans?: number;
  dryRun: boolean;
  makeStore?: boolean;
  sources?: ReapSource[];
}): ReapRun {
  const sources = (opts.sources ?? [{ name: "gmail", rows: opts.rows, orphans: opts.orphans }]).map(
    (s) => ({ name: s.name, rows: s.rows ?? 0, orphans: s.orphans ?? 0, prefix: s.prefix ?? "" }),
  );
  const makeStore = opts.makeStore ?? true;
  const root = sandbox({ ...BASE, retentionYears: 2, retentionYearsBySource: {} }, "memex-reap-");
  const payload = runProbe(root, [
    `const shared = await import(${JSON.stringify(SHARED_URL)});`,
    "shared.initSchema();",
    `const sources = ${JSON.stringify(sources)};`,
    "shared.getDB().transaction(() => {",
    "  for (const s of sources) for (let i = 0; i < s.rows; i++) shared.upsertDocument({",
    "    id: s.prefix + 'row' + i, source_type: s.name, source_id: s.prefix + 'm' + i,",
    "    title: 'kept ' + i, url: null, author: null, content_hash: 'h',",
    "    doc_date: new Date().toISOString(), metadata: null,",
    "  });",
    "})();",
    "const { mkdirSync, writeFileSync, readdirSync, existsSync } = await import('node:fs');",
    "const { join } = await import('node:path');",
    `const store = join(${JSON.stringify(root)}, 'data', 'qmd-store');`,
    "const dirOf = (s) => join(store, s.name);",
    `if (${makeStore}) for (const s of sources) mkdirSync(dirOf(s), { recursive: true });`,
    // Each row's own export, so `exported` counts them and only the extras
    // look orphaned.
    "for (const s of sources) {",
    "  for (let i = 0; i < s.rows; i++)",
    "    writeFileSync(join(dirOf(s), s.prefix + 'row' + i + '.md'), 'x');",
    "  for (let i = 0; i < s.orphans; i++)",
    "    writeFileSync(join(dirOf(s), s.prefix + 'orphan' + i + '.md'), 'x');",
    "}",
    "const lines = [];",
    "console.log = (...a) => void lines.push(a.join(' '));",
    "console.warn = (...a) => void lines.push(a.join(' '));",
    `const { reapOrphans } = await import(${JSON.stringify(PURGE_URL)});`,
    "let threw = null, result = NaN;",
    `try { result = await reapOrphans(${opts.dryRun}); }`,
    "catch (e) { threw = e instanceof Error ? e.message : String(e); }",
    "const byDir = {};",
    "for (const s of sources) byDir[s.name] = existsSync(dirOf(s))",
    "  ? readdirSync(dirOf(s)).filter((f) => f.endsWith('.md')).sort() : [];",
    "const files = byDir[sources[0].name];",
    "process.stderr.write('RESULT:' + JSON.stringify({ out: lines.join('\\n'), result, files, byDir, threw }));",
  ]);
  return JSON.parse(payload) as ReapRun;
}

test("reap --commit unlinks exactly the exports with no SQLite row", () => {
  const run = reapWith({ rows: 4, orphans: 2, dryRun: false });

  assert.equal(run.threw, null, run.out);
  assert.equal(run.result, 2, `two files had no row:\n${run.out}`);
  assert.deepEqual(
    run.files,
    ["row0.md", "row1.md", "row2.md", "row3.md"],
    "every file that still has a row must survive",
  );
});

test("reap's dry run reports the orphans and deletes nothing", () => {
  const run = reapWith({ rows: 4, orphans: 2, dryRun: true });

  assert.equal(run.threw, null, run.out);
  assert.equal(run.result, 2, run.out);
  assert.deepEqual(
    run.files,
    ["orphan0.md", "orphan1.md", "row0.md", "row1.md", "row2.md", "row3.md"],
    `a dry run must leave every file in place:\n${run.out}`,
  );
  assert.ok(run.out.includes("DRY RUN"), run.out);
});

test("reap REFUSES when the database holds less than half the export store", () => {
  // The guard at the heart of reap. With a rebuilt, corrupt or half-synced
  // memex.db every exported file looks orphaned, and reaping them throws away
  // the entire corpus export -- after which the next search returns nothing
  // and reads as a search bug rather than as a reap.
  //
  // Proportional, not `known.size === 0`: the exact-zero version sat one row
  // away from the bug, because a database holding ONE document alongside a
  // full store still reaped everything else. That is this fixture.
  const run = reapWith({ rows: 1, orphans: 9, dryRun: false });

  assert.equal(run.threw, null, run.out);
  assert.equal(run.result, -1, `a refusal, not a count:\n${run.out}`);
  assert.equal(run.files.length, 10, `nothing may be unlinked:\n${run.out}`);
  assert.ok(run.out.includes("REFUSING"), run.out);
});

test("reap proceeds when the database holds exactly half the store", () => {
  // The other side of the same line. The guard has to be a proportion and not
  // a blanket "the store is bigger than the database", or an ordinary
  // interrupted sync -- half a batch of orphans -- could never be cleaned up.
  const run = reapWith({ rows: 5, orphans: 5, dryRun: false });

  assert.equal(run.threw, null, run.out);
  assert.equal(run.result, 5, `5 is not < 10/2, so this must reap:\n${run.out}`);
  assert.ok(!run.out.includes("REFUSING"), run.out);
  assert.deepEqual(run.files, ["row0.md", "row1.md", "row2.md", "row3.md", "row4.md"]);
});

test("reap distinguishes REFUSED (-1) from nothing-to-do (0)", () => {
  // The return contract the docblock calls load-bearing. A caller has to be
  // able to tell "try again once the sync has finished" from "there was
  // nothing to do" -- they mean opposite things about whether to retry, and
  // collapsing the refusal to 0 makes a wrapper treat a half-synced database
  // as a clean run forever.
  const refused = reapWith({ rows: 1, orphans: 9, dryRun: false });
  const nothingToDo = reapWith({ rows: 3, orphans: 0, dryRun: false });
  const freshClone = reapWith({ rows: 0, orphans: 0, dryRun: false, makeStore: false });

  assert.equal(refused.result, -1, `refusal must be -1:\n${refused.out}`);
  assert.equal(nothingToDo.result, 0, `a clean store must be 0:\n${nothingToDo.out}`);
  assert.equal(freshClone.result, 0, `no store directory is also 0:\n${freshClone.out}`);
  assert.notEqual(
    refused.result,
    nothingToDo.result,
    "a refusal reported as 0 tells a caller to stop retrying",
  );
});

// --- reap across SEVERAL source directories ---------------------------------
//
// Every fixture above lives in one `gmail` directory, so the per-directory
// loop that sums `exported` is never exercised with more than one term. A real
// store has four. A bug that only miscounted with several directories --
// counting the first, or resetting the running total each iteration -- would
// pass everything above, and that count is the denominator of the
// proportional refusal, which is the whole guard against a half-synced
// database reaping the entire export store.

test("reap finds the orphans in EVERY source directory, not just the first", () => {
  // Three directories of different sizes, including one that is nothing but
  // orphans. The all-orphan directory matters on its own: a guard applied per
  // directory rather than across the store would refuse google-chat here,
  // which is wrong -- a source whose rows were rolled back is exactly the
  // orphan case reap exists for, and the store as a whole is plainly healthy.
  const run = reapWith({
    dryRun: false,
    sources: [
      { name: "gmail", rows: 3, orphans: 1, prefix: "gm-" },
      { name: "google-drive", rows: 5, orphans: 2, prefix: "gd-" },
      { name: "google-chat", rows: 0, orphans: 2, prefix: "gc-" },
    ],
  });

  assert.equal(run.threw, null, run.out);
  assert.ok(!run.out.includes("REFUSING"), `8 rows against 13 files is healthy:\n${run.out}`);
  assert.equal(run.result, 5, `1 + 2 + 2 orphans across three directories:\n${run.out}`);
  assert.deepEqual(
    run.byDir,
    {
      gmail: ["gm-row0.md", "gm-row1.md", "gm-row2.md"],
      "google-drive": ["gd-row0.md", "gd-row1.md", "gd-row2.md", "gd-row3.md", "gd-row4.md"],
      "google-chat": [],
    },
    `every file with a row survives, in its own directory:\n${run.out}`,
  );
});

test("the proportional refusal counts the WHOLE store, not one directory", () => {
  // Four directories of two files each, and one row in the database: a
  // rebuilt or half-synced memex.db beside a full export store, which is the
  // state the refusal exists for.
  //
  // The sizes are the point. Against the total -- 1 row, 8 files -- the
  // refusal fires. Against any SINGLE directory -- 1 row, 2 files -- it does
  // not, because 1 is not less than 1. So a sum that drops directories (only
  // the first, or only the last) reaps 7 files here instead of refusing, and
  // the next search returns almost nothing while reading like a search bug.
  const run = reapWith({
    dryRun: false,
    sources: [
      { name: "gmail", rows: 1, orphans: 1, prefix: "gm-" },
      { name: "google-drive", rows: 0, orphans: 2, prefix: "gd-" },
      { name: "google-chat", rows: 0, orphans: 2, prefix: "gc-" },
      { name: "google-calendar", rows: 0, orphans: 2, prefix: "gl-" },
    ],
  });

  assert.equal(run.threw, null, run.out);
  assert.equal(run.result, -1, `a refusal, not a count:\n${run.out}`);
  assert.ok(run.out.includes("REFUSING"), run.out);
  // The number it refuses on is the total across all four directories. A
  // store count of 2 in this message is a sum that lost three of them.
  assert.ok(
    run.out.includes("export store has 8"),
    `the refusal must count all four directories:\n${run.out}`,
  );
  assert.equal(
    Object.values(run.byDir).flat().length,
    8,
    `nothing may be unlinked after a refusal:\n${JSON.stringify(run.byDir)}`,
  );
});
