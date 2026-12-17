import {
  getDocumentsSince,
  getUnifiedMeetings,
  toZonedDate,
  upsertDailyActivityBatch,
  type DailyActivity,
  type DocumentMetadata,
  type SourceType,
} from "@memex/shared/server";

/**
 * A per-day index of what happened, for "what did I do on Tuesday" questions.
 *
 * Every date here is a bare YYYY-MM-DD in the ONE configured timezone. That is
 * the whole reason timestamps are normalised on ingest — mixing zones makes
 * this table quietly wrong at every day boundary.
 */

const WINDOW_DAYS = 30;

const NODE_TYPE: Record<SourceType, string> = {
  "google-chat": "chat",
  gmail: "email",
  "google-calendar": "meeting",
  "google-drive": "document",
  notes: "note",
};

export function rebuildDailyActivity(): number {
  // The LOCAL day the window opens on, not a UTC instant -- getDocumentsSince
  // compares date prefixes and daily_activity buckets by local day.
  const from = toZonedDate(new Date(Date.now() - WINDOW_DAYS * 86_400_000));
  const rows: DailyActivity[] = [];

  for (const doc of getDocumentsSince(from)) {
    if (!doc.doc_date) continue;
    let metadata: DocumentMetadata = {};
    try {
      metadata = JSON.parse(doc.metadata) as DocumentMetadata;
    } catch {
      // metadata is advisory here; a bad blob should not drop the row
    }
    const sourceType = doc.source_type as SourceType;
    rows.push({
      date: toZonedDate(doc.doc_date),
      node_type: NODE_TYPE[sourceType] ?? "document",
      node_id: doc.id,
      title: doc.title,
      start_time: doc.doc_date,
      source_type: doc.source_type,
      participants: JSON.stringify(metadata.participants ?? []),
    });
  }

  // Meetings override the raw calendar document: they carry the unified view.
  //
  // Uncapped, like buildRelationships. getUnifiedMeetings is
  // `ORDER BY start_time DESC LIMIT ?`, so a cap of 1000 silently dropped the
  // OLDEST meetings on any corpus with more than that — and "what happened on
  // that day" then came back empty for exactly the days you would need this
  // table to answer for.
  //
  // Note the `from` test below is a JS filter, so it bounds how many rows are
  // PUSHED, not how many are read: this materialises the whole table. That is
  // affordable because unified_meetings holds only ids, times, a title and a
  // participants list -- no bodies -- and buildRelationships already reads it
  // whole. If it ever stops being affordable, push the bound into SQL rather
  // than putting the LIMIT back.
  for (const meeting of getUnifiedMeetings(null)) {
    if (!meeting.start_time) continue;
    // Both sides as a local day, not both sides as an instant. `from` is a
    // bare YYYY-MM-DD and `Date.parse` reads that as UTC midnight, so
    // `Date.parse(start_time) < Date.parse(from)` weighed an instant against a
    // clock reading in a different zone -- the same local-vs-UTC confusion
    // `getDocumentsSince` was changed to avoid, three lines up. West of UTC it
    // admitted the tail of the day BEFORE the window (on America/New_York, the
    // last five hours of it), which is the harmless direction; east of UTC the
    // identical mistake drops the start of the window's first day instead.
    // Either way the row pushed below is keyed on `toZonedDate`, so the filter
    // has to be the same question the key is.
    if (toZonedDate(meeting.start_time) < from) continue;
    rows.push({
      date: toZonedDate(meeting.start_time),
      node_type: "meeting",
      node_id: meeting.meeting_id,
      title: meeting.title,
      start_time: meeting.start_time,
      source_type: "google-calendar",
      participants: meeting.participants,
    });
  }

  const written = upsertDailyActivityBatch(rows);
  console.log(`[daily-activity] ${written} rows across the last ${WINDOW_DAYS} days`);
  return written;
}
