import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureSharedIsBuilt } from "../testing/shared-build.js";
import type { chat_v1 } from "googleapis";
import type { chatClient, getOwnAddress } from "../google.js";

// The walk resolves the retention window and the timezone through getConfig(),
// which reads PROJECT_ROOT. Without this the result depends on whether the
// machine running the tests happens to have a data/config.json.
const sandbox = mkdtempSync(join(tmpdir(), "memex-chat-test-"));
mkdirSync(join(sandbox, "data"), { recursive: true });
writeFileSync(
  join(sandbox, "data", "config.json"),
  JSON.stringify({
    timezone: "America/New_York",
    retentionYears: 50,
    retentionYearsBySource: {},
    retentionExemptSources: ["notes"],
  }),
);
process.env.MEMEX_ROOT = sandbox;

// @memex/shared/server resolves to dist, so a direct `node --test` run would
// otherwise test the last build rather than the working tree.
ensureSharedIsBuilt();

const { GoogleChatAgent, chatFloor } = await import("./google-chat.js");
const { toZonedDate } = await import("@memex/shared/server");
type RawDocument = import("./base.js").RawDocument;
type SyncOptions = import("./base.js").SyncOptions;

after(() => rmSync(sandbox, { recursive: true, force: true }));

const NY = "America/New_York";

test("resuming reads from local midnight, not from the cursor", () => {
  // A 15-minute incremental run at 16:00 local. Reading from the cursor would
  // rebuild the day's document from the last 15 minutes and overwrite the
  // rest of the day.
  const cursor = "2026-06-15T20:00:00Z"; // 16:00 EDT
  const floor = chatFloor(cursor, null, NY);
  assert.equal(floor, "2026-06-15T04:00:00Z");
  assert.ok(floor! < cursor, "the floor must precede the cursor");
  assert.equal(
    toZonedDate(floor!, NY),
    toZonedDate(cursor, NY),
    "the floor must fall on the cursor's own local day",
  );
});

test("the floor never lands mid-way through an earlier day", () => {
  // This is what a fixed 24-hour lookback would do, and why it is wrong: it
  // would rebuild the PREVIOUS day from its afternoon onward.
  for (const cursor of [
    "2026-06-15T20:00:00Z",
    "2026-01-15T14:00:00Z",
    "2026-03-08T12:00:00Z", // spring forward
    "2026-11-01T18:00:00Z", // fall back
  ]) {
    const floor = chatFloor(cursor, null, NY)!;
    assert.equal(toZonedDate(floor, NY), toZonedDate(cursor, NY));
    assert.ok(floor <= cursor);
  }
});

test("a cursorless run falls back to the retention horizon, day-aligned", () => {
  // 2024-06-15T00:00:00Z is 20:00 on 2024-06-14 in New York, so local
  // midnight of that day is 2024-06-14T04:00:00Z. Milliseconds are gone too
  // — Chat's filter rejects them.
  assert.equal(chatFloor(null, "2024-06-15T00:00:00.000Z", NY), "2024-06-14T04:00:00Z");
});

test("no cursor and no retention horizon means no floor", () => {
  assert.equal(chatFloor(null, null, NY), null);
});

test("a cursor later than the retention horizon wins", () => {
  assert.equal(
    chatFloor("2026-06-15T20:00:00Z", "2024-01-01T00:00:00.000Z", NY),
    "2026-06-15T04:00:00Z",
  );
});

test("the retention horizon wins over an older cursor", () => {
  // `--since 2014-12-31` becomes a cursor. Honouring it would walk a decade
  // of history straight into a purge, while the run printed "clamped".
  assert.equal(
    chatFloor("2014-12-31T05:00:00Z", "2024-12-14T00:00:00.000Z", NY),
    "2024-12-13T05:00:00Z",
  );
});

test("the floor is local midnight whatever produced it", () => {
  // The invariant the whole function exists for. The horizon is NOT midnight
  // — floorFromYears subtracts years from now, so it carries the current time
  // of day. Returning it raw rebuilt that day's document from its tail.
  const horizons = [
    "2024-12-14T09:37:06.506Z",
    "2024-06-15T20:00:00.000Z",
    "2026-03-08T12:00:00.000Z", // spring forward
    "2026-11-01T18:00:00.000Z", // fall back
  ];
  for (const horizon of horizons) {
    for (const cursor of [null, "2014-01-01T00:00:00Z", "2030-01-01T00:00:00Z"]) {
      const floor = chatFloor(cursor, horizon, NY)!;
      assert.equal(
        floor,
        chatFloor(floor, null, NY),
        `floor ${floor} (horizon ${horizon}, cursor ${cursor}) is not local midnight`,
      );
    }
  }
});

