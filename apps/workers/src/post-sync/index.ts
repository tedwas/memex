import { rebuildDailyActivity } from "./daily-activity.js";
import { rebuildEntityProfiles } from "./entity-profiles.js";
import { scanEntityMentions } from "./entity-mentions.js";
import { unifyMeetings } from "./meeting-unifier.js";
import { buildRelationships } from "./relationships.js";

/**
 * Post-sync pipeline.
 *
 * The order below is a dependency order, not a reading order, and getting it
 * wrong fails quietly rather than loudly:
 *
 *   1. scanEntityMentions   populates entity_mentions
 *   2. unifyMeetings        must precede relationships and daily-activity,
 *                           both of which read unified_meetings. Running it
 *                           last instead means the first pass builds
 *                           relationships from an empty meetings table and
 *                           only the second pass is correct.
 *   3. buildRelationships   reads entity_mentions + unified_meetings
 *   4. rebuildEntityProfiles reads both of the above
 *   5. rebuildDailyActivity reads documents + unified_meetings
 *
 * Every pass is idempotent in CONTENT: re-running over an unchanged corpus
 * must not change a single column anyone reads. It is NOT idempotent in row
 * IDENTITY, and the difference matters because `pnpm sync schedule` runs this
 * every 15 minutes.
 *
 * `entity_mentions` is the exception, and the only table here with an
 * `INTEGER PRIMARY KEY AUTOINCREMENT`. `scanEntityMentions` is a full
 * re-scan, so `insertEntityMentionsBatch` DELETEs every scanned document's
 * rows and writes them again -- that is what lets a renamed entity drop its
 * stale rows. AUTOINCREMENT never reuses a value, so `entity_mentions.id`
 * climbs by the size of the corpus on every single pass. `inserted=` in the
 * log line equals `matched` every run, not just the first; see the note in
 * entity-mentions.ts.
 *
 * So "diff the dump" still works, but not on a raw dump. Compare the CONTENT
 * columns and ignore the surrogate key:
 *
 *   sqlite3 memex.db \
 *     "SELECT entity, entity_type, document_id, mention_date, snippet
 *        FROM entity_mentions ORDER BY entity, document_id, mention_date;"
 *
 * Run that before and after a second `pnpm sync post-sync` and expect zero
 * difference. The other four passes write tables whose primary keys are
 * derived from the content (`unified_meetings.meeting_id`, and composite keys
 * on relationships, entity_profiles and daily_activity), so a plain dump of
 * those is still expected to differ only in timestamps.
 */
export async function runPostSync(): Promise<void> {
  const started = Date.now();

  scanEntityMentions();
  unifyMeetings();
  buildRelationships();
  rebuildEntityProfiles();
  rebuildDailyActivity();

  console.log(`[post-sync] done in ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

export { rebuildDailyActivity, rebuildEntityProfiles, scanEntityMentions, unifyMeetings, buildRelationships };
