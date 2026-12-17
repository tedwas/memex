import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The probe children run `--import tsx`, and tsx only resolves from this
// package. Inheriting the developer's cwd meant running the suite from the
// repo root died with "Cannot find package 'tsx'" — naming nothing useful.
const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
import { ensureSharedIsBuilt } from "./testing/shared-build.js";

// commitDataChanges only force-adds files that exist, so the sandbox has to
// contain them or every force-add assertion passes vacuously.
// These reach @memex/shared, which resolves to dist — so a direct
// `node --test` run would test the last build, not this edit.
ensureSharedIsBuilt();

const sandbox = mkdtempSync(join(tmpdir(), "memex-backup-test-"));
mkdirSync(join(sandbox, "data", "notes"), { recursive: true });
mkdirSync(join(sandbox, "docs"), { recursive: true });
for (const f of ["config.json", "entities.json", "people-graph.json", "pinned.txt"]) {
  writeFileSync(join(sandbox, "data", f), "{}");
}
// The two paths the module docblock says must NEVER be in a daily bundle: the
// 872MB exported corpus and the 291MB SQLite database, both a cache of data
// that still lives on Google's servers.
//
// They exist here for one reason. commitDataChanges filters FORCE_ADD_PATHS
// through existsSync, so a path that is not in the sandbox is dropped before
// the argv is built — and the force-add scope assertion below then passes
// whatever FORCE_ADD_PATHS says. Adding "data/qmd-store" and "memex.db" to
// that list left the whole suite green, because the sandbox had neither. The
// scope test only bites when the widened path is actually there to be added.
mkdirSync(join(sandbox, "data", "qmd-store"), { recursive: true });
writeFileSync(join(sandbox, "data", "qmd-store", "a.md"), "# exported corpus\n");
writeFileSync(join(sandbox, "memex.db"), "");
process.env.MEMEX_ROOT = sandbox;

const {
  forceAddable,
  isPublishableRemoteUrl,
  publishableRemotes,
  commitDataChanges,
  commitPathsFor,
  commitTitle,
  stagingIsSweepable,
  isStagingName,
  unionPins,
} =
  await import("./backup.js");
/**
 * Runs the REAL commitDataChanges in a child process with MEMEX_ROOT pointed
 * at a sandbox, and returns the git argv it would have run.
 *
 * A child, not a re-import: PROJECT_ROOT is resolved when @memex/shared loads
 * and getConfig() caches, so re-importing ./backup.js with a cache-busting
 * query still reads the FIRST sandbox. That is what let "drop the config
 * argument entirely" survive as a mutation — the test could not see the wire.
 */
function commitArgvWith(policy: boolean | null, remotes = BUNDLE): string[][] {
  const root = mkdtempSync(join(tmpdir(), "memex-policy-test-"));
  policySandboxes.push(root);
  mkdirSync(join(root, "data", "notes"), { recursive: true });
  for (const f of ["config.json", "entities.json", "people-graph.json", "pinned.txt"]) {
    writeFileSync(join(root, "data", f), "{}");
  }
  if (policy !== null) {
    writeFileSync(
      join(root, "data", "backup-policy.json"),
      JSON.stringify({ trackDataFiles: policy }),
    );
  }

  // Written to a file rather than passed with -e: the fake git output has to
  // contain a tab, a newline and a NUL, none of which survive argv intact.
  const scriptPath = join(root, "probe.mjs");
  const backupUrl = import.meta.url.replace("backup.test.ts", "backup.ts");
  writeFileSync(
    scriptPath,
    [
      `const { commitDataChanges } = await import(${JSON.stringify(backupUrl)});`,
      "const calls = [];",
      "commitDataChanges((args) => {",
      "  calls.push(args);",
      `  if (args[0] === "remote") return ${JSON.stringify(remotes)};`,
      // The fake honours the pathspec, as git does: a diff scoped to docs/
      // and the policy file cannot come back naming data/notes/a.md, and a
      // fake that ignores the scope would hide a commit titled wrongly.
      '  if (args[0] === "diff") {',
      '    const scope = args.slice(args.indexOf("--") + 1);',
      '    const out = [];',
      '    if (scope.includes("data/")) out.push("data/notes/a.md");',
      '    if (scope.includes("data/") || scope.includes("data/backup-policy.json"))',
      '      out.push("data/backup-policy.json");',
      '    if (scope.includes("docs/")) out.push("docs/ARCHITECTURE.md");',
      '    return out.map((f) => f + "\\0").join("");',
      '  }',
      '  return "";',
      "});",
      'process.stdout.write("ARGV:" + JSON.stringify(calls));',
    ].join("\n"),
  );
  const res = spawnSync(process.execPath, ["--import", "tsx", scriptPath], {
    env: { ...process.env, MEMEX_ROOT: root },
    encoding: "utf8",
    cwd: PACKAGE_DIR,
  });
  const marker = res.stdout.indexOf("ARGV:");
  assert.ok(marker >= 0, `child failed: ${res.stderr || res.stdout}`);
  return JSON.parse(res.stdout.slice(marker + 5)) as string[][];
}

const policySandboxes: string[] = [];

after(() => {
  rmSync(sandbox, { recursive: true, force: true });
  for (const r of policySandboxes) rmSync(r, { recursive: true, force: true });
});

const DATA = ["data/config.json", "data/people-graph.json", "data/notes"];

/** Records the argv instead of running git. `remotes` is `git remote -v` output. */
function fakeGit(opts: { remotes?: string; staged?: string } = {}) {
  const calls: string[][] = [];
  const run = (args: string[]): string => {
    calls.push(args);
    if (args[0] === "remote") return opts.remotes ?? "";
    // NUL-separated, because production asks for -z: git C-quotes non-ASCII
    // filenames in the default output, and a quoted name does not match
    // itself as a pathspec.
    if (args[0] === "diff") return opts.staged ?? "data/notes/a.md\0";
    return "";
  };
  const find = (...prefix: string[]) =>
    calls.find((c) => prefix.every((p, i) => c[i] === p));
  return { calls, run, find };
}

const GITHUB = "origin\thttps://github.com/someone/memex.git (fetch)\n";
const BUNDLE = "origin\t/Users/someone/Downloads/memex.bundle (fetch)\n";

