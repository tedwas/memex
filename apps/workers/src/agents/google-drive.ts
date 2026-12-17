import {
  getConfig,
  getDB,
  getIdentity,
  trustForAddress,
  type SourceType,
} from "@memex/shared/server";
import type { docs_v1, drive_v3 } from "googleapis";
import { docsClient, driveClient } from "../google.js";
import { SyncAgent, type RawDocument, type SyncOptions } from "./base.js";

/**
 * Drive sync.
 *
 * INCREMENTAL runs use the changes collection: it is what Google recommends,
 * it is the only path that reports deletions and permission changes, and it
 * does not race at the timestamp boundary. Cursor: a Drive pageToken, never a
 * timestamp.
 *
 * The FIRST run cannot use it. changes.list reports only what changed after
 * its start page token was issued, so a fresh token over an untouched Drive
 * yields zero documents — the corpus would start empty and only ever accrue
 * files modified from that moment on. (This is easy to miss until you try
 * it: the first run returned fetched=0, which is how it surfaced.)
 *
 * So run one backfill through files.list, and capture the start page token
 * BEFORE walking it — anything that changes mid-backfill is then replayed by
 * the next incremental run rather than lost in the gap.
 */

const GOOGLE_DOC_MIME = "application/vnd.google-apps.document";

/**
 * Own domain, read once per process.
 *
 * Memoised because it is consulted per DOCUMENT on a full Drive walk and
 * getIdentity() reads config from disk. "" when identity is not configured,
 * which trustForAddress fails closed on.
 */
let ownDomainCache: string | null = null;
function ownDomainOrEmpty(): string {
  if (ownDomainCache === null) {
    try {
      ownDomainCache = getIdentity().domain ?? "";
    } catch {
      ownDomainCache = "";
    }
  }
  return ownDomainCache;
}

function isAllowedMime(mimeType: string | null | undefined): boolean {
  const { includeMimeTypes } = getConfig().drive;
  if (includeMimeTypes.length === 0) return true;
  return !!mimeType && includeMimeTypes.includes(mimeType);
}

/**
 * MIME allowlist for the backfill, expressed in the files.list `q` so nothing
 * else is fetched. `changes.list` has no equivalent `q`, so the incremental
 * path applies `isAllowedMime` per change instead — without it, everything the
 * backfill filtered out came straight back in as soon as the file was touched.
 *
 * This started as a blocklist (folders, images, video, audio) and that was the
 * wrong shape: the junk in a shared drive is unbounded and arbitrary. One pass
 * returned executables, installers, CAB archives, fonts and .DS_Store files —
 * none of which carry text this pipeline can use, since there is no OCR and no
 * PDF text extraction. Naming what we DO want is the only filter that holds.
 */
function mimeAllowClause(): string {
  const { includeMimeTypes } = getConfig().drive;
  if (includeMimeTypes.length === 0) return "";
  return ` and (${includeMimeTypes.map((m) => `mimeType = '${m}'`).join(" or ")})`;
}

let titleExcludes: RegExp[] | undefined;

/**
 * Machine-generated files, dropped by title.
 *
 * Drive's query language cannot express this, so it is a post-fetch filter —
 * it buys corpus quality, not walk speed. The cost of keeping them is rank
 * pollution: ~1,500 near-identical `report-<date>` files all score alike on
 * any query that touches them and crowd out real documents.
 */
function isExcludedTitle(title: string): boolean {
  // Computed once and never invalidated, deliberately: getConfig() caches for
  // the life of the process with no re-stat, so a reload here would hand back
  // the same patterns. Fix a malformed entry and the next command picks it up,
  // because every sync command is a fresh process. The one place that is not
  // true -- the long-lived MCP server -- never runs a Drive sync.
  if (!titleExcludes) {
    // data/config.json is hand-edited, so a malformed pattern is a typo, not
    // an exceptional condition. Compiled bare, one bad entry throws inside the
    // backfill's `keep` filter and takes the whole Drive sync down -- for a
    // filter that only buys corpus quality. Skip the bad one and say so, the
    // way enrich-people.ts already does with executiveTitlePattern.
    titleExcludes = getConfig()
      .drive.excludeTitlePatterns.map((pattern: string) => {
        try {
          return new RegExp(pattern, "i");
        } catch (err) {
          console.warn(
            `[drive] ignoring drive.excludeTitlePatterns entry ${JSON.stringify(pattern)}: ` +
              `${err instanceof Error ? err.message : String(err)}`,
          );
          return null;
        }
      })
      .filter((re): re is RegExp => re !== null);
  }
  return titleExcludes.some((re) => re.test(title));
}

