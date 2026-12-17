import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureSharedIsBuilt } from "./testing/shared-build.js";

/**
 * The gate that keeps the generated to-do list from telling you to go and ask
 * an executive for their meeting notes.
 *
 * `organiser` is `documents.author` for the calendar event, which is
 * `event.organizer.displayName ?? event.organizer.email` written through with
 * no normalising — free text, and for any invite that arrived from outside,
 * text a stranger chose. So the matching here has to cope with an address
 * sitting inside a longer string, which is exactly what a whitespace-only
 * boundary could not do.
 */
ensureSharedIsBuilt();

// @memex/shared resolves PROJECT_ROOT at load, so this has to be set first.
const sandbox = mkdtempSync(join(tmpdir(), "memex-access-test-"));
mkdirSync(join(sandbox, "data"), { recursive: true });
writeFileSync(
  join(sandbox, "data", "config.json"),
  JSON.stringify({ identity: { name: "You", email: "you@corp.com", domain: "corp.com" } }),
);
// A symlink to /dev/null: writes succeed, chmod comes back EPERM. That is how
// the chmod-after-write failure below is forced without needing a file owned
// by somebody else.
symlinkSync("/dev/null", join(sandbox, "access-requests.md"));
process.env.MEMEX_ROOT = sandbox;

after(() => rmSync(sandbox, { recursive: true, force: true }));

const { isBlocked, writeAccessRequests } = await import("./access-requests.js");
const { recordInaccessibleNote } = await import("@memex/shared/server");

const blocked = new Set(["ceo@corp.com", "sam@corp.com", "jane.doe@corp.com"]);

test("a bare address organiser is blocked", () => {
  assert.equal(isBlocked("ceo@corp.com", blocked), true);
  assert.equal(isBlocked("CEO@CORP.COM", blocked), true);
});

test("an address inside a display name is blocked, brackets and parens alike", () => {
  // The regression. `event.organizer.displayName` is free text, and these two
  // are how an address ordinarily appears inside one — Outlook and ICS
  // interop produce both. Requiring whitespace on each side of the address
  // matched neither, so the CEO's meetings went back onto the list of people
  // to go and ask.
  for (const organiser of [
    "Alex Chen <ceo@corp.com>",
    "Alex Chen (ceo@corp.com)",
    "Chen, Alex <CEO@corp.com>",
    "<ceo@corp.com>",
    "Alex Chen [ceo@corp.com]",
    "Alex Chen; ceo@corp.com",
    '"ceo@corp.com"',
  ]) {
    assert.equal(isBlocked(organiser, blocked), true, organiser);
  }
});

test("a whitespace-separated address is still blocked", () => {
  // What the old boundary did handle. It must keep working.
  assert.equal(isBlocked("Alex Chen ceo@corp.com", blocked), true);
});

test("a longer address that merely contains a blocked one is not blocked", () => {
  // The reason this is a boundary at all rather than `includes`. Each of these
  // is a different person.
  for (const organiser of [
    "awesam@corp.com",
    "Awesam Roe <awesam@corp.com>",
    "sam@corp.com.au",
    "Sam Roe <sam@corp.com.au>",
    "xceo@corp.com",
    "ceo@corp.community",
  ]) {
    assert.equal(isBlocked(organiser, blocked), false, organiser);
  }
});

test("an organiser who is nobody on the list is not blocked", () => {
  assert.equal(isBlocked("Priya Raman", blocked), false);
  assert.equal(isBlocked("priya@corp.com", blocked), false);
  assert.equal(isBlocked(null, blocked), false);
});

test("a blank list entry does not block everybody", () => {
  // `"".includes("")` is true, which once put every note into the excluded
  // count under a report line claiming they all belonged to executives.
  //
  // The fixtures matter, and "Priya Raman" alone is not enough: an empty
  // needle is zero-width, so it only matches where the boundaries allow, and
  // between two letters they never do. Dropping the length guard left that
  // name unblocked and the test green while the bug was wide open. What an
  // empty needle DOES slip between is a boundary character and anything that
  // is not an address character — every one of these is an organiser string
  // this project actually produces: a surname-first display name, a name with
  // a parenthesised team, and a name that picked up a double space. Each one
  // fails if `if (needle.length === 0) continue;` is deleted.
  const withBlank = new Set(["", "   ", "ceo@corp.com"]);
  for (const organiser of [
    "Priya Raman",
    "Chen, Alex",
    "Alex Chen (product)",
    "Alex Chen [contractor]",
    "Priya  Raman",
    "Raman; Priya",
    "Priya Raman <>",
    'Priya "Pri" Raman',
    "Standup: Priya Raman",
  ]) {
    assert.equal(isBlocked(organiser, withBlank), false, organiser);
  }
  assert.equal(isBlocked("Alex Chen <ceo@corp.com>", withBlank), true);
});

