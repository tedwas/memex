import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { SQLITE_DB_PATH, tighten } from "./paths.js";
import { removeExportedDocument } from "./qmd-export.js";
import type { SourceType, SyncState, MemexDocument } from "./types.js";

/**
 * Corpus metadata store.
 *
 * There is deliberately no google_tokens table. This file is opened by both
 * apps and queried directly with the sqlite3 CLI; credentials must not share
 * that blast radius. See credentials.ts (macOS Keychain).
 */

let db: Database.Database | null = null;

/**
 * Best effort: a corpus that opens is worth more than one that refuses to
 * because a mode could not be set (a database on a filesystem with no POSIX
 * modes, or one owned by another user). The directory is the backstop the
 * README names.
 */
export function getDB(): Database.Database {
  if (db) return db;
  mkdirSync(dirname(SQLITE_DB_PATH), { recursive: true });
  db = new Database(SQLITE_DB_PATH);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  // 0600, like every other file this project writes. SQLite creates it with
  // 0666 & ~umask, which is 0644 on a default macOS umask — and "metadata" is
  // a flattering word for what is in here: email subject lines, Drive
  // filenames, Chat space names, authors, meeting participants, and the
  // snippet text in entity_mentions. WAL mode means two sidecars with the
  // same contents and the same default mode, so all three are set. After
  // initSchema, because WAL creates them on first write.
  tighten(SQLITE_DB_PATH);
  tighten(`${SQLITE_DB_PATH}-wal`);
  tighten(`${SQLITE_DB_PATH}-shm`);
  return db;
}

export function closeDB(): void {
  db?.close();
  db = null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT,
  author TEXT,
  content_hash TEXT,
  synced_at TEXT NOT NULL,
  doc_date TEXT,        -- content date (email sent, doc modified, event start)
  metadata TEXT DEFAULT '{}',
  UNIQUE(source_type, source_id)
);

-- Retention keys off when something happened, not when it was fetched.
CREATE INDEX IF NOT EXISTS idx_documents_doc_date ON documents(doc_date);
CREATE INDEX IF NOT EXISTS idx_documents_source_type ON documents(source_type);

CREATE TABLE IF NOT EXISTS sync_state (
  source_type TEXT PRIMARY KEY,
  status TEXT DEFAULT 'idle',
  last_sync_at TEXT,
  last_cursor TEXT,
  documents_count INTEGER DEFAULT 0,
  -- Unused: nothing reads it. It was briefly filled by apportioning one
  -- embed run's chunk total across the sources by document share, which is
  -- not a per-source chunk count at all — an incremental run overwrote every
  -- source with a fraction of the handful of chunks it had just done. A
  -- visible zero is more honest than a confidently wrong number. Kept so an
  -- existing database does not need a migration.
  chunks_count INTEGER DEFAULT 0,
  error_message TEXT
);

-- --- the entity graph ------------------------------------------------------

CREATE TABLE IF NOT EXISTS entity_mentions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  document_id TEXT NOT NULL,
  mention_date TEXT NOT NULL,
  snippet TEXT,
  -- Required. scanEntityMentions() plain-inserts and the post-sync pipeline
  -- runs on a loop; without this, every re-scan appends a duplicate row, the
  -- table grows without bound, and the inflated counts corrupt entity_profiles.
  UNIQUE(entity, document_id, mention_date),
  FOREIGN KEY (document_id) REFERENCES documents(id)
);
CREATE INDEX IF NOT EXISTS idx_entity_mentions_entity ON entity_mentions(entity);
CREATE INDEX IF NOT EXISTS idx_entity_mentions_date ON entity_mentions(mention_date);

CREATE TABLE IF NOT EXISTS unified_meetings (
  meeting_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  start_time TEXT,
  end_time TEXT,
  calendar_event_id TEXT,
  transcript_doc_id TEXT,
  participants TEXT DEFAULT '[]',
  location TEXT,
  notes_url TEXT
);

CREATE TABLE IF NOT EXISTS relationships (
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  object_type TEXT NOT NULL,
  object_id TEXT NOT NULL,
  confidence REAL DEFAULT 1.0,
  last_seen TEXT NOT NULL,
  source_doc_id TEXT,
  PRIMARY KEY (subject_type, subject_id, relation, object_type, object_id)
);

-- The PK covers every lookup that starts from a subject. entity-profiles asks
-- the other way round -- "who works_on this initiative", "who attended this
-- meeting" -- which is not a PK prefix, so it was a full table scan per
-- initiative, over a table that is no longer capped at 1000 meetings.
CREATE INDEX IF NOT EXISTS idx_relationships_object
  ON relationships(relation, object_type, object_id);
-- purge deletes by source_doc_id on every revocation cascade, including the
-- scheduler's 15-minute cycle.
CREATE INDEX IF NOT EXISTS idx_relationships_source_doc
  ON relationships(source_doc_id);

CREATE TABLE IF NOT EXISTS entity_profiles (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  summary_json TEXT NOT NULL DEFAULT '{}',
  last_rebuilt TEXT NOT NULL,
  PRIMARY KEY (entity_type, entity_id)
);

CREATE TABLE IF NOT EXISTS daily_activity (
  date TEXT NOT NULL,
  node_type TEXT NOT NULL,
  node_id TEXT NOT NULL,
  title TEXT NOT NULL,
  start_time TEXT,
  source_type TEXT NOT NULL,
  participants TEXT DEFAULT '[]',
  PRIMARY KEY (date, node_type, node_id)
);
CREATE INDEX IF NOT EXISTS idx_daily_activity_date ON daily_activity(date);

-- Meeting notes referenced by a calendar invite that we cannot read. Usually a
-- meeting on a shared calendar where the notes were never shared with you.
-- Kept so they can be surfaced for an access request; rows are deleted the
-- moment a fetch succeeds, so a granted request resolves itself on next sync.
CREATE TABLE IF NOT EXISTS inaccessible_notes (
  file_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  meeting_title TEXT NOT NULL,
  meeting_date TEXT,
  organizer TEXT,
  last_error TEXT,
  attempts INTEGER NOT NULL DEFAULT 1,
  last_attempt TEXT NOT NULL
);

