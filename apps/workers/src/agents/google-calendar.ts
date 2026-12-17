import {
  getConfig,
  getIdentity,
  trustForAddress,
  type SourceType,
  type TrustTier,
} from "@memex/shared/server";
import type { calendar_v3 } from "googleapis";
import { calendarClient } from "../google.js";
import { SyncAgent, errorStatus, type RawDocument, type SyncOptions } from "./base.js";

/**
 * Calendar sync across every accessible calendar, not just primary.
 *
 * Shared and team calendars carry meetings you can attend without being on the
 * participant list — org-wide open meetings, team cadences, your manager's
 * calendar. Those events have attachments too, and because you are not an
 * attendee you never receive the notes email, so the invite is the only route
 * to their transcripts. Syncing primary alone silently loses that entire class.
 *
 * Cursors are per calendar (a syncToken is only valid for the calendar that
 * issued it), so last_cursor holds a JSON map of calendarId -> token. A 410 on
 * one calendar resets that calendar only.
 *
 * Two rules the API enforces:
 *  - HTTP 410 Gone means the token is stale. Google's recovery is to clear the
 *    stored token, drop what was cached for that calendar, and full-resync.
 *    This agent does the first and third: it clears the token for that
 *    calendar and re-walks the whole +90-day window, which re-UPSERTs every
 *    event still on it. It does NOT drop the cached rows first, because a
 *    document's source id is the bare event id with no calendar in it, so
 *    there is no way to delete one calendar's rows without deleting every
 *    calendar's. The residue is narrow and worth naming: an event CANCELLED
 *    between the token going stale and the re-walk is never returned again
 *    (`showDeleted: false`), so it lingers until it ages out. Same class as
 *    the Gmail and Chat revocation gap in the README.
 *  - Every list parameter must stay identical across requests in a sequence,
 *    or the API returns 400. LIST_PARAMS below is the single definition used
 *    for both the token walk and the initial backfill.
 */

const LIST_PARAMS = {
  maxResults: 250,
  // Expands recurring events into individual instances. Necessary for
  // per-occurrence dates, but see FUTURE_WINDOW_DAYS: without an upper bound
  // it also materialises every future occurrence.
  singleEvents: true,
  showDeleted: false,
} as const;

/**
 * How far ahead to sync.
 *
 * singleEvents expansion has no natural end: an unbounded backfill produced
 * 16,309 future instances out of 20,078 events — 81% of the calendar — with a
 * biweekly 1:1 materialised 722 times out to 2054. That is not knowledge, it
 * is a recurrence rule rendered as rows, and it drowns the ~3,700 real events
 * in "what happened" queries.
 *
 * A quarter ahead covers genuinely useful lookahead ("what am I doing next
 * month") without importing a decade of speculative instances.
 */
const FUTURE_WINDOW_DAYS = 90;

function futureHorizonISO(): string {
  return new Date(Date.now() + FUTURE_WINDOW_DAYS * 86_400_000).toISOString();
}

/**
 * Is this event inside the window this run asks the API for?
 *
 * Enforced HERE rather than left to the API, because `timeMin`/`timeMax` ride
 * only on the backfill branch of `walkCalendar`. Google rejects either of them
 * alongside a `syncToken` with a 400 (the disallowed set is `iCalUID`,
 * `orderBy`, `privateExtendedProperty`, `q`, `sharedExtendedProperty`,
 * `timeMin`, `timeMax`, `updatedMin`), so re-sending them on an incremental
 * call is not an option. And nothing documents a sync token as carrying the
 * original request's window forward: the reference says only that all other
 * query parameters "should be the same as for the initial synchronization",
 * which cannot be talking about parameters you are forbidden from re-sending,
 * and the sync guide describes incremental sync as returning everything
 * modified since the last request. `singleEvents` is NOT in the disallowed
 * set, so expansion stays on.
 *
 * So the +90-day bound that FUTURE_WINDOW_DAYS documents as unconditional —
 * and that the README states as a property of the corpus — held on the first
 * sync of each calendar and on nothing after it. One accepted invite to a
 * long-running recurring meeting is enough to put the 2054 instances back.
 *
 * Both ends, not just the top. The retention floor is a stated guarantee of
 * this project too, enforced at ingest precisely so out-of-window content is
 * never fetched, embedded or written to disk — and it travels on `timeMin`,
 * which is in the same disallowed set. An edit to a five-year-old meeting
 * would otherwise come back down the incremental path and be ingested, for
 * the next purge to delete.
 *
 * An event with NO usable start is KEPT, deliberately. `date` below already
 * falls back to `event.updated` for exactly those, so such an event is dated
 * by when it was last touched rather than by a future start — it is not a
 * materialised recurrence instance, which is the only thing this bound exists
 * to stop. Dropping on "I could not tell" is the shape that silently shrinks a
 * corpus; keeping is the shape that shows up as one extra row. A start that
 * does not parse is kept for the same reason.
 *
 * An all-day `start.date` ("2026-06-15") parses as UTC midnight, so the edges
 * are up to a day out for all-day events. At a 90-day horizon and a two-year
 * floor that is noise, and the alternative needs the event's own time zone.
 */
