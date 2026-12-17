import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureSharedIsBuilt } from "../testing/shared-build.js";

// getDB() and the config loader both resolve from PROJECT_ROOT, which
// MEMEX_ROOT overrides. Point them at a throwaway directory before anything
// from @memex/shared is imported, or the real database gets opened.
const sandbox = mkdtempSync(join(tmpdir(), "memex-base-test-"));
mkdirSync(join(sandbox, "data"), { recursive: true });
writeFileSync(
  join(sandbox, "data", "config.json"),
  JSON.stringify({
    timezone: "America/New_York",
    retentionYears: 2,
    retentionYearsBySource: {},
    retentionExemptSources: ["notes"],
  }),
);
process.env.MEMEX_ROOT = sandbox;

// @memex/shared/server resolves to dist, so a direct `node --test` run would
// otherwise test the last build rather than the working tree.
ensureSharedIsBuilt();

const { SyncAgent, attachRemovedSourceIds, removedSourceIdsFrom, describeError } =
  await import("./base.js");
const { clearPendingRemovals, clearSyncCursor, getDB, pendingRemovals, updateSyncState } =
  await import("@memex/shared/server");
const { isEmptyCursorMap } = await import("./google-calendar.js");
type RawDocument = import("./base.js").RawDocument;
type SyncOptions = import("./base.js").SyncOptions;

after(() => rmSync(sandbox, { recursive: true, force: true }));

/** Yields `count` identical documents and records how many were pulled. */
class CountingAgent extends SyncAgent {
  readonly sourceType = "notes" as const;
  pulled = 0;

  constructor(private readonly count: number) {
    super();
  }

  protected cursorFromSince(since: string): string {
    return since;
  }

  protected async *fetchDocuments(
    _cursor: string | null,
    _opts: SyncOptions,
  ): AsyncGenerator<RawDocument> {
    for (let i = 0; i < this.count; i++) {
      this.pulled++;
      yield {
        sourceId: `doc-${i}`,
        title: `Document ${i}`,
        content: `body ${i}`,
        date: "2026-01-02",
      };
    }
  }
}

before(async () => {
  // Seed: write all 40 documents once so the second run sees them unchanged.
  const seed = new CountingAgent(40);
  const first = await seed.run();
  assert.equal(first.written, 40, "seed run should write every document");
});

test("--limit stops a re-walk where every document is unchanged", async () => {
  const agent = new CountingAgent(40);
  const result = await agent.run({ limit: 10 });

  // Every document hashes the same as the seeded copy, so all 10 are skipped
  // and nothing is written. The limit still has to stop the walk: before this
  // was fixed the check sat after the two `continue`s and never ran on a
  // skip, so the agent pulled all 40.
  assert.equal(result.skippedUnchanged, 10);
  assert.equal(result.written, 0);
  assert.equal(result.fetched, 10);
  assert.equal(agent.pulled, 10, "generator should not be pulled past the limit");
});

test("--limit still stops a walk where every document is new", async () => {
  class FreshAgent extends CountingAgent {
    protected async *fetchDocuments(
      _cursor: string | null,
      _opts: SyncOptions,
    ): AsyncGenerator<RawDocument> {
      for (let i = 0; i < 40; i++) {
        (this as unknown as { pulled: number }).pulled++;
        yield {
          sourceId: `fresh-${i}`,
          title: `Fresh ${i}`,
          content: `fresh body ${i}`,
          date: "2026-01-02",
        };
      }
    }
  }

  const agent = new FreshAgent(40);
  const result = await agent.run({ limit: 7 });
  assert.equal(result.fetched, 7);
  assert.equal(result.written, 7);
  assert.equal(agent.pulled, 7);
});

test("--force-export re-writes a document whose content has not changed at all", async () => {
  // The control, first: these 40 documents hash exactly as the seeded copies
  // do, so an ordinary run writes none of them. Without this half the
  // assertion below passes for an agent that has simply stopped skipping.
  const control = await new CountingAgent(40).run();
  assert.equal(control.skippedUnchanged, 40);
  assert.equal(control.written, 0);

  // `trust`, `suspicious` and whatever redaction caught are all computed at
  // export time, so a change to any of those rules reaches only the
  // documents that get re-exported. Bumping EXPORT_VERSION changes the hash
  // and so defeats this skip on its own — but the flag has to defeat it too,
  // because the Drive agent's filter drops files before anything hashes
  // them and a version bump never reaches that one.
  const forced = await new CountingAgent(40).run({ forceExport: true });
  assert.equal(
    forced.skippedUnchanged,
    0,
    "--force-export must not leave a single document on the hash-equality skip",
  );
  assert.equal(forced.written, 40, "every document the walk yielded has to be re-exported");
});

