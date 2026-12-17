import {
  PROJECT_ROOT,
  escapeRegExp,
  getConfig,
  getDB,
  getIdentity,
  getInaccessibleNotes,
  loadPeopleGraph,
  tighten,
  type DocumentMetadata,
} from "@memex/shared/server";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Report the meeting notes linked from a calendar invite that we cannot read.
 *
 * These are almost all meetings on shared or team calendars: you can see the
 * invite and could attend, but the notes were never shared with you, so
 * neither the Drive walk nor the notes-by-id fetch can reach them. Nothing is
 * broken — this is a permissions boundary, and the only fix is a human asking
 * for access.
 *
 * Grouped by organiser because access is granted per organiser in practice:
 * one request often unlocks dozens. The queue is derived from "attachments not
 * in the corpus", so anything granted is picked up by the next sync with no
 * further action, and its row here disappears.
 *
 * Executives outside your own management chain are excluded. Asking your
 * manager or skip-level to share meeting notes is ordinary; asking the CEO or
 * an unrelated senior leader to open up their calendar is not something to
 * generate a to-do list for. Executives are matched from their directory job
 * title (privacy.executiveTitlePattern) and the management chain is walked from
 * the people graph, so this stays correct as people move rather than depending
 * on a hardcoded list.
 */

const OUT = join(PROJECT_ROOT, "access-requests.md");

/** Prefer a mailto-able address over a calendar's display name. */
function organiserEmail(meetingTitle: string): string | null {
  const row = getDB()
    .prepare(
      "SELECT metadata, author FROM documents WHERE source_type = 'google-calendar' " +
        "AND title = ? ORDER BY doc_date DESC LIMIT 1",
    )
    .get(meetingTitle) as { metadata: string; author: string | null } | undefined;
  if (!row) return null;
  if (row.author?.includes("@")) return row.author;
  try {
    const participants = (JSON.parse(row.metadata) as DocumentMetadata).participants ?? [];
    return participants.find((p) => p.includes("@") && !p.includes("resource.calendar")) ?? null;
  } catch {
    return null;
  }
}

/** Emails it would be inappropriate to ask. */
function offLimits(): Set<string> {
  const { privacy } = getConfig();
  const people = loadPeopleGraph();
  const blocked = new Set(privacy.neverRequestFrom.map((e) => e.toLowerCase()));
  if (!privacy.excludeExecutivesFromAccessRequests) return blocked;

  // Walk up from you: your own chain stays requestable.
  const byName = new Map(people.map((p) => [p.name, p]));
  const ownChain = new Set<string>();
  const ownEmail = getIdentity().email.toLowerCase();
  let current = people.find((p) => p.email?.toLowerCase() === ownEmail);
  for (let i = 0; i < privacy.managementChainDepth && current?.reportsTo; i++) {
    const manager = byName.get(current.reportsTo);
    if (!manager?.email) break;
    ownChain.add(manager.email.toLowerCase());
    current = manager;
  }

  for (const person of people) {
    if (!person.executive || !person.email) continue;
    const email = person.email.toLowerCase();
    if (ownChain.has(email)) continue;
    if (privacy.alwaysRequestFrom.map((e) => e.toLowerCase()).includes(email)) continue;
    blocked.add(email);
  }
  return blocked;
}

