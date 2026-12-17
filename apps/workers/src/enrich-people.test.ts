import { test } from "node:test";
import assert from "node:assert/strict";
import type { Person } from "@memex/shared";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { after } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { graphReadBackCleanly, makePriorLookup, mergePeople } from "./enrich-people.js";
import { parsePeopleGraph } from "@memex/shared/server";

const WORKERS_PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const windowSandboxes: string[] = [];
after(() => {
  for (const s of windowSandboxes) rmSync(s, { recursive: true, force: true });
});

/**
 * `pnpm sync people` is the only writer of data/people-graph.json, it has no
 * dry run, and the file is gitignored by default — so without the backup's
 * data-tracking offer there is no other copy anywhere. It used to write only
 * the current run's ≤60 candidates over the whole file.
 */

const person = (name: string, email: string, extra: Partial<Person> = {}): Person => ({
  name,
  email,
  role: "",
  executive: false,
  department: "",
  reportsTo: "",
  manages: [],
  initiatives: [],
  expertise: [],
  chatSpaces: [],
  recentTopics: [],
  qmdQueryHints: [],
  ...extra,
});

test("people outside this run's candidates are kept, with their hand-written fields", () => {
  const curated = person("Ada Okafor", "ada@example.com", {
    initiatives: ["Billing Replatform"],
    qmdQueryHints: ["Ada", "billing"],
  });
  const merged = mergePeople([person("Bo Lin", "bo@example.com")], [curated]);

  assert.ok(merged);
  assert.deepEqual(
    merged.map((p) => p.name),
    ["Ada Okafor", "Bo Lin"],
  );
  const kept = merged.find((p) => p.name === "Ada Okafor")!;
  assert.deepEqual(kept.initiatives, ["Billing Replatform"], "hand-written fields must survive");
  assert.deepEqual(kept.qmdQueryHints, ["Ada", "billing"]);
});

test("someone who has left is kept, not deleted", () => {
  // The directory lookup returns null for a departed colleague, so they never
  // reach the refreshed set. Deleting them took everything the user had
  // written about them, which is the part that cannot be re-fetched.
  const departed = person("Cy Mensah", "cy@example.com", { expertise: ["the 2024 migration"] });
  const merged = mergePeople([person("Bo Lin", "bo@example.com")], [departed]);

  assert.ok(merged);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged.find((p) => p.name === "Cy Mensah")?.expertise, ["the 2024 migration"]);
});

test("a refreshed person replaces their old entry rather than doubling it", () => {
  const old = person("Ada Okafor", "ada@example.com", { role: "Engineer" });
  const fresh = person("Ada Okafor", "ada@example.com", { role: "Staff Engineer" });
  const merged = mergePeople([fresh], [old]);

  assert.ok(merged);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.role, "Staff Engineer", "directory-owned fields are refreshed");
});

test("a name clash between two addressed entries keeps both rows", () => {
  // This used to collapse by name, on the theory that one human with two
  // addresses should not come back as two rows. It cannot be told apart from
  // two different people who share a display name, and collapsing silently
  // deleted whichever row held the hand-curated fields. A visible duplicate
  // the user can merge beats deleting their work.
  const old = person("Ada Okafor", "ada.okafor@example.com", {
    initiatives: ["Billing Replatform"],
  });
  const fresh = person("Ada Okafor", "ada@example.com");
  const silence = console.warn;
  let warned = "";
  console.warn = (msg: string) => {
    warned = msg;
  };
  let merged;
  try {
    merged = mergePeople([fresh], [old]);
  } finally {
    console.warn = silence;
  }

  assert.ok(merged);
  assert.deepEqual(
    merged.map((p) => p.email).sort(),
    ["ada.okafor@example.com", "ada@example.com"],
  );
  // The curated field is still somewhere in the file.
  assert.deepEqual(
    merged.flatMap((p) => p.initiatives),
    ["Billing Replatform"],
  );
  assert.match(warned, /Ada Okafor <ada\.okafor@example\.com>/);
});

test("an addressed entry the refresh covers is still dropped", () => {
  const old = person("Ada Okafor", "ada@example.com", { initiatives: ["Billing"] });
  const fresh = person("Ada Okafor", "ada@example.com", { initiatives: ["Billing"] });
  const merged = mergePeople([fresh], [old]);
  assert.ok(merged);
  assert.equal(merged.length, 1);
});

