import {
  configIsBroken,
  getConfig,
  getDB,
  retentionYearsFor,
  floorFromYears,
  toZonedDate,
  getQmdStore,
  QMD_STORE_DIR,
  removeExportedDocument,
  clearEntityProfiles,
  type SourceType,
} from "@memex/shared/server";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { rebuildDailyActivity } from "./post-sync/daily-activity.js";
import { rebuildEntityProfiles } from "./post-sync/entity-profiles.js";

/**
 * Retention purge.
 *
 * Runs WEEKLY, never on the 15-minute timer — it deletes user data
 * irreversibly and does not belong on a frequent schedule.
 *
 * What retention does NOT solve, and the user should know it: this handles
 * AGE, not REVOCATION. A document unshared last week, an email deleted
 * yesterday, or a Chat space they left still sits in the index for up to the
 * full window. That is the more security-relevant case, because it is content
 * they no longer have access to but the corpus still serves. The cheap 80% is
 * Drive, where changes.list reports removals for free; that is wired into the
 * same cascade below. Gmail and Chat revocation remain a gap.
 */

export type PurgeOptions = {
  /** Default TRUE. Deleting requires an explicit --commit. */
  dryRun?: boolean;
  /** File ids Drive reported as removed or trashed this run. */
  removedDriveIds?: string[];
  /** Set false to purge ONLY revoked documents, skipping the age sweep. */
  agedOut?: boolean;
};

export type PurgeResult = {
  /**
   * Revoked Drive documents left in place because they are pinned.
   *
   * Reported as well as printed: the id is spent either way (changes.list
   * offers a removal once), so a caller that wants to do anything about it --
   * warn louder, keep a tally -- has no second chance to notice.
   */
  pinnedRevokedSpared: number;
};

/** Horizon for a source, or for the global default when none is named. */
export function retentionHorizon(sourceType?: string): string | null {
  const years = sourceType ? retentionYearsFor(sourceType) : getConfig().retentionYears;
  if (years === null) return null; // genuinely exempt: no horizon
  // Same arithmetic as the ingest floor in paths.ts. They used to differ —
  // calendar-years here, 365.25-day years there — which left roughly half a
  // day of content that ingest fetched and this immediately deleted.
  return floorFromYears(years).floor;
}

/**
 * Documents per bound statement.
 *
 * SQLite caps host parameters (999 in older builds, 32766 in current ones) and
 * every id here is one parameter. A real purge deletes thousands, so binding
 * them all at once throws before anything is deleted — and it would only ever
 * fire on a genuine purge, never on the empty dry runs used to test it.
 *
 * 300 and not 500, because the unified_meetings delete binds the same chunk
 * TWICE in one statement. 300 keeps the worst case at 600, under the old cap.
 */
const BIND_CHUNK = 300;

type Doomed = { id: string; source_type: string; doc_date: string | null };