/** Bounded-concurrency map. Serial Docs fetches were the throughput ceiling. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

// `driveId` and lastModifyingUser's email are here for the trust tier, not for
// display. Drive does NOT populate `owners` for items in a shared drive (it is
// documented that way in the API reference), and a shared drive is where most
// of a corporate account's documents live — so deriving trust from `owners`
// alone labelled every one of them external, which is the "marker stops
// meaning anything" failure applied to the largest source.
const FILE_FIELDS =
  "id,name,mimeType,webViewLink,modifiedTime,trashed,driveId,owners(displayName,emailAddress),lastModifyingUser(displayName,emailAddress)";

/**
 * Trust for a Drive file, in the order the signals are actually available.
 *
 * owners        — absent for shared-drive items, present for My Drive.
 * lastModifying — whoever last wrote the text we are about to index. If that
 *                 is an outside collaborator the document really does carry
 *                 their words, so this is a better signal than the container.
 * driveId       — the file is in a shared drive, which is a container inside
 *                 your Workspace. No author signal survived, but the file is
 *                 organisationally internal, so say so rather than marking the
 *                 whole of Drive external.
 * otherwise     — fail closed.
 */
export function driveTrust(
  file: { driveId?: string | null; owners?: { emailAddress?: string | null }[] | null;
          lastModifyingUser?: { emailAddress?: string | null } | null },
  ownDomain: string,
): "internal" | "external" {
  const owner = file.owners?.[0]?.emailAddress;
  if (owner) return trustForAddress(owner, ownDomain);
  const editor = file.lastModifyingUser?.emailAddress;
  if (editor) return trustForAddress(editor, ownDomain);
  if (file.driveId) return "internal";
  return "external";
}

export class GoogleDriveAgent extends SyncAgent {
  readonly sourceType: SourceType = "google-drive";

  /** Files that changes.list reported as removed or trashed this run. */
  private readonly removedFileIds: string[] = [];

  protected override removedSourceIds(): string[] {
    return this.removedFileIds;
  }

  private endToken: string | null = null;

  /**
   * source_id -> stored modifiedTime, so a resumed backfill can skip files it
   * already has WITHOUT paying a Docs API call to hash them.
   *
   * The base class deduplicates on a SHA-256 of the content, which is correct
   * but requires fetching the content first. For Google Docs that is one API
   * call each — the dominant cost of a re-walk. Drive hands us modifiedTime in
   * the listing for free, so an unchanged timestamp is a reliable, zero-cost
   * proxy. It matters on resume: the first backfill died at 60 minutes having
   * written 37,732 documents, and re-fetching all of their text would have
   * burned most of another hour before reaching new ground.
   */
  private knownModified: Map<string, number> | null = null;

  /**
   * Whole seconds since the epoch.
   *
   * Both sides of the comparison below must be truncated, because they do not
   * carry the same precision. Drive returns modifiedTime with milliseconds
   * ("2026-09-04T21:06:32.705Z"), while doc_date has been through toZone(),
   * which builds its output from Intl.DateTimeFormat parts and so stops at
   * whole seconds ("2026-09-04T17:06:32-04:00").
   *
   * Comparing the raw parses therefore failed for any file whose modifiedTime
   * was not exactly on a second boundary — 10,412 of 10,416 exported files,
   * measured. Every re-walk re-fetched the entire corpus it already had,
   * which is precisely the cost this map exists to avoid, and Drive could
   * never finish a backfill: it spent hours re-downloading known files, hit
   * the rate limit before reaching new ground, and restarted from zero
   * because the incremental cursor is only armed after a COMPLETE walk.
   *
   * The cost of truncating is that two edits to one file inside the same
   * second read as unchanged until its next modification. That is a far
   * better trade than re-downloading every document on every run.
   */
  private static seconds(value: string): number {
    return Math.floor(Date.parse(value) / 1000);
  }

