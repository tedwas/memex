import {
  clearSyncCursor,
  closeQmdStore,
  getAllSyncState,
  getDocumentCount,
  getDocumentCountsBySource,
  getSyncState,
  invalidateSearchCache,
  clearPendingRemovals,
  pendingRemovalCounts,
  pendingRemovals,
  recordPendingRemovals,
  PROJECT_ROOT,
  qmdEmbeddingBacklog,
  qmdIndexedCount,
  qmdUpdate,
  SOURCE_TYPES,
  type SourceType,
} from "@memex/shared/server";
import dotenv from "dotenv";
import { join } from "node:path";
import { GmailAgent } from "./agents/gmail.js";
import { GoogleCalendarAgent } from "./agents/google-calendar.js";
import { GoogleChatAgent } from "./agents/google-chat.js";
import { GoogleDriveAgent } from "./agents/google-drive.js";
import { MeetingNotesAgent } from "./agents/meeting-notes.js";
import { NotesAgent } from "./agents/notes.js";
import {
  describeError,
  removedSourceIdsFrom,
  sleep,
  type SyncAgent,
  type SyncOptions,
  type SyncResult,
} from "./agents/base.js";
import { runPostSync } from "./post-sync/index.js";
import { draftPeopleGraph } from "./draft-graph.js";
import { enrichPeopleGraph } from "./enrich-people.js";
import { writeAccessRequests } from "./access-requests.js";
import { runSetup } from "./setup.js";
import { writeQuickNote } from "./quick-note.js";
import { purge, reapOrphans } from "./purge.js";
import { restorePinned, runBackup } from "./backup.js";
import { startHttp, startStdio } from "./mcp-server.js";

dotenv.config({ path: join(PROJECT_ROOT, ".env.local"), quiet: true });

const AGENTS: Record<SourceType, () => SyncAgent> = {
  "google-drive": () => new GoogleDriveAgent(),
  gmail: () => new GmailAgent(),
  "google-chat": () => new GoogleChatAgent(),
  "google-calendar": () => new GoogleCalendarAgent(),
  notes: () => new NotesAgent(),
};

// --- argument parsing -------------------------------------------------------

type Args = {
  command: string;
  /** Non-flag arguments after the command word. `note` uses these as its text. */
  rest: string[];
  opts: SyncOptions;
  embed: boolean;
  commit: boolean;
  dryRun: boolean;
  http: boolean;
  port: number;
  /** `reset-cursor google-drive` only: proceed despite losing pending removals. */
  acceptRemovalLoss: boolean;
};

/**
 * Read a flag's value in either form, returning it with the index to resume at.
 *
 * `--limit N` and `--limit=N` used to take different paths and only the first
 * validated: `--limit=abc` ran with NaN, `--limit=-5` ran with -5, and a flag
 * given no value at all was accepted as undefined. One reader, one set of rules.
 */
