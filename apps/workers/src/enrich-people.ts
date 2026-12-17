import {
  PEOPLE_GRAPH_PATH,
  getConfig,
  getDB,
  getIdentity,
  getValidGoogleAccessToken,
  parsePeopleGraph,
  toZonedDate,
  type Person,
} from "@memex/shared/server";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

/**
 * Build the people graph from the Workspace directory instead of by hand.
 *
 * Curating the graph by hand means typing out roles, reporting lines and who
 * manages whom. Almost all of it is already in the directory: job title with
 * level, department, cost centre, location, and — the useful part — an
 * explicit `manager` relation per person. Asking someone to retype their own
 * org chart is asking them to hand-maintain a copy that starts out stale.
 *
 * Candidates come from the corpus rather than the whole company: only people
 * who actually appear in recent meetings and mail are worth tracking.
 *
 * Hand-edited fields (initiatives, expertise, qmdQueryHints, chatSpaces) are
 * preserved on re-run; only directory-owned fields are overwritten.
 */

const READ_MASK = "names,emailAddresses,organizations,relations,locations";
const RECENT_MONTHS = 3;

type DirectoryPerson = {
  names?: { displayName?: string }[];
  emailAddresses?: { value?: string }[];
  organizations?: { title?: string; department?: string; costCenter?: string }[];
  relations?: { person?: string; type?: string }[];
  locations?: { value?: string }[];
};

/**
 * Emails worth looking up: internal addresses seen in the corpus recently.
 *
 * A recent window matters. Ranked over all time, the top collaborators are
 * dominated by people who have left — a long-running recurring meeting
 * outranks a current relationship by an order of magnitude.
 */
/**
 * The inclusive [from, to] date window `candidateEmails` looks in, as
 * `YYYY-MM-DD` in the configured zone — the same spelling `doc_date` carries.
 *
 * The day is clamped to the target month's length. A bare
 * `setMonth(getMonth() - 3)` rolls FORWARD when the day does not exist there:
 * 31 May becomes 31 February becomes 3 March, so the window is three days
 * short in four months of the year. Short, never long, and this only ranks
 * directory candidates — but a window that silently changes width depending
 * on today's date is the kind of thing nobody ever thinks to check.
 *
 * The arithmetic runs in the MACHINE's zone (`getDate`, `setMonth`,
 * `new Date(y, m + 1, 0)`) and only the two ends are formatted in the
 * configured one, so on a machine whose zone differs from `config.timezone`
 * both ends can land a day out. Left alone deliberately: the window orders
 * candidates for a directory lookup and nothing else, and a day of slack at a
 * three-month boundary changes which of ~60 near-tied addresses get looked
 * up. If this window ever decides what to KEEP, fix it first — that is the
 * shape of the purge off-by-one.
 */
export function recentWindow(): [string, string] {
  const now = new Date();
  const from = new Date(now);
  const day = from.getDate();
  from.setDate(1);
  from.setMonth(from.getMonth() - RECENT_MONTHS);
  const lastDayOfTarget = new Date(from.getFullYear(), from.getMonth() + 1, 0).getDate();
  from.setDate(Math.min(day, lastDayOfTarget));
  return [toZonedDate(from), toZonedDate(now)];
}

