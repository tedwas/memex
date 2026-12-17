import {
  domainFromHeader,
  getConfig,
  type SourceType,
  type TrustTier,
} from "@memex/shared/server";
import type { gmail_v1 } from "googleapis";
import { getOwnAddress, gmailClient } from "../google.js";
import { SyncAgent, type RawDocument, type SyncOptions } from "./base.js";

/**
 * Gmail sync, one document per thread.
 *
 * Cursor: Unix epoch SECONDS, stored as text. Not an ISO timestamp — Gmail's
 * `after:` operator accepts only YYYY/MM/DD or Unix seconds, and a bare date is
 * interpreted as midnight PST, which silently makes the cursor day-granular.
 *
 * Gmail is adversary-writable: anyone on the internet can put text into this
 * corpus. Every thread is tagged with a trust tier so provenance is visible at
 * read time. The tier labels, it does not filter — external mail is synced.
 * The containment is the tool ALLOW-list the query launcher pins
 * (`--tools Read,Grep,Glob` in profiles/query/query.sh), not the deny list in
 * profiles/query/settings.json. An earlier version of this line named the deny
 * list, and named a path that does not exist in this repo — which inverted the
 * project's whole argument, because a deny list is fail-open and only ever
 * contains what someone thought to name. It has lost that race five times.
 */

/** Re-fetch a little either side of the cursor; the hash check drops duplicates. */
const OVERLAP_SECONDS = 5 * 60;

/**
 * Earliest message this run should read, as epoch SECONDS, or null for no
 * floor.
 *
 * Resuming, this is the cursor pulled back by OVERLAP_SECONDS, so a run
 * re-reads a little either side of where the last one stopped; the content
 * hash drops the duplicates that produces.
 *
 * The retention horizon is a hard floor under that, not an alternative to it.
 * Taking the cursor unconditionally meant `--since 2014-01-01` — which
 * becomes a cursor — walked the entire mailbox while the run was still
 * printing "clamped", fetching, redacting and embedding years of mail the
 * next purge would delete. Whichever is LATER wins.
 */
export function gmailFloor(cursor: string | null, retentionFloor: string | null): number | null {
  const horizon = retentionFloor ? Math.floor(Date.parse(retentionFloor) / 1000) : null;
  // An unparseable cursor is not a position. Reading it as one made this NaN,
  // which then propagated into the `after:` query AND into the committed
  // cursor — and nothing downstream could overwrite "NaN", because the next
  // run read the same bad value straight back. Fall back to the horizon.
  const parsed = cursor ? Number(cursor) : null;
  const fromCursor =
    parsed === null || Number.isNaN(parsed) ? null : Math.max(0, parsed - OVERLAP_SECONDS);
  if (fromCursor === null) return horizon;
  if (horizon === null) return fromCursor;
  return Math.max(fromCursor, horizon);
}

export class GmailAgent extends SyncAgent {
  readonly sourceType: SourceType = "gmail";

  /**
   * Set only when the walk runs to completion.
   *
   * threads.list returns NEWEST FIRST, so a truncated run has the newest N
   * threads and nothing older. Advancing the cursor to the newest timestamp
   * mid-walk would claim "everything after T is synced" while the entire older
   * mailbox had never been fetched — and, because the cursor only moves
   * forward, it would never be fetched. Observed for real: a --limit 5 run
   * moved the cursor to now and left 5 threads as the whole corpus.
   *
   * So the cursor is armed once, at the end. An interrupted backfill re-walks
   * from the old cursor; the SHA-256 hash check makes the re-fetch cheap.
   */
  protected endSeconds: number | null = null;

  protected override finalCursor(_lastSeen: string | null): string | null {
    // `lastSeen` is deliberately ignored. Gmail documents carry cursor: null
    // precisely so a half-finished walk has no position to fall back on, and
    // falling back to lastSeen here would quietly undo that the moment any
    // document started carrying one.
    return this.endSeconds !== null ? String(this.endSeconds) : null;
  }

