import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureSharedIsBuilt } from "../testing/shared-build.js";

/**
 * Two claims about the meetings pass: the window bound, and the date each row
 * is filed under.
 *
 * Every date in daily_activity is a bare YYYY-MM-DD in the configured zone, so
 * both have to ask that same question. The window bound did not: comparing
 * `Date.parse(start_time)` against `Date.parse(from)` weighed an instant
 * against a clock reading in another zone, because `from` is a bare day and
 * `Date.parse` reads that as UTC midnight. The `date` column has the same
 * trap one line further on — `start_time.slice(0, 10)` is the UTC day, which
 * agrees with the New York day for most of the clock and disagrees for the
 * five hours that matter.
 */
ensureSharedIsBuilt();

/**
 * Freeze the clock so the fixtures below can be real dates with a known
 * offset.
 *
 * The window is the last 30 days of whenever the suite runs, so a fixture
 * written as a literal date is outside it tomorrow, and one written relative
 * to `Date.now()` lands on a different side of the DST switch depending on the
 * month — in which case the test cannot say whether it expects EST or EDT and
 * is really only asserting what the code it tests already computed. A fixed
 * now makes the offsets facts: 2026-02-18 to 2026-03-20 straddles the switch
 * (DST starts Sunday 2026-03-08), so both sides are available inside one
 * window.
 *
 * AFTER `ensureSharedIsBuilt`, deliberately. Its cross-process build lock
 * gives up on a live holder by comparing `Date.now()` against a deadline, and
 * a frozen clock turns that into a wait with no end when another test file is
 * mid-build.
 */
const NOW = Date.parse("2026-03-20T12:00:00Z");
mock.timers.enable({ apis: ["Date"], now: NOW });
after(() => mock.timers.reset());

const sandbox = mkdtempSync(join(tmpdir(), "memex-activity-test-"));
mkdirSync(join(sandbox, "data"), { recursive: true });
// West of UTC, so the error shows up as the tail of the day BEFORE the window
// leaking in. East of UTC the same bug drops the start of the first day
// instead; one zone can only demonstrate one side of it.
writeFileSync(join(sandbox, "data", "config.json"), JSON.stringify({ timezone: "America/New_York" }));
process.env.MEMEX_ROOT = sandbox;

after(() => rmSync(sandbox, { recursive: true, force: true }));

const { rebuildDailyActivity } = await import("./daily-activity.js");
const { getDailyActivity, toZonedDate, upsertUnifiedMeetingsBatch, upsertDocumentsBatch } =
  await import("@memex/shared/server");

/** Mirrors WINDOW_DAYS in daily-activity.ts. */
const WINDOW_DAYS = 30;
/**
 * The day the window opens on, which with the clock frozen above is
 * 2026-02-18 — 30 days before 2026-03-20T12:00:00Z is 2026-02-18T12:00:00Z,
 * and New York is five hours behind it, so still the same date.
 */
const from = toZonedDate(new Date(Date.now() - WINDOW_DAYS * 86_400_000));

/**
 * 01:00 UTC on the window's opening day. In New York that is the EVENING of
 * the day before — 20:00 EST or 21:00 EDT, so the season does not matter — yet
 * as an instant it is an hour LATER than the UTC midnight `Date.parse(from)`
 * produces. That gap is the bug: one hour, or five, of the wrong day.
 */
const eveningBefore = `${from}T01:00:00Z`;
/**
 * 02:00 UTC on the day AFTER the window opens, which is 21:00 EST on the
 * opening day itself — inside the window, and inside it by the local day
 * rather than by coincidence.
 *
 * It was midday UTC on the opening day, where the UTC date and the New York
 * date are the same string. That made the `date` assertion at the bottom of
 * this test true either way, and `date: start_time.slice(0, 10)` in place of
 * `toZonedDate(...)` passed the whole suite.
 */
const insideWindow = `${nextDay(from)}T02:00:00Z`;

/** The next calendar day of a bare YYYY-MM-DD, as a bare YYYY-MM-DD. */
function nextDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

const meeting = (id: string, start: string) => ({
  meeting_id: id,
  title: id,
  start_time: start,
  end_time: null,
  calendar_event_id: null,
  transcript_doc_id: null,
  participants: "[]",
  location: null,
  notes_url: null,
});

