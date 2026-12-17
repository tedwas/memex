import {
  clearInaccessibleNote,
  getDB,
  getIdentity,
  recordInaccessibleNote,
  trustForAddress,
  type DocumentMetadata,
  type SourceType,
} from "@memex/shared/server";
import type { docs_v1 } from "googleapis";
import { docsClient, driveClient } from "../google.js";
import { SyncAgent, type RawDocument, type SyncOptions } from "./base.js";

/**
 * Fetch meeting notes and transcripts that the Drive walk cannot see.
 *
 * "Notes by Gemini" documents are owned by whoever organised the meeting, so
 * for meetings you did not organise they live in someone else's Drive and
 * surface only under "Shared with me" — which files.list with
 * corpora=allDrives does not return. The Drive backfill therefore misses
 * exactly the documents most worth having: 716 Docs attachments referenced
 * from calendar events, 518 of them absent from the corpus.
 *
 * Calendar hands us their file ids, so they can be fetched directly by id
 * rather than discovered by listing. This agent does only that: it walks
 * calendar attachments, skips what is already synced, and pulls the rest.
 *
 * Recordings (video/mp4) and chat logs are ignored — no text this pipeline
 * can read, since there is no transcription step.
 */

const FETCHABLE = new Set([
  "application/vnd.google-apps.document",
  "application/vnd.google-apps.presentation",
  "application/vnd.google-apps.spreadsheet",
  "application/pdf",
]);

const CONCURRENCY = 8;

type Wanted = {
  fileId: string;
  title: string;
  mimeType: string;
  meetingTitle: string;
  meetingDate: string | null;
  organizer: string | null;
};

export class MeetingNotesAgent extends SyncAgent {
  // Stored as Drive documents: they ARE Drive files, just ones reached by id
  // instead of by listing, so retention and purge treat them uniformly.
  readonly sourceType: SourceType = "google-drive";

  // It files documents under Drive but it is not the Drive walk, so it must
  // not stamp Drive's last_sync_at or document count. `pnpm sync status`
  // otherwise showed Drive as freshly synced after a run that never touched it.
  protected override readonly ownsSyncState = false;

  /**
   * The stored Drive cursor, unchanged.
   *
   * Both overrides below return this, so the end-of-run commit is a no-op
   * whatever the caller passed. Returning "" instead — which is what
   * `cursorFromSince` used to do — made `pnpm sync meeting-notes --since …`
   * commit an EMPTY Drive cursor, sending the next Drive run back to a full
   * backfill of the whole retention window.
   *
   * `ownsSyncState = false` now blocks that write a second time, in
   * `commitBatchWithCursor`, so neither of these alone is load-bearing. Both
   * stay: this agent files documents under ANOTHER source's type, and the
   * cost of being wrong about which guard is holding is a silent full
   * re-backfill of Drive.
   */
  private storedDriveCursor(): string | null {
    return (
      (
        getDB()
          .prepare("SELECT last_cursor FROM sync_state WHERE source_type = 'google-drive'")
          .get() as { last_cursor: string | null } | undefined
      )?.last_cursor ?? null
    );
  }

  protected cursorFromSince(_since: string): string {
    return this.storedDriveCursor() ?? "";
  }

  protected override finalCursor(_lastSeen: string | null): string | null {
    return this.storedDriveCursor();
  }

  private wanted(): Wanted[] {
    const db = getDB();
    const known = new Set(
      (db.prepare("SELECT source_id FROM documents WHERE source_type = 'google-drive'").all() as {
        source_id: string;
      }[]).map((r) => r.source_id),
    );

    const rows = db
      .prepare(
        "SELECT title, doc_date, author, metadata FROM documents " +
          "WHERE source_type = 'google-calendar' AND metadata LIKE '%attachments%'",
      )
      .all() as { title: string; doc_date: string | null; author: string | null; metadata: string }[];

    const out = new Map<string, Wanted>();
    for (const row of rows) {
      let metadata: DocumentMetadata;
      try {
        metadata = JSON.parse(row.metadata) as DocumentMetadata;
      } catch {
        continue;
      }
      for (const attachment of metadata.attachments ?? []) {
        if (!FETCHABLE.has(attachment.mimeType)) continue;
        if (known.has(attachment.fileId) || out.has(attachment.fileId)) continue;
        out.set(attachment.fileId, {
          fileId: attachment.fileId,
          title: attachment.title,
          mimeType: attachment.mimeType,
          meetingTitle: row.title,
          meetingDate: row.doc_date,
          organizer: row.author,
        });
      }
    }
    return [...out.values()];
  }

