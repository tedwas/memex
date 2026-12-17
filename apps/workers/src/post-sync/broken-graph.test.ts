import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureSharedIsBuilt } from "../testing/shared-build.js";

/**
 * A people graph that is PRESENT but unparseable must not empty the tables.
 *
 * `parsePeopleGraph` degrades to `[]` rather than throwing, which is right for
 * a search path — one trailing comma in a hand-edited file should not take the
 * sync down. It is wrong for the two passes that REPLACE a whole table from
 * the graph, and the non-empty guard on those replaces does not catch it:
 * clients and initiatives come from `data/entities.json`, a different file, so
 * the derived set is non-empty while every person in it is gone.
 *
 * Measured before the fix: add one trailing comma and the next post-sync run
 * printed `[entity-profiles] 2 profiles` and deleted both people. On the
 * 15-minute scheduler that happens unattended.
 */

ensureSharedIsBuilt();

const WORKERS_PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const sandboxes: string[] = [];
after(() => {
  for (const s of sandboxes) rmSync(s, { recursive: true, force: true });
});

const GOOD_GRAPH = JSON.stringify([
  { name: "Ada Okafor", email: "ada.okafor@example.com", role: "Director", initiatives: ["Billing"] },
  { name: "Sam Whitfield", email: "sam@example.com", role: "Engineer" },
]);

// One real meeting, so the broken run still derives SOMETHING. Without it the
// derivation is empty and the existing non-empty guard catches the case for
// unrelated reasons -- the test would pass with the fix reverted.
const SEED_MEETING = [
  "s.upsertUnifiedMeetingsBatch([{ meeting_id: 'm1', title: 'Billing sync',",
  "  start_time: '2026-01-01T10:00:00Z', end_time: null, calendar_event_id: 'e1',",
  "  transcript_doc_id: null, participants: JSON.stringify(['ada.okafor@example.com']),",
  "  location: null, notes_url: null }]);",
].join("\n");
// One trailing comma. The classic hand-edit on a hand-curated file.
const BROKEN_GRAPH = '[{ "name": "Ada Okafor", "email": "ada.okafor@example.com", },]';

function sandbox(graph: string): string {
  const root = mkdtempSync(join(tmpdir(), "memex-brokengraph-"));
  sandboxes.push(root);
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(join(root, "data", "config.json"), JSON.stringify({ timezone: "America/New_York" }));
  writeFileSync(
    join(root, "data", "entities.json"),
    JSON.stringify({ clients: [{ name: "Acme" }], initiatives: [{ name: "Billing", slug: "billing" }] }),
  );
  writeFileSync(join(root, "data", "people-graph.json"), graph);
  return root;
}

/**
 * The probe lives in the workers package, not in the sandbox: `@memex/shared`
 * is resolved from the SCRIPT's directory, not from cwd, so a probe written
 * into a temp dir cannot see the workspace's node_modules. MEMEX_ROOT still
 * points at the sandbox, which is what decides where the data and the
 * database live.
 */
let probeSeq = 0;
function run(root: string, body: string): { status: number | null; out: string; err: string } {
  const script = join(WORKERS_PACKAGE_DIR, `.broken-graph-probe-${probeSeq++}.mjs`);
  writeFileSync(script, body);
  try {
    const res = spawnSync(process.execPath, ["--import", "tsx", script], {
      env: { ...process.env, MEMEX_ROOT: root },
      encoding: "utf8",
      cwd: WORKERS_PACKAGE_DIR,
    });
    return { status: res.status, out: res.stdout, err: res.stderr };
  } finally {
    rmSync(script, { force: true });
  }
}

const SRC = (file: string) =>
  JSON.stringify(import.meta.url.replace("broken-graph.test.ts", file));

