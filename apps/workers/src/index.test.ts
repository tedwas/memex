import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ensureSharedIsBuilt } from "./testing/shared-build.js";

/**
 * `parseArgs` guards four things, and the comment above each one describes a
 * bug that already shipped: a `--dry-run --commit` that deleted depending on
 * flag order, a `--limt 5` typo that ran an unbounded sync, a `--since
 * 2026-13-45` that reached Google as a literal, and a `--limit` that accepted
 * NaN and negatives. All four could be deleted with the suite green.
 *
 * Tested through the real CLI rather than by exporting the function. index.ts
 * calls `main()` at module scope, so importing it runs it — and the seam that
 * would make it importable (a `main()` guarded by an entry-point check) is a
 * change to how the binary starts, which is more production surface than these
 * assertions are worth. The child is the CLI a user actually types.
 *
 * Every case uses `help` as the command, so a parse that WRONGLY succeeds
 * prints usage and exits 0 rather than starting a sync against the sandbox.
 */

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(PACKAGE_DIR, "src", "index.ts");

// index.ts imports @memex/shared/server, which resolves to dist.
ensureSharedIsBuilt();

const sandbox = mkdtempSync(join(tmpdir(), "memex-cli-test-"));
mkdirSync(join(sandbox, "data", "notes"), { recursive: true });
writeFileSync(join(sandbox, "data", "config.json"), "{}");

after(() => rmSync(sandbox, { recursive: true, force: true }));

function runCliIn(root: string, ...args: string[]): { status: number | null; output: string } {
  const res = spawnSync(process.execPath, ["--import", "tsx", ENTRY, ...args], {
    cwd: PACKAGE_DIR,
    // MEMEX_ROOT so that a parse which wrongly succeeds cannot touch the real
    // corpus, and so .env.local is not read from the developer's checkout.
    env: { ...process.env, MEMEX_ROOT: root },
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: res.status, output: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

function runCli(...args: string[]): { status: number | null; output: string } {
  return runCliIn(sandbox, ...args);
}

/** A parse that should have been refused but was not: exit 0, and the usage text. */
function assertRejected(args: string[], pattern: RegExp, why: string): void {
  const { status, output } = runCli(...args);
  assert.equal(
    status,
    1,
    `\`sync ${args.join(" ")}\` exited ${status}, so the flags were ACCEPTED. ${why}\n` +
      `Output:\n${output.slice(0, 600)}`,
  );
  assert.match(output, pattern, `rejected, but not for the stated reason. ${why}`);
}

test("--commit and --dry-run together are refused, whichever order they come in", () => {
  // `--dry-run` used to set commit = false, so the winner was whichever came
  // last: `purge --dry-run --commit` deleted and `purge --commit --dry-run`
  // did not. Both orders, because a one-order test passes for a parser that
  // has merely swapped which flag wins.
  for (const order of [
    ["help", "--dry-run", "--commit"],
    ["help", "--commit", "--dry-run"],
  ]) {
    assertRejected(
      order,
      /contradict/,
      "`purge` would then delete or not delete depending on flag order, which is how " +
        "a dry run deleted the corpus once already.",
    );
  }
});

test("an unrecognised flag is a usage error, not a silently dropped one", () => {
  // `--limt 5` used to parse as nothing at all: the flag was dropped and the
  // stray `5` went nowhere, so a 5-document smoke test ran an unbounded sync.
  assertRejected(
    ["help", "--limt", "5"],
    /Unknown option "--limt"/,
    "a typo in --limit then runs an UNBOUNDED sync instead of the smoke test that was typed.",
  );
});

test("--since must be a real calendar date, not merely YYYY-MM-DD shaped", () => {
  // The shape test alone let "2026-13-45" through. Gmail and Chat re-check it
  // and throw; Drive and Calendar pass it to files.list and events.list as a
  // literal and come back with an opaque Google 400.
  for (const bogus of ["2026-13-45", "2026-02-30"]) {
    assertRejected(
      ["help", "--since", bogus],
      /--since must be a real YYYY-MM-DD date/,
      `"${bogus}" would reach Google as a literal and fail there, if at all.`,
    );
  }

  // The control: a real date must still parse, or the assertions above would
  // pass for a parser that rejects every --since it is given.
  const { status, output } = runCli("help", "--since", "2026-02-28");
  assert.equal(status, 0, `a real --since date was refused:\n${output.slice(0, 600)}`);
});

test("--limit takes a positive integer, and nothing else", () => {
  // `--limit=abc` ran with NaN and `--limit=-5` ran with -5. Both halves of
  // the check are pinned: a non-integer and a non-positive one.
  for (const bad of ["abc", "0", "-5", "1.5"]) {
    assertRejected(
      ["help", "--limit", bad],
      /--limit needs a positive integer/,
      `--limit ${bad} otherwise reaches the agents as ${bad === "abc" ? "NaN" : bad}, ` +
        "where a falsy or negative limit means no limit at all.",
    );
  }

  const { status, output } = runCli("help", "--limit", "5");
  assert.equal(status, 0, `a valid --limit was refused:\n${output.slice(0, 600)}`);
});

// --- reset-cursor google-drive refuses without --accept-removal-loss --------

/**
 * `clearSyncCursor` is a one-way door for Drive, and for Drive only.
 *
 * Drive reports a removal through `changes.list` exactly once, from the page
 * token it is asked about. Clearing the cursor throws that token away, and the
 * next Drive run takes the backfill path, which fetches a FRESH start page
 * token. So a file a colleague unshared, or deleted, since the last successful
 * sync is never reported to this machine again: `cascadeRemovals` never runs
 * for it, and it stays in SQLite, in the exported markdown store and in search
 * results until it ages past the 3-year Drive horizon — or forever, if pinned.
 *
 * The other three sources re-read their window on a backfill, so clearing
 * their cursor costs time and nothing else. They are tested here so that a
 * guard written too broadly (`||` instead of `&&`, say) is caught: refusing
 * everything would pass a Drive-only test and break the documented recovery
 * path in docs/RESTORE.md.
 *
 * Every assertion here reads the STORED CURSOR back out of the sandbox
 * database, not just the exit code. The exit code says the CLI complained; the
 * cursor says whether the data survived, and that is the whole point.
 */

/** Sandboxes created per test, torn down together at the end of the file. */
const cursorRoots: string[] = [];

after(() => {
  for (const root of cursorRoots) rmSync(root, { recursive: true, force: true });
});

/** An empty sandbox MEMEX_ROOT. No database yet, so no sync_state rows either. */
function makeRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `memex-reset-${label}-`));
  cursorRoots.push(root);
  mkdirSync(join(root, "data", "notes"), { recursive: true });
  writeFileSync(join(root, "data", "config.json"), "{}");
  return root;
}

/**
 * Write one `sync_state` row per entry. A null value inserts the row with
 * `last_cursor` NULL — a source that has been reset already, which is a
 * different state from having no row at all, and the guard must read both
 * as "nothing to lose".
 *
 * Seeded through a CHILD PROCESS rather than by importing @memex/shared here:
 * PROJECT_ROOT is resolved once, when @memex/shared loads, so a root chosen
 * after that import is ignored and the REAL corpus is what gets written.
 * `cwd: PACKAGE_DIR` is what lets `-e` resolve the bare specifier at all, and
 * the rows travel in the environment so no value has to survive shell quoting.
 */
function seedState(root: string, rows: Record<string, string | null>): void {
  const res = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      'const s = await import("@memex/shared/server");' +
        'for (const [t, c] of Object.entries(JSON.parse(process.env.MEMEX_TEST_ROWS))) {' +
        '  s.updateSyncState(t, { last_cursor: c, status: "idle" });' +
        "}",
    ],
    {
      env: { ...process.env, MEMEX_ROOT: root, MEMEX_TEST_ROWS: JSON.stringify(rows) },
      encoding: "utf8",
      cwd: PACKAGE_DIR,
    },
  );
  assert.equal(
    res.status,
    0,
    `could not seed the sandbox cursors, so nothing below proves anything:\n` +
      `${res.stdout ?? ""}${res.stderr ?? ""}`,
  );
}

/** A sandbox whose database already holds a non-null cursor per source. */
function seededRoot(label: string): string {
  const root = makeRoot(label);
  seedState(root, {
    "google-drive": "cursor-for-google-drive",
    gmail: "cursor-for-gmail",
    "google-chat": "cursor-for-google-chat",
    "google-calendar": "cursor-for-google-calendar",
  });
  return root;
}

