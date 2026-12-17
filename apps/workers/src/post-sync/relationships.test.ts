import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureSharedIsBuilt } from "../testing/shared-build.js";

/**
 * Attendee -> display-name resolution.
 *
 * `canonicalParticipant` exists because three spellings of one person were
 * reaching `relationships`, and `entity-profiles` queries by display name —
 * so `recentMeetings` was empty for everybody with no error anywhere.
 *
 * The regression these guard against is the fix for THAT: routing attendees
 * through `addressFromHeader` and falling back with `??`. The parser answers
 * `""`, not null, for anything that is not a single address, and `"" ?? raw`
 * is `""` — so every attendee Google hands over as a bare display name
 * (a guest with no address on their contact card, a room resource) became the
 * same empty person node. At the time nothing deleted relationship rows
 * outside purge, so it survived every rebuild; `replaceAllRelationships` has
 * since made the table a true rebuild, which is what bounds the damage of
 * getting this wrong again.
 */
ensureSharedIsBuilt();

// @memex/shared resolves PROJECT_ROOT at load, so this has to be set first.
const sandbox = mkdtempSync(join(tmpdir(), "memex-rel-test-"));
mkdirSync(join(sandbox, "data"), { recursive: true });
writeFileSync(join(sandbox, "data", "config.json"), "{}");
process.env.MEMEX_ROOT = sandbox;

// The sandbox has to outlive the dynamic import below, so it cannot be scoped
// to a test. Without this hook every run left a directory behind in tmpdir --
// 303 of them, ~50MB, had accumulated on the machine this was found on.
after(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

const { canonicalParticipant } = await import("./relationships.js");

const directory = new Map([
  ["ada.okafor@example.com", "Ada Okafor"],
  ["sam@example.com", "Sam Whitfield"],
]);

test("a known address resolves to the graph's display name", () => {
  assert.equal(canonicalParticipant("ada.okafor@example.com", directory), "Ada Okafor");
  assert.equal(canonicalParticipant("Ada O. <ada.okafor@example.com>", directory), "Ada Okafor");
  assert.equal(canonicalParticipant("  ADA.OKAFOR@EXAMPLE.COM  ", directory), "Ada Okafor");
});

test("a bare display name is kept, not blanked", () => {
  // The whole blocker: these used to come back as "".
  for (const raw of ["Ada Okafor", "Conference Room A", "Nina", "Projector (Level 3)"]) {
    assert.equal(canonicalParticipant(raw, directory), raw);
  }
});

test("an address we have no person for is kept verbatim", () => {
  assert.equal(canonicalParticipant("stranger@elsewhere.test", directory), "stranger@elsewhere.test");
  assert.equal(
    canonicalParticipant("Someone <stranger@elsewhere.test>", directory),
    "Someone <stranger@elsewhere.test>",
  );
});

test("headers the parser refuses fall back to the raw string", () => {
  // addressFromHeader returns "" for each of these. None may become "".
  for (const raw of [
    'quoted local part: "odd name"@example.com',
    "user@[192.0.2.1]",
    "a@b, c@d",
    "undisclosed-recipients:;",
  ]) {
    assert.equal(canonicalParticipant(raw, directory), raw);
  }
});

test("an empty attendee resolves to empty rather than throwing", () => {
  // The caller drops these instead of pushing an edge, rather than writing a
  // person node with an empty id. Resolution itself just reports "nothing
  // here" rather than inventing a name.
  assert.equal(canonicalParticipant("", directory), "");
  assert.equal(canonicalParticipant("   ", directory), "");
});