/**
 * Drive and Calendar return "" from cursorFromSince to mean "ignore the
 * stored cursor and backfill this run". It must never be stored.
 */
class BackfillingAgent extends SyncAgent {
  readonly sourceType = "google-drive" as const;
  constructor(private readonly count: number, private readonly stop: number) {
    super();
  }
  protected cursorFromSince(_since: string): string {
    return "";
  }
  protected override finalCursor(lastSeen: string | null): string | null {
    // Drive's shape: the end token is only armed by a walk that ran to
    // completion, so a --limit truncation falls through to lastSeen.
    return this.count <= this.stop ? "NEW_START_TOKEN" : lastSeen;
  }
  protected async *fetchDocuments(
    _cursor: string | null,
    _opts: SyncOptions,
  ): AsyncGenerator<RawDocument> {
    for (let i = 0; i < this.count; i++) {
      yield { sourceId: `bf-${i}`, title: `BF ${i}`, content: `bf ${i}`, date: "2026-01-02" };
    }
  }
}

function cursorOf(source: string): string | null {
  return (
    (
      getDB()
        .prepare("SELECT last_cursor FROM sync_state WHERE source_type = ?")
        .get(source) as { last_cursor: string | null } | undefined
    )?.last_cursor ?? null
  );
}

test("a truncated --since run never overwrites a live cursor with an empty one", async () => {
  updateSyncState("google-drive", { last_cursor: "REAL_PAGE_TOKEN_123", status: "idle" });
  assert.equal(cursorOf("google-drive"), "REAL_PAGE_TOKEN_123");

  // --since forces a backfill, --limit truncates it before the end token is
  // armed. Storing "" here sends the next ordinary run back to a full walk
  // and drops every deletion the incremental walk would have reported.
  await new BackfillingAgent(40, 2).run({ since: "2026-01-01", limit: 2 });

  assert.equal(cursorOf("google-drive"), "REAL_PAGE_TOKEN_123");
});

test("even a COMPLETE --since run leaves a live opaque cursor alone", async () => {
  updateSyncState("google-drive", { last_cursor: "REAL_PAGE_TOKEN_123", status: "idle" });

  // The walk finishing is not evidence that it covered what the cursor had
  // already covered: --since starts it wherever the caller said, and Drive's
  // end token is issued NOW. Storing it discards every change between the two,
  // including the deletions changes.list reports exactly once.
  await new BackfillingAgent(2, 2).run({ since: "2026-01-01" });

  assert.equal(cursorOf("google-drive"), "REAL_PAGE_TOKEN_123");
});

test("a --since run DOES store its end token when there was no cursor to undercut", async () => {
  updateSyncState("google-drive", { last_cursor: "REAL_PAGE_TOKEN_123", status: "idle" });
  // updateSyncState COALESCEs last_cursor, so passing null there is a no-op.
  // Clearing is its own function precisely so it cannot happen by accident.
  assert.equal(clearSyncCursor("google-drive"), "REAL_PAGE_TOKEN_123");
  assert.equal(cursorOf("google-drive"), null);

  await new BackfillingAgent(2, 2).run({ since: "2026-01-01" });

  assert.equal(cursorOf("google-drive"), "NEW_START_TOKEN");
});

test("an ordinary run with no --since still advances the cursor", async () => {
  updateSyncState("google-drive", { last_cursor: "REAL_PAGE_TOKEN_123", status: "idle" });

  // No --since, so the run starts exactly where the cursor is. Nothing is
  // undercut and the new end token is safe to keep. If this ever fails, the
  // guard has stopped ordinary syncing rather than stopping data loss.
  await new BackfillingAgent(2, 2).run({});

  assert.equal(cursorOf("google-drive"), "NEW_START_TOKEN");
});

/** Files documents under another agent's source. */
class SupplementAgent extends SyncAgent {
  readonly sourceType = "google-drive" as const;
  protected override readonly ownsSyncState = false;
  protected cursorFromSince(since: string): string {
    return since;
  }
  protected override finalCursor(_lastSeen: string | null): string | null {
    return cursorOf("google-drive");
  }
  protected async *fetchDocuments(): AsyncGenerator<RawDocument> {
    yield { sourceId: "supp-1", title: "Supplement", content: "body", date: "2026-01-02" };
  }
}