test("a good graph derives person profiles, a broken one keeps them", () => {
  const root = sandbox(GOOD_GRAPH);

  const first = run(
    root,
    [
      `const p = await import(${SRC("entity-profiles.ts")});`,
      "const s = await import('@memex/shared/server');",
      "p.rebuildEntityProfiles();",
      "console.log(JSON.stringify(s.getEntityProfiles().filter((r) => r.entity_type === 'person').map((r) => r.entity_id)));",
    ].join("\n"),
  );
  assert.equal(first.status, 0, first.err);
  assert.deepEqual(
    JSON.parse(first.out.trim().split("\n").at(-1)!),
    ["Ada Okafor", "Sam Whitfield"],
    "precondition: a valid graph derives both people",
  );

  // The hand-edit. Same database, next scheduled run.
  writeFileSync(join(root, "data", "people-graph.json"), BROKEN_GRAPH);

  const second = run(
    root,
    [
      `const p = await import(${SRC("entity-profiles.ts")});`,
      "const s = await import('@memex/shared/server');",
      "const n = p.rebuildEntityProfiles();",
      "console.log(JSON.stringify([n, s.getEntityProfiles().filter((r) => r.entity_type === 'person').map((r) => r.entity_id)]));",
    ].join("\n"),
  );
  assert.equal(second.status, 0, second.err);
  const [written, survivors] = JSON.parse(second.out.trim().split("\n").at(-1)!);
  assert.equal(written, 0, "the pass should refuse, not rewrite");
  assert.deepEqual(survivors, ["Ada Okafor", "Sam Whitfield"], "both dossiers must survive");
  assert.match(second.err, /people-graph\.json is present but parsed to nothing/);
});

test("the relationship rebuild refuses on the same broken graph", () => {
  const root = sandbox(GOOD_GRAPH);

  const first = run(
    root,
    [
      `const r = await import(${SRC("relationships.ts")});`,
      "const s = await import('@memex/shared/server');",
      SEED_MEETING,
      "r.buildRelationships();",
      "console.log(JSON.stringify(s.getRelationships().map((e) => [e.subject_id, e.relation]).sort()));",
    ].join("\n"),
  );
  assert.equal(first.status, 0, first.err);
  assert.deepEqual(
    JSON.parse(first.out.trim().split("\n").at(-1)!),
    [
      ["Ada Okafor", "attended"],
      ["Ada Okafor", "works_on"],
    ],
    "precondition: the graph supplies works_on AND canonicalises the attendee",
  );

  writeFileSync(join(root, "data", "people-graph.json"), BROKEN_GRAPH);

  const second = run(
    root,
    [
      `const r = await import(${SRC("relationships.ts")});`,
      "const s = await import('@memex/shared/server');",
      "const n = r.buildRelationships();",
      "console.log(JSON.stringify([n, s.getRelationships().map((e) => [e.subject_id, e.relation]).sort()]));",
    ].join("\n"),
  );
  assert.equal(second.status, 0, second.err);
  const [written, survivors] = JSON.parse(second.out.trim().split("\n").at(-1)!);
  assert.equal(written, 0, "the pass should refuse, not rewrite");
  assert.deepEqual(
    survivors,
    [
      ["Ada Okafor", "attended"],
      ["Ada Okafor", "works_on"],
    ],
    "works_on would be gone, and with an empty nameByEmail the attendee would " +
      "be re-keyed from 'Ada Okafor' to the raw address",
  );
  assert.match(second.err, /people-graph\.json is present but parsed to nothing/);
});

/**
 * `peopleBroken` is module state in a process that can live for days.
 *
 * `pnpm sync schedule` calls runPostSync every two hours without restarting,
 * so a flag that sticks true means both rebuilds refuse forever. Both early
 * returns in loadPeopleGraph — file absent, file unreadable — used to leave
 * the previous value in place.
 */
test("deleting a broken graph clears the flag rather than sticking", () => {
  const root = sandbox(BROKEN_GRAPH);
  const res = run(
    root,
    [
      "const s = await import('@memex/shared/server');",
      "const before = s.peopleGraphIsBroken();",
      "const { rmSync } = await import('node:fs');",
      `rmSync(${JSON.stringify("PLACEHOLDER")});`,
      // force, because loadPeopleGraph holds its answer for RELOAD_RECHECK_MS.
      "s.loadPeopleGraph(true);",
      "console.log(JSON.stringify([before, s.peopleGraphIsBroken()]));",
    ]
      .join("\n")
      .replace('"PLACEHOLDER"', JSON.stringify(join(root, "data", "people-graph.json"))),
  );
  assert.equal(res.status, 0, res.err);
  assert.deepEqual(JSON.parse(res.out.trim().split("\n").at(-1)!), [true, false]);
});

