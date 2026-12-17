import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureSharedIsBuilt } from "../testing/shared-build.js";

/**
 * What the counters in the `[entity-mentions]` line actually mean.
 *
 * They used to be labelled `new=`, under a comment promising that a second
 * pass over the same corpus was a no-op. Neither is true: the batch insert
 * deletes every scanned document's rows and writes them again, so the number
 * is the same on every run and none of it is new. Anyone reading `new=0` would
 * have concluded the pass found nothing to do; anyone reading a steady
 * `new=20000` would have concluded it was duplicating rows.
 */
ensureSharedIsBuilt();

const sandbox = mkdtempSync(join(tmpdir(), "memex-mentions-test-"));
mkdirSync(join(sandbox, "data", "qmd-store", "notes"), { recursive: true });
writeFileSync(join(sandbox, "data", "config.json"), JSON.stringify({ timezone: "America/New_York" }));
writeFileSync(
  join(sandbox, "data", "people-graph.json"),
  JSON.stringify([{ name: "Ada Okafor", email: "ada@corp.com" }]),
);
// "Ada Okafor" is deliberately BOTH a person and a client. buildTrackedEntities
// concatenates the three registries without de-duplicating, so that is two
// patterns matching the same document and colliding on
// (entity, document_id, mention_date) -- the one thing the printed number can
// still tell you, now that nothing it counts is new.
writeFileSync(
  join(sandbox, "data", "entities.json"),
  JSON.stringify({
    clients: [
      { name: "Northwind", aliases: [] },
      { name: "Ada Okafor", aliases: [] },
    ],
    initiatives: [],
  }),
);
writeFileSync(
  join(sandbox, "data", "qmd-store", "notes", "notes_kickoff.md"),
  "Ada Okafor met Northwind today to talk about the migration.\n",
);
process.env.MEMEX_ROOT = sandbox;

after(() => rmSync(sandbox, { recursive: true, force: true }));

const { scanEntityMentions } = await import("./entity-mentions.js");
const { upsertDocument } = await import("@memex/shared/server");

upsertDocument({
  id: "notes_kickoff",
  source_type: "notes",
  source_id: "kickoff.md",
  title: "Kickoff",
  url: null,
  author: "You",
  content_hash: null,
  doc_date: "2026-11-02T09:00:00-04:00",
  metadata: "{}",
});

/** Run the pass with console.log captured. */
function run(): { result: { scanned: number; inserted: number }; log: string } {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  try {
    return { result: scanEntityMentions(), log: lines.join("\n") };
  } finally {
    console.log = log;
  }
}

test("the log line reports rows inserted, and says so", () => {
  const { result, log } = run();
  // Three patterns hit; two rows survive, because the person and the client
  // share a name and therefore a conflict key.
  assert.equal(result.scanned, 1);
  assert.equal(result.inserted, 2);
  assert.equal(log, "[entity-mentions] scanned=1 matched=3 inserted=2");
  assert.ok(!log.includes("new="), `"new=" is a claim this pass cannot make: ${log}`);
});

test("a second pass over the same corpus writes the same rows again", () => {
  // Not a no-op. Every scanned document's rows are deleted and re-inserted, so
  // the count is identical rather than zero -- which is precisely why calling
  // it `new=` was wrong.
  const first = run();
  const second = run();
  assert.equal(second.result.inserted, first.result.inserted);
  assert.equal(second.result.inserted, 2);
  assert.equal(second.log, first.log);
});
