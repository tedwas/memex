import { createStore, type QMDStore, type UpdateResult } from "@tobilu/qmd";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  QMD_COLLECTION,
  QMD_CONFIG_PATH,
  QMD_DB_PATH,
  QMD_STORE_DIR,
  tighten,
} from "./paths.js";
import { getDB } from "./sqlite.js";

/**
 * One database, one config file, for both the SDK and the CLI.
 *
 * The failure this prevents is silent: the SDK has no default database
 * location while the `qmd` CLI keeps its own under ~/.cache/qmd. Index through
 * one and serve through the other and the sync succeeds, the corpus is fully
 * indexed, and every MCP search returns nothing.
 *
 * The fix is structural rather than two constants kept in sync by hand: the
 * CLI walks up from its cwd looking for `.qmd/index.yml` and, when it finds
 * one, uses `.qmd/index.sqlite` beside it. Anchoring the SDK to those same two
 * paths means both sides resolve to the same files by construction.
 */

/**
 * The search index is the most sensitive file this project writes, and it was
 * the one nothing tightened.
 *
 * `.qmd/index.sqlite` holds the CHUNK TEXT of every indexed document -- the
 * bodies, not just the titles and authors that memex.db keeps -- and QMD's SDK
 * creates it at the umask, 0644 on stock macOS. getDB() has always tightened
 * memex.db and its sidecars when it opens the handle -- once per process, so
 * once per command; the index got nothing, and the
 * stated mitigation (a 0700 clone directory) ran only inside `pnpm bootstrap`,
 * so an existing install that never re-ran the wizard kept a world-readable
 * corpus. Measured on one such install: 0644 index, 0755 .qmd, 0755 clone --
 * readable by any other local account.
 *
 * This runs from ensureQmdConfig(), which every command reaches through
 * getQmdStore(), so it applies on every run rather than once at install.
 */
function tightenIndex(): void {
  // .qmd and data/qmd-store only. The clone directory is the wizard's to set,
  // and silently re-chmodding somebody's repo root on every command reaches
  // further than this needs to: 0700 on the directory plus 0600 on the files
  // closes the exposure on its own, whatever the root's mode is.
  tighten(dirname(QMD_CONFIG_PATH), 0o700);
  tighten(QMD_STORE_DIR, 0o700);
  tighten(QMD_DB_PATH);
  tighten(`${QMD_DB_PATH}-wal`);
  tighten(`${QMD_DB_PATH}-shm`);
}

/**
 * What to do with an `.qmd/index.yml` that already exists.
 *
 * `refuse` is the important one and it is the DEFAULT for anything this
 * scanner cannot prove. See inspectQmdConfig() for why.
 */
type ConfigPlan =
  /** This project's collection is already declared. Nothing to write. */
  | { action: "declared" }
  /** A block mapping under `collections:`. Splice our entry in after line `at`. */
  | { action: "insert"; at: number; indent: string }
  /** Line `at` is `collections: {}`. Replace that one line with a block mapping. */
  | { action: "empty"; at: number }
  /** No top-level `collections:` key at all. Append one. */
  | { action: "append" }
  /** Shape not provable. Leave the file alone. */
  | { action: "refuse"; why: string };

/**
 * `key:` at the start of a block-mapping line, plain or quoted.
 *
 * The colon must be followed by whitespace or end-of-line, which is what makes
 * a key a key in YAML -- `url: https://x` has a colon in its VALUE and only
 * the first one counts, so the plain-key group is non-greedy.
 *
 * The indent group is `( *)` -- ASCII spaces only, deliberately NOT `\s`,
 * which would measure a leading BOM or NBSP as one level of indentation.
 * `hasNonSpaceIndent` refuses a file carrying those before this ever runs;
 * keeping the two in step is what stops an exotic blank reading as nesting.
 */
const YAML_KEY = /^( *)(?:"([^"]*)"|'([^']*)'|([^#\s].*?))\s*:(\s.*|)$/;

/**
 * A block sequence entry, which YAML_KEY would otherwise read as a mapping
 * key. `  - name: journal` matches it with the key `- name`, so a
 * `collections:` written as a sequence looked like a mapping of one child
 * called `- name`, and a root-level sequence looked like a plain top-level
 * mapping. Both then planned a splice that turned a file the real parser
 * accepts into one it rejects. Nothing this project writes is a sequence, so
 * the only right answer is to refuse and leave the file alone.
 */