test("a cursor with no retention horizon is still honoured", () => {
  assert.equal(chatFloor("2026-06-15T20:00:00Z", null, NY), "2026-06-15T04:00:00Z");
});

/** Same gap guard as Gmail, over RFC-3339 instead of epoch seconds. */
class ChatProbe extends GoogleChatAgent {
  covers(runCursor: string | null, stored: string | null): boolean {
    return this.coversStored(runCursor, stored);
  }

  /**
   * Sets only what the walk itself would set — the newest message seen and
   * whether a space was skipped — and lets production decide the rest. The
   * earlier version assigned `endCursor` using a copy of the production
   * expression, so it passed no matter what that expression said.
   */
  endOfRun(opts: {
    stored: string | null;
    newest: string | null;
    incomplete: boolean;
    lastSeen: string | null;
  }): string | null {
    this.storedCursor = opts.stored;
    this.incomplete = opts.incomplete;
    this.endCursor = opts.newest ?? null;
    return this.finalCursor(opts.lastSeen);
  }

  markSpaceUnreadable(): boolean {
    this.incomplete = false;
    this.noteUnreadableSpace("spaces/AAA", new Error("403"));
    return this.incomplete;
  }
}

test("a run that skipped a space does not move the cursor", () => {
  const held = "2026-06-01T00:00:00.000000Z";
  assert.equal(
    new ChatProbe().endOfRun({
      stored: held,
      newest: "2026-12-01T00:00:00.000000Z",
      incomplete: true,
      lastSeen: "2026-12-01T00:00:00.000000Z",
    }),
    held,
    "the remainder of the skipped space would otherwise be behind the cursor",
  );
});

test("an incomplete FIRST run does not fall through to the newest message", () => {
  // storedCursor is null before the first sync, so `endCursor ?? lastSeen`
  // fell straight through to lastSeen — which on a --since run IS the
  // --since value. Incompleteness has to be its own flag, not a null.
  assert.equal(
    new ChatProbe().endOfRun({
      stored: null,
      newest: null,
      incomplete: true,
      lastSeen: "2026-12-01T00:00:00Z",
    }),
    null,
  );
});

test("a complete run does advance to the newest message seen", () => {
  const newest = "2026-12-01T00:00:00.123456Z";
  assert.equal(
    new ChatProbe().endOfRun({
      stored: "2026-06-01T00:00:00.000000Z",
      newest,
      incomplete: false,
      lastSeen: newest,
    }),
    newest,
    "if this fails the guard has stopped ordinary syncing, not data loss",
  );
});

test("an unreadable space marks the run incomplete", () => {
  // Without this the cursor advances past a space that was never read.
  assert.equal(new ChatProbe().markSpaceUnreadable(), true);
});

test("a stored cursor with microseconds still compares as equal-or-earlier", () => {
  // The stored cursor is a message.createTime taken verbatim from the API and
  // carries microseconds; cursorFromSince writes whole seconds. "." < "Z", so
  // a string compare called an equal run later than the stored position.
  const probe = new ChatProbe();
  assert.equal(probe.covers("2026-12-01T00:00:00Z", "2026-12-01T00:00:00.123456Z"), true);
  assert.equal(probe.covers("2026-12-01T00:00:01Z", "2026-12-01T00:00:00.123456Z"), false);
});

test("an unparseable cursor is refused rather than assumed to cover", () => {
  assert.equal(new ChatProbe().covers("not-a-date", "2026-12-01T00:00:00.123456Z"), false);
});

test("a --since AFTER the stored cursor does not cover it", () => {
  assert.equal(
    new ChatProbe().covers("2026-12-01T00:00:00Z", "2026-06-01T00:00:00Z"),
    false,
  );
});

test("a --since BEFORE the stored cursor covers it", () => {
  assert.equal(
    new ChatProbe().covers("2026-06-01T00:00:00Z", "2026-12-01T00:00:00Z"),
    true,
  );
});

test("a first sync has nothing to cover", () => {
  assert.equal(new ChatProbe().covers("2026-12-01T00:00:00Z", null), true);
});