  /** Epoch seconds, so the comparison is numeric. */
  protected override coversStored(runCursor: string | null, stored: string | null): boolean {
    // `isEmptyCursor`, not `=== null`: a stored "" holds no position, and
    // Number("") is 0, so testing null alone would read an empty cursor as
    // epoch zero and treat every real cursor as a regression off it.
    if (stored === null || this.isEmptyCursor(stored)) return true;
    const held = Number(stored);
    // A cursor that does not parse fails every comparison, which would wedge
    // the source permanently — it could never be overwritten with a good one.
    // Nothing is held, so there is nothing to protect.
    if (Number.isNaN(held)) return true;
    if (runCursor === null) return false;
    const run = Number(runCursor);
    if (Number.isNaN(run)) return false;
    return run <= held;
  }

  protected cursorFromSince(since: string): string {
    const parsed = Date.parse(`${since}T00:00:00${offsetSuffix(since)}`);
    if (Number.isNaN(parsed)) throw new Error(`--since must be YYYY-MM-DD, got "${since}"`);
    return String(Math.floor(parsed / 1000));
  }

  /**
   * Behind overridable methods so a test can drive the REAL walk without the
   * Gmail API. What the cursor does on a window with NO new mail is only
   * observable from here.
   */
  protected gmail(): ReturnType<typeof gmailClient> {
    return gmailClient();
  }

  protected ownAddress(): ReturnType<typeof getOwnAddress> {
    return getOwnAddress();
  }

  protected async *fetchDocuments(
    cursor: string | null,
    opts: SyncOptions,
  ): AsyncGenerator<RawDocument> {
    const gmail = await this.gmail();
    const { domain } = await this.ownAddress();

    const floor = gmailFloor(cursor, this.retentionFloorISO(opts));
    const query = ["-in:spam", "-in:trash", floor ? `after:${floor}` : null]
      .filter(Boolean)
      .join(" ");

    let pageToken: string | undefined;
    let emitted = 0;
    // Starts at the STORED cursor, not at `floor`. `floor` is the stored
    // cursor minus a 5-minute overlap, which is a fetch-side safety margin
    // and not a position worth storing: starting here meant a window with no
    // new mail re-committed cursor-minus-5-minutes, and because the next run
    // then subtracted another 5 from THAT, an idle mailbox walked the cursor
    // steadily backwards until it hit the retention horizon.
    // Clamped to `floor` for the same reason the query is: --since 2014 against
    // a 2-year horizon would otherwise commit a 2014 cursor that sits years
    // behind the retention window and reads as nonsense in `pnpm sync status`.
    // `storedSeconds`, not `Number(cursor)` inline: Math.max with a NaN
    // operand is NaN, so one unparseable cursor made every later run commit
    // the literal string "NaN" and query `after:NaN` — permanently, since
    // nothing downstream could overwrite it. `coversStored` guards the same
    // class of value; the walk has to as well.
    const storedSeconds = cursor !== null ? Number(cursor) : 0;
    let newestSeconds = Math.max(Number.isNaN(storedSeconds) ? 0 : storedSeconds, floor ?? 0);

    do {
      const page = await this.withRetry("threads.list", () =>
        gmail.users.threads.list({
          userId: "me",
          q: query,
          maxResults: 100,
          ...(pageToken ? { pageToken } : {}),
        }),
      );

      for (const stub of page.data.threads ?? []) {
        if (!stub.id) continue;

        const thread = await this.withRetry("threads.get", () =>
          gmail.users.threads.get({ userId: "me", id: stub.id!, format: "full" }),
        );
        const messages = thread.data.messages ?? [];
        if (messages.length === 0) continue;

        // messages.list already excludes SPAM/TRASH via the query, but a thread
        // can straddle labels — drop those messages here too.
        const kept = messages.filter(
          (m) => !(m.labelIds ?? []).some((l) => l === "SPAM" || l === "TRASH"),
        );
        if (kept.length === 0) continue;

        const rendered = renderThread(kept);
        const newest = Math.max(...kept.map((m) => Number(m.internalDate ?? 0)));
        if (newest / 1000 > newestSeconds) newestSeconds = Math.floor(newest / 1000);

        yield {
          sourceId: stub.id,
          title: rendered.subject,
          content: rendered.body,
          author: rendered.from,
          url: `https://mail.google.com/mail/u/0/#all/${stub.id}`,
          date: new Date(newest),
          trust: threadTrust(kept, domain),
          participants: rendered.participants,
          // Never per-document: see endSeconds above.
          cursor: null,
        };

        emitted++;
        if (opts.limit && emitted >= opts.limit) return;
      }

      pageToken = page.data.nextPageToken ?? undefined;
    } while (pageToken);

    // Pagination exhausted — the window really is fully covered now.
    this.endSeconds = newestSeconds;
  }
}