/** The cursor as it stands in the sandbox database right now. */
function storedCursor(root: string, source: string): string | null {
  const res = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      'const s = await import("@memex/shared/server");' +
        `process.stdout.write("CURSOR:" + JSON.stringify(s.getSyncState(${JSON.stringify(source)})?.last_cursor ?? null));`,
    ],
    { env: { ...process.env, MEMEX_ROOT: root }, encoding: "utf8", cwd: PACKAGE_DIR },
  );
  const m = /CURSOR:(.*)$/.exec(res.stdout ?? "");
  assert.ok(m, `could not read ${source}'s cursor back:\n${res.stdout ?? ""}${res.stderr ?? ""}`);
  return JSON.parse(m[1]!) as string | null;
}

test("--accept-removal-loss is a flag parseArgs knows, and it changes nothing else", () => {
  // Deleting the `--accept-removal-loss` branch from parseArgs does not fail
  // quietly: the flag falls through to the unknown-option guard, and the one
  // documented way to reset Drive's cursor becomes a usage error. So the flag
  // being RECOGNISED is worth pinning on its own, separately from what it does.
  for (const args of [
    ["help", "--accept-removal-loss"],
    // After another flag, and before one, because a branch inserted in the
    // wrong place in the if-chain can swallow the argument that follows it.
    ["help", "--limit", "5", "--accept-removal-loss"],
    ["help", "--accept-removal-loss", "--limit", "5"],
  ]) {
    const { status, output } = runCli(...args);
    assert.equal(status, 0, `\`sync ${args.join(" ")}\` was refused:\n${output.slice(0, 600)}`);
    assert.doesNotMatch(
      output,
      /Unknown option/,
      `\`sync ${args.join(" ")}\` reported an unknown option, so parseArgs has no branch for it.`,
    );
  }

  // And the default. Observable only through the guard, because nothing prints
  // the parsed value — but it is the half that matters: a flag initialised to
  // `true` makes the refusal unreachable and the guard decorative.
  const root = seededRoot("default");
  const bare = runCliIn(root, "reset-cursor", "google-drive");
  assert.equal(
    bare.status,
    1,
    "reset-cursor google-drive was allowed with no flag, so acceptRemovalLoss did not " +
      `default to false:\n${bare.output.slice(0, 600)}`,
  );
});

test("reset-cursor google-drive refuses without the flag, and the cursor survives", () => {
  const root = seededRoot("refuse");
  const before = storedCursor(root, "google-drive");
  assert.equal(before, "cursor-for-google-drive", "the sandbox was not seeded as expected");

  const { status, output } = runCliIn(root, "reset-cursor", "google-drive");

  assert.equal(
    status,
    1,
    "reset-cursor google-drive exited 0 with no flag. A launchd or CI wrapper reads the " +
      `exit code, so a refusal reported as success is a refusal nobody sees.\n${output.slice(0, 600)}`,
  );
  assert.match(output, /refusing/, `refused, but not for the stated reason:\n${output.slice(0, 600)}`);

  // The assertion the exit code cannot make. When a colleague unshares a file
  // and someone then runs `reset-cursor google-drive`, the page token that
  // would have reported that removal has to still be here — Drive will not
  // report it a second time, and the unshared file would otherwise stay in
  // the index and in search results until it ages out, or forever if pinned.
  assert.equal(
    storedCursor(root, "google-drive"),
    "cursor-for-google-drive",
    "the Drive cursor was cleared despite the refusal, so the pending removals are gone " +
      "and no later run can recover them.",
  );
});

test("reset-cursor google-drive --accept-removal-loss does clear the cursor", () => {
  const root = seededRoot("accept");

  const { status, output } = runCliIn(
    root,
    "reset-cursor",
    "google-drive",
    "--accept-removal-loss",
  );

  assert.equal(status, 0, `the opt-in was refused anyway:\n${output.slice(0, 600)}`);
  assert.match(
    output,
    /cursor cleared/,
    `exited 0 without saying it cleared anything:\n${output.slice(0, 600)}`,
  );
  // The control for the test above: without this, a guard that refused every
  // reset-cursor — or a `clearSyncCursor` that had stopped clearing — would
  // leave the suite green while the documented recovery path did nothing.
  assert.equal(
    storedCursor(root, "google-drive"),
    null,
    "exit 0 and `cursor cleared` on stdout, but the cursor is still in the database.",
  );
});

for (const [label, seed] of [
  // Two different ways to have nothing to lose, and the guard reads the cursor
  // through `getSyncState(...)?.last_cursor ?? null`, which folds them
  // together. Both are pinned because only one of them exercises the `?.`.
  ["no sync_state row at all", null],
  ["a row whose cursor is already NULL", { "google-drive": null }],
  // The third way, and the one that is NOT folded together by `?? null`: an
  // EMPTY STRING. An interrupted Drive backfill deliberately leaves the cursor
  // unarmed, and it writes "" rather than NULL to do it -- `isEmptyCursor` and
  // `docs/RESTORE.md`'s `COALESCE(last_cursor,'')=''` both treat that as the
  // incomplete state. `?? null` does not, because "" is not nullish, so
  // without the explicit `=== "" ? null` the guard saw a real page token and
  // refused. The operator was then told to run a multi-hour full backfill to
  // consume removals that cannot exist, because an unarmed cursor never held
  // any.
  ["a row whose cursor is the empty string", { "google-drive": "" }],
] as const) {
  // The guard folds all three into "nothing to lose", but the REPORT does not
  // fold "" into "had no cursor to clear" -- it quotes the old value instead.
  // That is deliberate and documented at the call site: Calendar's empty
  // cursor is the string "{}", which held no position either, so a blanket
  // "cleared" would promise a change that did not happen. Quoting is the
  // honest form, and for Drive an unarmed "" genuinely does mean the next run
  // is a full backfill, so the note that follows it is true as well.
  const expectedReport =
    seed && seed["google-drive"] === "" ? /cursor cleared \(was ""\)/ : /had no cursor to clear/;
  test(`reset-cursor google-drive is NOT refused when there is ${label}`, () => {
    // Refusing when there is no page token to throw away is friction for a
    // no-op, and it teaches the habit of always passing --accept-removal-loss
    // — which is the habit that loses the removals on the run that matters.
    // So the refusal is gated on the cursor actually existing.
    const root = makeRoot("nocursor");
    if (seed) seedState(root, seed);
    // Exactly what this case seeded, not just "falsy": the three states are
    // stored differently (absent row, NULL, "") and the point of the loop is
    // that the guard folds all three, so a fixture check that blurred them
    // would let a regression in that folding pass.
    assert.equal(
      storedCursor(root, "google-drive"),
      seed ? seed["google-drive"] : null,
      `the fixture was supposed to leave Drive with ${label}`,
    );

    const { status, output } = runCliIn(root, "reset-cursor", "google-drive");

    assert.equal(
      status,
      0,
      "reset-cursor google-drive was refused with no cursor to lose. Nothing is at risk " +
        `here, and a refusal trains the operator to reach for the flag by reflex.\n${output.slice(0, 600)}`,
    );
    assert.match(
      output,
      expectedReport,
      "exited 0 but did not report accurately what it found, so it is either claiming a " +
        `backfill it will not do or hiding one it will:\n${output.slice(0, 600)}`,
    );
    assert.doesNotMatch(
      output,
      /refusing/,
      `exited 0 while still printing the refusal:\n${output.slice(0, 600)}`,
    );
  });
}

for (const source of ["gmail", "google-chat", "google-calendar"]) {
  test(`reset-cursor ${source} still clears with no flag — Drive is the only one guarded`, () => {
    // These three re-read their window on a backfill, so clearing their cursor
    // costs time and nothing else. docs/RESTORE.md tells an operator to run
    // exactly this to recover a wedged source; a guard widened to every source
    // would break that while a Drive-only test stayed green.
    const root = seededRoot(source);
    const { status, output } = runCliIn(root, "reset-cursor", source);

    assert.equal(
      status,
      0,
      `reset-cursor ${source} was refused. It has no once-only removal feed to lose, and ` +
        `RESTORE.md tells operators to run it:\n${output.slice(0, 600)}`,
    );
    assert.equal(
      storedCursor(root, source),
      null,
      `reset-cursor ${source} exited 0 but left the cursor in place, so the backfill it ` +
        "promises will not happen.",
    );
  });
}

// --- --force-export, and the schedule that must refuse it -------------------