test("a stored cursor that does not parse is not worth protecting", () => {
  // Date.parse of a corrupt cursor is NaN, which fails every comparison. The
  // earlier version refused the commit on that, which meant the corrupt value
  // could never be replaced — the source was wedged until someone ran
  // `reset-cursor` by hand.
  assert.equal(new ChatProbe().covers("2026-06-15T20:00:00Z", "garbage"), true);
});

test("a run cursor that does not parse never overwrites a good stored one", () => {
  // The other direction is still a refusal: the stored cursor is fine, and
  // writing garbage over it is exactly the loss this guard exists for.
  assert.equal(new ChatProbe().covers("garbage", "2026-06-15T20:00:00Z"), false);
});

/**
 * Drives the REAL walk against a scripted Chat API.
 *
 * ChatProbe above sets `endCursor` itself, so it cannot tell whether the line
 * that assigns it still exists. This one never touches it: the only way the
 * high-water mark gets set is production code running.
 */
class ChatWalkProbe extends GoogleChatAgent {
  readonly listed: string[] = [];

  constructor(
    stored: string | null,
    private readonly spaces: Record<string, chat_v1.Schema$Message[] | "forbidden">,
  ) {
    super();
    this.storedCursor = stored;
  }

  protected override chat(): ReturnType<typeof chatClient> {
    const fake = {
      spaces: {
        list: async () => ({
          data: {
            spaces: Object.keys(this.spaces).map((name) => ({
              name,
              displayName: name.replace("spaces/", ""),
              spaceType: "SPACE",
            })),
          },
        }),
        messages: {
          list: async (params: { parent?: string }) => {
            const name = params.parent ?? "";
            this.listed.push(name);
            const scripted = this.spaces[name];
            if (scripted === "forbidden") throw new Error("403 permission denied");
            return { data: { messages: scripted ?? [] } };
          },
        },
      },
    };
    return Promise.resolve(fake as unknown as Awaited<ReturnType<typeof chatClient>>);
  }

  protected override ownAddress(): ReturnType<typeof getOwnAddress> {
    return Promise.resolve({ email: "me@example.com", domain: "example.com" } as Awaited<
      ReturnType<typeof getOwnAddress>
    >);
  }

  /** The directory lookup is a People API call and is not what these test. */
  protected override async prefetchNames(): Promise<void> {}

  async walk(opts: SyncOptions = {}): Promise<RawDocument[]> {
    const out: RawDocument[] = [];
    for await (const raw of this.fetchDocuments(this.storedCursor, opts)) out.push(raw);
    return out;
  }

  /**
   * What the base class would commit after that walk.
   *
   * `base.run` seeds lastSeenCursor with the RUN cursor (base.ts:298), not
   * null — Chat documents carry `cursor: null`, so nothing ever replaces it.
   * Passing null here would have tested a case production never reaches.
   */
  /**
   * What actually lands in sync_state, not finalCursor's raw return.
   *
   * A null cursor is never written: `UPDATE_SYNC_STATE_SQL` COALESCEs
   * `last_cursor`, so `finalCursor` returning null means "stand still" — the
   * same outcome the lastSeen fallback used to reach by a route that could
   * also move the cursor BACKWARDS. Asserting the raw return made the test
   * pass either way.
   */
  endOfRun(runCursor: string | null = this.storedCursor): string | null {
    const next = this.finalCursor(runCursor);
    return next === null || this.isEmptyCursor(next) ? this.storedCursor : next;
  }

  /** finalCursor's raw return, for the cases that care about the difference. */
  rawFinalCursor(runCursor: string | null = this.storedCursor): string | null {
    return this.finalCursor(runCursor);
  }
}

function msg(createTime: string, text: string): chat_v1.Schema$Message {
  return { name: `m/${createTime}`, createTime, text, sender: { name: "users/1" } };
}

test("the walk commits the newest message it saw, across every space", async () => {
  const probe = new ChatWalkProbe("2026-06-01T00:00:00Z", {
    "spaces/A": [msg("2026-06-10T14:00:00Z", "early"), msg("2026-06-12T09:00:00Z", "later")],
    "spaces/B": [msg("2026-06-11T23:00:00Z", "middle")],
  });
  await probe.walk();

  // The high-water mark is a MAX across spaces, not the last message read:
  // spaces/B finishes after spaces/A but its newest message is older.
  assert.equal(probe.endOfRun(), "2026-06-12T09:00:00Z");
});