test("the meetings pass is bounded by the local day, not by UTC midnight", () => {
  // Pin the setup first: if these ever stop holding, the assertions below
  // would pass for the wrong reason.
  assert.equal(from, "2026-02-18", "the frozen clock no longer opens the window where it did");
  assert.notEqual(toZonedDate(eveningBefore), from, "eveningBefore must fall on the previous day");
  assert.ok(
    Date.parse(eveningBefore) > Date.parse(from),
    "eveningBefore must look INSIDE the window to a UTC comparison",
  );
  assert.equal(toZonedDate(insideWindow), from);
  assert.notEqual(
    insideWindow.slice(0, 10),
    from,
    "insideWindow must disagree with its own UTC prefix, or the date assertion below is free",
  );

  upsertUnifiedMeetingsBatch([
    meeting("before-the-window", eveningBefore),
    meeting("inside-the-window", insideWindow),
  ]);

  rebuildDailyActivity();

  const rows = getDailyActivity("0000-01-01", "9999-12-31");
  const ids = rows.map((r) => r.node_id);
  assert.deepEqual(ids, ["inside-the-window"]);
  assert.equal(rows[0]!.date, from);
});

/**
 * Which day a meeting is filed under.
 *
 * `daily_activity.date` is the New York day, because that is the one zone
 * everything is normalised to on ingest — so "what did I do on Tuesday" is
 * answered in the zone the person was in. `start_time` is an instant and
 * carries whatever offset the calendar wrote it with, so its first ten
 * characters are a different question with the same shape, right for most of
 * the clock and wrong at the edges in both directions.
 *
 * Each case names the offset it depends on. DST starts on Sunday 2026-03-08,
 * so 2026-03-02 is EST (UTC-5) and everything from 2026-03-09 on is EDT
 * (UTC-4), and the two March cases at 04:30 UTC land on opposite days for
 * exactly that reason.
 */
const zoneCases: { id: string; start: string; expected: string; why: string }[] = [
  {
    // EST, UTC-5. 04:30 UTC is 23:30 the evening before.
    id: "late-evening-est",
    start: "2026-03-02T04:30:00Z",
    expected: "2026-03-01",
    why: "EST (UTC-5): 2026-03-02 is before DST starts on 2026-03-08",
  },
  {
    // EDT, UTC-4. The same 04:30 UTC is now 00:30 on the same day — under EST
    // it would be 23:30 on 2026-03-14, so this case is the one that proves the
    // test knows which offset is in force rather than assuming one.
    id: "just-past-midnight-edt",
    start: "2026-03-15T04:30:00Z",
    expected: "2026-03-15",
    why: "EDT (UTC-4): 2026-03-15 is after DST starts on 2026-03-08",
  },
  {
    // The other direction, and the one a UTC-day prefix gets wrong by filing
    // the meeting a day EARLY. A calendar west of New York writes its own
    // offset: 20:30 on 2026-03-16 in Pacific time is 04:30 UTC on 2026-03-17,
    // which is 00:30 on 2026-03-17 in New York. The string starts "2026-03-16".
    id: "pacific-offset-crosses-forward",
    start: "2026-03-16T20:30:00-08:00",
    expected: "2026-03-17",
    why: "EDT (UTC-4): under EST the same instant would be 23:30 on 2026-03-16",
  },
  {
    // Midday UTC, where the two agree. Kept as the control, because this is
    // the only shape the fixture used to have and it is why the UTC prefix
    // passed every test in this package.
    id: "midday-utc-agrees",
    start: "2026-03-10T12:00:00Z",
    expected: "2026-03-10",
    why: "EDT (UTC-4): 08:00, far from either midnight, so the offset cannot move the day",
  },
];