test("a bare-token list entry blocks the address built from it", () => {
  // The regression that made this a boundary problem rather than a boundary
  // tidy-up. `privacy.neverRequestFrom` is hand-written and unvalidated, and
  // a list name is the natural thing to put in it. The previous boundary
  // counted `@` as part of the address on BOTH sides, so `exec-team` refused
  // to match `exec-team@corp.com` — the entry still sat in the config looking
  // like protection while blocking nothing at all. Failing to block is the
  // harmful direction here: it is what puts "go and ask the exec team" on a
  // generated to-do list.
  // Lowercase, because that is what `offLimits()` hands this function: it
  // maps privacy.neverRequestFrom through `toLowerCase()` before building the
  // set, and the matcher relies on it rather than carrying an `i` flag.
  const byToken = new Set(["exec-team", "ada okafor"]);
  for (const organiser of [
    "exec-team@corp.com",
    "EXEC-TEAM@CORP.COM",
    "Exec Team <exec-team@corp.com>",
    "Exec Team (exec-team@corp.com)",
    "exec-team",
    "Ada Okafor",
    "Ada Okafor <ada.okafor@corp.com>",
  ]) {
    assert.equal(isBlocked(organiser, byToken), true, organiser);
  }
  // Still a token boundary, not a substring: these are different mailboxes
  // and different people.
  for (const organiser of [
    "exec-teams@corp.com",
    "x-exec-team@corp.com",
    "Not-exec-team <not-exec-team@corp.com>",
    "Ada Okaforo",
    "Zada Okafor",
  ]) {
    assert.equal(isBlocked(organiser, byToken), false, organiser);
  }
});

test("a trailing sentence period does not unblock an address", () => {
  // The other half of the same bug. `.` counted as an address character on
  // the right, so an address at the end of a sentence stopped matching, while
  // `jane@corp.com.au` — genuinely somebody else — had to keep not matching.
  // Only the character AFTER the dot tells those apart.
  assert.equal(isBlocked("Organised by jane@corp.com.", blocked), false);
  const withJane = new Set(["jane@corp.com"]);
  assert.equal(isBlocked("Organised by jane@corp.com.", withJane), true);
  assert.equal(isBlocked("jane@corp.com.", withJane), true);
  assert.equal(isBlocked("Jane Doe <jane@corp.com>.", withJane), true);
  assert.equal(isBlocked("jane@corp.com.au", withJane), false);
  assert.equal(isBlocked("Jane Roe <jane@corp.com.au>", withJane), false);
});

test("an adversarial organiser string does not hang the matcher", () => {
  // `organiser` is `event.organizer.displayName` — third-party text with no
  // length cap, and this runs once per blocklist entry per note. entities.ts
  // had to bound its lookarounds because the unbounded form walked the whole
  // address-character run back from every position and went quadratic: 200 KB
  // of `@al.al.al…` did not finish in two minutes. The boundaries here are
  // fixed single characters, which is what keeps that from coming back. This
  // test fails loudly if someone reintroduces a variable-length lookaround.
  const haystack = `@${"al.".repeat(70_000)}`.slice(0, 200_000);
  const many = new Set(["exec-team", "al@corp.com", "jane.doe@corp.com", "al"]);
  const started = process.hrtime.bigint();
  assert.equal(isBlocked(haystack, many), false);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(elapsedMs < 2_000, `200KB organiser took ${elapsedMs.toFixed(1)}ms`);
});

test("a display name matching the local part is blocked", () => {
  assert.equal(isBlocked("jane doe", blocked), true);
  assert.equal(isBlocked("Jane Doe", blocked), true);
});

test("a chmod that cannot be applied does not lose the output saying where the file went", () => {
  // The file is written first and tightened second, so a throwing chmod takes
  // the console lines naming the destination with it and leaves the file
  // sitting there unannounced. `tighten` warns and carries on; a bare
  // `chmodSync` throws. OUT here is a symlink to /dev/null, so the write
  // succeeds and the chmod comes back EPERM.
  recordInaccessibleNote({
    file_id: "file-1",
    title: "Notes by Gemini",
    meeting_title: "Weekly sync",
    meeting_date: "2026-11-02",
    organizer: "Priya Raman",
    last_error: "403",
  });

  const lines: string[] = [];
  const log = console.log;
  const warn = console.warn;
  console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  console.warn = () => {};
  try {
    writeAccessRequests();
  } finally {
    console.log = log;
    console.warn = warn;
  }

  assert.match(lines.join("\n"), /Wrote 1 entries across 1 organisers to:/);
  assert.ok(
    lines.some((l) => l.includes(join(sandbox, "access-requests.md"))),
    `destination never printed: ${JSON.stringify(lines)}`,
  );
});

/**
 * Plus-addressing routes to the same mailbox at Gmail, Outlook and Fastmail,
 * so `exec-team+alerts@corp.com` reaches whoever `exec-team` reaches. A `+`
 * ending a bare token therefore has to keep the match, not break it --
 * failing to block is the harmful direction for a blocklist, and this is the
 * same shape of hole as the `@` one, just narrower.
 */
test("plus-addressing does not route around a bare-token entry", () => {
  const byToken = new Set(["exec-team"]);
  for (const organiser of [
    "exec-team+alerts@corp.com",
    "Exec Team <exec-team+calendar@corp.com>",
  ]) {
    assert.equal(isBlocked(organiser, byToken), true, organiser);
  }
  // Still a different list, not a tag on ours.
  assert.equal(isBlocked("exec-teams@corp.com", byToken), false);
});

/**
 * isBlocked lowercases the ENTRY as well as the organiser.
 *
 * offLimits() happens to lowercase what it puts in the set today, so this is
 * invisible in production -- but isBlocked is exported, and the failure mode
 * for a caller that skips that step is silent fail-open: the entry matches
 * nothing and the note is listed as somebody to go and ask. People write
 * names in config with capitals, so this is the likely spelling, not an
 * exotic one.
 */
test("a mixed-case entry still blocks, whoever built the set", () => {
  const raw = new Set(["Ada Okafor", "CEO@Corp.com"]);
  assert.equal(isBlocked("ada okafor", raw), true);
  assert.equal(isBlocked("Ada Okafor <ada@corp.com>", raw), true);
  assert.equal(isBlocked("ceo@corp.com", raw), true);
  assert.equal(isBlocked("Priya Raman", raw), false);
});