  private isUnchanged(file: drive_v3.Schema$File): boolean {
    if (!file.id || !file.modifiedTime) return false;
    this.knownModified ??= new Map(
      (
        getDB()
          .prepare(
            "SELECT source_id, doc_date FROM documents WHERE source_type = 'google-drive' AND doc_date IS NOT NULL",
          )
          .all() as { source_id: string; doc_date: string }[]
      ).map((r) => [r.source_id, GoogleDriveAgent.seconds(r.doc_date)]),
    );
    return this.knownModified.get(file.id) === GoogleDriveAgent.seconds(file.modifiedTime);
  }

  /**
   * The Google clients, behind overridable methods purely so a test can drive
   * the REAL agent against a fake API. Everything interesting in this file —
   * when the start page token is taken, which page's token is emitted, whether
   * a truncated walk arms the end token — lives between these two calls and
   * the end of `fetchDocuments`, and a stand-in class in the test file proves
   * none of it.
   */
  protected drive(): Promise<drive_v3.Drive> {
    return driveClient();
  }

  protected docs(): Promise<docs_v1.Docs> {
    return docsClient();
  }

  protected cursorFromSince(_since: string): string {
    // Drive cursors are opaque page tokens, so --since cannot be translated
    // into one. Returning empty drops into the files.list backfill instead,
    // where --since IS honoured as the modifiedTime floor; the SHA-256 hash
    // check then makes re-fetching anything already stored cheap.
    console.warn(
      "[google-drive] --since is not expressible as a Drive pageToken — " +
        "switching to a files.list walk, which applies it as a modifiedTime floor.",
    );
    return "";
  }

  protected override finalCursor(lastSeen: string | null): string | null {
    return this.endToken ?? lastSeen;
  }