  protected async *fetchDocuments(
    _cursor: string | null,
    opts: SyncOptions,
  ): AsyncGenerator<RawDocument> {
    const wanted = this.wanted();
    if (wanted.length === 0) {
      console.log("[meeting-notes] every linked note is already in the corpus");
      return;
    }
    console.log(`[meeting-notes] ${wanted.length} linked notes not yet synced`);

    const docs = await docsClient();
    const drive = await driveClient();
    const batchSize = CONCURRENCY;
    let emitted = 0;
    let unreadable = 0;

    for (let i = 0; i < wanted.length; i += batchSize) {
      const batch = wanted.slice(i, i + batchSize);
      const fetched = await Promise.all(
        batch.map(async (item): Promise<RawDocument | null> => {
          try {
            const meta = await this.withRetry("files.get", () =>
              drive.files.get({
                fileId: item.fileId,
                supportsAllDrives: true,
                fields: "id,name,webViewLink,modifiedTime,owners(displayName,emailAddress)",
              }),
            );

            let content: string;
            if (item.mimeType === "application/vnd.google-apps.document") {
              const doc = await this.withRetry("docs.get", () =>
                docs.documents.get({ documentId: item.fileId }),
              );
              content = flattenDoc(doc.data, item);
            } else {
              content = [
                `# ${item.title}`,
                "",
                `Meeting: ${item.meetingTitle}`,
                `Type: ${item.mimeType}`,
                meta.data.webViewLink ? `Link: ${meta.data.webViewLink}` : null,
              ]
                .filter(Boolean)
                .join("\n");
            }

            clearInaccessibleNote(item.fileId);
            return {
              sourceId: item.fileId,
              title: meta.data.name ?? item.title,
              content,
              author:
                meta.data.owners?.[0]?.displayName ?? meta.data.owners?.[0]?.emailAddress ?? null,
              url: meta.data.webViewLink ?? `https://drive.google.com/open?id=${item.fileId}`,
              // The meeting's date, not the file's — a transcript belongs to
              // when the meeting happened, which is also what retention should
              // key off.
              date: item.meetingDate ?? meta.data.modifiedTime ?? null,
              // This agent exists specifically to fetch documents owned by
              // OTHER PEOPLE, so a hardcoded "internal" was least defensible
              // here of the three places it appeared.
              trust: trustForAddress(meta.data.owners?.[0]?.emailAddress, ownDomainOrEmpty()),
              cursor: null,
            };
          } catch (err) {
            // Expected for meetings on shared calendars where the notes were
            // never shared with you. Recorded rather than swallowed, so you can
            // request access; the row clears itself once a fetch succeeds.
            unreadable++;
            recordInaccessibleNote({
              file_id: item.fileId,
              title: item.title,
              meeting_title: item.meetingTitle,
              meeting_date: item.meetingDate,
              organizer: item.organizer,
              last_error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
            });
            return null;
          }
        }),
      );

      for (const raw of fetched) {
        if (!raw) continue;
        yield raw;
        emitted++;
        if (opts.limit && emitted >= opts.limit) return;
      }
    }

    if (unreadable > 0) {
      console.log(
        `[meeting-notes] ${unreadable} notes not accessible — run \`pnpm sync access-requests\` ` +
          "to list them. They stay queued and are picked up automatically once access is granted.",
      );
    }
  }
}

/** Own domain, read once per process; "" fails closed in trustForAddress. */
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

function flattenDoc(doc: docs_v1.Schema$Document, item: Wanted): string {
  const lines: string[] = [];
  for (const element of doc.body?.content ?? []) {
    const text = (element.paragraph?.elements ?? [])
      .map((run) => run.textRun?.content ?? "")
      .join("")
      .replace(/\v/g, "\n");
    if (text.trim()) lines.push(text.trimEnd());
  }
  return [
    `# ${doc.title ?? item.title}`,
    "",
    `Meeting: ${item.meetingTitle}`,
    item.meetingDate ? `Date: ${item.meetingDate}` : null,
    "",
    lines.join("\n").replace(/\n{3,}/g, "\n\n").trim(),
  ]
    .filter((line) => line !== null)
    .join("\n");
}
