import assert from "node:assert/strict";
import { test } from "node:test";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { QMD_COLLECTION } from "./paths.js";
import { documentPath, makeDocumentId, qmdDisplayPath } from "./qmd-export.js";

/**
 * These expectations are QMD's, not ours: they were read back out of
 * .qmd/index.sqlite for real documents. A QMD upgrade that changes how it
 * normalises a filename breaks `list` → `get`, and this is the cheapest place
 * to notice.
 */
test("qmdDisplayPath matches the spelling QMD indexes", () => {
  assert.equal(
    qmdDisplayPath("gmail", "gmail_18e13d15bc6225bf"),
    "memex/gmail/gmail-18e13d15bc6225bf.md",
  );
  // Underscore and the dash beside it collapse to one dash.
  assert.equal(
    qmdDisplayPath("google-chat", "google-chat_spaces-_cd288AAAAE-2025-06-19"),
    "memex/google-chat/google-chat-spaces-cd288AAAAE-2025-06-19.md",
  );
  // The id already ends in `.md`; only the appended extension survives as one.
  assert.equal(
    qmdDisplayPath("notes", "notes_2026-07-26.md"),
    "memex/notes/notes-2026-07-26-md.md",
  );
  // A run of separators collapses to a single dash, however long it is.
  assert.equal(
    qmdDisplayPath("google-calendar", "google-calendar__60q30c1g60o30e1i-4173646b"),
    "memex/google-calendar/google-calendar-60q30c1g60o30e1i-4173646b.md",
  );
});

// --- makeDocumentId: one source id, one document id -------------------------

/**
 * Source ids that the slug maps onto the SAME string.
 *
 * `replace(/[^A-Za-z0-9._-]+/g, "-")` collapses every run of disallowed
 * characters to a single dash, so each pair below is indistinguishable after
 * substitution. While the readable fast path was taken on slug LENGTH alone,
 * both members of a pair came back with one id — and `UPSERT_DOCUMENT_SQL` is
 * `ON CONFLICT(id) DO UPDATE` that never touches `source_id`, so the second
 * document overwrote the first with no error, keeping the loser's `source_id`
 * and `url` under the winner's title and body.
 *
 * The left-hand member needs substitution; the right-hand one is already
 * clean, which is what makes the pair a collision rather than two hashes.
 */
const COLLIDING_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["2026/q1.md", "2026-q1.md"],
  ["2026 q1.md", "2026-q1.md"],
  ["weekly review.md", "weekly-review.md"],
  ["spaces/AAACd/2026-06-19", "spaces-AAACd-2026-06-19"],
  ["plan (v2).md", "plan-v2-.md"],
  ["Q1   plan", "Q1-plan"],
  ["notes/2026/q1.md", "notes-2026-q1.md"],
];

test("source ids that slug the same still get different document ids", () => {
  for (const [dirty, clean] of COLLIDING_PAIRS) {
    assert.notEqual(
      makeDocumentId("notes", dirty),
      makeDocumentId("notes", clean),
      `${JSON.stringify(dirty)} and ${JSON.stringify(clean)} share a document id, so ` +
        `one of the two documents silently overwrites the other`,
    );
  }

  // The same thing said once across the whole set: N distinct source ids have
  // to produce N distinct ids, not N-1 with a survivor.
  const sources = [...new Set(COLLIDING_PAIRS.flat())];
  const ids = new Set(sources.map((s) => makeDocumentId("notes", s)));
  assert.equal(ids.size, sources.length, `${sources.length} source ids collapsed to ${ids.size} ids`);
});

test("three source ids that slug alike stay three documents", () => {
  // `notes` is the source this bit hardest: its ids are human filenames, and
  // it is the one source that cannot be re-fetched from Google.
  const ids = new Set(
    ["2026/q1.md", "2026 q1.md", "2026-q1.md"].map((s) => makeDocumentId("notes", s)),
  );
  assert.equal(ids.size, 3);
});

