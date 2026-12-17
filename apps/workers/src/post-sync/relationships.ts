import {
  getAllDocuments,
  getDB,
  addressFromHeader,
  getUnifiedMeetings,
  initiativeSlug,
  loadPeopleGraph,
  peopleGraphIsBroken,
  replaceAllRelationships,
  type DocumentMetadata,
  type Relationship,
} from "@memex/shared/server";

/**
 * Resolve one attendee string to the display name the rest of the graph uses.
 *
 * Attendance edges are keyed by the person's DISPLAY NAME, the same id the
 * `works_on`/`manages` edges and `entity_profiles.entity_id` use. Calendar
 * gives `a.email ?? a.displayName` and Gmail gives RFC-822 `Name <addr>`, so
 * three spellings of one person were reaching this table, and
 * `entity-profiles` queries by display name, which meant `recentMeetings` was
 * empty for everybody, silently, with no error anywhere.
 *
 * Uses `addressFromHeader`, not a local regex. This is entity resolution
 * rather than a trust decision, so a wrong answer only splits one person into
 * two nodes, but keeping a second address parser around is how the two drifted
 * in the first place.
 *
 * Anything that is not a single address (a bare display name, a meeting room,
 * a quoted local part) falls back to the raw string UNCHANGED. `??` does not
 * do that: `addressFromHeader` answers `""`, not null, so
 * `(addr && map.get(addr)) ?? raw` is `""` and every display-name attendee in
 * the corpus collapses into one empty person node.
 *
 * The collapse is fixed FOR PEOPLE IN THE GRAPH, not generally. An address
 * with no entry in `data/people-graph.json` also falls back to the raw
 * string, case and all, so `jane@corp.com`, `Jane@Corp.com` and
 * `Jane Doe <jane@corp.com>` stay three nodes for anyone outside it. That is
 * the intended trade: the graph is the only place a display name is
 * authoritative, and guessing one from a local part would merge two real
 * people who share a first name.
 */
export function canonicalParticipant(
  participant: string,
  nameByEmail: ReadonlyMap<string, string>,
): string {
  const raw = participant.trim();
  const addr = addressFromHeader(raw);
  if (!addr) return raw;
  return nameByEmail.get(addr) ?? raw;
}

/**
 * Derive graph edges from everything already extracted.
 *
 * Sources, in order of confidence:
 *   people graph      hand-curated, 1.0
 *   meeting attendees observed, 0.9
 *   document metadata observed participants, 0.8
 *   entity mentions   co-occurrence only, 0.5 — the weakest signal, and
 *                     labelled as such so downstream consumers can filter.
 */