test("a supplementary agent leaves the host source's sync_state alone", async () => {
  updateSyncState("google-drive", {
    last_cursor: "REAL_PAGE_TOKEN_123",
    status: "idle",
    last_sync_at: "2020-01-01T00:00:00.000Z",
  });

  const result = await new SupplementAgent().run();
  assert.equal(result.written, 1, "it must still write its own documents");

  const row = getDB()
    .prepare("SELECT status, last_sync_at, last_cursor FROM sync_state WHERE source_type = ?")
    .get("google-drive") as { status: string; last_sync_at: string; last_cursor: string };

  // The batch commit used to stamp status="running" here while the terminal
  // "idle" write was skipped, leaving Drive reported as running forever.
  assert.equal(row.status, "idle");
  assert.equal(row.last_sync_at, "2020-01-01T00:00:00.000Z");
  assert.equal(row.last_cursor, "REAL_PAGE_TOKEN_123");
});

/**
 * Calendar's cursor is a JSON map, so its "nothing here" value is "{}", not
 * "". The base class has to ask the agent rather than compare against "".
 */
class CompositeCursorAgent extends SyncAgent {
  readonly sourceType = "google-calendar" as const;
  constructor(private readonly tokens: Record<string, string>) {
    super();
  }
  protected cursorFromSince(_since: string): string {
    return "";
  }
  protected override isEmptyCursor(next: string | null): boolean {
    return isEmptyCursorMap(next);
  }
  protected override finalCursor(_lastSeen: string | null): string | null {
    return JSON.stringify(this.tokens);
  }
  protected async *fetchDocuments(): AsyncGenerator<RawDocument> {
    yield { sourceId: "cal-1", title: "Event", content: "body", date: "2026-01-02" };
  }
}

test("a composite cursor holding no tokens never overwrites the stored map", async () => {
  updateSyncState("google-calendar", {
    last_cursor: '{"primary":"TOK_A","team":"TOK_B"}',
    status: "idle",
  });

  // A --since run truncated before any calendar finished arms no tokens, so
  // finalCursor serialises an empty map. "{}" is not "", so an `=== ""`
  // check committed it and every per-calendar sync token was gone.
  await new CompositeCursorAgent({}).run({ since: "2026-01-01", limit: 1 });

  assert.equal(cursorOf("google-calendar"), '{"primary":"TOK_A","team":"TOK_B"}');
});

test("a --since run does not overwrite a composite cursor that holds tokens", async () => {
  updateSyncState("google-calendar", { last_cursor: '{"primary":"OLD"}', status: "idle" });
  await new CompositeCursorAgent({ primary: "TOK_NEW" }).run({ since: "2026-01-01" });
  assert.equal(cursorOf("google-calendar"), '{"primary":"OLD"}');
});

test("a composite cursor holding tokens IS stored when the stored map is empty", async () => {
  // "{}" holds no position, so there is nothing for a --since run to undercut
  // and the first real token map must be allowed through. Testing the stored
  // side with `=== ""` instead of isEmptyCursor would wedge Calendar here
  // forever — which is the state a real corpus was found in.
  updateSyncState("google-calendar", { last_cursor: "{}", status: "idle" });
  await new CompositeCursorAgent({ primary: "TOK_NEW" }).run({ since: "2026-01-01" });
  assert.equal(cursorOf("google-calendar"), '{"primary":"TOK_NEW"}');
});

/** An agent that reports the run left a gap. The cursor must not move. */
class GappyAgent extends SyncAgent {
  readonly sourceType = "gmail" as const;
  protected cursorFromSince(since: string): string {
    return since;
  }
  protected override coversStored(): boolean {
    return false;
  }
  protected override finalCursor(): string | null {
    return "CURSOR_FROM_A_LATER_WINDOW";
  }
  protected async *fetchDocuments(): AsyncGenerator<RawDocument> {
    yield { sourceId: "gap-1", title: "Mail", content: "body", date: "2026-12-02" };
  }
}

test("a run that leaves a gap writes its documents but not its cursor", async () => {
  updateSyncState("gmail", { last_cursor: "STORED_EARLIER", status: "idle" });

  const result = await new GappyAgent().run({ since: "2026-12-01" });

  // The documents are real and worth keeping; it is only the cursor that
  // would lie about what has been covered.
  assert.equal(result.written, 1);
  assert.equal(cursorOf("gmail"), "STORED_EARLIER");
});

