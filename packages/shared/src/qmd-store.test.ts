import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * `.qmd/index.yml` must end up 0600 even when something else wrote it first.
 *
 * ensureQmdConfig() writes it with { mode: 0o600 } -- but it returned early
 * when the file already existed, and `pnpm bootstrap` runs `qmd init` at step
 * 6, which creates the file at the CLI's umask (0644 on stock macOS) BEFORE
 * anything here runs. So on the wizard install, the install everybody does,
 * the documented mode never applied. The README asserts it; this keeps the
 * assertion true.
 */

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const sandboxes: string[] = [];
after(() => {
  for (const s of sandboxes) rmSync(s, { recursive: true, force: true });
});

function runEnsure(root: string): { status: number | null; stderr: string } {
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(
    join(root, "data", "config.json"),
    JSON.stringify({ timezone: "America/New_York" }),
  );
  const script = join(root, "probe.mjs");
  writeFileSync(
    script,
    [
      `const q = await import(${JSON.stringify(import.meta.url.replace("qmd-store.test.ts", "qmd-store.ts"))});`,
      "q.ensureQmdConfig();",
    ].join("\n"),
  );
  const res = spawnSync(process.execPath, ["--import", "tsx", script], {
    env: { ...process.env, MEMEX_ROOT: root },
    encoding: "utf8",
    cwd: PACKAGE_DIR,
  });
  return { status: res.status, stderr: res.stderr };
}

const mode = (p: string) => (statSync(p).mode & 0o777).toString(8);

test("a config this project writes is 0600", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-qmdcfg-new-"));
  sandboxes.push(root);
  const res = runEnsure(root);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(mode(join(root, ".qmd", "index.yml")), "600");
});

test("a config `qmd init` already wrote at 0644 gets tightened", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-qmdcfg-existing-"));
  sandboxes.push(root);
  const cfg = join(root, ".qmd", "index.yml");
  mkdirSync(join(root, ".qmd"), { recursive: true });
  writeFileSync(cfg, "collections: {}\n");
  chmodSync(cfg, 0o644);
  assert.equal(mode(cfg), "644", "precondition: qmd init's umask-created file");

  const res = runEnsure(root);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(mode(cfg), "600", "the early return used to leave this 644");
});

/**
 * `.qmd/index.sqlite` holds the chunk TEXT of every indexed document.
 *
 * QMD's SDK creates it at the umask -- 0644 on stock macOS -- and nothing
 * tightened it. getDB() has always chmodded memex.db and its sidecars on
 * every call; the index, which holds strictly more, got nothing, and the
 * documented mitigation (a 0700 clone directory) ran only inside the setup
 * wizard. An install that never re-ran the wizard kept a world-readable
 * corpus: 0644 index under a 0755 .qmd under a 0755 clone.
 */
test("the search index and its directory are tightened on every run", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-qmdindex-"));
  sandboxes.push(root);

  // What QMD's SDK leaves behind at a 022 umask.
  const qmdDir = join(root, ".qmd");
  mkdirSync(qmdDir, { recursive: true });
  for (const f of ["index.sqlite", "index.sqlite-wal", "index.sqlite-shm"]) {
    writeFileSync(join(qmdDir, f), "");
    chmodSync(join(qmdDir, f), 0o644);
  }
  chmodSync(qmdDir, 0o755);

  const res = runEnsure(root);
  assert.equal(res.status, 0, res.stderr);

  assert.equal(mode(qmdDir), "700", "another account must not be able to traverse in");
  for (const f of ["index.sqlite", "index.sqlite-wal", "index.sqlite-shm"]) {
    assert.equal(mode(join(qmdDir, f)), "600", `${f} must not be world-readable`);
  }
  assert.equal(mode(join(root, "data", "qmd-store")), "700", "the exported markdown too");
});

/**
 * The FRESH path, through getQmdStore() rather than ensureQmdConfig() alone.
 *
 * tightenIndex() can only tighten what exists. On a clone where `.qmd` does
 * not exist yet, the directory was created at the umask and the database did
 * not exist at all when the first pass ran — so a sandbox at umask 022 came
 * out of run 1 with `.qmd` 0755 and `index.sqlite` 0644, and only run 2 fixed
 * them. That window is the whole first sync, the run that writes the corpus.
 */
