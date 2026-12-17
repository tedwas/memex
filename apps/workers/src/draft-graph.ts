import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  PROJECT_ROOT,
  tighten,
  getAllDocuments,
  getDocumentsBySource,
  getOwnDomain,
  getIdentity,
  type DocumentMetadata,
} from "@memex/shared/server";

/**
 * Propose a first draft of the people graph and the workstream taxonomy from
 * the corpus that already exists.
 *
 * This is a starting point for the hand-curated graph, not a substitute for
 * it. Frequency says who you interact with; it cannot say who reports to whom, which
 * initiative matters, or which of two people named Chris is meant. Those are
 * exactly the fields the user has to fill in by hand.
 */

type Tally = { count: number; name: string; contexts: Set<string> };

function normaliseAddress(raw: string): { email: string; name: string } | null {
  const angle = /<([^>]+)>/.exec(raw);
  const email = (angle?.[1] ?? raw).trim().toLowerCase();
  if (!email.includes("@")) return null;

  let name = angle ? raw.slice(0, raw.indexOf("<")).trim().replace(/^"|"$/g, "") : "";
  if (!name || name.includes("@")) {
    // Fall back to the local part: "ada.okafor" -> "Ada Okafor".
    name = (email.split("@")[0] ?? "")
      .split(/[._-]+/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ");
  }
  return { email, name };
}

/** Notification senders and list traffic are not colleagues. */
const NOT_A_PERSON =
  /(no-?reply|do-?not-?reply|notifications?@|drive-shares|calendar-notification|mailer|bounce|support@|automation|via Google)/i;

export function draftPeopleGraph(topN = 30): void {
  const ownDomain = getOwnDomain();
  const people = new Map<string, Tally>();

  const tally = (raw: string, context: string): void => {
    if (NOT_A_PERSON.test(raw)) return;
    const parsed = normaliseAddress(raw);
    if (!parsed) return;
    // Colleagues only: external counterparties belong in data/entities.json.
    if (ownDomain && !parsed.email.endsWith(`@${ownDomain}`)) return;

    const existing = people.get(parsed.email);
    if (existing) {
      existing.count++;
      existing.contexts.add(context);
      if (parsed.name.length > existing.name.length) existing.name = parsed.name;
    } else {
      people.set(parsed.email, { count: 1, name: parsed.name, contexts: new Set([context]) });
    }
  };

  for (const doc of getAllDocuments()) {
    let metadata: DocumentMetadata = {};
    try {
      metadata = JSON.parse(doc.metadata) as DocumentMetadata;
    } catch {
      continue;
    }
    for (const person of metadata.participants ?? []) tally(person, doc.source_type);
    if (doc.author) tally(doc.author, doc.source_type);
  }

  // getIdentity().email, not process.env.USER: the OS login name is almost
  // never the local part of the work address, so the filter did nothing on
  // most machines and the user ranked as their own top collaborator.
  const ownEmail = getIdentity().email.toLowerCase();
  const ranked = [...people.entries()]
    .filter(([email]) => !ownEmail || email.toLowerCase() !== ownEmail)
    .sort(([, a], [, b]) => b.count - a.count)
    .slice(0, topN);

  console.log(`\n=== Top ${ranked.length} internal collaborators by co-occurrence ===\n`);
  console.log("count  sources                        name / email");
  for (const [email, t] of ranked) {
    console.log(
      `${String(t.count).padStart(5)}  ${[...t.contexts].join(",").padEnd(30)} ${t.name} <${email}>`,
    );
  }

  // A FILE, not stdout.
  //
  // `pnpm sync draft-graph > data/people-graph.json` is the obvious reading of
  // "propose a people graph", and it produced an unusable file twice over: the
  // headings around this block went to stdout, and so does turbo's own banner.
  // What came out was a people graph that parses to nothing -- which is
  // exactly the state the post-sync rebuilds now have to refuse on.
  //
  // Written beside the real file rather than over it: the graph is
  // hand-curated, this is a first draft derived from frequency, and clobbering
  // someone's roles and reporting lines with blanks is not a thing a command
  // called "draft" should be able to do.
  const draftPath = join(PROJECT_ROOT, "data", "people-graph.draft.json");
  writeFileSync(
    draftPath,
    `${JSON.stringify(
      ranked.map(([email, t]) => ({
        name: t.name,
        email,
        role: "",
        reportsTo: "",
        manages: [],
        initiatives: [],
        expertise: [],
        chatSpaces: [],
        recentTopics: [],
        qmdQueryHints: [],
      })),
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  tighten(draftPath);
  console.log(`\n=== skeleton written to ${draftPath} ===\n`);
  console.log("Roles and reporting lines are BLANK on purpose -- frequency cannot");
  console.log("tell who reports to whom. Fill them in, then move it over");
  console.log("data/people-graph.json yourself.");

  // --- workstream candidates ------------------------------------------------
  // Chat space names in this corpus are already categorised by their owners
  // ("Project - X", "Product - Y"), which is a better taxonomy signal than
  // anything keyword frequency would produce.
  const spaces = new Map<string, number>();
  for (const doc of getDocumentsBySource("google-chat")) {
    const label = doc.title.replace(/\s+—\s+\d{4}-\d{2}-\d{2}$/, "").trim();
    if (label.startsWith("Direct message")) continue;
    spaces.set(label, (spaces.get(label) ?? 0) + 1);
  }

  console.log("\n=== Chat spaces by volume — candidate workstreams ===\n");
  for (const [label, count] of [...spaces.entries()].sort(([, a], [, b]) => b - a).slice(0, 25)) {
    console.log(`${String(count).padStart(4)}  ${label}`);
  }

  const ambiguous = new Map<string, string[]>();
  for (const [email, t] of people) {
    const first = t.name.split(/\s+/)[0]?.toLowerCase();
    if (!first) continue;
    ambiguous.set(first, [...(ambiguous.get(first) ?? []), `${t.name} <${email}>`]);
  }
  const collisions = [...ambiguous.entries()].filter(([, names]) => names.length > 1);
  if (collisions.length > 0) {
    console.log("\n=== Ambiguous first names — first-name expansion is disabled for these ===\n");
    for (const [first, names] of collisions) {
      console.log(`  ${first}: ${names.join(" | ")}`);
    }
  }
}
