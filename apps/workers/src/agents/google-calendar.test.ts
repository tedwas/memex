import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { calendarClient } from "../google.js";
import { ensureSharedIsBuilt } from "../testing/shared-build.js";

/**
 * A config this suite owns, because the agent reads the real one.
 *
 * The walk resolves its retention floor through `getConfig()` and asks the
 * same config whether to sync other people's personal calendars, and
 * `getConfig()` resolves from PROJECT_ROOT. Without this the suite reads
 * whatever the developer running it happens to have in data/config.json, so
 * what it proves depends on the machine. There is no data/config.json in a
 * fresh checkout, which is the worst version of this: it passes everywhere
 * CI runs and asserts something different on the one machine that matters.
 *
 * MEMEX_ROOT has to be set BEFORE the first import of anything from
 * @memex/shared, because PROJECT_ROOT resolves once at module load and
 * getConfig() caches. Hence the dynamic imports below — a static `import` is
 * hoisted above this block and would silently defeat it. The test directly
 * below asserts the override actually took, so a future static import fails
 * loudly instead of quietly reading the developer's own corpus settings.
 *
 * The two windows differ on purpose: a floor taken from the global
 * `retentionYears` instead of the calendar's own entry would read 50 years,
 * not 40, and the backfill assertion below would catch it.
 */
const CALENDAR_RETENTION_YEARS = 40;
const GLOBAL_RETENTION_YEARS = 50;
/** What paths.ts means by a year: floorFromYears uses 365.25 days. */
const RETENTION_MS = CALENDAR_RETENTION_YEARS * 365.25 * 86_400_000;

const sandbox = mkdtempSync(join(tmpdir(), "memex-calendar-test-"));
mkdirSync(join(sandbox, "data"), { recursive: true });
writeFileSync(
  join(sandbox, "data", "config.json"),
  JSON.stringify({
    timezone: "America/New_York",
    retentionYears: GLOBAL_RETENTION_YEARS,
    retentionYearsBySource: { "google-calendar": CALENDAR_RETENTION_YEARS },
    retentionExemptSources: ["notes"],
    privacy: { syncOtherPeoplesPersonalCalendars: false },
  }),
);
process.env.MEMEX_ROOT = sandbox;

// Dynamic, and after the guard: the agent reaches @memex/shared/server,
// which resolves to dist. A static import would be hoisted above the build
// and this file would test the last build rather than the working tree.
ensureSharedIsBuilt();
const { GoogleCalendarAgent, isEmptyCursorMap, seedCursors } = await import(
  "./google-calendar.js"
);
const { PROJECT_ROOT, retentionYearsFor, getConfig } = await import("@memex/shared/server");

after(() => rmSync(sandbox, { recursive: true, force: true }));

test("the suite reads its own config, not whatever this machine has", () => {
  // Not a formality: if anyone adds a static import of @memex/shared above,
  // PROJECT_ROOT resolves before MEMEX_ROOT is set and every retention
  // assertion below starts measuring the developer's config instead.
  assert.equal(PROJECT_ROOT, sandbox);
  assert.equal(retentionYearsFor("google-calendar"), CALENDAR_RETENTION_YEARS);
  assert.equal(getConfig().privacy.syncOtherPeoplesPersonalCalendars, false);
});

/**
 * Calendar's cursor is a JSON map of calendarId -> syncToken, which is the
 * only composite cursor in the project and the reason the base class cannot
 * just compare against "".
 */

test("an empty map is an empty cursor", () => {
  // JSON.stringify({}) is what finalCursor returns when a run collected no
  // tokens. It went straight past the base class's `=== ""` check and wiped
  // every stored per-calendar token.
  assert.equal(isEmptyCursorMap("{}"), true);
  assert.equal(isEmptyCursorMap(""), true);
});

test("a map holding tokens is not empty", () => {
  assert.equal(isEmptyCursorMap('{"primary":"TOK_A"}'), false);
});

test("null is not empty — it is a source that has never synced", () => {
  assert.equal(isEmptyCursorMap(null), false);
});