const YAML_SEQUENCE_ITEM = /^ *-(\s|$)/;

/**
 * Does any line begin with whitespace that is not an ASCII space?
 *
 * `\s` in JavaScript matches a BOM (U+FEFF), NBSP, vertical tab, form feed
 * and the rest of the Unicode space family. YAML treats none of them as
 * indentation. So a file whose first byte is a UTF-8 BOM measured its
 * `collections:` line as INDENTED under `\s*`, the scan skipped it as
 * somebody's nested key, and `inspectQmdConfig` concluded the file had no
 * top-level `collections:` at all -- so `ensureQmdConfig` appended a second
 * one. YAML rejects duplicate keys, so qmd's `loadConfig` then threw
 * `Map keys must be unique` and every sync, qmd-update, status and MCP
 * search failed. It was self-concealing too: on the next run the BOM'd key
 * is still skipped and the appended key does declare the collection, so the
 * scan returns `declared`, returns early, and never repairs what it broke.
 *
 * Like a tab, any of these means our indent arithmetic is not describing the
 * same document the parser sees -- so refuse rather than guess, which is this
 * function's whole contract. Blank lines carry no indentation and a trailing
 * CR is a line ending, not indentation, so neither counts.
 */
function hasNonSpaceIndent(text: string): boolean {
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.trim() === "") continue;
    if (/^\s/.test(line) && !/^ /.test(line)) return true;
  }
  return false;
}

function keyNameOf(m: RegExpExecArray): string {
  return m[2] ?? m[3] ?? m[4] ?? "";
}

/** Unbalanced `{`/`[` means a flow collection continues onto another line. */
function flowBalance(s: string): number {
  let depth = 0;
  for (const ch of s) {
    if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") depth -= 1;
  }
  return depth;
}