/**
 * The git verbs the backup is allowed to run, and nothing else.
 *
 * This repository's hardest rule is that it has no remote: the backup is a
 * `git bundle` uploaded to Drive precisely so there is nothing to leak
 * through. Every test above asserts what git was told to STAGE; none of them
 * asserted which git verbs ran at all, so adding `push --all origin` to
 * commitDataChanges, or `remote add backup-mirror https://…` as its first
 * line, left the whole suite green.
 *
 * An allowlist rather than a denylist of `push`/`clone`/`fetch`, because the
 * point is to trip on a verb nobody here has thought of yet — `send-email`,
 * `submodule`, `svn`, `request-pull`, a future one. If the backup grows a
 * genuine need for another verb, adding it here is a deliberate line in a
 * diff rather than a silent new network call made by a job on a timer.
 *
 * `remote` is on the list because `remote -v` is how the code ASKS whether a
 * remote exists — so the subcommand is checked too, and anything that writes
 * (`add`, `set-url`, `rename`, `remove`, `prune`) is rejected.
 */
const READ_ONLY_REMOTE_SUBCOMMANDS = new Set(["-v", "--verbose", "show", "get-url"]);

function assertNoPublishingGit(calls: readonly string[][], allowedVerbs: readonly string[]): void {
  const allowed = new Set(allowedVerbs);
  for (const call of calls) {
    const verb = call[0] ?? "";
    assert.ok(
      allowed.has(verb),
      `git ${call.join(" ")} — "${verb}" is not one of the local, non-publishing verbs ` +
        `this code may run (${[...allowed].sort().join(", ")}). A backup that reaches the ` +
        "network, or that creates a remote, defeats the no-remote rule this whole module " +
        "exists to keep.",
    );
    if (verb === "remote") {
      assert.ok(
        READ_ONLY_REMOTE_SUBCOMMANDS.has(call[1] ?? ""),
        `git ${call.join(" ")} — the backup may only READ the remote list. Creating or ` +
          "repointing a remote gives this repository somewhere to publish to.",
      );
    }
  }
}

/** What commitDataChanges alone is allowed to run. */
const COMMIT_VERBS = ["remote", "add", "diff", "commit", "reset"];

// --- forceAddable -----------------------------------------------------------

test("a clone with NO remote may force-add its gitignored data files", () => {
  // This is the whole point of the force-add: a bundle holds commits, so an
  // untracked file is simply absent from the backup.
  assert.deepEqual(forceAddable([], DATA), DATA);
});

test("a clone WITH a remote force-adds nothing", () => {
  // setup.ts refuses to track data/ while a remote exists, because committing
  // colleagues' names and the user's notes into a pushable repo is how they
  // get published. The backup has to honour the same rule — it runs on a
  // timer, so nobody is watching when it does the wrong thing.
  assert.deepEqual(forceAddable(["origin"], DATA), []);
});

test("more than one remote is still a remote", () => {
  assert.deepEqual(forceAddable(["origin", "upstream"], DATA), []);
});

test("no remote and nothing present force-adds nothing", () => {
  assert.deepEqual(forceAddable([], []), []);
});

// --- which remotes can actually publish -------------------------------------

test("network URLs and scp-style hosts can publish", () => {
  assert.equal(isPublishableRemoteUrl("https://github.com/someone/memex.git"), true);
  assert.equal(isPublishableRemoteUrl("ssh://git@github.com/someone/memex.git"), true);
  assert.equal(isPublishableRemoteUrl("git@github.com:someone/memex.git"), true);
});

test("a scp-style remote with no username still counts as publishing", () => {
  // `git clone myserver:repos/memex.git` reads the username from ~/.ssh/config
  // and pushes to it happily. Listing the network forms instead of the local
  // ones missed these, which would have force-added the notes and the people
  // graph into a repo one `git push` from that server.
  assert.equal(isPublishableRemoteUrl("myserver:repos/memex.git"), true);
  assert.equal(isPublishableRemoteUrl("github.com:someone/memex.git"), true);
  assert.equal(isPublishableRemoteUrl("host:/srv/git/memex.git"), true);
});

test("a BUNDLE is not a publishing remote — there is no push to a bundle", () => {
  // docs/RESTORE.md restores with `git clone ~/Downloads/memex.bundle memex`,
  // and git sets origin to that path. Treating it as a remote switched the
  // force-add off on every restored machine, so data/notes — the one thing
  // that cannot be re-fetched from Google — stopped being backed up.
  assert.equal(isPublishableRemoteUrl("/Users/someone/Downloads/memex.bundle"), false);
  assert.equal(isPublishableRemoteUrl("file:///Users/someone/memex.bundle"), false);
  // Not on disk any more, and it makes no difference: you still cannot push
  // to it, so deleting the bundle must not flip the clone to publishable.
  assert.equal(isPublishableRemoteUrl("/nowhere/deleted-after-restore.bundle"), false);
  assert.equal(isPublishableRemoteUrl(""), false);
});

test("a path you CAN push to is publishing, however local it looks", () => {
  // A bare repo on a mounted share and a sibling working copy are both
  // path-shaped and both accept a push. Reading "looks like a path" as
  // "nowhere to publish" would force-add the people graph into a repo one
  // `git push` from a NAS.
  assert.equal(isPublishableRemoteUrl("/Volumes/NAS/memex.git"), true);
  assert.equal(isPublishableRemoteUrl("../memex-clone"), true);
  assert.equal(isPublishableRemoteUrl("/srv/git/memex.git"), true);
});

test("publishableRemotes reads names out of `git remote -v`", () => {
  const g = fakeGit({ remotes: GITHUB + BUNDLE.replace("origin", "backup") });
  assert.deepEqual(publishableRemotes(g.run), ["origin"]);
});

// --- commitDataChanges ------------------------------------------------------

test("the commit itself is scoped to the files it detected", () => {
  // `git commit` with no pathspec commits the ENTIRE index, so scoping only
  // the detection fixed nothing: unrelated staged work still rode along in a
  // --no-verify commit made by a timer. The pathspec is the exact file list
  // rather than the directories, because `git commit -- docs/` is FATAL when
  // a pathspec matches nothing git knows about — which would turn a silent
  // daily backup into a silent daily outage.
  const g = fakeGit({ remotes: BUNDLE, staged: "data/notes/a.md\0docs/ARCHITECTURE.md\0" });
  assert.equal(commitDataChanges(g.run), true);
  const commit = g.find("commit");
  assert.ok(commit, "expected a commit");
  assert.deepEqual(commit.slice(commit.indexOf("--")), [
    "--",
    "data/notes/a.md",
    "docs/ARCHITECTURE.md",
  ]);
});