test("a legacy bare token is not empty", () => {
  // Before the map, a bare primary syncToken was stored on its own.
  // parseCursors still reads one as { primary: <raw> }, so it is a real
  // position and must not be mistaken for an empty map and discarded.
  assert.equal(isEmptyCursorMap("TOK_LEGACY_BARE"), false);
  assert.deepEqual(seedCursors("TOK_LEGACY_BARE", "TOK_LEGACY_BARE").request, {
    primary: "TOK_LEGACY_BARE",
  });
});

test("--since backfills from nothing but still commits onto the stored map", () => {
  const stored = '{"primary":"TOK_A","team":"TOK_B"}';
  const seeded = seedCursors("", stored);

  // Nothing to sync from: every calendar gets a timeMin backfill.
  assert.deepEqual(seeded.request, {});
  // But the tokens a truncated run never revisits must survive the commit.
  assert.deepEqual(seeded.commit, { primary: "TOK_A", team: "TOK_B" });
});

test("an ordinary run syncs from the stored map and commits onto it", () => {
  const stored = '{"primary":"TOK_A"}';
  const seeded = seedCursors(stored, stored);
  assert.deepEqual(seeded.request, { primary: "TOK_A" });
  assert.deepEqual(seeded.commit, { primary: "TOK_A" });
});

test("a first run starts both sides empty", () => {
  const seeded = seedCursors(null, null);
  assert.deepEqual(seeded.request, {});
  assert.deepEqual(seeded.commit, {});
});

/**
 * The helpers above are pure, which is exactly why they cannot prove the
 * agent USES them. These exercise the real GoogleCalendarAgent — the class
 * that ships — without reaching the Calendar API.
 */
class CalendarProbe extends GoogleCalendarAgent {
  seedFrom(runCursor: string | null, stored: string | null): void {
    this.storedCursor = stored;
    this.seedCursorState(runCursor);
  }
  emptyCheck(next: string | null): boolean {
    return this.isEmptyCursor(next);
  }
  commitCursor(): string | null {
    return this.finalCursor(null);
  }
}

/**
 * Drives the REAL fetchDocuments against a fake Calendar API.
 *
 * The probe above calls seedCursorState directly, so it proves the helper is
 * wired to the maps — and nothing about whether the agent ever calls it.
 * Deleting that one line left all of these green while every calendar
 * backfilled on every run and a truncated run committed a map holding only
 * the calendars it had reached.
 */
class CalendarWalkProbe extends GoogleCalendarAgent {
  readonly eventsListParams: Record<string, unknown>[] = [];

  constructor(
    private readonly stored: string | null,
    private readonly calendars: Record<string, unknown>[] = [
      { id: "primary", primary: true, summary: "Me" },
    ],
    /** Calendar ids whose events.list returns no nextSyncToken. */
    private readonly noToken: string[] = [],
    /** A second calendarList page, to exercise pagination. */
    private readonly calendarsPage2: Record<string, unknown>[] = [],
  ) {
    super();
  }

  readonly calendarListPages: (string | null)[] = [];

  protected override calendar(): ReturnType<typeof calendarClient> {
    const fake = {
      calendarList: {
        // Paged so a test can prove the walk reads past the first 250.
        list: async (params: { pageToken?: string } = {}) => {
          this.calendarListPages.push(params.pageToken ?? null);
          if (this.calendarsPage2.length === 0) return { data: { items: this.calendars } };
          return params.pageToken
            ? { data: { items: this.calendarsPage2 } }
            : { data: { items: this.calendars, nextPageToken: "CAL_P2" } };
        },
      },
      events: {
        list: async (params: Record<string, unknown>) => {
          this.eventsListParams.push(params);
          const id = String(params.calendarId);
          if (this.noToken.includes(id)) return { data: { items: [] } };
          return { data: { items: [], nextSyncToken: `TOK_NEW_${id}` } };
        },
      },
    };
    return Promise.resolve(fake as unknown as Awaited<ReturnType<typeof calendarClient>>);
  }

  async walk(cursor: string | null): Promise<string | null> {
    this.storedCursor = this.stored;
    for await (const _ of this.fetchDocuments(cursor, {})) {
      // drained; this fake yields no events
    }
    return this.finalCursor(null);
  }
}