function readValue(argv: string[], i: number, flag: string): { value: string; next: number } {
  const arg = argv[i]!;
  if (arg.startsWith(`${flag}=`)) {
    const value = arg.slice(flag.length + 1);
    if (!value) throw new Error(`${flag} needs a value`);
    return { value, next: i };
  }
  const value = argv[i + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
  return { value, next: i + 1 };
}

function positiveInt(flag: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${flag} needs a positive integer, got "${raw}"`);
  }
  return value;
}

function parseArgs(argv: string[]): Args {
  const opts: SyncOptions = {};
  const rest: string[] = [];
  let command = "";
  let embed = true;
  let commit = false;
  let dryRun = false;
  let http = false;
  let port = 8182;
  let portGiven = false;
  let acceptRemovalLoss = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    // `note` takes free text, so stop parsing flags once it starts: a thought
    // worth capturing may well begin with a dash, and silently turning it into
    // a usage error loses the note.
    if (command === "note") {
      rest.push(arg);
      continue;
    }
    if (arg === "--no-embed") {
      embed = false;
    } else if (arg === "--commit") {
      commit = true;
    } else if (arg === "--http") {
      http = true;
    } else if (arg === "--port" || arg.startsWith("--port=")) {
      const read = readValue(argv, i, "--port");
      port = positiveInt("--port", read.value);
      portGiven = true;
      i = read.next;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--limit" || arg.startsWith("--limit=")) {
      const read = readValue(argv, i, "--limit");
      opts.limit = positiveInt("--limit", read.value);
      i = read.next;
    } else if (arg === "--accept-removal-loss") {
      acceptRemovalLoss = true;
    } else if (arg === "--force-export") {
      opts.forceExport = true;
    } else if (arg === "--since" || arg.startsWith("--since=")) {
      const read = readValue(argv, i, "--since");
      opts.since = read.value;
      i = read.next;
    } else if (arg === "--help" || arg === "-h") {
      // Asking for help must never be an error, and must never start a sync.
      command = "help";
    } else if (arg.startsWith("-")) {
      // Unrecognised flags used to be dropped in silence, so a typo like
      // `--limt 5` ran an unbounded sync when a 5-document smoke test was
      // intended, and the stray `5` went nowhere.
      throw new Error(`Unknown option "${arg}". Run \`pnpm sync help\` for the list.`);
    } else if (command) {
      rest.push(arg);
    } else {
      command = arg;
    }
  }

  if (opts.since) {
    // Shape AND value. The shape test alone let "2026-13-45" through: Gmail
    // and Chat re-check it with Date.parse and throw, but Drive and Calendar
    // return "" from cursorFromSince without looking, so it reached files.list
    // and events.list as a literal and came back as an opaque Google 400.
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(opts.since);
    const d = m ? new Date(`${opts.since}T00:00:00Z`) : null;
    const real =
      d &&
      !Number.isNaN(d.getTime()) &&
      d.getUTCFullYear() === Number(m![1]) &&
      d.getUTCMonth() + 1 === Number(m![2]) &&
      d.getUTCDate() === Number(m![3]);
    if (!real) throw new Error(`--since must be a real YYYY-MM-DD date, got "${opts.since}"`);
  }
  // The retention clamp lives in SyncAgent.retentionFloorISO, which knows which
  // source it is clamping for. Doing it here meant asking for a single horizon
  // across every source at once, and one exempt source disabled it for all.
  // Flags without a command used to fall through to the help text and exit 0,
  // which reads as success. `pnpm sync --limit 50` then synced nothing, and the
  // next `pnpm sync status` showed a clean zero-document corpus that looked
  // like a working pipeline with no data yet.
  // The stdio transport has nowhere to put a port, so it used to be accepted
  // and dropped: `pnpm sync mcp --port 9999` started on stdio and the caller
  // had no way to tell.
  if (portGiven && !http) {
    throw new Error("--port only applies with --http — the stdio transport does not listen on one.");
  }
  // These two say opposite things. `--dry-run` used to set commit = false, so
  // the winner was whichever came last on the line: `purge --dry-run --commit`
  // deleted, and `purge --commit --dry-run` did not.
  if (commit && dryRun) {
    throw new Error("--commit and --dry-run contradict each other — pass one or the other.");
  }
  if (!command && argv.length > 0) {
    throw new Error(
      `No command given — only flags (${argv.join(" ")}). ` +
        `Did you mean \`pnpm sync:all ${argv.join(" ")}\`, or a single source, ` +
        `e.g. \`pnpm sync gmail ${argv.join(" ")}\`? Run \`pnpm sync help\` for the list.`,
    );
  }
  return {
    command: command || "help",
    rest,
    opts,
    embed,
    commit,
    dryRun,
    http,
    port,
    acceptRemovalLoss,
  };
}

// --- commands ---------------------------------------------------------------

async function runAgent(sourceType: SourceType, opts: SyncOptions): Promise<SyncResult> {
  const started = Date.now();
  const result = await AGENTS[sourceType]().run(opts);
  console.log(
    `[${sourceType}] fetched=${result.fetched} written=${result.written} ` +
      `unchanged=${result.skippedUnchanged} skipped=${result.skippedFailedRedaction} ` +
      `in ${((Date.now() - started) / 1000).toFixed(1)}s`,
  );
  return result;
}