test("a commit that fails does not take the whole backup down with it", () => {
  // The bundle is the valuable half. Letting execFileSync throw killed
  // runBackup before it built or uploaded anything.
  const g = fakeGit({ remotes: BUNDLE });
  const run = (args: string[]): string => {
    if (args[0] === "commit") throw new Error("pathspec did not match any file(s)");
    return g.run(args);
  };
  assert.equal(commitDataChanges(run), false);
});

test("the staged check is scoped to data/ and docs/", () => {
  const g = fakeGit({ remotes: BUNDLE });
  commitDataChanges(g.run);
  const diff = g.find("diff");
  assert.ok(diff, "expected a staged check");
  assert.deepEqual(diff.slice(diff.indexOf("--")), ["--", "data/", "docs/"]);
});

test("nothing staged under those paths means no commit", () => {
  const g = fakeGit({ remotes: BUNDLE, staged: "" });
  assert.equal(commitDataChanges(g.run), false);
  assert.equal(g.find("commit"), undefined);
});

test("a publishable remote stops the force-add", () => {
  const g = fakeGit({ remotes: GITHUB });
  commitDataChanges(g.run);
  assert.equal(g.find("add", "-f"), undefined, "force-added into a pushable clone");
});

test("the force-add names individual files, never the data directory", () => {
  // By name and never by wildcard: `git add -f -- data` would sweep in the
  // 872MB exported corpus and the SQLite database, both of which are a cache
  // of Google's own data and have no business in a daily bundle.
  const g = fakeGit({ remotes: BUNDLE });
  commitDataChanges(g.run);
  const add = g.find("add", "-f");
  assert.ok(add, "expected a force-add on a bundle-only clone");
  assert.deepEqual(add.slice(add.indexOf("--")), [
    "--",
    "data/config.json",
    "data/entities.json",
    "data/people-graph.json",
    "data/pinned.txt",
    "data/notes",
  ]);
});

test("a note with an accent in its name is still committable", () => {
  // git C-quotes non-ASCII paths in `--name-only` output, so "café.md" came
  // back as the literal string "data/notes/caf\\303\\251.md" — quotes and
  // all — which does not match itself as a pathspec. The commit then failed,
  // the file stayed uncommitted, and it failed again every run after that:
  // one accented filename and NOTHING under data/ reached the bundle again.
  const g = fakeGit({ remotes: BUNDLE, staged: "data/notes/caf\u00e9.md\0" });
  assert.equal(commitDataChanges(g.run), true);

  const diff = g.find("diff");
  assert.ok(diff?.includes("-z"), "the staged read must ask for raw bytes");
  const commit = g.find("commit");
  assert.deepEqual(commit!.slice(commit!.indexOf("--")), ["--", "data/notes/caf\u00e9.md"]);
});

test("an explicit no at setup beats the remote inference", () => {
  // `pnpm bootstrap` asks "Track data/ in this clone?". Taking that answer and
  // then having the daily timer track them anyway is the one answer the user
  // actually gave being ignored by a job nobody is watching.
  assert.deepEqual(forceAddable([], DATA, false), []);
});

test("an explicit yes does NOT override a publishable remote", () => {
  // Consent is not a bypass. The whole point of the remote check is that the
  // user cannot see where a push would go at the moment they answer.
  assert.deepEqual(forceAddable(["origin"], DATA, true), []);
});

test("never having been asked still force-adds", () => {
  // A machine rebuilt from a bundle has never run bootstrap. Treating null as
  // a no there is how data/notes silently stopped being backed up.
  assert.deepEqual(forceAddable([], DATA, null), DATA);
});

const forcedIn = (calls: string[][]) => calls.find((c) => c[0] === "add" && c[1] === "-f");

test("commitDataChanges actually READS the policy, not just forceAddable", () => {
  // forceAddable was tested directly while nothing asserted the caller passed
  // the config in at all: dropping that argument left every test green while
  // the user's recorded no stopped being honoured by the daily timer.
  assert.equal(forcedIn(commitArgvWith(false)), undefined, "a recorded no must stop it");
  assert.ok(forcedIn(commitArgvWith(null)), "unanswered must still force-add");
  assert.ok(forcedIn(commitArgvWith(true)), "a recorded yes must force-add");
});

test("a recorded no keeps data/ out of the commit, not just out of the force-add", () => {
  // The hole this closes: gitignore rules do not apply to files git already
  // tracks, so after a yes-then-no the plain `git add -- data/` kept staging
  // the user's notes and the daily timer kept committing and uploading them.
  const calls = commitArgvWith(false);
  const plainAdds = calls.filter((c) => c[0] === "add" && c[1] === "--").map((c) => c[2]);
  assert.deepEqual(
    plainAdds,
    ["docs/", "data/backup-policy.json"],
    "data/ must not be staged on a recorded no, but the policy file still must",
  );

  const diff = calls.find((c) => c[0] === "diff");
  assert.ok(diff);
  assert.ok(!diff.includes("data/"), "the staged check must not look at all of data/ either");

  const commit = calls.find((c) => c[0] === "commit");
  assert.ok(commit);
  assert.equal(
    commit[2],
    "backup: snapshot docs and the backup policy",
    "the message must not claim notes are in it",
  );
  assert.ok(!commit.includes("data/notes/a.md"), "and the note must not be in the commit");
});

for (const policy of [null, true] as const) {
  test(`data/ is still committed when the policy is ${policy}`, () => {
    const calls = commitArgvWith(policy);
    const plainAdds = calls.filter((c) => c[0] === "add" && c[1] === "--").map((c) => c[2]);
    assert.deepEqual(plainAdds, ["data/", "docs/"]);
    const commit = calls.find((c) => c[0] === "commit");
    assert.ok(commit);
    assert.equal(commit[2], "backup: snapshot notes, config, pinned list and docs");
  });
}

test("commitPathsFor drops data/ only on an explicit false", () => {
  // The policy file itself is the exception: without it a restore comes back
  // up with no recorded answer and force-adds what the user refused.
  assert.deepEqual(commitPathsFor(false), ["docs/", "data/backup-policy.json"]);
  assert.deepEqual(commitPathsFor(null), ["data/", "docs/"]);
  assert.deepEqual(commitPathsFor(true), ["data/", "docs/"]);
});