test("fetchDocuments actually seeds the request map — an ordinary run syncs by token", async () => {
  const probe = new CalendarWalkProbe('{"primary":"TOK_A"}');
  await probe.walk('{"primary":"TOK_A"}');

  // If the seeding call is missing, requestCursors stays {} and this becomes
  // a timeMin backfill instead — silently, and on every single run.
  assert.equal(probe.eventsListParams[0]?.syncToken, "TOK_A");
  assert.equal(probe.eventsListParams[0]?.timeMin, undefined);
});

test("fetchDocuments prunes calendars this run can no longer see", async () => {
  const probe = new CalendarWalkProbe('{"primary":"TOK_A","gone":"TOK_B"}');
  const before = Date.now();
  const committed = await probe.walk("");
  const after = Date.now();

  // "" forces a backfill, so this run asks for no token...
  assert.equal(probe.eventsListParams[0]?.syncToken, undefined);

  // ...and it backfills from the RETENTION FLOOR. Asserting only that
  // timeMin is truthy could never fail: backfillFloor returns an ISO string
  // on every path, epoch included. Dropping the retention clamp entirely and
  // walking from 1970 passed that check, and 1970 is the unbounded Drive
  // trap in the README wearing a calendar's clothes.
  const timeMin = probe.eventsListParams[0]?.timeMin;
  assert.equal(typeof timeMin, "string", "a --since run must backfill by time");
  const sent = Date.parse(String(timeMin));
  assert.ok(
    sent >= before - RETENTION_MS && sent <= after - RETENTION_MS,
    `timeMin ${String(timeMin)} is not this source's ${CALENDAR_RETENTION_YEARS}-year ` +
      `retention floor (${new Date(before - RETENTION_MS).toISOString()})`,
  );

  // ...and "gone" is pruned because calendarList no longer lists it, while
  // primary picks up the token this run earned. A calendar id IS an email
  // address, so an unshared calendar left in the map keeps a colleague's
  // address in sync_state indefinitely.
  assert.equal(committed, '{"primary":"TOK_NEW_primary"}');
});

test("the commit map keeps tokens for visible calendars the run never reached", async () => {
  // The seeding claim the previous test's name used to make, actually tested:
  // "team" is still listed by calendarList, so its token must survive a run
  // that only ever walked primary.
  // "team" is still visible, so it is not pruned — but its walk returns no
  // new sync token, so the commit map has to fall back on the stored one.
  // Seeding commit from {} instead of from storage loses it silently.
  const probe = new CalendarWalkProbe(
    '{"primary":"TOK_A","team":"TOK_B"}',
    [
      { id: "primary", primary: true, summary: "Me" },
      { id: "team", summary: "Team" },
    ],
    ["team"],
  );
  const committed = await probe.walk('{"primary":"TOK_A","team":"TOK_B"}');

  assert.equal(committed, '{"primary":"TOK_NEW_primary","team":"TOK_B"}');
});

test("the real agent treats an empty map as an empty cursor", () => {
  // Without the override the base class compares against "" and commits
  // "{}", wiping every per-calendar sync token.
  assert.equal(new CalendarProbe().emptyCheck("{}"), true);
  assert.equal(new CalendarProbe().emptyCheck('{"primary":"TOK_A"}'), false);
});

test("the real agent keeps stored tokens through a --since run", () => {
  const probe = new CalendarProbe();
  // --since hands the agent "" to force a backfill; the stored map must
  // still be what it commits onto.
  probe.seedFrom("", '{"primary":"TOK_A","team":"TOK_B"}');
  assert.equal(probe.commitCursor(), '{"primary":"TOK_A","team":"TOK_B"}');
});

test("the real agent commits an empty map when nothing was ever stored", () => {
  const probe = new CalendarProbe();
  probe.seedFrom("", null);
  // "{}" — which isEmptyCursor then stops from overwriting anything.
  assert.equal(probe.commitCursor(), "{}");
  assert.equal(probe.emptyCheck(probe.commitCursor()), true);
});