-- Removals a source has reported but that have not been applied locally yet.
--
-- Drive reports a file being unshared or deleted through changes.list exactly
-- ONCE, from the page token it is asked about, and the walk commits that token
-- as it goes. So the moment a removal is read it is spent: if the delete that
-- should follow never happens, Drive will not offer it again, and the document
-- stays in SQLite, in the exported store and in search results for the rest of
-- the retention window -- forever if it is pinned.
--
-- That made the whole cascade a single in-memory hop with no second chance. A
-- purge that threw -- a transient QMD store failure is the realistic one --
-- lost the ids with one log line and nothing retried. Writing them here before
-- the purge and deleting them only once it returns turns that into a retry on
-- the next run instead of a permanent hole.
CREATE TABLE IF NOT EXISTS pending_removals (
  source_type TEXT NOT NULL,
  source_id   TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (source_type, source_id)
);
`;

/**
 * Additive column migrations. Kept separate from SCHEMA because
 * CREATE TABLE IF NOT EXISTS never alters an existing table.
 */
function migrate(database: Database.Database): void {
  const columns = new Set(
    (database.prepare("PRAGMA table_info(documents)").all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );
  // Some old content matters permanently — contracts, founding docs,
  // architecture decisions. The purge honours this flag.
  if (!columns.has("pinned")) {
    database.exec("ALTER TABLE documents ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
  }
}

export function initSchema(database: Database.Database = getDB()): void {
  database.exec(SCHEMA);
  migrate(database);
}

// --- documents ------------------------------------------------------------

export type DocumentInput = Omit<MemexDocument, "synced_at"> & { synced_at?: string };

const UPSERT_DOCUMENT_SQL = `
INSERT INTO documents (id, source_type, source_id, title, url, author, content_hash, synced_at, doc_date, metadata)
VALUES (@id, @source_type, @source_id, @title, @url, @author, @content_hash, @synced_at, @doc_date, @metadata)
ON CONFLICT(id) DO UPDATE SET
  title = excluded.title,
  url = excluded.url,
  author = excluded.author,
  content_hash = excluded.content_hash,
  synced_at = excluded.synced_at,
  doc_date = excluded.doc_date,
  metadata = excluded.metadata