for (const [label, contents] of [
  ["is not valid JSON", "{ not json"],
  // Valid JSON, wrong type. This is the one that matters: `?? null` would let
  // the string "no" through as truthy and force-add on a recorded refusal.
  ['says "no" as a string', '{"trackDataFiles": "no"}'],
  ["uses a number", '{"trackDataFiles": 0}'],
  ["is an array", "[]"],
] as const) {
  test(`a policy file that ${label} reads as unanswered, never as yes`, () => {
    const root = mkdtempSync(join(tmpdir(), `memex-policy-bad-`));
    policySandboxes.push(root);
    mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(join(root, "data", "backup-policy.json"), contents);
  const res = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      'const { getConfig } = await import("@memex/shared/server");' +
        'process.stdout.write("V:" + JSON.stringify(getConfig().backup.trackDataFiles));',
    ],
    { env: { ...process.env, MEMEX_ROOT: root }, encoding: "utf8", cwd: PACKAGE_DIR },
  );
    assert.ok(res.stdout.includes("V:null"), `expected null, got: ${res.stdout}${res.stderr}`);
  });
}

test("a remote URL containing a space is read whole", () => {
  // Splitting on whitespace made "/Volumes/My Drive/memex.bundle" into
  // "/Volumes/My", which reads as publishable — so a machine restored from a
  // bundle under such a path silently got code-only backups for good, and the
  // warning pointed at a remote the user could not usefully remove.
  const g = fakeGit({ remotes: "origin\t/Volumes/My Drive/memex.bundle (fetch)\n" });
  assert.deepEqual(publishableRemotes(g.run), []);

  const g2 = fakeGit({ remotes: "origin\t/Volumes/My Drive/memex.git (fetch)\n" });
  assert.deepEqual(publishableRemotes(g2.run), ["origin"]);
});

test("a failed commit unstages the gitignored files it force-added", () => {
  // `git add -f` has already run by then. Leaving them in the index means a
  // later `git commit -am` of the user's own work carries the people graph
  // and the notes into history — a one-way door if a remote appears later.
  const g = fakeGit({ remotes: BUNDLE });
  const run = (args: string[]): string => {
    if (args[0] === "commit") throw new Error("empty ident name");
    return g.run(args);
  };
  assert.equal(commitDataChanges(run), false);

  const reset = g.find("reset");
  assert.ok(reset, "expected the force-added paths to be unstaged");
  assert.ok(reset.includes("data/notes"), reset.join(" "));
  assert.ok(!reset.includes("docs/"), "must not touch the user's own staged work");
});

test("a remote with a TRANSPORT is publishable even if it ends .bundle", () => {
  // The suffix test belongs to filesystem paths only. Applying it to the
  // whole URL meant a GitHub repo named `memex.bundle` read as "nowhere to
  // publish" — force-adding the notes and the people graph into something one
  // `git push` from being public, with the warning silenced by the same test.
  assert.equal(isPublishableRemoteUrl("https://github.com/you/memex.bundle"), true);
  assert.equal(isPublishableRemoteUrl("git@github.com:you/memex.bundle"), true);
  assert.equal(isPublishableRemoteUrl("ssh://git@host/you/memex.bundle"), true);
  assert.equal(isPublishableRemoteUrl("myserver:repos/memex.bundle"), true);
  assert.equal(isPublishableRemoteUrl("host:/srv/git/memex.bundle"), true);
});

test("a .bundle FILE is still the one exception", () => {
  assert.equal(isPublishableRemoteUrl("/Users/someone/Downloads/memex.bundle"), false);
  assert.equal(isPublishableRemoteUrl("file:///Users/someone/memex.bundle"), false);
  assert.equal(isPublishableRemoteUrl("../backups/memex.bundle"), false);
  // A bundle on a mounted share is still a bundle: you cannot push to it.
  assert.equal(isPublishableRemoteUrl("/Volumes/NAS/memex.bundle"), false);
  // But a bare repo there is not.
  assert.equal(isPublishableRemoteUrl("/Volumes/NAS/memex.git"), true);
});

// Two shapes that read as publishable when arguably they are not. Both err
// toward NOT force-adding, which is the safe direction, and recording them
// here is cheaper than rediscovering them every review round.
test("ambiguous URL shapes fail safe", () => {
  // Colon before any slash, so it parses as scp-style host:path. This project
  // is macOS-only, so a Windows drive letter is not a real case anyway.
  assert.equal(isPublishableRemoteUrl("C:\\Users\\me\\repo"), true);
  // The .bundle exception matches the END of the path; a trailing slash means
  // it does not match, so a local bundle path written with one reads as
  // publishable and the force-add stays off.
  assert.equal(isPublishableRemoteUrl("/Users/me/x/memex.bundle/"), true);
  // For contrast, the shapes that matter get it right.
  assert.equal(isPublishableRemoteUrl("/Users/me/x/memex.bundle"), false);
  assert.equal(isPublishableRemoteUrl("https://github.com/you/memex.bundle"), true);
});

test("commitTitle names what is in the commit, not what was allowed", () => {
  const no = commitPathsFor(false);
  const yes = commitPathsFor(null);
  // The policy file is under data/, so "snapshot docs" would be a lie.
  assert.equal(
    commitTitle(no, ["docs/ARCHITECTURE.md", "data/backup-policy.json"]),
    "backup: snapshot docs and the backup policy",
  );
  assert.equal(commitTitle(no, ["docs/ARCHITECTURE.md"]), "backup: snapshot docs");
  assert.equal(
    commitTitle(yes, ["data/notes/a.md"]),
    "backup: snapshot notes, config, pinned list and docs",
  );
  // The branch that was still keyed off the ALLOWED set rather than the
  // commit: data/ permitted, but this commit happens to hold only docs.
  assert.equal(commitTitle(yes, ["docs/ARCHITECTURE.md"]), "backup: snapshot docs");
});

// --- sweepStaleStaging ------------------------------------------------------

test("a staging directory is swept only when it is old AND its owner is gone", () => {
  // It is a delete path, and what it deletes is a full git bundle of the
  // repository. The hazard it has to avoid: a laptop suspended across a sleep
  // leaves a live run's directory looking an hour old, and sweeping it fails
  // that run's upload with ENOENT — the exact regression the private staging
  // directory was added to prevent.
  const dir = mkdtempSync(join(tmpdir(), "memex-backup-sweep-test-"));
  const HOUR = 60 * 60 * 1000;
  const now = Date.now();

  // Fresh: never swept.
  assert.equal(stagingIsSweepable(dir, now, HOUR), false);

  // Old, no owner file (a directory from before owner.pid existed).
  assert.equal(stagingIsSweepable(dir, now + 2 * HOUR, HOUR), true);

  // Old, owner still running — this process.
  writeFileSync(join(dir, "owner.pid"), String(process.pid));
  assert.equal(
    stagingIsSweepable(dir, now + 2 * HOUR, HOUR),
    false,
    "a live owner's directory is not swept within the pid-trust window",
  );

  // Old, owner gone.
  writeFileSync(join(dir, "owner.pid"), "999999");
  assert.equal(stagingIsSweepable(dir, now + 2 * HOUR, HOUR), true);

  // A path that does not exist is not sweepable (nothing to delete).
  rmSync(dir, { recursive: true, force: true });
  assert.equal(stagingIsSweepable(dir, now + 2 * HOUR, HOUR), false);
});