test("an entry with no address is still collapsed by name", () => {
  // The one case where a name IS the key: the file gave no other.
  const old = { ...person("Ada Okafor", ""), email: undefined } as unknown as Person;
  const fresh = person("Ada Okafor", "ada@example.com");
  const merged = mergePeople([fresh], [old]);
  assert.ok(merged);
  assert.deepEqual(
    merged.map((p) => p.email),
    ["ada@example.com"],
  );
});

test("nothing refreshed plus a graph on disk means DO NOT WRITE", () => {
  // candidateEmails() returns [] when run before the first sync, or when the
  // corpus participants do not match identity.domain, or on a directory
  // outage. Writing here replaced a curated graph with [].
  assert.equal(mergePeople([], [person("Ada Okafor", "ada@example.com")]), null);
});

test("nothing refreshed and nothing on disk is an empty graph, not a refusal", () => {
  // A genuine first run must still be able to write, or the file is never
  // created and every later run refuses too.
  assert.deepEqual(mergePeople([], []), []);
});

test("an existing entry with no email is matched by name", () => {
  // Hand-written entries need not carry an email. Keyed only on email they
  // were carried over forever, accumulating a duplicate on every run.
  const handwritten = { ...person("Bo Lin", ""), email: undefined } as unknown as Person;
  const merged = mergePeople([person("Bo Lin", "bo@example.com")], [handwritten]);

  assert.ok(merged);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.email, "bo@example.com");
});

// --- graphReadBackCleanly ---------------------------------------------------
// `pnpm sync people` rewrites the WHOLE file, so anything the parser cannot
// read back is deleted by the next run. Two distinct losses have to be caught:
//
//   ENTRY loss -- parsePeopleGraph degrades to [] on malformed JSON, and
//   mergePeople's guard only checks for an empty REFRESH. A trailing comma
//   left by a hand-edit parsed to zero people and the run replaced the graph
//   with the ~60 directory rows it had just fetched.
//
//   FIELD loss -- toPerson coerces field by field, so a malformed field does
//   NOT drop the entry: the count still matches and only that field is
//   emptied. `"initiatives": "Billing Replatform"` -- a bare string where an
//   array belongs, the exact hand-edit toPerson exists to tolerate -- reads
//   back as [] and the rewrite deletes the text.
//
// data/people-graph.json is gitignored by default, so on a clone that still
// has `origin` there is no copy in git, the bundle or Drive.

const THREE = JSON.stringify([
  { name: "Ada Okafor", email: "ada@example.com", initiatives: ["Billing"] },
  { name: "Bo Lin", email: "bo@example.com" },
  { name: "Cy Reed", email: "cy@example.com" },
]);

test("a clean graph reads back losslessly", () => {
  const people = parsePeopleGraph(THREE);
  assert.equal(people.length, 3);
  assert.deepEqual(graphReadBackCleanly(THREE, people), { ok: true });
});

test("a trailing comma is refused rather than read as zero people", () => {
  const broken = '[{"name":"Ada Okafor","email":"ada@example.com"},]';
  const people = parsePeopleGraph(broken);
  assert.equal(people.length, 0, "precondition: the parser degrades to empty");
  assert.equal(graphReadBackCleanly(broken, people).ok, false);
});

test("one unreadable row among many is refused, not silently dropped", () => {
  const partial = JSON.stringify([
    { name: "Ada Okafor", email: "ada@example.com" },
    { nmae: "Bo Lin", email: "bo@example.com" },
  ]);
  const people = parsePeopleGraph(partial);
  assert.equal(people.length, 1, "precondition: the bad row is dropped");
  assert.equal(graphReadBackCleanly(partial, people).ok, false);
});

test("a scalar where an array belongs is refused, not emptied", () => {
  // The count matches here -- only the field is lost -- so an entry-count
  // check passed this and the rewrite deleted the user's text.
  const scalar = JSON.stringify([
    { name: "Ada Okafor", email: "ada@example.com", initiatives: "Billing Replatform" },
  ]);
  const people = parsePeopleGraph(scalar);
  assert.equal(people.length, 1, "precondition: the entry survives");
  assert.deepEqual(people[0]?.initiatives, [], "precondition: the field is emptied");
  const verdict = graphReadBackCleanly(scalar, people);
  assert.equal(verdict.ok, false);
  assert.match(verdict.ok === false ? verdict.reason : "", /initiatives/);
});

test("a non-string inside an array is refused, not filtered away", () => {
  const mixed = JSON.stringify([
    { name: "Ada Okafor", email: "ada@example.com", expertise: ["sql", 42] },
  ]);
  const people = parsePeopleGraph(mixed);
  assert.deepEqual(people[0]?.expertise, ["sql"], "precondition: 42 is filtered");
  assert.equal(graphReadBackCleanly(mixed, people).ok, false);
});