function candidateEmails(ownDomain: string): string[] {
  const rows = getDB()
    .prepare(
      // Both bounds compare the DATE PART only, and both are computed in the
      // CONFIGURED ZONE, not in UTC.
      //
      // doc_date is a full offset-bearing ISO string written in config
      // timezone, so `doc_date <= date('now')` compares a local date prefix
      // against a UTC date and drops the whole of today for anyone east of
      // UTC. A bare `>=` keeps boundary-day rows only by accident of
      // lexicographic ordering. Two halves of one window disagreeing about
      // what a date is produced the purge off-by-one; same convention as
      // purge.ts and listDocuments().
      `SELECT metadata FROM documents
       WHERE substr(doc_date, 1, 10) >= ?
         AND substr(doc_date, 1, 10) <= ?
         AND metadata LIKE '%participants%'`,
    )
    .all(...recentWindow()) as { metadata: string }[];

  const counts = new Map<string, number>();
  for (const row of rows) {
    let participants: string[] = [];
    try {
      participants = (JSON.parse(row.metadata) as { participants?: string[] }).participants ?? [];
    } catch {
      continue;
    }
    for (const raw of participants) {
      const email = (/<([^>]+)>/.exec(raw)?.[1] ?? raw).trim().toLowerCase();
      if (!email.endsWith(`@${ownDomain}`)) continue;
      if (email.includes("resource.calendar") || email.includes("noreply")) continue;
      counts.set(email, (counts.get(email) ?? 0) + 1);
    }
  }
  return [...counts.entries()].sort(([, a], [, b]) => b - a).map(([email]) => email);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Look one address up in the directory.
 *
 * Retries on 429/5xx. An earlier version returned null on any non-OK
 * response, which silently dropped people from the org chart: a run making 83
 * requests instead of 60 hit the People API rate limit and lost 16 of 56
 * people, including six of one manager's seven reports. Nothing in the output
 * indicated a failure — the graph was just quietly smaller.
 *
 * Distinguishes "not found" (a real, expected answer) from "could not ask",
 * which is thrown so the caller fails loudly rather than writing a partial graph.
 */
async function lookup(email: string, token: string): Promise<DirectoryPerson | null> {
  const url =
    `https://people.googleapis.com/v1/people:searchDirectoryPeople` +
    `?query=${encodeURIComponent(email)}&readMask=${READ_MASK}` +
    `&sources=DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE`;

  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });

    if (res.ok) {
      const data = (await res.json()) as { people?: DirectoryPerson[] };
      // The search is fuzzy, so confirm the address actually matches.
      return (
        data.people?.find((p) =>
          p.emailAddresses?.some((e) => e.value?.toLowerCase() === email),
        ) ?? null
      );
    }

    if (res.status === 429 || res.status >= 500) {
      await sleep(Math.min(2 ** attempt * 500 + Math.random() * 500, 16_000));
      continue;
    }
    throw new Error(`directory lookup for ${email} failed: HTTP ${res.status}`);
  }
  throw new Error(`directory lookup for ${email} gave up after 6 attempts (rate limited)`);
}

/**
 * Is this directory job title an executive's?
 *
 * Compiled once from config. An unset pattern means "do not infer", and a
 * malformed one warns and does the same rather than throwing: this feeds an
 * advisory exclusion list, so failing closed here would silently drop people
 * from the access-request report for a reason nobody could see.
 */
let executiveTest: ((title: string) => boolean) | null = null;

function isExecutiveTitle(title: string | undefined): boolean {
  if (!executiveTest) {
    const pattern = getConfig().privacy.executiveTitlePattern;
    if (!pattern) {
      executiveTest = () => false;
    } else {
      try {
        const re = new RegExp(pattern, "i");
        executiveTest = (t: string) => re.test(t);
      } catch (err) {
        console.warn(
          `[people] privacy.executiveTitlePattern is not a valid regex, ignoring it: ${String(err)}`,
        );
        executiveTest = () => false;
      }
    }
  }
  return executiveTest(title ?? "");
}

/**
 * Fold this run's refreshed people into the graph already on disk.
 *
 * MERGE, never replace. `refreshed` holds only this run's candidates —
 * `candidateEmails().slice(0, limit)`, 60 by default, ranked by co-occurrence
 * in the last three months. Writing that array over the file deleted everyone
 * else, and the deleted entries took their HAND-WRITTEN fields with them:
 * initiatives, expertise, chatSpaces, qmdQueryHints. The `prior` lookup in
 * the caller only carries those forward for people who are IN the slice,
 * which reads like preservation and is not.
 *
 * Three ways it bit:
 *   - 90 curated people, `pnpm sync people`, and #61 onward are gone.
 *   - a colleague leaves, the directory lookup returns null, and their entry
 *     is deleted — including everything you wrote about them, not just the
 *     directory-owned fields.
 *   - `candidateEmails()` returns [] (run before the first sync, or a corpus
 *     whose participants do not match identity.domain) and the whole graph is
 *     overwritten with [].
 *
 * The file is gitignored by default, so without the backup's data-tracking
 * offer there is no other copy — not in git, not in the bundle. There is no
 * dry run for this command.
 *
 * Returns null when there is nothing to refresh but a graph already exists:
 * a directory outage, an expired grant, or a run before the first sync. The
 * caller must not write in that case.
 */
/**
 * Did the people graph read back LOSSLESSLY?
 *
 * parsePeopleGraph degrades to [] on malformed JSON and silently drops any row
 * toPerson cannot coerce. Right for readers; wrong before a whole-file
 * rewrite. Pure so the refusal is testable without a Directory API round trip.
 */