/** Emit a path as YAML: bare when that is unambiguous, double-quoted otherwise. */
function yamlScalar(value: string): string {
  return /^[A-Za-z0-9_~./-][^:#]*$/.test(value) && !value.includes(": ")
    ? value
    : JSON.stringify(value);
}

/**
 * Decide, from the FILE'S STRUCTURE, whether this project's collection is
 * declared -- and if not, where an entry can be added without losing anything.
 *
 * The check this replaces was `readFileSync(...).includes(`${QMD_COLLECTION}:`)`,
 * and it was wrong in both directions.
 *
 * False positive: the literal `memex:` occurs in a collection named
 * `work-memex`, in a comment, and in any path containing it. The check passed
 * and the function returned early, leaving exactly the undeclared-collection
 * state it exists to catch -- verified against a config declaring only
 * `work-memex:`, which this project then never indexed into.
 *
 * False negative, and this is the one that bites: the literal's ABSENCE sent
 * the function on to writeFileSync, which rewrote the whole file. `.qmd/` is
 * gitignored and untracked, so it is in no commit and therefore in no backup
 * bundle. Verified: a config with two other collections, a `global_context`
 * and a `models` block came back as this project's three-line template, on an
 * ordinary `pnpm sync`, exit 0, no warning. The CLI finds this file by walking
 * up from its cwd -- which is how `qmd collection add` run anywhere in the
 * repo lands its declaration here -- so another collection in it is the
 * expected case, not an exotic one, and a hand-written `context:` map exists
 * nowhere else to restore from.
 *
 * So: no YAML library resolves from this package (`yaml` is in the lockfile
 * only as a transitive dep of @tobilu/qmd, and @tobilu/qmd's exports map does
 * not expose its config module), and adding one is not this change's to make.
 * What is here instead is a scanner over the subset we can reason about, whose
 * failure mode is `refuse` -- never write -- for anything outside it. The
 * asymmetry is deliberate: refusing leaves a config that may not declare us,
 * which `pnpm sync status` already catches loudly via the SQLite/QMD mismatch
 * and which is repaired by re-running one `qmd collection add`. Overwriting
 * destroys somebody's configuration with no undo.
 *
 * Indentation is what makes a line scan sound here rather than a hack. A block
 * scalar's content must be indented deeper than its key, so a key at indent 0
 * cannot be anything but a top-level key, and a line at exactly the child
 * indent under `collections:` cannot be the inside of a nested value.
 */
function inspectQmdConfig(text: string): ConfigPlan {
  const lines = text.split("\n");
  // Tabs are not legal YAML indentation; if one is in here, our indent
  // arithmetic is not describing the same document the parser sees.
  if (text.includes("\t")) return { action: "refuse", why: "tab characters" };
  // Same reasoning as the tab check. A BOM is the common one: editors add it
  // on save, and it sits immediately before the first key.
  if (hasNonSpaceIndent(text)) {
    return { action: "refuse", why: "a byte-order mark or non-ASCII blank" };
  }

  let at = -1;
  let rest = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    // A second document, or an explicit root, means "top level" is no longer
    // one unambiguous mapping.
    if (/^(---|\.\.\.)(\s|$)/.test(line)) {
      return { action: "refuse", why: "a document marker" };
    }
    if (YAML_SEQUENCE_ITEM.test(line)) {
      return { action: "refuse", why: `a block sequence at line ${i + 1}` };
    }
    const m = YAML_KEY.exec(line);
    if (!m) {
      // Deeper lines are somebody's value and none of our business. A line at
      // indent 0 that is not a key means this is not a plain block mapping.
      if (!/^ /.test(line)) {
        return { action: "refuse", why: `line ${i + 1} is not a block-mapping key` };
      }
      continue;
    }
    const inlineValue = m[5] ?? "";
    if ((m[1] ?? "").length !== 0) continue;
    if (flowBalance(inlineValue) !== 0) {
      return { action: "refuse", why: `a flow collection spanning line ${i + 1}` };
    }
    if (keyNameOf(m) !== "collections") continue;
    if (at !== -1) return { action: "refuse", why: "two top-level `collections:` keys" };
    at = i;
    rest = /^\s*#/.test(inlineValue) ? "" : inlineValue.trim();
  }

  if (at === -1) return { action: "append" };
  if (rest === "{}" || rest === "{ }") return { action: "empty", at };
  // A scalar, an alias, a block scalar, or a non-empty flow mapping. Merging
  // into any of those by hand is how configs get mangled.
  if (rest !== "") return { action: "refuse", why: "`collections:` is not a block mapping" };

  let childIndent = -1;
  const declared: string[] = [];
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.trim() === "") continue;
    if (/^\s*#/.test(line)) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) break; // the next top-level key ends the block
    if (childIndent === -1) childIndent = indent;
    if (indent < childIndent) {
      return { action: "refuse", why: `inconsistent indentation at line ${i + 1}` };
    }
    if (indent > childIndent) continue; // a collection's own fields
    if (YAML_SEQUENCE_ITEM.test(line)) {
      return { action: "refuse", why: `a block sequence at line ${i + 1}` };
    }
    const m = YAML_KEY.exec(line);
    if (!m) return { action: "refuse", why: `line ${i + 1} under \`collections:\` is not a key` };
    if (flowBalance(m[5] ?? "") !== 0) {
      return { action: "refuse", why: `a flow collection spanning line ${i + 1}` };
    }
    declared.push(keyNameOf(m));
  }

  if (declared.includes(QMD_COLLECTION)) return { action: "declared" };
  return { action: "insert", at, indent: childIndent === -1 ? "  " : " ".repeat(childIndent) };
}

/** This project's collection, as YAML lines at the given indent. */
function collectionBlock(indent: string): string[] {
  return [
    `${indent}${QMD_COLLECTION}:`,
    `${indent}${indent}path: ${yamlScalar(QMD_STORE_DIR)}`,
    `${indent}${indent}pattern: "**/*.md"`,
  ];
}

/**
 * Write `.qmd/index.yml` if absent, so the CLI and the SDK agree from run one.
 *
 * The chmod on the already-exists path is not redundant. `pnpm bootstrap`
 * runs `qmd init`, which writes this file at the CLI's umask (0644 on stock
 * macOS) BEFORE anything here runs, and this function then returned early --
 * so on a wizard install, the one install everybody does, the mode below
 * never applied. Tightening what we find costs a syscall and makes the
 * documented mode true on every path. A chmod we are not allowed to make
 * (someone else's file) is not worth failing a sync over.
 */