/**
 * `--force-export` is only visible from outside through something that READS
 * `opts.forceExport`, so these run the CLI far enough for a reader to speak.
 *
 * `schedule` is that reader, and it is also the one this flag has to be kept
 * away from: it runs every 15 minutes, and a forced re-export rewrites every
 * exported file on every cycle, so the embed pass behind it never catches up.
 * It strips the flag for the same reason it strips `--since`, which had no
 * test of its own — so both strips are pinned here together.
 *
 * The evidence is the notes agent, not the warning line alone. Notes is the
 * only source that needs no Google credentials, so it is the only one that
 * actually runs here, and `written`/`unchanged` on the line it prints is the
 * base-class hash skip — which is exactly what the flag turns off. Deleting
 * the strip and leaving the warning therefore still fails.
 */

const scheduleSandbox = mkdtempSync(join(tmpdir(), "memex-schedule-test-"));
mkdirSync(join(scheduleSandbox, "data", "notes"), { recursive: true });
// A real identity, unlike the `{}` config above: the notes agent stamps the
// author from it and refuses to run without one, and a source that refuses
// prints no fetched/written line to assert on.
writeFileSync(
  join(scheduleSandbox, "data", "config.json"),
  JSON.stringify({
    timezone: "America/New_York",
    identity: { name: "Test User", email: "test@example.com" },
    retentionYears: 2,
    retentionYearsBySource: {},
    retentionExemptSources: ["notes"],
  }),
);
writeFileSync(
  join(scheduleSandbox, "data", "notes", "force-export-note.md"),
  "A note whose bytes never change, so only --force-export can rewrite it.\n",
);

after(() => rmSync(scheduleSandbox, { recursive: true, force: true }));

/** `[notes] fetched=1 written=0 unchanged=1 …` — the line that carries the evidence. */
const NOTES_LINE = /\[notes\] fetched=(\d+) written=(\d+) unchanged=(\d+)/;

/**
 * Runs `schedule` until the notes agent has reported one cycle, then stops it.
 *
 * `schedule` never returns — it syncs, sleeps 15 minutes and goes again — so
 * the only way to see what it did with the options it was handed is to watch
 * its output and kill it. The notes line is printed after that agent's run
 * has committed, so nothing is lost by stopping there.
 *
 * GOOGLE_CLIENT_ID/SECRET are removed from the child's environment so the
 * four Google agents fail in `googleClient()` before they touch the network
 * or the Keychain. A developer who has them exported would otherwise have
 * these tests make real API calls.
 */
type ScheduleWatch = {
  /** MEMEX_ROOT for the child, so no cycle can touch the real corpus. */
  root: string;
  /** The line that says the cycle has got as far as this test cares about. */
  until: RegExp;
  /** How long to keep reading after `until`. Default: stop at once. */
  settleMs?: number;
  /**
   * Ignore everything up to and including this, for matching AND for the
   * `cycle` the caller gets back.
   *
   * The scheduler's first cycle is always the `runAll` one, and it logs the
   * same lines as the cycle under test. Without this, every assertion about
   * the `else` branch is satisfiable by `runAll`.
   */
  notBefore?: RegExp;
  /** Probe switches. Merged UNDER MEMEX_ROOT, which is never overridable. */
  env?: NodeJS.ProcessEnv;
  /** Register the resolve hook, so index.ts gets the scripted Drive agent. */
  probe?: boolean;
  args?: string[];
};

type ScheduleRun = {
  output: string;
  /** `output` from `notBefore` onwards — the cycle the test is actually about. */
  cycle: string;
  /**
   * Was the loop still standing when we stopped it?
   *
   * `schedule` is supposed to log a failed cycle and go round again. A cycle
   * that takes the process down instead means every later cycle simply never
   * happens, and on this machine the launchd job is the only thing that would
   * notice — hours later, if at all.
   */
  aliveAtStop: boolean;
};

/**
 * Run `schedule` until it says what we are waiting for, then stop it.
 *
 * `schedule` never returns — it syncs, sleeps 15 minutes and goes again — so
 * the only way to see what a cycle did is to watch its output and kill it.
 *
 * GOOGLE_CLIENT_ID/SECRET are removed from the child's environment so the
 * four Google agents fail in `googleClient()` before they touch the network
 * or the Keychain. A developer who has them exported would otherwise have
 * these tests make real API calls.
 */
function watchSchedule(watch: ScheduleWatch): Promise<ScheduleRun> {
  // Annotated, not inferred: spreading process.env gives an object whose only
  // KNOWN property is MEMEX_ROOT, and `delete` on an unknown one is a type
  // error. ProcessEnv's properties are all optional, which is what delete wants.
  const env: NodeJS.ProcessEnv = { ...process.env, ...watch.env, MEMEX_ROOT: watch.root };
  delete env.GOOGLE_CLIENT_ID;
  delete env.GOOGLE_CLIENT_SECRET;

  const argv = [
    "--import",
    "tsx",
    ...(watch.probe ? ["--import", pathToFileURL(REGISTER_PROBE).href] : []),
    ENTRY,
    "schedule",
    "--no-embed",
    ...(watch.args ?? []),
  ];

  return new Promise<ScheduleRun>((resolve, reject) => {
    const child = spawn(process.execPath, argv, { cwd: PACKAGE_DIR, env });
    let out = "";
    // Everything the caller is allowed to look at. Empty until `notBefore`
    // has been seen, so nothing an earlier cycle printed can satisfy anything.
    const cycle = (): string => {
      if (!watch.notBefore) return out;
      const m = watch.notBefore.exec(out);
      return m ? out.slice(m.index + m[0].length) : "";
    };
    let reached = false;
    let stopped = false;
    let aliveAtStop = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new Error(
          `schedule never printed ${watch.until}` +
            `${watch.notBefore ? ` after ${watch.notBefore}` : ""}:\n${out.slice(0, 6000)}`,
        ),
      );
    }, 150_000);
    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      // Read BEFORE the signal, or this records what we just did to it.
      aliveAtStop = child.exitCode === null && child.signalCode === null;
      child.kill("SIGTERM");
    };
    const take = (buf: Buffer): void => {
      out += buf.toString();
      const seen = cycle();
      if (!reached && watch.until.test(seen)) {
        reached = true;
        setTimeout(stop, watch.settleMs ?? 0);
      }
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve({ output: out, cycle: cycle(), aliveAtStop });
    });
  });
}

function runScheduleCycle(...args: string[]): Promise<string> {
  return watchSchedule({ root: scheduleSandbox, until: NOTES_LINE, args }).then((r) => r.output);
}

/** fetched / written / unchanged, as the notes agent reported them. */
function notesCounts(output: string): { written: string; unchanged: string } {
  const m = NOTES_LINE.exec(output);
  assert.ok(m, `the notes agent never reported a run:\n${output.slice(0, 2000)}`);
  return { written: m[2]!, unchanged: m[3]! };
}

before(async () => {
  // Seed: one cycle writes the note, so every cycle after it sees the same
  // bytes and the same hash. Without this the assertions below could not tell
  // a forced re-export from a first export.
  const seeded = notesCounts(await runScheduleCycle());
  assert.equal(seeded.written, "1", "the seeding cycle should have written the note");
});

test("--force-export is a flag parseArgs knows, and it is set only when given", async () => {
  // Deleting `opts.forceExport = true` from parseArgs leaves `--force-export`
  // parsing perfectly happily — it is in the flag list either way, so it is
  // never an unknown option and the CLI still exits 0. The only thing that
  // changes is that nothing downstream ever sees it, which is a flag that
  // silently does nothing. schedule's refusal is the first reader, and it
  // prints before any syncing starts.
  assert.match(
    await runScheduleCycle("--force-export"),
    /ignoring --force-export/,
    "schedule never saw opts.forceExport, so parseArgs dropped the flag on the floor.",
  );

  // The other direction: a parser that sets it unconditionally would make
  // every ordinary run re-export the whole corpus.
  assert.doesNotMatch(
    await runScheduleCycle(),
    /ignoring --force-export/,
    "forceExport was set on a run that never asked for it.",
  );
});