/**
 * Drive is the one source that reports revocation for free. Fold those
 * removals into the same cascade the retention purge uses, so a file
 * unshared from the user stops being served rather than lingering for the
 * full retention window.
 *
 * This has to run on EVERY path that runs the agent, not just `sync:all`.
 * `changes.list` reports a removal exactly once, and the run that consumed
 * it has already advanced the page token past it — so a removal picked up by
 * `pnpm sync google-drive`, or by the scheduler's 15-minute per-source
 * cycle, is never offered again. Leaving it to the next full sync silently
 * drops it.
 *
 * That includes a `--limit` run, which makes `--limit` not read-only despite
 * being the smoke-test flag. Gating the cascade on it would be worse, not
 * safer. When `--limit` is larger than the change backlog the agent arms
 * `newStartPageToken` and the cursor jumps past every removal it just read,
 * so skipping the cascade drops them for good and an unshared document stays
 * searchable for the rest of the retention window. (When `--limit` trips
 * mid-stream the cursor stays on the current page, so that page's removals
 * would be re-offered — but earlier pages in the same run would not.) The
 * help text says so.
 */
type Removals = { sourceType: SourceType; removedSourceIds: readonly string[] };

async function cascadeRemovals(results: readonly Removals[]): Promise<void> {
  // Only a run that actually touched Drive works this queue. A Gmail sync
  // quietly running a Drive purge would be a surprising side effect, and Drive
  // syncs often enough on its own that a backlog clears quickly.
  if (!results.some((r) => r.sourceType === "google-drive")) return;

  const fresh = results.flatMap((r) =>
    r.sourceType === "google-drive" ? [...r.removedSourceIds] : [],
  );

  // Written BEFORE the purge, and that ordering is the whole point. The ids
  // are spent the moment the walk reads them -- Drive reports a removal once,
  // from the token it is asked about, and the walk commits that token as it
  // goes. Until this table existed the only thing between "spent" and
  // "deleted" was one in-process `await`, so a purge that threw lost them with
  // a log line and nothing retried.
  recordPendingRemovals("google-drive", fresh);

  // The QUEUE is the source of truth, not this run. A run that reports nothing
  // new still has to retry whatever an earlier run failed to apply, which is
  // why this is not gated on `fresh`.
  const queued = pendingRemovals("google-drive");
  if (queued.length === 0) return;

  await purge({ dryRun: false, removedDriveIds: queued, agedOut: false });

  // Only once the purge RETURNS. A pinned document it deliberately spared
  // counts as applied -- the policy chose to keep it -- or it would be retried
  // on every run for ever. A throw above leaves the whole batch queued, and
  // re-deleting an already-deleted id on the retry is a no-op.
  clearPendingRemovals("google-drive", queued);
}

/**
 * Cascade removals while another failure is already on its way out.
 *
 * Swallows its own error on purpose: the sync failure the operator is about
 * to see is the more useful of the two, and an exception thrown from here
 * would replace it. On the success paths the cascade is NOT wrapped, so a
 * genuine purge failure still fails the command.
 */
async function cascadeQuietly(sourceType: SourceType, ids: readonly string[]): Promise<void> {
  try {
    await cascadeRemovals([{ sourceType, removedSourceIds: ids }]);
    invalidateSearchCache();
  } catch (err) {
    console.error(`[${sourceType}] removal cascade failed: ${describeError(err)}`);
  }
}

/**
 * What a run reported removed, whether it succeeded or threw.
 *
 * A rejected run still consumed its page token, so its removals are as gone
 * as a successful run's. Reading them off the error is what keeps
 * `cascadeRemovals`'s docstring -- "this has to run on EVERY path" -- true of
 * the error path too, which for Drive is a routine path, not an exotic one.
 */
function removalsFrom(sourceType: SourceType, outcome: PromiseSettledResult<SyncResult>): Removals {
  return outcome.status === "fulfilled"
    ? outcome.value
    : { sourceType, removedSourceIds: removedSourceIdsFrom(outcome.reason) };
}

async function runAll(opts: SyncOptions, embed: boolean): Promise<void> {
  const settled = await Promise.allSettled(SOURCE_TYPES.map((s) => runAgent(s, opts)));

  for (const [i, outcome] of settled.entries()) {
    if (outcome.status === "rejected") {
      console.error(`[${SOURCE_TYPES[i]}] FAILED: ${describeError(outcome.reason)}`);
    }
  }

  const removals = settled.map((o, i) => removalsFrom(SOURCE_TYPES[i]!, o));

  // `qmdUpdate` and `runPostSync` sit between the walk and the cascade, and
  // either can throw -- a bad index, a broken people graph. Letting that skip
  // the cascade loses the removals for good, because the page token they came
  // from was committed during the walk and Drive offers each removal once.
  // So the cascade runs either way, and a cascade failure on the error path
  // does not replace the error that got us here.
  try {
    await qmdUpdate({ embed });
    await runPostSync();
  } catch (err) {
    for (const r of removals) await cascadeQuietly(r.sourceType, r.removedSourceIds);
    throw err;
  }

  await cascadeRemovals(removals);
  // AFTER the cascade: purge unlinks markdown and deletes rows, so
  // invalidating first left the cache serving documents that are now gone.
  invalidateSearchCache();

  if (settled.some((s) => s.status === "rejected")) {
    process.exitCode = 1;
  }
}