test("the calendar list is paginated, so tokens past page 1 survive", async () => {
  // The prune below the list deletes the stored sync token of every calendar
  // NOT in it. Reading one page capped at 250 meant calendar 251 onward lost
  // its token on every run — a full re-expansion of each, every sync — and
  // those calendars were never walked either.
  const stored = JSON.stringify({ primary: "TOK_A", "c251@group.calendar.google.com": "TOK_B" });
  const probe = new CalendarWalkProbe(
    stored,
    [{ id: "primary", primary: true, summary: "Me" }],
    [],
    [{ id: "c251@group.calendar.google.com", summary: "Calendar 251" }],
  );
  const committed = await probe.walk(stored);

  assert.deepEqual(probe.calendarListPages, [null, "CAL_P2"], "it must ask for page 2");
  assert.ok(
    probe.eventsListParams.some((p) => p.calendarId === "c251@group.calendar.google.com"),
    "a calendar on page 2 must still be walked",
  );
  assert.ok(
    JSON.parse(committed!)["c251@group.calendar.google.com"],
    "its token must survive the prune",
  );
});

/**
 * The +90-day horizon and the retention floor, on the INCREMENTAL path.
 *
 * `timeMin` and `timeMax` ride only on the backfill branch, because Google
 * rejects either alongside a `syncToken` with a 400. Nothing documents a sync
 * token as carrying the first request's window forward, and `singleEvents` is
 * not in that disallowed set — so once a calendar has a token, expansion is
 * still on and the window that made the corpus bounded is gone. The bound has
 * to be applied to what comes back.
 */
const DAY_MS = 86_400_000;
const TOKEN_CURSOR = '{"primary":"TOK_A"}';

/** ISO timestamp this many ms from now. */
const at = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString();
/** An all-day event's `start.date`: a bare YYYY-MM-DD. */
const allDayAt = (offsetMs: number): string => at(offsetMs).slice(0, 10);

function windowEvents(): Record<string, unknown>[] {
  return [
    { id: "soon", status: "confirmed", summary: "Next week", start: { dateTime: at(7 * DAY_MS) } },
    {
      id: "allday-soon",
      status: "confirmed",
      summary: "Tomorrow, all day",
      start: { date: allDayAt(DAY_MS) },
    },
    // The 2054 instances, in miniature.
    {
      id: "far-future",
      status: "confirmed",
      summary: "Biweekly 1:1, instance 722",
      start: { dateTime: at(400 * DAY_MS) },
    },
    {
      id: "allday-far-future",
      status: "confirmed",
      summary: "All-day, next year",
      start: { date: allDayAt(400 * DAY_MS) },
    },
    // Older than this source's retention window, so it would be fetched,
    // redacted, written and embedded only for the next purge to delete it.
    {
      id: "pre-retention",
      status: "confirmed",
      summary: "Long before the floor",
      start: { dateTime: at(-45 * 365 * DAY_MS) },
    },
    // No start of any kind. `date` falls back to `updated` for these.
    { id: "no-start", status: "confirmed", summary: "Undated", updated: at(-DAY_MS) },
  ];
}

class CalendarIncrementalProbe extends GoogleCalendarAgent {
  readonly eventsListParams: Record<string, unknown>[] = [];

  constructor(private readonly events: Record<string, unknown>[]) {
    super();
  }

  protected override ownDomain(): string {
    return "example.com";
  }

  protected override calendar(): ReturnType<typeof calendarClient> {
    const fake = {
      calendarList: {
        list: async () => ({ data: { items: [{ id: "primary", primary: true, summary: "Me" }] } }),
      },
      events: {
        list: async (params: Record<string, unknown>) => {
          this.eventsListParams.push(params);
          return { data: { items: this.events, nextSyncToken: "TOK_NEW" } };
        },
      },
    };
    return Promise.resolve(fake as unknown as Awaited<ReturnType<typeof calendarClient>>);
  }

  /** Source ids of everything the real walk actually yields. */
  async yielded(): Promise<string[]> {
    this.storedCursor = TOKEN_CURSOR;
    const ids: string[] = [];
    for await (const doc of this.fetchDocuments(TOKEN_CURSOR, {})) ids.push(doc.sourceId);
    return ids;
  }
}