test("schedule strips --force-export and --since rather than running with them", async () => {
  const out = await runScheduleCycle("--force-export", "--since", "2026-01-01");

  assert.match(out, /ignoring --since/, "the --since strip stopped warning");
  assert.match(out, /ignoring --force-export/, "the --force-export strip stopped warning");

  // The part a warning cannot prove. If the strip is deleted and only the
  // console.warn is kept, `opts` still carries forceExport into every agent
  // of every cycle: the note's bytes have not changed since the seeding run,
  // so `written=1` here means the schedule re-exported it anyway.
  const { written, unchanged } = notesCounts(out);
  assert.equal(
    written,
    "0",
    "schedule re-exported an unchanged document, so --force-export survived the strip " +
      "and every 15-minute cycle would rewrite the whole corpus.",
  );
  assert.equal(unchanged, "1", "the note should have been skipped as unchanged");
});

// --- the removal cascade on the paths where something throws ----------------

/**
 * What is reachable from here, and what is not.
 *
 * `removalsFrom`, `cascadeQuietly` and the per-source try/catch are not
 * exported, and index.ts calls `main()` at module scope so importing it runs
 * it. The only source that ever reports a removal is Drive, and it reports
 * one by walking `changes.list` with real credentials. So the obvious test —
 * run `sync google-drive` in a sandbox with no credentials — proves nothing:
 * the agent dies in `googleClient()` having collected no removals, the
 * cascade is handed an empty list, and every mutation below survives it.
 *
 * What makes it reachable is a resolve hook registered in the CHILD, ahead of
 * the real modules. It swaps `./agents/google-drive.js` for a scripted agent
 * (one document, a list of removed ids, then optionally a throw), and swaps
 * `@memex/shared/server`, `./post-sync/index.js` and `./purge.js` for shims
 * that can be told to throw on command. ONLY the imports made by
 * `src/index.ts` are redirected, so every other module in the run — purge
 * included, when it is not the thing under test — is the real one. The base
 * class, SQLite, the purge and the CLI entry point are all production code.
 *
 * The evidence is the sandbox database, not the log line: the scripted
 * document is written by the walk, and it has to be GONE when the run ends.
 */

/** The file id the scripted Drive agent reports as unshared. */
const REMOVED_ID = "probe-unshared-file";

/**
 * A suffix unique to THIS process, baked into every probe filename.
 *
 * The paths used to be fixed, and the cost was a flaky gate: two runs of this
 * file in one checkout -- `pnpm test` while a watcher is up, two agents, a
 * background run that outlived its turn -- delete each other's fixtures
 * mid-run, and the symptom is a pile of
 * `ERR_MODULE_NOT_FOUND: .cascade-probe-register.mjs` naming no cause. An
 * earlier comment here argued templating the names was "more moving parts
 * than the problem is worth". That trade went bad: it cost a reviewer an
 * afternoon, cost an audit a second one, and in between it was quietly
 * miscounting a release gate as 12 failures. It is one interpolation per
 * name, so it is now templated.
 *
 * Still `.*-probe-*.mjs`, which is what .gitignore matches, and still inside
 * the package: ESM resolves a bare specifier from the importing file's
 * directory, so a shim in a temp dir could not import `@memex/shared/server`
 * at all, and the redirect targets below resolve against `src/index.ts`
 * rather than against wherever we would rather put them.
 */
const PROBE = `${process.pid}-${randomBytes(3).toString("hex")}`;
const probeFile = (stem: string): string => `.cascade-probe-${PROBE}-${stem}.mjs`;

const REGISTER_PROBE = join(PACKAGE_DIR, probeFile("register"));

/** Probe scripts, written into the package and removed at the end of the file. */
const PROBE_FILES: Record<string, string> = {
  [REGISTER_PROBE]: [
    'import { register } from "node:module";',
    `register("./src/${probeFile("hooks")}", import.meta.url);`,
  ].join("\n"),

  // tsx's own resolve hook runs first and has already rewritten ".js" to
  // ".ts" by the time this one sees the specifier, so both spellings are
  // matched. The parent check keeps the swap to index.ts's own imports.
  [join(PACKAGE_DIR, "src", probeFile("hooks"))]: [
    "const REDIRECTS = [",
    `  [/agents\\/google-drive\\.(js|ts)$/, "./agents/${probeFile("drive")}"],`,
    `  [/agents\\/base\\.(js|ts)$/, "./${probeFile("base")}"],`,
    `  [/^@memex\\/shared\\/server$/, "./${probeFile("shared")}"],`,
    `  [/post-sync\\/index\\.(js|ts)$/, "./${probeFile("post-sync")}"],`,
    `  [/\\/purge\\.(js|ts)$|^\\.\\/purge\\.(js|ts)$/, "./${probeFile("purge")}"],`,
    "];",
    "export async function resolve(specifier, context, nextResolve) {",
    '  const parent = context.parentURL ?? "";',
    "  if (/\\/src\\/index\\.(ts|js)$/.test(parent)) {",
    "    for (const [pattern, target] of REDIRECTS) {",
    "      if (pattern.test(specifier)) return nextResolve(target, context);",
    "    }",
    "  }",
    "  return nextResolve(specifier, context);",
    "}",
  ].join("\n"),

  // The real SyncAgent, driven the way the Drive agent drives it: a document
  // with a page cursor, then the ids that page reported removed, then the
  // failure. Everything the base class does with those — the flush in the
  // catch, the cursor commit, the attach to the error — is production code.
  [join(PACKAGE_DIR, "src", "agents", probeFile("drive"))]: [
    'import { SyncAgent } from "./base.js";',
    'const ids = JSON.parse(process.env.MEMEX_PROBE_DRIVE_REMOVALS ?? "[]");',
    'const mode = process.env.MEMEX_PROBE_DRIVE_MODE ?? "throw";',
    'const flushThrows = process.env.MEMEX_PROBE_FLUSH === "throw";',
    "export class GoogleDriveAgent extends SyncAgent {",
    '  sourceType = "google-drive";',
    "  reported = [];",
    "  failed = false;",
    "  readsAfterFailure = 0;",
    '  cursorFromSince() { return ""; }',
    // base.ts's catch reads this TWICE: once for attachRemovedSourceIds, then
    // again inside flush(). Throwing on the second read is how this probe
    // reproduces a flush() that fails without disturbing the attach -- and it
    // has to be a count rather than a flag, because the attach has to succeed
    // or index.ts never learns the ids at all and the test proves nothing.
    "  removedSourceIds() {",
    "    if (!flushThrows || !this.failed) return this.reported;",
    "    this.readsAfterFailure += 1;",
    "    if (this.readsAfterFailure >= 2) {",
    "      throw new Error('scripted flush failure: the queue write inside base.ts did not land');",
    "    }",
    "    return this.reported;",
    "  }",
    "  async *fetchDocuments() {",
    "    yield {",
    "      sourceId: process.env.MEMEX_PROBE_REMOVED_ID,",
    '      title: "A file a colleague unshared",',
    '      content: "the body of the file that is about to stop being shared",',
    '      date: "2026-01-02",',
    '      cursor: "P1",',
    "    };",
    "    this.reported.push(...ids);",
    "    this.failed = true;",
    '    if (mode === "throw") throw new Error("scripted drive failure after the removals page");',
    "  }",
    "}",
  ].join("\n"),

  /**
   * `sleep`, and the reason the scheduled tests at the bottom need it.
   *
   * `schedule` starts with `lastFull = 0`, so `Date.now() - lastFull` clears
   * two hours on the very first comparison and cycle ONE always takes the
   * `runAll` path. The `else` branch -- seven cycles out of eight in real
   * life, and the branch the bug lived in -- is first reached on cycle TWO,
   * fifteen real minutes later. Shortening only the FIRST sleep gets there
   * in a second and then leaves the loop sleeping for real, so cycle two is
   * the last thing that happens and the database can be read without a third
   * cycle racing to re-write the document that was just purged.
   *
   * The boundary line it prints is what lets a test read cycle two's output
   * on its own. Both cycles sync the same scripted agent and log the same
   * lines, so without it an assertion about the `else` branch is satisfied by
   * `runAll` -- which is exactly how the first draft of these tests passed
   * with the guard deleted.
   */
  [join(PACKAGE_DIR, "src", probeFile("base"))]: [
    'export * from "./agents/base.js";',
    'import { sleep as real } from "./agents/base.js";',
    "let cycles = 0;",
    "export async function sleep(ms) {",
    '  if (process.env.MEMEX_PROBE_FAST_SLEEP !== "1") return real(ms);',
    "  const n = ++cycles;",
    "  console.log(`probe: cycle boundary ${n}`);",
    "  return real(n === 1 ? 50 : ms);",
    "}",
  ].join("\n"),

  // `export *` leaves out any name the module exports itself, so these three
  // re-export everything untouched and override exactly one function each.
  // MEMEX_PROBE_QMD_UPDATE_FROM picks WHICH call throws, counting from 1, and
  // the scheduled tests need it. `schedule` only sets `lastFull` AFTER
  // `runAll` returns, so a first cycle that throws leaves it at 0 and every
  // later cycle takes the `runAll` path again — a run scripted to fail from
  // the first call never reaches the `else` branch at all.
  [join(PACKAGE_DIR, "src", probeFile("shared"))]: [
    'export * from "@memex/shared/server";',
    'import { qmdUpdate as real } from "@memex/shared/server";',
    "let calls = 0;",
    "export async function qmdUpdate(opts) {",
    "  calls += 1;",
    '  const from = Number(process.env.MEMEX_PROBE_QMD_UPDATE_FROM ?? "1");',
    '  if (process.env.MEMEX_PROBE_QMD_UPDATE === "throw" && calls >= from)',
    '    throw new Error("scripted qmd-update failure");',
    "  return real(opts);",
    "}",
  ].join("\n"),

  [join(PACKAGE_DIR, "src", probeFile("post-sync"))]: [
    'export * from "./post-sync/index.js";',
    'import { runPostSync as real } from "./post-sync/index.js";',
    "export async function runPostSync() {",
    '  if (process.env.MEMEX_PROBE_POST_SYNC === "throw")',
    '    throw new Error("scripted post-sync failure");',
    "  return real();",
    "}",
  ].join("\n"),

  [join(PACKAGE_DIR, "src", probeFile("purge"))]: [
    'export * from "./purge.js";',
    'import { purge as real } from "./purge.js";',
    "export async function purge(opts) {",
    '  if (process.env.MEMEX_PROBE_PURGE === "throw")',
    '    throw new Error("scripted purge failure");',
    "  return real(opts);",
    "}",
  ].join("\n"),
};