/**
 * Does this value carry nothing?
 *
 * `toPerson` normalises "not set" differently per field type: a missing or
 * null string becomes "", a missing list becomes [], a missing flag becomes
 * false. On disk a person writes whichever they find natural, and `null` is
 * the natural one -- the shipped example already uses `"reportsTo": null`.
 *
 * So all five spellings mean the same thing, and only a value that carries
 * something on ONE side is a loss. Without [] and false here, a graph with
 * `"manages": null` or `"executive": null` was refused outright: a user who
 * generalised the example's `null` idiom could not run `sync people` at all.
 */
function isAbsent(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    value === "" ||
    value === false ||
    (Array.isArray(value) && nonBlank(value).length === 0)
  );
}

/**
 * The form of a value to compare across the read.
 *
 * `strings()` drops blank entries from every list field, so a graph written
 * with `"initiatives": [""]` or a stray trailing `""` reads back short and the
 * guard refused the whole run over a value that carries nothing. Blanks are
 * dropped here on BOTH sides so they cannot be the reason for a refusal.
 *
 * Non-strings are deliberately NOT dropped: `["Billing", 7]` reading back as
 * `["Billing"]` is a real mistake in the file and worth stopping on.
 */
function nonBlank(value: readonly unknown[]): unknown[] {
  return value.filter((v) => !(typeof v === "string" && v.trim().length === 0));
}

function comparable(value: unknown): unknown {
  return Array.isArray(value) ? nonBlank(value) : value;
}

export function graphReadBackCleanly(
  raw: string,
  parsed: readonly Person[],
): { ok: true } | { ok: false; reason: string } {
  let onDisk: unknown[];
  try {
    const asJson: unknown = JSON.parse(raw);
    if (!Array.isArray(asJson)) return { ok: false, reason: "it is not a JSON array" };
    onDisk = asJson;
  } catch {
    return { ok: false, reason: "it is not valid JSON" };
  }
  if (onDisk.length !== parsed.length) {
    return { ok: false, reason: `${onDisk.length} entries on disk, only ${parsed.length} usable` };
  }

  // Counts are NOT enough. toPerson coerces field by field, so a malformed
  // field no longer drops the whole entry -- it quietly empties that one
  // field and the count still matches. `"initiatives": "Billing Replatform"`
  // (a bare string where an array belongs, exactly the hand-edit toPerson
  // exists to tolerate) parses to `[]`, the guard said ok, and the rewrite
  // wrote `[]` back over the user's text. That trades "the graph is malformed
  // but your words are still in the file" for "the graph is clean and your
  // words are gone", which is the worse half.
  for (let i = 0; i < onDisk.length; i++) {
    const before = onDisk[i];
    if (typeof before !== "object" || before === null) {
      return { ok: false, reason: `entry ${i + 1} is not an object` };
    }
    const after = parsed[i] as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(before as Record<string, unknown>)) {
      // See isAbsent: null, undefined, "", [] and false are all the same
      // absence, because toPerson normalises "not set" differently per field
      // type and the file may spell it any of those ways.
      //
      // BOTH sides have to be absent for it to count as equivalent, so a real
      // value that got blanked (`"role": 123` reading back as "",
      // `"initiatives": "Billing"` reading back as []) is still a loss, which
      // is the case this guard is for.
      const a = comparable(value);
      const b = comparable(after[key]);
      if (isAbsent(a) && isAbsent(b)) continue;
      if (JSON.stringify(a ?? null) !== JSON.stringify(b ?? null)) {
        const who = typeof (before as Record<string, unknown>).name === "string"
          ? String((before as Record<string, unknown>).name)
          : `entry ${i + 1}`;
        return {
          ok: false,
          reason: `${who}'s "${key}" does not survive a read (${JSON.stringify(a ?? null)} reads back as ${JSON.stringify(b ?? null)})`,
        };
      }
    }
  }
  return { ok: true };
}