  protected async *fetchDocuments(
    cursor: string | null,
    opts: SyncOptions,
  ): AsyncGenerator<RawDocument> {
    const drive = await this.drive();
    const docs = await this.docs();

    if (!cursor || cursor.length === 0) {
      yield* this.backfill(drive, docs, opts);
      return;
    }

    let pageToken = cursor;
    let examined = 0;
    const removedBy = { removed: 0, absent: 0, trashed: 0 };

    while (pageToken) {
      const page = await this.withRetry("changes.list", () =>
        drive.changes.list({
          pageToken,
          pageSize: 100,
          includeItemsFromAllDrives: true,
          supportsAllDrives: true,
          includeRemoved: true,
          spaces: "drive",
          fields: `nextPageToken,newStartPageToken,changes(changeType,fileId,removed,time,file(${FILE_FIELDS}))`,
        }),
      );

      for (const change of page.data.changes ?? []) {
        // Same rule as the backfill: `--limit` bounds the walk, so every FILE
        // change counts, including removals and filtered-out MIME types.
        // Drive-level changes are decremented back out below — they are not
        // files and bounding the walk by them would make `--limit 100` mean
        // something different on a shared drive.
        examined++;
        const file = change.file;

        // Deletions and permission losses, fed into the retention cascade.
        // This is the cheap 80% of revocation handling: Drive reports it for
        // free, and Gmail and Chat have no equivalent.
        // A shared DRIVE changed, not a file in one. These arrive on the same
        // feed, and the ids downstream are HARD-DELETED — so if Drive ever
        // populates fileId on one of these (undocumented either way, and not
        // something this project can prove without the live API), a shared
        // drive being renamed would delete documents. Asking for changeType
        // costs one field and makes the question answerable instead of
        // assumed.
        if (change.changeType && change.changeType !== "file") {
          examined--;
          continue;
        }

        if (change.removed || !file || file.trashed) {
          if (change.fileId) this.removedFileIds.push(change.fileId);
          // Counted by reason. `!file` means Drive sent a change with no file
          // payload — a real permission loss today, but also what every change
          // would look like if the `fields` mask above ever stopped asking for
          // `file(...)`. A run where absent dominates is the mask, not a mass
          // unshare, and these ids are hard-deleted downstream.
          if (change.removed) removedBy.removed++;
          else if (!file) removedBy.absent++;
          else removedBy.trashed++;
          continue;
        }
        if (!file.id || !file.name) continue;
        if (!isAllowedMime(file.mimeType)) continue;
        if (isExcludedTitle(file.name)) continue;

        const content =
          file.mimeType === GOOGLE_DOC_MIME
            ? await this.fetchDocText(docs, file.id, file.name)
            : this.metadataOnly(file);

        yield {
          sourceId: file.id,
          title: file.name,
          content,
          author:
            file.lastModifyingUser?.displayName ??
            file.owners?.[0]?.displayName ??
            file.owners?.[0]?.emailAddress ??
            null,
          url: file.webViewLink ?? null,
          date: file.modifiedTime ?? change.time ?? null,
          // An externally shared doc carries someone else's text, so the
          // owner's address decides this rather than a literal. It said
          // `trust: "internal"` directly below this comment, which made the
          // comment a description of a bug. Anyone can share a Doc with any
          // address; it lands in "Shared with me" and syncs from there.
          trust: driveTrust(file, ownDomainOrEmpty()),
          // THIS page's token, not the next one. The batch that carries this
          // document may be flushed before the rest of the page is processed
          // (BATCH_SIZE is 50, pageSize 100), and a `--limit` return stops
          // mid-page outright. Committing the next page's token there skipped
          // every unprocessed change on this page, permanently and silently —
          // the one thing docs/ARCHITECTURE.md promises cannot happen.
          // Resuming at the page re-walks it; the content hash makes that cheap.
          cursor: pageToken,
        };
      }

      // The completion check comes FIRST. newStartPageToken means Drive has no
      // more changes, so the walk IS finished and the token is safe to arm —
      // even if `--limit` was also reached on this page. Testing the limit
      // first meant a final page of removals or filtered-out types yielded
      // nothing, tripped `examined >= limit`, and returned without arming the
      // token: `--limit 100` against a 100-change page then re-read that same
      // page on every subsequent run, forever.
      if (page.data.newStartPageToken) {
        this.endToken = page.data.newStartPageToken;
        reportRemovals(removedBy);
        return;
      }

      if (opts.limit && examined >= opts.limit) {
        // Genuinely truncated: there are more pages. Do not advance the end
        // token, or the unwalked remainder is skipped permanently.
        console.log(
          `[google-drive] --limit ${opts.limit} reached after examining ${examined} changes`,
        );
        // Reported on every exit this function CONTROLS, not just the clean
        // one: the removals found so far are cascaded into hard deletes
        // regardless of how the walk ended, and this line is what makes a
        // `fields`-mask regression visible — so it is needed most when the
        // walk ended abnormally.
        //
        // It is not reported when the consumer stops first. This is a
        // generator, and base.run breaks out once it has enough DOCUMENTS,
        // which closes it at a `yield` and skips everything below. The ids
        // are still cascaded — they travel on the result object, not through
        // the generator — so that run deletes correctly and simply says
        // nothing about it.
        reportRemovals(removedBy);
        return;
      }
      pageToken = page.data.nextPageToken ?? "";
    }

    // The third exit. Drive returning neither a nextPageToken nor a
    // newStartPageToken should not happen, but if it does the loop falls out
    // here with removals already queued for the hard-delete cascade — and
    // without this line, the one line that makes a `fields`-mask regression
    // visible is missing on the one run that went strangely.
    reportRemovals(removedBy);
  }

