import { test } from "node:test";
import assert from "node:assert/strict";
import { startOfZonedDay, toZonedDate } from "./time.js";

const NY = "America/New_York";

test("startOfZonedDay returns the instant local midnight began", () => {
  // 2026-06-15 14:30 UTC is 10:30 EDT (UTC-4), so the day began at 04:00 UTC.
  assert.equal(startOfZonedDay("2026-06-15T14:30:00Z", NY), "2026-06-15T04:00:00Z");
  // Winter: UTC-5, so 05:00 UTC.
  assert.equal(startOfZonedDay("2026-01-15T14:30:00Z", NY), "2026-01-15T05:00:00Z");
});

test("startOfZonedDay is never later than its input", () => {
  for (const iso of [
    "2026-06-15T14:30:00Z",
    "2026-01-15T00:00:00Z",
    "2026-03-08T07:30:00Z", // during the US spring-forward
    "2026-11-01T05:30:00Z", // during the US fall-back
    "2026-12-31T23:59:59Z",
  ]) {
    assert.ok(
      startOfZonedDay(iso, NY) <= iso,
      `${startOfZonedDay(iso, NY)} should not be after ${iso}`,
    );
  }
});

test("startOfZonedDay lands on the same local day as its input", () => {
  // The DST cases are the ones a naive offset calculation gets wrong: the
  // offset at the input instant is not the offset at local midnight.
  for (const iso of [
    "2026-03-08T07:30:00Z",
    "2026-03-08T12:00:00Z",
    "2026-11-01T05:30:00Z",
    "2026-11-01T18:00:00Z",
    "2026-06-15T03:59:00Z",
  ]) {
    assert.equal(
      toZonedDate(startOfZonedDay(iso, NY), NY),
      toZonedDate(iso, NY),
      `midnight for ${iso} fell on a different local day`,
    );
  }
});

test("startOfZonedDay is idempotent", () => {
  const midnight = startOfZonedDay("2026-06-15T14:30:00Z", NY);
  assert.equal(startOfZonedDay(midnight, NY), midnight);
});

test("startOfZonedDay respects the zone it is given", () => {
  // 2026-06-15T14:30Z is already 2026-06-16 in Sydney (UTC+10), whose day
  // began at 2026-06-15T14:00Z.
  assert.equal(startOfZonedDay("2026-06-15T14:30:00Z", "Australia/Sydney"), "2026-06-15T14:00:00Z");
  assert.equal(startOfZonedDay("2026-06-15T14:30:00Z", "UTC"), "2026-06-15T00:00:00Z");
});

/**
 * The sweep that matters. The hand-picked cases above all passed while the
 * implementation was still wrong, because New York, Sydney and UTC never shift
 * at midnight. These zones do.
 */
test("startOfZonedDay holds across a full year in every zone, DST included", () => {
  const zones = [
    "America/Santiago",
    "America/Havana",
    "America/Asuncion",
    "America/Sao_Paulo",
    "Asia/Beirut",
    "Asia/Tehran",
    "Pacific/Chatham",
    "Australia/Lord_Howe",
    "Europe/Lisbon",
    "Africa/Cairo",
    "America/New_York",
    "UTC",
  ];
  const bad: string[] = [];
  for (const zone of zones) {
    for (let d = 0; d < 365; d++) {
      const at = Date.UTC(2026, 0, 1, 12, 0, 0) + d * 86_400_000;
      const want = toZonedDate(at, zone);
      const got = startOfZonedDay(at, zone);
      if (toZonedDate(got, zone) !== want) bad.push(`${zone} ${want} -> ${got}`);
      if (got > new Date(at).toISOString()) bad.push(`${zone} ${want}: floor after input`);
    }
  }
  assert.deepEqual(bad, [], `midnight landed on the wrong local day:\n${bad.join("\n")}`);
});

test("startOfZonedDay is the FIRST instant of the local day", () => {
  // One second earlier must be the previous local day — including on a day
  // whose local midnight never happens (Santiago springs forward at 00:00).
  for (const [zone, at] of [
    ["America/Santiago", "2026-09-06T12:00:00Z"],
    ["America/Havana", "2026-03-08T12:00:00Z"],
    ["America/New_York", "2026-06-15T12:00:00Z"],
    ["Pacific/Chatham", "2026-09-27T12:00:00Z"],
  ] as const) {
    const start = startOfZonedDay(at, zone);
    const day = toZonedDate(at, zone);
    assert.equal(toZonedDate(start, zone), day, `${zone}: start is not on ${day}`);
    assert.notEqual(
      toZonedDate(Date.parse(start) - 1000, zone),
      day,
      `${zone}: one second before ${start} is still ${day}, so it is not the first instant`,
    );
  }
});
