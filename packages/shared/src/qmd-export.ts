import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { QMD_COLLECTION, QMD_STORE_DIR, tighten } from "./paths.js";
import { redact } from "./redact.js";
import { removeInvisible, sanitize, stripInvisible } from "./sanitize.js";
import type { DocumentMetadata, SourceType, TrustTier } from "./types.js";

/**
 * The single write path from a synced document to disk.
 *
 * sanitize() and redact() both run on every field below, but they are NOT
 * chained, and the order their names suggest is the BUG that was fixed rather
 * than the design. sanitize() is consulted for its FLAGS and its
 * invisible-character COUNT only -- `s.text` is deliberately never used. The
 * text transformation is redactThroughInvisibles(), and it is handed the
 * UNMODIFIED input, so redact() sees each credential whole.
 *
 * Chaining them the other way is what broke it. Replacing an invisible INSIDE
 * a credential with a space splits the value, so `secret=AB<NUL>CDEFGHIJKL`
 * reached redact() as `secret=AB CDEFGHIJKL`: under the length floor, no
 * match, `hits` empty -- `metadata.redacted` absent and the audit trail
 * calling the document clean while the credential sat in the export whole.
 * The invisible handling now lives INSIDE redactThroughInvisibles, which
 * redacts the raw text first and only then re-runs over stripped and deleted
 * variants of its own output. See the long note at the top of sanitize.ts.
 *
 * Three fields go through both passes, and the rule for which is simple: text
 * whose content a third party chooses.
 *
 *   content      the document body.
 *   title        a mail subject line, which used NOT to go through. It lands
 *                in the frontmatter, in documents.title, and in what `search`,
 *                `get` and `list` print back, so an OTP or an API key in a
 *                subject survived verbatim while the identical string in the
 *                body was masked.
 *   attachments  Drive file titles, the same shape of problem: whoever shares
 *                a file chooses its name. It reaches documents.metadata and,
 *                for calendar, the rendered body — NOT the frontmatter, which
 *                has never carried an `attachments` key.

 * Their hits and flags are merged into one set, so a title-only or
 * attachment-only injection still raises `suspicious`.
 *
 *   author       NOT an address. The Gmail agent passes the raw `From`
 *                HEADER (`gmail.ts`, `author: rendered.from`),
 *                display name and all, and that display name is chosen by
 *                whoever sent the mail. A key in it landed in the frontmatter
 *                verbatim with `metadata.redacted` ABSENT, so the audit trail
 *                called the document clean, and an injection shape in the
 *                same field raised nothing. An earlier version of this comment
 *                justified leaving it alone on the grounds that it was "an
 *                address, already normalised by the agents". It is not.
 *   participants the same headers, comma-split. Same field, same sender.
 *
 * One field deliberately does NOT:
 *
 *   url     constructed by this codebase, never by a sender — every producer
 *           (gmail, calendar, drive, chat, notes) emits a Google permalink or
 *           a file:// path. If one ever emits a sender-supplied link, it goes
 *           through redact() or it does not go in the frontmatter.
 *
 * Redacting author and participants does not break the joins that read them:
 * redact() fires on credential SHAPES, which a real mailbox never has, and
 * sanitize() only strips characters a reader cannot see.
 */

export type ExportInput = {
  id: string;
  sourceType: SourceType;
  title: string;
  author?: string | null;
  /** Content's own date, already normalised to the configured timezone. */
  date?: string | null;
  url?: string | null;
  workstreams?: string[];
  peopleMentioned?: string[];
  participants?: string[];
  attachments?: { title: string; fileId: string; mimeType: string }[];
  trust?: TrustTier;
  content: string;
};

export type ExportResult = {
  path: string;
  /** Sanitised + redacted body. Never the original. */
  text: string;
  /** Sanitised + redacted title. Never the original — use this for the DB row. */
  title: string;
  /**
   * Sanitised + redacted `From` header. Never the original — use this for the
   * DB row. `documents.author` is what the `list` tool filters and prints, so
   * a raw header here undoes the whole pass for anyone reading results.
   */
  author: string | null | undefined;
  /** Sanitised + redacted participant headers. Never the originals. */
  participants: string[] | undefined;
  metadata: DocumentMetadata;
};