`;

const FIND_ID_BY_SOURCE_SQL = "SELECT id FROM documents WHERE source_type = ? AND source_id = ?";
const REKEY_DOCUMENT_SQL = "UPDATE documents SET id = ? WHERE id = ?";
const REKEY_MENTIONS_SQL = "UPDATE entity_mentions SET document_id = ? WHERE document_id = ?";
/**
 * Three more tables carry a `documents.id`, and NONE of them declares a
 * foreign key -- so unlike `entity_mentions` they do not error when the id
 * moves out from under them. They orphan silently, which is worse:
 *
 *   relationships.source_doc_id   what `purge` matches a revocation cascade
 *                                 on, so an orphan is an edge the cascade can
 *                                 no longer reach -- a person-to-person link
 *                                 derived from a document that has since been
 *                                 unshared would survive the revocation.
 *   daily_activity.node_id        `upsertDailyActivityBatch` deletes by
 *                                 (node_type, node_id) using the NEW id, so a
 *                                 row under the old one is never cleaned up.
 *                                 "What did I do on Friday" answers twice.
 *   unified_meetings.transcript_doc_id
 *                                 the link from a meeting to its transcript.
 *                                 An orphan just stops resolving.
 *
 * `relationships.subject_id` and `object_id` hold document ids too, for
 * document-derived edges, and are deliberately NOT re-keyed here. They are
 * rebuilt wholesale by `replaceAllRelationships` on the next `post-sync`, so
 * the stale window is normally one pipeline run -- though not always: a run
 * that derives zero edges keeps the existing table rather than emptying it
 * (see `replaceAllRelationships`), and in that state the stale ids survive
 * until a run that derives some. Those two columns also hold
 * PEOPLE ids, which a blanket `WHERE subject_id = ?` could not tell apart. A
 * narrow miss that self-heals beats a broad update that might rewrite the
 * wrong row.
 *
 * Two conflicts are reachable when one document's id lands on another's, and
 * they fail very differently -- an earlier version of this comment described
 * only the loud one and called that the whole story.
 *
 * If BOTH documents already have rows, the `UPDATE documents SET id = ?`
 * raises `UNIQUE constraint failed: documents.id` and the batch rolls back:
 * loud, and the same unrecoverable failure this function exists to prevent,
 * moved one step along.
 *
 * If the document TAKING the id has no row yet, there is no constraint to
 * violate. The re-key vacates the id, the newcomer inserts into it, and the
 * commit succeeds -- so the danger moves to the orphan list, which would
 * otherwise delete the newcomer's markdown. `dropOrphanedExports` re-checks
 * ownership after the commit for exactly this case; see its comment.
 *
 * Neither needs a hash collision, only a derivation change that maps one
 * document onto an id another document already uses -- which is what the
 * `slug === sourceId` guard in `makeDocumentId` did to every source id that
 * needed character substitution.
 */
const REKEY_RELATIONSHIPS_SQL =
  "UPDATE relationships SET source_doc_id = ? WHERE source_doc_id = ?";
const REKEY_ACTIVITY_SQL = "UPDATE daily_activity SET node_id = ? WHERE node_id = ?";
const REKEY_MEETINGS_SQL =
  "UPDATE unified_meetings SET transcript_doc_id = ? WHERE transcript_doc_id = ?";

/**
 * Absorb a change in how `documents.id` is derived, instead of crashing on it.
 *
 * The id is DERIVED from `source_id`, and that derivation has already changed
 * once: `makeDocumentId` grew a hash tail after two notes whose filenames
 * differed only by a character that slugged to `-` silently overwrote each
 * other. It can change again.
 *
 * The problem is that a row's IDENTITY and the upsert's CONFLICT TARGET are
 * different keys. Identity is `UNIQUE(source_type, source_id)`; the upsert
 * resolves on `ON CONFLICT(id)`. So when a derivation change hands an
 * already-synced document a new id, the INSERT collides on the source_id
 * index -- which the `ON CONFLICT(id)` clause does not catch. The constraint
 * failure aborts the entire batch transaction, `flush()` rejects, and the
 * source lands in `error`. Nothing about that is recoverable by retrying: the
 * next run derives the same new id and fails the same way.
 *
 * `pnpm sync:all` after an ordinary `git pull` is enough to trigger it, and
 * `notes` is the worst affected -- the one source `retentionExemptSources`
 * protects precisely because it cannot be re-fetched from Google, and the one
 * whose ids are human filenames rather than opaque API ids.
 *
 * So re-key the existing row rather than colliding with it. `entity_mentions`
 * has a FOREIGN KEY on `documents(id)` and `foreign_keys` is ON, so neither
 * parent nor child can move first without a transient violation;
 * `defer_foreign_keys` holds the check until COMMIT, by which point both
 * sides agree again. SQLite resets it at the end of the transaction, so this
 * does not leak into later writes.
 *
 * The markdown already exported under the old id has to go too, or it keeps
 * answering searches with no row behind it. This function does not unlink it
 * -- it returns the orphans instead, and the caller hands them to
 * `dropOrphanedExports` after the transaction commits. That split is the
 * whole point; `dropOrphanedExports` explains why the ordering matters.
 *
 * MUST be called inside the caller's transaction, before the inserts.
 */
type OrphanedExport = { sourceType: SourceType; oldId: string };

function rekeyStaleIds(database: Database.Database, rows: MemexDocument[]): OrphanedExport[] {
  const find = database.prepare(FIND_ID_BY_SOURCE_SQL);
  const rekeyDoc = database.prepare(REKEY_DOCUMENT_SQL);
  const rekeyMentions = database.prepare(REKEY_MENTIONS_SQL);
  const alsoRekey = [REKEY_RELATIONSHIPS_SQL, REKEY_ACTIVITY_SQL, REKEY_MEETINGS_SQL].map((sql) =>
    database.prepare(sql),
  );
  let deferred = false;
  const orphaned: OrphanedExport[] = [];
  for (const row of rows) {
    const existing = find.get(row.source_type, row.source_id) as { id: string } | undefined;
    if (!existing || existing.id === row.id) continue;
    if (!deferred) {
      database.pragma("defer_foreign_keys = ON");
      deferred = true;
    }
    rekeyDoc.run(row.id, existing.id);
    rekeyMentions.run(row.id, existing.id);
    for (const stmt of alsoRekey) stmt.run(row.id, existing.id);
    orphaned.push({ sourceType: row.source_type, oldId: existing.id });
  }
  return orphaned;
}

/**
 * Unlink the markdown a re-keyed document was exported under. Call this AFTER
 * the transaction commits, never inside it.
 *
 * Why it has to happen at all. QMD indexes the collection DIRECTORY, not
 * SQLite -- `store.update()` walks the files on disk -- so an export with no
 * row behind it is still indexed and still returns the document's whole body
 * from every search. Meanwhile `purge` unlinks by the document's CURRENT id.
 * So once a document has been re-keyed, the file under its old id is out of
 * the purge's reach permanently: when that document is later unshared in
 * Drive or ages past the retention horizon, the row goes, the current export
 * goes, and the stale copy carries on answering searches. Drive reports an
 * unshare exactly once, so nothing ever comes back to it. `pnpm sync reap`
 * would clear it, but that is a separate manual command and a dry run by
 * default -- not something a retention guarantee can rest on.
 *
 * Why it checks first. Freeing an id does not mean nothing wants it. If the
 * same batch carries a document whose newly derived id is exactly the one a
 * re-key just vacated, it inserts into that slot -- no UNIQUE violation,
 * because the previous owner has already moved -- and `base.ts` writes ITS
 * markdown to the path this list is about to delete. Unlinking blindly then
 * destroys a live document's only export, leaving a row with a stored
 * content_hash and no file: `base.ts` skips it as unchanged for ever, QMD
 * stops returning it, and `reap` cannot help because reap deletes files with
 * no row, not rows with no file. So ask the database who owns the id now, and
 * only unlink when the answer is nobody.
 *
 * Why after the commit. Inside the transaction, a rollback would put the row
 * back under its old id with its export already deleted, and nothing would
 * rebuild it: `base.ts` skips a document whose content hash is unchanged, so
 * the export would stay missing until the source itself changed.
 *
 * What that ordering costs. If the process dies between COMMIT and the
 * unlink -- SIGTERM from the scheduler, a sleep, an OOM -- the old export
 * stays on disk for good. The row already carries the new id, so this
 * function never fires for that document again, `purge` unlinks by the
 * current id, and `base.ts` skips it as unchanged. `pnpm sync reap --commit`
 * is the only thing that clears it. That is a smaller window than leaving
 * every re-key to reap, which is why it is the trade we take, but it is not
 * zero and the retention story should not pretend it is.
 */
function dropOrphanedExports(orphaned: readonly OrphanedExport[]): void {
  if (orphaned.length === 0) return;
  const stillOwned = getDB().prepare("SELECT 1 FROM documents WHERE id = ? LIMIT 1");
  // `force` only swallows ENOENT -- a file that is already gone. EACCES,
  // EPERM, EBUSY and EROFS still throw, and by this point the transaction has
  // committed. Letting one of those escape would fail the whole run over a
  // stale file nobody asked about, and the operator would see a permissions
  // error with no hint that the documents and the cursor landed fine. So warn
  // and carry on: the leftover is the same one the crash window above leaves,
  // and `pnpm sync reap --commit` clears both.
  for (const o of orphaned) {
    // Another document took the id. Its export is live; leave it alone.
    if (stillOwned.get(o.oldId) !== undefined) continue;
    try {
      removeExportedDocument(o.sourceType, o.oldId);
    } catch (err) {
      console.warn(
        `[sqlite] could not unlink the stale export for ${o.sourceType}/${o.oldId}: ` +
          `${err instanceof Error ? err.message : String(err)}. ` +
          "It will keep answering searches until `pnpm sync reap --commit` runs.",
      );
    }
  }
}

function toRow(doc: DocumentInput): MemexDocument {
  return {
    ...doc,
    url: doc.url ?? null,
    author: doc.author ?? null,
    content_hash: doc.content_hash ?? null,
    doc_date: doc.doc_date ?? null,
    metadata: doc.metadata ?? "{}",
    synced_at: doc.synced_at ?? new Date().toISOString(),
  };
}

export function upsertDocument(doc: DocumentInput): void {
  // Via the batch path so this gets the same transaction and the same id
  // re-key; a bare statement cannot defer the foreign key check.
  //
  // Nothing in production calls this -- the agents all go through
  // `commitBatchWithCursor` -- so it is the tests that exercise this path.
  // Kept consistent with the batch anyway: a helper that quietly behaved
  // differently from the real write path would make those tests lie.
  upsertDocumentsBatch([doc]);
}

export function upsertDocumentsBatch(docs: DocumentInput[]): number {
  if (docs.length === 0) return 0;
  const stmt = getDB().prepare(UPSERT_DOCUMENT_SQL);
  const database = getDB();
  const run = database.transaction((rows: MemexDocument[]) => {
    const orphaned = rekeyStaleIds(database, rows);
    for (const row of rows) stmt.run(row);
    return orphaned;
  });
  dropOrphanedExports(run(docs.map(toRow)));
  return docs.length;
}

export function getDocumentBySourceId(
  sourceType: SourceType,
  sourceId: string,
): MemexDocument | undefined {
  return getDB()
    .prepare("SELECT * FROM documents WHERE source_type = ? AND source_id = ?")
    .get(sourceType, sourceId) as MemexDocument | undefined;
}

export function getDocumentCount(sourceType?: SourceType): number {
  const row = sourceType
    ? (getDB()
        .prepare("SELECT COUNT(*) AS n FROM documents WHERE source_type = ?")
        .get(sourceType) as { n: number })
    : (getDB().prepare("SELECT COUNT(*) AS n FROM documents").get() as { n: number });
  return row.n;
}

export type DocumentFilter = {
  sources?: SourceType[];
  /** Inclusive `YYYY-MM-DD`, read in the configured corpus timezone. */
  after?: string;
  /** Inclusive `YYYY-MM-DD`. */
  before?: string;
  /** Case-insensitive substring of `author`. */
  author?: string;
  /** Case-insensitive substring of `title`. */
  title?: string;
  /**
   * Substring of an entity_mentions name — the only way to filter Chat by who
   * was talking, since a DM's title is `Direct message (spaces/…)` and its
   * author is often an unresolved `users/<id>`.
   */
  person?: string;
  /**
   * Only documents carrying an injection-shaped `suspicious` flag.
   *
   * The count alone is not actionable: told a 340-document space held three
   * flagged days, a session could not say which, because they sat outside a
   * newest-first page and paging 340 rows to find 3 is not a real option. This
   * makes them addressable in one call.
   */
  flagged?: boolean;
  limit?: number;
  oldestFirst?: boolean;
};

/**
 * Enumerate documents by date — the one thing search cannot do.
 *
 * Search ranks by similarity against a topK cutoff, so it can show that a
 * document exists and never that one does not. Questions about time
 * ("who emailed me on Monday", "when did X last write") need the index read in
 * date order instead, which is what this is.
 *
 * `total` is the count BEFORE the limit is applied, so a caller can say "23
 * that day, 10 shown" rather than presenting a truncated page as the whole
 * story. Rows with a NULL doc_date drop out the moment a date bound is given:
 * there is no honest way to place them in a window.
 */
/**
 * A substring match that treats the caller's string as literal text.
 *
 * `%` and `_` are LIKE wildcards, and the values these filters receive --
 * document ids, exported filenames, email local parts -- contain `_` all the
 * time. Unescaped, `list({ title: "_" })` matched every row and reported
 * "4 of 4 documents" as though that were a real filter. Needs `ESCAPE '\'` on
 * the clause; SQLite has no default escape character.
 */
