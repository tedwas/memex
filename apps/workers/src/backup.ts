import {
  PROJECT_ROOT,
  getConfig,
  SQLITE_DB_PATH,
  getPinnedSourceKeys,
  setPinnedBySourceKeys,
} from "@memex/shared/server";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  createReadStream,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  lstatSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { driveClient } from "./google.js";

/**
 * Daily off-machine backup: a git bundle in a Drive folder.
 *
 * The thing worth internalising is what is NOT here. memex.db (291MB),
 * data/qmd-store (872MB) and .qmd (2.8GB) are a *cache* of data that still
 * lives on Google's servers; `pnpm sync:all` re-derives all of it, fresher than
 * whatever a snapshot would have held. Backing up 4GB nightly to protect
 * against losing a copy of Gmail would be theatre.
 *
 * What only exists on this laptop is the code, data/notes, data/config.json,
 * data/people-graph.json and the `pinned` flags — about 1.3MB. So the backup
 * IS the repository: `git bundle --all` is a single file containing every
 * commit and every branch, and `git clone` restores it. Full history in
 * a few hundred KB, small enough to upload in full every day and skip the whole
 * incremental-vs-full question.
 *
 * A bundle holds commits, so it holds exactly what is TRACKED. The data files
 * are gitignored by default, because this repository is also a public template
 * and a fork must not be able to carry somebody's colleagues. `pnpm bootstrap`
 * offers to `git add -f` them, and refuses while the clone has a remote. If you
 * declined, or kept the remote, this backup contains code only — which is code
 * you can re-clone, so it protects nothing. `pnpm sync backup` says which it is
 * each run.
 *
 * Uploads run under the drive.file scope, so this job can only ever see and
 * modify files it created. It cannot reach the corpus.
 */

const FOLDER_NAME = "memex-backup";
const BUNDLE_NAME = "memex.bundle";
const PINNED_PATH = join(PROJECT_ROOT, "data", "pinned.txt");
const BACKUP_LOG_PATH = join(PROJECT_ROOT, "data", "backup.log");

/**
 * launchd opens StandardOutPath/StandardErrorPath at its own umask, not ours,
 * which on a default macOS umask leaves the log world-readable. It carries
 * sync output -- document titles, sender names, counts -- so tighten it on
 * every run. install-backup-agent.sh creates it 0600 up front; this covers the
 * case where somebody deletes the log and launchd recreates it at its umask.
 *
 * Best-effort: a backup must not fail because the log could not be chmodded.
 */
function tightenBackupLog(): void {
  try {
    if (existsSync(BACKUP_LOG_PATH)) chmodSync(BACKUP_LOG_PATH, 0o600);
  } catch {
    // ignore
  }
}

/** Files uploaded alongside the bundle, readable in Drive without a clone. */
const COMPANIONS = [
  // The restore runbook lives inside the bundle too, but you need it BEFORE you
  // know how to open a bundle. Chicken and egg; costs 4KB to break.
  { path: join(PROJECT_ROOT, "docs", "RESTORE.md"), name: "RESTORE.md", mimeType: "text/markdown" },
];

export type BackupResult = {
  bundleBytes: number;
  /** How many documents are pinned, or -1 when pinned.txt could not be read. */
  pinnedCount: number;
  committed: boolean;
  uploaded: string[];
  folderId: string;
};