/**
 * Filesystem-safe, stable document id.
 *
 * THREE routes end in the hash tail, not one. The readable fast path needs
 * all of `slug === sourceId`, a non-empty slug, and `slug.length <= 96`; miss
 * any of them and the id becomes the first 64 characters of the slug, a `-`,
 * and 24 hex of `sha256(sourceId)`:
 *
 *   substitution  the slug differs from the source id (below).
 *   empty slug    the source id was nothing but disallowed characters, so
 *                 there is no prefix and no separator -- `<source>_<digest>`
 *                 is the whole id.
 *   over 96       the slug is legal but long. Opaque API ids never reach it;
 *                 `notes` is where it bites, because its ids are human
 *                 filenames and a long one is ordinary.
 *
 * Note the asymmetry on that last route: the GATE is 96 characters but the
 * KEPT prefix is 64, so a 100-character note filename loses 36 characters of
 * readable prefix, not 4. The digest is over the full `sourceId`, so the
 * truncation costs legibility and nothing else -- two notes sharing their
 * first 64 characters still get different ids.
 *
 * Any substitution is lossy: every run of disallowed characters
 * collapses to a single `-`, so `2026/q1.md`, `2026-q1.md` and
 * `weekly review.md` can all slug to the same thing. Returning that as the id
 * gave two different documents ONE id, and `UPSERT_DOCUMENT_SQL` is
 * `ON CONFLICT(id) DO UPDATE` without touching `source_id` -- so nothing
 * raised, the second note silently overwrote the first, and the surviving row
 * kept the loser's `source_id` and `url` against the winner's title and body.
 * The sync still reported `written=2`.
 *
 * It bit `notes` hardest, which is the one source `retentionExemptSources`
 * protects precisely because it cannot be re-fetched from Google, and the one
 * whose ids are human filenames rather than opaque API ids.
 *
 * The cost is that any source id needing substitution now gets a hash tail --
 * Chat ids are `spaces/<id>/<day>`, so they change shape. Free on a fresh
 * install. On an existing one it used to be fatal rather than merely costly:
 * identity is `UNIQUE(source_type, source_id)` but the upsert resolves `ON
 * CONFLICT(id)`, so a re-derived id collided on an index the conflict clause
 * does not cover and took the whole batch down with
 * `UNIQUE constraint failed: documents.source_type, documents.source_id`.
 * `rekeyStaleIds` in `sqlite.ts` now absorbs that, and the markdown exported
 * under the old id is unlinked once the batch commits -- leaving it behind
 * meant it kept answering searches with no row to retire it. See the upgrade
 * note in README.
 */
export function makeDocumentId(sourceType: SourceType, sourceId: string): string {
  const slug = sourceId.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (slug === sourceId && slug.length > 0 && slug.length <= 96) {
    return `${sourceType}_${slug}`;
  }
  const digest = createHash("sha256").update(sourceId).digest("hex").slice(0, 24);
  return `${sourceType}_${slug.slice(0, 64)}${slug ? "-" : ""}${digest}`;
}

/**
 * Bump this when export SEMANTICS change: a redaction or sanitize rule, the
 * trust derivation, the frontmatter shape -- anything that would produce a
 * different exported document from identical source bytes.
 *
 * Why it is in the hash at all. Change detection compared `sha256(raw.content)`
 * and nothing else, and `base.ts` skips `buildDocument`/`exportDocument`
 * entirely on a match. `trust` and `suspicious` are computed during export, so
 * they were outside the comparison: a document that had already been written
 * was never re-examined, however much the rules improved. A corpus synced
 * before the trust derivation landed kept its hardcoded `trust: "internal"` on
 * documents authored by outsiders -- reading as internal, with no ⚠ EXTERNAL
 * marker -- through any number of later syncs, and new redaction rules never
 * reached a single document already on disk.
 *
 * Bumping this changes every stored hash, so the next time an agent VISITS a
 * document AND HASHES IT, it re-exports. Both halves are load-bearing, and
 * neither is automatic:
 *
 *   - Visiting. A cursored sync only sees what changed upstream, so a bump
 *     needs `pnpm sync reset-cursor <source>` and a full walk behind it. On
 *     Drive that first needs an ordinary sync, because clearing its cursor
 *     discards removals `changes.list` will never report again.
 *   - Hashing. The Drive agent drops a file from the backfill BEFORE anything
 *     hashes it, comparing Drive's `modifiedTime` against the stored
 *     `doc_date` (`google-drive.ts`, `isUnchanged`). A version bump is
 *     completely invisible to that check, so Drive also needs
 *     `--force-export`. This is the half that was missed: the bump alone
 *     looked like it worked, and reached zero unchanged Drive documents.
 *
 * The whole procedure is in the README. It is deliberately manual --
 * re-exporting a six-figure corpus is not something to start without asking.
 */