test("a clone with no .qmd comes out 0700/0600 on the FIRST run", () => {
  const root = mkdtempSync(join(tmpdir(), "memex-qmdfresh-"));
  sandboxes.push(root);
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(
    join(root, "data", "config.json"),
    JSON.stringify({ timezone: "America/New_York" }),
  );
  assert.equal(existsSync(join(root, ".qmd")), false, "precondition: nothing there yet");

  const script = join(root, "probe.mjs");
  writeFileSync(
    script,
    [
      `const q = await import(${JSON.stringify(import.meta.url.replace("qmd-store.test.ts", "qmd-store.ts"))});`,
      "const store = await q.getQmdStore();",
      "await q.closeQmdStore();",
      "void store;",
    ].join("\n"),
  );
  const res = spawnSync(process.execPath, ["--import", "tsx", script], {
    // Inherits the runner's umask, deliberately: this guards the modes the
    // README asserts, and those come from writeFileSync({ mode }) plus
    // tighten(), not from the umask. Passing under a tight umask and failing
    // under a loose one would mean the guarantee was never real.
    env: { ...process.env, MEMEX_ROOT: root },
    encoding: "utf8",
    cwd: PACKAGE_DIR,
    shell: false,
  });
  assert.equal(res.status, 0, res.stderr);

  assert.equal(mode(join(root, ".qmd")), "700");
  assert.equal(mode(join(root, "data", "qmd-store")), "700");
  const index = join(root, ".qmd", "index.sqlite");
  assert.ok(existsSync(index), "precondition: the first run must create the index");
  assert.equal(mode(index), "600", "index.sqlite on the first run");

  // Not `if (existsSync(p))` over all three. closeQmdStore() checkpoints, so at
  // this point the two sidecars do not exist -- which silently turned two of
  // the three iterations into assertions about nothing. Assert their absence
  // instead: if a future QMD leaves one behind, this fails loudly and the mode
  // check comes back deliberately rather than going quiet on its own.
  for (const side of ["index.sqlite-wal", "index.sqlite-shm"]) {
    assert.equal(
      existsSync(join(root, ".qmd", side)),
      false,
      `${side} should have been checkpointed away by closeQmdStore(); if it can now ` +
        "survive a close, it holds corpus text and needs its own 0600 assertion here",
    );
  }
});

// --- the config must DECLARE the collection, and must not eat anybody else's ---

/**
 * These four cover one function, ensureQmdConfig()'s already-exists branch,
 * because that branch had two defects pointing in opposite directions and
 * fixing either one alone makes the other worse.
 *
 * It used to decide "is this project's collection declared?" with
 * `readFileSync(...).includes("memex:")`. A substring is not a declaration:
 * `work-memex:`, a comment and any path containing the word all satisfied it,
 * and the function returned early leaving the collection undeclared --
 * indexed=0, every search empty, and this function reporting success. When the
 * substring was absent it did the opposite and rewrote the WHOLE file, which
 * is how a config holding two other collections came back as our three-line
 * template. `.qmd/` is gitignored, so that file is in no commit and therefore
 * in no backup bundle.
 */

function configOf(root: string): string {
  return readFileSync(join(root, ".qmd", "index.yml"), "utf8");
}

function withConfig(name: string, yaml: string): string {
  const root = mkdtempSync(join(tmpdir(), `memex-${name}-`));
  sandboxes.push(root);
  mkdirSync(join(root, ".qmd"), { recursive: true });
  writeFileSync(join(root, ".qmd", "index.yml"), yaml);
  return root;
}

/** `collections:` keys, read back with a real YAML parser rather than by eye. */
function collectionNames(text: string): string[] {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^collections:\s*$/.test(l));
  assert.notEqual(at, -1, `expected a block-mapping \`collections:\` in:\n${text}`);
  const names: string[] = [];
  let childIndent = -1;
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) break;
    if (childIndent === -1) childIndent = indent;
    if (indent !== childIndent) continue;
    names.push(line.trim().replace(/:.*$/, ""));
  }
  return names;
}