export async function runBackup(opts: { dryRun?: boolean } = {}): Promise<BackupResult> {
  tightenBackupLog();

  // A dry run writes nothing — no pinned.txt, no commit — and only builds and
  // verifies the bundle. It used to skip the upload alone, which made
  // `--dry-run` the one command here that mutated the repository: testing the
  // backup rewrote data/pinned.txt and committed whatever was dirty under
  // data/, sweeping up work in progress under a generic message. `purge` and
  // `reap` both default to touching nothing, so this was the outlier, and the
  // word promises more than "skip the upload".
  //
  // The bundle is built from HEAD either way, so a dry run reports on the last
  // commit rather than on the working tree. That is the honest trade: it can
  // prove the bundle is well-formed and uploadable, not that uncommitted work
  // would survive. warnOnUncommittedCode() still runs, so anything dirty is
  // named.
  if (opts.dryRun) {
    warnOnUncommittedCode();
    const stagingDir = mkdtempSync(join(tmpdir(), "memex-backup-"));
    // Claimed, exactly as the real path below does it. Without this a dry run
    // suspended across a laptop sleep for more than an hour has no owner file,
    // so stagingIsSweepable() falls back to age alone and a concurrent real
    // run deletes the directory out from under it — which is the ENOENT the
    // owner file was added to prevent, reintroduced on the quieter path.
    writeFileSync(join(stagingDir, "owner.pid"), String(process.pid));
    const bundlePath = join(stagingDir, BUNDLE_NAME);
    try {
      createBundle(bundlePath);
      const bundleBytes = statSync(bundlePath).size;
      console.log(`[backup] bundle ${(bundleBytes / 1024).toFixed(0)}KB, verified`);
      console.log("[backup] dry run — nothing written, nothing committed, nothing uploaded.");
      console.log("[backup] the bundle was built from HEAD, so uncommitted work is not in it.");
      // Read-only, and the dry run is what RESTORE.md tells you to use to check
      // the backup is healthy. Without it a user with a remote still attached
      // saw "bundle 340KB, verified" and never the line saying none of their
      // data/ is in it -- the one thing the check exists to surface.
      reportDataCoverage();
      return {
        bundleBytes,
        // Same guard as exportPinned(): a restore can reach this before the
        // corpus DB exists, and getPinnedSourceKeys() would open a new empty one.
        pinnedCount: existsSync(SQLITE_DB_PATH) ? getPinnedSourceKeys().length : 0,
        committed: false,
        uploaded: [],
        folderId: "",
      };
    } finally {
      rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  const pinnedCount = exportPinned();
  const committed = commitDataChanges();
  warnOnUncommittedCode();
  reportDataCoverage();

  // mkdtemp, not a fixed path. Two runs overlapping — launchd firing at 12:00
  // while someone runs it by hand, or a laptop waking mid-run — shared one
  // directory, and the loser's `finally { rmSync(...) }` deleted the winner's
  // verified bundle between `git bundle verify` and the upload read. The
  // bundle itself could not be corrupted (git takes a .lock and renames
  // atomically), but that day's upload died with ENOENT.
  sweepStaleStaging();
  const stagingDir = mkdtempSync(join(tmpdir(), "memex-backup-"));
  // Claimed, so a later run can tell "abandoned an hour ago" from "suspended
  // across a laptop sleep and still going".
  writeFileSync(join(stagingDir, "owner.pid"), String(process.pid));
  const bundlePath = join(stagingDir, BUNDLE_NAME);

  try {
    createBundle(bundlePath);
    const bundleBytes = statSync(bundlePath).size;
    console.log(`[backup] bundle ${(bundleBytes / 1024).toFixed(0)}KB, verified`);

    const drive = await driveClient();
    const folderId = await ensureFolder(drive);
    const uploaded: string[] = [];

    await upload(drive, folderId, bundlePath, BUNDLE_NAME, "application/octet-stream");
    uploaded.push(BUNDLE_NAME);

    for (const companion of COMPANIONS) {
      if (!existsSync(companion.path)) continue;
      await upload(drive, folderId, companion.path, companion.name, companion.mimeType);
      uploaded.push(companion.name);
    }

    console.log(`[backup] uploaded ${uploaded.join(", ")} to Drive/${FOLDER_NAME}`);
    return { bundleBytes, pinnedCount, committed, uploaded, folderId };
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

// --- local preparation ------------------------------------------------------

/**
 * The pin list to write: everything live in the corpus, UNION everything
 * already on disk.
 *
 * Union, not replace, because nothing in this system ever clears a pin --
 * `setPinnedBySourceKeys` only ever runs `UPDATE ... SET pinned = 1`. So a key
 * on disk that the corpus cannot currently see means "not re-synced yet", not
 * "unpinned". Replacing lost exactly those.
 *
 * An earlier version guarded only the all-or-nothing case (`keys.length === 0`),
 * which missed the likelier one: after `rm memex.db` and a PARTIAL re-sync,
 * 30 of 50 pinned documents exist again, `restore-pinned` re-applies those 30
 * and reports "the rest are not in the corpus", and the next backup wrote a
 * 30-line file. The other 20 keys were gone from the only place they existed.
 *
 * `carried` is what the corpus could not confirm, so the caller can say so.
 * To shrink the list deliberately, delete data/pinned.txt: the next backup
 * then writes the live keys alone.
 */
/**
 * Write, then rename. `writeFileSync` truncates first, so a kill or a sleep
 * mid-write leaves a half-written file -- and these are the two files here
 * that cannot be re-derived from Google. Everything else in this module is
 * already careful about this (the bundle is built in a mkdtemp and renamed);
 * the pin list was not.
 *
 * Same directory, so the rename stays on one filesystem and is atomic. 0600
 * set on the temp file BEFORE the rename, so the final name is never briefly
 * world-readable.
 */
function writeFileAtomic(path: string, contents: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, contents, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // nothing more to do
    }
    throw err;
  }
}

export function unionPins(
  live: readonly string[],
  existingRaw: string,
): { keys: string[]; carried: string[] } {
  const onDisk = existingRaw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const liveSet = new Set(live);
  const carried = [...new Set(onDisk.filter((key) => !liveSet.has(key)))];
  return { keys: [...new Set([...live, ...carried])].sort(), carried: carried.sort() };
}

/**
 * `pinned` is hand-curated and has no upstream source, so unlike everything
 * else in SQLite it cannot be re-derived. Keyed on source_type + source_id —
 * the Google-side ids, which survive a rebuild — not the local document id,
 * which does not.
 */
function exportPinned(): number {
  if (!existsSync(SQLITE_DB_PATH)) return 0;
  const keys = getPinnedSourceKeys();

  // Never write an empty list over a populated file. There is no branch doing
  // that any more -- `unionPins` below returns a superset of what is on disk,
  // so a shorter file is not a state this can reach. The reasoning stays
  // because it is what the union is FOR.
  //
  // The old guard was `does memex.db exist`, which does not ask whether the
  // database has been POPULATED. Rebuild the corpus — a corruption, or the
  // `rm memex.db` that docs/RESTORE.md's partial-Drive-sync recovery invites —
  // and the next backup reads zero pins out of a half-built database and
  // truncates data/pinned.txt to zero bytes. `pinned` is hand-curated and has
  // no upstream source, so that is the one thing here a re-sync cannot rebuild.
  //
  // It is worse than it looks for two reasons. This runs FIRST, before git and
  // before the upload, so a backup that fails for any later reason has still
  // destroyed the list. And with trackDataFiles false the file is never
  // committed at all, so there is no copy in git, in the bundle or in Drive to
  // fall back on — the list exists in exactly one place and this deletes it.
  //
  // The cost of refusing: a user who deliberately unpins their last document
  // cannot get the file emptied by the tooling, because `restore-pinned` only
  // ever sets `pinned = 1` and never clears. They delete data/pinned.txt by
  // hand. That is over-retention of a list of ids -- pinned rows are spared by
  // both the age sweep and the revocation cascade -- against losing a
  // hand-curated list that nothing can rebuild. Easy trade.
  // A read that throws (permissions, I/O) must not take the backup down with
  // it: this exists to PROTECT the pin list, not to make it a single point of
  // failure for the bundle and the upload. An unreadable file is left alone.
  let existing = "";
  if (existsSync(PINNED_PATH)) {
    try {
      existing = readFileSync(PINNED_PATH, "utf8");
    } catch (err) {
      console.warn(
        `[backup] could not read data/pinned.txt (${String(err)}) — keeping it untouched.`,
      );
      return -1;
    }
  }

  const { keys: merged, carried } = unionPins(keys, existing);
  if (carried.length > 0) {
    console.warn(
      `[backup] ${carried.length} pinned key(s) in data/pinned.txt are not in the corpus ` +
        `right now — keeping them. Usually that means a rebuilt or half-synced memex.db. ` +
        `If you unpinned them on purpose, see below.`,
    );
    console.warn(
      "[backup] Once the sync has finished, `pnpm sync restore-pinned` re-applies them " +
        "— including any you unpinned by hand, since nothing here ever clears a pin. " +
        "To drop them for good, delete data/pinned.txt and run this again.",
    );
  }

  // 0600 like .env.local and data/config.json: these are Gmail thread ids,
  // Drive file ids and Chat space names — identifiers for the documents the
  // user cared about most, which is worth something to anyone reading them.
  // Atomic, and chmod inside it: writeFileSync's `mode` applies on CREATE
  // only, so a pinned.txt written before this change would keep its 0644.
  writeFileAtomic(PINNED_PATH, merged.length ? `${merged.join("\n")}\n` : "");
  console.log(`[backup] ${merged.length} pinned documents → data/pinned.txt`);
  return merged.length;
}

/**
 * Notes and docs are written casually and would otherwise sit uncommitted for
 * weeks, which is exactly the window in which a laptop dies.
 *
 * Both paths, not just data/. docs/ accumulates running prose — a fix log, a
 * record of wrong conclusions, whatever you keep — appended to as work happens
 * and exactly the kind of writing that stays dirty for a fortnight. That is the
 * same argument that put notes here. Nothing under docs/ is executable, so a
 * mid-edit sentence cannot break what a mid-edit function would, which is what
 * the original "source stays deliberate" rule was protecting.
 *
 * Still excluded: everything else. Source changes remain the engineer's call,
 * and CLAUDE.md sits at the repo root rather than under docs/ precisely so an
 * injection-persistence target is not swept up by an automated commit.
 *
 * This is a safety net, not the path. Commit deliberately, with a message that
 * says why; this only catches what was forgotten.
 */
const DATA_COMMIT_PATH = "data/";
/**
 * data/backup-policy.json is named separately because it is the one thing
 * under data/ that must be committed even when the user has refused to track
 * data/. It holds the refusal itself and no corpus content, and a restore
 * that comes back up without it reads as "nobody asked" — which force-adds
 * the very files the user said no to.
 */
const POLICY_COMMIT_PATH = "data/backup-policy.json";
const CODE_COMMIT_PATHS = ["docs/"];
const AUTO_COMMIT_PATHS = [DATA_COMMIT_PATH, ...CODE_COMMIT_PATHS];

/**
 * Which of those paths this run is allowed to commit.
 *
 * `forceAddable` already refuses to force-add data/ when the recorded answer
 * is no — but that only stops files becoming tracked. It does nothing about
 * files a PREVIOUS yes already tracked, and gitignore rules do not apply to
 * tracked files: a plain `git add -- data/` stages their new contents
 * regardless. So a user who accepted the offer, changed their mind, re-ran
 * `pnpm bootstrap` and answered no kept having every edit to their notes
 * committed and uploaded, while setup told them the opposite.
 *
 * An explicit no therefore drops data/ from the commit entirely. Already
 * tracked files stop being updated; reportDataCoverage says they are still
 * tracked and how to untrack them, because dropping them here does not remove
 * what is already in history.
 *
 * A remote does the same, for the same reason and one more. `forceAddable`
 * refuses to force-add once a remote exists, but that only stops files
 * BECOMING tracked -- so the sequence that matters is: clone, remove origin as
 * the README says, bootstrap, answer yes (data/ becomes tracked), then months
 * later add a remote to publish your fork of the code. Every edit to your
 * notes, people graph and about-me would keep being committed from that day
 * on, and one `git push` publishes your colleagues' names, work emails and
 * reporting lines. reportDataCoverage does warn in exactly this state, but it
 * warns into data/backup.log from a job on a timer while the job carries on
 * committing. The remote has to reach this decision too, not just that one.
 */
export function commitPathsFor(
  trackDataFiles: boolean | null,
  remotes: readonly string[] = [],
): string[] {
  if (remotes.length > 0) return [...CODE_COMMIT_PATHS, POLICY_COMMIT_PATH];
  if (trackDataFiles !== false) return [...AUTO_COMMIT_PATHS];
  return [...CODE_COMMIT_PATHS, POLICY_COMMIT_PATH];
}

/**
 * Gitignored on purpose, and backed up on purpose.
 *
 * These are ignored so a stray `git add .` cannot stage a colleague's details
 * or your own notes. But a bundle holds commits, so anything untracked is
 * simply absent from the backup — and these are the files that CANNOT be
 * re-fetched from Google after a rebuild. So the backup reaches past the
 * ignore rules deliberately, by name and never by wildcard.
 *
 * data/pinned.txt is the one that caught us out: `restore-pinned` is
 * documented as the way pins survive a rebuild, and it could never have
 * worked, because the file was ignored and nothing ever force-added it.
 */
export const FORCE_ADD_PATHS = [
  "data/config.json",
  "data/entities.json",
  "data/people-graph.json",
  "data/about-me.md",
  "data/pinned.txt",
  "data/notes",
];

/** Lets a test capture the git argv without running git. */
export type GitRunner = (args: string[]) => string;

/**
 * Could pushing to this remote put data somewhere other than this machine?
 *
 * Not "does a remote exist". `docs/RESTORE.md` tells you to rebuild with
 * `git clone ~/Downloads/memex.bundle memex`, and git sets `origin` to that
 * bundle PATH. Treating that as a publishing remote switched the force-add
 * off on every restored machine, so `data/notes/` — the one thing that cannot
 * be re-fetched from Google — silently stopped being backed up from the
 * restore onward. A filesystem path has nowhere to publish to; a URL with a
 * network scheme, or scp-style `user@host:path`, does.
 */
export function isPublishableRemoteUrl(url: string): boolean {
  const u = url.trim();
  if (!u) return false;

  // file:// is a local path wearing a scheme, so unwrap it before anything
  // else and judge it as a path.
  const local = /^file:\/\//i.test(u) ? u.replace(/^file:\/\//i, "") : u;

  if (local === u) {
    // A colon BEFORE any slash means a transport: `https://…`, `ssh://…`,
    // `git@host:path`, or scp-style `host:path` / `host:/abs/path` with the
    // username left to ~/.ssh/config. All of them accept a push.
    const colon = u.indexOf(":");
    const slash = u.indexOf("/");
    if (colon > 0 && (slash === -1 || colon < slash)) return true;
  }

  // What is left is a filesystem path. A git BUNDLE is a single file and
  // there is no push-to-bundle operation, so a clone whose remote is one has
  // nowhere to publish to — that is the restore case `docs/RESTORE.md`
  // creates, and the only exception. Any other path accepts a push: a bare
  // repo on a mounted share, a sibling working copy.
  //
  // The suffix test is applied ONLY here, and that placement is the fix for a
  // real hole: testing `.bundle` against the whole URL meant a GitHub repo
  // NAMED memex.bundle — `https://github.com/you/memex.bundle` — read as
  // "nowhere to publish", force-added the notes and the people graph, and
  // silenced the warning that exists to catch exactly that. One `git push`
  // and undoing it is a history rewrite.
  return !/\.bundle$/i.test(local);
}

/** Names of remotes that could actually publish, from `git remote -v`. */
export function publishableRemotes(run: GitRunner): string[] {
  const names = new Set<string>();
  for (const line of run(["remote", "-v"]).split("\n")) {
    // "<name>\t<url> (fetch|push)". Splitting on whitespace truncated any URL
    // containing a space — "/Volumes/My Drive/memex.bundle" became
    // "/Volumes/My" — which reads as publishable and quietly turned the
    // force-add off for good on that machine. Take the name up to the tab and
    // the URL up to the trailing " (fetch)" marker instead.
    const m = /^(\S+)\t(.*?)\s+\((?:fetch|push)\)\s*$/.exec(line);
    if (!m) continue;
    if (isPublishableRemoteUrl(m[2]!)) names.add(m[1]!);
  }
  return [...names];
}

/**
 * Which gitignored data files this backup may force-add. Pure, and exported,
 * because the answer is a privacy decision and the wrong answer is silent:
 * force-adding in a clone that can be pushed puts colleagues' names and the
 * user's own notes one `git push` from being public.
 */
export function forceAddable(
  remotes: readonly string[],
  present: readonly string[],
  trackDataFiles: boolean | null = null,
): string[] {
  if (remotes.length > 0) return [];
  // An explicit "no" at setup outranks the inference from the remote's URL.
  // Without this, `pnpm bootstrap` could ask "Track data/ in this clone?",
  // take the user's no — and the daily timer would track the files anyway,
  // which is the one answer the user actually gave being ignored.
  if (trackDataFiles === false) return [];
  // null means nobody has asked, which is the state of a machine rebuilt from
  // a bundle. Force-add there, or data/notes — the one thing that cannot be
  // re-fetched from Google — silently stops being backed up from the restore
  // onward. reportDataCoverage says out loud which way each run went.
  return [...present];
}

/**
 * Say, every run, whether this bundle actually contains the user's data.
 *
 * The failure this exists for is silent by construction: the data files are
 * gitignored, `git add -- data/` does not add ignored files, and
 * `git status --porcelain` does not list them either — so a backup that
 * protects nothing looks exactly like one that works.
 */
function reportDataCoverage(): void {
  const tracked = git(["ls-files", "--", ...FORCE_ADD_PATHS])
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.endsWith(".gitkeep"));

  const remotes = publishableRemotes(git);

  // Checked BEFORE the tracked count, not after. Reporting "bundle includes N
  // of your data file(s)" and returning meant that once anything had tracked
  // them, the remote warning became unreachable — the one message that would
  // have told you, silenced by the situation it exists to report.
  if (remotes.length > 0 && tracked.length > 0) {
    console.warn(
      `[backup] ⚠️  ${tracked.length} of your data file(s) are TRACKED IN GIT and this\n` +
        `         clone has a remote (${remotes.join(", ")}). A push would publish them.\n` +
        `         FIRST remove the remote: git remote remove ${remotes[0]}\n` +
        "         Then untrack them if you want: git rm --cached -r -- data/\n" +
        "         (that clears the index, NOT history — if you have already pushed,\n" +
        "          treat the contents as published.)",
    );
    return;
  }

  // Tracked, but the recorded answer says not to track. commitDataChanges has
  // already stopped updating them — say so, because "I answered no" and "my
  // notes are in this bundle" are both true at once, and only the second is
  // visible from the bundle.
  if (tracked.length > 0 && getConfig().backup.trackDataFiles === false) {
    console.warn(
      `[backup] ⚠️  you answered NO to tracking data/, but ${tracked.length} data file(s)\n` +
        "         are still TRACKED from an earlier yes. This run did not commit any\n" +
        "         changes to them, so the bundle holds whatever was committed last.\n" +
        "         To take them out of the index: git rm --cached -r -- data/\n" +
        "         (that clears the index, NOT history — earlier commits still have\n" +
        "          the contents, and so does every bundle already on Drive.)",
    );
    return;
  }

  if (tracked.length > 0) {
    console.log(`[backup] bundle includes ${tracked.length} of your data file(s)`);
    return;
  }

  // A recorded no is an answer, not a misconfiguration. Nagging someone every
  // run to reverse the choice they made at setup is how a warning that matters
  // gets tuned out — and this is the COMMON shape after a no, where the branch
  // above (still tracked from an earlier yes) is the rare one.
  if (getConfig().backup.trackDataFiles === false) {
    console.log(
      "[backup] bundle holds code only — you answered no to tracking data/.\n" +
        "         data/notes/ cannot be re-fetched from Google, so it is backed up\n" +
        "         nowhere. Set trackDataFiles true in data/backup-policy.json, or\n" +
        "         delete that file and re-run `pnpm bootstrap`, to change this.",
    );
    return;
  }

  console.warn(
    "[backup] ⚠️  this bundle contains CODE ONLY — none of your notes, config or\n" +
      "         people graph are tracked, so they are not backed up anywhere." +
      (remotes.length > 0
        ? `\n         This clone has a remote (${remotes.join(", ")}), which is why: tracking\n` +
          "         your data with a remote attached risks pushing your colleagues'\n" +
          "         details. Run `git remote remove <name>`, then `pnpm bootstrap` again."
        : "\n         Run `pnpm bootstrap` and accept the offer to track data/ in git."),
  );
}

/**
 * Title the commit by what is IN it, not by what this run was allowed to add.
 *
 * On a recorded no the allowed set is docs/ plus data/backup-policy.json, so
 * keying the title off "is data/ allowed" titled a commit that really did
 * contain a data/ file "backup: snapshot docs".
 */
export function commitTitle(commitPaths: readonly string[], files: readonly string[]): string {
  const data = files.filter((f) => f.startsWith(DATA_COMMIT_PATH));
  if (data.length === 0) return "backup: snapshot docs";
  // On a recorded no the only data/ path that can appear is the policy file.
  if (!commitPaths.includes(DATA_COMMIT_PATH)) return "backup: snapshot docs and the backup policy";
  return "backup: snapshot notes, config, pinned list and docs";
}

/**
 * Clear staging directories left by runs that were killed mid-bundle.
 *
 * A private directory per run fixed two overlapping runs deleting each other's
 * bundle, but traded one reusable directory for one leaked directory per
 * crash — each holding a full `git bundle` of the repository, which with data
 * tracking on includes data/notes/. mkdtemp makes them 0700 inside the
 * per-user $TMPDIR so nothing is exposed, but they are the whole history and
 * they should not pile up waiting on macOS to sweep /var/folders.
 *
 * An hour, because a backup that has been running that long is not running —
 * except that it might be: a laptop suspended across a sleep resumes with its
 * staging directory an hour old, and sweeping it fails that run's upload with
 * ENOENT, which is the regression the private directory was added to prevent.
 * So the owner's pid is written beside the bundle and a directory whose owner
 * is still alive is never swept — but only up to PID_TRUST_MS. Pids are
 * recycled, and `process.kill(pid, 0)` cannot tell this run's 4821 from some
 * unrelated process that got 4821 later. Without an upper bound one recycled
 * pid protects a leaked staging directory for as long as the machine stays
 * up, and that directory holds a full `git bundle --all` — with data tracking
 * on, that includes data/notes/. A backup that has been running for a day is
 * not running.
 */
const PID_TRUST_MS = 24 * 60 * 60 * 1000;

export function stagingIsSweepable(dir: string, now: number, ageMs: number): boolean {
  let stat;
  try {
    // lstat, not stat: a symlink that POINTS at a directory passes
    // stat().isDirectory(), and the caller's rmSync is recursive and forced.
    // rmSync does unlink the link rather than the target, so nothing is lost
    // either way — but a stray file or link that merely carries the name is
    // not ours to delete, and lstat is what actually says so.
    stat = lstatSync(dir);
  } catch {
    return false;
  }
  if (!stat.isDirectory()) return false;
  // Deliberately NOT Math.abs(). A directory whose mtime is in the FUTURE --
  // a laptop that booted with a dead RTC, a restored VM snapshot, NTP
  // stepping back afterwards -- makes this negative, so nothing is swept
  // until wall-clock time passes the stamp. That is a disk leak (0700 inside
  // a 0700 $TMPDIR, so nothing is exposed) and it is the SAFE direction:
  // abs() would make a live run's directory, stamped in the future, look
  // older than the trust window and delete it underneath the run. A leaked
  // bundle costs space; a deleted one costs the backup.
  //
  // The mirror case stands and is accepted, and the ORDINARY trigger is not a
  // clock step: the directory's mtime is set when mkdtemp and the owner file
  // are written and does not advance while the bundle is written or uploaded,
  // so a run suspended across a closed lid for more than a day is live with a
  // stale-looking directory, and a concurrent run sweeps it. A clock step
  // forward does it too, and is rarer. The bound is measured against the
  // directory's mtime rather than the owner process's start time, and reading
  // a process's start time portably is more machinery than one failed backup,
  // retried the next day, is worth. The sweeping run's own backup succeeds;
  // the suspended one dies with ENOENT.
  if (now - stat.mtimeMs <= ageMs) return false;
  try {
    const pid = Number(readFileSync(join(dir, "owner.pid"), "utf8").trim());
    if (Number.isInteger(pid) && pid > 0) {
      let alive: boolean;
      try {
        process.kill(pid, 0);
        alive = true;
      } catch (err) {
        // EPERM is the only error that means "alive": a live process under
        // another uid, which this one may not signal. ESRCH means gone, and
        // everything else (ERR_OUT_OF_RANGE from a pid like 2**31, which gets
        // past the isInteger guard above) means the file does not hold a pid
        // at all. Treating all of those as alive bought a leaked bundle the
        // full day of protection instead of sweeping it at the age floor.
        const code =
          typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
        alive = code === "EPERM";
      }
      // Alive — or a recycled pid wearing this one's number. Trust it for a
      // day, which is far longer than any real backup and far shorter than
      // forever. Past that, fall through and sweep.
      //
      // The bound has to cover the EPERM branch too, and for one round it did
      // not: the check sat inside the kill-succeeds path, so a pid recycled
      // into another user's process protected a leaked staging directory —
      // a full `git bundle --all` — for as long as the machine stayed up.
      // That is exactly the unbounded trust this bound was added to remove.
      if (alive && now - stat.mtimeMs <= PID_TRUST_MS) return false;
    }
  } catch {
    // No owner file, an unreadable one, or one that is not a file: a
    // directory from before this existed, or one abandoned between mkdtemp
    // and the write. Age alone decides. That means a LIVE run whose owner.pid
    // is empty or unreadable can be swept -- not reachable from the writer,
    // which does a single writeFileSync immediately after mkdtemp, so the
    // window is shorter than the age floor by orders of magnitude.
  }
  return true;
}

/**
 * Does this $TMPDIR entry belong to a backup run?
 *
 * `memex-backup` with no suffix is the fixed staging path that mkdtemp
 * replaced. A directory left behind by that version holds a full
 * `git bundle --all` of the repository — with data tracking on, that includes
 * data/notes/ — and the suffixed-only check meant nothing would ever remove
 * it. Age and ownership still decide; this only decides what to look at.
 */
export function isStagingName(name: string): boolean {
  return name === "memex-backup" || name.startsWith("memex-backup-");
}

function sweepStaleStaging(): void {
  try {
    for (const name of readdirSync(tmpdir())) {
      if (!isStagingName(name)) continue;
      const dir = join(tmpdir(), name);
      try {
        if (stagingIsSweepable(dir, Date.now(), 60 * 60 * 1000)) {
          rmSync(dir, { recursive: true, force: true });
        }
      } catch {
        // Another run's directory, or gone already.
      }
    }
  } catch {
    // Cannot read $TMPDIR. Not worth failing a backup over.
  }
}

export function commitDataChanges(run: GitRunner = git): boolean {
  // Force-add first, but ONLY with no remote. `git status --porcelain -- data/`
  // does not list ignored files, so checking it before staging meant a run
  // where only pinned.txt had changed looked clean and returned early.
  const present = FORCE_ADD_PATHS.filter((rel) => existsSync(join(PROJECT_ROOT, rel)));
  const trackDataFiles = getConfig().backup.trackDataFiles;
  const remotes = publishableRemotes(run);
  const forced = forceAddable(remotes, present, trackDataFiles);
  if (forced.length > 0) run(["add", "-f", "--", ...forced]);
  const commitPaths = commitPathsFor(trackDataFiles, remotes);
  // Each path separately, and tolerantly: `git add -- docs/` exits 128 when
  // the pathspec matches nothing git knows about, which is the same hazard
  // the commit below was fixed for. Unhandled here it is worse — it throws
  // before the bundle is built, so a deleted docs/ means NO backup rather
  // than a code-only one.
  for (const path of commitPaths) {
    try {
      run(["add", "--", path]);
    } catch {
      // Nothing of ours there to stage. The staged check below decides.
    }
  }

  // Scoped to the paths this function is allowed to commit, and `-z` because
  // git C-QUOTES any path with a non-ASCII byte by default: a note called
  // "café.md" comes back as the literal string "data/notes/caf\303\251.md",
  // quotes included, which does not match itself as a pathspec. Feeding that
  // to `git commit --` fails, and since the file then stays uncommitted it
  // fails again on every later run — one accented filename would have stopped
  // data/ and docs/ reaching the bundle from that day on. -z emits raw bytes.
  const files = run(["diff", "--cached", "--name-only", "-z", "--", ...commitPaths])
    .split("\0")
    .filter((f) => f.length > 0);
  if (files.length === 0) return false;

  // The pathspec goes on the COMMIT as well, not only on the check above.
  // `git commit` without one commits the ENTIRE index, so scoping the check
  // alone fixed nothing: a developer's unrelated staged work still went into
  // a commit titled "backup: snapshot ..." with --no-verify, made by a job on
  // a timer while nobody was watching. No Date.now() formatting games — git
  // stamps the commit itself.
  // Pathspec of the exact files, not the directories: `git commit -- docs/`
  // is FATAL when a pathspec matches nothing git knows about, and the old
  // pathspec-less commit could not fail that way at all. A directory that is
  // empty or entirely untracked would have turned a silent daily backup into
  // a silent daily outage under launchd.
  try {
    run([
      "commit",
      "-m",
      commitTitle(commitPaths, files),
      "--no-verify",
      "--",
      ...files,
    ]);
  } catch (err) {
    // The bundle is the valuable half. A commit that fails means this run's
    // data/ changes are not in it, which is worth shouting about — but not
    // worth skipping the upload of everything already committed.
    // Unstage exactly what WE force-added. Those are gitignored files the user
    // never staged themselves, and leaving them in the index means a later
    // `git commit -am` of the user's own work sweeps the people graph and the
    // notes into history — in a repo that may since have gained a remote.
    // Only the forced paths: anything else in the index is the user's.
    if (forced.length > 0) {
      try {
        run(["reset", "-q", "--", ...forced]);
      } catch {
        // Best effort. The warning below names the files either way.
      }
    }
    console.warn(
      `[backup] could not commit ${commitPaths.join(" and ")}: ${err instanceof Error ? err.message : err}\n` +
        "         The bundle below is still built and uploaded, but it will NOT\n" +
        "         contain these changes. Your own tracked edits are left staged.\n" +
        (forced.length > 0
          ? "         The gitignored data files this run force-added have been\n" +
            "         unstaged again, so they do not ride along in the next commit\n" +
            "         you make by hand (once tracked, `-a` stages them anyway).\n"
          : "") +
        files.map((f) => `           ${f}`).join("\n"),
    );
    return false;
  }
  console.log(`[backup] committed ${files.length} file(s) under ${commitPaths.join(", ")}`);
  return true;
}

/** A bundle only holds commits, so uncommitted code is silently not backed up. */
function warnOnUncommittedCode(): void {
  // -z for the same reason the staged read uses it: without it git C-quotes
  // any non-ASCII filename, so the warning names a file the user does not
  // have. In -z form each entry is "XY <path>\0", and a rename or copy adds
  // a second "\0<old>" field that must be consumed, not read as a file.
  const entries = git(["status", "--porcelain", "-z"]).split("\0");
  const files: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.length === 0) continue;
    // "XY path": the status is two columns and a space, so the path is at 3.
    files.push(entry.slice(3));
    // R and C carry the old path in the NEXT field. The new path is the one
    // missing from the bundle, so skip the old one rather than list it.
    if (entry[0] === "R" || entry[0] === "C" || entry[1] === "R" || entry[1] === "C") i++;
  }
  if (files.length === 0) return;
  console.warn(
    `[backup] WARNING: ${files.length} uncommitted file(s) will NOT be in the bundle:\n` +
      files.map((f) => `           ${f}`).join("\n"),
  );
}