function withinWindow(
  event: calendar_v3.Schema$Event,
  floorMs: number,
  horizonMs: number,
): boolean {
  const start = event.start?.dateTime ?? event.start?.date;
  if (!start) return true;
  const ms = Date.parse(start);
  if (!Number.isFinite(ms)) return true;
  return ms >= floorMs && ms <= horizonMs;
}

/** Public holiday feeds carry no work content and would just pad the corpus. */
const SKIP_CALENDAR = /^(holidays in |week numbers|birthdays)/i;

/**
 * Calendar's trust tier, from the ORGANISER rather than a literal.
 *
 * This used to be `trust: "internal"` hardcoded, which was wrong in the
 * direction that reads as safe. Anyone on the internet who knows your work
 * address can put an event on your primary calendar by sending an invite;
 * `walkCalendar` then picks it up, and the title, description and organiser
 * display name are all attacker-written. Stored as internal, the query session
 * showed no `⚠ EXTERNAL`, and the MCP tool description tells the reading agent
 * that the absence of that marker means the text came from inside the domain.
 *
 * TWO fallbacks land on "internal" and both are deliberate. An event with no
 * organiser at all is one Google did not attribute; there is no author to
 * judge, and the events that reach this agent come from calendars the account
 * already has access to.
 *
 * KNOWN LIMIT, deliberate: Google's own calendar-system addresses
 * (`...@group.calendar.google.com`, `...@resource.calendar.google.com`) are not
 * author signals — they name the calendar, not whoever wrote the event. Those
 * fall back to internal rather than flooding every shared-calendar event with a
 * marker that would stop meaning anything. A group calendar shared outside the
 * domain is therefore still labelled internal; the invite case, which is the
 * one that needs no cooperation from anybody, is the one this closes.
 */
const CALENDAR_SYSTEM_DOMAIN = /\.calendar\.google\.com$/i;

function eventTrust(email: string | null | undefined, ownDomain: string): TrustTier {
  if (!email) return "internal";
  if (CALENDAR_SYSTEM_DOMAIN.test(email.trim())) return "internal";
  return trustForAddress(email, ownDomain);
}

/** "" when identity is not configured yet, which trustForAddress fails closed on. */
function ownDomainOrEmpty(): string {
  try {
    return getIdentity().domain ?? "";
  } catch {
    return "";
  }
}