  /**
   * One-time backfill over existing files. The start page token is taken
   * first, so it covers everything from before the walk began.
   */
  private async *backfill(
    drive: drive_v3.Drive,
    docs: docs_v1.Docs,
    opts: SyncOptions,
  ): AsyncGenerator<RawDocument> {
    const startToken = await this.startPageToken(drive);
    console.log("[google-drive] no cursor — backfilling via files.list");

    const floor = this.retentionFloorISO(opts);
    if (!floor) console.log("[google-drive] retention-exempt — backfilling full history");

    let pageToken: string | undefined;
    let examined = 0;
    let skippedByTitle = 0;
    let skippedUnchanged = 0;
    const concurrency = getConfig().drive.docsConcurrency;

    do {
      const page = await this.withRetry("files.list", () =>
        drive.files.list({
          q:
            (floor ? `trashed = false and modifiedTime > '${floor}'` : "trashed = false") +
            mimeAllowClause(),
          pageSize: 100,
          orderBy: "modifiedTime desc",
          includeItemsFromAllDrives: true,
          supportsAllDrives: true,
          corpora: "allDrives",
          spaces: "drive",
          fields: `nextPageToken,files(${FILE_FIELDS})`,
          ...(pageToken ? { pageToken } : {}),
        }),
      );

      const keep = (page.data.files ?? []).filter((f) => {
        // Counted here, BEFORE any skip, because `--limit` bounds the WALK.
        // Counting yields instead meant a re-walk where everything was
        // unchanged filtered every file out before the counter saw it, so
        // the limit never fired and `--limit 50` paginated the whole Drive.
        examined++;
        if (!f.id || !f.name) return false;
        if (isExcludedTitle(f.name)) {
          skippedByTitle++;
          return false;
        }
        // `opts.forceExport` has to be checked HERE and not only in base.ts:
        // this filter runs before the file is fetched, so a file it drops is
        // never hashed and never reaches the export at all. An `EXPORT_VERSION`
        // bump is invisible to it.
        if (!opts.forceExport && this.isUnchanged(f)) {
          skippedUnchanged++;
          return false;
        }
        return true;
      });

      // Resolve the whole page's Docs text in parallel, then yield in order.
      const batch = await mapWithConcurrency(keep, concurrency, (file) =>
        this.toRawDocument(docs, file),
      );

      for (const raw of batch) {
        yield raw;
      }
      // The completion check comes FIRST, exactly as on the incremental walk:
      // no nextPageToken means Drive has no more files, so the backfill IS
      // finished and startToken is safe to arm even if `--limit` landed on
      // this same page.
      //
      // Be straight about how much that buys here, because the incremental
      // walk's version of the same fix is stronger: `base.run` breaks out of
      // the generator the moment it has taken `limit` DOCUMENTS, and that
      // break closes the generator at the `yield` above, before this line. On
      // a backfill every kept file is a yield, so a `--limit` run still ends
      // unarmed in practice. It re-reads rather than skips, which is the right
      // way round, and `schedule` strips `--limit` so nothing on a timer can
      // loop on it. The incremental walk is where this genuinely fixes
      // something: a final page of pure removals yields nothing, base.run
      // never breaks, and control does reach the completion check.
      if (!page.data.nextPageToken) break;

      if (opts.limit && examined >= opts.limit) {
        // Genuinely truncated: there are more pages. Do NOT arm the cursor, or
        // the unfetched remainder is skipped forever. The next run restarts
        // the backfill and the content hash makes the re-fetch cheap.
        console.log(
          `[google-drive] --limit ${opts.limit} reached after examining ${examined} files`,
        );
        return;
      }
      pageToken = page.data.nextPageToken;
    } while (pageToken);

    if (skippedByTitle > 0) {
      console.log(`[google-drive] skipped ${skippedByTitle} machine-generated files by title`);
    }
    if (skippedUnchanged > 0) {
      console.log(`[google-drive] skipped ${skippedUnchanged} unchanged files without refetching`);
    }
    // Backfill completed — hand over to changes.list from here on.
    this.endToken = startToken;
  }