/**
 * A purge must not delete the documents and leave their quoted text behind.
 *
 * `entity_profiles.summary_json` holds up to RECENT_MENTIONS literal snippets
 * of corpus text per tracked person, and `rebuildEntityProfiles()` at the end
 * of a purge is what used to clear them. That rebuild declines whenever the
 * people graph derives nothing — broken JSON, no file, an empty array — so in
 * all three ordinary states the snippets quoted out of the just-deleted
 * documents survived in memex.db with no way to remove them short of editing
 * SQLite by hand.
 *
 * An earlier attempt made purge REFUSE in that state. Worse: it also fired on
 * the revocation-only cascade, where refusing leaves the unshared document
 * indexed as well as the snippets, and where a missed run is permanent
 * because Drive reports a removal exactly once. Purge now clears the table
 * itself and lets the rebuild refill it when it can.
 */

const SNIPPET = "the quick brown fox jumped over the lazy dog";

/** Seed a document, a mention quoting it, and a profile holding the quote. */
const SEED_PROFILE_WITH_SNIPPET = [
  "s.upsertDocument({ id: 'old', source_type: 'gmail', source_id: 'g1', title: 't',",
  "  url: null, author: null, content_hash: 'h', doc_date: '1990-01-01', metadata: null });",
  "s.insertEntityMentionsBatch([{ entity: 'Ada Okafor', entity_type: 'person',",
  `  document_id: 'old', mention_date: '1990-01-01', snippet: ${JSON.stringify(SNIPPET)} }]);`,
  `const p0 = await import(${SRC("entity-profiles.ts")});`,
  "p0.rebuildEntityProfiles();",
].join("\n");

for (const [label, graph] of [
  ["broken", BROKEN_GRAPH],
  ["absent", null],
  ["empty", "[]"],
] as const) {
  test(`purge clears the snippets with a ${label} people graph`, () => {
    const root = sandbox(GOOD_GRAPH);
    const graphPath = join(root, "data", "people-graph.json");
    // entities.json with no clients or initiatives, so nothing else derives a
    // profile and the table is empty unless the people graph fills it.
    writeFileSync(join(root, "data", "entities.json"), JSON.stringify({ clients: [], initiatives: [] }));

    const seeded = run(
      root,
      [
        "const s = await import('@memex/shared/server');",
        SEED_PROFILE_WITH_SNIPPET,
        `console.log(JSON.stringify(JSON.stringify(s.getEntityProfiles()).includes(${JSON.stringify(SNIPPET)})));`,
      ].join("\n"),
    );
    assert.equal(seeded.status, 0, seeded.err);
    assert.equal(
      JSON.parse(seeded.out.trim().split("\n").at(-1)!),
      true,
      "precondition: the corpus text is quoted inside a stored profile",
    );

    if (graph === null) rmSync(graphPath);
    else writeFileSync(graphPath, graph);

    const purged = run(
      root,
      [
        `const p = await import(${JSON.stringify(import.meta.url.replace("post-sync/broken-graph.test.ts", "purge.ts"))});`,
        "const s = await import('@memex/shared/server');",
        "await p.purge({ dryRun: false });",
        "console.log(JSON.stringify({",
        "  docs: s.listDocuments({}).total,",
        `  leaked: JSON.stringify(s.getEntityProfiles()).includes(${JSON.stringify(SNIPPET)}),`,
        "}));",
      ].join("\n"),
    );
    assert.equal(purged.status, 0, purged.err);
    const after = JSON.parse(purged.out.trim().split("\n").at(-1)!);
    assert.equal(after.docs, 0, "the aged-out document should be gone");
    assert.equal(after.leaked, false, "and so should the text quoted out of it");
  });
}