/**
 * Find the stored entry a refreshed person should inherit hand-curated fields
 * from: by email, or — only when the stored entry has NO EMAIL AT ALL — by
 * display name.
 *
 * Email alone was not enough. `mergePeople` drops a carried entry whose name
 * matches a refreshed one, so the refreshed row has to carry that person's
 * curated fields, and it only did when the two rows agreed on the address. A
 * stored `{"name": "Ada Okafor", "email": "ada.okafor@corp.com",
 * "initiatives": ["Billing Replatform"]}` plus a directory hit on
 * `ada@corp.com` resolving to the same display name produced one row with
 * `initiatives: []`. `graphReadBackCleanly` structurally cannot see that —
 * that guard compares the parse against the file, and the loss happens
 * afterwards, in the merge — and `pnpm sync people` is the only writer, with
 * no dry run, over a file that is gitignored by default.
 *
 * But a NAME IS NOT AN IDENTITY, and matching on one freely swaps the loss for
 * confident wrong data. Two different Chris Lees, one in billing with
 * `initiatives: ["Billing Replatform"]` and one in support, and the support
 * engineer inherits the billing engineer's initiatives, chat spaces and query
 * hints — then `buildRelationships` writes him a `works_on` edge for an
 * initiative he has never touched. An empty field is obviously empty; a wrong
 * one is not.
 *
 * So the name fallback is restricted to stored entries with no address, where
 * the name is the only key the file offers and the user wrote it deliberately.
 * Two addresses for one real person is handled in `mergePeople` instead, by
 * keeping both rows and saying so.
 */
export function makePriorLookup(
  existing: readonly Person[],
): (email: string, displayName: string) => Person | undefined {
  const byEmail = new Map<string, Person>();
  const byNameOnly = new Map<string, Person>();
  for (const person of existing) {
    const email = person.email?.toLowerCase();
    if (email) {
      if (!byEmail.has(email)) byEmail.set(email, person);
    } else if (!byNameOnly.has(person.name)) {
      byNameOnly.set(person.name, person);
    }
  }
  return (email, displayName) => byEmail.get(email.toLowerCase()) ?? byNameOnly.get(displayName);
}

/**
 * Fold this run's directory rows into the stored graph.
 *
 * A carried entry is dropped when the refresh already covers it: same address,
 * or — for an entry with no address, where the name is all the file gave us —
 * same name.
 *
 * A name clash between two entries that BOTH have addresses is NOT a drop.
 * It used to be, on the theory that one human with two addresses should not
 * come back as two rows, and that quietly deleted the hand-curated one. There
 * is no way to tell that case from two different people who share a display
 * name, so this keeps both rows and warns: a visible duplicate the user can
 * merge beats either silently deleting their work or silently attributing one
 * person's initiatives to another.
 */
export function mergePeople(refreshed: Person[], existing: Person[]): Person[] | null {
  if (refreshed.length === 0 && existing.length > 0) return null;

  const refreshedEmails = new Set(refreshed.map((p) => p.email?.toLowerCase()).filter(Boolean));
  const refreshedNames = new Set(refreshed.map((p) => p.name));
  const clashes: string[] = [];
  const carried = existing.filter((p) => {
    const email = p.email?.toLowerCase();
    if (!email) return !refreshedNames.has(p.name);
    if (refreshedEmails.has(email)) return false;
    if (refreshedNames.has(p.name)) clashes.push(`${p.name} <${email}>`);
    return true;
  });
  if (clashes.length > 0) {
    console.warn(
      `[people] kept ${clashes.length} stored entr${clashes.length === 1 ? "y" : "ies"} whose ` +
        `name matches someone found this run under a different address: ${clashes.join(", ")}. ` +
        "If that is the same person, merge the rows by hand and keep the address the " +
        "directory returns; if it is two people, nothing to do.",
    );
  }
  // Carried FIRST, refreshed second. Array.prototype.sort is stable, so on a
  // name tie the refreshed row lands last -- and the consumers of this file
  // are last-write-wins on name: `rebuildEntityProfiles` upserts one profile
  // per `(entity_type, entity_id)`, and `access-requests.ts` builds a `byName`
  // map. With the refreshed row second, a stale carried row for a person who
  // has since changed job cannot hand them their 2019 title and old manager.
  return [...carried, ...refreshed].sort((a, b) => a.name.localeCompare(b.name));
}