/**
 * Write the config in one step, so a crash cannot leave a half-written one.
 *
 * The splice path above rebuilds somebody's whole file in memory and writes
 * it back over itself. A plain `writeFileSync` truncates first, so a crash,
 * a full disk or a SIGTERM between truncate and the last byte leaves a
 * TRUNCATED config -- and the thing most likely to be cut off is the tail,
 * which is where other people's collections and their `context:` prose live.
 * `.qmd/` is gitignored, so there is no commit and no backup bundle to
 * restore from. That is the same unrecoverable loss the splice exists to
 * prevent, reached by a different route.
 *
 * `renameSync` within one directory is atomic: a reader sees the old file or
 * the new one, never a partial. The temp file carries 0600 from creation, so
 * the content is never briefly world-readable, and rename keeps that mode --
 * which also makes this the only write path that does not need `tighten`
 * afterwards.
 */
function writeConfigAtomically(text: string): void {
  const tmp = `${QMD_CONFIG_PATH}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, QMD_CONFIG_PATH);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function ensureQmdConfig(): void {
  // 0700 on CREATION, not only afterwards.
  //
  // Be honest about what the mode argument buys on its own: tightenIndex()
  // runs on the next line and chmods both of these, so removing `mode` here
  // changes nothing an assertion in this package can see. A mutation that
  // drops it passes every test, and that is correct rather than a gap.
  //
  // It stays because creating a directory 0755 and narrowing it a moment
  // later is a window, however short, and because the ORDER is the part that
  // was actually wrong: tightenIndex() can only tighten what already exists,
  // so before it ran here, a clone with no .qmd got the directory at the
  // umask and kept it until the NEXT command -- across the whole first sync,
  // the run that writes the corpus. Measured on a fresh sandbox at umask 022:
  // run 1 left .qmd 0755 and index.sqlite 0644; run 2 fixed both. The test
  // "a clone with no .qmd comes out 0700/0600 on the FIRST run" pins that.
  mkdirSync(QMD_STORE_DIR, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(QMD_CONFIG_PATH), { recursive: true, mode: 0o700 });
  tightenIndex();
  if (existsSync(QMD_CONFIG_PATH)) {
    tighten(QMD_CONFIG_PATH);
    // Present is not the same as USABLE. `qmd init` writes `collections: {}`,
    // and setup.ts runs `qmd init` and `qmd collection add` as two separate
    // calls -- when the second one fails it prints a warning and returns
    // false, leaving a config that exists and declares nothing. Returning here
    // on existence alone made that permanent: every sync afterwards reported
    // indexed=0, qmdIndexedCount() returned 0, and no search ever returned
    // anything, while this function reported success. `status` does catch it
    // with the SQLite/QMD mismatch, but the header of this module claimed the
    // failure was structurally impossible, and it was not.
    let text: string;
    try {
      text = readFileSync(QMD_CONFIG_PATH, "utf8");
    } catch (err) {
      // Unreadable is NOT a licence to rewrite. A file we cannot read is a
      // file whose contents we cannot weigh, and the previous code's "fall
      // through and rewrite rather than trust it" traded an unknown config for
      // a certainly-destroyed one. Say so instead; `pnpm sync status` is what
      // turns the resulting indexed=0 into a visible failure.
      console.warn(
        `[qmd] could not read ${QMD_CONFIG_PATH} (${String(err)}); leaving it alone. ` +
          `If searches return nothing, declare the \`${QMD_COLLECTION}\` collection by hand.`,
      );
      return;
    }

    const plan = inspectQmdConfig(text);
    if (plan.action === "declared") return;
    if (plan.action === "refuse") {
      console.warn(
        `[qmd] ${QMD_CONFIG_PATH} may not declare the \`${QMD_COLLECTION}\` collection, and its ` +
          `shape could not be read safely (${plan.why}), so we cannot tell; leaving it alone ` +
          `rather than ` +
          `overwriting it. Run \`qmd collection add ${QMD_STORE_DIR} --name ${QMD_COLLECTION}\` ` +
          "or add the entry by hand.",
      );
      return;
    }

    // Everything below splices into the EXISTING text. Other collections,
    // their contexts, global_context and models all survive byte for byte --
    // the previous writeFileSync did not, and that is the defect with no undo.
    const lines = text.split("\n");
    if (plan.action === "append") {
      while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      lines.push("collections:", ...collectionBlock("  "), "");
    } else if (plan.action === "empty") {
      lines.splice(plan.at, 1, "collections:", ...collectionBlock("  "));
    } else {
      lines.splice(plan.at + 1, 0, ...collectionBlock(plan.indent));
    }
    writeConfigAtomically(lines.join("\n"));
    return;
  }

  writeConfigAtomically(
    [
      "# Shared by the QMD SDK (packages/shared) and the qmd CLI / MCP server.",
      "# The CLI discovers this file by walking up from its working directory.",
      "collections:",
      ...collectionBlock("  "),
      "",
    ].join("\n"),
  );
}

