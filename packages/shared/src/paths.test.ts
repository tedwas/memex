import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Each case needs its own config file, and getConfig() caches after the first
 * read — so every case gets a fresh sandbox AND a fresh module instance.
 */
async function loadWith(config: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), "memex-paths-test-"));
  sandboxes.push(root);
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(join(root, "data", "config.json"), JSON.stringify(config));
  process.env.MEMEX_ROOT = root;
  // The cache-buster is what makes the per-case config actually take effect.
  return (await import(`./paths.js?case=${sandboxes.length}`)) as typeof import("./paths.js");
}

const sandboxes: string[] = [];
after(() => {
  for (const s of sandboxes) rmSync(s, { recursive: true, force: true });
});

const BASE = { timezone: "America/New_York", retentionExemptSources: ["notes"] };

test("a per-source window set in the file wins", async () => {
  const { retentionYearsFor } = await loadWith({
    ...BASE,
    retentionYears: 2,
    retentionYearsBySource: { gmail: 1 },
  });
  assert.equal(retentionYearsFor("gmail"), 1);
});

test("setting one source does not drop the built-in default for another", async () => {
  // Replacing the map instead of merging it narrowed Drive from three years
  // to two, which the next `purge --commit` acts on by deleting a year.
  const { retentionYearsFor } = await loadWith({
    ...BASE,
    retentionYears: 2,
    retentionYearsBySource: { gmail: 1 },
  });
  assert.equal(retentionYearsFor("google-drive"), 3);
});

test("null puts a source back on the global window", async () => {
  // Because the defaults are merged over the file, DROPPING the key does not
  // hand the source back to the global: widening retentionYears to 5 would
  // otherwise leave Drive pinned at the built-in 3 and purge years 3-5 of it.
  // null is the only way to say "use the global", so it has to keep working.
  const { retentionYearsFor } = await loadWith({
    ...BASE,
    retentionYears: 5,
    retentionYearsBySource: { "google-drive": null },
  });
  assert.equal(retentionYearsFor("google-drive"), 5);
});

test("an empty map still leaves the built-in Drive window in place", async () => {
  // Documents the sharp edge rather than pretending it is not there: this is
  // the config that surprises people, and `purge` warns when it bites.
  const { retentionYearsFor } = await loadWith({
    ...BASE,
    retentionYears: 5,
    retentionYearsBySource: {},
  });
  assert.equal(retentionYearsFor("google-drive"), 3);
});

test("an exempt source has no window at all", async () => {
  const { retentionYearsFor } = await loadWith({
    ...BASE,
    retentionYears: 2,
    retentionYearsBySource: {},
  });
  assert.equal(retentionYearsFor("notes"), null);
});

test("exempting one more source does not un-exempt notes", async () => {
  // Replacement meant `["gmail"]` silently dropped "notes", and the next
  // `purge --commit` hard-deleted the one source that cannot be re-fetched
  // from Google. Nothing in the config hinted that adding would remove.
  const { retentionYearsFor } = await loadWith({
    timezone: "America/New_York",
    retentionYears: 2,
    retentionYearsBySource: {},
    retentionExemptSources: ["gmail"],
  });
  assert.equal(retentionYearsFor("notes"), null, "notes must stay exempt");
  assert.equal(retentionYearsFor("gmail"), null, "and the new one takes effect");
});

// --- retention validation ---------------------------------------------------
// These values drive HARD DELETES and config.json is hand-edited. `0` puts the
// horizon at now, so `purge --commit` treats the whole corpus as expired; a
// negative puts it in the FUTURE, deleting documents not yet written; and a
// non-number reaches `now - years * ...` as NaN, which compares false against
// everything and silently disables the ingest floor -- the unbounded Drive walk
// this project documents as its worst trap. A one-character typo must not be
// able to do any of that. Driven through a real config file rather than the
// helper, so these also prove the validation is actually wired into getConfig.

test("retentionYears: 0 falls back rather than expiring the whole corpus", async () => {
  const { retentionYearsFor, ingestFloorISO } = await loadWith({
    ...BASE,
    retentionYears: 0,
    retentionYearsBySource: {},
  });
  assert.equal(retentionYearsFor("gmail"), 2);
  // The horizon must be in the past, not at now.
  const now = Date.UTC(2026, 0, 1);
  const { floor } = ingestFloorISO("gmail", undefined, now);
  assert.ok(floor !== null && floor < new Date(now).toISOString(), `horizon was ${floor}`);
});

test("a negative retentionYears does not put the horizon in the future", async () => {
  const { retentionYearsFor, ingestFloorISO } = await loadWith({
    ...BASE,
    retentionYears: -1,
    retentionYearsBySource: {},
  });
  assert.equal(retentionYearsFor("gmail"), 2);
  const now = Date.UTC(2026, 0, 1);
  const { floor } = ingestFloorISO("gmail", undefined, now);
  assert.ok(floor !== null && floor < new Date(now).toISOString(), `horizon was ${floor}`);
});

