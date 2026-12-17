import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureSharedIsBuilt } from "../testing/shared-build.js";
import type { docs_v1, drive_v3 } from "googleapis";

// getDB() and the config loader both resolve from PROJECT_ROOT, which
// MEMEX_ROOT overrides. Point them at a throwaway directory before anything
// from @memex/shared is imported, or the real database gets opened.
const sandbox = mkdtempSync(join(tmpdir(), "memex-drive-test-"));
mkdirSync(join(sandbox, "data"), { recursive: true });
writeFileSync(
  join(sandbox, "data", "config.json"),
  JSON.stringify({
    timezone: "America/New_York",
    retentionYears: 2,
    retentionYearsBySource: { "google-drive": 3 },
    retentionExemptSources: ["notes"],
    drive: { includeMimeTypes: ["application/pdf"], excludeTitlePatterns: [], docsConcurrency: 2 },
  }),
);
process.env.MEMEX_ROOT = sandbox;

// @memex/shared/server resolves to dist, so a direct `node --test` run would
// otherwise test the last build rather than the working tree.
ensureSharedIsBuilt();

const { GoogleDriveAgent, driveTrust } = await import("./google-drive.js");
const { getDB } = await import("@memex/shared/server");
type RawDocument = import("./base.js").RawDocument;
type SyncOptions = import("./base.js").SyncOptions;

after(() => rmSync(sandbox, { recursive: true, force: true }));

type ChangePage = { changes?: unknown[]; nextPageToken?: string; newStartPageToken?: string };
type FilePage = { files?: unknown[]; nextPageToken?: string };

/**
 * Drives the REAL GoogleDriveAgent against a scripted Drive API.
 *
 * Everything this file protects against is ordering: when the start page
 * token is taken, which page's token rides along with a document, and whether
 * a walk that stopped early is allowed to look finished. A stand-in class
 * that mimics the agent's shape proves none of that — five separate
 * mutations to this agent once left the whole suite green.
 */
class DriveProbe extends GoogleDriveAgent {
  readonly calls: string[] = [];
  /**
   * Every params object files.list was handed, in order.
   *
   * `calls` keeps the bare name so the ordering assertions below stay about
   * ordering — but a fake that throws its arguments away cannot see the
   * BACKFILL QUERY, and that query is the whole retention floor, the MIME
   * allowlist and `trashed = false`. Replacing it with "" left this suite
   * green, and an unbounded files.list over allDrives is the walk that once
   * receded through history at four days an hour.
   */
  readonly fileListCalls: drive_v3.Params$Resource$Files$List[] = [];
  private filePage = 0;

  constructor(
    private readonly script: {
      startPageToken?: string;
      changePages?: Record<string, ChangePage>;
      filePages?: FilePage[];
    },
  ) {
    super();
  }

  protected override drive(): Promise<drive_v3.Drive> {
    const fake = {
      changes: {
        getStartPageToken: async () => {
          this.calls.push("getStartPageToken");
          return { data: { startPageToken: this.script.startPageToken ?? "START" } };
        },
        list: async (params: { pageToken?: string }) => {
          this.calls.push(`changes.list(${params.pageToken})`);
          return { data: this.script.changePages?.[params.pageToken ?? ""] ?? {} };
        },
      },
      files: {
        list: async (params: drive_v3.Params$Resource$Files$List) => {
          this.calls.push("files.list");
          this.fileListCalls.push(params);
          return { data: this.script.filePages?.[this.filePage++] ?? {} };
        },
      },
    };
    return Promise.resolve(fake as unknown as drive_v3.Drive);
  }

  protected override docs(): Promise<docs_v1.Docs> {
    const fake = { documents: { get: async () => ({ data: {} }) } };
    return Promise.resolve(fake as unknown as docs_v1.Docs);
  }

  /**
   * Drains the generator. Note what this does NOT do: `base.run` also breaks
   * out once it has taken `limit` documents, and draining skips that break.
   * So these tests assert the generator's own bound — which is the half that
   * decides whether the end token gets armed, and the half that was wrong.
   */
  async walk(cursor: string | null, opts: SyncOptions = {}): Promise<RawDocument[]> {
    const out: RawDocument[] = [];
    for await (const raw of this.fetchDocuments(cursor, opts)) out.push(raw);
    return out;
  }

  /** What the base class would actually commit after this walk. */
  endOfRun(): string | null {
    return this.finalCursor(null);
  }

  removed(): string[] {
    return this.removedSourceIds();
  }

  sinceCursor(since: string): string {
    return this.cursorFromSince(since);
  }
}

const pdf = (id: string, name: string) => ({
  id,
  name,
  mimeType: "application/pdf",
  modifiedTime: "2026-01-02T00:00:00.000Z",
  webViewLink: `https://drive.example/${id}`,
});

