import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureSharedIsBuilt } from "../testing/shared-build.js";

/**
 * An entity name inside an EMAIL ADDRESS is not a mention of that entity.
 *
 * This pass built its own `(?<!\w)…(?!\w)`, which is the right boundary for
 * prose and the wrong one beside an address: `@`, `.` and `+` are not word
 * characters, so a tracked person called "Al" collected a row from every
 * `bob.al@x.com`, and a client aliased "Acme" from every `sales@acme.com`.
 *
 * Those rows are not inert. They feed `buildRelationships` and
 * `entity_profiles`, and `sqlite.ts` filters Chat with `entity LIKE :person`
 * against this table — so "who talked to Al" answered with documents Al was
 * never in, which is the confident wrong answer a knowledge base is worst at.
 *
 * Its own sandbox rather than a case bolted onto `entity-mentions.test.ts`:
 * that file asserts exact `scanned=`/`matched=`/`inserted=` counts and an
 * exact log line, so another document in the same store would break it for a
 * reason unrelated to what it tests.
 */
ensureSharedIsBuilt();

const sandbox = mkdtempSync(join(tmpdir(), "memex-mentions-addr-"));
mkdirSync(join(sandbox, "data", "qmd-store", "notes"), { recursive: true });
writeFileSync(join(sandbox, "data", "config.json"), JSON.stringify({ timezone: "America/New_York" }));
// A person whose name is a substring of the addresses below, which is the
// whole point — with a name that is not, the test passes either way.
writeFileSync(
  join(sandbox, "data", "people-graph.json"),
  JSON.stringify([{ name: "Al", email: "al@x.com" }]),
);
writeFileSync(
  join(sandbox, "data", "entities.json"),
  JSON.stringify({ clients: [{ name: "Acme", aliases: [] }], initiatives: [] }),
);

// Addresses only. No prose mention of either entity anywhere in this document.
writeFileSync(
  join(sandbox, "data", "qmd-store", "notes", "notes_addresses.md"),
  [
    "Forwarded from sales@acme.com and cc bob.al@x.com.",
    "The alias news+acme@mailer.com bounced; try al@x.company instead.",
    "Also x@sub.al.com and x@acme.io.",
  ].join("\n") + "\n",
);
process.env.MEMEX_ROOT = sandbox;

after(() => rmSync(sandbox, { recursive: true, force: true }));

const { scanEntityMentions } = await import("./entity-mentions.js");
const { upsertDocument, getDB } = await import("@memex/shared/server");

upsertDocument({
  id: "notes_addresses",
  source_type: "notes",
  source_id: "addresses.md",
  title: "Forwards",
  url: null,
  author: "You",
  content_hash: null,
  doc_date: "2026-11-02T09:00:00-04:00",
  metadata: "{}",
});

test("an entity name inside an email address produces no mention row", () => {
  const silence = console.log;
  console.log = () => {};
  let result: { scanned: number; inserted: number };
  try {
    result = scanEntityMentions();
  } finally {
    console.log = silence;
  }

  assert.equal(result.scanned, 1, "the document was not scanned, so this proves nothing");

  const rows = getDB()
    .prepare("SELECT entity, snippet FROM entity_mentions WHERE document_id = ?")
    .all("notes_addresses") as { entity: string; snippet: string }[];

  assert.deepEqual(
    rows,
    [],
    "an address was read as a mention. Every hit here becomes a relationship, an " +
      "entity_profile entry, and a Chat result for someone who never appeared: " +
      JSON.stringify(rows),
  );
});

test("the same entities still match in ordinary prose", () => {
  // The other half: a guard that matched nothing would pass the test above.
  writeFileSync(
    join(sandbox, "data", "qmd-store", "notes", "notes_prose.md"),
    "Al met Acme today, and Acme signed.\n",
  );
  upsertDocument({
    id: "notes_prose",
    source_type: "notes",
    source_id: "prose.md",
    title: "Meeting",
    url: null,
    author: "You",
    content_hash: null,
    doc_date: "2026-11-03T09:00:00-04:00",
    metadata: "{}",
  });

  const silence = console.log;
  console.log = () => {};
  try {
    scanEntityMentions();
  } finally {
    console.log = silence;
  }

  const entities = (
    getDB()
      .prepare("SELECT DISTINCT entity FROM entity_mentions WHERE document_id = ? ORDER BY entity")
      .all("notes_prose") as { entity: string }[]
  ).map((r) => r.entity);

  assert.deepEqual(entities, ["Acme", "Al"], "prose mentions stopped matching");
});