test("a source id needing no substitution keeps its readable id", () => {
  // The other half of the fix, and the reason it is `slug === sourceId` rather
  // than "always hash": ids that were already filesystem-safe must not churn,
  // or every existing document in the corpus is re-keyed on upgrade.
  assert.equal(makeDocumentId("gmail", "18e13d15bc6225bf"), "gmail_18e13d15bc6225bf");
  assert.equal(makeDocumentId("notes", "2026-q1.md"), "notes_2026-q1.md");
  assert.equal(
    makeDocumentId("google-drive", "1AbC_dEf-GhIjKlMnOpQrStUvWxYz0123456789"),
    "google-drive_1AbC_dEf-GhIjKlMnOpQrStUvWxYz0123456789",
  );

  // No hash tail anywhere on that path: the id is exactly the source id.
  for (const clean of ["2026-q1.md", "weekly-review.md", "Q1-plan"]) {
    assert.equal(makeDocumentId("notes", clean), `notes_${clean}`);
  }
});

test("the hashed id is stable for the same input and varies with it", () => {
  const first = makeDocumentId("notes", "weekly review.md");
  assert.equal(first, makeDocumentId("notes", "weekly review.md"), "ids must be deterministic");

  // Different source type, same source id: different document, different id.
  assert.notEqual(first, makeDocumentId("gmail", "weekly review.md"));

  // A one-character difference that the slug erases still has to survive.
  assert.notEqual(first, makeDocumentId("notes", "weekly  review.md"));

  // Long ids take the same tailed path, and the tail — not the truncated
  // slug — is what keeps them apart past the 64-character cut.
  const prefix = "a".repeat(70);
  assert.notEqual(makeDocumentId("gmail", `${prefix}-one`), makeDocumentId("gmail", `${prefix}-two`));
});

test("every document id stays filesystem-safe", () => {
  const sources = [
    ...COLLIDING_PAIRS.flat(),
    "../../etc/passwd",
    "spaces/AAACd/2026-06-19",
    "a".repeat(200),
    "..",
    ".",
    "  leading and trailing  ",
    "héllo wörld.md",
  ];
  for (const s of sources) {
    const id = makeDocumentId("notes", s);
    assert.match(
      id,
      /^[A-Za-z0-9._-]+$/,
      `${JSON.stringify(s)} produced ${JSON.stringify(id)}, which is not safe as a filename`,
    );
    assert.ok(!id.includes("/") && !id.includes(sep), `${JSON.stringify(id)} can escape its directory`);
    assert.ok(id.length > 0);
  }
});

/**
 * `documentPath` is `join(QMD_STORE_DIR, sourceType, id + ".md")` — it takes
 * the ID, so it inherits whatever makeDocumentId decides. Two documents with
 * one id were also two documents with ONE FILE on disk, the later export
 * overwriting the earlier.
 *
 * `qmdDisplayPath` is checked too because it normalises further than the
 * filename does (every non-alphanumeric run collapses, `.` included), so a
 * pair that is distinct on disk could still land on one path in QMD's index —
 * which is the spelling `get` resolves.
 */
test("distinct ids stay distinct through documentPath and qmdDisplayPath", () => {
  for (const [dirty, clean] of COLLIDING_PAIRS) {
    const a = makeDocumentId("notes", dirty);
    const b = makeDocumentId("notes", clean);
    assert.notEqual(
      documentPath("notes", a),
      documentPath("notes", b),
      `${JSON.stringify(dirty)} and ${JSON.stringify(clean)} export to one file`,
    );
    assert.notEqual(
      qmdDisplayPath("notes", a),
      qmdDisplayPath("notes", b),
      `${JSON.stringify(dirty)} and ${JSON.stringify(clean)} land on one path in QMD's index`,
    );
  }

  // And the file lands under the source directory rather than beside it.
  const escaping = makeDocumentId("notes", "../../etc/passwd");
  const path = documentPath("notes", escaping);
  assert.equal(basename(dirname(path)), "notes");
  assert.equal(basename(path), `${escaping}.md`);
});

/**
 * `___` is a FOLDER SEPARATOR to QMD, and it applies that split before any
 * other normalisation — the first line of its own `handelize()`, read out of
 * `@tobilu/qmd`'s `store.js`.
 *
 * Miss it and nothing looks wrong: `qmdDisplayPath` returns a perfectly
 * plausible flat path while QMD has the document filed under a nested one, so
 * `get` cannot resolve it and the caller is told the document does not exist.
 * Drive ids are base64url, which includes `_`, so three in a row is reachable
 * rather than theoretical.
 *
 * A single `_` must still collapse to `-` and NOT split, which is the half a
 * naive "replace underscores with slashes" fix gets wrong in the other
 * direction.
 */