test("a quoted retentionYears does not reach the horizon as NaN", async () => {
  const { retentionYearsFor } = await loadWith({
    ...BASE,
    retentionYears: "2",
    retentionYearsBySource: {},
  });
  assert.equal(retentionYearsFor("gmail"), 2);
});

test("a bad per-source window falls back without dropping the source", async () => {
  const { retentionYearsFor } = await loadWith({
    ...BASE,
    retentionYears: 2,
    retentionYearsBySource: { gmail: 0, "google-drive": 3 },
  });
  assert.equal(retentionYearsFor("gmail"), 2);
  assert.equal(retentionYearsFor("google-drive"), 3);
});

test("a per-source null still means 'use the global window'", async () => {
  // Documented behaviour, and the only way to put a source back on the global
  // after the built-in default pins it. Validation must not coerce it.
  const { retentionYearsFor } = await loadWith({
    ...BASE,
    retentionYears: 5,
    retentionYearsBySource: { "google-drive": null },
  });
  assert.equal(retentionYearsFor("google-drive"), 5);
});

// --- the fallback window and the explicit flag ------------------------------
// Both halves of this were wrong in a way that silently over-deleted: a bad
// per-source value fell back to the BUILT-IN 2 rather than the user's own
// global, AND the key stayed in explicitRetentionSources, which is exactly the
// flag purge uses to skip its narrower-than-global refusal. So a typo in one
// source's window produced a narrower delete horizon than the user set
// anywhere, with the safety net switched off for that source only.

test("a bad per-source value falls back to the user's global, not the built-in", async () => {
  const { retentionYearsFor } = await loadWith({
    ...BASE,
    retentionYears: 5,
    retentionYearsBySource: { gmail: "3" },
  });
  assert.equal(retentionYearsFor("gmail"), 5, "fell back to the built-in 2 instead of the global 5");
});

test("a source whose value failed validation is not treated as explicit", async () => {
  // purge skips its refusal for explicit sources, on the grounds that a human
  // typed that number. Nobody typed the fallback.
  const { getConfig } = await loadWith({
    ...BASE,
    retentionYears: 5,
    retentionYearsBySource: { gmail: "3", "google-drive": 3 },
  });
  const explicit = getConfig().explicitRetentionSources;
  assert.ok(!explicit.includes("gmail"), `gmail was still explicit: ${JSON.stringify(explicit)}`);
  assert.ok(explicit.includes("google-drive"), "a valid explicit value must still count");
});

test("a valid per-source value is untouched by the fallback logic", async () => {
  const { retentionYearsFor, getConfig } = await loadWith({
    ...BASE,
    retentionYears: 5,
    retentionYearsBySource: { gmail: 1 },
  });
  assert.equal(retentionYearsFor("gmail"), 1);
  assert.ok(getConfig().explicitRetentionSources.includes("gmail"));
});

// --- a typo must never narrow a window --------------------------------------
// Google Drive's built-in window is 3 years, the built-in global is 2. Falling
// a bad per-source value back to the global resolved Drive to 2 — narrower
// than the default the user never touched — and purge's refusal compares the
// resolved window against the global, so 2 >= 2 did not fire and the third
// year of Drive was deleted on the next `purge --commit`.

test("a bad per-source window falls back to the wider of built-in and global", async () => {
  const { validatedBySource } = await loadWith({ ...BASE });
  const silence = console.warn;
  console.warn = () => {};
  try {
    // Built-in 3 beats global 2.
    let got = validatedBySource({ "google-drive": "5" as unknown as number }, 2);
    assert.equal(got.windows["google-drive"], 3);
    assert.deepEqual(got.failed, ["google-drive"]);

    // Global 5 beats built-in 3.
    got = validatedBySource({ "google-drive": 0 }, 5);
    assert.equal(got.windows["google-drive"], 5);

    // A source with no built-in window falls back to the global.
    got = validatedBySource({ gmail: -1 }, 4);
    assert.equal(got.windows["gmail"], 4);

    // null still means "use the global", and is not a failure.
    got = validatedBySource({ gmail: null }, 4);
    assert.equal(got.windows["gmail"], null);
    assert.deepEqual(got.failed, []);

    // A good value is left exactly alone.
    got = validatedBySource({ "google-drive": 7 }, 2);
    assert.equal(got.windows["google-drive"], 7);
    assert.deepEqual(got.failed, []);
  } finally {
    console.warn = silence;
  }
});

test("the resolved Drive horizon is not narrowed by a typo", async () => {
  const silence = console.warn;
  console.warn = () => {};
  try {
    const { retentionYearsFor } = await loadWith({
      ...BASE,
      retentionYears: 2,
      retentionYearsBySource: { "google-drive": "5" },
    });
    // 2 before the fix, which purge would then have acted on without refusing.
    assert.equal(retentionYearsFor("google-drive"), 3);
    assert.equal(retentionYearsFor("gmail"), 2);
  } finally {
    console.warn = silence;
  }
});