// --- documents.author is the scrubbed header, not the raw one ---------------
// The `list` tool prints this column and filters on it as a substring, so the
// half of the author fix that users actually see is the SQLite row, not the
// markdown file. It had no test: reverting `exported.author` to `raw.author`
// left every other test in the repo green.

class AuthorAgent extends SyncAgent {
  readonly sourceType = "notes" as const;
  constructor(private readonly author: string) {
    super();
  }
  protected cursorFromSince(since: string): string {
    return since;
  }
  protected async *fetchDocuments(): AsyncGenerator<RawDocument> {
    yield {
      sourceId: "author-row",
      title: "Plain title",
      content: "Nothing in the body.",
      date: "2026-01-02",
      author: this.author,
    };
  }
}

test("documents.author holds the redacted header, not the raw one", async () => {
  const KEY = "AIzaSyA1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q";
  await new AuthorAgent(`"key ${KEY}" <a@evil.net>`).run();
  const row = getDB()
    .prepare("SELECT author FROM documents WHERE source_id = 'author-row'")
    .get() as { author: string | null } | undefined;
  assert.ok(row, "the document should have been written");
  assert.ok(!row!.author?.includes(KEY), `documents.author holds the key: ${row!.author}`);
  assert.ok(row!.author?.includes("<a@evil.net>"), "the address itself must survive");
});

test("documents.title holds the redacted subject, not the raw one", async () => {
  // The same gap as author, in the column right beside it: mutating
  // `title: exported.title` back to `raw.title` left both suites green, and
  // this is the column `search` and `list` print.
  const KEY = "AIzaSyA1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q";
  class TitleAgent extends SyncAgent {
    readonly sourceType = "notes" as const;
    protected cursorFromSince(since: string): string {
      return since;
    }
    protected async *fetchDocuments(): AsyncGenerator<RawDocument> {
      yield { sourceId: "title-row", title: `Key ${KEY}`, content: "c", date: "2026-01-02" };
    }
  }
  await new TitleAgent().run();
  const row = getDB()
    .prepare("SELECT title FROM documents WHERE source_id = 'title-row'")
    .get() as { title: string } | undefined;
  assert.ok(row, "the document should have been written");
  assert.ok(!row!.title.includes(KEY), `documents.title holds the key: ${row!.title}`);
});

test("documents.author stays NULL when there is no author", async () => {
  class NullAuthorAgent extends SyncAgent {
    readonly sourceType = "notes" as const;
    protected cursorFromSince(since: string): string {
      return since;
    }
    protected async *fetchDocuments(): AsyncGenerator<RawDocument> {
      yield { sourceId: "null-author-row", title: "t", content: "c", date: "2026-01-02" };
    }
  }
  await new NullAuthorAgent().run();
  const row = getDB()
    .prepare("SELECT author FROM documents WHERE source_id = 'null-author-row'")
    .get() as { author: string | null } | undefined;
  assert.equal(row?.author, null, "an absent author must not become \"\" or \"null\"");
});

// --- removals ride out on the error ----------------------------------------
//
// `changes.list` reports a file removal exactly once, from the page token it
// was asked about. A run that throws part-way has usually already committed a
// cursor PAST that page, so any ids it collected and did not hand back are
// gone for good: the unshared file stays in SQLite, in data/qmd-store/ and in
// search results for the rest of the 3-year Drive window — or forever, if it
// is pinned. A rejected run returns no SyncResult, so the error object is the
// only value the caller still gets, and that is where the ids ride.

/** The property the ids are stashed under, found rather than hard-coded. */
function removalKey(): string {
  const probe = new Error("probe");
  const before = new Set(Object.getOwnPropertyNames(probe));
  attachRemovedSourceIds(probe, ["x"]);
  const key = Object.getOwnPropertyNames(probe).find((name) => !before.has(name));
  assert.ok(key, "attachRemovedSourceIds defined no property on the error at all");
  return key;
}

