import { getConfig, startOfZonedDay, toZonedDate, toZonedTime, type SourceType, type TrustTier } from "@memex/shared/server";
import type { chat_v1 } from "googleapis";
import { chatClient, getOwnAddress } from "../google.js";
import { SyncAgent, errorStatus, type RawDocument, type SyncOptions } from "./base.js";
import { resolveUserNames } from "../directory.js";

/**
 * Chat sync: one document per space per day.
 *
 * Cursor: RFC-3339 timestamp. This one really is ISO — unlike Gmail and Drive,
 * spaces.messages.list takes `createTime > "2026-07-25T11:30:00-04:00"` in
 * double quotes. Do not "fix" it to epoch seconds.
 *
 * Chat is the second adversary-writable source. Same treatment as Gmail:
 * synced in full, labelled with a trust tier.
 */

/**
 * Earliest message this run should read, as RFC-3339, or null for no floor.
 *
 * Resuming, this is local midnight of the cursor's own day — NOT the cursor.
 * A Chat document IS a day: `sourceId` is a space plus a calendar date. A run
 * that read only messages after the cursor rebuilt that day's document from
 * the tail alone and UPSERTed it over the complete version, in SQLite, in the
 * markdown store and in the index, with no error. On the 15-minute schedule an
 * active space ended each day holding roughly its last 15 minutes.
 *
 * Pulling back to midnight costs at most one extra day per space per run and
 * makes every day document complete by construction. Pulling back a fixed 24
 * hours instead would NOT work: it lands mid-way through the previous day and
 * corrupts that document the same way.
 *
 * The retention horizon is a floor under all of that, not an alternative to
 * it: the answer is the LATER of the two, so no run reads past the horizon
 * however the cursor was arrived at. With no cursor the horizon is the whole
 * answer, which is what keeps a first run from walking all of history.
 *
 * Whichever branch wins, the result is local midnight of some day. Nothing
 * this function returns may land mid-day.
 */
export function chatFloor(
  cursor: string | null,
  retentionFloor: string | null,
  timeZone: string,
): string | null {
  // Day-aligned for the SAME reason the cursor is, and this is not optional:
  // floorFromYears builds the horizon by subtracting years from now, so it
  // carries the current time of day. Dropping it in raw lands mid-afternoon
  // two years back and rebuilds that day's document from its tail — exactly
  // the corruption the cursor is pulled back to midnight to avoid. Local
  // midnight also matches what purge keeps: it compares local date prefixes,
  // so the day the horizon falls in is retained, not deleted.
  const horizon = retentionFloor ? startOfZonedDay(retentionFloor, timeZone) : null;
  if (!cursor) return horizon;
  const fromCursor = startOfZonedDay(cursor, timeZone);
  if (!horizon) return fromCursor;
  // Whichever is LATER. The cursor does not get to reach back past the
  // retention horizon: `--since 2014-01-01` becomes a cursor, and taking the
  // cursor unconditionally meant --since walked all of history while the run
  // was still printing "clamped" — fetching, redacting and embedding years of
  // messages the very next purge would delete.
  return fromCursor > horizon ? fromCursor : horizon;
}

export class GoogleChatAgent extends SyncAgent {
  readonly sourceType: SourceType = "google-chat";

  /**
   * users/<id> -> display name.
   *
   * Chat itself cannot supply this. Verified against the live API: with
   * chat.memberships.readonly granted, spaces.members.list returns 200 but
   * every HUMAN member comes back as `{name, type}` with no displayName, and
   * USER_MENTION annotations are identical. Names come from the People API
   * instead (see ../directory.ts), which degrades to raw ids when that API is
   * disabled or the directory.readonly scope is missing.
   */
  private readonly memberNames = new Map<string, string>();

  /**
   * Set only when every space has been walked.
   *
   * Messages are read oldest-first WITHIN a space, but spaces are walked in
   * sequence. A run truncated during space 3 has nothing from spaces 4..N, so
   * advancing the cursor would permanently skip them. Same failure as Gmail,
   * same fix: arm the cursor once, at the end.
   */
  protected endCursor: string | null = null;
  /** Set when any space was cut short, so the cursor must not move past it. */
  protected incomplete = false;