test("a run that saw nothing new keeps the stored cursor", async () => {
  const probe = new ChatWalkProbe("2026-06-01T00:00:00Z", { "spaces/A": [] });
  await probe.walk();

  // `newest` starts at the cursor, so an empty run re-commits it rather than
  // writing null and sending the next run back to the retention horizon.
  assert.equal(probe.endOfRun(), "2026-06-01T00:00:00Z");
});

test("a space the app cannot read holds the cursor where it was", async () => {
  const probe = new ChatWalkProbe("2026-06-01T00:00:00Z", {
    "spaces/A": [msg("2026-06-12T09:00:00Z", "readable")],
    "spaces/B": "forbidden",
  });
  await probe.walk();

  // Committing here would put spaces/B's unread history permanently behind
  // the cursor: never fetched again, and no error anywhere to say so.
  assert.equal(probe.endOfRun(), "2026-06-01T00:00:00Z");
});

test("a walk stopped by --limit does not advance the cursor", async () => {
  const probe = new ChatWalkProbe("2026-06-01T00:00:00Z", {
    "spaces/A": [msg("2026-06-10T14:00:00Z", "one"), msg("2026-06-12T09:00:00Z", "two")],
    "spaces/B": [msg("2026-06-13T09:00:00Z", "unreached")],
  });
  const docs = await probe.walk({ limit: 1 });

  assert.equal(docs.length, 1);
  assert.equal(probe.listed.length, 1, "it must stop before reading spaces/B");
  // The return beats the assignment at the end of the walk, so endCursor is
  // never armed and finalCursor falls through to the run cursor — which is
  // the stored one. Standing still is the point: spaces/B was never read.
  assert.equal(probe.endOfRun(), "2026-06-01T00:00:00Z");
});

test("--since plus --limit leaves the Chat cursor where it was", () => {
  // This used to commit the `--since` value over a newer stored cursor,
  // because finalCursor fell through to lastSeen and a `--limit` run's
  // lastSeen IS the run cursor. Backwards was safe — the next run re-reads —
  // but the same fallback moving FORWARD would skip history, which is why
  // gmail.ts ignores lastSeen outright. Chat now does the same.
  const probe = new ChatWalkProbe("2026-06-01T00:00:00Z", {});

  assert.equal(probe.rawFinalCursor("2026-01-01T00:00:00Z"), null, "no position to commit");
  assert.equal(
    probe.endOfRun("2026-01-01T00:00:00Z"),
    "2026-06-01T00:00:00Z",
    "so the stored cursor stands",
  );
});

test("a --since behind the retention horizon is not committed as the cursor", async () => {
  // `--since 2014-01-01` becomes the run cursor. A window with no messages
  // used to commit it straight back, storing a position years outside the
  // retention window that every later run then walked from.
  // This sandbox's window is 50 years, so 1950 is outside it.
  const SINCE = "1950-01-01T00:00:00Z";
  const probe = new ChatWalkProbe(SINCE, { "spaces/A": [] });
  await probe.walk();

  const committed = probe.endOfRun(SINCE)!;
  assert.ok(
    committed > SINCE,
    `expected the clamped horizon, got the raw --since back: ${committed}`,
  );
});

test("a microsecond createTime in the floor's own second still counts", () => {
  // "…:00.573391Z" vs "…:00Z" compared as STRINGS sorts the wrong way round:
  // "." is 0x2E and "Z" is 0x5A, so the newer value reads as older and the
  // high-water mark silently ignores it. coversStored already parses instants
  // for this reason; the mark has to as well.
  const day = "2026-06-15T04:00:00Z";
  const micro = "2026-06-15T04:00:00.573391Z";
  assert.ok(!(micro > day), "this is the string-compare trap being guarded");
  assert.ok(Date.parse(micro) > Date.parse(day), "and it really is the later instant");
});

test("the high-water mark takes a microsecond message over a day-aligned floor", async () => {
  const probe = new ChatWalkProbe("2026-06-15T04:00:00Z", {
    "spaces/A": [msg("2026-06-15T04:00:00.573391Z", "right on the boundary")],
  });
  await probe.walk();

  assert.equal(probe.endOfRun(), "2026-06-15T04:00:00.573391Z");
});