test("ids attached to an error come back off it", () => {
  const err = new Error("drive: 500 from changes.list");
  const ids = ["file-a", "file-b"];
  attachRemovedSourceIds(err, ids);

  assert.deepEqual(removedSourceIdsFrom(err), ["file-a", "file-b"]);

  // A copy of the list, not a live reference to the agent's own array. The
  // agent keeps pushing to that array as the stack unwinds.
  ids.push("file-c");
  assert.deepEqual(
    removedSourceIdsFrom(err),
    ["file-a", "file-b"],
    "the error holds the agent's live array rather than a snapshot of it",
  );
});

test("the attached ids are invisible to anything that enumerates the error", () => {
  // Errors get logged, serialised and spread. Drive file ids are not secret,
  // but an error that suddenly prints a 30-element array is a behaviour
  // change nobody asked for, and the enumerable version of this survives the
  // round-trip test above untouched.
  const err = new Error("boom");
  attachRemovedSourceIds(err, ["file-a"]);

  assert.deepEqual(Object.keys(err), [], "the ids show up in Object.keys");
  assert.equal(JSON.stringify(err), "{}", "the ids show up in JSON.stringify");
  assert.ok(
    !JSON.stringify({ ...err }).includes("file-a"),
    "the ids survive a spread, so anything that copies the error copies them",
  );
  const enumerated: string[] = [];
  for (const key in err) enumerated.push(key);
  assert.deepEqual(enumerated, [], "the ids show up in for...in");

  assert.equal(err.message, "boom", "the message changed");
  assert.equal(String(err), "Error: boom", "how the error prints changed");

  // The control: hidden, but still readable by the caller that needs it.
  assert.deepEqual(removedSourceIdsFrom(err), ["file-a"]);
});

test("an empty id list attaches nothing at all", () => {
  const err = new Error("boom");
  const before = Object.getOwnPropertyNames(err);

  attachRemovedSourceIds(err, []);

  assert.deepEqual(
    Object.getOwnPropertyNames(err),
    before,
    "an empty list still defined a property on the error",
  );
  assert.deepEqual(removedSourceIdsFrom(err), []);
});

test("a thrown non-object breaks neither the attach nor the read", () => {
  // Nothing says a throw is an Error. `throw "timeout"` and a rejected
  // promise with no reason both reach this code, and an exception from the
  // attach would REPLACE the failure the operator needs to see.
  for (const thrown of ["a string somebody threw", null, undefined, 42, Symbol("s")]) {
    assert.doesNotThrow(() => attachRemovedSourceIds(thrown, ["file-a"]), `thrown: ${String(thrown)}`);
    assert.deepEqual(removedSourceIdsFrom(thrown), [], `thrown: ${String(thrown)}`);
  }

  // Same reasoning for an error that cannot take the property.
  const frozen = Object.freeze(new Error("frozen"));
  assert.doesNotThrow(() => attachRemovedSourceIds(frozen, ["file-a"]));
  assert.deepEqual(removedSourceIdsFrom(frozen), []);
});

test("junk under the key reads as no removals", () => {
  const key = removalKey();
  for (const junk of ["file-a", 7, null, { 0: "file-a" }]) {
    assert.deepEqual(removedSourceIdsFrom({ [key]: junk }), [], `junk: ${JSON.stringify(junk)}`);
  }
  assert.deepEqual(
    removedSourceIdsFrom({ [key]: ["file-a", 7, null, "file-b"] }),
    ["file-a", "file-b"],
    "a non-string in the list has to be dropped, not handed to a DELETE",
  );
});

/**
 * The measured reproduction, as an agent: page 1 carries the removals, page
 * 2's document pushes the committed cursor past them, page 3 throws.
 *
 * Built on BackfillingAgent because that is this file's google-drive-shaped
 * scaffolding — the source type matters, since Drive is the only one with a
 * removal feed to lose.
 */
class FailingDriveAgent extends BackfillingAgent {
  /** What changes.list had reported removed before the walk fell over. */
  private readonly reported: string[] = [];

  constructor(private readonly removals: readonly string[]) {
    // count/stop only feed BackfillingAgent's finalCursor, which a run that
    // throws inside the walk never reaches.
    super(0, 0);
  }

  protected override removedSourceIds(): string[] {
    return this.reported;
  }

  protected override async *fetchDocuments(): AsyncGenerator<RawDocument> {
    yield { sourceId: "pg1-a", title: "Page 1 A", content: "p1a", date: "2026-01-02", cursor: "P1" };
    // Page 1's removals, read and now spent.
    this.reported.push(...this.removals);

    // Page 2: its document is what moves the cursor past page 1 ...
    yield { sourceId: "pg2-a", title: "Page 2 A", content: "p2a", date: "2026-01-02", cursor: "P2" };

    // ... and page 3 falls over.
    throw new Error("drive: 500 from changes.list on page 3");
  }
}