for (const [path, source] of Object.entries(PROBE_FILES)) writeFileSync(path, source);
after(() => {
  for (const path of Object.keys(PROBE_FILES)) rmSync(path, { force: true });
});

/** A sandbox with a real identity, so the notes agent runs rather than refusing. */
function cascadeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "memex-cascade-"));
  cursorRoots.push(root);
  mkdirSync(join(root, "data", "notes"), { recursive: true });
  writeFileSync(
    join(root, "data", "config.json"),
    JSON.stringify({
      timezone: "America/New_York",
      identity: { name: "Test User", email: "test@example.com" },
      retentionYears: 2,
      retentionYearsBySource: { "google-drive": 3 },
      retentionExemptSources: ["notes"],
    }),
  );
  return root;
}

type Scripted = {
  /** Does the scripted Drive agent throw after reporting its removals? */
  drive: "throw" | "succeed";
  qmdUpdate?: "throw";
  /** First `qmdUpdate` call that throws, counting from 1. Default: the first. */
  qmdUpdateFrom?: number;
  postSync?: "throw";
  purge?: "throw";
  /**
   * What the scripted Drive agent reports removed. Defaults to the one id.
   *
   * `[]` is a run that found nothing new, which is the case the retry queue
   * exists for; a repeated id is one Drive offered twice.
   */
  removals?: readonly string[];
  /**
   * Make the agent's own queue write fail, leaving index.ts as the only
   * thing that can still queue the ids. See the test at the bottom.
   */
  flush?: "throw";
};

/**
 * The probe switches alone — no MEMEX_ROOT, no process.env.
 *
 * Shared by the one-shot CLI runs below and by the scheduled runs at the
 * bottom of the file, so both drive the same scripted agent off the same
 * three variables rather than two copies that can drift apart.
 */
function scriptedEnv(scripted: Scripted): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    MEMEX_PROBE_DRIVE_MODE: scripted.drive,
    MEMEX_PROBE_DRIVE_REMOVALS: JSON.stringify(scripted.removals ?? [REMOVED_ID]),
    MEMEX_PROBE_REMOVED_ID: REMOVED_ID,
  };
  if (scripted.qmdUpdate) env.MEMEX_PROBE_QMD_UPDATE = scripted.qmdUpdate;
  if (scripted.qmdUpdateFrom) env.MEMEX_PROBE_QMD_UPDATE_FROM = String(scripted.qmdUpdateFrom);
  if (scripted.postSync) env.MEMEX_PROBE_POST_SYNC = scripted.postSync;
  if (scripted.purge) env.MEMEX_PROBE_PURGE = scripted.purge;
  if (scripted.flush) env.MEMEX_PROBE_FLUSH = scripted.flush;
  return env;
}

/**
 * `root` is how a SECOND run is pointed at the first one's database.
 *
 * The queue tests below are all two-run stories — a run that fails to apply a
 * removal, then a later run that has to pick it up — and they are only stories
 * at all if both runs share a MEMEX_ROOT. Defaulted to a fresh sandbox so
 * every existing single-run caller is unchanged.
 */
function runScripted(
  command: string,
  scripted: Scripted,
  root: string = cascadeRoot(),
): { status: number | null; output: string; root: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, ...scriptedEnv(scripted), MEMEX_ROOT: root };
  // The other three agents must die in googleClient() before they touch the
  // network or the Keychain, the same way the schedule tests above arrange it.
  delete env.GOOGLE_CLIENT_ID;
  delete env.GOOGLE_CLIENT_SECRET;

  const res = spawnSync(
    process.execPath,
    ["--import", "tsx", "--import", pathToFileURL(REGISTER_PROBE).href, ENTRY, command, "--no-embed"],
    { cwd: PACKAGE_DIR, env, encoding: "utf8", timeout: 180_000 },
  );
  return { status: res.status, output: `${res.stdout ?? ""}${res.stderr ?? ""}`, root };
}

/** Drive documents still in the sandbox database. */
function driveDocIds(root: string): string[] {
  const res = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      'const s = await import("@memex/shared/server");' +
        'const rows = s.getDB().prepare("SELECT source_id FROM documents WHERE source_type = ?")' +
        '  .all("google-drive");' +
        'process.stdout.write("DOCS:" + JSON.stringify(rows.map((r) => r.source_id)));',
    ],
    { env: { ...process.env, MEMEX_ROOT: root }, encoding: "utf8", cwd: PACKAGE_DIR },
  );
  const m = /DOCS:(.*)$/.exec(res.stdout ?? "");
  assert.ok(m, `could not read the sandbox documents back:\n${res.stdout ?? ""}${res.stderr ?? ""}`);
  return JSON.parse(m[1]!) as string[];
}

/**
 * The scripted document was written by the walk and is gone by the end.
 *
 * Both halves matter. `drive revoked: 1` only appears if the purge was handed
 * the id AND found a row for it, so a walk that never wrote the document
 * would fail here rather than passing on an empty cascade.
 */
function assertCascaded(result: { output: string; root: string }, why: string): void {
  assert.match(
    result.output,
    /drive revoked:\s+1/,
    `${why}\nThe purge never saw the removed id.\n${result.output.slice(-1500)}`,
  );
  assert.deepEqual(
    driveDocIds(result.root),
    [],
    `${why}\nThe unshared document is still in SQLite, and Drive will not report it again.`,
  );
}

test("a Drive run that throws cascades the removals it had already read", () => {
  // The measured case: the page that reported the removal is behind the
  // committed cursor by the time the walk falls over, so these ids are the
  // last time this machine will ever hear about that file.
  const result = runScripted("google-drive", { drive: "throw" });

  assert.equal(result.status, 1, `the sync failure stopped being reported:\n${result.output.slice(-1500)}`);
  assert.match(
    result.output,
    /scripted drive failure/,
    `the original error did not reach the operator:\n${result.output.slice(-1500)}`,
  );
  assertCascaded(result, "`sync google-drive` threw and its removals were dropped.");
});

test("a Drive run that SUCCEEDED keeps its removals when qmd-update then throws", () => {
  // The agent finished, so the ids are on the result and the error carries
  // none. Reading the error unconditionally here overwrites a successful
  // run's removals with an empty list — the same bug one layer out.
  const result = runScripted("google-drive", { drive: "succeed", qmdUpdate: "throw" });

  assert.equal(result.status, 1, `the qmd-update failure stopped being reported:\n${result.output.slice(-1500)}`);
  assert.match(result.output, /scripted qmd-update failure/);
  assert.match(
    result.output,
    /\[google-drive\] fetched=1 written=1/,
    `the scripted agent did not run, so nothing below proves anything:\n${result.output.slice(-1500)}`,
  );
  assertCascaded(result, "The agent succeeded and qmd-update threw, and the removals were lost.");
});