let storePromise: Promise<QMDStore> | null = null;

export function getQmdStore(): Promise<QMDStore> {
  if (!storePromise) {
    ensureQmdConfig();
    // Again AFTER createStore, because createStore is what brings
    // index.sqlite and its sidecars into existence on a fresh clone -- the
    // pass above had nothing to chmod. The directory is already 0700 by then,
    // so this closes the window rather than merely shortening it.
    // .catch AFTER .then, not .then(onOk, onErr): chained, it also catches a
    // throw out of the success handler. tightenIndex() cannot throw today
    // because tighten() swallows everything, but a guarantee that depends on
    // another function's internals is not one.
    storePromise = createStore({ dbPath: QMD_DB_PATH, configPath: QMD_CONFIG_PATH })
      .then((store) => {
        tightenIndex();
        return store;
      })
      .catch((err: unknown) => {
        // Do not memoize the failure. `pnpm sync mcp --http` runs for days,
        // and a rejected promise left in here meant every later search
        // re-awaited the same error -- one transient open failure and the
        // server answers nothing until somebody restarts it.
        storePromise = null;
        throw err;
      });
  }
  return storePromise;
}

export async function closeQmdStore(): Promise<void> {
  if (!storePromise) return;
  const store = await storePromise;
  storePromise = null;
  await store.close();
}

/**
 * Index, then embed. These are two separate calls and the order matters:
 * embed() only processes documents that are already indexed, so calling it
 * without a preceding update() embeds nothing and reports success.
 */
export async function qmdUpdate(opts: { embed?: boolean } = {}): Promise<UpdateResult> {
  const store = await getQmdStore();
  const result = await store.update();
  console.log(
    `[qmd] indexed=${result.indexed} updated=${result.updated} unchanged=${result.unchanged} ` +
      `removed=${result.removed} needsEmbedding=${result.needsEmbedding}`,
  );
  if (opts.embed !== false && result.needsEmbedding > 0) {
    // Local embeddings via node-llama-cpp. No API key, nothing leaves the machine.
    const embedded = await store.embed({ chunkStrategy: "auto" });
    console.log(`[qmd] embedded ${JSON.stringify(embedded)}`);
  }
  return result;
}

/**
 * How many indexed documents still have no vectors.
 *
 * This is the number that answers "did embedding finish", and it is NOT the
 * one `status` used to print. Indexing and embedding are separate passes:
 * `update()` indexes, `embed()` vectorises what `update()` indexed, and the
 * document counts agree the moment indexing is done — hours before embedding
 * is, and permanently if embedding never finishes.
 *
 * It does not always finish. QMD caps one embedding session at 30 minutes
 * (`maxDuration` in its store), so a first backfill of a large corpus ends
 * with `⚠ Session expired — skipping remaining document batches` and a partly
 * embedded index. Nothing errors, the sync exits 0, and search quietly falls
 * back to keyword-only for whatever is left — which is the exact failure this
 * project's status command exists to make loud.
 */
export async function qmdEmbeddingBacklog(): Promise<number> {
  const store = await getQmdStore();
  return (await store.getIndexHealth()).needsEmbedding;
}

/**
 * Document count QMD believes it has indexed — compared against SQLite by `status`.
 *
 * Uses active_count, not a row count. QMD soft-deletes, so `SELECT COUNT(*)
 * FROM documents` in the index includes tombstones and reads far above the
 * real corpus — which repeatedly looked like stale-index corruption when it
 * was nothing of the kind.
 */
export async function qmdIndexedCount(): Promise<number> {
  const store = await getQmdStore();
  const collections = await store.listCollections();
  return collections
    .filter((c) => c.name === QMD_COLLECTION)
    .reduce((sum, c) => sum + c.active_count, 0);
}