  /**
   * A space the app cannot read must not abort the whole run — but it must
   * not be silently dropped either. The cursor is a single global high-water
   * mark, so advancing it after skipping a space puts the unread remainder
   * permanently behind the cursor: never fetched, no error, gone.
   *
   * Its own method so a test can assert the flag is actually set. Inline, the
   * only way to reach it was a live 403 from the Chat API.
   */
  protected noteUnreadableSpace(spaceName: string, err: unknown): void {
    console.warn(
      `[google-chat] ${spaceName}: skipped — ${String(err)}\n` +
        `[google-chat] the cursor will NOT advance this run, so nothing is lost. ` +
        `If this space fails every run, check your Chat scopes.`,
    );
    this.incomplete = true;
  }

  protected override finalCursor(lastSeen: string | null): string | null {
    // `??` is wrong here: on an incomplete run endCursor is deliberately set
    // to storedCursor, which is itself null before the first sync. Falling
    // through to lastSeen then stores the newest message of a run that
    // skipped spaces — on a `--since` run, lastSeen is the `--since` value
    // itself. Incompleteness is tracked by its own flag, not by null.
    if (this.incomplete) return this.storedCursor;
    // `lastSeen` is ignored for the same reason gmail.ts ignores it. A
    // `--limit` run returns from the walk before endCursor is assigned, and
    // Chat documents carry `cursor: null` precisely so a half-finished walk
    // has no position to fall back on — so lastSeen there is the RUN cursor,
    // which on `--since <earlier> --limit N` is the `--since` value. Falling
    // back to it committed that over a newer stored cursor and walked the
    // source backwards. Costs a re-read rather than data, because the content
    // hash makes the re-fetch cheap, but it is the same hazard gmail.ts has a
    // comment about and Chat did not.
    return this.endCursor;
  }

  /**
   * Chat cursors are RFC-3339 UTC, but NOT a single fixed width: the stored
   * cursor is a `message.createTime` taken verbatim from the API, which
   * carries microseconds ("…:12.573391Z"), while `cursorFromSince` writes
   * whole seconds ("…:12Z"). Lexicographically "." < "Z", so a string
   * compare calls an equal-or-earlier run later than the stored position.
   * Parse both to epoch milliseconds instead and compare numerically.
   */
  protected override coversStored(runCursor: string | null, stored: string | null): boolean {
    // isEmptyCursor, not just null: a stored "" holds no position, and
    // Date.parse("") is NaN, which would refuse every commit forever.
    if (stored === null || this.isEmptyCursor(stored)) return true;
    const held = Date.parse(stored);
    // A stored cursor that does not parse holds no usable position, and
    // refusing on it would wedge the source permanently: every future run
    // would decline to overwrite the bad value with a good one. Let it go.
    if (Number.isNaN(held)) return true;
    if (runCursor === null) return false;
    const run = Date.parse(runCursor);
    // A run cursor that does not parse IS a reason to refuse — the stored one
    // is still good, and committing garbage over it is the loss we guard.
    if (Number.isNaN(run)) return false;
    return run <= held;
  }