/**
 * The cheapest observability in the system, and the thing that turns this
 * design's two silent failure modes into loud ones.
 */
async function status(): Promise<void> {
  const counts = getDocumentCountsBySource();
  const states = new Map(getAllSyncState().map((s) => [s.source_type, s]));

  console.log("source           docs  status   last sync             cursor");
  console.log("─".repeat(78));
  for (const source of SOURCE_TYPES) {
    const state = states.get(source);
    const cursor = state?.last_cursor ? `${state.last_cursor.slice(0, 24)}…` : "—";
    console.log(
      `${source.padEnd(16)} ${String(counts[source] ?? 0).padStart(5)}  ` +
        `${(state?.status ?? "never").padEnd(8)} ${(state?.last_sync_at ?? "—").padEnd(21)} ${cursor}`,
    );
    if (state?.error_message) console.log(`${" ".repeat(17)}last error: ${state.error_message}`);
  }

  const sqliteTotal = getDocumentCount();
  let indexed: number | null = null;
  // Indexed and EMBEDDED are two different passes, and only the first one was
  // reported here. The two document counts agree the moment indexing
  // finishes, which is hours before embedding does on a first backfill and
  // permanently if embedding never finishes -- QMD caps a session at 30
  // minutes, so a large corpus ends with `⚠ Session expired` and no error.
  // Both the README and RESTORE.md told the reader to check embedding with
  // this command, and it could not see it: they ran it, saw two matching
  // numbers and a clean exit, and concluded search worked by meaning when it
  // had silently fallen back to keyword-only.
  let backlog: number | null = null;
  try {
    indexed = await qmdIndexedCount();
    backlog = await qmdEmbeddingBacklog();
  } catch (err) {
    console.log(`\nQMD index unreadable: ${describeError(err)}`);
  }

  console.log("");
  console.log(`documents in SQLite: ${sqliteTotal}`);
  console.log(`documents in QMD:    ${indexed ?? "unknown"}`);
  console.log(`awaiting embedding:  ${backlog ?? "unknown"}`);

  if (indexed !== null && indexed !== sqliteTotal) {
    console.warn(
      "\n⚠️  MISMATCH. These two numbers should agree after a qmd-update.\n" +
        "    If QMD is at 0 while SQLite is not, the SDK and the CLI are pointed at\n" +
        "    different databases and every MCP search will return nothing despite a\n" +
        "    successful sync. Check that .qmd/index.yml exists at the project root and\n" +
        "    that `qmd collection list` run from there shows the memex collection.\n" +
        "    A smaller QMD number right after a sync just means qmd-update has not run yet.",
    );
    process.exitCode = 1;
  } else if (backlog !== null && backlog > 0) {
    console.warn(
      `\n⚠️  ${backlog} indexed document(s) have no vectors yet.\n` +
        "    Search works, but by keyword only — it will not match on meaning for\n" +
        "    those documents, and nothing else will tell you. QMD caps one embedding\n" +
        "    session at 30 minutes, so a first backfill normally needs several passes.\n" +
        "    Run `scripts/embed-until-done.sh` until this reaches 0.",
    );
    // Deliberately NOT a nonzero exit. A backlog is the normal state for the
    // whole of a first backfill, which takes several passes by design — so
    // failing here would make every launchd run, CI step and shell wrapper
    // report a failure during ordinary operation, and teach whoever set it up
    // to ignore this command's exit code. The mismatch above is a real
    // failure and keeps its 1. For automating the backfill itself,
    // scripts/embed-until-done.sh exits 1 while work remains and 2 if it
    // could not read the count.
  }

  // Separate from the chain above, because it is orthogonal to the index
  // health and must show up even when something else is already wrong.
  //
  // This is the ONLY place a stuck revocation becomes visible. The ids are
  // read once from Drive and then only ever live here, so a queue that does
  // not drain means documents you have lost access to are still being served,
  // and nothing else in the system would say so.
  const stuck = pendingRemovalCounts();
  const stuckTotal = Object.values(stuck).reduce((a, b) => a + b, 0);
  if (stuckTotal > 0) {
    console.warn(
      `\n⚠️  ${stuckTotal} removal(s) read from the source but not yet applied:\n` +
        Object.entries(stuck)
          .map(([src, n]) => `      ${src}: ${n}`)
          .join("\n") +
        "\n    These are documents the source reported as removed or unshared. They\n" +
        "    are retried on the next sync of that source. If the number does not\n" +
        "    fall, the purge is failing — check the log for `removal cascade failed`,\n" +
        "    and note that until it drains those documents are still searchable.",
    );
  }

  if (sqliteTotal === 0) {
    // 0 == 0 is "agreeing", which looks like a pass. On a fresh clone it means
    // nothing has been synced yet, and it is worth saying so rather than
    // letting a matching pair of zeroes read as a healthy pipeline.
    console.log(
      "\nNothing has been synced yet. These zeroes agree, which is not the same\n" +
        "as working: run `pnpm sync:all --limit 50` and check this again.",
    );
  }
}