test("--since never becomes a Drive cursor", () => {
  // A page token cannot express a date. Returning the --since string here
  // would hand "2026-01-01" to changes.list as a pageToken.
  assert.equal(new DriveProbe({}).sinceCursor("2026-01-01"), "");
});

// --- the backfill query ------------------------------------------------------
//
// `corpora: "allDrives"` reaches every file in every shared drive, and `q` is
// the only thing bounding it. It carries three separate bounds — the
// retention floor, the MIME allowlist and `trashed = false` — and dropping
// any of them is a one-character edit that nothing about the generator's
// shape can see. Replacing the whole `q` with "" used to leave this suite
// green, which is the first full sync that walked history at four days an
// hour.

/** Runs one backfill page and hands back the `q` files.list was called with. */
async function backfillQuery(opts: SyncOptions = {}): Promise<string> {
  const probe = new DriveProbe({ filePages: [{ files: [pdf("f1", "One")] }] });
  await probe.walk(null, opts);
  assert.equal(probe.fileListCalls.length, 1, "expected exactly one files.list call");
  const q = probe.fileListCalls[0]?.q;
  assert.equal(typeof q, "string", `files.list was called without a q: ${JSON.stringify(probe.fileListCalls[0])}`);
  return q as string;
}

test("the backfill query carries trashed = false", async () => {
  // Without it the walk indexes the bin — including documents deleted
  // precisely because they should not be sitting in a local corpus.
  assert.match(await backfillQuery(), /\btrashed = false\b/);
});

test("the backfill query carries the MIME allowlist", async () => {
  // The sandbox config allows exactly one type, so this is the config's
  // value, not a shape. Drop the clause and every image, video and binary in
  // every shared drive is fetched and run through the Docs pipeline.
  assert.match(await backfillQuery(), /mimeType = 'application\/pdf'/);
});

test("the backfill query carries a retention floor about three years back", async () => {
  // `retentionYearsBySource["google-drive"]` is 3 in the sandbox config. The
  // floor is checked as a SPAN rather than against a recomputed timestamp:
  // the question is whether a horizon is there at all and roughly where, not
  // whether this test can redo floorFromYears' arithmetic.
  const q = await backfillQuery();
  const floor = /modifiedTime > '([^']+)'/.exec(q)?.[1];
  assert.ok(floor, `no retention floor in the backfill query: ${q}`);
  const back = Date.now() - Date.parse(floor!);
  assert.ok(Number.isFinite(back), `floor is not a date: ${floor}`);
  const years = back / (365.25 * 24 * 60 * 60 * 1000);
  assert.ok(years > 2.9 && years < 3.1, `floor ${floor} is ${years.toFixed(2)} years back, want ~3`);
});

test("--since inside the retention window becomes the backfill floor exactly", async () => {
  // Pins what the floor MEANS, against a value this test owns: the --since
  // date at midnight UTC. Thirty days back so it can never age past the
  // three-year horizon and get clamped on some future run of this suite.
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
  const q = await backfillQuery({ since });
  assert.match(q, new RegExp(`modifiedTime > '${since}T00:00:00Z'`));
  assert.match(q, /\btrashed = false\b/);
});

test("--force-export walks past the modifiedTime skip, which a version bump cannot reach", async () => {
  // This is the skip that made --force-export a flag rather than a bump of
  // EXPORT_VERSION. It runs inside the backfill's `keep` filter, which is
  // BEFORE the file is fetched and so before anything hashes it: a file
  // dropped here never reaches the export, whatever the export version says.
  //
  // The stored row is the shape the real agent writes — doc_date is the
  // modifiedTime put through toZone(), which is why isUnchanged compares
  // whole seconds and not the two strings.
  getDB()
    .prepare(
      "INSERT OR REPLACE INTO documents (id, source_type, source_id, title, synced_at, doc_date) " +
        "VALUES (?, 'google-drive', ?, ?, ?, ?)",
    )
    .run(
      "google-drive:unchanged-1",
      "unchanged-1",
      "Unchanged",
      "2026-01-02T00:00:00.000Z",
      // Same instant as pdf()'s modifiedTime, 2026-01-02T00:00:00.000Z.
      "2026-01-01T19:00:00-05:00",
    );

  const script = () => ({ filePages: [{ files: [pdf("unchanged-1", "Unchanged")] }] });

  // The control: ordinarily this file is skipped, and that skip is the whole
  // reason a re-walk is cheap. Without this half the assertion below passes
  // for an agent that has stopped skipping unchanged files altogether.
  const ordinary = await new DriveProbe(script()).walk(null, {});
  assert.deepEqual(
    ordinary.map((d) => d.sourceId),
    [],
    "an unchanged file must still be skipped when --force-export is not given",
  );

  const forced = await new DriveProbe(script()).walk(null, { forceExport: true });
  assert.deepEqual(
    forced.map((d) => d.sourceId),
    ["unchanged-1"],
    "--force-export must get the file past the modifiedTime filter and into the export",
  );
});