export async function enrichPeopleGraph(limit = 60): Promise<void> {
  const ownDomain = getIdentity().domain;
  const token = await getValidGoogleAccessToken();
  const emails = candidateEmails(ownDomain).slice(0, limit);
  console.log(`[people] ${emails.length} candidates from the last ${RECENT_MONTHS} months`);

  // parsePeopleGraph, not a bare JSON.parse cast. The file is hand-edited, and
  // `as Person[]` asserts a shape nobody checked: an `"email": 1234` or an
  // `"initiatives": "billing"` typed by hand sails through the cast and then
  // kills the run at the first `p.email.toLowerCase()` -- in mergePeople, after
  // every Directory API call has already been spent. toPerson() coerces each
  // field and drops rows it cannot rescue, and a malformed file parses to []
  // rather than throwing, which mergePeople's empty-refresh guard then treats
  // as "do not overwrite".
  // Read, then prove the parse was LOSSLESS before anything overwrites the file.
  //
  // parsePeopleGraph degrades to [] on malformed JSON and silently drops any
  // row toPerson cannot coerce. That is right for readers, and wrong here,
  // because this function ends by writing the file back: a trailing comma left
  // by a hand-edit parsed to zero people, mergePeople's guard only checks for
  // an empty REFRESH, and the run replaced the whole graph with the ~60
  // directory rows it had just fetched -- losing everyone else plus every
  // hand-written initiatives/expertise/chatSpaces/qmdQueryHints field, with no
  // dry run and (with trackDataFiles false) no copy in git or the bundle.
  //
  // Comparing against the raw array length catches the narrower case too: one
  // row with a mistyped "name" key is dropped by toPerson, and the write would
  // delete that person permanently.
  let existing: Person[] = [];
  if (existsSync(PEOPLE_GRAPH_PATH)) {
    const raw = readFileSync(PEOPLE_GRAPH_PATH, "utf8");
    existing = parsePeopleGraph(raw);

    const verdict = graphReadBackCleanly(raw, existing);
    if (!verdict.ok) {
      console.error(`[people] REFUSING to update ${PEOPLE_GRAPH_PATH}: ${verdict.reason}.`);
      console.error(
        "[people] This command rewrites the whole file, so continuing would drop the " +
          "entries it could not read. Fix the file and run it again; nothing was changed.",
      );
      // Exit non-zero, like every other refusal in this tree. This is the one
      // command that rewrites data/people-graph.json wholesale with no dry
      // run, so `pnpm sync people && <next step>` must NOT continue after a
      // refusal -- it used to print the warning, exit 0, and let the caller
      // carry on believing the graph had been rebuilt.
      process.exitCode = 1;
      return;
    }
  }
  const priorFor = makePriorLookup(existing);

  const managerOf = new Map<string, string>(); // email -> manager email
  const people: Person[] = [];

  let notFound = 0;
  for (const email of emails) {
    const found = await lookup(email, token);
    if (!found) {
      notFound++;
      continue;
    }
    await sleep(120); // stay under the per-minute directory quota

    const org = found.organizations?.[0] ?? {};
    const manager = found.relations?.find((r) => r.type === "manager")?.person?.toLowerCase();
    if (manager) managerOf.set(email, manager);

    const displayName = found.names?.[0]?.displayName ?? email;
    const prior = priorFor(email, displayName);
    people.push({
      // Spread first so anything hand-added that this type does not model
      // survives the rewrite; every field below overrides it.
      ...prior,
      name: displayName,
      email,
      // Directory-owned: always refreshed.
      role: org.title ?? "",
      // Recorded so the access-request report can avoid asking executives
      // outside your own
      // management chain to share their meeting notes.
      executive: isExecutiveTitle(org.title),
      department: org.department ?? "",
      reportsTo: manager ?? "",
      manages: [],
      // Hand-curated: preserved across runs.
      initiatives: prior?.initiatives ?? [],
      expertise: prior?.expertise ?? (org.department ? [org.department] : []),
      chatSpaces: prior?.chatSpaces ?? [],
      recentTopics: prior?.recentTopics ?? [],
      qmdQueryHints: prior?.qmdQueryHints ?? [displayName, email],
    });
  }

  // Resolve manager emails to names, and invert into `manages`.
  const nameByEmail = new Map(people.map((p) => [p.email!.toLowerCase(), p.name]));

  // Managers who are not themselves candidates would otherwise be left as raw
  // email addresses, which breaks name-based lookup on exactly the people most
  // likely to be asked about — the ones above this slice of the org.
  const unresolved = [...new Set(managerOf.values())].filter((m) => !nameByEmail.has(m));
  for (const email of unresolved) {
    const found = await lookup(email, token);
    const name = found?.names?.[0]?.displayName;
    if (!name) continue;
    nameByEmail.set(email, name);

    // Add them as people too, not just as a name lookup. The chain above your
    // collaborators is part of the org context — and without it, executives
    // never appear in the graph, so nothing downstream can tell that asking
    // them to share a document would be inappropriate.
    const org = found.organizations?.[0] ?? {};
    const theirManager = found.relations?.find((r) => r.type === "manager")?.person?.toLowerCase();
    if (theirManager) managerOf.set(email, theirManager);
    const prior = priorFor(email, name);
    people.push({
      ...prior,
      name,
      email,
      role: org.title ?? "",
      executive: isExecutiveTitle(org.title),
      department: org.department ?? "",
      reportsTo: theirManager ?? "",
      manages: [],
      initiatives: prior?.initiatives ?? [],
      expertise: prior?.expertise ?? (org.department ? [org.department] : []),
      chatSpaces: prior?.chatSpaces ?? [],
      recentTopics: prior?.recentTopics ?? [],
      qmdQueryHints: prior?.qmdQueryHints ?? [name, email],
    });
  }
  if (unresolved.length > 0) {
    console.log(`[people] added ${unresolved.length} managers from the chain above`);
  }

  for (const person of people) {
    const self = person.email!.toLowerCase();
    const managerEmail = managerOf.get(self);
    person.reportsTo = managerEmail ? (nameByEmail.get(managerEmail) ?? managerEmail) : "";
    // Deduplicated by NAME, not email: a person with two addresses (ada@ and
    // ada.okafor@) resolves to the same human and would otherwise be listed
    // twice under their manager.
    person.manages = [
      ...new Set(
        [...managerOf.entries()]
          .filter(([report, m]) => m === self && report !== self)
          .map(([report]) => nameByEmail.get(report) ?? report),
      ),
    ].filter((name) => name !== person.name);
  }

  // Same collapse for the people list itself.
  //
  // Note this is the OPPOSITE of what mergePeople does with a name clash, and
  // the asymmetry is deliberate. Both sides face the same ambiguity -- one
  // human with two addresses, or two humans with one display name -- but the
  // cost of guessing wrong differs:
  //
  //   here        both rows came from the directory in this run, and every
  //               field on them is directory-owned, so collapsing costs
  //               nothing re-derivable. Guessing wrong leaves one person out
  //               of the graph until a stored row exists for them: a gap.
  //   mergePeople the stored row holds HAND-CURATED fields that exist nowhere
  //               else. Guessing wrong deletes them for good.
  //
  // Drop where the loss is re-derivable, keep where it is not. Either way,
  // say so out loud.
  const seen = new Set<string>();
  const collapsed: string[] = [];
  const deduped = people.filter((p) => {
    if (seen.has(p.name)) {
      collapsed.push(`${p.name} <${p.email ?? "?"}>`);
      return false;
    }
    seen.add(p.name);
    return true;
  });
  if (collapsed.length > 0) {
    console.warn(
      `[people] collapsed ${collapsed.length} directory hit(s) onto an existing display ` +
        `name: ${collapsed.join(", ")}. Usually a second address for the same person. ` +
        "If two different people share that name, add the second one to " +
        "data/people-graph.json by hand and this run will carry it.",
    );
  }
  people.length = 0;
  people.push(...deduped);

  const merged = mergePeople(people, existing);
  if (merged === null) {
    console.warn(
      `[people] no candidates resolved, and ${existing.length} people are already on file.\n` +
        "         Leaving data/people-graph.json untouched rather than emptying it.\n" +
        "         Check the directory grant, or run a sync first.",
    );
    process.exitCode = 1; // see the refusal above
    return;
  }
  const carried = merged.length - people.length;
  // Write-then-rename. writeFileSync truncates first, and this file cannot be
  // re-derived from Google: a kill or a sleep mid-write would leave a
  // half-written graph, which parsePeopleGraph then reads as [] -- the exact
  // state the refusal above exists to catch, arrived at by accident.
  //
  // chmod on the temp file, not writeFileSync's `mode`: that applies on CREATE
  // only, so a people-graph.json copied from the example at 0644 would stay
  // 0644. Doing it before the rename means the final name is never briefly
  // world-readable.
  const tmp = `${PEOPLE_GRAPH_PATH}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, PEOPLE_GRAPH_PATH);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // nothing more to do
    }
    throw err;
  }
  if (carried > 0) {
    console.log(`[people] kept ${carried} existing people not in this run's candidates`);
  }

  if (notFound > 0) {
    console.log(`[people] ${notFound} candidates had no directory profile (likely departed)`);
  }
  const withRole = merged.filter((p) => p.role).length;
  const withManager = merged.filter((p) => p.reportsTo).length;
  console.log(
    `[people] wrote ${merged.length} people — ${withRole} with a title, ${withManager} with a manager`,
  );
  for (const p of people.filter((x) => (x.manages?.length ?? 0) > 0)) {
    console.log(`[people]   ${p.name} manages ${p.manages!.length}: ${p.manages!.join(", ")}`);
  }
}