/**
 * An explicit authentication FAILURE in the headers Gmail already attached.
 *
 * The From header is unauthenticated, so matching it against the own domain
 * says only what the sender typed. `Authentication-Results` is the verdict the
 * receiving MX actually reached, and it was sitting unread in the same payload
 * while `meeting-unifier.ts` was writing down that this exact trade needs "a
 * real authentication signal first".
 *
 * Deliberately asymmetric: an explicit fail forces external, but an ABSENT
 * header changes nothing. Mail that never leaves the Workspace frequently
 * carries no Authentication-Results at all, so requiring a pass would relabel
 * most genuinely internal mail as external and make the marker mean nothing.
 * This only ever moves a document towards external, never away from it.
 *
 * `dmarc=none` is not treated as failure — it means the domain publishes no
 * policy, which is a fact about the sender's DNS, not a verdict on the message.
 *
 * DMARC ONLY, deliberately. An earlier version fired on any of
 * `dmarc|spf|dkim=fail|softfail`, which is wrong about how DMARC works: it
 * passes when EITHER SPF or DKIM aligns, so `spf=softfail` alongside
 * `dkim=pass; dmarc=pass` is the ordinary shape of forwarded and
 * mailing-list mail, not a forgery. Reading a single mechanism as the verdict
 * would have relabelled a slice of genuinely internal mail as external.
 * `dmarc=fail` is the receiving MX's actual conclusion.
 */
const AUTH_FAILURE = /\bdmarc=fail\b/i;

function authenticationFailed(message: gmail_v1.Schema$Message): boolean {
  const results = header(message, "Authentication-Results");
  return results ? AUTH_FAILURE.test(results) : false;
}

/** external if ANY sender is off-domain or fails authentication. */
function threadTrust(messages: gmail_v1.Schema$Message[], ownDomain: string): TrustTier {
  if (!ownDomain) return "external";
  for (const message of messages) {
    if (authenticationFailed(message)) return "external";
    const from = header(message, "From");
    // domainFromHeader strips RFC-5322 comments and quoted-strings, then
    // insists on a SINGLE addr-spec -- returning "" for anything else, which
    // falls through to "external" below. Three separate forgeries got through
    // simpler rules here: a quoted display name (`"Jane <jane@corp.com>"
    // <attacker@evil.net>`), a trailing comment (`<attacker@evil.net>
    // (<jane@corp.com>)`), and a bare two-address mailbox-list
    // (`attacker@evil.net, you@corp.com`). Each one read as internal and
    // dropped the ⚠ EXTERNAL marker on adversary-written mail.
    const domain = domainFromHeader(from);
    // Exact match, not endsWith: `endsWith("example.com")` also accepts
    // `notexample.com` and `evil-example.com`, so anyone could have had their
    // mail labelled internal by registering a look-alike. Gmail is the one
    // adversary-writable source and `trust` is the label the rest of the
    // system leans on, so this is the conservative reading the comment above
    // claims: a subdomain sender counts as external too.
    if (!domain || domain !== ownDomain) return "external";
  }
  return "internal";
}

function header(message: gmail_v1.Schema$Message, name: string): string {
  const headers = message.payload?.headers ?? [];
  return headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? "";
}

