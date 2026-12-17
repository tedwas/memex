import {
  commitBatchWithCursor,
  contentHash,
  exportDocument,
  extractPeopleMentioned,
  getDB,
  makeDocumentId,
  recordPendingRemovals,
  tagWorkstreams,
  ingestFloorISO, retentionYearsFor,
  toZone,
  updateSyncState,
  type DocumentInput,
  type ExportInput,
  type SourceType,
  type TrustTier,
} from "@memex/shared/server";

/** What a subclass yields for each item it fetches. */
export type RawDocument = {
  sourceId: string;
  title: string;
  /** Raw source text. Hashed for change detection, then sanitised + redacted. */
  content: string;
  author?: string | null;
  url?: string | null;
  /** Content's own date, any parseable form. Normalised to the configured zone. */
  date?: Date | string | null;
  trust?: TrustTier;
  participants?: string[];
  /** Calendar only: notes/transcript/recording files linked to the event. */
  attachments?: { title: string; fileId: string; mimeType: string }[];
  /** Cursor value to persist once this document (and its batch) is committed. */
  cursor?: string | null;
};

export type SyncOptions = {
  /** Cap on documents fetched. Not a convenience — the only way to test this. */
  limit?: number;
  /** YYYY-MM-DD floor that overrides the stored cursor. */
  since?: string;
  /**
   * Re-export every document the walk yields, even when its content has not
   * changed. For upgrades: the frontmatter an export writes (`trust`,
   * `suspicious`, and whatever redaction caught) is computed at export time,
   * so a change to any of those rules reaches only documents that get
   * re-exported. Two separate skips stand in the way and BOTH have to be
   * bypassed:
   *
   *   1. this class skips a document whose content hash matches the stored
   *      one, and
   *   2. the Drive agent drops a file from the backfill BEFORE the hash is
   *      ever computed, by comparing Drive's `modifiedTime` against the
   *      stored `doc_date`.
   *
   * Bumping `EXPORT_VERSION` alone changes the hash and so defeats (1), but
   * it never reaches (2) -- the Drive file is gone from the walk before
   * anything hashes it. That is why this is a flag and not a hash trick.
   *
   * Not for routine use: it rewrites every file it touches, and `schedule`
   * strips it for the same reason it strips `since`.
   */
  forceExport?: boolean;
};

export type SyncResult = {
  sourceType: SourceType;
  fetched: number;
  written: number;
  skippedUnchanged: number;
  skippedFailedRedaction: number;
  cursor: string | null;
  /** Source ids the API reported as removed/unshared this run (Drive only). */
  removedSourceIds: string[];
};

/**
 * Source ids an agent had already collected when its run threw.
 *
 * A rejected run returns no `SyncResult`, so without this the removals it had
 * read are unreachable to the caller -- see the comment at the `catch` in
 * `run()` for why that is permanent rather than merely untidy. Carried on the
 * error object because that is the one value a throwing call still hands back.
 *
 * Non-enumerable so it does not change how the error prints or serialises.
 */
const REMOVED_IDS_KEY = "__memexRemovedSourceIds";

export function attachRemovedSourceIds(err: unknown, ids: readonly string[]): void {
  if (ids.length === 0) return;
  if (typeof err !== "object" || err === null) return;
  try {
    Object.defineProperty(err, REMOVED_IDS_KEY, {
      value: [...ids],
      enumerable: false,
      configurable: true,
      writable: true,
    });
  } catch {
    // A frozen or sealed error is not worth failing the run over; the
    // original error still propagates, which is the thing that matters.
  }
}

export function removedSourceIdsFrom(err: unknown): string[] {
  if (typeof err !== "object" || err === null) return [];
  const value = (err as Record<string, unknown>)[REMOVED_IDS_KEY];
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string");
}

const BATCH_SIZE = 50;

export abstract class SyncAgent {
  abstract readonly sourceType: SourceType;

