import { test } from "node:test";
import assert from "node:assert/strict";
import { versionFrom } from "./setup.js";

/**
 * `pnpm bootstrap` fails the install when the globally installed qmd CLI does
 * not match the SDK version packages/shared pins, because the two share one
 * on-disk index and have to agree about its format.
 *
 * The check used to be `line.includes(pin)`. That is a substring test, so a
 * 2.5.30 CLI passed a 2.5.3 pin -- the one shape of mismatch a version check
 * exists to catch, reported as a green tick.
 */

test("versionFrom pulls the version out of qmd's --version line", () => {
  assert.equal(versionFrom("qmd 2.5.3 (179d450)"), "2.5.3");
  assert.equal(versionFrom("2.5.3"), "2.5.3");
  assert.equal(versionFrom("pnpm 11.17.0"), "11.17.0");
  assert.equal(versionFrom("v22.14.0"), "22.14.0");
});

test("a longer patch is not a match for a shorter pin", () => {
  // The whole point. 2.5.30 must not satisfy a 2.5.3 pin.
  assert.equal(versionFrom("qmd 2.5.30 (abc1234)"), "2.5.30");
  assert.notEqual(versionFrom("qmd 2.5.30 (abc1234)"), "2.5.3");
  assert.notEqual(versionFrom("qmd 12.5.3"), "2.5.3");
  // And the old check, for contrast -- this is the regression, not a worry:
  assert.equal("qmd 2.5.30 (abc1234)".includes("2.5.3"), true);
});

test("prerelease and build suffixes come back whole", () => {
  assert.equal(versionFrom("qmd 2.5.3-rc.1"), "2.5.3-rc.1");
  assert.equal(versionFrom("qmd 2.5.3+build.9"), "2.5.3+build.9");
});

test("a line with no version reads as absent, not as a mismatch", () => {
  // preflight() treats null as "could not compare" and warns, rather than
  // failing an install over a CLI that only prints a git hash.
  assert.equal(versionFrom("(version unknown)"), null);
  assert.equal(versionFrom("qmd build 179d450"), null);
  assert.equal(versionFrom(""), null);
});