test("a run that throws part-way still carries its removals out on the error", async () => {
  updateSyncState("google-drive", { last_cursor: "P0", status: "idle" });
  const ids = Array.from({ length: 30 }, (_, i) => `unshared-${i}`);

  const err = await new FailingDriveAgent(ids).run().then(
    () => null,
    (e: unknown) => e,
  );

  assert.ok(err, "the run has to reject — the error is the only thing that carries the ids");
  assert.match(
    describeError(err),
    /page 3/,
    "the caller must get the original failure, not something the removal plumbing threw",
  );

  // The assertion that matters. The ids were read from a page Drive will not
  // offer again; if they do not leave with the error, nothing downstream can
  // cascade them and 30 unshared files stay searchable.
  assert.deepEqual(
    removedSourceIdsFrom(err),
    ids,
    "the removals the walk had already read did not come out with the error",
  );

  // And the half that makes losing them PERMANENT rather than untidy: the
  // flush inside the catch has already committed a cursor past the page that
  // reported them, so no later run is offered them a second time.
  assert.equal(
    cursorOf("google-drive"),
    "P2",
    "the cursor did not advance past the reporting page, so this test no longer shows " +
      "that dropping the ids is unrecoverable",
  );
});

// --- removals have to reach SQLite before the cursor that would skip them ---

const AGENTS_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = join(AGENTS_DIR, "..", "..");

/**
 * Reports removals, writes no documents, and arms an end-of-run token.
 *
 * A walk with nothing to write still reaches `flush()` once, on the
 * end-of-run path, with an EMPTY batch — which is why `persistRemovals()` is
 * the first statement of `flush()` rather than sitting after its
 * `if (batch.length === 0) return;`. Move it one line down and this run
 * records nothing at all.
 */
class RemovalReportingAgent extends SyncAgent {
  readonly sourceType = "google-drive" as const;
  private readonly reported: string[] = [];

  constructor(private readonly removals: readonly string[]) {
    super();
  }
  protected cursorFromSince(_since: string): string {
    return "";
  }
  protected override removedSourceIds(): string[] {
    return this.reported;
  }
  protected override finalCursor(_lastSeen: string | null): string | null {
    return "NEW_START_TOKEN";
  }
  protected async *fetchDocuments(): AsyncGenerator<RawDocument> {
    // changes.list reports a removal exactly once, from the page token it was
    // asked about. Reading the page spends it.
    this.reported.push(...this.removals);
  }
}

test("a walk that writes nothing still records its removals inside the run", async () => {
  clearPendingRemovals("google-drive", pendingRemovals("google-drive"));
  clearSyncCursor("google-drive");

  const ids = ["unshared-a", "unshared-b", "unshared-c"];
  const result = await new RemovalReportingAgent(ids).run();

  assert.equal(result.written, 0, "the point of this agent is that it writes nothing");
  assert.equal(
    cursorOf("google-drive"),
    "NEW_START_TOKEN",
    "the cursor moved past the page that reported the removals",
  );

  // `run()` has to have done this itself. Everything downstream —
  // `cascadeRemovals` in index.ts — happens after the agent returns, so if
  // these ids are only in memory here, a kill anywhere in a multi-source run
  // loses them while the cursor it just committed makes them unrepeatable.
  assert.deepEqual(
    pendingRemovals("google-drive").sort(),
    [...ids].sort(),
    "the removals never reached SQLite during the run",
  );

  clearPendingRemovals("google-drive", pendingRemovals("google-drive"));
});

/**
 * The hard kill.
 *
 * A thrown error is already covered (`attachRemovedSourceIds` in the catch),
 * and that is exactly why it cannot prove this: `process.exit()` runs no
 * `catch`, no `finally`, no `process.on("exit")` handler. SIGKILL, power
 * loss, OOM and `launchctl bootout` all look like this and none of them look
 * like an exception.
 *
 * The probe lives INSIDE the package because ESM resolves bare specifiers
 * from the importing file's directory — `@memex/shared/server` is
 * unreachable from a script in a temp dir. `.gitignore` covers
 * `.*-probe-*.mjs`.
 *
 * It runs against its OWN sandbox root: `PROJECT_ROOT` is resolved once when
 * `@memex/shared` loads and `getConfig()` caches it, so the root has to be in
 * the environment of a child process, not assigned here.
 */