export const EXPORT_VERSION = 2;

export function contentHash(raw: string): string {
  return createHash("sha256").update(`memex-export-v${EXPORT_VERSION}\n`).update(raw).digest("hex");
}

export function documentPath(sourceType: SourceType, id: string): string {
  return join(QMD_STORE_DIR, sourceType, `${id}.md`);
}

/**
 * The `path` a search hit carries — and the only spelling `get` resolves — for
 * a document that never came back from a search.
 *
 * QMD indexes by a normalised path: in the filename, every run of characters
 * that is not a letter or digit collapses to a single `-`, leading and
 * trailing dashes go, the extension stays. So an id of `notes_my_note` on disk
 * is `notes-my-note` in the index — lossy, and not reversible by hand, which
 * is why this exists rather than a string replace at each call site.
 *
 * The example is deliberately a `notes` id. `makeDocumentId` now hashes any
 * source id that needs character substitution, so the Chat ids this comment
 * used to illustrate (`spaces/<id>/<day>`) can no longer reach this function
 * in their raw form at all.
 */
export function qmdDisplayPath(sourceType: SourceType, id: string): string {
  // `___` becomes a FOLDER SEPARATOR before any other normalisation -- that is
  // the first line of QMD's own handelize(), verified in @tobilu/qmd's
  // store.js. Skipping it meant an id holding three underscores was indexed by
  // QMD under a NESTED path while this computed a flat one, so `get` could not
  // resolve that document by the path a non-search caller builds. Drive ids
  // are base64url, so `_` is in the alphabet and the case is reachable.
  //
  // Everything after mirrors handelize per segment: collapse any run that is
  // not a letter, digit or `$`, then strip leading and trailing dashes, with
  // the LAST segment keeping its extension verbatim.
  //
  // Note what is normalised: `${id}.md`, the real filename, not the bare id
  // with `.md` bolted on afterwards. That shortcut held for every id whose
  // `___` is interior, and broke for one that ENDS in `___`: the separator
  // then splits the extension into a segment of its own, and QMD indexes
  // `.../google-drive-abc/.md` where appending gave `.../google-drive-abc.md`.
  // A differential against the real handelize over 19,607 ids put every
  // remaining mismatch in exactly that shape -- about one document in a
  // 150k-file corpus, and completely unreachable by `get` when it happens.
  //
  // Known remaining divergence, deliberately not closed: handelize runs its
  // own `emojiToHex` before cleaning, so an id containing an emoji is indexed
  // as a hex codepoint rather than collapsed to `-`. Reproducing that means
  // copying a second QMD internal, and only `notes` ids (user filenames) can
  // reach it. Prefer the `path` from a `list` or `search` result over a
  // constructed one when it matters.
  const clean = (segment: string): string =>
    segment.replace(/[^\p{L}\p{N}$]+/gu, "-").replace(/^-+|-+$/g, "");
  const slug = `${id}.md`
    .replace(/___/g, "/")
    .split("/")
    .map((segment, idx, arr) => {
      if (idx !== arr.length - 1) return clean(segment);
      const ext = /(\.[a-z0-9]+)$/i.exec(segment)?.[1] ?? "";
      return clean(ext ? segment.slice(0, -ext.length) : segment) + ext;
    })
    .filter(Boolean)
    .join("/");
  return `${QMD_COLLECTION}/${sourceType}/${slug}`;
}