  protected cursorFromSince(since: string): string {
    const parsed = new Date(`${since}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime())) throw new Error(`--since must be YYYY-MM-DD, got "${since}"`);
    return parsed.toISOString().replace(/\.\d{3}Z$/, "Z");
  }

  /**
   * Behind overridable methods so a test can drive the REAL walk without the
   * Chat API. The high-water mark is set in one place at the end of the walk,
   * and a test that assigns `endCursor` itself proves nothing about whether
   * that line still exists — which is exactly how two mutations to it once
   * survived a green suite.
   */
  protected chat(): ReturnType<typeof chatClient> {
    return chatClient();
  }

  protected ownAddress(): ReturnType<typeof getOwnAddress> {
    return getOwnAddress();
  }

  protected async *fetchDocuments(
    cursor: string | null,
    opts: SyncOptions,
  ): AsyncGenerator<RawDocument> {
    const chat = await this.chat();
    const { domain } = await this.ownAddress();
    const timeZone = getConfig().timezone;

    const floor = chatFloor(cursor, this.retentionFloorISO(opts), timeZone);

    const spaces = await this.listSpaces(chat);
    let emitted = 0;
    // Clamped to `floor`, the same way Gmail clamps its own high-water mark.
    // `--since 2014-01-01` becomes the run cursor, and a window with no
    // messages committed that 2014 value straight back — a stored cursor
    // sitting years behind the retention horizon, which reads as nonsense in
    // `pnpm sync status` and makes every later run re-walk from there.
    // floor is startOfDay(cursor) unless the horizon is later, so this only
    // moves the mark when the cursor was already outside the window.
    let newest = cursor ?? "";
    if (floor && isAfter(floor, newest)) newest = floor;

    for (const space of spaces) {
      if (!space.name) continue;
      const spaceLabel = spaceLabelFor(space);

      // messages arrive oldest-first; group them per calendar day in the
      // configured zone so "what happened Tuesday" lines up with the user's day.
      const byDay = new Map<string, chat_v1.Schema$Message[]>();

      for await (const message of this.listMessages(chat, space.name, floor)) {
        if (!message.createTime) continue;
        if (isAfter(message.createTime, newest)) newest = message.createTime;
        const day = toZonedDate(message.createTime, timeZone);
        byDay.set(day, [...(byDay.get(day) ?? []), message]);
      }

      await this.prefetchNames([...byDay.values()].flat());

      for (const [day, messages] of [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        const senders = new Set<string>();
        const lines: string[] = [];

        for (const message of messages) {
          const sender = this.senderLabel(message);
          senders.add(sender);
          const text = (message.text ?? message.formattedText ?? "").trim();
          if (!text) continue;
          lines.push(`[${toZonedTime(message.createTime!, timeZone)}] ${sender}: ${text}`);
        }
        if (lines.length === 0) continue;

        yield {
          sourceId: `${space.name}/${day}`,
          title: `${spaceLabel} — ${day}`,
          content: `# ${spaceLabel} — ${day}\n\n${lines.join("\n")}`,
          author: null,
          url: `https://mail.google.com/chat/u/0/#chat/space/${space.name.replace("spaces/", "")}`,
          date: `${day}T12:00:00`,
          trust: spaceTrust(space, domain),
          participants: [...senders],
          // Never per-document: see endCursor above.
          cursor: null,
        };

        emitted++;
        if (opts.limit && emitted >= opts.limit) return;
      }
    }

    // Only when every space was walked to the end. Otherwise hold the cursor
    // where it was — and "where it was" is the STORED cursor, not this run's.
    // `--since` replaces the run cursor, so holding that would quietly move
    // the stored position to the --since value on a run that failed partway.
    // Re-reading is cheap, and the content hash skips unchanged documents.
    //
    // That decision lives in `finalCursor` alone, not here as well. Encoding
    // it in both places looked like defence in depth and was the opposite: a
    // test could set this field itself, match production by copying the line,
    // and pass while the real line was broken.
    this.endCursor = newest || null;
  }

  /** Best available label for a sender. Marks bots, so their output is visibly not a colleague. */
  private senderLabel(message: chat_v1.Schema$Message): string {
    const id = message.sender?.name ?? "";
    const resolved = message.sender?.displayName || this.memberNames.get(id);
    const isBot = message.sender?.type === "BOT";
    if (resolved) return isBot ? `${resolved} (bot)` : resolved;
    if (!id) return "Unknown";
    return isBot ? `${id} (bot)` : id;
  }

  /** Resolve every sender id in one batch, cached across runs. */
  protected async prefetchNames(messages: chat_v1.Schema$Message[]): Promise<void> {
    const ids = messages.map((m) => m.sender?.name).filter((n): n is string => !!n);
    if (ids.length === 0) return;
    const resolved = await resolveUserNames(ids);
    for (const [id, name] of resolved) this.memberNames.set(id, name);
  }

  private async listSpaces(chat: chat_v1.Chat): Promise<chat_v1.Schema$Space[]> {
    const spaces: chat_v1.Schema$Space[] = [];
    let pageToken: string | undefined;
    do {
      const page = await this.withRetry("spaces.list", () =>
        chat.spaces.list({ pageSize: 100, ...(pageToken ? { pageToken } : {}) }),
      );
      spaces.push(...(page.data.spaces ?? []));
      pageToken = page.data.nextPageToken ?? undefined;
    } while (pageToken);
    return spaces;
  }

  private async *listMessages(
    chat: chat_v1.Chat,
    spaceName: string,
    cursor: string | null,
  ): AsyncGenerator<chat_v1.Schema$Message> {
    // RFC-3339 in double quotes is the documented filter syntax.
    // `>=`, not `>`: the floor is now a local-midnight boundary, and a message
    // created exactly at midnight belongs to the day being rebuilt.
    const filter = cursor ? `createTime >= "${cursor}"` : undefined;
    let pageToken: string | undefined;

    do {
      let page;
      try {
        page = await this.withRetry("spaces.messages.list", () =>
          chat.spaces.messages.list({
            parent: spaceName,
            pageSize: 100,
            orderBy: "createTime ASC",
            ...(filter ? { filter } : {}),
            ...(pageToken ? { pageToken } : {}),
          }),
        );
      } catch (err) {
        // A space the app cannot read should not abort the whole run — but it
        // must not be silently dropped either. The cursor is a single global
        // high-water mark, so advancing it after skipping a space puts the
        // unread remainder permanently behind the cursor: never fetched, no
        // error, gone. Mark the run incomplete and leave the cursor where it
        // was; the next run re-reads from there.
        this.noteUnreadableSpace(spaceName, err);
        return;
      }
      for (const message of page.data.messages ?? []) yield message;
      pageToken = page.data.nextPageToken ?? undefined;
    } while (pageToken);
  }
}