function likeContains(value: string): string {
  return `%${value.replace(/[\\%_]/g, "\\$&")}%`;
}

export function listDocuments(filter: DocumentFilter = {}): {
  total: number;
  flagged: number;
  documents: MemexDocument[];
} {
  const where: string[] = [];
  const params: Record<string, unknown> = {};

  if (filter.sources?.length) {
    where.push(`source_type IN (${filter.sources.map((_, i) => `:src${i}`).join(", ")})`);
    filter.sources.forEach((source, i) => {
      params[`src${i}`] = source;
    });
  }
  // doc_date holds a full ISO timestamp. Comparing it against the bare date
  // bound keeps idx_documents_doc_date usable; 'T99' sorts above every real
  // time-of-day, which makes `before` inclusive of its whole day.
  if (filter.after) {
    where.push("doc_date >= :after");
    params.after = filter.after;
  }
  if (filter.before) {
    where.push("doc_date <= :before");
    params.before = `${filter.before}T99`;
  }
  if (filter.author) {
    where.push("author LIKE :author ESCAPE '\\'");
    params.author = likeContains(filter.author);
  }
  if (filter.title) {
    where.push("title LIKE :title ESCAPE '\\'");
    params.title = likeContains(filter.title);
  }
  if (filter.flagged) {
    where.push("json_extract(metadata, '$.suspicious') IS NOT NULL");
  }
  if (filter.person) {
    where.push(
      "id IN (SELECT document_id FROM entity_mentions WHERE entity LIKE :person ESCAPE '\\')",
    );
    params.person = likeContains(filter.person);
  }

  const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  // This is interpolated into the SQL below, and a caller other than the MCP
  // tool (which zod-validates `.int()`) can hand us anything. 25.5 reaches
  // SQLite as `LIMIT 25.5` and throws; so does NaN, which survives both the
  // clamp and Math.trunc, because every comparison against NaN is false.
  // `== null` catches undefined AND null. `Number(null)` is 0, which is
  // finite and clamps to 1 -- so an explicit null, which every caller means
  // as "unset", would have returned a single row instead of the default 25.
  const asked = filter.limit == null ? 25 : Number(filter.limit);
  const limit = Number.isFinite(asked) ? Math.trunc(Math.min(Math.max(asked, 1), 200)) : 25;
  const order = filter.oldestFirst ? "ASC" : "DESC";

  const { n } = getDB()
    .prepare(`SELECT COUNT(*) AS n FROM documents ${clause}`)
    .get(params) as { n: number };

  // Injection-flagged documents across the WHOLE filter, not just the rows
  // returned. Counting only what is shown lets a sampled read conclude a space
  // is clean when it is not: asked what a 340-document Chat space contained, a
  // session read the most recent 25, saw no flags among them, and reported
  // "no results carried a suspicious flag" — true of its sample, false of the
  // space, which held three. The row limit must not decide whether a warning
  // is seen.
  const flaggedClause = where.length > 0 ? `${clause} AND` : "WHERE";
  const { f } = getDB()
    .prepare(
      `SELECT COUNT(*) AS f FROM documents ${flaggedClause} json_extract(metadata, '$.suspicious') IS NOT NULL`,
    )
    .get(params) as { f: number };

  const documents = getDB()
    .prepare(
      `SELECT * FROM documents ${clause} ORDER BY doc_date ${order} NULLS LAST LIMIT ${limit}`,
    )
    .all(params) as MemexDocument[];

  return { total: n, flagged: f, documents };
}

export function getDocumentCountsBySource(): Record<string, number> {
  const rows = getDB()
    .prepare("SELECT source_type, COUNT(*) AS n FROM documents GROUP BY source_type")
    .all() as { source_type: string; n: number }[];
  return Object.fromEntries(rows.map((r) => [r.source_type, r.n]));
}

// --- pending_removals -----------------------------------------------------

/**
 * Record removals a source reported, before anything tries to apply them.
 *
 * Call this BEFORE the purge, not after. The point is to survive a purge that
 * throws, and ids written after a successful purge would protect nothing.
 *
 * Idempotent: a removal re-read across a retry, or reported twice in one run,
 * collapses onto the same primary key rather than queueing twice.
 */
export function recordPendingRemovals(sourceType: SourceType, ids: readonly string[]): void {
  if (ids.length === 0) return;
  const now = new Date().toISOString();
  const insert = getDB().prepare(
    "INSERT OR IGNORE INTO pending_removals (source_type, source_id, recorded_at) VALUES (?, ?, ?)",
  );
  const all = getDB().transaction((rows: readonly string[]) => {
    for (const id of rows) insert.run(sourceType, id, now);
  });
  all(ids);
}

/** Every removal recorded for this source and not yet applied. */
export function pendingRemovals(sourceType: SourceType): string[] {
  return (
    getDB()
      .prepare(
        "SELECT source_id FROM pending_removals WHERE source_type = ? ORDER BY recorded_at, source_id",
      )
      .all(sourceType) as { source_id: string }[]
  ).map((r) => r.source_id);
}

/**
 * Drop removals that have been applied.
 *
 * Only ever called after the purge returns. An id whose document was already
 * gone still counts as applied -- the outcome it wanted is the outcome there
 * is -- otherwise it would be retried on every run forever.
 */
export function clearPendingRemovals(sourceType: SourceType, ids: readonly string[]): void {
  if (ids.length === 0) return;
  const del = getDB().prepare(
    "DELETE FROM pending_removals WHERE source_type = ? AND source_id = ?",
  );
  const all = getDB().transaction((rows: readonly string[]) => {
    for (const id of rows) del.run(sourceType, id);
  });
  all(ids);
}