test("sync all cascades the removals of a Drive run that rejected", () => {
  // `runAll` sees a rejected settled outcome rather than a SyncResult, so the
  // ids are only reachable through the error. Mapping just the fulfilled
  // outcomes silently drops every removal of a failed Drive run.
  const result = runScripted("all", { drive: "throw" });

  assert.equal(result.status, 1, `a rejected source stopped failing the command:\n${result.output.slice(-1500)}`);
  assertCascaded(result, "`sync all` dropped the removals of the Drive run that rejected.");
});

test("sync all cascades even when post-sync throws before the cascade", () => {
  // qmdUpdate and runPostSync sit between the walk and the cascade. Either
  // one throwing used to skip the cascade entirely, which loses the removals
  // of a run that otherwise went perfectly.
  const result = runScripted("all", { drive: "succeed", postSync: "throw" });

  assert.equal(result.status, 1, `the post-sync failure stopped being reported:\n${result.output.slice(-1500)}`);
  assert.match(result.output, /scripted post-sync failure/);
  assertCascaded(result, "post-sync threw between the walk and the cascade, and the removals went with it.");
});

test("a cascade that fails on the error path does not replace the sync failure", () => {
  // Two failures racing to be the one the operator sees. The sync failure is
  // the one that explains why the run stopped, so the cascade's own error is
  // logged and swallowed — but only here, on the way out of another failure.
  const result = runScripted("google-drive", { drive: "throw", purge: "throw" });

  assert.equal(result.status, 1);
  assert.match(
    result.output,
    /removal cascade failed: scripted purge failure/,
    `the cascade failure was not reported at all:\n${result.output.slice(-1500)}`,
  );
  assert.match(
    result.output,
    /scripted drive failure/,
    "the cascade's error replaced the sync failure, which is the one that says why the " +
      `run stopped:\n${result.output.slice(-1500)}`,
  );
});

// --- the scheduler's NON-full cycle, which is seven cycles out of eight -----

/**
 * `pnpm sync schedule` runs every 15 minutes and takes the `runAll` path only
 * every two hours. The other seven cycles out of eight take the `else` branch,
 * and that branch had no test at all — which is how a real bug lived there:
 * `qmdUpdate` sat between the walk and the removal cascade unguarded, so a
 * failing index update silently dropped the cycle's Drive removals.
 *
 * Why that is permanent rather than merely annoying. Drive reports a removal
 * through `changes.list` exactly once, from the page token it is asked about,
 * and the walk commits that token. Skip the cascade and the document stays in
 * SQLite, in data/qmd-store/ and in search results for the whole three-year
 * Drive window — forever if it is pinned. The scheduler's outer catch logs
 * `[schedule] cycle failed:` and sleeps, so nothing ever retries it. The file
 * a colleague unshared, or deleted, goes on being searchable.
 *
 * Same probe as the one-shot tests above: a scripted Drive agent that writes
 * one document and reports it removed, with the real SyncAgent, real SQLite,
 * real purge and the real CLI entry point underneath. The evidence is the
 * sandbox database — `drive revoked: 1` AND the document actually gone — not
 * a log line, because a log line is what the bug already had.
 */

/**
 * Cycle one has finished and the loop has gone to sleep.
 *
 * Everything before this is `runAll`, which has a guard of its own; reading
 * past it is the whole reason the boundary line exists.
 */
const CYCLE_ONE_DONE = /probe: cycle boundary 1\n/;

/**
 * Cycle TWO has finished — the `else` branch ran to the end and the loop
 * reached its sleep again. Everything that cycle did, cascade included, is
 * already in the output by the time this appears.
 */
const CYCLE_TWO_DONE = /probe: cycle boundary 2/;

function runScheduledScripted(scripted: Scripted): Promise<ScheduleRun & { root: string }> {
  const root = cascadeRoot();
  return watchSchedule({
    root,
    probe: true,
    env: { ...scriptedEnv(scripted), MEMEX_PROBE_FAST_SLEEP: "1" },
    notBefore: CYCLE_ONE_DONE,
    until: CYCLE_TWO_DONE,
    // Long enough to catch a loop that fell over just after the cycle, and
    // harmless: only the FIRST sleep is shortened, so nothing is running.
    settleMs: 1_000,
  }).then((run) => ({ ...run, root }));
}

/**
 * Cycle two really was the `else` branch, and not `runAll` wearing its clothes.
 *
 * The two cycles log almost the same lines, and `schedule` falls back to
 * `runAll` more readily than it looks — it sets `lastFull` only after `runAll`
 * RETURNS, so one throwing cycle pins the loop on the full path indefinitely.
 * These two markers are what tell them apart: only `runAll` logs a rejected
 * source, and only `runAll` runs post-sync. Without this check a test about
 * the `else` branch passes on `runAll`'s guard — which is exactly what the
 * first draft of these three did, with the guard under test deleted.
 */
function assertElseBranch(run: ScheduleRun): void {
  assert.ok(
    run.cycle.length > 0,
    `the scheduler never reached a second cycle:\n${run.output.slice(-3000)}`,
  );
  // `[post-sync] done`, not `[entity-profiles]` — the PURGE rebuilds those
  // aggregates too, so the inner lines appear on both paths and only the
  // wrapper line is `runAll`'s alone.
  //
  // `FAILED:` used to be part of this discriminator and is NOT any more: the
  // else branch now logs rejected sources the same way `runAll` does, which
  // was the point of that change — a Drive walk failing in a 15-minute cycle
  // used to be completely silent. So the line no longer tells the two paths
  // apart, and leaving it here would have made this assertion fail for the
  // one reason that is good news.
  assert.doesNotMatch(
    run.cycle,
    /\[post-sync\] done/,
    "the second cycle ran post-sync, so it took the `runAll` " +
      `path and nothing below says anything about the else branch:\n${run.output.slice(-3000)}`,
  );
}

test("a scheduled cycle whose qmd-update throws still cascades, and the loop survives", async () => {
  // The bug, exactly. The walk wrote the document and committed the page
  // token that reported it removed; the index update then fell over. Before
  // the fix the cascade was never reached and the outer catch swallowed the
  // error, so the only trace was one line in a log nobody reads.
  // `qmdUpdateFrom: 2` so cycle ONE — always `runAll` — succeeds and sets
  // `lastFull`. Only then does cycle two take the branch under test.
  const run = await runScheduledScripted({
    drive: "succeed",
    qmdUpdate: "throw",
    qmdUpdateFrom: 2,
  });

  assertElseBranch(run);
  assert.match(
    run.cycle,
    /\[google-drive\] fetched=1 written=1/,
    `the scripted Drive agent did not re-write the document in cycle two:\n${run.output.slice(-3000)}`,
  );
  assert.match(
    run.cycle,
    /\[schedule\] cycle failed: .*scripted qmd-update failure/,
    `the second cycle did not fail the way this test scripted it:\n${run.output.slice(-3000)}`,
  );

  assertCascaded(
    { output: run.cycle, root: run.root },
    "qmd-update threw in the scheduler's 15-minute cycle and took the cycle's Drive " +
      "removals with it. Drive offers each removal once, the page token is already " +
      "committed, and the outer catch logs and sleeps rather than retrying — so the " +
      "unshared file stays in SQLite, in data/qmd-store/ and in search results for the " +
      "rest of the 3-year Drive window, or forever if it is pinned.",
  );

  assert.equal(
    run.aliveAtStop,
    true,
    "the scheduler exited on a failed cycle instead of logging it and going round again. " +
      `Every later cycle then never happens and the corpus quietly stops syncing:\n${run.output.slice(-3000)}`,
  );
});

test("a scheduled cycle whose qmd-update SUCCEEDS cascades the removal too", async () => {
  // The other half, and not redundant: moving the cascade into the catch
  // block alone would pass the test above and leave the ordinary cycle — the
  // one that runs all day — never cascading anything at all.
  const run = await runScheduledScripted({ drive: "succeed" });

  assertElseBranch(run);
  assert.match(
    run.cycle,
    /\[google-drive\] fetched=1 written=1/,
    `the scripted Drive agent did not re-write the document in cycle two:\n${run.output.slice(-3000)}`,
  );
  assert.doesNotMatch(
    run.cycle,
    /\[schedule\] cycle failed:/,
    `this cycle was supposed to succeed outright:\n${run.output.slice(-3000)}`,
  );

  assertCascaded(
    { output: run.cycle, root: run.root },
    "a perfectly ordinary scheduled cycle did not cascade its Drive removals, so an " +
      "unshared file survives every one of the seven cycles in eight that take this branch.",
  );

  assert.equal(
    run.aliveAtStop,
    true,
    `the scheduler exited after a clean cycle:\n${run.output.slice(-3000)}`,
  );
});