  /**
   * Whether this agent owns `sync_state` for its source type.
   *
   * False for a supplementary agent that files its documents under another
   * agent's source — it must not claim that source's `last_sync_at`, status
   * or document count, or `pnpm sync status` reports a source as freshly
   * synced when its real walk has not run.
   */
  protected readonly ownsSyncState: boolean = true;

  /**
   * Yield raw documents. `cursor` is the stored cursor, already overridden by
   * --since when the caller passed one. Subclasses must respect `limit`.
   */
  protected abstract fetchDocuments(
    cursor: string | null,
    opts: SyncOptions,
  ): AsyncGenerator<RawDocument>;

  /**
   * Cursor to persist when the run finishes cleanly. Drive returns a
   * newStartPageToken and Calendar a nextSyncToken that are only known at the
   * end; those agents override this.
   */
  protected finalCursor(lastSeen: string | null): string | null {
    return lastSeen;
  }

  /**
   * Source ids the API reported as removed or unshared. Only Drive can report
   * this (changes.list gives it for free); the other three have no equivalent,
   * which is the known revocation gap.
   */
  protected removedSourceIds(): string[] {
    return [];
  }

  /**
   * The cursor that was in sync_state when this run started.
   *
   * Not the same as the cursor handed to `fetchDocuments`: `--since` replaces
   * that one. An agent that commits a COMPOSITE cursor needs both — the run
   * cursor to decide what to fetch, and this one so the parts of the stored
   * cursor the run never touched survive the commit.
   */
  protected storedCursor: string | null = null;

  /** Translate --since into this source's cursor format. */
  protected abstract cursorFromSince(since: string): string;

  /**
   * Did a run starting at `runCursor` cover everything the stored cursor had
   * already covered?
   *
   * If not, the run left a HOLE, and committing its cursor seals that hole
   * permanently. `--since` is the way in: it overrides the stored cursor with
   * no regard for direction, so `--since 2026-12-01` against a cursor sitting
   * at 2026-06-01 fetches December onward and then commits December. June to
   * December is now behind the cursor and no ordinary incremental run will
   * ever look there again. No error is raised, because nothing failed.
   *
   * The default needs no ordering and is therefore safe for every source: a
   * run may commit when it started exactly where the cursor already was, or
   * when there was no cursor to undercut. Anything else is a run that began
   * somewhere the stored cursor had not reached, and its end position is not
   * ours to store.
   *
   * That matters most for Drive and Calendar, whose cursors are opaque page
   * and sync tokens. They return "" from `cursorFromSince` and walk a full
   * backfill instead, so a `--since` run looks like a clean completed walk
   * and arms a brand-new token. Committing it discards every change between
   * the old token and now — including the deletions and unshares that
   * `changes.list` reports exactly once. The walk is still worth running;
   * only its end token is unsafe, so the old cursor stays and the next
   * ordinary run replays from there. The content hash makes that cheap.
   *
   * Sources whose cursor can be ORDERED override this to also allow a run
   * that starts EARLIER than the stored position, which covers it by
   * definition.
   */
  protected coversStored(runCursor: string | null, stored: string | null): boolean {
    // `isEmptyCursor`, not `=== ""`: Calendar's "nothing here" is "{}", and a
    // stored "{}" holds no position to undercut. Testing for "" instead would
    // refuse to commit the first real token map a backfill ever produces.
    if (stored === null || this.isEmptyCursor(stored)) return true;
    return runCursor === stored;
  }

  /**
   * Does this cursor carry no position, so that committing it would throw
   * away the stored one?
   *
   * Most sources say that with "". Calendar cannot: its cursor is a JSON map
   * of calendarId -> syncToken, and an empty map serialises to "{}", which
   * slipped straight past an `=== ""` check and wiped every per-calendar sync
   * token on `--since`. Any agent whose empty cursor is not literally ""
   * must override this.
   */
  protected isEmptyCursor(next: string | null): boolean {
    return next === "";
  }