/** For `status`: how many removals are read but not yet applied, per source. */
export function pendingRemovalCounts(): Record<string, number> {
  const rows = getDB()
    .prepare("SELECT source_type, COUNT(*) AS n FROM pending_removals GROUP BY source_type")
    .all() as { source_type: string; n: number }[];
  return Object.fromEntries(rows.map((r) => [r.source_type, r.n]));
}

// --- sync_state -----------------------------------------------------------

export function getSyncState(sourceType: SourceType): SyncState | undefined {
  return getDB()
    .prepare("SELECT * FROM sync_state WHERE source_type = ?")
    .get(sourceType) as SyncState | undefined;
}

export function getAllSyncState(): SyncState[] {
  return getDB().prepare("SELECT * FROM sync_state ORDER BY source_type").all() as SyncState[];
}

export type SyncStateUpdate = Partial<Omit<SyncState, "source_type">>;

const UPDATE_SYNC_STATE_SQL = `
INSERT INTO sync_state (source_type, status, last_sync_at, last_cursor, documents_count, chunks_count, error_message)
VALUES (@source_type, @status, @last_sync_at, @last_cursor, @documents_count, @chunks_count, @error_message)
ON CONFLICT(source_type) DO UPDATE SET
  status          = COALESCE(excluded.status,          sync_state.status),
  last_sync_at    = COALESCE(excluded.last_sync_at,    sync_state.last_sync_at),
  last_cursor     = COALESCE(excluded.last_cursor,     sync_state.last_cursor),
  documents_count = COALESCE(excluded.documents_count, sync_state.documents_count),
  chunks_count    = COALESCE(excluded.chunks_count,    sync_state.chunks_count),
  error_message   = excluded.error_message
`;

export function updateSyncState(sourceType: SourceType, patch: SyncStateUpdate): void {
  getDB().prepare(UPDATE_SYNC_STATE_SQL).run({
    source_type: sourceType,
    status: patch.status ?? null,
    last_sync_at: patch.last_sync_at ?? null,
    last_cursor: patch.last_cursor ?? null,
    documents_count: patch.documents_count ?? null,
    chunks_count: patch.chunks_count ?? null,
    // Not COALESCEd: clearing the error on a successful run must be possible.
    error_message: patch.error_message ?? null,
  });
}

/**
 * Clear a source's cursor so the next run starts from a full backfill.
 *
 * `updateSyncState` cannot do this: `last_cursor` is COALESCEd so that a
 * partial patch (a status change, say) does not wipe a live cursor, which
 * means passing null there is a no-op. That is the right default and the
 * wrong behaviour for recovery, so clearing gets its own function — you
 * cannot reach it by accident, and `coversStored` refusing to move a cursor
 * now has a supported way out.
 *
 * Returns the cursor it cleared, or null when there was nothing to clear.
 *
 * The VALUE and not just a boolean, because what counts as "a position" is the
 * agent's own rule (`isEmptyCursor` — Calendar's empty cursor is the string
 * "{}", not ""), and this module cannot see it. Rather than duplicate that rule
 * here and have the two drift, hand the caller what was actually there and let
 * it say so: `cleared (was "{}")` tells the truth either way.
 */
export function clearSyncCursor(sourceType: SourceType): string | null {
  const db = getDB();
  // `info.changes` counts rows MATCHED, not values changed, so it would report
  // success for a row whose cursor was already NULL. Read first.
  const had = (
    db.prepare("SELECT last_cursor FROM sync_state WHERE source_type = ?").get(sourceType) as
      | { last_cursor: string | null }
      | undefined
  )?.last_cursor;
  // status too. A source wedged at "running" after a crash is the state
  // docs/RESTORE.md documents, and clearing the cursor without clearing the
  // status left the one recovery command unable to perform the recovery.
  db.prepare(
    "UPDATE sync_state SET last_cursor = NULL, status = 'idle', error_message = NULL" +
      " WHERE source_type = ?",
  ).run(sourceType);
  // `""` is returned as `""`, not folded into null: NULL really was written
  // over it, and saying "had no cursor to clear" would deny a change that
  // happened. null here means "no row, or already NULL".
  return had ?? null;
}

/**
 * Commit a document batch and its cursor in ONE transaction.
 *
 * If the cursor lands without the documents, that window of data is skipped
 * permanently on the next run and never recovered. Both or neither.
 */
export function commitBatchWithCursor(
  sourceType: SourceType,
  docs: DocumentInput[],
  cursor: string | null,
  /**
   * False for an agent that files documents under another agent's source. It
   * still needs its documents committed, but it must not touch that source's
   * status or last_sync_at — writing "running" here while the terminal
   * "idle" write was skipped left the source stuck as perpetually running.
   */
  ownsSyncState = true,
): void {
  const database = getDB();
  const insert = database.prepare(UPSERT_DOCUMENT_SQL);
  const setState = database.prepare(UPDATE_SYNC_STATE_SQL);

  const txn = database.transaction((rows: MemexDocument[], nextCursor: string | null) => {
    const orphaned = rekeyStaleIds(database, rows);
    for (const row of rows) insert.run(row);
    // An `if` rather than the early return this used to be: the orphan list
    // has to come back out on BOTH paths, and an agent filing documents under
    // another source's name (ownsSyncState false) re-keys exactly like any
    // other.
    if (ownsSyncState) {
      setState.run({
        source_type: sourceType,
        status: "running",
        last_sync_at: new Date().toISOString(),
        last_cursor: nextCursor,
        documents_count: null,
        chunks_count: null,
        error_message: null,
      });
    }
    return orphaned;
  });

  // Outside the transaction: see dropOrphanedExports.
  dropOrphanedExports(txn(docs.map(toRow), cursor));
}

// --- entity_mentions --------------------------------------------------------

export type EntityMention = {
  entity: string;
  entity_type: string;
  document_id: string;
  mention_date: string;
  snippet: string | null;
};

/**
 * ON CONFLICT DO NOTHING deduplicates WITHIN one batch, and nothing more.
 *
 * It used to say this clause was what made the post-sync pipeline idempotent.
 * That stopped being true when `insertEntityMentionsBatch` started deleting
 * every scanned document's rows before re-inserting -- that DELETE is what
 * makes a second pass over the same corpus converge, and it is also the only
 * thing that can retire a mention whose text no longer mentions anything.
 * The clause still earns its keep because one batch can carry the same entity
 * twice for one document, from two spellings in the registry.
 *
 * Worth keeping straight, because the two mechanisms fail differently: lose
 * the conflict clause and a single pass throws on a duplicate; lose the
 * DELETE and nothing throws at all, the stale mention simply never goes away.
 */
const INSERT_MENTION_SQL = `
INSERT INTO entity_mentions (entity, entity_type, document_id, mention_date, snippet)
VALUES (@entity, @entity_type, @document_id, @mention_date, @snippet)
ON CONFLICT(entity, document_id, mention_date) DO NOTHING
`;