test("the start page token is taken BEFORE the backfill walks, not after", async () => {
  const probe = new DriveProbe({
    startPageToken: "TOKEN_AT_START",
    filePages: [{ files: [pdf("f1", "One")] }],
  });
  await probe.walk(null, {});

  // Taking it afterwards loses every change made DURING the walk: the backfill
  // read those files at their old state and the token then claims they are
  // already covered. A long Drive backfill runs for hours.
  assert.equal(probe.calls[0], "getStartPageToken");
  assert.ok(probe.calls.indexOf("files.list") > 0);
  assert.equal(probe.endOfRun(), "TOKEN_AT_START");
});

test("a backfill truncated by --limit does not arm the end token", async () => {
  const probe = new DriveProbe({
    startPageToken: "TOKEN_AT_START",
    filePages: [
      { files: [pdf("f1", "One"), pdf("f2", "Two")], nextPageToken: "p2" },
      { files: [pdf("f3", "Three")] },
    ],
  });
  await probe.walk(null, { limit: 2 });

  // Arming it here says "everything before now is indexed" when page 2 was
  // never read. Those files are then skipped forever.
  assert.equal(probe.endOfRun(), null);
});

test("--limit bounds the walk even when every file is filtered out", async () => {
  // Files with no name are dropped before they can be yielded. Counting
  // yields instead of files examined meant the limit never fired and the
  // walk paginated the entire Drive looking for something to count.
  const nameless = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const probe = new DriveProbe({
    filePages: [
      { files: nameless, nextPageToken: "p2" },
      { files: nameless, nextPageToken: "p3" },
      { files: nameless },
    ],
  });
  const docs = await probe.walk(null, { limit: 2 });

  assert.equal(docs.length, 0);
  assert.equal(
    probe.calls.filter((c) => c === "files.list").length,
    1,
    "it must stop after the first page, not walk to the end looking for yields",
  );
});

test("a final page that yields nothing still arms the end token under --limit", async () => {
  // Every change here is a removal, so nothing is yielded and base.run's own
  // fetched>=limit never fires. If the limit check runs before the completion
  // check, this page returns unarmed and the same page is re-read forever.
  const probe = new DriveProbe({
    changePages: {
      P1: {
        changes: [{ fileId: "a", removed: true }, { fileId: "b", removed: true }],
        newStartPageToken: "END",
      },
    },
  });
  await probe.walk("P1", { limit: 2 });

  assert.equal(probe.endOfRun(), "END");
  assert.deepEqual(probe.removed().sort(), ["a", "b"]);
});

test("--limit on a page with MORE to walk does not arm the end token", async () => {
  const probe = new DriveProbe({
    changePages: {
      P1: { changes: [{ fileId: "a", removed: true }], nextPageToken: "P2" },
      P2: { changes: [{ fileId: "b", removed: true }], newStartPageToken: "END" },
    },
  });
  await probe.walk("P1", { limit: 1 });

  // The other direction: genuinely truncated, so the token must stay put.
  assert.equal(probe.endOfRun(), null);
});

test("each change carries THIS page's token, not the next one", async () => {
  const probe = new DriveProbe({
    changePages: {
      P1: { changes: [{ fileId: "f1", file: pdf("f1", "One") }], nextPageToken: "P2" },
      P2: { changes: [{ fileId: "f2", file: pdf("f2", "Two") }], newStartPageToken: "END" },
    },
  });
  const docs = await probe.walk("P1", {});

  // A batch may be flushed mid-page. Committing the NEXT page's token there
  // skips every change still unprocessed on this one, silently.
  assert.equal(docs[0]?.cursor, "P1");
  assert.equal(docs[1]?.cursor, "P2");
  assert.equal(probe.endOfRun(), "END");
});

test("the incremental path applies the MIME allowlist", async () => {
  const probe = new DriveProbe({
    changePages: {
      P1: {
        changes: [
          { fileId: "img", file: { ...pdf("img", "Photo"), mimeType: "image/png" } },
          { fileId: "f1", file: pdf("f1", "One") },
        ],
        newStartPageToken: "END",
      },
    },
  });
  const docs = await probe.walk("P1", {});

  // changes.list has no `q`, so without this check everything the backfill
  // filtered out comes straight back the moment the file is touched.
  assert.deepEqual(
    docs.map((d) => d.sourceId),
    ["f1"],
  );
});