/**
 * Every source every 15 minutes; a full re-embed pass every 2 hours.
 *
 * The obvious schedule — Drive and Calendar often, the rest rarely — is
 * backwards for this corpus: Drive is the slowest source by two orders of magnitude,
 * and Gmail and Chat are the conversational ones most likely to be queried,
 * so excluding them means answering "what did X say" from stale data.
 * Incrementally every source is cursor-based and cheap.
 */
async function schedule(opts: SyncOptions, embed: boolean): Promise<void> {
  if (opts.since) {
    // Every cycle would re-run the same backfill, and for Drive and Calendar
    // `coversStored` refuses the end token each time, so the cursor never
    // advances and the loop never converges onto incremental syncing.
    console.warn(
      "[schedule] ignoring --since: it would re-backfill on every cycle and never " +
        "settle into incremental syncing. Run the one-off backfill yourself first.",
    );
    opts = { ...opts, since: undefined };
  }

  if (opts.forceExport) {
    // Same reason as `--since` above: the schedule runs every 15 minutes, and
    // a forced re-export rewrites every exported file on every cycle. That is
    // not a slow sync, it is a permanent one -- the embed pass that follows
    // would never catch up.
    console.warn(
      "[schedule] ignoring --force-export: it would re-export the whole corpus " +
        "on every cycle. Run it once by hand instead.",
    );
    opts = { ...opts, forceExport: undefined };
  }
  if (opts.limit !== undefined) {
    // Same failure, quieter: a capped cycle stops mid-backlog every 15 minutes
    // and never reaches the end, so the corpus sits permanently behind with no
    // error anywhere. --limit is for smoke tests, not for a scheduler.
    console.warn(
      `[schedule] ignoring --limit ${opts.limit}: a capped cycle never finishes the ` +
        "backlog, so the corpus would stay behind forever with nothing reporting it.",
    );
    opts = { ...opts, limit: undefined };
  }
  const FIFTEEN_MIN = 15 * 60 * 1000;
  const TWO_HOURS = 2 * 60 * 60 * 1000;
  let lastFull = 0;

  console.log(
    `[schedule] every 15m: ${SOURCE_TYPES.join(", ")}. Full re-embed every 2h. Ctrl-C to stop.`,
  );
  for (;;) {
    try {
      if (Date.now() - lastFull >= TWO_HOURS) {
        // Stamped BEFORE the await, so a full cycle that throws still counts as
        // attempted. With the stamp after it, `lastFull` stayed at its old
        // value whenever `runAll` failed, and the next cycle took this branch
        // again -- so a persistent qmd-update or post-sync failure ran a FULL
        // cycle, re-embed included, every 15 minutes instead of every 2 hours,
        // and the cheap branch below was never reached at all. The opposite of
        // what the banner above promises.
        lastFull = Date.now();
        await runAll(opts, embed);
      } else {
        const cycle = await Promise.allSettled(SOURCE_TYPES.map((s) => runAgent(s, opts)));
        // `runAll` logs this and this branch did not, so a Drive walk that
        // fell over in a 15-minute cycle failed completely silently -- seven
        // cycles out of eight.
        for (const [i, outcome] of cycle.entries()) {
          if (outcome.status === "rejected") {
            console.error(`[${SOURCE_TYPES[i]}] FAILED: ${describeError(outcome.reason)}`);
          }
        }
        const cycleRemovals = cycle.map((o, i) => removalsFrom(SOURCE_TYPES[i]!, o));
        // Same guard as `runAll`, and it matters MORE here: this branch runs
        // seven cycles out of eight, and the outer catch below swallows the
        // error and sleeps, so a `qmdUpdate` failure here used to drop the
        // cycle's removals with nothing but a log line. The page token was
        // already committed during the walk, and Drive offers each removal
        // once.
        try {
          await qmdUpdate({ embed });
        } catch (err) {
          for (const r of cycleRemovals) await cascadeQuietly(r.sourceType, r.removedSourceIds);
          throw err;
        }
        for (const r of cycleRemovals) await cascadeQuietly(r.sourceType, r.removedSourceIds);
      }
    } catch (err) {
      console.error(`[schedule] cycle failed: ${describeError(err)}`);
    }
    await sleep(FIFTEEN_MIN);
  }
}