/**
 * The one that was destructive, and the reason this group exists.
 *
 * The qmd CLI finds this file by walking up from its cwd -- that is how the
 * module header says both halves agree on one config -- so `qmd collection
 * add journal ~/journal` run anywhere inside the repo lands its declaration
 * HERE. The next `pnpm sync` then deleted it, along with global_context, the
 * models block and any hand-written `context:` prose, silently, exit 0, with
 * no copy in git to restore from.
 */
test("another collection in the config survives having ours added", () => {
  const root = withConfig(
    "qmdcfg-other",
    [
      "global_context: my notes",
      "collections:",
      "  journal:",
      "    path: /Users/someone/journal",
      '    pattern: "**/*.md"',
      "  research:",
      "    path: /Users/someone/research",
      '    pattern: "**/*.md"',
      "models:",
      "  embed: nomic-embed-text",
      "",
    ].join("\n"),
  );

  const res = runEnsure(root);
  assert.equal(res.status, 0, res.stderr);

  const after = configOf(root);
  assert.deepEqual(
    collectionNames(after).sort(),
    ["journal", "memex", "research"],
    "ours must be ADDED, not swapped in: a full rewrite here is unrecoverable data loss, " +
      "because .qmd/ is gitignored and so reaches neither a commit nor the backup bundle",
  );
  assert.match(after, /^global_context: my notes$/m, "global_context must survive");
  assert.match(after, /^ {2}embed: nomic-embed-text$/m, "the models block must survive");
  assert.match(after, /path: \/Users\/someone\/journal/, "and the other collections' own paths");
});

/**
 * The mutation this kills: making ensureQmdConfig() return on file existence
 * alone. `qmd init` writes exactly `collections: {}` -- verified against
 * @tobilu/qmd 2.5.3, whose init passes `{ collections: {} }` through
 * YAML.stringify -- and setup.ts runs `qmd init` and `qmd collection add` as
 * two calls, so a failure of the second leaves precisely this file behind.
 */
test("a config that exists but declares nothing gets our collection added", () => {
  const root = withConfig("qmdcfg-nodecl", "collections: {}\n");
  const res = runEnsure(root);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(
    collectionNames(configOf(root)),
    ["memex"],
    "`collections: {}` is what `qmd init` leaves when `qmd collection add` fails; returning " +
      "on existence alone made indexed=0 permanent while reporting success",
  );
});

/** The substring check's false positive, in the two shapes that produce it. */
test("a name that merely contains ours, or a comment, is not a declaration", () => {
  const root = withConfig(
    "qmdcfg-substring",
    [
      "# memex: a comment mentioning the collection is not a declaration",
      "collections:",
      "  work-memex:",
      "    path: /Users/someone/work",
      '    pattern: "**/*.md"',
      "",
    ].join("\n"),
  );
  const res = runEnsure(root);
  assert.equal(res.status, 0, res.stderr);
  const names = collectionNames(configOf(root));
  assert.ok(
    names.includes("memex"),
    "`work-memex:` and `# memex:` both contain the literal `memex:`, which satisfied the old " +
      "substring check and left the collection undeclared -- the exact state it exists to catch",
  );
  assert.ok(names.includes("work-memex"), "and the collection that was there keeps its name");
});

/** A config that already declares us must not be touched at all. */
test("a config that already declares our collection is left byte for byte", () => {
  const original = [
    "collections:",
    "  memex:",
    "    path: /somewhere/else/qmd-store",
    '    pattern: "**/*.md"',
    "    context:",
    '      "/": hand-written prose that exists nowhere else',
    "",
  ].join("\n");
  const root = withConfig("qmdcfg-declared", original);
  const res = runEnsure(root);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(
    configOf(root),
    original,
    "declared is declared: re-pointing `path` or dropping a `context:` map on every sync " +
      "would be the same data loss by a slower route",
  );
});

/**
 * The fallback direction, which is the whole safety argument.
 *
 * No YAML library resolves from this package, so the scanner covers a subset
 * and refuses outside it. Refusing leaves a config that may not declare us --
 * loud, via `pnpm sync status`, and repaired by one `qmd collection add`.
 * Overwriting destroys somebody's configuration with no undo. A non-empty
 * flow mapping is the shape we deliberately will not merge into.
 */