const KILL_PROBE = join(AGENTS_DIR, ".removal-probe-hard-kill.mjs");
const KILL_EXIT_CODE = 9;
/** Comfortably over BATCH_SIZE (50), so each page triggers a flush of its own. */
const PROBE_PER_PAGE = 60;

const probeRoots: string[] = [];
after(() => {
  rmSync(KILL_PROBE, { force: true });
  for (const root of probeRoots) rmSync(root, { recursive: true, force: true });
});

writeFileSync(
  KILL_PROBE,
  [
    'import { SyncAgent } from "./base.js";',
    "",
    'const REMOVALS = JSON.parse(process.env.MEMEX_PROBE_REMOVALS ?? "[]");',
    "const PER_PAGE = Number(process.env.MEMEX_PROBE_PER_PAGE);",
    "",
    "class KilledDriveAgent extends SyncAgent {",
    '  sourceType = "google-drive";',
    "  reported = [];",
    '  cursorFromSince() { return ""; }',
    "  removedSourceIds() { return this.reported; }",
    '  finalCursor() { return "NEW_START_TOKEN"; }',
    "  async *fetchDocuments() {",
    "    // Page 1 of changes.list: it carries the removals AND documents, and",
    "    // reading it is the only time Drive will ever offer these ids.",
    "    this.reported.push(...REMOVALS);",
    "    for (let i = 0; i < PER_PAGE; i++) {",
    "      yield {",
    "        sourceId: `p1-${i}`,",
    "        title: `Page 1 doc ${i}`,",
    "        content: `page one body ${i}`,",
    '        date: "2026-01-02",',
    '        cursor: "P1",',
    "      };",
    "    }",
    "    // Page 2: documents only. Consuming it is what commits a cursor PAST",
    "    // page 1, so from here on nothing will report those removals again.",
    "    for (let i = 0; i < PER_PAGE; i++) {",
    "      yield {",
    "        sourceId: `p2-${i}`,",
    "        title: `Page 2 doc ${i}`,",
    "        content: `page two body ${i}`,",
    '        date: "2026-01-02",',
    '        cursor: "P2",',
    "      };",
    "    }",
    "    // Killed here: the generator is only resumed after the consumer has",
    "    // processed page 2's last document, so page 2's flush has already",
    "    // run and its cursor is committed.",
    `    process.exit(${KILL_EXIT_CODE});`,
    "  }",
    "}",
    "",
    "await new KilledDriveAgent().run();",
    '// Only reached if the kill did not happen, which the exit code reports.',
    "process.exit(0);",
  ].join("\n"),
);

/** A fresh sandbox MEMEX_ROOT for a child process. */
function makeProbeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "memex-kill-probe-"));
  probeRoots.push(root);
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(
    join(root, "data", "config.json"),
    JSON.stringify({
      timezone: "America/New_York",
      retentionYears: 2,
      retentionYearsBySource: {},
      retentionExemptSources: ["notes"],
    }),
  );
  return root;
}

/** Read the sandbox database back out through a child that owns that root. */
function readProbeState(root: string): { cursor: string | null; pending: string[] } {
  const res = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      'const s = await import("@memex/shared/server");' +
        'process.stdout.write("STATE:" + JSON.stringify({' +
        '  cursor: s.getSyncState("google-drive")?.last_cursor ?? null,' +
        '  pending: s.pendingRemovals("google-drive"),' +
        "}));",
    ],
    { env: { ...process.env, MEMEX_ROOT: root }, encoding: "utf8", cwd: PACKAGE_DIR },
  );
  const m = /STATE:(.*)$/.exec(res.stdout ?? "");
  assert.ok(m, `could not read the sandbox back:\n${res.stdout ?? ""}${res.stderr ?? ""}`);
  return JSON.parse(m[1]!) as { cursor: string | null; pending: string[] };
}