/**
 * Split an address header on commas that are NOT inside a quoted display name
 * or an RFC-5322 comment.
 *
 * A bare `value.split(",")` broke the Outlook default
 * `From: "Doe, Jane" <jane@corp.com>` into `"Doe` and `Jane" <jane@corp.com>`.
 * `addressFromHeader` then correctly returns "" for the second fragment -- its
 * quoted string is unterminated -- and the caller falls back to the raw text,
 * so the people graph gained a junk participant AND the real person was never
 * matched to their people-graph entry, even though their address was sitting
 * right there. `threadTrust` just above already parses headers properly for
 * exactly this reason.
 *
 * The parenthesised form is the same failure wearing different punctuation.
 * `From: jane@corp.com (Doe, Jane)` is ordinary sendmail-style RFC 5322 --
 * `addressFromHeader` strips comments and names that exact form -- and
 * splitting on the comment's comma produced `jane@corp.com (Doe` and `Jane)`:
 * again two junk participants, and again the real address lost, because the
 * first fragment no longer parses as one addr-spec.
 *
 * Comments NEST, so this counts depth rather than flipping a boolean, which is
 * what `addressFromHeader` does too. Matching that parser's idea of "inside a
 * comment" exactly is the point of going that far: every fragment this
 * function emits is handed to it, so a disagreement about where a comment ends
 * re-opens the split-through-the-middle case above. Depth costs one integer.
 *
 * The two states are exclusive rather than nested, because RFC 5322 says so: a
 * `"` inside a comment is ordinary ctext, and a paren inside a quoted-string is
 * ordinary qtext. A quoted-pair is only meaningful inside one of them.
 *
 * An unterminated comment swallows the rest of the header, exactly as an
 * unterminated quote already did. That is the conservative direction for a
 * malformed header: one fragment the parser will refuse and the caller keeps
 * verbatim, rather than several junk ones split at arbitrary commas.
 *
 * WHAT IT DOES NOT HANDLE, so nobody reads the two paragraphs above as full
 * RFC-5322 coverage: `group` syntax. `:` and `;` are ordinary characters
 * here, so `To: Team: a@x.com, b@y.com;` splits into `Team: a@x.com` and
 * `b@y.com;`, and `addressFromHeader` rejects BOTH -- SINGLE_ADDRESS forbids
 * whitespace, `:` and `;` alike -- so the caller keeps both fragments
 * verbatim and `participants` gains two strings that are not addresses.
 * `undisclosed-recipients:;` survives as one such fragment too.
 *
 * That is not a regression; this parser never handled groups, and the
 * consequence is cosmetic rather than a trust failure: a non-address
 * participant string matches nothing in the people graph, and `threadTrust`
 * reads the raw `From` header (a single mailbox, never a group) rather than
 * this list.
 *
 * Handling them would mean stripping `phrase ":"` and a trailing `;` at depth 0,
 * in BOTH this function and `addressFromHeader`, because the two must agree
 * on where a token ends.
 */
