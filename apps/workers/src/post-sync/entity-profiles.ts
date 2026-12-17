import {
  knownClients,
  knownInitiatives,
  getDB,
  getEntityMentions,
  getRelationships,
  loadPeopleGraph,
  peopleGraphIsBroken,
  replaceAllEntityProfiles,
  type EntityProfile,
} from "@memex/shared/server";

/**
 * Roll the graph up into one row per entity.
 *
 * Rebuilt from scratch each pass rather than patched — the aggregates are
 * cheap to recompute and a patched aggregate silently drifts from the rows it
 * summarises. This is also what makes the retention purge correct: deleting
 * documents invalidates every profile that counted them.
 */

const RECENT_MENTIONS = 10;

function mentionCount(entity: string): number {
  const row = getDB()
    .prepare("SELECT COUNT(*) AS n FROM entity_mentions WHERE entity = ?")
    .get(entity) as { n: number };
  return row.n;
}

/**
 * @param allowPartial Derive clients and initiatives even when the people
 * graph is unusable. ONLY for a caller that has already emptied the table --
 * the retention purge -- where there are no person rows left to protect and
 * dropping the clients and initiatives too would be collateral. A post-sync
 * run must leave this false: there, a partial rebuild is how every person row
 * gets deleted by a run that looks successful.
 */
export function rebuildEntityProfiles({ allowPartial = false } = {}): number {
  // A graph that is PRESENT but unparseable derives zero people while the
  // clients and initiatives (entities.json, a different file) still derive
  // fine -- so the non-empty guard on the replace never fires and every
  // person row is deleted. One trailing comma in a hand-edited file, on the
  // 15-minute scheduler, unattended.
  const peopleBroken = peopleGraphIsBroken();
  if (peopleBroken && !allowPartial) {
    console.warn(
      "[entity-profiles] data/people-graph.json is present but parsed to nothing. " +
        "Skipping: rewriting the table now would delete every person row. " +
        "Fix the JSON and re-run.",
    );
    return 0;
  }
  if (peopleBroken) {
    console.warn(
      "[entity-profiles] data/people-graph.json parsed to nothing, so no person " +
        "profiles this pass. Clients and initiatives come from data/entities.json " +
        "and are rebuilt as usual.",
    );
  }

  const now = new Date().toISOString();
  const profiles: EntityProfile[] = [];

  for (const person of loadPeopleGraph()) {
    const mentions = getEntityMentions(person.name, RECENT_MENTIONS);
    const attended = getRelationships({
      subject_type: "person",
      subject_id: person.name,
      relation: "attended",
    });

    profiles.push({
      entity_type: "person",
      entity_id: person.name,
      display_name: person.name,
      summary_json: JSON.stringify({
        email: person.email ?? null,
        role: person.role ?? null,
        reportsTo: person.reportsTo ?? null,
        manages: person.manages ?? [],
        initiatives: person.initiatives ?? [],
        expertise: person.expertise ?? [],
        chatSpaces: person.chatSpaces ?? [],
        qmdQueryHints: person.qmdQueryHints ?? [],
        mentionCount: mentionCount(person.name),
        recentMeetings: attended.slice(0, RECENT_MENTIONS).map((r) => r.object_id),
        recentMentions: mentions.map((m) => ({
          document_id: m.document_id,
          date: m.mention_date,
          snippet: m.snippet,
        })),
      }),
      last_rebuilt: now,
    });
  }

  // Client profiles carry no `relatedInitiatives`. Nothing writes a
  // `subject_type: "client"` + `works_on` edge, so the field was always an
  // empty array dressed up as data -- and an empty array in a profile reads
  // as "this client works on nothing", not as "this is not derived".
  for (const client of knownClients()) {
    const mentions = getEntityMentions(client.name, RECENT_MENTIONS);
    profiles.push({
      entity_type: "client",
      entity_id: client.name,
      display_name: client.name,
      summary_json: JSON.stringify({
        status: client.status ?? null,
        aliases: client.aliases,
        mentionCount: mentionCount(client.name),
        recentMentions: mentions.map((m) => ({
          document_id: m.document_id,
          date: m.mention_date,
          snippet: m.snippet,
        })),
      }),
      last_rebuilt: now,
    });
  }

  for (const initiative of knownInitiatives()) {
    profiles.push({
      entity_type: "initiative",
      entity_id: initiative.slug,
      display_name: initiative.name,
      summary_json: JSON.stringify({
        aliases: initiative.aliases,
        mentionCount: mentionCount(initiative.name),
        people: getRelationships({
          relation: "works_on",
          object_type: "initiative",
          object_id: initiative.slug,
        }).map((r) => r.subject_id),
        recentMentions: getEntityMentions(initiative.name, RECENT_MENTIONS).map((m) => ({
          document_id: m.document_id,
          date: m.mention_date,
          snippet: m.snippet,
        })),
      }),
      last_rebuilt: now,
    });
  }

  const written = replaceAllEntityProfiles(profiles);
  console.log(`[entity-profiles] ${written} profiles`);
  return written;
}