test("removed and trashed files are collected for the revocation cascade", async () => {
  const probe = new DriveProbe({
    changePages: {
      P1: {
        changes: [
          { fileId: "gone", removed: true },
          { fileId: "binned", file: { ...pdf("binned", "Binned"), trashed: true } },
          { fileId: "f1", file: pdf("f1", "One") },
        ],
        newStartPageToken: "END",
      },
    },
  });
  const docs = await probe.walk("P1", {});

  // Drive reports a removal exactly once. Anything dropped here is never
  // offered again and stays searchable for the rest of the retention window.
  assert.deepEqual(probe.removed().sort(), ["binned", "gone"]);
  assert.deepEqual(
    docs.map((d) => d.sourceId),
    ["f1"],
  );
});

test("a backfill whose LAST page hits --limit still arms the end token", async () => {
  // The mirror of the incremental case, and the one the first fix missed:
  // Drive has no more files, so the backfill genuinely finished. Returning
  // unarmed here meant `--limit 2` against a final page of 2 restarted the
  // entire backfill on every subsequent run, forever.
  const probe = new DriveProbe({
    startPageToken: "TOKEN_AT_START",
    filePages: [{ files: [pdf("f1", "One"), pdf("f2", "Two")] }],
  });
  await probe.walk(null, { limit: 2 });

  assert.equal(probe.endOfRun(), "TOKEN_AT_START");
});

test("a shared-drive change is never treated as a file removal", async () => {
  // changes.list reports drive-level changes on the same feed. The ids this
  // collects are HARD-DELETED downstream, so if Drive ever puts a fileId on
  // one of these, renaming a shared drive would delete documents. Whether it
  // does is not something this repo can settle without the live API — which
  // is exactly why the changeType check is here rather than an assumption.
  const probe = new DriveProbe({
    changePages: {
      P1: {
        changes: [
          { changeType: "drive", fileId: "sharedDriveId", removed: true },
          { changeType: "file", fileId: "a", removed: true },
        ],
        newStartPageToken: "END",
      },
    },
  });
  await probe.walk("P1", {});

  assert.deepEqual(probe.removed(), ["a"], "only the file change may be cascaded");
});

test("removals are reported even when Drive returns neither token", async () => {
  // The third way out of the walk loop: no nextPageToken and no
  // newStartPageToken. It should not happen, but the removals found on that
  // page are cascaded into hard deletes regardless of how the walk ended, and
  // this line is the only thing that makes a `fields`-mask regression visible
  // — so it is needed most on the run that went strangely.
  const probe = new DriveProbe({
    changePages: {
      P1: { changes: [{ fileId: "a", removed: true }, { fileId: "b", removed: true }] },
    },
  });

  const lines: string[] = [];
  const real = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.join(" "));
  try {
    await probe.walk("P1", {});
  } finally {
    console.log = real;
  }

  assert.deepEqual(probe.removed().sort(), ["a", "b"]);
  assert.ok(
    lines.some((l) => l.includes("2 file(s) reported gone")),
    `no removal line: ${JSON.stringify(lines)}`,
  );
  // And the end token stays unarmed: Drive did not say the walk was done.
  assert.equal(probe.endOfRun(), null);
});

// --- trust chain -------------------------------------------------------------
//
// Drive does not populate `owners` for items in a shared drive, which is where
// most of a corporate account's documents live. Deriving trust from `owners`
// alone therefore labelled all of them external — the "marker stops meaning
// anything" failure applied to the largest source.

test("a My Drive file uses its owner", () => {
  assert.equal(driveTrust({ owners: [{ emailAddress: "me@example.com" }] }, "example.com"), "internal");
  assert.equal(driveTrust({ owners: [{ emailAddress: "x@evil.net" }] }, "example.com"), "external");
});

test("with no owner it falls back to whoever last wrote the text", () => {
  // Better than the container: if an outside collaborator last edited it, the
  // document really does carry their words.
  assert.equal(
    driveTrust({ driveId: "D1", lastModifyingUser: { emailAddress: "colleague@example.com" } }, "example.com"),
    "internal",
  );
  assert.equal(
    driveTrust({ driveId: "D1", lastModifyingUser: { emailAddress: "outsider@evil.net" } }, "example.com"),
    "external",
  );
});

test("a shared-drive file with no author signal at all is internal, not external", () => {
  assert.equal(driveTrust({ driveId: "D1" }, "example.com"), "internal");
});

test("with no signal and no shared drive it fails closed", () => {
  assert.equal(driveTrust({}, "example.com"), "external");
  assert.equal(driveTrust({ owners: [] }, "example.com"), "external");
});