/**
 * Another person's PERSONAL calendar, as opposed to a team or shared one.
 *
 * A personal calendar's id is the person's address; everything Google
 * generates is a `...calendar.google.com` id instead. The distinction
 * matters: team calendars carry meetings you can attend without being an
 * attendee, which is exactly the content worth having. An individual's
 * calendar is mostly their private 1:1s — on one real corpus, syncing a
 * single manager's calendar pulled in 375 two-person meetings the user had no
 * part in. Being able to see a colleague's calendar is not the same as
 * indexing it.
 *
 * What the test below ACTUALLY does, because the shorthand "ids like
 * `c_*@group.calendar.google.com`" is easy to read as the rule and is not:
 * it is three bare domain checks and no local-part check at all. `c_` is
 * never looked at, so any id under `group.calendar.google.com` counts as a
 * team calendar whatever its local part.
 *
 * The other two are the exclusions a domain-only rule needs, and neither is
 * a person: `resource.calendar.google.com` ids (rooms and equipment) and
 * `@import.calendar.google.com` ids (a subscribed feed rather than a
 * mailbox). Spelling differs between them — the first two are `includes()`
 * anywhere in the id, the third is `endsWith("@...")` — which is worth
 * knowing before anyone tightens one of them.
 *
 * Anything left holding an "@" is treated as a person's address. Keep this,
 * `CALENDAR_SYSTEM_DOMAIN` above and the `//calendars` note in
 * data/config.example.json in step: all three describe the same domains.
 */
function isSomeoneElsesPersonalCalendar(calendarId: string, ownEmail: string): boolean {
  if (calendarId.toLowerCase() === ownEmail.toLowerCase()) return false;
  if (calendarId.includes("group.calendar.google.com")) return false;
  if (calendarId.includes("resource.calendar.google.com")) return false;
  if (calendarId.endsWith("@import.calendar.google.com")) return false;
  return calendarId.includes("@");
}

type CursorMap = Record<string, string>;

function parseCursors(raw: string | null): CursorMap {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as CursorMap) : {};
  } catch {
    // Older runs stored a bare primary syncToken.
    return { primary: raw };
  }
}

/**
 * A cursor carrying no sync tokens at all. Committing one would throw away
 * every stored token, so the base class has to be told that "{}" means the
 * same thing "" means everywhere else. A cursor that does not parse as JSON
 * is NOT empty — parseCursors reads it as a legacy bare primary syncToken,
 * which is a real position worth keeping.
 */
export function isEmptyCursorMap(next: string | null): boolean {
  if (next === null) return false;
  if (next === "") return true;
  return Object.keys(parseCursors(next)).length === 0;
}

/**
 * What this run syncs FROM, and what it will store afterwards.
 *
 * They are not the same map. `--since` empties the request side to force a
 * backfill, but the commit side still starts from what was already stored,
 * so a run that reaches only some calendars does not drop the tokens of the
 * ones it never looked at.
 */
export function seedCursors(
  runCursor: string | null,
  storedCursor: string | null,
): { request: CursorMap; commit: CursorMap } {
  return { request: parseCursors(runCursor), commit: parseCursors(storedCursor) };
}

export class GoogleCalendarAgent extends SyncAgent {
  readonly sourceType: SourceType = "google-calendar";

  /**
   * Behind an overridable method so a test can drive the REAL agent without
   * the Calendar API. The helpers below are pure and well covered, which is
   * exactly the trap: deleting the `seedCursorState` call from fetchDocuments
   * left every one of those tests passing while every calendar silently
   * backfilled on every run.
   */
  protected calendar(): ReturnType<typeof calendarClient> {
    return calendarClient();
  }

  protected cursorFromSince(_since: string): string {
    // Sync tokens are opaque. --since is applied as a timeMin on the backfill
    // path instead (see fetchDocuments), so return an empty cursor.
    return "";
  }

  /**
   * calendarId -> syncToken. A token is only valid for its own calendar.
   *
   * Two maps, not one, and the difference is load-bearing. `requestCursors`
   * is what this run syncs FROM, so `--since` starts it empty to force a
   * backfill. `commitCursors` is what gets stored at the end, so it starts
   * from whatever was already in sync_state — otherwise a `--since` run that
   * reached only one calendar committed a map holding only that calendar and
   * silently dropped every other calendar's token.
   */
  private requestCursors: CursorMap = {};
  private commitCursors: CursorMap = {};

  protected override finalCursor(_lastSeen: string | null): string | null {
    return JSON.stringify(this.commitCursors);
  }