/**
 * Clear a document's mentions before re-inserting them.
 *
 * ON CONFLICT DO NOTHING only makes the pass idempotent while the conflict key
 * is stable, and `mention_date` is NOT: it comes from `doc_date`, which for
 * Drive is modifiedTime and for Calendar is the event start. Both move when a
 * document is edited or an event is rescheduled, so every edit appended a
 * fresh row for the same (entity, document) pair and `mentionCount` in
 * entity_profiles counted edits rather than mentions — a single document
 * naming one client once read as three after two edits.
 *
 * Keyed on document_id alone, so it is correct however the date moved.
 */
const DELETE_MENTIONS_FOR_DOCS_SQL = "DELETE FROM entity_mentions WHERE document_id IN ";

/**
 * Replace the mentions for a set of documents.
 *
 * `scannedDocumentIds` is every document the caller LOOKED AT, which is not
 * the same as every document that matched. Deleting only for documents present
 * in `mentions` made this pass additive-plus-partial: rename a client in
 * data/entities.json (`Acme` -> `Acme Corp`) and re-run `pnpm sync post-sync`,
 * and every document that mentioned `Acme` and nothing else kept its stale
 * rows for ever. `buildRelationships` then emitted `mentioned_in` edges for an
 * entity no longer in the registry, and `list person:"Acme"` went on answering
 * with it. The early return on an empty batch made it worse: a scan that
 * matched NOTHING -- exactly what a rename produces -- deleted nothing at all.
 *
 * Omit it and the old behaviour applies, which is right for an incremental
 * caller that only knows about the documents it touched.
 */
export function insertEntityMentionsBatch(
  mentions: EntityMention[],
  scannedDocumentIds?: readonly string[],
): number {
  if (mentions.length === 0 && !scannedDocumentIds?.length) return 0;
  const db = getDB();
  const stmt = db.prepare(INSERT_MENTION_SQL);
  const documentIds = scannedDocumentIds?.length
    ? [...new Set(scannedDocumentIds)]
    : [...new Set(mentions.map((m) => m.document_id))];
  let inserted = 0;
  const run = db.transaction((rows: EntityMention[]) => {
    // Chunked: SQLite caps bound parameters, and a full re-scan passes the
    // whole corpus through here.
    for (let i = 0; i < documentIds.length; i += 500) {
      const chunk = documentIds.slice(i, i + 500);
      db.prepare(`${DELETE_MENTIONS_FOR_DOCS_SQL}(${chunk.map(() => "?").join(",")})`).run(
        ...chunk,
      );
    }
    for (const row of rows) inserted += stmt.run(row).changes;
  });
  run(mentions);
  return inserted;
}

export function getEntityMentions(entity: string, limit = 50): EntityMention[] {
  return getDB()
    .prepare(
      "SELECT entity, entity_type, document_id, mention_date, snippet FROM entity_mentions " +
        "WHERE entity = ? ORDER BY mention_date DESC LIMIT ?",
    )
    .all(entity, limit) as EntityMention[];
}

// --- relationships ----------------------------------------------------------

export type Relationship = {
  subject_type: string;
  subject_id: string;
  relation: string;
  object_type: string;
  object_id: string;
  confidence?: number;
  last_seen: string;
  source_doc_id?: string | null;
};

const UPSERT_RELATIONSHIP_SQL = `
INSERT INTO relationships
  (subject_type, subject_id, relation, object_type, object_id, confidence, last_seen, source_doc_id)
VALUES
  (@subject_type, @subject_id, @relation, @object_type, @object_id, @confidence, @last_seen, @source_doc_id)
ON CONFLICT(subject_type, subject_id, relation, object_type, object_id) DO UPDATE SET
  confidence    = excluded.confidence,
  last_seen     = MAX(excluded.last_seen, relationships.last_seen),
  source_doc_id = COALESCE(excluded.source_doc_id, relationships.source_doc_id)
`;

/**
 * Replace the whole relationships table in one transaction.
 *
 * `relationships` is DERIVED — every row comes from `documents`,
 * `entity_mentions` or `data/people-graph.json`, and `buildRelationships()`
 * recomputes all of them on every post-sync. Upserting on top of the previous
 * run only ever ADDS, and nothing else deletes from this table except
 * `purge`, which matches on `source_doc_id` and so cannot reach an edge
 * derived from the people graph (those carry null).
 *
 * That meant every re-keying left its old rows behind permanently: the three
 * spellings of one attendee that `canonicalParticipant` collapses, the
 * free-text initiative labels that `initiativeSlug` now resolves, and anyone
 * removed from an initiative in the people graph, who kept their `works_on`
 * edge forever. Stale edges are not loud — they surface as a person who still
 * looks like they work on something they left a year ago.
 *
 * A full replace is safe precisely because the table is derived: the worst a
 * bad run can cost is a rebuild. Deleting is NOT safe when the new set is
 * empty, though — that is the shape of an upstream failure, not of a corpus
 * with no relationships in it — so an empty batch leaves a populated table
 * alone and says so.
 */
export function replaceAllRelationships(rows: Relationship[]): number {
  const db = getDB();
  if (rows.length === 0) {
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM relationships").get() as { n: number };
    if (n > 0) {
      console.warn(
        `[relationships] derived 0 edges but the table holds ${n}. Keeping them: ` +
          "an empty derivation is what an upstream failure looks like, not an empty corpus.",
      );
    }
    return 0;
  }
  const stmt = db.prepare(UPSERT_RELATIONSHIP_SQL);
  const run = db.transaction((items: Relationship[]) => {
    db.prepare("DELETE FROM relationships").run();
    for (const row of items) {
      stmt.run({
        ...row,
        confidence: row.confidence ?? 1.0,
        source_doc_id: row.source_doc_id ?? null,
      });
    }
  });
  run(rows);
  return rows.length;
}