test("a meeting is filed under its New York day, not its UTC day", () => {
  // The fixtures have to be inside the 30-day window, or this test passes by
  // filing nothing at all.
  for (const c of zoneCases) {
    assert.ok(c.expected >= from, `${c.id} must fall inside the window (from ${from}): ${c.why}`);
  }
  // And at least one of them has to disagree with its own UTC prefix in each
  // direction, which is the whole point of the fixture.
  assert.ok(
    zoneCases.some((c) => c.expected < c.start.slice(0, 10)),
    "no case where the New York day is EARLIER than the UTC-day prefix",
  );
  assert.ok(
    zoneCases.some((c) => c.expected > c.start.slice(0, 10)),
    "no case where the New York day is LATER than the UTC-day prefix",
  );

  upsertUnifiedMeetingsBatch(zoneCases.map((c) => meeting(c.id, c.start)));

  rebuildDailyActivity();

  const filed = new Map(
    getDailyActivity("0000-01-01", "9999-12-31").map((r) => [r.node_id, r.date]),
  );
  assert.deepEqual(
    zoneCases.map((c) => `${c.id}=${filed.get(c.id)}`),
    zoneCases.map((c) => `${c.id}=${c.expected}`),
    "a meeting was filed under the wrong day. Each expected value is the New York " +
      "day of that instant: " +
      zoneCases.map((c) => `${c.id} ${c.why}`).join("; "),
  );
});

/**
 * The SAME question for the documents pass, one loop above the meetings one.
 *
 * `rebuildDailyActivity` normalises twice: `date: toZonedDate(doc.doc_date)`
 * for documents and `date: toZonedDate(meeting.start_time)` for meetings.
 * Only the second was covered -- replacing the documents one with
 * `doc.doc_date.slice(0, 10)` passed the whole workers suite, including the
 * meetings test above, because no document was ever seeded with a doc_date
 * whose UTC day differs from its New York day.
 *
 * Same consequence as the meetings bug, on a much larger table: a Gmail
 * message at 23:30 New York time carries an 04:30Z doc_date the next day, so
 * "what happened on Tuesday" files it under Wednesday and the day it really
 * belongs to looks emptier than it was.
 *
 * Earlier tests in this file leave their meetings in the sandbox, so this
 * filters to its own ids rather than asserting on the whole table.
 */
test("a document is filed under its New York day, not its UTC day", () => {
  const doc = (id: string, docDate: string) => ({
    id,
    source_type: "gmail" as const,
    source_id: id,
    title: id,
    url: null,
    author: null,
    content_hash: id,
    doc_date: docDate,
    metadata: "{}",
  });

  // Offsets, stated rather than assumed. DST starts Sunday 2026-03-08, so:
  //   2026-03-02 is EST, UTC-5 -> 04:30Z is 23:30 on 2026-03-01.
  //   2026-03-15 is EDT, UTC-4 -> 04:30Z is 00:30 on 2026-03-15.
  // The pair is the point: the same wall-clock UTC time lands on a different
  // local day either side of the switch, so a test that got the offset wrong
  // cannot satisfy both.
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ["doc-late-evening-est", "2026-03-02T04:30:00Z", "2026-03-01"],
    ["doc-after-midnight-edt", "2026-03-15T04:30:00Z", "2026-03-15"],
    // A non-UTC offset, the shape Calendar and Gmail actually write. The
    // instant is 04:30Z on 2026-03-17, i.e. 00:30 that day in New York --
    // here the naive UTC prefix files it a day EARLY, the other direction.
    ["doc-pacific-offset", "2026-03-16T20:30:00-08:00", "2026-03-17"],
  ];

  for (const [, start, expected] of cases) {
    assert.ok(expected >= from, `${expected} must be inside the window opening ${from}`);
  }
  assert.ok(
    cases.some(([, s, e]) => s.slice(0, 10) > e) && cases.some(([, s, e]) => s.slice(0, 10) < e),
    "the fixtures must disagree with their UTC prefix in BOTH directions, or half the " +
      "normalisation is still free",
  );

  upsertDocumentsBatch(cases.map(([id, start]) => doc(id, start)));
  rebuildDailyActivity();

  const rows = getDailyActivity("0000-01-01", "9999-12-31");
  const byId = new Map(rows.map((r) => [r.node_id, r.date]));
  assert.deepEqual(
    cases.map(([id]) => `${id}=${byId.get(id) ?? "MISSING"}`),
    cases.map(([id, , expected]) => `${id}=${expected}`),
  );
});