/**
 * `needle` matched as a whole address or a whole token, never as a fragment
 * of a longer one.
 *
 * The alphabet an address is built from is `[A-Za-z0-9._%+-]` plus `@`, and
 * the boundary is "not glued to one of those", NOT "whitespace on each side".
 * `organiser` is `documents.author` for the calendar event, which is
 * `event.organizer.displayName ?? email` -- free text supplied by whoever
 * created the event, written through to the database with no normalising, and
 * (as entities.ts spells out) third-party-authored for any invite that
 * arrived from outside. The two commonest ways an address sits inside such a
 * name, `Jane Doe <jane@corp.com>` and `Jane Doe (jane@corp.com)`, have
 * punctuation hard against the address, so a whitespace-only boundary matched
 * neither.
 *
 * The RIGHT-hand side depends on what kind of entry it is, and getting that
 * wrong is how this failed open:
 *
 *   - An entry CONTAINING `@` is a whole address. `@` is therefore a boundary
 *     violation, and so is a dot -- but only when more address follows it.
 *     "Organised by jane@corp.com." is a sentence and must match;
 *     `jane@corp.com.au` is a different person and must not. Hence the second
 *     lookahead.
 *
 *   - An entry with NO `@` is a bare token: a mailing-list name
 *     (`exec-team`), or a display name (`Ada Okafor`). Here `@` must NOT be a
 *     boundary, because the whole point of writing `exec-team` in
 *     privacy.neverRequestFrom is to stop requests going to
 *     `exec-team@corp.com`. Putting `@` in this class is exactly the bug this
 *     replaces: the lookahead saw the `@`, refused to match, and an entry
 *     that used to be honoured by a plain `includes` silently became no
 *     protection at all. `exec-teams@corp.com` is still a different list, so
 *     letters, digits, `_`, `%` and `-` stay boundaries.
 *
 *     `.` and `+` are deliberately NOT boundaries on this side, which makes
 *     the bare-token case asymmetric with the lookbehind -- read that as
 *     intended, not as an oversight. `+` is out because plus-addressing
 *     routes to the same mailbox, so `exec-team` has to stop
 *     `exec-team+alerts@corp.com`. `.` is out because a dotted sub-list
 *     (`exec-team.us@corp.com`) is the same group of people.
 *
 *     The cost lands on bare tokens that are first names, and it cuts BOTH
 *     ways -- do not read this as uniformly fail-closed. `jane` matches
 *     `jane.doe@corp.com`, because the dot on the right passes; it does NOT
 *     match `doe.jane@corp.com`, because the lookbehind does treat `.` as a
 *     boundary. So the same entry over-blocks under one naming convention
 *     and under-blocks under the other, and the under-block is a person you
 *     meant to exclude getting an access request anyway.
 *
 *     Neither is worth changing the character classes for: widening the
 *     lookbehind to catch `doe.jane` would make any entry match inside any
 *     address that merely contains it. The answer is to write whole
 *     addresses or list names in privacy.neverRequestFrom, never bare first
 *     names -- a first name is not a reliable blocklist entry in either
 *     direction, and the only visible trace of the over-block half is a
 *     larger excludedCount.
 *
 * NOT `wholeTokenRe` from entities.ts, though the reasoning is the same
 * shape. That one deliberately refuses to match a bare name inside an address
 * -- "Al" must not be found in `bob.al@x.com`, because an address belongs to
 * whoever the address names. This blocklist deliberately does the opposite:
 * the entry is written by you, about a list, and the address built from it is
 * precisely what it is meant to stop. (entities.ts also has an address-shaped
 * matcher with the semantics the `@` case wants, but it is private to that
 * module and does not cover bare tokens.)
 *
 * Every lookaround here is a fixed single character, so there is no
 * address-character run to walk back over and none of the quadratic blowup
 * that forced the `{0,255}` / `{0,64}` bounds in entities.ts. Keep it that
 * way: `organiser` is attacker-influenced text with no length cap.
 */
function addressBoundedRe(needle: string): RegExp {
  const right = needle.includes("@")
    ? "(?![A-Za-z0-9_%+\\-@])(?!\\.[A-Za-z0-9])"
    : "(?![A-Za-z0-9_%\\-])";
  return new RegExp(`(?<![A-Za-z0-9._%+\\-@])${escapeRegExp(needle)}${right}`);
}

export function isBlocked(organiser: string | null, blocked: Set<string>): boolean {
  if (!organiser) return false;
  const lower = organiser.toLowerCase();
  for (const email of blocked) {
    // Skip blanks. `"".includes("")` is true, so ONE empty or whitespace-only
    // entry in privacy.neverRequestFrom silently blocked every organiser --
    // every note went into excludedCount and the report then claimed they all
    // "belong to executives outside your management chain", which was false.
    // Lowercased HERE, not just at the call site. offLimits() happens to
    // lowercase what it puts in the set, but this function is exported, and
    // a caller that skips that step would get silent fail-open on every
    // mixed-case entry -- `Ada Okafor` in privacy.neverRequestFrom matching
    // nothing at all. For a blocklist that is the harmful direction, so the
    // guarantee belongs to the function rather than to its callers.
    const needle = email.trim().toLowerCase();
    if (needle.length === 0) continue;
    // Whole address or whole token, not a substring: `sam@corp.com` must not
    // block `awesam@corp.com`, and `jane@corp.com` must not block
    // `jane@corp.com.au`. See addressBoundedRe -- this gate is what keeps a
    // generated to-do list from telling you to go and ask an executive, and
    // failing to match is the harmful direction.
    if (lower === needle || addressBoundedRe(needle).test(lower)) {
      return true;
    }
    // Organisers often appear as a display name rather than an address.
    const local = needle.split("@")[0]?.replace(/[._]/g, " ");
    if (local && lower === local) return true;
  }
  return false;
}