// --- unionPins --------------------------------------------------------------
// The pin list is the one thing in SQLite that cannot be re-derived: `pinned`
// is hand-curated and has no upstream source, and nothing in the system ever
// CLEARS a pin -- setPinnedBySourceKeys only ever sets it to 1. So a key on
// disk that the corpus cannot currently see means "not re-synced yet", never
// "unpinned", and the export has to union rather than replace.
//
// Two bugs got here in sequence. First: the only guard was "does memex.db
// exist", so a rebuilt corpus truncated a populated pinned.txt to zero bytes --
// before git and before the upload, so even a backup that failed afterwards had
// destroyed the list. Then the fix for that guarded only `keys.length === 0`,
// which missed the likelier case below.

test("a partial re-sync does not drop the keys the corpus cannot see yet", () => {
  // rm memex.db, re-sync still running: 2 of the 3 pinned documents are back.
  // The old guard did not fire (2 !== 0) and the third key was lost for good.
  const live = ["gmail|a", "gmail|b"];
  const onDisk = "gmail|a\ngmail|b\ngoogle-drive|c\n";
  const { keys, carried } = unionPins(live, onDisk);
  assert.deepEqual(keys, ["gmail|a", "gmail|b", "google-drive|c"]);
  assert.deepEqual(carried, ["google-drive|c"]);
});

test("zero live pins over a populated file keeps every key", () => {
  const { keys, carried } = unionPins([], "gmail|a\ngmail|b\n");
  assert.deepEqual(keys, ["gmail|a", "gmail|b"]);
  assert.deepEqual(carried, ["gmail|a", "gmail|b"]);
});

test("a newly pinned document is added to what is already on disk", () => {
  const { keys, carried } = unionPins(["gmail|a", "gmail|new"], "gmail|a\n");
  assert.deepEqual(keys, ["gmail|a", "gmail|new"]);
  assert.deepEqual(carried, [], "nothing was carried: the corpus saw both");
});

test("an empty or whitespace-only file contributes nothing", () => {
  assert.deepEqual(unionPins(["gmail|a"], ""), { keys: ["gmail|a"], carried: [] });
  assert.deepEqual(unionPins(["gmail|a"], "\n\n   \n"), { keys: ["gmail|a"], carried: [] });
});

test("an empty corpus and an empty file write nothing", () => {
  // The escape hatch: delete data/pinned.txt to shrink the list on purpose.
  assert.deepEqual(unionPins([], ""), { keys: [], carried: [] });
});

test("duplicates on disk are collapsed", () => {
  const { keys } = unionPins(["gmail|a"], "gmail|a\ngmail|a\ngmail|b\ngmail|b\n");
  assert.deepEqual(keys, ["gmail|a", "gmail|b"]);
});

test("the staging sweep sees the legacy fixed directory too", () => {
  // mkdtemp replaced a fixed `memex-backup` path. A directory left by that
  // version holds a full `git bundle --all` — data/notes/ included, when
  // data tracking is on — and the suffixed-only check never matched it, so
  // it sat in $TMPDIR until macOS swept /var/folders.
  assert.equal(isStagingName("memex-backup"), true);
  assert.equal(isStagingName("memex-backup-aB3xY9"), true);
  assert.equal(isStagingName("memex-backups"), false);
  assert.equal(isStagingName("some-other-tool"), false);
  assert.equal(isStagingName("memex.db"), false);
});

