import {
  buildTrackedEntities,
  documentPath,
  getAllDocuments,
  insertEntityMentionsBatch,
  toZonedDate,
  wholeTokenRe,
  type EntityMention,
  type SourceType,
} from "@memex/shared/server";
import { readFileSync } from "node:fs";

/**
 * Scan document bodies for known entities and record each mention.
 *
 * Reads the EXPORTED markdown, not the raw source: that file is the
 * sanitised + redacted copy, and entity_mentions.snippet stores content
 * excerpts, so it leaks exactly as readily as the markdown would.
 */

const SNIPPET_RADIUS = 120;

export function scanEntityMentions(): { scanned: number; inserted: number } {
  const entities = buildTrackedEntities();
  if (entities.length === 0) {
    console.log("[entity-mentions] no tracked entities yet (people graph is empty) — skipping");
    return { scanned: 0, inserted: 0 };
  }

  // `wholeTokenRe` from @memex/shared, not a pattern spelled out again here.
  // Two things it carries that the copy living here did not:
  //
  //   - Lookarounds rather than `\\b`. A trailing `\\b` after an entity ending
  //     in punctuation can never match, so a client called "Tamarind!" or
  //     "Vantage+" got zero entity_mentions rows ever, and "when did X last
  //     come up" answered "never" for them.
  //   - A refusal to match INSIDE an email address. Without it a tracked
  //     entity named "Al", or a client aliased "Acme", collected rows from
  //     `bob.al@x.com` and `sales@acme.com`. Those rows are not inert: they
  //     feed buildRelationships and entity_profiles, and sqlite.ts filters
  //     Chat with `entity LIKE :person` against this table -- so "who talked
  //     to X" came back with documents X was never in.
  //
  // It escapes the literal itself, so the entity goes in raw.
  const patterns = entities.map((e) => ({ ...e, re: wholeTokenRe(e.entity) }));

  const mentions: EntityMention[] = [];
  // Documents whose body we actually READ. Deliberately collected after the
  // read guard below: a document whose export is missing was not scanned, we
  // know nothing about it, and deleting its mentions on that basis would throw
  // away good rows because a file was temporarily unreadable.
  const scannedIds: string[] = [];
  let scanned = 0;

  for (const doc of getAllDocuments()) {
    let body: string;
    try {
      body = readFileSync(documentPath(doc.source_type as SourceType, doc.id), "utf8");
    } catch {
      continue; // export missing (purged, or never written) — nothing to scan
    }
    scanned++;
    scannedIds.push(doc.id);

    const mentionDate = doc.doc_date ? toZonedDate(doc.doc_date) : toZonedDate(doc.synced_at);

    for (const pattern of patterns) {
      const match = pattern.re.exec(body);
      if (!match) continue;
      const start = Math.max(0, match.index - SNIPPET_RADIUS);
      mentions.push({
        entity: pattern.entity,
        entity_type: pattern.entityType,
        document_id: doc.id,
        mention_date: mentionDate,
        snippet: body.slice(start, match.index + match[0].length + SNIPPET_RADIUS).replace(/\s+/g, " ").trim(),
      });
    }
  }

  // Pass every document SCANNED, not just those that matched -- this is a full
  // re-scan, so a document that used to mention a now-renamed entity and
  // matches nothing today must lose its old rows.
  //
  // Which means a second pass over the same corpus is NOT a no-op, whatever
  // this comment used to say: insertEntityMentionsBatch deletes every scanned
  // document's rows and writes them again, so the count it returns equals
  // `matched` on every run, not just the first. ON CONFLICT DO NOTHING still
  // earns its keep, but only WITHIN one batch: buildTrackedEntities()
  // concatenates people, clients and initiatives without de-duplicating, so a
  // person and a client sharing a name are two patterns, each matching the
  // same document once, colliding on (entity, document_id, mention_date).
  //
  // Hence `inserted=` rather than `new=`. Nothing here is new after the first
  // run, and the one thing the number can still tell you is that collision:
  // inserted short of matched means the entity registry holds duplicate names.
  const inserted = insertEntityMentionsBatch(mentions, scannedIds);
  console.log(
    `[entity-mentions] scanned=${scanned} matched=${mentions.length} inserted=${inserted}`,
  );
  return { scanned, inserted };
}
