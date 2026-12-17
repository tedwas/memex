import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Build `@memex/shared` before a test that depends on it.
 *
 * `@memex/shared/server` resolves to `dist`, not `src`. So any test whose
 * subject reaches into shared — every child-process test here does — runs
 * against the LAST BUILD, not the working tree. `turbo run test` builds first
 * (`dependsOn: ["^build"]`); `node --import tsx --test` straight from this
 * package does not.
 *
 * That gap is not academic: two mutations to shared survived a direct run and
 * died under turbo — a false green that looks exactly like a pass, in the
 * tests guarding whether private notes get committed.
 *
 * This BUILDS rather than warning about staleness, because the obvious check
 * does not work: a cached turbo build leaves dist's mtime older than src, so
 * an mtime comparison cries stale on a perfectly current tree and gets
 * deleted by the third person who hits it. Up to date, this costs the ~200ms
 * of a turbo cache hit; out of date, it costs a build and the test is right.
 */
let built = false;

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

/**
 * One builder at a time, across PROCESSES.
 *
 * `node --test` runs each test file in its own process, and `built` is
 * per-process — so all seven files that call this shelled out to turbo at the
 * same moment, each writing `packages/shared/dist` while the others were
 * importing from it. Nothing locked. It never failed here, which is the worst
 * way for a race to behave.
 *
 * `mkdir` is the lock because it is atomic: it either creates the directory
 * or fails with EEXIST, with no window in between.
 *
 * A held lock is broken when its OWNER IS GONE, not when it is merely old.
 * Age was the first design and it is the wrong question: the timeout has to
 * exceed the slowest honest build, so it was 120s — which meant one killed
 * test run left a lock that blocked every later run for two full minutes, and
 * a genuinely slow build got its lock broken under it and then deleted its
 * successor's lock on the way out. The owner file carries the holder's pid,
 * `kill(pid, 0)` answers "is that process still alive" in microseconds, and a
 * leaked lock is now cleared on the first poll. STALE_MS survives only for a
 * lock with no readable owner file, and as the bound on how long we wait for
 * a holder that IS alive before giving up and building unlocked.
 *
 * Every failure mode resolves to "build without the lock" — what every run did
 * before this existed. So the worst case is the race it replaces, never a hung
 * or failed suite. A non-EEXIST mkdir error (root-owned node_modules after
 * `sudo pnpm install`, a read-only mount) used to spin at 100% CPU forever,
 * because the catch handling it skipped both the sleep and the deadline.
 */
const LOCK_DIR = join(REPO_ROOT, "node_modules", ".memex-shared-build.lock");
const STALE_MS = 120_000;
const WAIT_MS = 50;

/** Synchronous sleep — this runs before any test, so blocking is the point. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const errCode = (err: unknown): string =>
  typeof err === "object" && err !== null && "code" in err ? String(err.code) : "";

/**
 * What this process writes inside its own lock: its pid, and a token nobody
 * else can guess.
 *
 * The token is re-read before the lock is removed, so a process whose lock was
 * broken cannot delete the lock its successor now holds — it finds a token
 * that is not its own and leaves it alone.
 */
const OWNER_TOKEN = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const ownerFile = join(LOCK_DIR, "owner");

/**
 * Is the process named in the lock still running?
 *
 * "unknown" when there is no owner file yet (the holder is between its mkdir
 * and its write) or the pid will not parse. Only that case falls back to age,
 * because age cannot tell a dead holder from a slow one — which is how the
 * first version of this broke a LIVE builder's lock at the 120s mark and then
 * let two builds run at once. A holder that answers `kill(pid, 0)` is waited
 * on for as long as the deadline allows, however slow its build is.
 */
function holderState(): "alive" | "gone" | "unknown" {
  let pid: number;
  try {
    pid = Number(readFileSync(ownerFile, "utf8").split("-")[0]);
  } catch {
    return "unknown";
  }
  if (!Number.isInteger(pid) || pid <= 0) return "unknown";
  try {
    // Signal 0 checks for existence without delivering anything.
    process.kill(pid, 0);
    return "alive";
  } catch (err) {
    // ESRCH: no such process. EPERM: alive, owned by another user.
    return errCode(err) === "ESRCH" ? "gone" : "alive";
  }
}

function acquireLock(): boolean {
  const deadline = Date.now() + STALE_MS;
  for (;;) {
    try {
      mkdirSync(LOCK_DIR);
      writeFileSync(ownerFile, OWNER_TOKEN);
      return true;
    } catch (err) {
      // Anything other than "someone already holds it" means we cannot lock
      // here at all — no permission, no directory, read-only disk. Retrying
      // cannot change that, and spinning on it is how this hung.
      if (errCode(err) !== "EEXIST") return false;
      let stale = false;
      try {
        const state = holderState();
        // Age decides ONLY when liveness cannot. A holder that is alive keeps
        // its lock no matter how long its build takes; we wait, and give up by
        // building unlocked if the deadline passes.
        stale =
          state === "gone" ||
          (state === "unknown" && Date.now() - statSync(LOCK_DIR).mtimeMs > STALE_MS);
      } catch (statErr) {
        // ENOENT: it vanished between the failed mkdir and the stat, so try
        // again immediately. Anything else (EACCES on another uid's lock) is
        // not ours to break.
        if (errCode(statErr) === "ENOENT") continue;
        return false;
      }
      if (stale) {
        try {
          rmSync(LOCK_DIR, { recursive: true, force: true });
        } catch {
          // Another uid's lock, or another waiter beat us to it.
          return false;
        }
        continue;
      }
      if (Date.now() > deadline) return false;
      sleepSync(WAIT_MS);
    }
  }
}

function releaseLock(): void {
  try {
    if (readFileSync(ownerFile, "utf8") !== OWNER_TOKEN) return;
    rmSync(LOCK_DIR, { recursive: true, force: true });
  } catch {
    // Already gone, or not readable. Either way, not ours to clean up.
  }
}

export function ensureSharedIsBuilt(): void {
  if (built) return;

  // The workspace's own turbo, not `npx`. npx resolves the same binary here,
  // but it is twice as slow and would reach the REGISTRY if it ever failed to
  // resolve — a network call inside a test, on a machine that may not have a
  // network. node_modules/.bin only exists after `pnpm install`, which is a
  // prerequisite for running tests at all.
  const localTurbo = join(REPO_ROOT, "node_modules", ".bin", "turbo");
  const [cmd, pre] = existsSync(localTurbo) ? [localTurbo, [] as string[]] : ["npx", ["turbo"]];

  const locked = acquireLock();
  try {
    const res = spawnSync(cmd, [...pre, "run", "build", "--filter=@memex/shared"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    if (res.status !== 0) {
      throw new Error(
        "could not build @memex/shared, so these tests would run against a stale\n" +
          `dist and prove nothing:\n${res.stderr || res.stdout}`,
      );
    }
  } finally {
    if (locked) releaseLock();
  }
  built = true;
}