/**
 * The revocation cascade must never be blocked by the people graph.
 *
 * `cascadeRemovals` calls purge with `agedOut: false` from the 15-minute
 * schedule, AFTER the Drive agent has already committed the new page token.
 * changes.list reports a removal exactly once, so a run that throws there
 * loses that removal permanently: the unshared document stays indexed and
 * searchable for the rest of its retention window, and no later run can
 * recover it.
 */
test("a Drive revocation purges even with a broken people graph", () => {
  const root = sandbox(BROKEN_GRAPH);
  const res = run(
    root,
    [
      `const p = await import(${JSON.stringify(import.meta.url.replace("post-sync/broken-graph.test.ts", "purge.ts"))});`,
      "const s = await import('@memex/shared/server');",
      // In-window, so only the revocation can remove it.
      "s.upsertDocument({ id: 'fileA', source_type: 'google-drive', source_id: 'fileA',",
      "  title: 'shared doc', url: null, author: null, content_hash: 'h',",
      "  doc_date: new Date().toISOString(), metadata: null });",
      "let threw = '';",
      "try { await p.purge({ dryRun: false, removedDriveIds: ['fileA'], agedOut: false }); }",
      "catch (e) { threw = String(e.message); }",
      "console.log(JSON.stringify([threw, s.listDocuments({}).total]));",
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.err);
  const [threw, remaining] = JSON.parse(res.out.trim().split("\n").at(-1)!);
  assert.equal(threw, "", "the cascade must not be refused");
  assert.equal(remaining, 0, "the unshared document must actually go");
});

/**
 * Clearing the table on a purge must not cost the clients and initiatives.
 *
 * Those derive from `data/entities.json`, a different file with nothing to do
 * with the people graph. The first version of this refused the whole rebuild
 * when the graph was broken, so a purge wiped all three kinds of profile and
 * every later post-sync kept declining to refill any of them until someone
 * fixed the JSON — unattended, on the timer.
 */
test("a purge with a broken graph keeps client and initiative profiles", () => {
  const root = sandbox(GOOD_GRAPH);
  writeFileSync(
    join(root, "data", "entities.json"),
    JSON.stringify({ clients: [{ name: "Acme" }], initiatives: [{ name: "Billing", slug: "billing" }] }),
  );
  // Two processes, because that is how it happens: `pnpm sync post-sync` and
  // `pnpm sync purge` are separate commands. In ONE process loadPeopleGraph
  // holds its answer for RELOAD_RECHECK_MS, so a purge that followed the
  // rebuild inside two seconds would still see the good graph and the test
  // would be measuring the cache.
  const seeded = run(
    root,
    [
      "const s = await import('@memex/shared/server');",
      "s.upsertDocument({ id: 'old', source_type: 'gmail', source_id: 'g1', title: 't',",
      "  url: null, author: null, content_hash: 'h', doc_date: '1990-01-01', metadata: null });",
      `const p0 = await import(${SRC("entity-profiles.ts")});`,
      "p0.rebuildEntityProfiles();",
      "console.log(JSON.stringify(s.getEntityProfiles().map((r) => r.entity_type).sort()));",
    ].join("\n"),
  );
  assert.equal(seeded.status, 0, seeded.err);
  assert.deepEqual(
    JSON.parse(seeded.out.trim().split("\n").at(-1)!),
    ["client", "initiative", "person", "person"],
    "precondition: all three kinds derive from a good graph",
  );

  // The hand-edit lands between the two commands.
  writeFileSync(join(root, "data", "people-graph.json"), BROKEN_GRAPH);

  const res = run(
    root,
    [
      `const p = await import(${JSON.stringify(import.meta.url.replace("post-sync/broken-graph.test.ts", "purge.ts"))});`,
      "const s = await import('@memex/shared/server');",
      "await p.purge({ dryRun: false });",
      "console.log(JSON.stringify(s.getEntityProfiles().map((r) => r.entity_type).sort()));",
    ].join("\n"),
  );
  assert.equal(res.status, 0, res.err);
  const after = JSON.parse(res.out.trim().split("\n").at(-1)!);
  assert.deepEqual(
    after,
    ["client", "initiative"],
    "the people go with the broken graph; the clients and initiatives do not",
  );
});