test("a graph that is not an array is refused", () => {
  assert.equal(graphReadBackCleanly('{"name":"Ada"}', []).ok, false);
  assert.equal(graphReadBackCleanly("not json at all", []).ok, false);
});

test("a genuinely empty graph is fine to rewrite", () => {
  assert.deepEqual(graphReadBackCleanly("[]", []), { ok: true });
});

test("the shipped example graph reads back losslessly", () => {
  // It carries `"reportsTo": null`, which toPerson maps to undefined. If the
  // field check treated that as a loss, every fresh install would refuse.
  const example = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "data", "people-graph.example.json"),
    "utf8",
  );
  const people = parsePeopleGraph(example);
  assert.ok(people.length > 0, "precondition: the example parses");
  assert.deepEqual(graphReadBackCleanly(example, people), { ok: true });
});

// --- the null idiom must not wedge the command ------------------------------
// The guard first treated only null/undefined/"" as absence. `toPerson` maps a
// missing LIST to [] and a missing FLAG to false, so a graph written with
// `"manages": null` or `"executive": null` — the same idiom the shipped
// example uses for `reportsTo` — was refused outright. `sync people` then
// could not run at all until the user edited the file, with no way to tell
// from the message that `null` was the problem rather than their data.

test("null, [] and false are all the same absence", () => {
  const nulls = JSON.stringify([
    {
      name: "Ada Okafor",
      email: "ada@example.com",
      role: null,
      department: null,
      reportsTo: null,
      executive: null,
      manages: null,
      initiatives: null,
      expertise: null,
    },
  ]);
  assert.deepEqual(graphReadBackCleanly(nulls, parsePeopleGraph(nulls)), { ok: true });
});

test("a value that really is lost is refused by name", () => {
  // These all carry something on exactly one side, so every one must REFUSE.
  // An earlier version of this test accepted "or it survived the read", which
  // let `{ executive: true }` pass without exercising the guard at all.
  for (const extra of [
    { initiatives: "Billing Replatform" }, // string -> []
    { manages: "Sam Whitfield" }, // string -> []
    { role: 123 }, // number -> ""
    { executive: "yes" }, // string -> false
    { email: 1234 }, // number -> undefined
  ] as Record<string, unknown>[]) {
    const key = Object.keys(extra)[0] as string;
    const raw = JSON.stringify([{ name: "Ada Okafor", email: "ada@example.com", ...extra }]);
    const verdict = graphReadBackCleanly(raw, parsePeopleGraph(raw));
    assert.equal(verdict.ok, false, `"${key}" was not refused`);
    assert.ok(
      verdict.ok === false && verdict.reason.includes(key),
      `the refusal did not name "${key}": ${verdict.ok === false ? verdict.reason : ""}`,
    );
  }
});

test("a value that survives the read intact is not refused", () => {
  // The other half of the pair: `executive: true` really does survive, so the
  // guard must let it through rather than refusing on a field it preserved.
  const raw = JSON.stringify([
    { name: "Ada Okafor", email: "ada@example.com", executive: true, initiatives: ["Billing"] },
  ]);
  const parsed = parsePeopleGraph(raw);
  assert.equal(parsed[0]?.executive, true);
  assert.deepEqual(graphReadBackCleanly(raw, parsed), { ok: true });
});

test("a blank entry in a list is not a reason to refuse", () => {
  // strings() drops blanks, so these read back short. Refusing here stopped
  // `sync people` over a value that carries nothing.
  for (const initiatives of [[""], ["  "], ["Billing Replatform", ""], []]) {
    const raw = JSON.stringify([{ name: "Ada Okafor", email: "ada@example.com", initiatives }]);
    assert.deepEqual(
      graphReadBackCleanly(raw, parsePeopleGraph(raw)),
      { ok: true },
      `refused on ${JSON.stringify(initiatives)}`,
    );
  }
});

test("a non-string in a list is still a reason to refuse", () => {
  // A number in a list is a real mistake in the file, not an empty value.
  const raw = JSON.stringify([
    { name: "Ada Okafor", email: "ada@example.com", initiatives: ["Billing", 7] },
  ]);
  const verdict = graphReadBackCleanly(raw, parsePeopleGraph(raw));
  assert.equal(verdict.ok, false);
  assert.ok(verdict.ok === false && verdict.reason.includes("initiatives"));
});