test("a plain file carrying the staging name is never swept", () => {
  // isStagingName() only matches the name; the caller then runs
  // `rmSync(dir, {recursive: true, force: true})`. Anything that is not a
  // directory we made is not ours to delete, however old it is.
  const dir = mkdtempSync(join(tmpdir(), "memex-sweep-test-"));
  const file = join(dir, "memex-backup-notours.txt");
  writeFileSync(file, "someone else's");
  try {
    assert.equal(isStagingName("memex-backup-notours.txt"), true, "name matches");
    const HOUR = 60 * 60 * 1000;
    assert.equal(stagingIsSweepable(file, Date.now() + 48 * HOUR, HOUR), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a symlink carrying the staging name is never swept", () => {
  // stat() follows the link, so a symlink POINTING at a directory passes
  // isDirectory(); lstat() is what actually distinguishes them. rmSync would
  // only unlink the link, so nothing is lost either way — but a link we did
  // not create is not ours to remove.
  const dir = mkdtempSync(join(tmpdir(), "memex-sweep-test-"));
  const target = join(dir, "real-directory");
  const link = join(dir, "memex-backup-link");
  mkdirSync(target);
  symlinkSync(target, link);
  try {
    const HOUR = 60 * 60 * 1000;
    assert.equal(isStagingName("memex-backup-link"), true, "name matches");
    assert.equal(stagingIsSweepable(link, Date.now() + 48 * HOUR, HOUR), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a live-looking owner protects a staging directory for a day, not forever", () => {
  // process.kill(pid, 0) cannot tell this run's pid from an unrelated process
  // that was later given the same number. Unbounded, one recycled pid keeps a
  // leaked directory — a full `git bundle --all` — until the machine reboots.
  const dir = mkdtempSync(join(tmpdir(), "memex-backup-pidtest-"));
  writeFileSync(join(dir, "owner.pid"), String(process.pid));
  try {
    const HOUR = 60 * 60 * 1000;
    // Our own pid is certainly alive.
    assert.equal(stagingIsSweepable(dir, Date.now() + 2 * HOUR, HOUR), false);
    assert.equal(stagingIsSweepable(dir, Date.now() + 23 * HOUR, HOUR), false);
    assert.equal(stagingIsSweepable(dir, Date.now() + 25 * HOUR, HOUR), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the pid-trust bound covers a pid we are not allowed to signal", () => {
  // pid 1 is launchd, owned by root: alive, and process.kill(1, 0) throws
  // EPERM rather than succeeding. For one round the day-long bound sat inside
  // the kill-SUCCEEDS branch only, so this path returned false with no age
  // bound at all — a pid recycled into another user's process protected a
  // leaked `git bundle --all` for as long as the machine stayed up, which is
  // the unbounded trust the bound was added to remove.
  const dir = mkdtempSync(join(tmpdir(), "memex-backup-eperm-"));
  writeFileSync(join(dir, "owner.pid"), "1");
  try {
    // Assert the premise, or this test passes for the wrong reason. As root
    // -- a Docker image whose default user is root, or a PID namespace where
    // this process IS pid 1 -- kill(1, 0) SUCCEEDS, the EPERM branch is never
    // taken, and the pre-fix code gives the same three answers as the fixed
    // code. The test would then be guarding nothing and saying so to no one.
    assert.throws(
      () => process.kill(1, 0),
      /EPERM/,
      "this test needs a pid it may not signal; running as root defeats it",
    );
    const HOUR = 60 * 60 * 1000;
    assert.equal(stagingIsSweepable(dir, Date.now() + 2 * HOUR, HOUR), false);
    assert.equal(stagingIsSweepable(dir, Date.now() + 23 * HOUR, HOUR), false);
    assert.equal(stagingIsSweepable(dir, Date.now() + 25 * HOUR, HOUR), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a directory stamped in the FUTURE is never swept", () => {
  // Math.abs() on the age is the obvious "simplification" here and it is
  // wrong: a future mtime means the clock moved, and the safe answer to an
  // ambiguous age is not to delete. With abs on both comparisons a live run's
  // directory -- stamped ahead of now -- looks older than the trust window
  // and gets rmSync'd underneath it. Both mutations used to leave all 46
  // tests green.
  const dir = mkdtempSync(join(tmpdir(), "memex-backup-future-"));
  writeFileSync(join(dir, "owner.pid"), "999999"); // dead owner: age alone decides
  const HOUR = 60 * 60 * 1000;
  const future = Date.now() + 10 * 24 * HOUR;
  utimesSync(dir, future / 1000, future / 1000);
  try {
    assert.equal(stagingIsSweepable(dir, Date.now(), HOUR), false, "age line");
    // ...and with a LIVE owner, so the pid-trust comparison sees it too.
    writeFileSync(join(dir, "owner.pid"), String(process.pid));
    utimesSync(dir, future / 1000, future / 1000);
    assert.equal(stagingIsSweepable(dir, Date.now(), HOUR), false, "pid-trust line");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an owner.pid of 0 does not protect a directory", () => {
  // kill(0, 0) signals the CALLER'S PROCESS GROUP, so it succeeds -- a `0` in
  // owner.pid would read as a live owner and hold a leaked bundle for the
  // full day. The `pid > 0` guard is what stops it, and loosening it to
  // `>= 0` used to leave all 46 tests green.
  const dir = mkdtempSync(join(tmpdir(), "memex-backup-zeropid-"));
  const HOUR = 60 * 60 * 1000;
  try {
    for (const bad of ["0", "-1", "abc", ""]) {
      writeFileSync(join(dir, "owner.pid"), bad);
      assert.equal(
        stagingIsSweepable(dir, Date.now() + 2 * HOUR, HOUR),
        true,
        `owner.pid ${JSON.stringify(bad)} must not protect the directory`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- which git verbs the backup is allowed to run ---------------------------

test("commitDataChanges never pushes and never creates a remote", () => {
  // The two mutations this is here for, both of which used to leave the suite
  // green: `run(["push", "--all", "origin"])` after a successful commit, and
  // `run(["remote", "add", "backup-mirror", "https://github.com/…"])` as the
  // first line of the function. The first publishes the notes and the people
  // graph; the second manufactures the remote to publish them to, and
  // forceAddable then reads it back and quietly stops force-adding, so the
  // backup also gets worse while it leaks.
  //
  // Every state the function can be in, because the push sat on the
  // commit-succeeded path and the remote add on the entry path.
  for (const remotes of [BUNDLE, GITHUB, ""]) {
    const g = fakeGit({ remotes });
    commitDataChanges(g.run);
    assertNoPublishingGit(g.calls, COMMIT_VERBS);
  }

  // Nothing staged: returns early, before the commit.
  const quiet = fakeGit({ remotes: BUNDLE, staged: "" });
  commitDataChanges(quiet.run);
  assertNoPublishingGit(quiet.calls, COMMIT_VERBS);

  // The commit throws, so the error path with its reset runs instead.
  const failing = fakeGit({ remotes: BUNDLE });
  commitDataChanges((args) => {
    if (args[0] === "commit") throw new Error("empty ident name");
    return failing.run(args);
  });
  assertNoPublishingGit(failing.calls, COMMIT_VERBS);
});

test("the real commitDataChanges, over the wire, runs no publishing verb", () => {
  // fakeGit above records what the in-process function asked for. This runs
  // the real thing in a child with MEMEX_ROOT pointed at a sandbox, for the
  // same reason commitArgvWith exists at all: getConfig() caches and
  // PROJECT_ROOT is resolved at import, so the in-process check cannot see
  // every policy branch.
  for (const policy of [null, true, false] as const) {
    assertNoPublishingGit(commitArgvWith(policy), COMMIT_VERBS);
  }
});

// --- a remote attached AFTER the files became tracked -----------------------

test("a publishable remote keeps data/ out of the commit even on a recorded yes", () => {
  // forceAddable already refuses to force-add once a remote exists — but that
  // only stops files BECOMING tracked, and git does not apply ignore rules to
  // files it already tracks. So: clone, remove origin as the README says,
  // bootstrap, answer yes (data/ becomes tracked), then months later add a
  // remote to publish your fork of the code. From that day on a plain
  // `git add -- data/` stages every edit to the notes, the people graph and
  // about-me, and the daily timer commits them — one `git push` from being
  // public, with reportDataCoverage warning about it into a log file nobody
  // reads while the job carries on committing.
  assert.deepEqual(commitPathsFor(true, ["origin"]), ["docs/", "data/backup-policy.json"]);
  assert.deepEqual(commitPathsFor(null, ["origin"]), ["docs/", "data/backup-policy.json"]);
  assert.deepEqual(commitPathsFor(false, ["origin"]), ["docs/", "data/backup-policy.json"]);
  // No remote: unchanged, or a restored machine stops backing up data/notes.
  assert.deepEqual(commitPathsFor(true, []), ["data/", "docs/"]);
  assert.deepEqual(commitPathsFor(null, []), ["data/", "docs/"]);
});

test("commitDataChanges passes the remotes to commitPathsFor, not just the policy", () => {
  // The call site has to be wired up too: commitPathsFor could keep the check
  // while commitDataChanges never passed the remote list, and the pure test
  // above would stay green. A recorded YES plus a GitHub remote is the exact
  // state described above.
  const calls = commitArgvWith(true, GITHUB);

  const plainAdds = calls.filter((c) => c[0] === "add" && c[1] === "--").map((c) => c[2]);
  assert.deepEqual(
    plainAdds,
    ["docs/", "data/backup-policy.json"],
    "data/ must not be staged once the clone has somewhere to push",
  );

  const diff = calls.find((c) => c[0] === "diff");
  assert.ok(diff);
  assert.ok(!diff.includes("data/"), "the staged check must not look at all of data/ either");

  const commit = calls.find((c) => c[0] === "commit");
  assert.ok(commit, "expected a commit of docs/ and the policy file");
  assert.ok(
    !commit.includes("data/notes/a.md"),
    `the note must not be in the commit: ${commit.join(" ")}`,
  );
});

// --- runBackup --------------------------------------------------------------

/**
 * Runs the REAL runBackup in a child process against a sandbox MEMEX_ROOT,
 * with a fake `git` first on PATH.
 *
 * runBackup was imported by no test at all, which is why four separate
 * regressions below survived a green suite. It cannot be called in-process:
 * createBundle, warnOnUncommittedCode and reportDataCoverage reach the module
 * -level `git()` helper, which is not injectable, and the real git would be
 * run against whatever repository the suite happens to sit in. A shim on PATH
 * is the seam — it records every argv and fabricates the bundle file that
 * `statSync` then measures.
 *
 * The upload is never reached: GOOGLE_CLIENT_ID is removed from the child's
 * environment, so driveClient() throws before any network call or Keychain
 * read. Everything this asserts happens before that point.
 */
type ProbeOptions = {
  dryRun?: boolean;
  /** `git remote -v` output. */
  remotes?: string;
  /** `git ls-files` output, i.e. which data files are tracked. */
  tracked?: string;
  /** NUL-separated `git diff --cached --name-only -z` output. */
  staged?: string;
  /** Contents of data/pinned.txt, and the mode to create it with. */
  pinned?: { contents: string; mode: number };
  /** Whether memex.db exists, which is what exportPinned checks first. */
  withDb?: boolean;
};

type ProbeResult = {
  ran: boolean;
  root: string;
  gitCalls: string[][];
  stdout: string;
  stderr: string;
  /** The message runBackup rejected with, "" if it returned. */
  error: string;
};

function runBackupProbe(opts: ProbeOptions = {}): ProbeResult {
  // Deliberately NOT a "memex-backup-" prefix: sweepStaleStaging runs inside
  // runBackup and isStagingName() matches that prefix, so a probe sandbox
  // named that way would be a candidate for the delete path it is testing.
  const root = mkdtempSync(join(tmpdir(), "memex-runbackup-probe-"));
  policySandboxes.push(root);
  mkdirSync(join(root, "data", "notes"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  for (const f of ["config.json", "entities.json", "people-graph.json"]) {
    writeFileSync(join(root, "data", f), "{}");
  }
  if (opts.pinned) {
    writeFileSync(join(root, "data", "pinned.txt"), opts.pinned.contents, {
      mode: opts.pinned.mode,
    });
    chmodSync(join(root, "data", "pinned.txt"), opts.pinned.mode);
  }
  // exportPinned returns before touching anything when the database is
  // absent, so without this the pin-list assertions pass vacuously.
  if (opts.withDb) writeFileSync(join(root, "memex.db"), "");

  const configPath = join(root, "fake-git.json");
  const logPath = join(root, "fake-git.jsonl");
  writeFileSync(
    configPath,
    JSON.stringify({
      log: logPath,
      remotes: opts.remotes ?? "",
      tracked: opts.tracked ?? "",
      staged: opts.staged ?? "",
    }),
  );

  // A file rather than -e, for the same reason commitArgvWith uses one: the
  // canned output carries tabs, newlines and NUL bytes.
  const fakeGitJs = join(root, "fake-git.mjs");
  writeFileSync(
    fakeGitJs,
    [
      'import { appendFileSync, readFileSync, writeFileSync } from "node:fs";',
      "const args = process.argv.slice(2);",
      'const cfg = JSON.parse(readFileSync(process.env.FAKE_GIT_CONFIG, "utf8"));',
      'appendFileSync(cfg.log, JSON.stringify(args) + "\\n");',
      'if (args[0] === "remote") process.stdout.write(cfg.remotes);',
      'else if (args[0] === "ls-files") process.stdout.write(cfg.tracked);',
      'else if (args[0] === "diff") process.stdout.write(cfg.staged);',
      // `git bundle create <path> --all` has to leave a file behind: runBackup
      // measures it with statSync and uploads it.
      'else if (args[0] === "bundle" && args[1] === "create")',
      '  writeFileSync(args[2], "FAKE BUNDLE\\n");',
    ].join("\n"),
  );
  const binDir = join(root, "fakebin");
  mkdirSync(binDir);
  const shim = join(binDir, "git");
  writeFileSync(
    shim,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeGitJs)} "$@"\n`,
  );
  chmodSync(shim, 0o755);

  const probePath = join(root, "run-backup-probe.mjs");
  const backupUrl = import.meta.url.replace("backup.test.ts", "backup.ts");
  writeFileSync(
    probePath,
    [
      `const { runBackup } = await import(${JSON.stringify(backupUrl)});`,
      'let error = "";',
      "try {",
      "  await runBackup(JSON.parse(process.env.PROBE_OPTS));",
      "} catch (err) {",
      "  error = String((err && err.message) || err);",
      "}",
      'process.stdout.write("PROBE:" + JSON.stringify({ error }));',
    ].join("\n"),
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MEMEX_ROOT: root,
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    FAKE_GIT_CONFIG: configPath,
    PROBE_OPTS: JSON.stringify({ dryRun: opts.dryRun === true }),
  };
  // So driveClient() throws at the first line of googleClient() — before the
  // Keychain read and before any network call. A test must not be able to
  // upload anything.
  delete env.GOOGLE_CLIENT_ID;
  delete env.GOOGLE_CLIENT_SECRET;

  const res = spawnSync(process.execPath, ["--import", "tsx", probePath], {
    env,
    encoding: "utf8",
    cwd: PACKAGE_DIR,
  });

  const marker = res.stdout.indexOf("PROBE:");
  let error = "";
  if (marker >= 0) error = (JSON.parse(res.stdout.slice(marker + 6)) as { error: string }).error;

  let gitCalls: string[][] = [];
  try {
    gitCalls = readFileSync(logPath, "utf8")
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as string[]);
  } catch {
    // No git call was made at all. The assertions say so.
  }

  return { ran: marker >= 0, root, gitCalls, stdout: res.stdout, stderr: res.stderr, error };
}

/** What runBackup as a whole may run. Same rule as COMMIT_VERBS, wider list. */
const BACKUP_VERBS = [...COMMIT_VERBS, "status", "ls-files", "bundle"];

const PINNED_ON_DISK = "zeta|2\nalpha|1\n";

// One real run and one dry run, shared by the tests below: each is a child
// process and an `--import tsx` start-up, so spawning one per assertion would
// cost more than it tells us.
const realRun = runBackupProbe({
  remotes: GITHUB,
  tracked: "data/notes/a.md\ndata/people-graph.json\n",
  staged: "docs/ARCHITECTURE.md\u0000",
  pinned: { contents: PINNED_ON_DISK, mode: 0o644 },
  withDb: true,
});

const dryRun = runBackupProbe({
  dryRun: true,
  remotes: BUNDLE,
  tracked: "data/notes/a.md\n",
  staged: "data/notes/a.md\u0000",
  pinned: { contents: PINNED_ON_DISK, mode: 0o600 },
  withDb: true,
});

test("runBackup reaches the upload and fails there, so the rest really ran", () => {
  // The premise for every assertion below. If driveClient() stopped throwing
  // — credentials leaking in from the developer's environment — these tests
  // would be asserting about a run that uploaded something.
  assert.ok(realRun.ran, `probe did not run: ${realRun.stderr || realRun.stdout}`);
  assert.match(
    realRun.error,
    /GOOGLE_CLIENT_ID/,
    `expected the run to stop at the credential check, got: ${realRun.error}`,
  );
  assert.ok(dryRun.ran, `dry-run probe did not run: ${dryRun.stderr || dryRun.stdout}`);
  assert.equal(dryRun.error, "", `a dry run must not fail: ${dryRun.error}`);
});

test("a dry run writes nothing and commits nothing", () => {
  // The regression the comment at the top of runBackup records: --dry-run was
  // the one command here that mutated the repository. It rewrote
  // data/pinned.txt and committed whatever was dirty under data/ — sweeping
  // up work in progress under a generic message — because only the UPLOAD was
  // skipped. `purge` and `reap` both default to touching nothing; this was
  // the outlier, and the word promises more than "skip the upload".
  assert.equal(
    readFileSync(join(dryRun.root, "data", "pinned.txt"), "utf8"),
    PINNED_ON_DISK,
    "a dry run rewrote data/pinned.txt — the one list in SQLite with no upstream source",
  );

  const staging = dryRun.gitCalls.filter((c) => c[0] === "add" || c[0] === "commit");
  assert.deepEqual(
    staging,
    [],
    `a dry run staged or committed: ${staging.map((c) => c.join(" ")).join(" | ")}`,
  );

  // It is not a no-op: it still builds and verifies a bundle, which is what
  // the command is FOR. Without this the test passes if runBackup returns
  // immediately.
  assert.ok(
    dryRun.gitCalls.some((c) => c[0] === "bundle" && c[1] === "create"),
    "a dry run must still build the bundle",
  );
});

test("the bundle is verified before it is uploaded", () => {
  // The one failure mode where the backup is worse than no backup at all: a
  // truncated bundle uploaded over yesterday's good one. Drive keeps the
  // previous content as a revision, so it is recoverable — but you find out
  // on the day you need it.
  for (const [label, probe] of [
    ["real run", realRun],
    ["dry run", dryRun],
  ] as const) {
    const bundles = probe.gitCalls.filter((c) => c[0] === "bundle");
    const create = bundles.findIndex((c) => c[1] === "create");
    const verify = bundles.findIndex((c) => c[1] === "verify");
    assert.ok(create >= 0, `${label}: expected the bundle to be built`);
    assert.ok(
      verify > create,
      `${label}: nothing ran \`git bundle verify\` after building the bundle — ` +
        `calls were ${bundles.map((c) => c.join(" ")).join(" | ")}`,
    );
  }
});

test("runBackup never pushes and never creates a remote", () => {
  assertNoPublishingGit(realRun.gitCalls, BACKUP_VERBS);
  assertNoPublishingGit(dryRun.gitCalls, BACKUP_VERBS);
});

test("exportPinned unions with the file on disk, it does not replace it", () => {
  // unionPins is tested seven times above and nothing tested that exportPinned
  // CALLS it. Replacing `unionPins(keys, existing)` with the live keys alone
  // is exactly the shipped data-loss bug those tests record: `pinned` is
  // hand-curated, nothing in the system ever clears a pin, and this runs FIRST
  // in runBackup — so a backup that fails later has still destroyed the list.
  // Here the corpus is a freshly created, empty memex.db, which is the
  // rebuilt-database case: zero live pins over a populated file.
  const after = readFileSync(join(realRun.root, "data", "pinned.txt"), "utf8");
  const keys = after.split("\n").filter(Boolean);
  assert.deepEqual(
    keys,
    ["alpha|1", "zeta|2"],
    "a rebuilt corpus truncated data/pinned.txt instead of carrying the keys on disk",
  );
});

test("pinned.txt is written 0600", () => {
  // Gmail thread ids, Drive file ids and Chat space names — the identifiers
  // for the documents the user cared about most. 0644 is what SQLite and
  // launchd produce on a default macOS umask, so this has to be set, not
  // inherited. The probe creates the file 0644 first, so this only passes if
  // the write actually happened AND tightened it.
  const mode = statSync(join(realRun.root, "data", "pinned.txt")).mode & 0o777;
  assert.equal(
    mode.toString(8),
    (0o600).toString(8),
    "data/pinned.txt is readable by every account on the machine",
  );
});

test("a run with a remote and tracked data files says a push would publish them", () => {
  // reportDataCoverage is unexported and had no test at all. This branch is
  // the only line that tells a user their colleagues' names, work emails and
  // reporting lines are one `git push` from being public — and it has to be
  // checked BEFORE the tracked-count report, or once anything is tracked the
  // warning becomes unreachable.
  const out = realRun.stdout + realRun.stderr;
  assert.match(out, /A push would publish them/, `no publish warning in:\n${out}`);
  assert.match(out, /git remote remove origin/, `no remedy named in:\n${out}`);
});