  /**
   * Ingest floor for a backfill with no cursor: --since if given, otherwise
   * this source's retention horizon.
   *
   * Retention is enforced at ingest first — the cheapest way to delete data is
   * never to fetch it. Without this, a cursorless run walks all history and
   * then the purge immediately deletes most of it: a Chat re-export did
   * exactly that, pulling 39,744 documents back to 2018 of which 20,369 were
   * already beyond the horizon, having been fetched, sanitised, redacted,
   * written to disk and queued for embedding first.
   *
   * Returns null only for a genuinely exempt source.
   */
  protected retentionFloorISO(opts: SyncOptions): string | null {
    const { floor, clamped } = ingestFloorISO(this.sourceType, opts.since);
    if (clamped) {
      console.warn(
        `[${this.sourceType}] --since ${opts.since} predates this source's retention ` +
          `horizon (${floor!.slice(0, 10)}); clamped. Anything older would be fetched ` +
          `and then purged on the next run.`,
      );
    }
    return floor;
  }


  // --- retry -------------------------------------------------------------
  //
  // A full backfill WILL hit 429 and 403 rateLimitExceeded. That is normal
  // operation at these volumes, not an error condition. Google's prescribed
  // algorithm: min((2^n) + random_ms, max_backoff).

  protected static readonly MAX_BACKOFF_MS = 64_000;
  protected static readonly MAX_ATTEMPTS = 7;

  /**
   * Ceiling on a single request.
   *
   * Retries only help with requests that FAIL. A request that hangs never
   * rejects, so withRetry never runs, the agent never errors, and sync_state
   * sits at 'running' forever: live socket, zero CPU, no output, no way to
   * tell it apart from slow progress. A Drive backfill died this way twice,
   * the second time 99,604 documents in.
   *
   * Converting the hang into an ETIMEDOUT reject is what makes it visible —
   * isRetryable already treats that code as retryable, so a stalled call now
   * backs off and tries again instead of stopping the run silently.
   *
   * 120s is deliberately generous: a large Google Doc fetch is slow, not
   * hung, and a timeout that fires on healthy traffic is worse than none.
   */
  protected static readonly REQUEST_TIMEOUT_MS = 120_000;

