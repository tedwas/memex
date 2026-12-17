import { getConfig } from "./paths.js";

/**
 * One timezone, applied on the way in.
 *
 * The sources disagree: Gmail's `after:` is PST-anchored, Chat groups per space
 * per day, and daily_activity keys on a bare date. Left mixed, "what happened
 * Tuesday" is quietly wrong at every day boundary. Everything that lands in
 * mention_date, daily_activity.date or the exported frontmatter goes through
 * here first.
 */

function parts(date: Date, timeZone: string): Record<string, string> {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  return Object.fromEntries(formatter.formatToParts(date).map((p) => [p.type, p.value]));
}

/** UTC offset of `timeZone` at `date`, as "+HH:MM". */
function offset(date: Date, timeZone: string): string {
  const p = parts(date, timeZone);
  const asUTC = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour === "24" ? "0" : p.hour),
    Number(p.minute),
    Number(p.second),
  );
  const minutes = Math.round((asUTC - date.getTime()) / 60_000);
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

export function toZone(input: Date | string | number, timeZone = getConfig().timezone): string {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) throw new RangeError(`Unparseable date: ${String(input)}`);
  const p = parts(date, timeZone);
  const hour = p.hour === "24" ? "00" : p.hour;
  return `${p.year}-${p.month}-${p.day}T${hour}:${p.minute}:${p.second}${offset(date, timeZone)}`;
}

/** Bare YYYY-MM-DD in the configured zone. Used for daily_activity and grouping. */
export function toZonedDate(input: Date | string | number, timeZone = getConfig().timezone): string {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) throw new RangeError(`Unparseable date: ${String(input)}`);
  const p = parts(date, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

/** HH:MM:SS in the configured zone. Used for the Chat transcript format. */
export function toZonedTime(input: Date | string | number, timeZone = getConfig().timezone): string {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) throw new RangeError(`Unparseable date: ${String(input)}`);
  const p = parts(date, timeZone);
  const hour = p.hour === "24" ? "00" : p.hour;
  return `${hour}:${p.minute}:${p.second}`;
}

/**
 * The instant local midnight began, for the day containing `input`, as
 * RFC-3339 UTC ("YYYY-MM-DDTHH:MM:SSZ").
 *
 * Chat needs this because its documents are one-per-day: a document id is a
 * space plus a calendar day, so any run that rebuilds a day must see the WHOLE
 * day. Resuming from a bare cursor rebuilt the day from only the messages
 * after it and overwrote the rest.
 *
 * Defined as the FIRST instant whose local date is that day, and found by
 * bisection rather than by offset arithmetic. Arithmetic cannot express it:
 * where a zone springs forward at midnight — Santiago, Havana, Asunción and
 * others do — 00:00 local does not exist at all that day, and every
 * offset-based guess lands at 23:00 on the day BEFORE. For Chat that is the
 * original data-loss bug reintroduced once a year: the previous day's
 * one-document-per-day record gets rebuilt from its last hour.
 */
export function startOfZonedDay(
  input: Date | string | number,
  timeZone = getConfig().timezone,
): string {
  const day = toZonedDate(input, timeZone);
  const utcMidnight = Date.parse(`${day}T00:00:00Z`);

  // Bracket it. Offsets run from -12:00 to +14:00, so ±36h is comfortably
  // wide: lo is certainly on an earlier local date, hi certainly on a later
  // one. Invariant: toZonedDate(lo) < day <= toZonedDate(hi).
  let lo = utcMidnight - 36 * 3_600_000;
  let hi = utcMidnight + 36 * 3_600_000;

  // Zone transitions land on whole minutes, so 1s resolution is exact.
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (toZonedDate(mid, timeZone) < day) lo = mid;
    else hi = mid;
  }
  return new Date(hi).toISOString().replace(/\.\d{3}Z$/, "Z");
}