test("three underscores nest the path, one underscore does not", () => {
  assert.equal(
    qmdDisplayPath("google-drive", "google-drive_abc___def"),
    "memex/google-drive/google-drive-abc/def.md",
    "`___` must become a folder separator",
  );
  assert.equal(
    qmdDisplayPath("google-drive", "google-drive_abc_XYZ"),
    "memex/google-drive/google-drive-abc-XYZ.md",
    "a single `_` must collapse to `-`, not split",
  );
  // Case is preserved: handelize's class is letters and digits, so an
  // uppercase run survives. A lowercasing "tidy-up" here would break `get`.
  assert.ok(qmdDisplayPath("google-drive", "google-drive_abc_XYZ").endsWith("XYZ.md"));
});

/**
 * A DIFFERENTIAL against QMD's real `handelize`, not a table of fixtures.
 *
 * The fixtures above were copied out of a live `.qmd/index.sqlite`, which
 * makes them real but also makes them a snapshot: they cannot say anything
 * about an id shape that corpus happened not to contain. That gap is not
 * hypothetical — it is how a trailing `___` went unnoticed. Ours flattened to
 * `…/google-drive-x.md` while QMD indexed `…/google-drive-x/.md`, so `get`
 * could not resolve the document by any path a caller could construct, and
 * `mcp-server.ts`'s disk read failed with QMD's fuzzy `LIKE '%' || path`
 * fallback unable to match either.
 *
 * Running the real implementation removes the need to guess. If a QMD upgrade
 * changes the normalisation, this fails on the next `pnpm install` rather than
 * silently breaking `list` → `get` in production.
 */
const QMD_STORE_JS = pathToFileURL(
  join(dirname(fileURLToPath(import.meta.url)), "..", "node_modules", "@tobilu", "qmd", "dist", "store.js"),
).href;

test("qmdDisplayPath agrees with QMD's own handelize across id shapes", async () => {
  // Not a bare specifier: @tobilu/qmd declares no `exports` main, so
  // `import "@tobilu/qmd/dist/store.js"` throws ERR_PACKAGE_PATH_NOT_EXPORTED.
  // The package is a declared dependency of this package, so pnpm guarantees
  // the symlink this path walks.
  const { handelize } = (await import(QMD_STORE_JS)) as { handelize: (p: string) => string };
  assert.equal(typeof handelize, "function", "could not load QMD's handelize — test is vacuous");

  const ids = [
    // Real shapes, one per source.
    "gmail_18e13d15bc6225bf",
    "google-chat_spaces-_cd288AAAAE-2025-06-19",
    "notes_2026-07-26.md",
    "google-calendar__60q30c1g60o30e1i-4173646b",
    "google-drive_1a2B3c-4D5e_6F7g",
    // Underscore runs: interior, leading, and the trailing case that broke.
    "google-drive_abc___def",
    "google-drive_abc___def___ghi",
    "google-drive_abc___",
    "google-drive_abc____",
    "google-drive_abc___-",
    "google-drive_abc___.",
    "google-drive___abc",
    // Hash-tailed ids, which is what makeDocumentId now emits for anything
    // needing substitution.
    makeDocumentId("google-chat", "spaces/AAAAcd288/2026-03-12"),
    makeDocumentId("notes", "2026/q1.md"),
    makeDocumentId("notes", "a b/c.md"),
  ];

  const mismatches: string[] = [];
  let compared = 0;
  for (const id of ids) {
    let expected: string;
    try {
      // handelize takes the FILENAME, which is what is on disk: `<id>.md`.
      expected = `${QMD_COLLECTION}/${"google-drive"}/${handelize(`${id}.md`)}`;
    } catch {
      // handelize rejects a path with no usable filename content. Such an id
      // could never be indexed at all, so there is nothing to agree about.
      continue;
    }
    compared++;
    const actual = qmdDisplayPath("google-drive", id);
    if (actual !== expected) mismatches.push(`${id}\n    ours: ${actual}\n     qmd: ${expected}`);
  }

  assert.ok(compared >= 10, `only ${compared} ids were comparable — the corpus is too thin`);
  assert.deepEqual(
    mismatches,
    [],
    `qmdDisplayPath disagrees with handelize, so these documents are unreachable by ` +
      `\`get\`:\n  ${mismatches.join("\n  ")}`,
  );
});