test("a scheduled cycle cascades the removals of a Drive run that REJECTED", async () => {
  // `removalsFrom` reads the ids off the error for a rejected run, because a
  // run that threw still consumed its page token. Mapping only the fulfilled
  // outcomes drops every removal of a failed Drive run — and for Drive,
  // falling over partway through a long walk is a routine path, not an
  // exotic one.
  //
  // Note what is NOT asserted. This branch logs no per-source failure at all,
  // unlike `runAll`, so "scripted drive failure" appears nowhere in cycle
  // two's output. The database is the only witness there is.
  const run = await runScheduledScripted({ drive: "throw" });

  // Cycle two logs NOTHING for Drive here: the agent threw, and this branch
  // does not log a rejected source the way `runAll` does. `drive revoked: 1`
  // is the only sign the walk ran at all — the purge counts rows it found,
  // so a count of one means the document was written and then removed.
  assertElseBranch(run);
  assertCascaded(
    { output: run.cycle, root: run.root },
    "the Drive agent rejected after reporting a removal and the scheduled cycle dropped " +
      "it. Those ids were the last time this machine will ever hear about that file.",
  );

  assert.equal(
    run.aliveAtStop,
    true,
    `a rejected source took the scheduler down with it:\n${run.output.slice(-3000)}`,
  );
});

// --- the pending_removals retry queue, as index.ts wires it up --------------

/**
 * What the queue is for, and why a log line is not enough.
 *
 * Drive reports a file removal through `changes.list` exactly once, from the
 * page token it is asked about, and the walk commits that token as it goes.
 * So a removal id is SPENT the moment it is read. Before `pending_removals`
 * existed, the only thing between "spent" and "deleted" was one in-process
 * `await`: a purge that threw lost the id with one log line, nothing retried,
 * and the document a colleague unshared stayed in SQLite, in
 * `data/qmd-store/` and in search results for the rest of the 3-year Drive
 * window — forever if pinned. That is a privacy problem, not an untidiness.
 *
 * `packages/shared/src/sqlite.test.ts` already pins the accessors themselves.
 * What is tested here is the WIRING in `cascadeRemovals`: that the ids are
 * recorded BEFORE the purge, that the queue — not this run's findings — is
 * what gets purged, that it is cleared only once the purge returns, and that
 * a run which never touched Drive leaves it alone.
 *
 * Same probe as the cascade tests above: a scripted Drive agent that writes
 * one document and reports it removed, with the real SyncAgent, real SQLite,
 * the real purge and the real CLI entry point underneath. The evidence is the
 * sandbox database on both sides — the `pending_removals` rows AND the
 * document — because the log says only what the code meant to do.
 */

/**
 * A queued id that no document was ever written for.
 *
 * Stands in for an id whose document is already gone by the time the retry
 * runs: a purge that deleted some of its batch and then threw leaves exactly
 * this shape behind, and so does a second run of a batch that succeeded. From
 * the purge's side the two are the same thing — a revocation id that matches
 * no row — which is the case that has to be a no-op rather than an error or a
 * row that is retried for ever.
 */
const ALREADY_GONE_ID = "probe-already-deleted-file";

/**
 * The Drive ids sitting in `pending_removals` right now.
 *
 * Read through a child process for the same reason `driveDocIds` is:
 * PROJECT_ROOT resolves once when @memex/shared loads, so a root chosen after
 * that import is ignored and it is the REAL corpus that gets read.
 */
function pendingIds(root: string): string[] {
  const res = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      'const s = await import("@memex/shared/server");' +
        'process.stdout.write("PENDING:" + JSON.stringify(s.pendingRemovals("google-drive")));',
    ],
    { env: { ...process.env, MEMEX_ROOT: root }, encoding: "utf8", cwd: PACKAGE_DIR },
  );
  const m = /PENDING:(.*)$/.exec(res.stdout ?? "");
  assert.ok(m, `could not read the removal queue back:\n${res.stdout ?? ""}${res.stderr ?? ""}`);
  return (JSON.parse(m[1]!) as string[]).slice().sort();
}

/** How many ids the purge was actually handed, as the purge itself reports them. */
function reportedToPurge(output: string): number {
  const m = /drive revocation cascade: (\d+) id\(s\) reported/.exec(output);
  assert.ok(m, `the revocation purge never ran:\n${output.slice(-1500)}`);
  return Number(m[1]);
}

test("a purge that throws leaves the removal queued and the document in place", () => {
  // The whole reason the table exists. `recordPendingRemovals` runs BEFORE
  // the purge, so the id outlives a purge that falls over. Move that call
  // below the purge — which looks tidier, and is how this was first written —
  // and the id is written only on the path where it was never at risk.
  const result = runScripted("google-drive", { drive: "succeed", purge: "throw" });

  assert.equal(
    result.status,
    1,
    `a purge that threw on the success path stopped failing the command:\n${result.output.slice(-1500)}`,
  );
  assert.match(
    result.output,
    /scripted purge failure/,
    `the purge did not fail the way this test scripted it:\n${result.output.slice(-1500)}`,
  );

  // The control: the walk really did write the document, so there was
  // something for the purge to have deleted and did not.
  assert.deepEqual(
    driveDocIds(result.root),
    [REMOVED_ID],
    `the purge deleted the document after all, so nothing here is about a failed purge:\n${result.output.slice(-1500)}`,
  );

  assert.deepEqual(
    pendingIds(result.root),
    [REMOVED_ID],
    "the purge threw and the removal id went with it. Drive offers each removal exactly " +
      "once and the page token is already committed, so no later run will ever hear " +
      "about that file again and the unshared document stays searchable.",
  );
});

test("a later run that reports NO new removals still retries the queued one", () => {
  // The queue is the source of truth, not this run's findings. Gating the
  // purge on `fresh` is the obvious-looking shortcut and it quietly turns the
  // queue into a write-only table: the run that failed is by definition the
  // run that had the ids, and Drive will not offer them a second time.
  const first = runScripted("google-drive", { drive: "succeed", purge: "throw" });
  assert.equal(first.status, 1, `the seeding run was supposed to fail:\n${first.output.slice(-1500)}`);
  assert.deepEqual(
    pendingIds(first.root),
    [REMOVED_ID],
    "nothing was queued by the first run, so the retry below proves nothing",
  );

  // A run that finds nothing new — which is what the next Drive sync after a
  // failed purge looks like, because the removal has already been consumed.
  const second = runScripted("google-drive", { drive: "succeed", removals: [] }, first.root);

  assert.equal(
    second.status,
    0,
    `the retry run failed outright:\n${second.output.slice(-1500)}`,
  );
  assert.equal(
    reportedToPurge(second.output),
    1,
    "the retry run purged nothing, so the queue is never worked and an unshared document " +
      `stays in the index for the rest of the 3-year Drive window:\n${second.output.slice(-1500)}`,
  );
  assertCascaded(
    { output: second.output, root: first.root },
    "a run reporting no new removals did not retry the outstanding queue.",
  );
  assert.deepEqual(
    pendingIds(first.root),
    [],
    "the retry applied the removal but left it queued, so every future run purges it again.",
  );
});

test("a purge that returns empties the queue, so nothing is retried for ever", () => {
  // The other half of the ordering. `clearPendingRemovals` runs only once the
  // purge has RETURNED; dropping it leaves a row that is re-purged on every
  // run for the life of the database, and `pnpm sync status` reports a
  // backlog that never clears.
  const result = runScripted("google-drive", { drive: "succeed" });

  assert.equal(result.status, 0, `an ordinary Drive run failed:\n${result.output.slice(-1500)}`);
  assertCascaded(result, "`sync google-drive` did not purge the removal it reported.");
  assert.deepEqual(
    pendingIds(result.root),
    [],
    "the purge succeeded and the id is still queued, so it is retried on every run from " +
      "now on and the pending count in `pnpm sync status` never comes back down.",
  );
});