function help(): void {
  console.log(`memex sync

  pnpm sync <command> [--limit N] [--since YYYY-MM-DD]

Commands
  all                 every agent in parallel, then qmd-update
  google-drive        Drive + Docs
  gmail               Gmail threads
  google-chat         Chat spaces
  google-calendar     Calendar events
  setup               first-run wizard: credentials, config, index, sign-in
                      (run it as: pnpm bootstrap)
  qmd-update          re-index the markdown store, then embed
  post-sync           entity mentions, meetings, relationships, profiles, activity
  purge               retention purge — DRY RUN unless --commit is passed.
                      (Separately, every sync deletes documents Drive reports
                      as removed or unshared — the per-source command and the
                      scheduler too, not just sync:all. That is revocation,
                      not retention, and is not gated on --commit.)
  reset-cursor <src>  clear one source's cursor so the next run does a full
                      backfill. The way out when a cursor is wrong or stuck.
  reap                delete exported files with no SQLite row (dry run default)
  meeting-notes       fetch transcripts linked from calendar invites but not in Drive
  access-requests     list meeting notes you cannot read, with links to request access
  notes               index hand-written notes from data/notes/
  note "text"         capture a note now and index it immediately
  people              rebuild data/people-graph.json from the Workspace directory
  draft-graph         propose a people graph + workstreams from the corpus
  mcp                 MCP server over the corpus (--http --port N, else stdio)
  status              per-source counts, cursors, errors + index cross-check
  schedule            all sources every 15m, full re-embed every 2h
  backup              git bundle → Drive/memex-backup (see docs/RESTORE.md)
  restore-pinned      re-apply data/pinned.txt after a rebuild

Options
  --limit N           cap documents fetched per agent. On people and
                      draft-graph it caps rows considered instead.
                      NOT read-only: a capped Drive run still consumes any
                      removals changes.list reported, and those are deleted
                      for real. See cascadeRemovals.
  --since YYYY-MM-DD  override the stored cursor with an explicit floor
  --accept-removal-loss
                      reset-cursor google-drive only: proceed even though
                      pending Drive removals have not been consumed yet.
                      It refuses without this, because clearing the cursor
                      discards removals Drive will never report again.
  --force-export      re-export every document the walk yields, even unchanged
                      ones. For upgrades, after the export rules change. Slow,
                      and ignored by schedule.
                      On its own it does little: with a live cursor the walk
                      only visits what changed upstream. Clear the cursor
                      first -- the full sequence is in the README.
  --help, -h          print this and sync nothing, wherever it appears.
  --no-embed          index but skip local embedding (fast iteration loop).
                      Only affects commands that index; ignored elsewhere.
  --commit            purge/reap only: actually delete. Default is a dry run.
  --dry-run           backup: build and verify the bundle from HEAD and write
                      nothing — no pinned.txt, no commit, no upload.
                      purge/reap: the default, so passing it changes nothing.
  --http              mcp only: listen on 127.0.0.1 instead of using stdio
  --port N            mcp only, with --http. Default 8182.
`);
}