  /**
   * Fill both maps for a run. Its own method, not three lines inside
   * `fetchDocuments`, so a test can exercise the real agent's wiring without
   * reaching the Calendar API — the helpers it calls are pure, but a test of
   * the helpers alone cannot catch this class forgetting to call them.
   */
  protected seedCursorState(runCursor: string | null): void {
    const seeded = seedCursors(runCursor, this.storedCursor);
    this.requestCursors = seeded.request;
    this.commitCursors = seeded.commit;
  }

  /** "{}" is this source's "": a map with no tokens in it. */
  protected override isEmptyCursor(next: string | null): boolean {
    return isEmptyCursorMap(next);
  }

  protected async *fetchDocuments(
    cursor: string | null,
    opts: SyncOptions,
  ): AsyncGenerator<RawDocument> {
    const calendar = await this.calendar();
    this.seedCursorState(cursor);

    // Paginated, and that is load-bearing rather than tidiness: the pruning
    // below deletes the stored sync token of every calendar NOT in this list.
    // A single unpaginated page capped at 250 meant that on calendar 251
    // onwards the tokens were dropped every run, forcing a full re-expansion
    // of each of those calendars on every single sync — and those calendars
    // were not walked that run either.
    const items: calendar_v3.Schema$CalendarListEntry[] = [];
    let listToken: string | undefined;
    do {
      const page = await this.withRetry("calendarList.list", () =>
        calendar.calendarList.list({
          maxResults: 250,
          ...(listToken ? { pageToken: listToken } : {}),
        }),
      );
      items.push(...(page.data.items ?? []));
      listToken = page.data.nextPageToken ?? undefined;
    } while (listToken);

    const ownEmail = items.find((c) => c.primary)?.id ?? "";
    const allowPersonal = getConfig().privacy.syncOtherPeoplesPersonalCalendars;
    let skippedPersonal = 0;

    const calendars = items.filter((c) => {
      if (!c.id || SKIP_CALENDAR.test(c.summary ?? "")) return false;
      if (!allowPersonal && isSomeoneElsesPersonalCalendar(c.id, ownEmail)) {
        skippedPersonal++;
        return false;
      }
      return true;
    });
    // Drop tokens for calendars this run can no longer see. The commit map is
    // seeded from storage and only ever added to otherwise, so an unshared or
    // newly excluded calendar would keep its entry forever — and a calendar
    // id IS an email address, so turning syncOtherPeoplesPersonalCalendars
    // off would leave colleagues' addresses in sync_state with no way out
    // short of editing SQLite. Losing a token costs one full resync of that
    // calendar, which the 410 path already handles.
    const visible = new Set(calendars.map((c) => c.id!));
    for (const id of Object.keys(this.commitCursors)) {
      if (!visible.has(id)) delete this.commitCursors[id];
    }

    console.log(
      `[google-calendar] ${calendars.length} calendars` +
        (skippedPersonal > 0 ? ` (${skippedPersonal} personal calendars skipped)` : ""),
    );

    let emitted = 0;
    for (const entry of calendars) {
      const calendarId = entry.id!;
      const label = entry.summary ?? calendarId;

      for await (const event of this.walkCalendar(calendar, calendarId, label, opts)) {
        yield event;
        emitted++;
        if (opts.limit && emitted >= opts.limit) return;
      }
    }
  }

  /** Overridable so tests can drive the trust tier without a config file. */
  protected ownDomain(): string {
    return ownDomainOrEmpty();
  }