test("an incremental call sends no window at all, and still expands recurrences", async () => {
  // The premise of everything below. If this ever stops being true — if the
  // API starts accepting timeMin/timeMax with a syncToken — the filter in
  // walkCalendar becomes belt-and-braces rather than the only bound there is.
  const probe = new CalendarIncrementalProbe([]);
  await probe.yielded();

  assert.equal(probe.eventsListParams[0]?.syncToken, "TOK_A");
  assert.equal(probe.eventsListParams[0]?.timeMin, undefined);
  assert.equal(probe.eventsListParams[0]?.timeMax, undefined);
  assert.equal(probe.eventsListParams[0]?.singleEvents, true);
});

test("the +90-day horizon holds on the incremental path", async () => {
  const ids = await new CalendarIncrementalProbe(windowEvents()).yielded();

  assert.ok(ids.includes("soon"), "an event inside the window must still be synced");
  assert.ok(ids.includes("allday-soon"), "an all-day start.date must be read, not ignored");
  assert.equal(
    ids.includes("far-future"),
    false,
    "an event starting beyond +90 days must not be synced by an incremental run",
  );
  assert.equal(
    ids.includes("allday-far-future"),
    false,
    "an all-day event beyond +90 days must not be synced either",
  );
});

test("the retention floor holds on the incremental path", async () => {
  const ids = await new CalendarIncrementalProbe(windowEvents()).yielded();

  assert.equal(
    ids.includes("pre-retention"),
    false,
    "an event older than this source's retention window must not be ingested",
  );
});

test("an event with no usable start is kept, not dropped", async () => {
  // Deliberate: these are dated by `updated`, not by a future start, so they
  // are not the recurrence instances the horizon exists to stop. A filter
  // that drops what it cannot classify shrinks the corpus silently.
  const ids = await new CalendarIncrementalProbe(windowEvents()).yielded();
  assert.ok(ids.includes("no-start"));
});

/**
 * Trust comes from the ORGANISER, not a literal.
 *
 * This was `trust: "internal"` hardcoded. Anyone who knows your work address
 * can put an event on your primary calendar by sending an invite; the title,
 * description and organiser name are then entirely attacker-written, and the
 * query session showed no ⚠ EXTERNAL on any of it.
 */
class CalendarTrustProbe extends GoogleCalendarAgent {
  constructor(private readonly organizer: Record<string, string> | undefined) {
    super();
  }

  protected override ownDomain(): string {
    return "example.com";
  }

  protected override calendar(): ReturnType<typeof calendarClient> {
    const fake = {
      calendarList: {
        list: async () => ({ data: { items: [{ id: "primary", primary: true, summary: "Me" }] } }),
      },
      events: {
        list: async () => ({
          data: {
            items: [
              {
                id: "evt1",
                status: "confirmed",
                summary: "Lunch",
                organizer: this.organizer,
                start: { dateTime: "2026-06-15T12:00:00-04:00" },
              },
            ],
            nextSyncToken: "TOK",
          },
        }),
      },
    };
    return Promise.resolve(fake as unknown as Awaited<ReturnType<typeof calendarClient>>);
  }

  async trust(): Promise<string | undefined> {
    for await (const doc of this.fetchDocuments(null, {})) return doc.trust;
    return undefined;
  }
}

test("an event organised from inside the domain is internal", async () => {
  const probe = new CalendarTrustProbe({ email: "colleague@example.com" });
  assert.equal(await probe.trust(), "internal");
});

test("an invite from a stranger is EXTERNAL", async () => {
  const probe = new CalendarTrustProbe({ email: "stranger@evil.net" });
  assert.equal(await probe.trust(), "external");
});

test("a look-alike organiser domain is external", async () => {
  const probe = new CalendarTrustProbe({ email: "x@notexample.com" });
  assert.equal(await probe.trust(), "external");
});

test("a Google calendar-system organiser falls back to internal", async () => {
  // Deliberate: these name the calendar, not an author, so treating them as
  // external would put a marker on every shared-calendar event and stop the
  // marker meaning anything.
  const probe = new CalendarTrustProbe({ email: "abc123@group.calendar.google.com" });
  assert.equal(await probe.trust(), "internal");
});