// --- entry point ------------------------------------------------------------

async function main(): Promise<void> {
  const { command, rest, opts, embed, commit, dryRun, http, port, acceptRemovalLoss } =
    parseArgs(process.argv.slice(2));

  switch (command) {
    case "all":
      await runAll(opts, embed);
      break;
    // One shared body for every per-source command. `notes` is in the list
    // because it was in the help and in CLAUDE.md but had no case, so it
    // failed with "Unknown command: notes" while its own usage text
    // advertised it — the agent was fine, it runs inside `all`, only this
    // route was missing. Not to be confused with `note` (singular) below,
    // which captures a new one.
    case "google-drive":
    case "gmail":
    case "google-chat":
    case "google-calendar":
    case "notes": {
      // Drive is the only source that reports removals, but the cascade is
      // here rather than in `runAll` alone because `pnpm sync google-drive`
      // on its own used to drop them on the floor.
      //
      // The try/catch is for the same reason one level down: a run that
      // throws part-way has still consumed its page token, so its removals
      // are already spent and have to be cascaded before the error leaves.
      let removals: readonly string[] = [];
      try {
        const result = await runAgent(command, opts);
        removals = result.removedSourceIds;
        await qmdUpdate({ embed });
      } catch (err) {
        // Only read ids off the error when the agent itself is what failed.
        // If the agent finished and `qmdUpdate` threw, `removals` already
        // holds that run's ids and the error carries none -- overwriting
        // here would lose a successful run's removals, which is the same
        // bug one layer out.
        if (removals.length === 0) removals = removedSourceIdsFrom(err);
        // Cascade, then rethrow unchanged. Wrapped because a throw from the
        // cascade here would REPLACE the sync failure the operator needs to
        // see, and the sync failure is the more important of the two.
        await cascadeQuietly(command, removals);
        throw err;
      }
      await cascadeRemovals([{ sourceType: command, removedSourceIds: removals }]);
      // AFTER the cascade, not before: purge unlinks markdown and deletes
      // rows, so invalidating first left the cache holding results for
      // documents that no longer exist.
      invalidateSearchCache();
      break;
    }
    case "qmd-update":
      await qmdUpdate({ embed });
      invalidateSearchCache();
      break;
    case "post-sync":
      await runPostSync();
      break;
    case "purge":
      await purge({ dryRun: !commit });
      break;
    case "mcp":
      // Long-lived: never resolves, so the finally-block teardown must not run.
      await (http ? startHttp(port) : startStdio());
      await new Promise(() => {});
      return;
    case "reap": {
      // -1 means reapOrphans REFUSED (it could not read enough of the store to
      // tell an orphan from a file it simply had not seen). It warns, but a
      // launchd or CI wrapper reads the exit code, not stderr — and a refusal
      // reported as success is how a broken reap goes unnoticed for weeks.
      const reaped = await reapOrphans(!commit);
      if (reaped < 0) process.exitCode = 1;
      break;
    }
    case "meeting-notes": {
      const notes = await new MeetingNotesAgent().run(opts);
      console.log(`[meeting-notes] written=${notes.written}`);
      await qmdUpdate({ embed });
      invalidateSearchCache();
      await runPostSync();
      break;
    }
    case "access-requests":
      writeAccessRequests();
      break;
    case "backup":
      // Inverted vs purge: backup is safe, so it uploads by default and
      // --dry-run is the opt-in. Deleting needs a guard; copying does not.
      await runBackup({ dryRun });
      break;
    case "reset-cursor": {
      const target = rest[0];
      if (!target || !SOURCE_TYPES.includes(target as SourceType)) {
        console.error(
          `reset-cursor needs a source: ${SOURCE_TYPES.join(", ")}\n` +
            "The next run of that source then starts from a full backfill.",
        );
        process.exitCode = 1;
        break;
      }
      if (target === "notes") {
        // NotesAgent.finalCursor returns null: notes are re-read in full every
        // run. Clearing nothing and promising a backfill would be a lie.
        console.log("[notes] has no cursor — it re-reads data/notes/ in full on every run.");
        break;
      }
      // BEFORE the clear, not after: this is the last moment at which the
      // page token still exists.
      //
      // Drive reports a removal through `changes.list` exactly once, from the
      // token it is asked about. Clearing the cursor throws that token away
      // and the next run takes the backfill path, which asks Drive for a
      // FRESH start page token -- so a file a colleague unshared, or deleted,
      // since the last successful sync is never reported to this machine
      // again. `cascadeRemovals` never runs for it, and it stays in SQLite,
      // in the exported store and in search results until it ages past the
      // 3-year Drive horizon. If it is pinned, forever.
      //
      // Refusing is the safe default because the loss is silent and
      // unrecoverable, and the thing that prevents it is one ordinary sync.
      //
      // Gated on the cursor actually holding a position. Refusing when there
      // is no token to throw away would be friction for a no-op, and worse:
      // it would teach the habit of always passing the flag, which is exactly
      // the habit that loses the removals on the run that matters.
      //
      // `""` counts as no position, not as a cursor -- that is what Drive's
      // own `isEmptyCursor` says, and `docs/RESTORE.md` tests
      // `COALESCE(last_cursor,'')=''` as the INCOMPLETE state. Treating it as
      // a real cursor sent the operator off to run a multi-hour full backfill
      // to consume removals that cannot exist.
      const storedDriveCursor =
        target === "google-drive" ? (getSyncState("google-drive")?.last_cursor ?? null) : null;
      const driveCursor = storedDriveCursor === "" ? null : storedDriveCursor;
      if (driveCursor !== null && !acceptRemovalLoss) {
        console.error(
          "[google-drive] refusing: clearing the cursor would discard any file\n" +
            "               unshared or deleted since the last successful sync.\n" +
            "               Drive reports each removal exactly once, so those files\n" +
            "               would stay in your index and in search results.\n" +
            "\n" +
            "               Consume them first, then clear:\n" +
            "\n" +
            "                 pnpm sync google-drive\n" +
            "                 pnpm sync reset-cursor google-drive --accept-removal-loss\n",
        );
        process.exitCode = 1;
        break;
      }

      const had = clearSyncCursor(target as SourceType);
      // Quote the old value instead of claiming a backfill. Calendar's "empty"
      // cursor is the string "{}", which held no position, so "cleared — the
      // next run backfills from scratch" would have been a promise about a
      // change that did not happen.
      console.log(
        had === null
          ? `[${target}] had no cursor to clear.`
          : `[${target}] cursor cleared (was ${JSON.stringify(had)}) — the next run ` +
              "starts from the retention horizon.",
      );
      if (target === "google-drive" && had !== null) {
        // Worth saying out loud: Drive's backfill walks corpora=allDrives,
        // which CLAUDE.md records as receding through history at ~4 days per
        // hour on a real corpus. Nobody should discover that from the log.
        console.log(
          "[google-drive] note: the next run is a FULL backfill across every shared\n" +
            "               drive you can see, and it is slow — hours, not minutes.\n" +
            "               Run it yourself with `pnpm sync google-drive` rather than\n" +
            "               leaving it to the 15-minute timer to start.",
        );
      }
      break;
    }
    case "restore-pinned":
      restorePinned();
      break;
    case "note": {
      // Everything after the command word is the note, so it can be typed
      // without quoting gymnastics. It comes from the same parse as the flags:
      // filtering `--`-prefixed words here kept the VALUE that followed one, so
      // `pnpm sync note --limit 5 hello` wrote a note that began "5 hello".
      const text = rest.join(" ");
      if (!text.trim()) {
        console.error('Usage: pnpm sync note "the thing you want to remember"');
        process.exitCode = 1;
        break;
      }
      const path = writeQuickNote(text);
      console.log(`wrote ${path}`);
      await runAgent("notes", {});
      await qmdUpdate({ embed });
      invalidateSearchCache();
      break;
    }
    case "people":
      await enrichPeopleGraph(opts.limit ?? 60);
      break;
    case "draft-graph":
      draftPeopleGraph(opts.limit ?? 30);
      break;
    case "status":
      await status();
      break;
    case "schedule":
      await schedule(opts, embed);
      break;
    case "setup":
      await runSetup();
      break;
    case "help":
      help();
      break;
    default:
      console.error(`Unknown command: ${command}\n`);
      help();
      process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error(describeError(err));
    process.exitCode = 1;
  })
  .finally(() => {
    void closeQmdStore();
  });