test("a config shape we cannot read safely is warned about, never overwritten", () => {
  const original = 'collections: {notes: {path: /n, pattern: "**/*.md"}}\n';
  const root = withConfig("qmdcfg-refuse", original);
  const res = runEnsure(root);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(configOf(root), original, "an unparsed config must be left exactly as it was");
  assert.match(
    res.stderr,
    /may not declare the `memex` collection/,
    "and the operator must be told, or indexed=0 looks like a sync problem",
  );
  // The recovery command has to be one that actually runs. @tobilu/qmd 2.5.3
  // takes the PATH positionally and the name from --name (cli/qmd.js, the
  // `collection add` case: `cli.args[1]` is the path, `cli.values.name` the
  // name). We printed them the other way round, which would have resolved
  // `memex` as a relative directory and silently ignored the second argument
  // -- in the one message whose whole job is to get somebody out of a corpus
  // that returns nothing.
  assert.match(
    res.stderr,
    /qmd collection add \S*qmd-store --name memex/,
    "the warning must print the argument order the installed qmd actually parses",
  );
});

/**
 * The BOM, which is the refusal that matters most because it is reachable by
 * accident: several editors add a UTF-8 BOM on save, and it lands immediately
 * before the first key.
 *
 * JS `\s` matches U+FEFF; YAML does not treat it as indentation. So under the
 * old `(\s*)` indent group this file's `collections:` measured as INDENTED,
 * the scan skipped it as somebody's nested key, the plan came back `append`,
 * and a SECOND top-level `collections:` was written to a file that already
 * had one. YAML rejects duplicate keys, so qmd's loadConfig then threw
 * `Map keys must be unique` -- and from that point sync, qmd-update, status
 * and every MCP search failed, on a config this function had broken itself.
 *
 * Self-concealing, too: on the next run the BOM'd key is still skipped and
 * the appended one does declare the collection, so the scan returns
 * `declared` and returns early without ever repairing it.
 */
test("a config carrying a byte-order mark is refused, not appended to", () => {
  const original =
    "﻿" +
    [
      "collections:",
      "  memex:",
      "    path: /somewhere/qmd-store",
      '    pattern: "**/*.md"',
      "",
    ].join("\n");
  const root = withConfig("qmdcfg-bom", original);
  const res = runEnsure(root);
  assert.equal(res.status, 0, res.stderr);

  const after = configOf(root);
  assert.equal(after, original, "a config we cannot measure must be left exactly as it was");
  assert.equal(
    (after.match(/^﻿?collections:/gm) ?? []).length,
    1,
    "appending here produces a duplicate top-level key, which makes the file unparseable " +
      "to qmd and takes every sync, status and search down with it",
  );
  // Not just THAT it refused -- WHY. `( *)` alone already refuses this file,
  // but by the generic route, reporting "line 1 is not a block-mapping key"
  // about a line that reads `collections:` to every human who opens it. That
  // sends the operator looking for a syntax error that is not there. Naming
  // the BOM is the whole value of the dedicated check; without it this
  // assertion is the only thing that fails.
  assert.match(
    res.stderr,
    /may not declare the `memex` collection/,
    "and the operator must be told, or indexed=0 looks like a sync problem",
  );
  assert.match(
    res.stderr,
    /byte-order mark or non-ASCII blank/,
    "the warning has to name the invisible character, or it points at the wrong problem",
  );
});

/** The same reasoning for the rest of the family, one shape per blank. */
test("a non-breaking space used as indentation is refused too", () => {
  const original = ["collections:", "  memex:", "    path: /x", ""].join("\n");
  const root = withConfig("qmdcfg-nbsp", original);
  const res = runEnsure(root);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(configOf(root), original);
  // Leaving the file alone is satisfied by three different paths here --
  // `declared` returns early because the fixture really does contain
  // `memex:`, and `( *)` refuses by the generic route even with the blank
  // check disabled. Without this assertion the test passes whichever one
  // ran, so it pins the diagnosis rather than the outcome.
  assert.match(
    res.stderr,
    /byte-order mark or non-ASCII blank/,
    "a non-breaking space must be named, or the operator hunts a syntax error that is not there",
  );
});

/**
 * And the direction that would make the guard useless: ordinary configs must
 * still be writable. CRLF line endings and blank lines are not indentation,
 * and a guard that refused them would refuse every config written on Windows
 * or by an editor that leaves a trailing CR.
 */
