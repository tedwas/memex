import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureSharedIsBuilt } from "../testing/shared-build.js";

/**
 * The pass must hand `insertEntityMentionsBatch` the documents it SCANNED, not
 * just the ones that matched.
 *
 * `sqlite.test.ts` already proves the primitive honours `scannedDocumentIds`.
 * What it cannot prove is that the one production caller passes it — and
 * dropping that second argument here is invisible to every other test in this
 * package, because they all assert on documents that still match. The failure
 * only shows up on the re-scan: `scanEntityMentions` is a FULL rebuild, so a
 * document whose text stopped mentioning an entity must lose its row. Without
 * the scanned ids the delete covers only documents that matched on THIS pass,
 * so the stale row is never revisited by anything — nothing else writes that
 * table — and the entity reads as present in a document whose text does not
 * contain it. `list person:"…"` and the entity graph both go on answering with
 * it, every 15 minutes, for ever.
 *
 * Two documents rather than one: a pass that simply wiped the table on every
 * run would satisfy the "row is gone" half on its own.
 */
ensureSharedIsBuilt();

const sandbox = mkdtempSync(join(tmpdir(), "memex-mentions-stale-"));
const notesDir = join(sandbox, "data", "qmd-store", "notes");
mkdirSync(notesDir, { recursive: true });
writeFileSync(join(sandbox, "data", "config.json"), JSON.stringify({ timezone: "America/New_York" }));
// Not mentioned in either document. It exists only so the pass has a people
// graph to load; an entity list that ends up empty makes scanEntityMentions
// return early, and then this file would prove nothing.
writeFileSync(
  join(sandbox, "data", "people-graph.json"),
  JSON.stringify([{ name: "Ada Okafor", email: "ada@corp.com" }]),
);
writeFileSync(
  join(sandbox, "data", "entities.json"),
  JSON.stringify({ clients: [{ name: "Northwind", aliases: [] }], initiatives: [] }),
);

const renamed = join(notesDir, "notes_renamed.md");
const steady = join(notesDir, "notes_steady.md");
writeFileSync(renamed, "Kickoff call with Northwind about the migration.\n");
writeFileSync(steady, "Northwind signed the statement of work.\n");
process.env.MEMEX_ROOT = sandbox;

after(() => rmSync(sandbox, { recursive: true, force: true }));

const { scanEntityMentions } = await import("./entity-mentions.js");
const { upsertDocument, getDB } = await import("@memex/shared/server");

for (const [id, source] of [
  ["notes_renamed", "renamed.md"],
  ["notes_steady", "steady.md"],
]) {
  upsertDocument({
    id: id!,
    source_type: "notes",
    source_id: source!,
    title: id!,
    url: null,
    author: "You",
    content_hash: null,
    doc_date: "2026-11-02T09:00:00-04:00",
    metadata: "{}",
  });
}

/** The pass, with its log line swallowed. */
function scan(): void {
  const log = console.log;
  console.log = () => {};
  try {
    scanEntityMentions();
  } finally {
    console.log = log;
  }
}

const mentionedDocs = (): string[] =>
  (
    getDB()
      .prepare("SELECT DISTINCT document_id FROM entity_mentions WHERE entity = ? ORDER BY document_id")
      .all("Northwind") as { document_id: string }[]
  ).map((r) => r.document_id);

test("a re-scan clears the mention of a document whose text no longer has it", () => {
  scan();
  assert.deepEqual(
    mentionedDocs(),
    ["notes_renamed", "notes_steady"],
    "the first pass did not record the mentions, so the rest proves nothing",
  );

  // The body stops mentioning Northwind. Same thing a client rename, a dropped
  // alias or a re-export under a new redaction does to the exported markdown.
  writeFileSync(renamed, "Kickoff call about the migration.\n");

  scan();

  assert.deepEqual(
    mentionedDocs(),
    ["notes_steady"],
    "notes_renamed was scanned and matched nothing, so its stale row must be gone — " +
      "scanEntityMentions has to pass the ids it scanned, not only the ones that matched",
  );
});