// --- the merge must not drop curated fields ---------------------------------
// mergePeople drops a carried entry whose NAME matches a refreshed one, so the
// refreshed row has to have inherited that person's hand-curated fields first.
// It looked `prior` up by EMAIL ONLY, so the moment the address in the file
// differed from the one the corpus surfaced — an alias, or no address at all —
// the curated fields were gone and the carried row was dropped anyway.
// graphReadBackCleanly cannot see this: it compares the parse against the
// file, and this loss happens afterwards.

test("an addressed stored entry is found by address, never by name", () => {
  const stored = person("Ada Okafor", "ada.okafor@example.com", {
    initiatives: ["Billing Replatform"],
  });
  const priorFor = makePriorLookup([stored]);
  assert.equal(priorFor("ada.okafor@example.com", "Someone Else"), stored);
  // A name is not an identity. Matching on one here would hand a second
  // Chris Lee the first Chris Lee's initiatives, and buildRelationships would
  // then write him a works_on edge for something he has never touched.
  assert.equal(priorFor("ada@example.com", "Ada Okafor"), undefined);
});

test("a stored entry with no address at all is still found", () => {
  const stored = { ...person("Ada Okafor", ""), email: undefined } as unknown as Person;
  const priorFor = makePriorLookup([stored]);
  assert.equal(priorFor("ada@example.com", "Ada Okafor"), stored);
});

test("an unknown person has no prior", () => {
  const priorFor = makePriorLookup([person("Ada Okafor", "ada@example.com")]);
  assert.equal(priorFor("sam@example.com", "Sam Whitfield"), undefined);
});

test("email wins over name when both match different entries", () => {
  const byEmail = person("Ada O.", "ada@example.com", { initiatives: ["right"] });
  const byName = person("Ada Okafor", "other@example.com", { initiatives: ["wrong"] });
  const priorFor = makePriorLookup([byName, byEmail]);
  assert.equal(priorFor("ada@example.com", "Ada Okafor"), byEmail);
});

test("the first entry wins among duplicate addressless names", () => {
  const nameOnly = (initiatives: string[]) =>
    ({ ...person("Ada Okafor", ""), email: undefined, initiatives }) as unknown as Person;
  const first = nameOnly(["first"]);
  const priorFor = makePriorLookup([first, nameOnly(["second"])]);
  assert.equal(priorFor("c@example.com", "Ada Okafor"), first);
});

test("two people sharing a display name do not share curated fields", () => {
  const billing = person("Chris Lee", "chris.lee@example.com", {
    initiatives: ["Billing Replatform"],
    chatSpaces: ["spaces/billing"],
  });
  const priorFor = makePriorLookup([billing]);
  assert.equal(priorFor("clee@example.com", "Chris Lee"), undefined);
});

// --- the candidate window: three months wide, in the configured zone --------
//
// Two separable things, both of which have been wrong here before:
//
//  * the WIDTH. A bare `setMonth(getMonth() - 3)` rolls FORWARD when the day
//    does not exist in the target month: 31 May becomes 31 February becomes
//    3 March, and the window comes out three days short.
//  * the ZONE. doc_date is written in config.timezone, so formatting either
//    end in UTC compares a local date against a UTC one. East of UTC that
//    silently drops the whole of today; west of UTC it shifts the floor by a
//    day. Same bug shape as the purge off-by-one.
//
// Both are checked against the REAL recentWindow() with the clock frozen, and
// every expected value below is read off the calendar rather than recomputed
// from the module's own arithmetic. An earlier version of these tests
// reimplemented the clamp inside the test and compared it to itself, so it
// passed whatever production did; and because the clamp only fires on the
// 29th-31st of a month, even calling the real function could only see the
// rollover on three days in thirty.

/**
 * Runs the REAL recentWindow() once per frozen instant, in one child process.
 *
 * Three things have to be pinned, or the expectations below only hold on the
 * machine and the day that wrote them:
 *
 *  - the clock. FrozenDate is installed before the module is imported;
 *    recentWindow() calls `new Date()` when it runs, so swapping the global
 *    is enough, and moving `fixed` between calls gives one process per zone
 *    rather than one per case.
 *  - the zone the arithmetic runs in (`getDate`, `setMonth`, `new Date(y, m,
 *    0)` are all machine-local), pinned with TZ.
 *  - the zone the two ends are formatted in, pinned in data/config.json.
 */