test("CRLF line endings and blank lines are still written to", () => {
  const root = withConfig(
    "qmdcfg-crlf",
    ["collections:", "  journal:", "    path: /j", "", "models:", "  embed: nomic", ""].join(
      "\r\n",
    ),
  );
  const res = runEnsure(root);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(
    collectionNames(configOf(root).replace(/\r/g, "")).includes("memex"),
    "a CR is a line ending, not indentation -- refusing here would strand every config " +
      "written on Windows with the collection undeclared",
  );
});

/**
 * The splice rebuilds somebody's whole config in memory and writes it back
 * over itself, so the write has to be atomic: a plain `writeFileSync`
 * truncates first, and a crash between truncate and the last byte cuts off
 * the TAIL -- which is where other collections and their `context:` prose
 * live. `.qmd/` is gitignored, so there is nothing to restore from.
 *
 * What this test can actually prove is the half that is observable without
 * killing a process mid-write: the write goes via a temp file in the same
 * directory, that temp file does not survive, and the config comes out 0600
 * from creation rather than from a chmod afterwards -- so its contents are
 * never briefly world-readable. The crash window itself is not covered here;
 * it rests on `renameSync` being atomic within one directory.
 *
 * The inode assertion is what gives it teeth. Without it this test passed
 * against a plain in-place `writeFileSync`: `tighten` already chmods the
 * config to 0600 before the read, so the mode check held either way, and an
 * in-place write leaves no `.tmp-` stray to find. A rename swaps a NEW file
 * into place, so the inode must change; an in-place truncate keeps it. That
 * is the one difference between the two the test can see from outside.
 */
test("the config is written through a temp file that does not survive", () => {
  const root = withConfig(
    "qmdcfg-atomic",
    ["collections:", "  journal:", "    path: /j", ""].join("\n"),
  );
  chmodSync(join(root, ".qmd", "index.yml"), 0o644);
  const inodeBefore = statSync(join(root, ".qmd", "index.yml")).ino;

  const res = runEnsure(root);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(collectionNames(configOf(root)).includes("memex"), "precondition: it did splice");

  const strays = readdirSync(join(root, ".qmd")).filter((f) => f.includes(".tmp-"));
  assert.deepEqual(
    strays,
    [],
    "a temp file left in .qmd means the write did not finish with a rename -- and a " +
      "half-written config here is unrecoverable, because .qmd/ is in no commit",
  );
  assert.equal(mode(join(root, ".qmd", "index.yml")), "600");
  assert.notEqual(
    statSync(join(root, ".qmd", "index.yml")).ino,
    inodeBefore,
    "same inode means the destination was written in place rather than renamed " +
      "over -- which reopens the truncate-then-crash window this exists to close",
  );
});

/**
 * A `collections:` block written as a SEQUENCE must be refused, not spliced.
 *
 * `YAML_KEY` matches `  - name: journal` with the key `- name`, so the scan
 * used to read a sequence as a mapping of one child called `- name`, decide
 * `memex` was not declared, and splice a mapping entry into it. The real
 * parser then rejects the result: a block sequence and a block mapping cannot
 * share a parent. Measured with the `yaml` package, this turned a config that
 * parsed into one that does not.
 *
 * qmd's own config is a mapping, so anyone in this shape already has a file
 * qmd cannot load -- which is exactly why the right move is to leave it alone
 * and say so, rather than add a second defect on top.
 */
test("a collections block written as a sequence is refused", () => {
  const original = ["collections:", "  - name: journal", "    path: /j", ""].join("\n");
  const root = withConfig("qmdcfg-seq", original);
  const res = runEnsure(root);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(configOf(root), original, "a config we cannot measure must be left as it was");
  assert.match(
    res.stderr,
    /block sequence at line 2/,
    "the warning has to name the sequence, or it points at the wrong problem",
  );
});

/** The same shape at the root, which used to plan `append` instead. */
test("a root-level sequence is refused rather than appended to", () => {
  const original = ["- one", "- two", ""].join("\n");
  const root = withConfig("qmdcfg-seq-root", original);
  const res = runEnsure(root);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(configOf(root), original, "appending `collections:` here makes it unparseable");
  assert.match(res.stderr, /block sequence at line 1/);
});