function createBundle(bundlePath: string): void {
  git(["bundle", "create", bundlePath, "--all"]);
  // Verify before upload: a truncated bundle that overwrites a good one is the
  // one failure mode where the backup is worse than no backup at all.
  git(["bundle", "verify", bundlePath]);
}

function git(args: string[]): string {
  return execFileSync("git", args, {
    cwd: PROJECT_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// --- Drive ------------------------------------------------------------------

type Drive = Awaited<ReturnType<typeof driveClient>>;

/**
 * Under drive.file this only ever sees folders this client created, so the
 * search cannot collide with an unrelated user folder of the same name.
 */
async function ensureFolder(drive: Drive): Promise<string> {
  const found = await drive.files.list({
    q:
      `name = '${FOLDER_NAME}' and mimeType = 'application/vnd.google-apps.folder' ` +
      `and trashed = false and 'root' in parents`,
    fields: "files(id, name)",
    pageSize: 10,
  });

  const existing = found.data.files?.[0]?.id;
  if (existing) return existing;

  const created = await drive.files.create({
    requestBody: {
      name: FOLDER_NAME,
      mimeType: "application/vnd.google-apps.folder",
      parents: ["root"],
    },
    fields: "id",
  });
  const id = created.data.id;
  if (!id) throw new Error(`Drive did not return an id for the ${FOLDER_NAME} folder`);
  console.log(`[backup] created Drive folder ${FOLDER_NAME}`);
  return id;
}

/**
 * Update in place when the file already exists rather than creating a second
 * one. Drive keeps the previous content as a revision, so yesterday's bundle
 * stays recoverable through the version history without a dated filename and
 * an ever-growing folder.
 */
async function upload(
  drive: Drive,
  folderId: string,
  path: string,
  name: string,
  mimeType: string,
): Promise<void> {
  const found = await drive.files.list({
    q: `name = '${name}' and trashed = false and '${folderId}' in parents`,
    fields: "files(id)",
    pageSize: 10,
  });

  const media = { mimeType, body: createReadStream(path) };
  const existing = found.data.files?.[0]?.id;

  if (existing) {
    await drive.files.update({ fileId: existing, media, fields: "id" });
  } else {
    await drive.files.create({
      requestBody: { name, parents: [folderId] },
      media,
      fields: "id",
    });
  }
}

// --- restore helper ---------------------------------------------------------

/**
 * Re-apply data/pinned.txt after a rebuild. Separate command because it has to
 * run AFTER `pnpm sync:all` has recreated the rows it points at.
 */
export function restorePinned(): number {
  if (!existsSync(PINNED_PATH)) {
    console.log("[backup] no data/pinned.txt — nothing to restore");
    return 0;
  }
  const keys = readFileSync(PINNED_PATH, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  // An empty pinned.txt is the normal case for anyone who has never pinned
  // anything, but returning silently made a restore step look like it had not
  // run at all. Every other path here logs; this one has to as well, or "no
  // output" is ambiguous between success and failure.
  if (!keys.length) {
    console.log("[backup] data/pinned.txt is empty — no pins were recorded, nothing to restore");
    // Said out loud because this message used to be reachable after the file
    // had been emptied by a backup run against a rebuilt corpus, where "no
    // pins were recorded" was simply false and steered people away from
    // looking further. exportPinned() refuses that write now, but an install
    // that was already truncated still lands here.
    console.log("[backup] if you expected pins here, check `git log -p -- data/pinned.txt`");
    return 0;
  }

  const applied = setPinnedBySourceKeys(keys);
  console.log(`[backup] re-pinned ${applied}/${keys.length} documents`);
  if (applied < keys.length) {
    console.warn("[backup] the rest are not in the corpus — deleted upstream, or aged out");
  }
  return applied;
}