test("a hard kill mid-walk leaves the removals on disk, not just the cursor", () => {
  const root = makeProbeRoot();
  const ids = Array.from({ length: 30 }, (_, i) => `unshared-${i}`);

  const res = spawnSync(process.execPath, ["--import", "tsx", KILL_PROBE], {
    env: {
      ...process.env,
      MEMEX_ROOT: root,
      MEMEX_PROBE_REMOVALS: JSON.stringify(ids),
      MEMEX_PROBE_PER_PAGE: String(PROBE_PER_PAGE),
    },
    encoding: "utf8",
    cwd: PACKAGE_DIR,
  });

  assert.equal(
    res.status,
    KILL_EXIT_CODE,
    "the probe did not die where it was supposed to, so nothing below means anything:\n" +
      `${res.stdout ?? ""}${res.stderr ?? ""}`,
  );

  const state = readProbeState(root);

  // Half one: the cursor really did move past page 1 before the kill. Without
  // this, the removals could be re-read on the next run and losing them would
  // be untidy rather than permanent — the test would prove nothing.
  assert.equal(
    state.cursor,
    "P2",
    "no mid-walk flush committed a cursor, so this is not the gap the fix is about",
  );

  // Half two: and the ids were already durable when it did. `changes.list`
  // offers each removal exactly once, so ids still sitting in RAM at this
  // moment are gone for good, and a file a colleague unshared keeps answering
  // searches for the rest of the retention window.
  assert.deepEqual(
    state.pending.sort(),
    [...ids].sort(),
    "the cursor advanced past the page that reported these removals while the ids " +
      "existed only in the killed process's memory",
  );
});

/**
 * The ORDERING, on the path that actually carries documents.
 *
 * `"a walk that writes nothing still records its removals inside the run"`
 * above covers the empty-batch call site, and that is the only thing holding
 * `persistRemovals()` in place — moving it BELOW `commitBatchWithCursor` left
 * the whole suite green. But the empty case is not what the fix is about. The
 * claim is that the removal ids reach disk BEFORE the cursor that would make
 * them unrepeatable, and that claim only has teeth when there is a batch to
 * commit alongside the cursor.
 *
 * So: make the document write fail, and look at what survived. Drive reports
 * each removal exactly once from the page token it was asked about, and
 * reading the page spends it — so if the cursor can land while the ids are
 * still only in memory, those files stay in the index and in search results
 * until they age past the retention horizon, or for ever if pinned.
 *
 * A trigger rather than a malformed document: it fails the INSERT itself,
 * deterministically, without depending on how a driver happens to treat a
 * missing binding.
 */
class RemovalWithDocumentsAgent extends SyncAgent {
  readonly sourceType = "google-drive" as const;
  private readonly reported: string[] = [];

  constructor(private readonly removals: readonly string[]) {
    super();
  }
  protected cursorFromSince(_since: string): string {
    return "";
  }
  protected override removedSourceIds(): string[] {
    return this.reported;
  }
  protected override finalCursor(_lastSeen: string | null): string | null {
    return "NEW_START_TOKEN";
  }
  protected async *fetchDocuments(): AsyncGenerator<RawDocument> {
    this.reported.push(...this.removals);
    for (let i = 0; i < 2; i++) {
      yield {
        sourceId: `file-${i}`,
        title: `File ${i}`,
        content: "body",
        url: null,
        author: null,
        date: new Date("2026-03-12T12:00:00Z"),
        metadata: {},
      } as RawDocument;
    }
  }
}

test("removals reach disk before the cursor, on the path that carries documents", async () => {
  clearPendingRemovals("google-drive", pendingRemovals("google-drive"));
  clearSyncCursor("google-drive");

  const ids = ["unshared-x", "unshared-y"];
  getDB().exec(
    "CREATE TRIGGER memex_test_block_docs BEFORE INSERT ON documents " +
      "BEGIN SELECT RAISE(ABORT, 'document write failed'); END;",
  );

  let threw: unknown = null;
  try {
    await new RemovalWithDocumentsAgent(ids).run();
  } catch (e) {
    threw = e;
  } finally {
    getDB().exec("DROP TRIGGER IF EXISTS memex_test_block_docs");
  }

  assert.ok(threw, "the trigger was supposed to make the document write fail");

  // The whole point. If `persistRemovals()` runs after the commit, the commit
  // throws first and this is empty — while a run that had NOT failed would
  // have moved the cursor past the only page that will ever report these.
  assert.deepEqual(
    pendingRemovals("google-drive").sort(),
    [...ids].sort(),
    "the removal ids were still only in memory when the batch commit ran, so the " +
      "ordering guarantee this fix exists for does not hold on the non-empty path",
  );

  clearPendingRemovals("google-drive", pendingRemovals("google-drive"));
  clearSyncCursor("google-drive");
});