export function splitAddressList(value: string): string[] {
  const out: string[] = [];
  let current = "";
  let inQuotes = false;
  let depth = 0; // comment nesting -- RFC 5322 comments nest
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    // A backslash escape only has meaning inside a quoted string or a comment.
    if (ch === "\\" && (inQuotes || depth > 0) && i + 1 < value.length) {
      current += ch + value[++i]!;
      continue;
    }
    if (inQuotes) {
      if (ch === '"') inQuotes = false;
      current += ch;
      continue;
    }
    if (depth > 0) {
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      current += ch;
      continue;
    }
    if (ch === "(") {
      depth++;
      current += ch;
      continue;
    }
    if (ch === ",") {
      out.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  out.push(current);
  return out.map((a) => a.trim()).filter(Boolean);
}

function renderThread(messages: gmail_v1.Schema$Message[]): {
  subject: string;
  from: string;
  body: string;
  participants: string[];
} {
  const first = messages[0]!;
  const subject = header(first, "Subject") || "(no subject)";
  const participants = new Set<string>();
  const parts: string[] = [];

  for (const message of messages) {
    const from = header(message, "From");
    const to = header(message, "To");
    const cc = header(message, "Cc");
    for (const value of [from, to, cc]) {
      for (const address of splitAddressList(value)) {
        participants.add(address);
      }
    }
    const date = header(message, "Date");
    parts.push(
      [`From: ${from}`, to ? `To: ${to}` : null, cc ? `Cc: ${cc}` : null, date ? `Date: ${date}` : null, "", extractBody(message.payload)]
        .filter((line) => line !== null)
        .join("\n"),
    );
  }

  return {
    subject,
    from: header(first, "From"),
    body: `# ${subject}\n\n${parts.join("\n\n---\n\n")}`,
    participants: [...participants],
  };
}

/** Prefer text/plain; fall back to stripped HTML. */
function extractBody(part: gmail_v1.Schema$MessagePart | undefined): string {
  if (!part) return "";
  const plain = findPart(part, "text/plain");
  if (plain) return decode(plain);
  const html = findPart(part, "text/html");
  if (html) return stripHtml(decode(html));
  return "";
}

function findPart(
  part: gmail_v1.Schema$MessagePart,
  mimeType: string,
): gmail_v1.Schema$MessagePart | null {
  if (part.mimeType === mimeType && part.body?.data) return part;
  for (const child of part.parts ?? []) {
    const found = findPart(child, mimeType);
    if (found) return found;
  }
  return null;
}

function decode(part: gmail_v1.Schema$MessagePart): string {
  const data = part.body?.data;
  if (!data) return "";
  return Buffer.from(data, "base64url").toString("utf8");
}

/**
 * One numeric HTML entity, or the entity itself if it does not name a
 * character. String.fromCodePoint throws RangeError on anything outside
 * 0..0x10FFFF and on a surrogate half, and an inbound mail is where a
 * malformed entity comes from — a throw here kills the whole sync run.
 */
function codePoint(original: string, value: number): string {
  if (!Number.isInteger(value) || value < 0 || value > 0x10ffff) return original;
  if (value >= 0xd800 && value <= 0xdfff) return original;
  return String.fromCodePoint(value);
}

export function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|tr|li|h[1-6])>/gi, "\n")
    // Bounded, not `[^>]+`. Unbounded this is quadratic on a body with many
    // `<` and no `>` -- attacker-shaped input: 35.5s at 320KB, 144s at 640KB.
    // The bound makes it linear with a constant of 8192, which is a real
    // improvement and NOT free: 320KB of bare `<` still costs ~3.9s and 1MB
    // ~12s of blocked sync. Measured, both before and after. Dropping the
    // constant means a different approach (an index scan rather than a
    // backtracking regex), not a smaller number here. No real tag is 8KB.
    .replace(/<[^>]{1,8192}>/g, " ")
    // ONE pass over every entity, so a replacement's output is never rescanned
    // as another entity. Sequential .replace() calls double-decoded: with
    // `&amp;` decoded before `&lt;`, the literal text `&amp;lt;` came out as
    // `<` rather than `&lt;`, and `&#38;#x3C;` came out as `<` because the
    // decimal pass fed the hex pass.
    //
    // Numeric entities matter to redaction, not just to readability: every
    // URL rule needs a literal `?` or `&` in front of the parameter, so a
    // link written `...?x=1&#x26;code=SECRET` reaches redact() with `;` where
    // the separator should be and matches nothing.
    .replace(
      // `\d{1,12}` and `[0-9a-f]{1,10}`: zero-padded entities are legal HTML
      // and `&#00000000038;` is eleven digits. codePoint() rejects anything
      // out of range, so a wider bound costs nothing.
      /&(?:nbsp|amp|lt|gt|quot|#(\d{1,12})|#x([0-9a-f]{1,10}));/gi,
      (m, dec: string | undefined, hex: string | undefined) => {
        if (dec !== undefined) return codePoint(m, Number(dec));
        if (hex !== undefined) return codePoint(m, Number.parseInt(hex, 16));
        switch (m.slice(1, -1).toLowerCase()) {
          case "nbsp": return " ";
          case "amp": return "&";
          case "lt": return "<";
          case "gt": return ">";
          default: return '"';
        }
      },
    )
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** The configured zone's UTC offset on that date, so --since means local midnight. */
function offsetSuffix(date: string): string {
  const timeZone = getConfig().timezone;
  const probe = new Date(`${date}T12:00:00Z`);
  const formatted = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
    .formatToParts(probe)
    .find((p) => p.type === "timeZoneName")?.value;
  const match = /GMT([+-]\d{2}:\d{2})/.exec(formatted ?? "");
  return match?.[1] ?? "Z";
}