/**
 * Is `a` later than `b`, comparing INSTANTS rather than strings?
 *
 * Chat's createTime carries microseconds ("…:00.573391Z") while the floor
 * comes from startOfZonedDay, which does not ("…:00Z"). Compared as strings
 * those sort the wrong way round inside a shared second — "." is 0x2E and "Z"
 * is 0x5A, so the microsecond value reads as EARLIER. `coversStored` already
 * parses for this reason; the high-water mark has to as well, or it quietly
 * ignores the newest message of a run that lands on the floor's own second.
 *
 * An unparseable value loses: it must never become the stored cursor.
 */
function isAfter(a: string, b: string): boolean {
  const left = Date.parse(a);
  const right = Date.parse(b);
  // Before the empty-`b` shortcut, not after it: `if (!b) return true` first
  // meant a malformed createTime beat an empty high-water mark and became the
  // committed cursor, which is exactly what the docblock above forbids. `b` is
  // empty whenever the cursor and the floor are both null -- a first sync with
  // google-chat in retentionExemptSources -- so this is reachable, not theory.
  if (Number.isNaN(left)) return false;
  if (!b) return true;
  if (Number.isNaN(right)) return true;
  return left > right;
}

/** Named spaces carry a displayName; DMs do not, so label them by type. */
function spaceLabelFor(space: chat_v1.Schema$Space): string {
  if (space.displayName) return space.displayName;
  if (space.spaceType === "DIRECT_MESSAGE") return `Direct message (${space.name})`;
  return space.name ?? "Unknown space";
}

/**
 * Trust tier for a space, and an honest note about where it is weakest.
 *
 * `externalUserAllowed` is Chat's own flag for spaces that admit outside
 * users, and it is the only signal the API gives for this. Falsy therefore
 * has to mean "internal" — but falsy covers both "Chat said false" and "Chat
 * did not populate the field", and the two are indistinguishable here. If
 * DIRECT_MESSAGE spaces come back without it, a DM with someone outside the
 * domain is labelled `internal`.
 *
 * So treat `internal` as "not known to admit outsiders", not as a guarantee.
 * The `suspicious` flag and the query profile's tool list are the controls
 * that do not depend on getting this right.
 */
function spaceTrust(space: chat_v1.Schema$Space, ownDomain: string): TrustTier {
  if (!ownDomain) return "external";
  return space.externalUserAllowed ? "external" : "internal";
}