test("the same id reported twice is queued once, and reaches the purge once", () => {
  // Both ways a duplicate arrives: twice within one run's removals, and again
  // on a later run while the first copy is still outstanding. Either one
  // growing the batch means a retry after a long outage hands the purge a
  // list that gets longer every cycle.
  const first = runScripted(
    "google-drive",
    { drive: "succeed", purge: "throw", removals: [REMOVED_ID, REMOVED_ID] },
  );
  assert.equal(first.status, 1, `the seeding run was supposed to fail:\n${first.output.slice(-1500)}`);
  assert.deepEqual(
    pendingIds(first.root),
    [REMOVED_ID],
    "one id reported twice in a single run was queued more than once.",
  );

  // Reported AGAIN while the first copy is still queued, and this time it
  // goes through.
  const second = runScripted("google-drive", { drive: "succeed" }, first.root);

  assert.equal(second.status, 0, `the retry run failed outright:\n${second.output.slice(-1500)}`);
  assert.equal(
    reportedToPurge(second.output),
    1,
    "the purge was handed the same id more than once. The queue is meant to be what is " +
      `purged, deduplicated, not the queue plus whatever this run re-read:\n${second.output.slice(-1500)}`,
  );
  assertCascaded(
    { output: second.output, root: first.root },
    "the re-reported removal was never applied.",
  );
  assert.deepEqual(pendingIds(first.root), [], "the applied removal stayed queued.");
});

test("a run with no Drive source in its results leaves the queue alone", () => {
  // `pnpm sync notes` quietly running a Drive purge would be a surprising
  // side effect — and a destructive one, since the purge unlinks markdown and
  // deletes rows. Drive syncs often enough on its own that a backlog clears
  // without borrowing another source's run to do it.
  const seed = runScripted("google-drive", { drive: "succeed", purge: "throw" });
  assert.deepEqual(
    pendingIds(seed.root),
    [REMOVED_ID],
    "nothing was queued, so the run below cannot show that it left the queue alone",
  );

  const notes = runScripted("notes", { drive: "succeed" }, seed.root);

  assert.equal(notes.status, 0, `\`sync notes\` failed in the sandbox:\n${notes.output.slice(-1500)}`);
  assert.doesNotMatch(
    notes.output,
    /drive revocation cascade/,
    `\`sync notes\` ran a Drive revocation purge:\n${notes.output.slice(-1500)}`,
  );
  assert.deepEqual(
    pendingIds(seed.root),
    [REMOVED_ID],
    "a non-Drive run emptied the Drive removal queue. Whatever it did or did not purge, " +
      "the ids are gone and no Drive run will ever retry them.",
  );
  assert.deepEqual(
    driveDocIds(seed.root),
    [REMOVED_ID],
    "`sync notes` deleted a Drive document, which is a destructive side effect of a " +
      "command that has nothing to do with Drive.",
  );
});

test("a queued id whose document is already gone still clears, rather than retrying for ever", () => {
  // A purge that deleted part of its batch and then threw leaves ids queued
  // whose documents no longer exist. The retry re-deletes them, and that has
  // to be a no-op: an id the purge matches nothing for still counts as
  // applied, or it is retried on every run for the life of the database.
  // `ALREADY_GONE_ID` has no document at any point, which is the same thing
  // the purge sees.
  const first = runScripted(
    "google-drive",
    { drive: "succeed", purge: "throw", removals: [REMOVED_ID, ALREADY_GONE_ID] },
  );
  assert.equal(first.status, 1, `the seeding run was supposed to fail:\n${first.output.slice(-1500)}`);
  assert.deepEqual(
    pendingIds(first.root),
    [ALREADY_GONE_ID, REMOVED_ID],
    "both ids were supposed to be queued by the failed purge",
  );

  const second = runScripted("google-drive", { drive: "succeed", removals: [] }, first.root);

  assert.equal(
    second.status,
    0,
    "the retry failed on an id whose document was already gone. A partial purge then " +
      `wedges the queue, and every later run fails the same way:\n${second.output.slice(-1500)}`,
  );
  assert.equal(
    reportedToPurge(second.output),
    2,
    `the whole queued batch was supposed to be retried:\n${second.output.slice(-1500)}`,
  );
  // One of the two matched a row; the other matched nothing and that is fine.
  assertCascaded(
    { output: second.output, root: first.root },
    "the retry did not delete the document that was still there.",
  );
  assert.deepEqual(
    pendingIds(first.root),
    [],
    "the id that matched no document stayed queued, so it is retried on every run for " +
      "ever and `pnpm sync status` shows a backlog that can never clear.",
  );
});

test("--port without --http is refused, rather than silently dropped", () => {
  // The stdio transport has nowhere to put a port, so `--port` used to be
  // accepted and ignored: `pnpm sync mcp --port 9999` started on stdio and the
  // caller had no way to tell it was not listening on 9999. A wrapper that
  // then polls that port waits forever on a server that is running fine.
  assertRejected(
    ["help", "--port", "9999"],
    /--port only applies with --http/,
    "`mcp --port N` would start on stdio and report nothing, so the port is a lie.",
  );
});

test("flags with no command are refused, not treated as a no-op", () => {
  // `pnpm sync --limit 5` parsed cleanly to "no command", which fell through
  // to usage and exit 0. A wrapper reading $? saw success for a sync that
  // never ran, and the next `pnpm sync status` showed a clean zero-document
  // corpus -- which looks like a working pipeline with no data yet.
  const { status, output } = runCli("--limit", "5");
  assert.equal(
    status,
    1,
    `\`sync --limit 5\` exited ${status}. A flags-only invocation that exits 0 is ` +
      `indistinguishable from a sync that ran and found nothing.\nOutput:\n${output.slice(0, 600)}`,
  );
  assert.match(output, /No command given/, "refused, but not for the stated reason.");
  // The message has to name a way forward, or the operator just adds a flag.
  assert.match(output, /pnpm sync:all --limit 5|pnpm sync gmail --limit 5/);
});

/**
 * The one case where index.ts's own queue write is the only one that happens.
 *
 * `cascadeRemovals` calls `recordPendingRemovals("google-drive", fresh)`
 * before it purges. Deleting that line passes every other test in this file,
 * because `base.ts` already queues the same ids from `flush()` on both the
 * success and the failure path -- so the line reads as redundant.
 *
 * It is not, because `base.ts` SWALLOWS a flush that throws:
 *
 *   try { flush(); } catch (flushErr) { console.error(...); }
 *
 * and that is deliberate -- a bookkeeping failure must not bury the reason
 * the sync died. The failures that make a sync throw (disk full, SQLITE_BUSY,
 * an IO error) are exactly the ones that make the queue write throw too, so
 * "the sync failed AND its flush failed" is the correlated case, not an
 * exotic one. In it the ids are attached to the error and nothing has stored
 * them, and this line is the last place they can be caught. Miss it and a
 * document somebody unshared stays searchable for the rest of the retention
 * window, because `changes.list` reports a removal exactly once.
 *
 * Two runs, because `flush()` persists the removals BEFORE it commits the
 * batch, so the run that fails never writes its own document and there would
 * be nothing to purge. That is also the honest shape of the incident: the
 * file was synced days ago, and today's run is the one that reads its removal
 * and dies. Run 1 writes the document and reports nothing removed; run 2
 * reports the removal, throws, and loses its own queue write.
 *
 * The probe throws on the SECOND read of `removedSourceIds()` so that
 * `attachRemovedSourceIds` still succeeds -- otherwise index.ts never learns
 * the ids and this would pass for the wrong reason.
 */
test("a Drive failure whose own queue write also fails still cascades", () => {
  const first = runScripted("google-drive", { drive: "succeed", removals: [] });
  assert.deepEqual(
    driveDocIds(first.root),
    [REMOVED_ID],
    "precondition: run 1 has to leave a document for run 2 to revoke",
  );

  const result = runScripted("google-drive", { drive: "throw", flush: "throw" }, first.root);
  assert.notEqual(result.status, 0, "the scripted Drive failure must still fail the run");

  // Guards the guard. Without this the probe could stop throwing -- or base.ts
  // could stop swallowing -- and this would quietly go back to proving what
  // every other test here already proves.
  assert.match(
    result.output,
    /final flush failed: .*scripted flush failure/,
    "the agent's own queue write was supposed to fail and be swallowed; if it succeeded, " +
      `this test is no longer exercising the gap it exists for.\n${result.output.slice(-1500)}`,
  );

  assertCascaded(result, "the only surviving record of the removal was the one index.ts wrote");
});