export function writeAccessRequests(): void {
  const offLimitsSet = offLimits();
  const blockedByName = new Set(
    loadPeopleGraph()
      .filter((p) => p.email && offLimitsSet.has(p.email.toLowerCase()))
      .map((p) => p.name.toLowerCase()),
  );
  const excludedCount = { n: 0 };
  const notes = getInaccessibleNotes();
  if (notes.length === 0) {
    console.log("No inaccessible meeting notes — everything linked from an invite was readable.");
    return;
  }

  const byOrganiser = new Map<string, typeof notes>();
  for (const note of notes) {
    const key = note.organizer ?? "(unknown)";
    if (isBlocked(key, offLimitsSet) || blockedByName.has(key.toLowerCase())) {
      excludedCount.n++;
      continue;
    }
    byOrganiser.set(key, [...(byOrganiser.get(key) ?? []), note]);
  }
  const groups = [...byOrganiser.entries()].sort(([, a], [, b]) => b.length - a.length);

  const lines: string[] = [
    "# Meeting notes to request access to",
    "",
    `${notes.length} notes are linked from a calendar invite but not readable — meetings on`,
    "shared or team calendars where the notes were never shared with you.",
    "",
    "Tick nothing and change nothing here: this file is regenerated by",
    "`pnpm sync access-requests`. Once access is granted, the next sync fetches the",
    "note automatically and it drops off this list.",
    "",
    "Grouped by organiser, most notes first — one request often unlocks many.",
    "",
    "---",
    "",
  ];

  for (const [organiser, notes] of groups) {
    const email = organiserEmail(notes[0]!.meeting_title);
    lines.push(`## ${organiser} — ${notes.length} note${notes.length === 1 ? "" : "s"}`);
    if (email && email !== organiser) lines.push(`Contact: ${email}`);
    lines.push("");
    for (const note of notes.sort((a, b) => (b.meeting_date ?? "").localeCompare(a.meeting_date ?? ""))) {
      lines.push(
        `- [ ] **${note.meeting_title}** — ${(note.meeting_date ?? "unknown date").slice(0, 10)}  `,
      );
      lines.push(`      ${note.title}  `);
      lines.push(`      https://drive.google.com/open?id=${note.file_id}`);
    }
    lines.push("");
  }

  if (excludedCount.n > 0) {
    lines.push(
      "---",
      "",
      `${excludedCount.n} further notes were omitted: they belong to executives outside your`,
      "management chain. Adjust `privacy` in data/config.json to change that.",
      "",
    );
  }

  // BOTH: `mode` so the file is never created world-readable even for an
  // instant, and chmod because `mode` applies on CREATE only, so a file
  // written once at a looser umask would keep it forever. This one holds
  // colleague names, emails, meeting titles and Drive ids.
  //
  // Through `tighten`, like every other chmod in this project, rather than a
  // bare `chmodSync`: chmod throws on a path the process may not change, and
  // this one runs AFTER the file is on disk, so the throw would take out the
  // three console lines below that say where the file went and who to ask --
  // the entire point of the command -- while leaving the file sitting there.
  // `tighten` warns instead, which is the signal you actually want for a
  // privacy control that could not be applied.
  writeFileSync(OUT, `${lines.join("\n")}\n`, { mode: 0o600 });
  tighten(OUT);
  console.log(
    `Wrote ${notes.length - excludedCount.n} entries across ${groups.length} organisers to:`,
  );
  console.log(`  ${OUT}`);
  console.log("");
  for (const [organiser, notes] of groups.slice(0, 10)) {
    console.log(`  ${String(notes.length).padStart(4)}  ${organiser}`);
  }
}