export function buildRelationships(): number {
  // A graph that is PRESENT but unparseable derives zero people while the
  // clients and initiatives (entities.json, a different file) still derive
  // fine -- so the non-empty guard on the replace never fires and every
  // person row is deleted by a run that looks successful. One trailing comma
  // in a hand-edited file, on the 15-minute scheduler, unattended.
  if (peopleGraphIsBroken()) {
    console.warn(
      "[relationships] data/people-graph.json is present but parsed to nothing. " +
        "Skipping: rewriting the table now would delete every person row. " +
        "Fix the JSON and re-run.",
    );
    return 0;
  }

  const now = new Date().toISOString();
  const edges: Relationship[] = [];

  // --- hand-curated people graph -----------------------------------------
  const people = loadPeopleGraph();
  for (const person of people) {
    if (person.reportsTo) {
      edges.push({
        subject_type: "person", subject_id: person.name,
        relation: "reports_to",
        object_type: "person", object_id: person.reportsTo,
        confidence: 1.0, last_seen: now,
      });
    }
    for (const report of person.manages ?? []) {
      edges.push({
        subject_type: "person", subject_id: person.name,
        relation: "manages",
        object_type: "person", object_id: report,
        confidence: 1.0, last_seen: now,
      });
    }
    for (const initiative of person.initiatives ?? []) {
      edges.push({
        subject_type: "person", subject_id: person.name,
        relation: "works_on",
        object_type: "initiative", object_id: initiativeSlug(initiative),
        confidence: 1.0, last_seen: now,
      });
    }
  }

  // --- meeting attendance --------------------------------------------------
  // Keyed by display name; see canonicalParticipant above for why.
  const nameByEmail = new Map<string, string>();
  for (const person of people) {
    if (person.email) nameByEmail.set(person.email.toLowerCase(), person.name);
  }
  const canonical = (participant: string): string =>
    canonicalParticipant(participant, nameByEmail);

  for (const meeting of getUnifiedMeetings(null)) {
    let participants: string[] = [];
    try {
      participants = JSON.parse(meeting.participants) as string[];
    } catch {
      continue;
    }
    for (const person of participants) {
      const subject = canonical(person);
      // Belt and braces: every source already keeps blanks out of
      // `participants` today — Calendar and Gmail both end in
      // `.filter(Boolean)`, Chat's `senderLabel` falls back to "Unknown", and
      // notes filter in `splitFrontmatter` — so this should never fire. It is
      // here because the cost of being wrong is a person node with an empty
      // id, and the next source added to this project is the one that
      // forgets.
      if (!subject) continue;
      edges.push({
        subject_type: "person", subject_id: subject,
        relation: "attended",
        object_type: "meeting", object_id: meeting.meeting_id,
        confidence: 0.9, last_seen: meeting.start_time ?? now,
        source_doc_id: meeting.transcript_doc_id ?? meeting.calendar_event_id ?? null,
      });
    }
  }

  // --- document participants ----------------------------------------------
  for (const doc of getAllDocuments()) {
    let metadata: DocumentMetadata;
    try {
      metadata = JSON.parse(doc.metadata) as DocumentMetadata;
    } catch {
      continue;
    }
    for (const person of metadata.participants ?? []) {
      // Same resolution as the attendance edges above. Gmail writes RFC-822
      // `Name <addr>` here and Calendar writes a bare address, so without this
      // one person is two nodes depending on which source saw them.
      //
      // Nothing in this repo reads `participated_in` yet. Keying it the same
      // way as every other person edge is what makes it usable when something
      // does, rather than a second convention to discover later.
      const subject = canonical(person);
      if (!subject) continue;
      edges.push({
        subject_type: "person", subject_id: subject,
        relation: "participated_in",
        object_type: "document", object_id: doc.id,
        confidence: 0.8, last_seen: doc.doc_date ?? doc.synced_at,
        source_doc_id: doc.id,
      });
    }
    for (const workstream of metadata.workstreams ?? []) {
      edges.push({
        subject_type: "document", subject_id: doc.id,
        relation: "about",
        object_type: "workstream", object_id: workstream,
        confidence: 0.8, last_seen: doc.doc_date ?? doc.synced_at,
        source_doc_id: doc.id,
      });
    }
  }

  // --- entity co-occurrence ------------------------------------------------
  const mentioned = getDB()
    .prepare(
      "SELECT entity, entity_type, document_id, MAX(mention_date) AS last_seen " +
        "FROM entity_mentions GROUP BY entity, entity_type, document_id",
    )
    .all() as { entity: string; entity_type: string; document_id: string; last_seen: string }[];

  for (const row of mentioned) {
    edges.push({
      subject_type: row.entity_type, subject_id: row.entity,
      relation: "mentioned_in",
      object_type: "document", object_id: row.document_id,
      confidence: 0.5, last_seen: row.last_seen,
      source_doc_id: row.document_id,
    });
  }

  // Replace, not upsert: see replaceAllRelationships. Every edge here is
  // recomputed from current state, so anything the previous run wrote that
  // this one did not derive is stale by definition.
  const written = replaceAllRelationships(edges);
  console.log(`[relationships] ${written} edges`);
  return written;
}