  /**
   * Note: Promise.race abandons the original request rather than cancelling
   * it, so a timed-out call leaves its socket to be cleaned up by the runtime.
   * Bounded by MAX_ATTEMPTS, so at worst a handful per stall — an acceptable
   * price for the run continuing at all.
   */
  private async withTimeout<T>(label: string, fn: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        fn(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error(
              `${label}: no response after ${SyncAgent.REQUEST_TIMEOUT_MS}ms`,
            ) as Error & { code: string };
            err.code = "ETIMEDOUT";
            reject(err);
          }, SyncAgent.REQUEST_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  protected async withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < SyncAgent.MAX_ATTEMPTS; attempt++) {
      try {
        return await this.withTimeout(label, fn);
      } catch (err) {
        lastError = err;
        if (!isRetryable(err) || attempt === SyncAgent.MAX_ATTEMPTS - 1) throw err;
        const backoff = Math.min(2 ** attempt * 1000 + Math.random() * 1000, SyncAgent.MAX_BACKOFF_MS);
        console.warn(
          `[${this.sourceType}] ${label}: ${describeError(err)} — retry ${attempt + 1} in ${Math.round(backoff)}ms`,
        );
        await sleep(backoff);
      }
    }
    throw lastError;
  }

  // --- pipeline ------------------------------------------------------------

  async run(opts: SyncOptions = {}): Promise<SyncResult> {
    const db = getDB();
    const stored = (
      db.prepare("SELECT last_cursor FROM sync_state WHERE source_type = ?").get(this.sourceType) as
        | { last_cursor: string | null }
        | undefined
    )?.last_cursor ?? null;

    this.storedCursor = stored;
    const cursor = opts.since ? this.cursorFromSince(opts.since) : stored;
    if (opts.since) {
      console.log(`[${this.sourceType}] --since ${opts.since} overrides stored cursor`);
    }

    if (this.ownsSyncState) {
      updateSyncState(this.sourceType, { status: "running", error_message: null });
    }

    const result: SyncResult = {
      sourceType: this.sourceType,
      fetched: 0,
      written: 0,
      skippedUnchanged: 0,
      skippedFailedRedaction: 0,
      cursor: stored,
      removedSourceIds: [],
    };

    const hashes = new Map<string, string>(
      (
        db
          .prepare("SELECT source_id, content_hash FROM documents WHERE source_type = ?")
          .all(this.sourceType) as { source_id: string; content_hash: string | null }[]
      ).map((row) => [row.source_id, row.content_hash ?? ""]),
    );

    let batch: DocumentInput[] = [];
    let batchCursor: string | null = cursor;
    let lastSeenCursor: string | null = cursor;

    const coversStored = this.coversStored(cursor, stored);
    if (!coversStored) {
      console.warn(
        `[${this.sourceType}] this run starts after the stored cursor, so it ` +
          `leaves a gap; the cursor will stay where it is and the next ordinary ` +
          `run will re-read from there.`,
      );
    }
    /**
     * A cursor safe to store.
     *
     * `cursorFromSince` returns "" for sources whose cursor cannot express a
     * date (Drive page tokens, Calendar sync tokens) — it means "ignore the
     * stored cursor and do a backfill for this run". It must never be
     * COMMITTED. A truncated run (`--since` plus `--limit`) never arms the
     * end-of-run token, so "" reached the commit and overwrote a live page
     * token: the next ordinary run silently did a full backfill instead of an
     * incremental one, and every deletion the incremental walk would have
     * reported in between was gone with no error.
     *
     * What counts as empty is the agent's to say (`isEmptyCursor`), because
     * Calendar's empty cursor is "{}" rather than "".
     *
     * The second rule is `coversStored` just above: a run that starts after
     * the stored cursor would leave a gap, so it keeps `stored` too.
     */
    const committable = (next: string | null): string | null => {
      if (this.isEmptyCursor(next)) return stored;
      return coversStored ? next : stored;
    };

    // Removal ids are read from the API long before a run ends, but they are
    // only DURABLE once something writes them to SQLite -- and until this
    // existed, nothing did until `cascadeRemovals` ran after the agent
    // returned. The cursor, meanwhile, is committed mid-walk by `flush()`
    // every BATCH_SIZE documents. A hard kill in that gap -- SIGKILL, power
    // loss, OOM, `launchctl bootout` mid-run -- leaves the cursor past a page
    // whose removals existed only in this process's memory, and
    // `changes.list` offers each removal exactly ONCE. The unshared document
    // then stays in SQLite, in the export and in search results for the rest
    // of the retention window, with nothing recording that access was revoked.
    //
    // The exception path is already covered (`attachRemovedSourceIds` in the
    // catch below, written for a measured case). A kill has no catch to hook,
    // so the ids have to reach disk BEFORE the cursor that would skip them.
    // `recordPendingRemovals` is INSERT OR IGNORE, so a page re-read after a
    // kill costs a duplicate that is dropped, never a loss.
    let removalsPersisted = 0;
    const persistRemovals = () => {
      const ids = this.removedSourceIds();
      if (ids.length === removalsPersisted) return;
      recordPendingRemovals(this.sourceType, ids.slice(removalsPersisted));
      // Only once the write RETURNS, so a throw retries the same ids.
      removalsPersisted = ids.length;
    };

    const flush = () => {
      // Before the early return, not after: the end-of-run path commits a
      // cursor with an EMPTY batch, and it calls flush() on the line above.
      persistRemovals();
      if (batch.length === 0) return;
      // Documents and cursor in ONE transaction. If the cursor lands without
      // the documents, that window is skipped permanently and never recovered.
      commitBatchWithCursor(this.sourceType, batch, committable(batchCursor), this.ownsSyncState);
      result.written += batch.length;
      result.cursor = committable(batchCursor);
      batch = [];
    };

    try {
      for await (const raw of this.fetchDocuments(cursor, opts)) {
        result.fetched++;
        if (raw.cursor !== undefined && raw.cursor !== null) lastSeenCursor = raw.cursor;

        const hash = contentHash(raw.content);
        if (!opts.forceExport && hashes.get(raw.sourceId) === hash) {
          result.skippedUnchanged++;
        } else {
          const doc = this.buildDocument(raw, hash);
          if (!doc) {
            result.skippedFailedRedaction++;
          } else {
            batch.push(doc);
            batchCursor = lastSeenCursor;
            if (batch.length >= BATCH_SIZE) flush();
          }
        }

        // Counts documents fetched, not documents written, and so has to run
        // on the skip paths too. It used to sit after two `continue`s, which
        // meant a re-walk where everything was unchanged never reached it:
        // `--limit 50 --since 2024-01-01` walked the whole source.
        if (opts.limit && result.fetched >= opts.limit) {
          console.log(`[${this.sourceType}] --limit ${opts.limit} reached`);
          // Breaking here CLOSES the generator, so an agent whose walk was
          // actually on its final page never reaches its own completion check
          // and never arms an end token. The result is a `--limit` run that
          // re-reads the same window next time rather than skipping ahead —
          // safe, and the right way round, but it does mean `--limit` never
          // advances a cursor even when the walk happened to finish. That is
          // why `schedule` strips the flag: a capped cycle on a timer would
          // never converge. Known and deliberate, not an oversight.
          break;
        }
      }

      // The end-of-run cursor (Drive's newStartPageToken, Calendar's
      // nextSyncToken) is only known once the generator is exhausted.
      batchCursor = committable(this.finalCursor(lastSeenCursor));
      flush();
      if (batch.length === 0 && batchCursor !== result.cursor) {
        commitBatchWithCursor(this.sourceType, [], batchCursor, this.ownsSyncState);
        result.cursor = batchCursor;
      }

      if (this.ownsSyncState) updateSyncState(this.sourceType, {
        status: "idle",
        last_sync_at: new Date().toISOString(),
        documents_count: (
          db
            .prepare("SELECT COUNT(*) AS n FROM documents WHERE source_type = ?")
            .get(this.sourceType) as { n: number }
        ).n,
        error_message: null,
      });
    } catch (err) {
      // FIRST, before anything that can itself throw. Both calls below are
      // SQLite writes, and the failures that make a sync throw -- disk full,
      // lock contention, IO error -- are exactly the ones that make them
      // throw too. With the attach at the end of this block, a SQLITE_BUSY
      // from `flush()` left the catch by a NEW exception: the ids never
      // attached, the original error was replaced so the operator never
      // learned why the sync actually failed, and `status` stayed on
      // `running` with a null error forever. Measured, not theorised.
      attachRemovedSourceIds(err, this.removedSourceIds());

      // Whatever was flushed stays committed with its own cursor; the failure
      // is recorded so `status` shows it rather than the run looking clean.
      // Neither may replace `err` -- a bookkeeping failure must not bury the
      // reason the run died.
      try {
        flush();
      } catch (flushErr) {
        console.error(`[${this.sourceType}] final flush failed: ${describeError(flushErr)}`);
      }
      if (this.ownsSyncState) {
        try {
          updateSyncState(this.sourceType, { status: "error", error_message: describeError(err) });
        } catch (stateErr) {
          console.error(`[${this.sourceType}] could not record error state: ${describeError(stateErr)}`);
        }
      }
      // Carry the removals out through the error. They are a delete-by-id
      // list and never depended on the walk finishing -- and `flush()` on the
      // line above may already have committed a cursor PAST the page that
      // reported them. Drive offers each removal exactly once, so dropping
      // them here is permanent: a file a colleague unshared stays in SQLite,
      // in the exported store and in search results for the rest of the
      // retention window, or forever if it is pinned.
      //
      // Measured on a scripted Drive API: page 1 carried 30 removals, page 2
      // flushed and advanced the cursor to P2, page 3 threw. The run rejected
      // with the cursor on P2 and all 30 removals lost, because this
      // assignment used to live after the catch and the throw jumped it.
      throw err;
    }

    result.removedSourceIds = this.removedSourceIds();
    if (result.removedSourceIds.length > 0) {
      console.log(
        `[${this.sourceType}] ${result.removedSourceIds.length} documents reported removed/unshared`,
      );
    }
    return result;
  }

  /**
   * Sanitize -> redact -> write markdown -> build the SQLite row.
   *
   * Fails closed: if either pass throws, the document is skipped and logged.
   * There is no path that writes the unredacted original.
   */
  private buildDocument(raw: RawDocument, hash: string): DocumentInput | null {
    const id = makeDocumentId(this.sourceType, raw.sourceId);
    let date: string | null = null;
    if (raw.date) {
      try {
        date = toZone(raw.date);
      } catch {
        console.warn(`[${this.sourceType}] ${id}: unparseable date ${String(raw.date)}`);
      }
    }

    const exportInput: ExportInput = {
      id,
      sourceType: this.sourceType,
      title: raw.title,
      author: raw.author ?? null,
      date,
      url: raw.url ?? null,
      workstreams: tagWorkstreams(raw.title, raw.content),
      peopleMentioned: extractPeopleMentioned(`${raw.title}\n${raw.content}`),
      ...(raw.participants?.length ? { participants: raw.participants } : {}),
      ...(raw.attachments?.length ? { attachments: raw.attachments } : {}),
      ...(raw.trust ? { trust: raw.trust } : {}),
      content: raw.content,
    };

    let exported;
    try {
      exported = exportDocument(exportInput);
    } catch (err) {
      console.error(
        `[${this.sourceType}] ${id}: sanitize/redact/export failed, document SKIPPED — ${describeError(err)}`,
      );
      return null;
    }

    return {
      id,
      source_type: this.sourceType,
      source_id: raw.sourceId,
      // The sanitised + redacted title, not raw.title. A mail subject is
      // attacker-controlled and this row is what search results print.
      title: exported.title,
      url: raw.url ?? null,
      // Same for the author: gmail hands over the raw `From` header, display
      // name included, and `list` filters and prints this column. It used to
      // be raw.author -- the markdown store was scrubbed and the row beside
      // it was not.
      author: exported.author ?? null,
      content_hash: hash,
      synced_at: new Date().toISOString(),
      doc_date: date,
      metadata: JSON.stringify(exported.metadata),
    };
  }
}