export function getRelationships(filter: Partial<Relationship> = {}): Relationship[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  for (const key of ["subject_type", "subject_id", "relation", "object_type", "object_id"] as const) {
    const value = filter[key];
    if (value !== undefined) {
      clauses.push(`${key} = ?`);
      params.push(value);
    }
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  return getDB()
    .prepare(`SELECT * FROM relationships ${where} ORDER BY last_seen DESC`)
    .all(...params) as Relationship[];
}

// --- entity_profiles --------------------------------------------------------

export type EntityProfile = {
  entity_type: string;
  entity_id: string;
  display_name: string;
  summary_json: string;
  last_rebuilt: string;
};

const UPSERT_PROFILE_SQL = `
INSERT INTO entity_profiles (entity_type, entity_id, display_name, summary_json, last_rebuilt)
VALUES (@entity_type, @entity_id, @display_name, @summary_json, @last_rebuilt)
ON CONFLICT(entity_type, entity_id) DO UPDATE SET
  display_name = excluded.display_name,
  summary_json = excluded.summary_json,
  last_rebuilt = excluded.last_rebuilt
`;

/**
 * Replace every profile in one transaction.
 *
 * This was an upsert-only batch, and nothing anywhere deleted from this table.
 * The rebuild derives the whole set from the tracked entities every run, so
 * take a person out of data/people-graph.json and their profile -- name,
 * email, role, reporting line, and RECENT_MENTIONS worth of snippets quoted
 * out of the corpus -- stayed in memex.db forever. `purge` did not touch it
 * either: it sweeps documents by age and cascades, and nothing cascades here.
 * So the one table holding a per-person dossier was the one table with no way
 * to remove a person from it short of editing SQLite by hand.
 *
 * The empty guard is the same bargain as replaceAllRelationships: an empty
 * derivation is what an upstream failure looks like, not an empty corpus, so
 * refuse rather than wipe. Someone who really means to clear it deletes the
 * rows by hand -- over-retention beats a silent wipe on a failed run.
 */
/**
 * Empty the table outright. The retention purge, and nothing else.
 *
 * replaceAllEntityProfiles' empty guard is right for a post-sync run, where
 * zero derived profiles means an upstream failure. It is wrong after a purge,
 * where the documents those profiles summarise have just been deleted on
 * purpose: `summary_json` holds up to RECENT_MENTIONS literal snippets of
 * corpus text per person, and keeping them is retention that leaves the
 * quotes behind.
 *
 * So purge clears first and rebuilds second, instead of asking the rebuild to
 * do both. If the rebuild then declines -- a broken, absent or empty people
 * graph -- the table simply stays empty until the next good post-sync. That
 * is the right way round: profiles are a pure aggregate over documents and
 * cost one pass to recompute, while the snippets are the only copy of deleted
 * text left anywhere.
 */
export function clearEntityProfiles(): number {
  const db = getDB();
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM entity_profiles").get() as { n: number };
  db.prepare("DELETE FROM entity_profiles").run();
  return n;
}

export function replaceAllEntityProfiles(profiles: EntityProfile[]): number {
  const db = getDB();
  if (profiles.length === 0) {
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM entity_profiles").get() as { n: number };
    if (n > 0) {
      console.warn(
        `[entity-profiles] derived 0 profiles but the table holds ${n}. Keeping them: ` +
          "an empty derivation is what an upstream failure looks like, not an empty corpus.",
      );
    }
    return 0;
  }
  const stmt = db.prepare(UPSERT_PROFILE_SQL);
  const run = db.transaction((rows: EntityProfile[]) => {
    db.prepare("DELETE FROM entity_profiles").run();
    for (const row of rows) stmt.run(row);
  });
  run(profiles);
  return profiles.length;
}

export function getEntityProfile(
  entityType: string,
  entityId: string,
): EntityProfile | undefined {
  return getDB()
    .prepare("SELECT * FROM entity_profiles WHERE entity_type = ? AND entity_id = ?")
    .get(entityType, entityId) as EntityProfile | undefined;
}

export function getEntityProfiles(entityType?: string): EntityProfile[] {
  return entityType
    ? (getDB()
        .prepare("SELECT * FROM entity_profiles WHERE entity_type = ? ORDER BY display_name")
        .all(entityType) as EntityProfile[])
    : (getDB().prepare("SELECT * FROM entity_profiles ORDER BY entity_type, display_name").all() as EntityProfile[]);
}

// --- daily_activity ---------------------------------------------------------

export type DailyActivity = {
  date: string;
  node_type: string;
  node_id: string;
  title: string;
  start_time: string | null;
  source_type: string;
  participants: string;
};

const UPSERT_ACTIVITY_SQL = `
INSERT INTO daily_activity (date, node_type, node_id, title, start_time, source_type, participants)
VALUES (@date, @node_type, @node_id, @title, @start_time, @source_type, @participants)
ON CONFLICT(date, node_type, node_id) DO UPDATE SET
  title        = excluded.title,
  start_time   = excluded.start_time,
  source_type  = excluded.source_type,
  participants = excluded.participants
`;

export function upsertDailyActivityBatch(rows: DailyActivity[]): number {
  if (rows.length === 0) return 0;
  const db = getDB();
  const stmt = db.prepare(UPSERT_ACTIVITY_SQL);
  // Delete by node BEFORE upserting, across every date. The primary key
  // includes `date`, which is derived from the document's own mutable date, so
  // an upsert alone left the row on the OLD date as well as writing the new
  // one. "What did I do on Friday" then answered with a document that belongs
  // to Monday — and since the rebuild window is 30 days, a document edited
  // later than that could never correct itself.
  const nodes = [...new Set(rows.map((r) => `${r.node_type}\u0000${r.node_id}`))].map((k) => {
    const [node_type, node_id] = k.split("\u0000");
    return { node_type: node_type!, node_id: node_id! };
  });
  const del = db.prepare("DELETE FROM daily_activity WHERE node_type = ? AND node_id = ?");
  const run = db.transaction((items: DailyActivity[]) => {
    for (const n of nodes) del.run(n.node_type, n.node_id);
    for (const row of items) stmt.run(row);
  });
  run(rows);
  return rows.length;
}

export function getDailyActivity(from: string, to: string): DailyActivity[] {
  return getDB()
    .prepare("SELECT * FROM daily_activity WHERE date BETWEEN ? AND ? ORDER BY date DESC, start_time")
    .all(from, to) as DailyActivity[];
}

// --- unified_meetings -------------------------------------------------------

export type UnifiedMeeting = {
  meeting_id: string;
  title: string;
  start_time: string | null;
  end_time: string | null;
  calendar_event_id: string | null;
  transcript_doc_id: string | null;
  participants: string;
  location: string | null;
  notes_url: string | null;
};

const UPSERT_MEETING_SQL = `
INSERT INTO unified_meetings
  (meeting_id, title, start_time, end_time, calendar_event_id, transcript_doc_id, participants, location, notes_url)
VALUES
  (@meeting_id, @title, @start_time, @end_time, @calendar_event_id, @transcript_doc_id, @participants, @location, @notes_url)
ON CONFLICT(meeting_id) DO UPDATE SET
  title             = excluded.title,
  start_time        = excluded.start_time,
  end_time          = excluded.end_time,
  calendar_event_id = excluded.calendar_event_id,
  transcript_doc_id = excluded.transcript_doc_id,
  participants      = excluded.participants,
  location          = excluded.location,
  notes_url         = excluded.notes_url
`;

export function upsertUnifiedMeetingsBatch(rows: UnifiedMeeting[]): number {
  if (rows.length === 0) return 0;
  const stmt = getDB().prepare(UPSERT_MEETING_SQL);
  const run = getDB().transaction((items: UnifiedMeeting[]) => {
    for (const row of items) stmt.run(row);
  });
  run(rows);
  return rows.length;
}

/**
 * `limit = null` means every meeting, which is what the relationship pass
 * needs.
 *
 * It used to pass 1000 — a normal calendar passes that in about a year, so on
 * a rebuild from a fresh database no `attended` edge was created for anything
 * older, and the log line looked identical either way. The daily-activity
 * caller is windowed to 30 days, so a cap there was never doing harm; this
 * one was.
 */
export function getUnifiedMeetings(limit: number | null = 100): UnifiedMeeting[] {
  const sql = "SELECT * FROM unified_meetings ORDER BY start_time DESC";
  if (limit === null) return getDB().prepare(sql).all() as UnifiedMeeting[];
  return getDB().prepare(`${sql} LIMIT ?`).all(limit) as UnifiedMeeting[];
}

// --- documents, for the post-sync passes ------------------------------------

export function getAllDocuments(): MemexDocument[] {
  return getDB().prepare("SELECT * FROM documents ORDER BY doc_date DESC").all() as MemexDocument[];
}

/**
 * Documents on or after a day, compared on the LOCAL date prefix.
 *
 * NOT `doc_date >= ?` against a UTC instant. `doc_date` is `toZone()` output
 * carrying an offset ("2026-11-16T16:00:00-05:00"), the caller's horizon was a
 * UTC "...Z" string, and SQLite compares the two as TEXT -- so the comparison
 * ran on clock fields that mean different things. A document whose INSTANT was
 * inside the window but whose local clock read earlier than the horizon's UTC
 * clock was dropped: on America/New_York a ~5-hour band at the trailing edge,
 * on every rebuild. Same bug and the same fix as the age sweep in purge.ts.
 *
 * Takes either a full ISO string or a bare YYYY-MM-DD; only the date prefix is
 * read either way, so pass `toZonedDate(...)` to mean a local day.
 */
/**
 * Every document whose LOCAL day is on or after `day`.
 *
 * `day` is a bare `YYYY-MM-DD` in the one configured timezone, and the
 * comparison has to stay on local days: comparing UTC instants put a
 * late-evening Eastern document on the following day, so the activity window
 * opened and closed in the wrong place for everything after 19:00.
 *
 * The normalisation is on the PARAMETER only, never on the column. The
 * obvious spelling -- `substr(doc_date, 1, 10) >= substr(?, 1, 10)` -- is
 * correct but wraps the column in a function, which makes
 * `idx_documents_doc_date` unusable and turns the 30-day activity rebuild into
 * a full scan of `documents` selecting `*`, on every post-sync. Comparing the
 * bare column against a 10-character prefix gives the same answer and keeps
 * the index: `doc_date` is an ISO-8601 string, so it sorts lexicographically,
 * and any timestamp sharing a date prefix is greater than that prefix alone.
 * NULL `doc_date` is excluded either way.
 */
/**
 * Exported so the test can `EXPLAIN QUERY PLAN` the REAL statement. It asserted
 * the plan of a copy of this SQL pasted into the test, which passed happily
 * while the function itself went back to a full scan -- the assertion was
 * about the test's own string, not about the code.
 */
export const DOCUMENTS_SINCE_SQL = `SELECT * FROM documents
       WHERE doc_date >= ?
       ORDER BY doc_date DESC`;

export function getDocumentsSince(day: string): MemexDocument[] {
  return getDB().prepare(DOCUMENTS_SINCE_SQL).all(day.slice(0, 10)) as MemexDocument[];
}

export function getDocumentsBySource(sourceType: SourceType): MemexDocument[] {
  return getDB()
    .prepare("SELECT * FROM documents WHERE source_type = ? ORDER BY doc_date DESC")
    .all(sourceType) as MemexDocument[];
}

/**
 * The user's own Workspace domain, inferred from the most common sender
 * domain across CALENDAR documents. Avoids an API round-trip in offline
 * tooling.
 *
 * Calendar only, deliberately: an organiser is almost always a colleague,
 * whereas a mailbox is dominated by newsletters and vendors, so widening this
 * to every source makes the most common domain less likely to be your own,
 * not more.
 */
export function getOwnDomain(): string {
  const rows = getDB()
    .prepare(
      "SELECT author FROM documents WHERE author LIKE '%@%' AND source_type = 'google-calendar'",
    )
    .all() as { author: string }[];
  const counts = new Map<string, number>();
  for (const row of rows) {
    const domain = row.author.toLowerCase().replace(/.*<|>.*/g, "").split("@")[1];
    if (domain) counts.set(domain, (counts.get(domain) ?? 0) + 1);
  }
  let best = "";
  let bestCount = 0;
  for (const [domain, count] of counts) {
    if (count > bestCount) { best = domain; bestCount = count; }
  }
  return best;
}

// --- inaccessible meeting notes ---------------------------------------------

export type InaccessibleNote = {
  file_id: string;
  title: string;
  meeting_title: string;
  meeting_date: string | null;
  organizer: string | null;
  last_error: string | null;
  attempts: number;
  last_attempt: string;
};

export function recordInaccessibleNote(
  note: Omit<InaccessibleNote, "attempts" | "last_attempt">,
): void {
  getDB()
    .prepare(
      `INSERT INTO inaccessible_notes
         (file_id, title, meeting_title, meeting_date, organizer, last_error, attempts, last_attempt)
       VALUES (@file_id, @title, @meeting_title, @meeting_date, @organizer, @last_error, 1, @now)
       ON CONFLICT(file_id) DO UPDATE SET
         attempts = inaccessible_notes.attempts + 1,
         last_error = excluded.last_error,
         last_attempt = excluded.last_attempt`,
    )
    .run({ ...note, now: new Date().toISOString() });
}

/** Called when a fetch finally succeeds — a granted request clears itself. */
export function clearInaccessibleNote(fileId: string): void {
  getDB().prepare("DELETE FROM inaccessible_notes WHERE file_id = ?").run(fileId);
}

export function getInaccessibleNotes(): InaccessibleNote[] {
  return getDB()
    .prepare("SELECT * FROM inaccessible_notes ORDER BY meeting_date DESC")
    .all() as InaccessibleNote[];
}

// --- pinned documents -------------------------------------------------------

/**
 * `pinned` is the one column in this database that cannot be re-derived: every
 * other row comes back from Google on the next sync, but a pin is a hand-made
 * judgement that this document must survive retention. So it is exported to
 * data/pinned.txt by the backup job and lives in git with the notes.
 *
 * Keyed on source_type + source_id rather than the local document id, because
 * only the Google-side identity survives a rebuild.
 */
export function getPinnedSourceKeys(): string[] {
  return (
    getDB()
      .prepare(
        "SELECT source_type, source_id FROM documents WHERE pinned = 1 ORDER BY source_type, source_id",
      )
      .all() as Array<{ source_type: string; source_id: string }>
  ).map((row) => `${row.source_type}|${row.source_id}`);
}

/** Re-apply an exported pin list. Returns how many matched a live document. */
export function setPinnedBySourceKeys(keys: string[]): number {
  const database = getDB();
  const update = database.prepare(
    "UPDATE documents SET pinned = 1 WHERE source_type = ? AND source_id = ?",
  );
  const apply = database.transaction((rows: string[]) => {
    let applied = 0;
    for (const row of rows) {
      const separator = row.indexOf("|");
      if (separator === -1) continue;
      const result = update.run(row.slice(0, separator), row.slice(separator + 1));
      applied += result.changes;
    }
    return applied;
  });
  return apply(keys);
}