  private async toRawDocument(
    docs: docs_v1.Docs,
    file: drive_v3.Schema$File,
  ): Promise<RawDocument> {
    // Is this type one we can actually get text out of? Only a native Google
    // Doc is. Everything else `isAllowedMime` lets through -- Sheets, Slides,
    // PDFs, Office files -- is indexed on `metadataOnly`: name, type, owner,
    // modified time and link, and no body at all.
    const content =
      file.mimeType === GOOGLE_DOC_MIME
        ? await this.fetchDocText(docs, file.id!, file.name!)
        : this.metadataOnly(file);

    return {
      sourceId: file.id!,
      title: file.name!,
      content,
      author:
        file.lastModifyingUser?.displayName ??
        file.owners?.[0]?.displayName ??
        file.owners?.[0]?.emailAddress ??
        null,
      url: file.webViewLink ?? null,
      date: file.modifiedTime ?? null,
      trust: driveTrust(file, ownDomainOrEmpty()),
      cursor: null,
    };
  }

  private async startPageToken(drive: drive_v3.Drive): Promise<string> {
    const res = await this.withRetry("changes.getStartPageToken", () =>
      drive.changes.getStartPageToken({ supportsAllDrives: true }),
    );
    const token = res.data.startPageToken;
    if (!token) throw new Error("Drive returned no startPageToken");
    return token;
  }

  private async fetchDocText(docs: docs_v1.Docs, fileId: string, name: string): Promise<string> {
    try {
      const res = await this.withRetry("docs.get", () => docs.documents.get({ documentId: fileId }));
      return flattenDoc(res.data);
    } catch (err) {
      // A Doc we cannot read (shortcut, permission change mid-run) is still
      // worth indexing by title rather than dropping.
      console.warn(`[google-drive] ${name}: falling back to metadata — ${String(err)}`);
      return `# ${name}\n\n(document body unavailable)`;
    }
  }

  private metadataOnly(file: drive_v3.Schema$File): string {
    return [
      `# ${file.name}`,
      "",
      `Type: ${file.mimeType ?? "unknown"}`,
      file.owners?.[0]?.emailAddress ? `Owner: ${file.owners[0].emailAddress}` : null,
      file.modifiedTime ? `Modified: ${file.modifiedTime}` : null,
      file.webViewLink ? `Link: ${file.webViewLink}` : null,
    ]
      .filter(Boolean)
      .join("\n");
  }
}

/** Google Docs structural elements -> plain text. */
function flattenDoc(doc: docs_v1.Schema$Document): string {
  const out: string[] = [];

  const readElements = (elements: docs_v1.Schema$StructuralElement[] | undefined): void => {
    for (const element of elements ?? []) {
      if (element.paragraph) {
        const text = (element.paragraph.elements ?? [])
          .map((run) => run.textRun?.content ?? "")
          .join("")
          .replace(/\v/g, "\n");
        const style = element.paragraph.paragraphStyle?.namedStyleType ?? "";
        const heading = /^HEADING_(\d)$/.exec(style);
        out.push(heading ? `${"#".repeat(Number(heading[1]))} ${text.trim()}` : text.trimEnd());
      } else if (element.table) {
        for (const row of element.table.tableRows ?? []) {
          const cells = (row.tableCells ?? []).map((cell) => {
            const buffer: string[] = [];
            for (const child of cell.content ?? []) {
              const text = (child.paragraph?.elements ?? [])
                .map((run) => run.textRun?.content ?? "")
                .join("")
                .trim();
              if (text) buffer.push(text);
            }
            return buffer.join(" ");
          });
          out.push(`| ${cells.join(" | ")} |`);
        }
      } else if (element.tableOfContents) {
        readElements(element.tableOfContents.content);
      }
    }
  };

  readElements(doc.body?.content);
  return `# ${doc.title ?? "Untitled"}\n\n${out.join("\n").replace(/\n{3,}/g, "\n\n").trim()}`;
}

function reportRemovals(by: { removed: number; absent: number; trashed: number }): void {
  const total = by.removed + by.absent + by.trashed;
  if (total === 0) return;
  console.log(
    `[google-drive] ${total} file(s) reported gone — ` +
      `${by.removed} removed, ${by.absent} no longer visible, ${by.trashed} trashed`,
  );
}
