/** Browser-safe types. No Node built-ins may be imported from this file. */

export const SOURCE_TYPES = [
  "google-drive",
  "gmail",
  "google-chat",
  "google-calendar",
  /** Hand-written notes in data/notes/. Never leaves the machine. */
  "notes",
] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

/** Provenance tier. Gmail and Chat are adversary-writable; this labels that. */
export type TrustTier = "internal" | "external";

export type MemexDocument = {
  id: string;
  source_type: SourceType;
  source_id: string;
  title: string;
  url: string | null;
  author: string | null;
  content_hash: string | null;
  synced_at: string;
  /** The content's own date (email sent, doc modified, event start) — not synced_at. */
  doc_date: string | null;
  metadata: string;
  /** Survives the retention purge. Hand-set, and the one column with no upstream. */
  pinned?: number;
};

export type DocumentMetadata = {
  trust?: TrustTier;
  workstreams?: string[];
  peopleMentioned?: string[];
  participants?: string[];
  /** Calendar attachments: Drive file ids for notes, transcripts, recordings. */
  attachments?: { title: string; fileId: string; mimeType: string }[];
  /** Per-rule redaction hit counts. Counts only — never matched values. */
  redacted?: Record<string, number>;
  /** Injection-shaped patterns found by sanitize(). Advisory, not a verdict. */
  suspicious?: string[];
  invisibleStripped?: number;
  [key: string]: unknown;
};

export type SyncStatus = "idle" | "running" | "error";

export type SyncState = {
  source_type: SourceType;
  status: SyncStatus;
  last_sync_at: string | null;
  last_cursor: string | null;
  documents_count: number;
  chunks_count: number;
  error_message: string | null;
};

export type Person = {
  name: string;
  email?: string;
  role?: string;
  /** Senior leadership, matched from the directory job title. See privacy.executiveTitlePattern. */
  executive?: boolean;
  department?: string;
  reportsTo?: string;
  manages?: string[];
  initiatives?: string[];
  expertise?: string[];
  chatSpaces?: string[];
  recentTopics?: string[];
  qmdQueryHints?: string[];
};

export type SearchHit = {
  path: string;
  title: string;
  score: number;
  snippet: string;
  sourceType?: SourceType;
  date?: string;
  url?: string;
  trust?: TrustTier;
  suspicious?: string[];
};