// --- helpers ---------------------------------------------------------------

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** HTTP status from a googleapis error, however it is shaped. */
export function errorStatus(err: unknown): number | undefined {
  const e = err as { code?: unknown; status?: unknown; response?: { status?: unknown } };
  for (const candidate of [e?.code, e?.status, e?.response?.status]) {
    if (typeof candidate === "number") return candidate;
    if (typeof candidate === "string" && /^\d+$/.test(candidate)) return Number(candidate);
  }
  return undefined;
}

function isRetryable(err: unknown): boolean {
  const status = errorStatus(err);
  if (status === 429 || (status !== undefined && status >= 500)) return true;
  if (status === 403) {
    // 403 is overloaded: rate limiting is retryable, a missing scope is not.
    //
    // Match on a NORMALISED message. Google reports one condition two ways: a
    // camelCase `reason` ("userRateLimitExceeded") and a spaced, punctuated
    // `message` ("User rate limit exceeded."). describeError() returns the
    // message, so matching the camelCase spelling alone silently failed —
    // Drive's rate limit was treated as permanent and killed the whole
    // backfill on first contact, while Gmail's "Quota exceeded for quota
    // metric ..." matched on "quota" and retried for hours. Same code, and the
    // difference was punctuation. Stripping non-alphanumerics collapses both
    // spellings into one form so neither slips through.
    const message = describeError(err)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
    return (
      message.includes("ratelimitexceeded") ||
      message.includes("userratelimitexceeded") ||
      message.includes("quota")
    );
  }
  const code = (err as { code?: string }).code;
  return code === "ECONNRESET" || code === "ETIMEDOUT" || code === "ENOTFOUND" || code === "EAI_AGAIN";
}