/** JSON is a subset of YAML for scalars and flow sequences — no escaping bugs. */
function yamlValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => JSON.stringify(String(v))).join(", ")}]`;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(String(value));
}

function frontmatterBlock(fields: Record<string, unknown>): string {
  const lines: string[] = ["---"];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const entries = Object.entries(value as Record<string, unknown>);
      if (entries.length === 0) continue;
      lines.push(`${key}:`);
      for (const [k, v] of entries) lines.push(`  ${JSON.stringify(k)}: ${yamlValue(v)}`);
      continue;
    }
    lines.push(`${key}: ${yamlValue(value)}`);
  }
  lines.push("---", "");
  return lines.join("\n");
}

/**
 * Sanitize, redact, then write. Callers must not have a path that skips this.
 *
 * Throws if either pass throws — the base class fails closed and skips the
 * document rather than writing an unredacted original.
 */

/**
 * Redact text that may carry invisible characters, in TWO passes, because the
 * two places an invisible can sit want opposite treatment and one pass cannot
 * give both.
 *
 *   INSIDE a value   `secret=AB<NUL>CDEFGHIJKL`
 *                    The value classes are negated sets and admit the
 *                    invisible, so the rule matches across it — but only if it
 *                    is still there. Replace it with a space first and the
 *                    value splits: under the 8-character floor `hits` is
 *                    EMPTY, so the document is audited CLEAN while the
 *                    credential is exported whole.
 *
 *   AT a delimiter   `Bearer<ZWSP>AbCd…`, `password<SHY>: hunter2…`
 *                    Here the rule needs `\s` or `[:=]` to match, and no
 *                    invisible is either. Leave it in place and the rule
 *                    misses entirely — same empty `hits`, same clean audit.
 *
 * Deleting instead of replacing fixes neither: `Bearer<ZWSP>AbCd` becomes
 * `BearerAbCd`, which has no separator at all.
 *
 * So: pass one over the unmodified text, pass two over the first pass's output
 * with the invisibles turned into spaces. Each pass catches the case the other
 * structurally cannot.
 *
 * A FOURTH position — an invisible inside the KEYWORD run itself
 * (`pass<SHY>word: hunter2`) — used to defeat both passes, because a space is
 * no more `[A-Za-z0-9_]` than a soft hyphen is. That is what the deleted
 * variant above is for, and it is why there are three passes rather than two.
 * Soft hyphens arrive mid-word from HTML newsletters and from PDF-to-text
 * extraction, so this one was not only an adversarial shape.
 *
 * The residual from running two normalisations rather than one: if a single
 * document evades at a delimiter in one place AND inside a keyword somewhere
 * else, the exported text keeps whichever variant replaced more and the other
 * span survives. The HITS are unioned across all three passes, so
 * `metadata.redacted` still records that something matched and the document is
 * still flagged — it is a partial redaction, not a silent one.
 *
 * WHAT THIS DOES NOT COVER. An earlier version of this comment claimed both
 * positions were verified for four rules. They are not, and the claim was the
 * more dangerous half of it — someone reading it would believe presigned URLs
 * were handled. None of these is a regression; each is a gap that predates
 * the helper, and each is named so the next person measures instead of
 * assuming:
 *
 *   Positive value classes. `bearer-token` and `otp-code` match
 *   `[A-Za-z0-9…]`-style runs, not negated sets, so an invisible INSIDE the
 *   value stops them in pass one, and the space it becomes stops them in pass
 *   two. `Bearer AbCdEfGh<ZWSP>IjKl…` and `code is 48<ZWSP>1516` both export
 *   whole with no hit at all. The provider rules (`/AIza[0-9A-Za-z_-]{35}/`
 *   and the rest) are the same shape and are already named in sanitize.ts.
 *
 *   The `[?&#]` lookbehind. `sensitive-query-param` requires a literal
 *   separator immediately before the keyword, so an invisible sitting between
 *   them defeats pass one, and a space defeats pass two just as well:
 *   `…&<ZWSP>X-Amz-Signature=…` exports a presigned S3 URL — a bearer
 *   credential for a private object — with `metadata.redacted` ABSENT.
 *
 *   `\u0001` inside a value. redact() replaces it with a space on every call,
 *   including both of these, because it is the sentinel it writes internally
 *   and a document must not forge one. So it splits, and when the prefix is
 *   long enough a hit IS recorded — the audit says `redacted` over a partial
 *   job. Deliberate, and the cost is now written down rather than implied.
 *
 * Closing the first two means admitting the invisibles into each rule's class
 * and stripping them from the matched text, rule by rule, with a full-corpus
 * measurement behind it. That is a change to a dozen regexes and it is not
 * this change.
 *
 * Hits merge by MAX, not by sum: the second pass runs over text that already
 * holds markers, and a marker can be re-matched. Max keeps one credential at
 * one hit. It can undercount when the two passes each find a DIFFERENT secret,
 * which is the same direction redact() already documents for itself — an
 * undercount in the audit line, never a miss in the text.
 *
 * The second pass can also RELABEL a marker the first pass wrote, because
 * `?token=[REDACTED:jwt]` is still a match for the URL rule. Measured over
 * 153,754 real documents: 112 relabel, 0 nest, 0 are unstable under a further
 * pass, slowest document 35ms. The relabel costs nothing — the text is
 * redacted either way, and because the hits merge rather than replace, the
 * audit line GAINS the outer rule's name instead of losing the inner one:
 *
 *   ?token=eyJ…    pass 1 {jwt: 1}   pass 2 {sensitive-url-token: 1}
 *                  text   ?token=[REDACTED:url-token]
 *                  hits   {jwt: 1, sensitive-url-token: 1}
 *
 * Stopping the relabel would mean teaching redact() to skip existing markers,
 * which is the kill-switch design rejected in redact.ts: a document's own text
 * could then write `[REDACTED:x]` to shield a secret beside it.
 */
function redactThroughInvisibles(raw: string): { text: string; hits: Record<string, number> } {
  const first = redact(raw);

  // Two normalisations, both branching from the SAME already-redacted text, so
  // each one keeps every marker the first pass produced. They cannot be
  // chained: after either runs there are no invisibles left for the other to
  // see. They fix opposite evasions —
  //   spaced : `Bearer<ZWSP>token`   needs the invisible to BECOME \s
  //   deleted: `pass<SHY>word: pw`   needs it to vanish, since a space is no
  //            more [A-Za-z0-9_] than the soft hyphen was
  const spaced = redact(stripInvisible(first.text));
  const deleted = redact(removeInvisible(first.text));

  const hits: Record<string, number> = { ...first.hits };
  for (const pass of [spaced, deleted]) {
    for (const [rule, n] of Object.entries(pass.hits)) {
      hits[rule] = Math.max(hits[rule] ?? 0, n);
    }
  }

  // Keep whichever variant actually CAUGHT more, counted with the redactor's
  // own per-rule counters.
  //
  // This used to count `[REDACTED:` substrings in the output, and that was
  // riggable by the document. `[REDACTED<ZWSP>:x]` becomes a literal marker in
  // the deleted variant and stays inert in the spaced one, so two of them
  // anywhere in a body swung the vote for free — and a message carrying
  // `Bearer<ZWSP>…` plus two decoys exported the bearer token in PLAINTEXT
  // while `metadata.redacted` still said `{"bearer-token":1}`, because hits are
  // unioned. The audit line claimed a redaction the file did not contain.
  //
  // A hit is only ever incremented when a rule matches, and no decoy matches a
  // rule, so this count is one the document cannot contribute to. Ties go to
  // `spaced`, the gentler mutation: it preserves word boundaries that deletion
  // welds together.
  const caught = (r: { hits: Record<string, number> }): number =>
    Object.values(r.hits).reduce((a, b) => a + b, 0);
  const text = caught(deleted) > caught(spaced) ? deleted.text : spaced.text;

  return { text, hits };
}

export function exportDocument(input: ExportInput): ExportResult {
  const s = sanitize(input.content);
  const r = redactThroughInvisibles(input.content);
  const titleSanitized = sanitize(input.title);
  const titleRedacted = redactThroughInvisibles(input.title);
  const title = titleRedacted.text;

  // One set of hits across every field, so a reader does not have to know
  // which part of the document a flag came from.
  //
  // It can DOUBLE-COUNT. Calendar's renderEvent puts an attachment title in
  // the body as well as in attachments[], so one credential in one title is
  // two hits, and one zero-width character is two in `invisibleStripped`.
  // Nothing consumes these numbers except a human reading the audit line, and
  // the alternative — deduplicating by matched value — would mean holding the
  // values, which is the one thing the audit trail must never do. Over-count,
  // never a miss.
  const hits: Record<string, number> = { ...r.hits };
  for (const [rule, n] of Object.entries(titleRedacted.hits)) {
    hits[rule] = (hits[rule] ?? 0) + n;
  }
  const suspicious = new Set([...s.suspicious, ...titleSanitized.suspicious]);
  let invisibleStripped = s.invisibleStripped + titleSanitized.invisibleStripped;

  // author and participants are raw `From`/`To`/`Cc` header text, so they get
  // the same two passes. One helper, because a field that skips it is exactly
  // how this was missed the first time.
  const scrub = (value: unknown): string => {
    // String(), not a cast: sanitize() throws a TypeError on a non-string, and
    // base.ts catches that by SKIPPING the whole document. A bad attachment
    // title should cost one title, not one meeting.
    const text = typeof value === "string" ? value : String(value ?? "");
    const vs = sanitize(text);
    const vr = redactThroughInvisibles(text);
    for (const [rule, n] of Object.entries(vr.hits)) hits[rule] = (hits[rule] ?? 0) + n;
    for (const flag of vs.suspicious) suspicious.add(flag);
    invisibleStripped += vs.invisibleStripped;
    return vr.text;
  };
  const author = input.author == null ? input.author : scrub(input.author);
  // (value) only -- map passes an index as the second argument, and scrub
  // takes one parameter, so the index is ignored. Spelled out because a
  // helper that quietly grew a second parameter would be a silent bug.
  const participants = input.participants?.map((v) => scrub(v));
  // Attachment titles are chosen by whoever shared the file. Only the title
  // changes; fileId and mimeType are ours.
  const attachments = input.attachments?.map((a) => ({ ...a, title: scrub(a.title) }));

  const metadata: DocumentMetadata = {};
  if (input.trust) metadata.trust = input.trust;
  if (input.workstreams?.length) metadata.workstreams = input.workstreams;
  if (input.peopleMentioned?.length) metadata.peopleMentioned = input.peopleMentioned;
  if (participants?.length) metadata.participants = participants;
  if (attachments?.length) metadata.attachments = attachments;

  if (Object.keys(hits).length > 0) {
    // Audit trail: rule names and counts only, never the matched values.
    console.warn(`[redact] ${input.id}: ${JSON.stringify(hits)}`);
    metadata.redacted = hits;
  }
  if (suspicious.size || invisibleStripped) {
    console.warn(
      `[sanitize] ${input.id}: ${[...suspicious].join(",") || "none"} invisible=${invisibleStripped}`,
    );
    if (suspicious.size) metadata.suspicious = [...suspicious];
    if (invisibleStripped) metadata.invisibleStripped = invisibleStripped;
  }

  const text = r.text;

  const path = documentPath(input.sourceType, input.id);
  // Field ORDER is load-bearing, not cosmetic. `participants` and
  // `peopleMentioned` are unbounded — participants is the union of every
  // From/To/Cc across a Gmail thread — so on a long mailing-list thread they
  // can push everything after them thousands of characters down the block.
  // The reader (`readFrontmatter` in qmd.ts) is bounded, so anything emitted
  // after them is the first thing to be lost. trust/suspicious/redacted are
  // the fields a human uses to decide whether to read a document at all, so
  // they go above the unbounded ones and stay readable no matter how many
  // addresses the thread accumulated.
  //
  // This reorder only helps documents exported AFTER it. An existing corpus is
  // not rewritten — an unchanged document hashes the same and is never
  // re-exported — so every document already on disk keeps the old order, with
  // trust and suspicious below participants. What rescues those is the reader's
  // bound in qmd.ts, not this. Do not treat the reorder as the fix; it is the
  // belt to that braces.
  const frontmatter = frontmatterBlock({
    title,
    sourceType: input.sourceType,
    trust: input.trust,
    suspicious: metadata.suspicious,
    redacted: metadata.redacted,
    invisibleStripped: metadata.invisibleStripped,
    author,
    date: input.date,
    url: input.url,
    workstreams: input.workstreams,
    peopleMentioned: input.peopleMentioned,
    participants,
  });

  // 0700 on the directory: the filenames alone encode Chat space ids, dates
  // and Gmail thread ids, so the listing is metadata even when each file is
  // locked down.
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // chmod the per-source directory too: `mode` applies on CREATE only, so on
  // an install that predates this line data/qmd-store/gmail/ stays 0755. The
  // 0700 on the parent still blocks traversal, which is what makes the
  // README's claim hold -- but that makes the parent load-bearing rather than
  // belt-and-braces, and this is a syscall.
  tighten(dirname(path), 0o700);
  writeFileSync(path, `${frontmatter}${text}\n`, { mode: 0o600 });
  // chmod as well as `mode`, which applies on CREATE only. These are the
  // largest body of corpus text on disk; a file first written by an older
  // version at 0644 would otherwise keep that mode through every re-export.
  // Best-effort, like every other chmod here: a bare chmodSync throws on a
  // path it may not change and loses that document's export over a mode.
  tighten(path);

  return { path, text, title, author, participants, metadata };
}

/** Used by the retention purge before store.update() drops vectors. */
export function removeExportedDocument(sourceType: SourceType, id: string): void {
  rmSync(documentPath(sourceType, id), { force: true });
}