function windowsAt(timezone: string, instants: string[]): [string, string][] {
  const root = mkdtempSync(join(tmpdir(), "memex-window-"));
  windowSandboxes.push(root);
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(join(root, "data", "config.json"), JSON.stringify({ timezone }));
  const script = join(root, "probe.mjs");
  const moduleUrl = import.meta.url.replace("enrich-people.test.ts", "enrich-people.ts");
  writeFileSync(
    script,
    [
      "const RealDate = Date;",
      "let fixed = RealDate.now();",
      "class FrozenDate extends RealDate {",
      "  constructor(...args) { super(...(args.length === 0 ? [fixed] : args)); }",
      "  static now() { return fixed; }",
      "}",
      "globalThis.Date = FrozenDate;",
      `const m = await import(${JSON.stringify(moduleUrl)});`,
      "const out = [];",
      `for (const iso of ${JSON.stringify(instants)}) {`,
      "  fixed = RealDate.parse(iso);",
      "  out.push(m.recentWindow());",
      "}",
      "console.log(JSON.stringify(out));",
    ].join("\n"),
  );
  const res = spawnSync(process.execPath, ["--import", "tsx", script], {
    env: { ...process.env, MEMEX_ROOT: root, TZ: "UTC" },
    encoding: "utf8",
    cwd: WORKERS_PACKAGE_DIR,
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout.trim()) as [string, string][];
}

test("both ends of the candidate window are local dates", () => {
  // Two zones, each frozen at an instant where the local date differs from
  // the UTC one — which is the only time the difference shows at all. In both
  // cases formatting either end in UTC changes the number below.
  //
  // Kiritimati is UTC+14: 23:00 UTC on 30 May is already the 31st there, and
  // 23:00 UTC on 28 Feb is already 1 March.
  assert.deepEqual(
    windowsAt("Pacific/Kiritimati", ["2026-05-30T23:00:00Z"]),
    [["2026-03-01", "2026-05-31"]],
    "in UTC this would read 2026-02-28 .. 2026-05-30",
  );
  // Niue is UTC-11: 05:00 UTC on 31 May is still the 30th there, and 05:00
  // UTC on 28 Feb is still the 27th.
  assert.deepEqual(
    windowsAt("Pacific/Niue", ["2026-05-31T05:00:00Z"]),
    [["2026-02-27", "2026-05-30"]],
    "in UTC this would read 2026-02-28 .. 2026-05-31",
  );
});

test("the window is exactly three months wide at a month end", () => {
  // Off the calendar, not out of the code: three months back from the same
  // day of the month, and where that day does not exist in the target month,
  // the last day that does. The clock is frozen per case, so this reads the
  // same on 31 May and on 16 December.
  const instants = [
    "2026-05-31T12:00:00Z",
    "2026-07-31T12:00:00Z",
    "2026-12-31T12:00:00Z",
    "2024-05-31T12:00:00Z",
    "2026-03-31T12:00:00Z",
    "2026-01-15T12:00:00Z",
  ];
  assert.deepEqual(windowsAt("UTC", instants), [
    ["2026-02-28", "2026-05-31"], // Feb 2026 ends on the 28th — not 2026-03-03
    ["2026-04-30", "2026-07-31"], // not 2026-05-01
    ["2026-09-30", "2026-12-31"], // not 2026-10-01
    ["2024-02-29", "2024-05-31"], // leap February: the clamp lands on the 29th
    ["2025-12-31", "2026-03-31"], // December has a 31st, so the clamp must NOT fire
    ["2025-10-15", "2026-01-15"], // ordinary day, across the year boundary
  ]);
});

test("the refreshed row sorts after a carried clash row", () => {
  // Consumers of this file are last-write-wins on name: rebuildEntityProfiles
  // upserts one profile per (entity_type, entity_id) and access-requests
  // builds a byName map. A carried row is never refreshed, so if it landed
  // last a person promoted since the run that wrote it kept their old title
  // and old manager in the profile.
  const stale = person("Ada Okafor", "ada.okafor@example.com", {
    role: "Intern",
    reportsTo: "Old Boss",
  });
  const fresh = person("Ada Okafor", "ada@example.com", {
    role: "Staff Engineer",
    reportsTo: "New Boss",
  });
  const silence = console.warn;
  console.warn = () => {};
  let merged;
  try {
    merged = mergePeople([fresh], [stale]);
  } finally {
    console.warn = silence;
  }
  assert.ok(merged);
  assert.equal(merged.length, 2);
  assert.equal(merged.at(-1)?.role, "Staff Engineer", "the refreshed row must land last");
  assert.equal(merged.at(-1)?.reportsTo, "New Boss");
});