  private async *walkCalendar(
    calendar: calendar_v3.Calendar,
    calendarId: string,
    label: string,
    opts: SyncOptions,
    isRetry = false,
  ): AsyncGenerator<RawDocument> {
    const syncToken = this.requestCursors[calendarId] ?? null;
    const ownDomain = this.ownDomain();
    let pageToken: string | undefined;

    // Computed ONCE for the whole walk, and used both to ask the API and to
    // check what comes back, so the two can never disagree. Recomputing
    // `timeMax` per page also meant a paginated backfill sent a slightly
    // different value on page 2 than on page 1, which is exactly the "every
    // list parameter must stay identical across requests in a sequence" rule
    // LIST_PARAMS exists to keep.
    const floor = this.backfillFloor(opts);
    const horizon = futureHorizonISO();
    const floorMs = Date.parse(floor);
    const horizonMs = Date.parse(horizon);

    while (true) {
      let page;
      try {
        page = await this.withRetry("events.list", () =>
          calendar.events.list({
            ...LIST_PARAMS,
            calendarId,
            ...(syncToken
              ? { syncToken }
              : {
                  timeMin: floor,
                  timeMax: horizon,
                  orderBy: "startTime" as const,
                }),
            ...(pageToken ? { pageToken } : {}),
          }),
        );
      } catch (err) {
        const status = errorStatus(err);
        if (status === 410 && !isRetry) {
          // Stale token for THIS calendar only — the others keep theirs.
          console.warn(`[google-calendar] ${label}: sync token expired (410), full resync`);
          // Dead for requesting AND for storing: keeping it would commit a
          // token the API has already rejected.
          delete this.requestCursors[calendarId];
          delete this.commitCursors[calendarId];
          yield* this.walkCalendar(calendar, calendarId, label, opts, true);
          return;
        }
        if (status === 403 || status === 404) {
          // Access to a shared calendar can be withdrawn at any time.
          console.warn(`[google-calendar] ${label}: skipped (HTTP ${status})`);
          return;
        }
        throw err;
      }

      for (const event of page.data.items ?? []) {
        if (!event.id || event.status === "cancelled") continue;
        // Whichever branch produced this event. See withinWindow.
        if (!withinWindow(event, floorMs, horizonMs)) continue;

        yield {
          sourceId: event.id,
          title: event.summary ?? "(untitled event)",
          content: renderEvent(event, label),
          author: event.organizer?.displayName ?? event.organizer?.email ?? null,
          url: event.htmlLink ?? null,
          date: event.start?.dateTime ?? event.start?.date ?? event.updated ?? null,
          trust: eventTrust(event.organizer?.email, ownDomain),
          participants: (event.attendees ?? [])
            .map((a) => a.email ?? a.displayName ?? "")
            .filter(Boolean),
          // "Notes by Gemini", transcripts and recordings hang off the event
          // as attachments, and attachments[].fileId IS the Drive file id —
          // which lets meetings be joined to their notes exactly rather than
          // guessed at by title similarity.
          attachments: (event.attachments ?? [])
            .filter((a) => a.fileId)
            .map((a) => ({
              title: a.title ?? "(untitled)",
              fileId: a.fileId!,
              mimeType: a.mimeType ?? "",
            })),
          cursor: null,
        };
      }

      if (page.data.nextPageToken) {
        pageToken = page.data.nextPageToken;
        continue;
      }
      if (page.data.nextSyncToken) this.commitCursors[calendarId] = page.data.nextSyncToken;
      return;
    }
  }

  private backfillFloor(opts: SyncOptions): string {
    return this.retentionFloorISO(opts) ?? new Date(0).toISOString();
  }
}

function renderEvent(event: calendar_v3.Schema$Event, calendarLabel: string): string {
  const start = event.start?.dateTime ?? event.start?.date ?? "";
  const end = event.end?.dateTime ?? event.end?.date ?? "";
  const attendees = (event.attendees ?? [])
    .map((a) => `${a.displayName ?? a.email ?? "?"}${a.responseStatus ? ` (${a.responseStatus})` : ""}`)
    .join(", ");

  return [
    `# ${event.summary ?? "(untitled event)"}`,
    "",
    `Calendar: ${calendarLabel}`,
    start ? `When: ${start}${end ? ` – ${end}` : ""}` : null,
    event.location ? `Where: ${event.location}` : null,
    event.organizer?.email ? `Organizer: ${event.organizer.email}` : null,
    attendees ? `Attendees: ${attendees}` : null,
    event.hangoutLink ? `Meet: ${event.hangoutLink}` : null,
    (event.attachments ?? []).length > 0
      ? `Attachments:\n${(event.attachments ?? [])
          .map((a) => `  - ${a.title ?? "(untitled)"} — https://drive.google.com/open?id=${a.fileId}`)
          .join("\n")}`
      : null,
    event.description ? `\n${event.description}` : null,
  ]
    .filter((line) => line !== null)
    .join("\n");
}