export async function purge(opts: PurgeOptions = {}): Promise<PurgeResult> {
  const dryRun = opts.dryRun !== false; // default: dry run
  // `agedOut: false` is the revocation cascade: a delete BY ID, with no age
  // sweep behind it. It shares this function with the sweep but almost none of
  // its reporting -- see the summary block below.
  const revocationOnly = opts.agedOut === false;

  // REFUSE on an unreadable config rather than deleting against defaults the
  // user never chose. A trailing comma in data/config.json makes getConfig()
  // fall back to the built-in 2 years (3 for Drive); if the user had widened
  // retentionYears to 10, the next `--commit` deletes eight years of corpus
  // AND its exported markdown, which is the only local copy of every document
  // body. isNarrowerThanGlobal cannot catch it, because after the fallback
  // nothing looks narrower. Dry runs are still allowed — they delete nothing
  // and seeing the horizons is useful while fixing the file.
  //
  // Gated on agedOut, and that gate is load-bearing. `cascadeRemovals` calls
  // this with `agedOut: false` to delete documents Drive has told us were
  // unshared -- a delete BY ID, which never consults the retention window, so
  // a broken config cannot make it delete the wrong thing. Refusing there lost
  // the revocation permanently: the agent commits the new changes.list page
  // token in its own transaction, and `changes.list` reports a removal exactly
  // once, so the throw left a document the user no longer has access to sitting
  // in the corpus, searchable, for the rest of the window. Under `schedule` the
  // throw is swallowed into a log nobody reads.
  if (opts.agedOut !== false && configIsBroken() && !dryRun) {
    throw new Error(
      "refusing to purge: data/config.json exists but is not valid JSON, so the retention " +
        "window is unknown.\n" +
        "Purging now would delete against the built-in defaults (2 years, 3 for Drive) " +
        "rather than your settings.\n" +
        "Fix the JSON — or delete the file to accept the defaults deliberately — then re-run.",
    );
  }

  const db = getDB();
  const { retentionYears, retentionYearsBySource } = getConfig();

  // Per source, because Drive keeps a wider window than mail and chat. One
  // global horizon would either over-delete Drive or under-delete everything else.
  const aged: Doomed[] = [];
  const horizons = new Map<string, string>();
  const narrowed: string[] = [];
  if (opts.agedOut !== false) {
    const sources = (
      db.prepare("SELECT DISTINCT source_type FROM documents").all() as { source_type: string }[]
    ).map((r) => r.source_type);

    for (const source of sources) {
      const horizon = retentionHorizon(source);
      if (horizon === null) continue; // exempt
      if (isNarrowerThanGlobal(source)) narrowed.push(source);
      horizons.set(source, horizon);
      aged.push(
        ...(db
          .prepare(
            // Compare LOCAL DATE to LOCAL DATE. doc_date is written by
            // toZone() and carries a zone offset
            // ("2024-12-14T06:53:42-05:00"); the horizon is a UTC instant
            // ending in Z. Comparing the two strings lexicographically — which
            // is what SQLite does — meant that on the horizon day a document
            // up to a full offset INSIDE the window sorted as older than it
            // and was irreversibly deleted. Taking the date prefix of both in
            // the configured zone cannot over-delete: a document whose whole
            // local day precedes the horizon's local day is unambiguously
            // outside the window. Same convention listDocuments() uses for
            // `after` and `before`.
            `SELECT id, source_type, doc_date FROM documents
             WHERE source_type = ? AND doc_date IS NOT NULL
               AND substr(doc_date, 1, 10) < ? AND pinned = 0`,
          )
          .all(source, toZonedDate(horizon)) as Doomed[]),
      );
    }
  }

  // Drive revocation: files changes.list reported as removed or trashed.
  //
  // Chunked at BIND_CHUNK: a large revocation — a shared drive withdrawn, a
  // colleague leaving — would otherwise throw here, AFTER the sync had already
  // succeeded and advanced the cursor past the removals.
  const revoked: Doomed[] = [];
  // Pinned and revoked: the policy is to keep them, and this is the list of
  // what that policy actually kept on this run. Collected in the same chunked
  // loop, because the only thing separating the two sets is `pinned`.
  const sparedPinned: { id: string; title: string }[] = [];
  for (let i = 0; i < (opts.removedDriveIds?.length ?? 0); i += BIND_CHUNK) {
    const chunk = opts.removedDriveIds!.slice(i, i + BIND_CHUNK);
    const binds = chunk.map(() => "?").join(",");
    revoked.push(
      ...(db
        .prepare(
          `SELECT id, source_type, doc_date FROM documents
           WHERE source_type = 'google-drive' AND pinned = 0 AND source_id IN (${binds})`,
        )
        .all(...chunk) as Doomed[]),
    );
    sparedPinned.push(
      ...(db
        .prepare(
          `SELECT id, title FROM documents
           WHERE source_type = 'google-drive' AND pinned = 1 AND source_id IN (${binds})`,
        )
        .all(...chunk) as { id: string; title: string }[]),
    );
  }

  const doomed = [...new Map([...aged, ...revoked].map((d) => [d.id, d])).values()];

  const bySource = new Map<string, number>();
  for (const doc of doomed) bySource.set(doc.source_type, (bySource.get(doc.source_type) ?? 0) + 1);

  // The retention report belongs to the age sweep ONLY. On the revocation
  // cascade no sweep ran, so printing the window, the horizons, the "aged out"
  // count and the global pinned tally described work this call never did: a
  // cascade that deleted two unshared files read in the log exactly like a
  // retention purge that found nothing to delete.
  if (!revocationOnly) {
    console.log(`retention: ${retentionYears} years default${
      Object.keys(retentionYearsBySource).length
        ? `, overrides ${JSON.stringify(retentionYearsBySource)}`
        : ""
    }`);
    for (const [source, horizon] of horizons) {
      // toZonedDate, not slice(0, 10): the horizon is a UTC instant and the
      // sweep compares its LOCAL date, so the raw prefix names a different day
      // for roughly half of every day. Printing the prefix meant the log could
      // report a horizon on the wrong side of what it had just deleted.
      console.log(`  ${source.padEnd(18)} horizon ${toZonedDate(horizon)}`);
    }
    console.log(`aged out:        ${aged.length}`);
  } else {
    console.log(
      `drive revocation cascade: ${opts.removedDriveIds?.length ?? 0} id(s) reported ` +
        "removed by Drive, including any retried from earlier runs. " +
        "No retention sweep ran.",
    );
  }
  console.log(`drive revoked:   ${revoked.length}`);
  if (!revocationOnly) {
    console.log(`pinned, spared:  ${(db.prepare("SELECT COUNT(*) AS n FROM documents WHERE pinned = 1").get() as { n: number }).n}`);
  }
  for (const [source, count] of bySource) console.log(`  ${source.padEnd(18)} ${count}`);

  // Loud, because it is the one outcome here that nothing else reports and
  // nothing later can revisit. Drive said the file is gone or unshared; the
  // pin says keep it regardless; so the local copy stays searchable while the
  // original is no longer reachable. changes.list offers a removal exactly
  // once, so there is no second run that will mention these again.
  if (sparedPinned.length > 0) {
    console.warn(
      `[purge] ⚠️  ${sparedPinned.length} revoked Drive document(s) are PINNED and were NOT ` +
        "deleted.\n" +
        "        Access was revoked upstream — Drive reported them removed or unshared — but\n" +
        "        the local copy and its exported markdown are being KEPT DELIBERATELY,\n" +
        '        because a pin means "keep this regardless".\n' +
        "        Drive reports a removal once, so no later run will offer these ids again.\n" +
        "        To drop one anyway, unpin it — after that the age sweep is the only thing\n" +
        "        that will take it, because the revocation id is already spent:\n" +
        `        sqlite3 memex.db "UPDATE documents SET pinned = 0 WHERE id = '<id>';"`,
    );
    for (const doc of sparedPinned.slice(0, 10)) {
      console.warn(`        kept: ${doc.id}  ${doc.title}`);
    }
    if (sparedPinned.length > 10) {
      console.warn(`        ... and ${sparedPinned.length - 10} more`);
    }
  }

  const summary: PurgeResult = { pinnedRevokedSpared: sparedPinned.length };

  if (doomed.length === 0) {
    console.log("\nnothing to purge.");
    return summary;
  }

  const ids = doomed.map((d) => d.id);

  for (const [table, column] of [
    ["entity_mentions", "document_id"],
    ["daily_activity", "node_id"],
    ["relationships", "source_doc_id"],
  ] as const) {
    let n = 0;
    for (let i = 0; i < ids.length; i += BIND_CHUNK) {
      const chunk = ids.slice(i, i + BIND_CHUNK);
      n += (
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IN (${chunk.map(() => "?").join(",")})`,
          )
          .get(...chunk) as { n: number }
      ).n;
    }
    console.log(`  cascade -> ${table.padEnd(18)} ${n} rows`);
  }

  if (dryRun) {
    console.log(
      narrowed.length > 0
        ? `\nDRY RUN — nothing deleted, and --commit would be REFUSED: ${narrowed.join(", ")} ` +
            "inherited a\nnarrower window than retentionYears. See the warning above."
        : "\nDRY RUN — nothing deleted. Re-run with --commit to actually purge.",
    );
    return summary;
  }

  // Refuse, rather than warn and delete anyway. The earlier version printed
  // "if that is not what you meant, do not pass --commit" to someone who had
  // already passed it, in the same process that then deleted the documents.
  // A warning you cannot act on is a log line.
  if (narrowed.length > 0) {
    throw new Error(
      `refusing to purge: ${narrowed.join(", ")} ${narrowed.length === 1 ? "is" : "are"} set ` +
        `to a NARROWER window than the global retentionYears.\n` +
        "  Nothing in your config.json asks for that — it is the built-in default left\n" +
        "  in place after widening retentionYears. Deleting on it is not what most\n" +
        "  people mean.\n" +
        '  Put a source back on the global window with "<source>": null in\n' +
        "  retentionYearsBySource, or confirm the narrow window by writing the number\n" +
        "  you actually want. Then re-run with --commit.\n" +
        "  This stops the whole run, not just the named sources — the sweep is\n" +
        "  all-or-nothing on purpose, so a half-purge cannot leave the corpus in a\n" +
        "  state nobody chose.",
    );
  }

  // Order matters. QMD needs the files gone before it will drop their vectors,
  // and the aggregates must be rebuilt after the rows disappear.

  // 1-2. unlink the exported markdown
  for (const doc of doomed) removeExportedDocument(doc.source_type as SourceType, doc.id);

  // 3. QMD reports these as `removed` and drops their vectors
  const store = await getQmdStore();
  const result = await store.update();
  console.log(`[qmd] removed ${result.removed} documents from the index`);

  // 4. delete the rows, children first
  const deleteAll = db.transaction((docIds: string[]) => {
    const chunk = docIds.map(() => "?").join(",");
    db.prepare(`DELETE FROM entity_mentions WHERE document_id IN (${chunk})`).run(...docIds);
    db.prepare(`DELETE FROM daily_activity WHERE node_id IN (${chunk})`).run(...docIds);
    db.prepare(`DELETE FROM relationships WHERE source_doc_id IN (${chunk})`).run(...docIds);
    db.prepare(
      `DELETE FROM unified_meetings WHERE calendar_event_id IN (
         SELECT source_id FROM documents WHERE id IN (${chunk})
       ) OR transcript_doc_id IN (${chunk})`,
    ).run(...docIds, ...docIds);
    db.prepare(`DELETE FROM documents WHERE id IN (${chunk})`).run(...docIds);
  });

  // BEFORE the delete loop, not after. The loop is chunked, so each chunk is
  // its own transaction; a kill between the last chunk and a clear that came
  // after it would leave snippets of deleted documents in summary_json with
  // nothing to remove them. Clearing first means an interrupted purge leaves
  // an empty aggregate and some documents still to delete -- recoverable by
  // re-running, which is the right way round.
  const cleared = clearEntityProfiles();

  for (let i = 0; i < ids.length; i += BIND_CHUNK) deleteAll(ids.slice(i, i + BIND_CHUNK));
  console.log(`deleted ${ids.length} documents`);

  // 5. aggregates now summarise rows that no longer exist — recompute, do not patch.
  //
  // CLEAR before rebuilding, rather than asking the rebuild to do both.
  // entity_profiles.summary_json holds up to RECENT_MENTIONS literal snippets
  // of corpus text per person, and rebuildEntityProfiles() declines to rewrite
  // the table whenever the people graph derives nothing -- broken JSON, an
  // absent file, an empty array. All three are ordinary states, and in every
  // one of them the snippets quoted out of the documents just deleted used to
  // survive in memex.db with no way to remove them short of editing SQLite.
  //
  // An earlier version refused to purge at all in that state. That was worse:
  // it also fired on the revocation-only cascade, where refusing leaves the
  // unshared document indexed AND the snippets in place, and where a missed
  // run is permanent because Drive reports a removal once.
  //
  // Clearing costs an aggregate that one post-sync pass recomputes. Keeping
  // the snippets costs the only remaining copy of deleted text.
  // allowPartial: the table is already empty, so there are no person rows for
  // the guard to protect, and refusing the whole rebuild would drop the
  // clients and initiatives as well -- which come from data/entities.json and
  // have nothing to do with the people graph.
  const rebuilt = rebuildEntityProfiles({ allowPartial: true });
  if (cleared > 0 && rebuilt === 0) {
    console.log(
      `cleared ${cleared} entity profiles; the rebuild derived none, so they stay ` +
        "empty until the next\n  post-sync with a readable data/people-graph.json.",
    );
  }
  rebuildDailyActivity();
  return summary;
}

/**
 * Say so when a source is about to be purged on a NARROWER window than the
 * global one the user wrote.
 *
 * `getConfig()` merges the built-in `retentionYearsBySource` over the file, so
 * widening `retentionYears` to 5 and leaving the map empty leaves Drive pinned
 * at the built-in 3 — and this function is the last thing standing between
 * that and `DELETE FROM documents` taking years 3-5 of it. The fix is one line
 * of config (`"google-drive": null`), but only if somebody knows to write it.
 */
function isNarrowerThanGlobal(source: string): boolean {
  const config = getConfig();
  const perSource = config.retentionYearsBySource[source];
  if (perSource == null) return false;
  if (perSource >= config.retentionYears) return false;
  // Written by hand in config.json, so it is what the user asked for. Only an
  // INHERITED narrow window is the surprise worth stopping on.
  if (config.explicitRetentionSources.includes(source)) return false;
  console.warn(
    `[purge] ⚠️  ${source} is set to ${perSource} years while retentionYears is ` +
      `${config.retentionYears}.\n` +
      `        A purge on this config deletes ${source} documents between ` +
      `${perSource} and ${config.retentionYears} years old.`,
  );
  return true;
}

/**
 * Delete exported markdown that no longer has a SQLite row.
 *
 * Documents are written to disk immediately but committed to SQLite in batches
 * of 50, so a sync killed mid-batch leaves up to ~50 files per agent with no
 * row behind them. QMD indexes whatever is on disk, so those orphans stay
 * searchable forever while `status` reports a permanent count mismatch that
 * never resolves on its own.
 *
 * Safe to run any time: it only removes files with no corresponding row.
 */
/**
 * Delete exported markdown with no row in SQLite.
 *
 * Returns the number of orphans handled, or -1 when it REFUSED because the
 * database looks rebuilt rather than the store looking orphaned. A caller has
 * to be able to tell those apart: 0 means "nothing to do", -1 means "try again
 * once the sync has finished".
 */
export async function reapOrphans(dryRun = true): Promise<number> {
  const db = getDB();
  const known = new Set(
    (db.prepare("SELECT id, source_type FROM documents").all() as {
      id: string;
      source_type: string;
    }[]).map((r) => `${r.source_type}/${r.id}`),
  );

  // The store directory only exists once something has been exported, so on a
  // fresh clone this threw ENOENT instead of reporting nothing to do.
  if (!existsSync(QMD_STORE_DIR)) {
    console.log("[reap] no exported documents yet — nothing to do.");
    return 0;
  }

  // The same shape as the pinned.txt bug: "the database says nothing, so
  // delete everything". With a rebuilt, corrupt or half-synced memex.db,
  // `known` is empty and EVERY exported file looks orphaned. The store is
  // re-derivable, so this is not data loss -- but it throws away the whole
  // corpus export and the next search returns nothing, which looks like a
  // search bug rather than a reap. An empty database is never a reason to
  // delete a populated store.
  const exported = readdirSync(QMD_STORE_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .reduce(
      (n, d) => n + readdirSync(join(QMD_STORE_DIR, d.name)).filter((f) => f.endsWith(".md")).length,
      0,
    );

  // Proportional, not `known.size === 0`. The exact-zero version sat one row
  // away from the bug it guarded: a database holding ONE document alongside a
  // full export store still reaped everything else. A reap that would remove
  // most of the store is a rebuilt or half-synced memex.db, not an orphaned
  // store -- the store is re-derivable, so this is not data loss, but it
  // throws away the whole corpus export and the next search returns nothing,
  // which reads as a search bug rather than as a reap.
  if (exported > 0 && known.size < exported / 2) {
    console.warn(
      `[reap] REFUSING: the corpus database holds ${known.size} document(s) but the ` +
        `export store has ${exported}. That is a rebuilt or half-synced memex.db, not ` +
        "an orphaned store. Finish the sync, then run reap again.",
    );
    // -1, not 0: a wrapper cannot tell "refused" from "nothing to do"
    // otherwise, and those mean opposite things about whether to retry.
    return -1;
  }

  const orphans: { sourceType: SourceType; id: string }[] = [];
  for (const sourceType of readdirSync(QMD_STORE_DIR, { withFileTypes: true })) {
    if (!sourceType.isDirectory()) continue;
    for (const file of readdirSync(join(QMD_STORE_DIR, sourceType.name))) {
      if (!file.endsWith(".md")) continue;
      const id = file.slice(0, -3);
      if (!known.has(`${sourceType.name}/${id}`)) {
        orphans.push({ sourceType: sourceType.name as SourceType, id });
      }
    }
  }

  if (orphans.length === 0) {
    console.log("[reap] no orphaned exports");
    return 0;
  }
  console.log(`[reap] ${orphans.length} exported files have no SQLite row`);
  if (dryRun) {
    console.log("[reap] DRY RUN — nothing deleted. Re-run with --commit.");
    return orphans.length;
  }

  for (const orphan of orphans) removeExportedDocument(orphan.sourceType, orphan.id);
  const store = await getQmdStore();
  const result = await store.update();
  console.log(`[reap] deleted ${orphans.length} files; QMD dropped ${result.removed}`);
  return orphans.length;
}
