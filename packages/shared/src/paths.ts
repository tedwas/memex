import { chmodSync, existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Directory + mode pairs already warned about, so a systematic chmod failure
 * is reported once rather than once per file.
 *
 * Keyed on the DIRECTORY, not the path: `tighten` is called twice per exported
 * document, and every document has its own path, so a per-path key would both
 * retain a string per document and still print a line per document -- 300k
 * lines on a 150k-document sync. The failure that actually repeats is
 * per-location (a store on a volume you do not own, a directory someone else
 * owns), which the directory captures and the filename does not. Mode is in
 * the key because the same file is tightened to different modes in different
 * places, and those are different facts.
 */
const tightenWarned = new Set<string>();

/**
 * Best-effort chmod on something this project owns.
 *
 * Every file here is created by a library at the process umask -- SQLite's
 * 0666 & ~umask, QMD's SDK likewise -- which is 0644 on a stock macOS 022.
 * A file is created once and keeps that mode forever, so the mode has to be
 * applied on the path we already have, on every run, not once at install.
 * Never fatal: a path someone else owns is not worth failing a sync over.
 */
export function tighten(path: string, mode = 0o600): void {
  try {
    if (existsSync(path)) chmodSync(path, mode);
  } catch (err) {
    // Still not fatal -- but say so. This is a privacy control, and a bare
    // `catch {}` made a chmod that failed look exactly like one that worked,
    // which is how a world-readable corpus could sit there unnoticed. The
    // caller carries on; the operator gets told.
    const key = `${dirname(path)}\t${mode}`;
    if (tightenWarned.has(key)) return;
    tightenWarned.add(key);
    console.warn(`[paths] could not tighten ${path} to ${mode.toString(8)}: ${String(err)}`);
  }
}

/**
 * Workers are launched with `pnpm --filter workers exec ...`, so process.cwd()
 * is the package directory, not the repo root. Every path in this system is
 * anchored here instead — walk up from this file until the workspace marker
 * appears.
 *
 * MEMEX_ROOT is checked FIRST and wins outright — an override, not a fallback.
 * That direction is load-bearing: the tests point the whole package at a temp
 * directory by setting it, and a fallback would never fire, because the
 * walk-up always succeeds from inside this repo. If it is set and wrong,
 * nothing re-derives the real root; the error surfaces as missing data, not
 * as a bad path.
 */
function findProjectRoot(): string {
  const fromEnv = process.env.MEMEX_ROOT;
  if (fromEnv) return resolve(fromEnv);

  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    "Could not locate the memex project root (no pnpm-workspace.yaml found). " +
      "Set MEMEX_ROOT to the repository path.",
  );
}

export const PROJECT_ROOT = findProjectRoot();

/** Corpus metadata database. Never holds credentials — see credentials.ts. */
export const SQLITE_DB_PATH = join(PROJECT_ROOT, "memex.db");

/** Markdown export tree that QMD indexes. */
export const QMD_STORE_DIR = join(PROJECT_ROOT, "data", "qmd-store");

/**
 * QMD's own index. This is the project-local index the `qmd` CLI discovers by
 * walking up for `.qmd/index.yml` — so the SDK, the `qmd` CLI and the MCP
 * server are pointed at the same database by construction rather than by two
 * constants that have to be kept in sync by hand.
 */
export const QMD_CONFIG_PATH = join(PROJECT_ROOT, ".qmd", "index.yml");
export const QMD_DB_PATH = join(PROJECT_ROOT, ".qmd", "index.sqlite");

/** Must match `qmd collection add --name` exactly, or search returns nothing. */
export const QMD_COLLECTION = "memex";

/** Hand-written notes, indexed alongside everything synced. */
export const NOTES_DIR = join(PROJECT_ROOT, "data", "notes");

export const PEOPLE_GRAPH_PATH = join(PROJECT_ROOT, "data", "people-graph.json");

/** Clients and initiatives you care about. Data, not source — see entities.ts. */
export const ENTITIES_PATH = join(PROJECT_ROOT, "data", "entities.json");
export const CONFIG_PATH = join(PROJECT_ROOT, "data", "config.json");

/**
 * The one file under data/ that git is allowed to track.
 *
 * A fresh clone does not have it: `.gitignore` un-ignores the path, and
 * `pnpm bootstrap` creates and stages it the first time it asks the data
 * question. Until then `readBackupPolicy()` answers "nobody has answered".
 *
 * It holds a single boolean — did the user agree to track their data files —
 * and no content of any kind. It has to be tracked, because the setting lived
 * in data/config.json first and that was circular: config.json is gitignored,
 * so answering NO kept the answer out of the bundle, and a machine rebuilt
 * from that bundle came back with nobody having answered. The backup then
 * force-added the notes the user had refused to track and uploaded them to
 * Drive, with the run log reading as success.
 *
 * A tracked file survives the bundle, so the answer survives the restore.
 */
export const BACKUP_POLICY_PATH = join(PROJECT_ROOT, "data", "backup-policy.json");

export type DriveConfig = {
  /**
   * ALLOWLIST. A blocklist cannot keep up with what ends up in a shared drive:
   * the first unrestricted pass pulled 15,971 octet-stream blobs, 10,274
   * Windows executables, 1,707 installers, 1,370 CAB archives, 1,110 fonts and
   * 1,136 .DS_Store files — 739MB of markdown describing binaries.
   */
  includeMimeTypes: string[];
  excludeTitlePatterns: string[];
  docsConcurrency: number;
};

export type PrivacyConfig = {
  excludeExecutivesFromAccessRequests: boolean;
  /**
   * Regex (as a string, matched case-insensitively against a person's directory
   * job title) marking someone as an executive. Directories differ: some suffix
   * a leadership-team tag, most just use the title. The default catches common
   * senior titles. An empty string disables detection entirely, leaving the
   * `executive` flag to whatever the people graph already says.
   *
   * The acronym branch lists the letters explicitly rather than using
   * `C[A-Z]O`, which under the case-insensitive match also catches ordinary
   * words and surnames such as "Cho".
   */
  executiveTitlePattern: string;
  /** Team/shared calendars yes; another individual's personal calendar no. */
  syncOtherPeoplesPersonalCalendars: boolean;
  managementChainDepth: number;
  neverRequestFrom: string[];
  alwaysRequestFrom: string[];
};

export type IdentityConfig = {
  /** Your display name. Used as the author on hand-written notes. */
  name: string;
  /** Your work email. Anchors the management-chain walk and "me" in queries. */
  email: string;
  /**
   * Your organisation's email domain. Colleagues are people at this domain;
   * everyone else is an external party. Derived from `email` when blank.
   */
  domain: string;
};

export type MemexConfig = {
  /** Who this corpus belongs to. Written by `pnpm bootstrap`. */
  identity: IdentityConfig;
  /** Single IANA zone every agent normalises to. */
  timezone: string;
  /** Default retention window in years. */
  retentionYears: number;
  /** Per-source override. Drive keeps a wider window than mail and chat. */
  /**
   * Per-source retention windows. `null` means "use the global
   * `retentionYears`" — the merge below re-applies the built-in defaults, so
   * dropping a key does NOT hand that source back to the global, and null is
   * the only way to say so.
   */
  retentionYearsBySource: Record<string, number | null>;
  /**
   * Sources with no horizon at all.
   *
   * Leaving Drive here is what made the first full sync unbounded: with
   * corpora=allDrives and no floor it walked every file in every shared drive,
   * receding through history at ~4 days per hour. Prefer a wide window in
   * retentionYearsBySource over a true exemption, and pin what must survive.
   */
  retentionExemptSources: string[];
  /**
   * Domains whose "your recording is ready" mail may be joined to a meeting.
   *
   * google.com (and its subdomains) and your own domain are always trusted and
   * need no entry. This list is for third-party recorders -- Gong, and
   * whatever else sends announcement mail -- because the secondary join exists
   * precisely so their threads can carry the summary for a meeting whose
   * recording never reached Drive.
   *
   * It is an allowlist because the alternative is matching on subject alone:
   * anyone who can mail you could then name a meeting in a subject line and
   * have their text stored as that meeting's notes.
   */
  meetingAnnouncementDomains: string[];
  drive: DriveConfig;
  privacy: PrivacyConfig;
  backup: BackupConfig;
  /**
   * Which sources the user's own config.json names under
   * `retentionYearsBySource`. Derived, never written by hand.
   *
   * It exists so `purge` can tell "you asked for 1 year of Gmail" from "you
   * widened retentionYears to 5 and inherited the built-in google-drive: 3".
   * Both look identical after the merge, and only the second one deletes
   * documents the user thought they were keeping.
   */
  explicitRetentionSources: string[];
};

export type BackupConfig = {
  /**
   * Did the user agree to track their gitignored data files in git?
   *
   * `null` means nobody has asked — which is the state a machine rebuilt from
   * a bundle is in, and there the backup force-adds by default so that
   * data/notes keeps being backed up. `false` is an explicit no at setup and
   * the backup honours it, because a privacy answer the user actually gave
   * must outrank an inference from the remote's URL.
   *
   * It only ever applies when the clone has no remote it could publish to.
   * That check is not negotiable by this flag.
   */
  trackDataFiles: boolean | null;
};

const DEFAULTS: MemexConfig = {
  identity: { name: "", email: "", domain: "" },
  // One of TWO deliberate differences from data/config.example.json (the
  // other is retentionYearsBySource, below). The example ships "UTC" because
  // a file on disk cannot know the machine it lands on. A running process
  // can, and guessing the machine's own zone beats filing everything under
  // UTC. Every other key the example ships matches its default here on
  // purpose, so a missing config.json never quietly changes behaviour.
  // (`backup` and `explicitRetentionSources` are internal state and live only
  // here; the example does not offer them.)
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  retentionYears: 2,
  // Deliberately NOT a copy of data/config.example.json, which ships this
  // map empty: a key in the file means a human typed it, which is how purge
  // tells "I meant 3" from "I never looked". The built-in lives here instead,
  // and getConfig() merges the file OVER it. Empty here meant a missing
  // config.json silently narrowed Drive from 3 years to 2, and the next
  // `purge --commit` deleted a year of documents with nothing to say so.
  retentionYearsBySource: { "google-drive": 3 },
  // Matches data/config.example.json. It used to be empty, which made
  // `notes` — the one source that cannot be re-fetched from Google — purgeable
  // on any install whose config.json went missing.
  retentionExemptSources: ["notes"],
  // Gong by default: the secondary join was written for it, and rejecting it
  // silently turned the feature off for every Gong user.
  meetingAnnouncementDomains: ["gong.io"],
  privacy: {
    excludeExecutivesFromAccessRequests: true,
    executiveTitlePattern: "\\b(C[EFIMOPRST]O|Chief|President|[ES]?VP)\\b",
    syncOtherPeoplesPersonalCalendars: false,
    managementChainDepth: 2,
    neverRequestFrom: [],
    alwaysRequestFrom: [],
  },
  backup: { trackDataFiles: null },
  explicitRetentionSources: [],
  drive: {
    // Also matches the example config. A shorter list here meant a missing
    // config.json silently stopped fetching Office documents.
    includeMimeTypes: [
      "application/vnd.google-apps.document",
      "application/vnd.google-apps.spreadsheet",
      "application/vnd.google-apps.presentation",
      "application/pdf",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ],
    excludeTitlePatterns: [],
    docsConcurrency: 8,
  },
};

let cached: MemexConfig | null = null;

/** Retention window for a source: its override, else the global default. */
/**
 * The ingest floor for one source: the later of `--since` and that source's
 * retention horizon.
 *
 * Per source, deliberately. The previous version computed one horizon across
 * every source and returned null — no clamp at all — if ANY source was exempt.
 * The shipped config exempts `notes`, a local folder, so on every install the
 * wizard produces `--since` was unbounded for Drive, Gmail, Chat and Calendar
 * too: `pnpm sync gmail --since 2015-01-01` fetched, sanitised, redacted,
 * wrote and embedded eleven years of mail that the next purge then deleted.
 *
 * Returns null only when the source is genuinely exempt and no `--since` was
 * given, which means "no floor".
 */
export function ingestFloorISO(
  sourceType: string,
  since?: string,
  now: number = Date.now(),
): { floor: string | null; clamped: boolean } {
  return floorFromYears(retentionYearsFor(sourceType), since, now);
}

/**
 * The clamp itself, taking the retention window directly so it is testable
 * without a config file. `years === null` means the source is exempt.
 */
export function floorFromYears(
  years: number | null,
  since?: string,
  now: number = Date.now(),
): { floor: string | null; clamped: boolean } {
  if (years === null) {
    return { floor: since ? `${since}T00:00:00Z` : null, clamped: false };
  }
  const horizon = new Date(now - years * 365.25 * 86_400_000).toISOString();
  if (!since) return { floor: horizon, clamped: false };
  const requested = `${since}T00:00:00Z`;
  if (requested >= horizon) return { floor: requested, clamped: false };
  return { floor: horizon, clamped: true };
}

/**
 * A retention window that is safe to delete against, or the fallback.
 *
 * config.json is hand-edited, and these values drive hard deletes. The failure
 * is not subtle: `0` puts the horizon at NOW, so `purge --commit` treats the
 * entire corpus as expired; a negative number puts it in the FUTURE, deleting
 * documents that have not been written yet; and a non-number (a quoted "2", a
 * null, a typo) reaches `now - years * ...` as NaN, which compares false
 * against everything and silently disables the ingest floor -- the unbounded
 * Drive walk the project documents as its worst trap.
 *
 * None of those are things anyone means. Refusing them costs a line and the
 * alternative is unrecoverable, so a bad value warns loudly and falls back
 * rather than being obeyed.
 */
export function safeRetentionYears(value: unknown, fallback: number, label: string): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  console.warn(
    `[config] ${label} is ${JSON.stringify(value)}, which is not a positive number of ` +
      `years. Using ${fallback} instead. Set a positive number, or add the source to ` +
      `retentionExemptSources to keep it forever.`,
  );
  return fallback;
}

/**
 * Validate each per-source window. `null` is kept as-is: it is the documented
 * way to say "use the global retentionYears", which retentionYearsFor reads as
 * absent.
 *
 * A bad value falls back to WHICHEVER IS WIDER, the built-in window for that
 * source or the global. Not simply the global: Google Drive's built-in window
 * is 3 years and the built-in global is 2, so with
 * `{"retentionYears": 2, "retentionYearsBySource": {"google-drive": "5"}}` --
 * the quoted-number typo safeRetentionYears exists to catch -- falling back to
 * the global resolved Drive to 2, NARROWER than the default the user never
 * touched. The failed key is also dropped from explicitRetentionSources, so
 * purge's "this window is narrower than the global" refusal compares 2 against
 * 2, does not fire, and deletes Drive's third year. A typo in one key is not
 * consent to delete a year of documents, so a fallback never narrows.
 */
export function validatedBySource(
  map: Record<string, number | null>,
  globalYears: number = DEFAULTS.retentionYears,
  builtIns: Record<string, number | null> = DEFAULTS.retentionYearsBySource,
): { windows: Record<string, number | null>; failed: string[] } {
  const windows: Record<string, number | null> = {};
  const failed: string[] = [];
  for (const [source, value] of Object.entries(map)) {
    if (value === null) {
      windows[source] = null;
      continue;
    }
    const builtIn = builtIns[source];
    const fallback = Math.max(typeof builtIn === "number" ? builtIn : 0, globalYears);
    const safe = safeRetentionYears(value, fallback, `retentionYearsBySource.${source}`);
    if (safe !== value) failed.push(source);
    windows[source] = safe;
  }
  return { windows, failed };
}

export function retentionYearsFor(sourceType: string): number | null {
  const config = getConfig();
  if (config.retentionExemptSources.includes(sourceType)) return null;
  return config.retentionYearsBySource[sourceType] ?? config.retentionYears;
}

/**
 * Read the tracked backup policy. Its own file, not a key in config.json —
 * see BACKUP_POLICY_PATH for why that distinction is load-bearing.
 */
function readBackupPolicy(): BackupConfig {
  if (!existsSync(BACKUP_POLICY_PATH)) return { ...DEFAULTS.backup };
  try {
    const raw = JSON.parse(readFileSync(BACKUP_POLICY_PATH, "utf8")) as Partial<BackupConfig>;
    // Anything that is not a boolean reads as "nobody has answered", the same
    // as the file being absent.
    //
    // Be clear about what that means downstream, because it is NOT the
    // conservative answer: `forceAddable` treats null as permission to track,
    // so an unreadable policy undoes an explicit no. That is deliberate — null
    // is also the state of a machine rebuilt from a bundle, where refusing
    // would silently stop backing up `data/notes`, the one thing that cannot
    // be re-fetched from Google — and it is bounded, because `forceAddable`
    // returns nothing at all whenever the clone has a publishable remote. So
    // the exposure is to the user's own Drive bundle, not to the internet.
    // What it must not be is SILENT, hence the warning.
    // `!= null`, not `!== undefined`: an explicit `null` is the DOCUMENTED
    // spelling of "nobody has answered" (see BackupConfig), and the config
    // examples teach that idiom. Warning on it would scold a correct file.
    if (raw.trackDataFiles != null && typeof raw.trackDataFiles !== "boolean") {
      console.warn(
        `[config] ${BACKUP_POLICY_PATH} has trackDataFiles=${JSON.stringify(raw.trackDataFiles)}, ` +
          "which is not true or false. Treating it as unanswered, which means data files " +
          "WILL be tracked in a clone with no publishable remote. Re-run `pnpm bootstrap` " +
          "to answer again.",
      );
    }
    return { trackDataFiles: typeof raw.trackDataFiles === "boolean" ? raw.trackDataFiles : null };
  } catch (err) {
    console.warn(`[config] ${BACKUP_POLICY_PATH} is not valid JSON, treating as unanswered: ${String(err)}`);
    return { ...DEFAULTS.backup };
  }
}

/**
 * True when data/config.json EXISTS but could not be parsed.
 *
 * Distinct from "absent", which is a legitimate first-run state that should
 * use defaults. Present-but-unparseable means the user has opinions about
 * retention that we cannot read, so anything destructive must stop rather than
 * act on numbers they never chose. Mirrors peopleGraphIsBroken().
 */
let configParseFailed = false;

export function configIsBroken(): boolean {
  getConfig();
  return configParseFailed;
}

export function getConfig(): MemexConfig {
  if (cached) return cached;
  let fromFile: Partial<MemexConfig> = {};
  if (existsSync(CONFIG_PATH)) {
    try {
      fromFile = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Partial<MemexConfig>;
    } catch (err) {
      // RECORDED, not just warned. Falling back to DEFAULTS here is fine for
      // reads, but `purge --commit` turns the retention numbers into
      // `DELETE FROM documents` plus an unlink of the exported markdown — and
      // that markdown is the ONLY local copy of a document body, because the
      // documents table has no content column. A user who widened
      // retentionYears to 10 and then left a trailing comma in this file would
      // silently get the built-in 2, and lose eight years of corpus to a typo.
      // configIsBroken() lets the delete paths refuse instead.
      configParseFailed = true;
      console.warn(`[config] ${CONFIG_PATH} is not valid JSON, using defaults: ${String(err)}`);
    }
  }
  // Resolved BEFORE the literal below, because the per-source validator falls
  // back to it. Validated, because `...fromFile` would otherwise let a
  // hand-typed 0, -1 or "2" straight through to the delete horizon.
  const resolvedGlobal =
    "retentionYears" in fromFile
      ? safeRetentionYears(fromFile.retentionYears, DEFAULTS.retentionYears, "retentionYears")
      : DEFAULTS.retentionYears;

  // Falling back WITHOUT NARROWING (validatedBySource takes the wider of the
  // built-in window and the global), and dropping the key from
  // `explicitRetentionSources` when it failed.
  //
  // Both halves matter, and getting either wrong is a silent over-delete, as
  // two rounds of this got wrong in opposite directions:
  //
  //   {"retentionYears": 5, "retentionYearsBySource": {"gmail": "3"}}
  //     fell back to the built-in 2 while the key stayed "explicit", and
  //     `purge`'s narrower-than-global refusal deliberately skips explicit
  //     sources. The user asked for 3, had a global of 5, and silently got a
  //     2-year horizon with the safety net switched off.
  //
  //   {"retentionYears": 2, "retentionYearsBySource": {"google-drive": "5"}}
  //     then fell back to the global 2 -- narrower than Drive's built-in 3,
  //     which the user never touched -- and the refusal compares 2 against 2
  //     and does not fire. A typo in one key deleted a year of documents.
  //
  // Both are worse than the bug they replaced: before any validation existed,
  // "3" reached floorFromYears as NaN and threw RangeError, which deleted
  // nothing. A loud crash beats a quiet over-delete every time.
  const bySource = validatedBySource(
    { ...DEFAULTS.retentionYearsBySource, ...(fromFile.retentionYearsBySource ?? {}) },
    resolvedGlobal,
  );

  cached = {
    ...DEFAULTS,
    ...fromFile,
    identity: { ...DEFAULTS.identity, ...(fromFile.identity ?? {}) },
    drive: { ...DEFAULTS.drive, ...(fromFile.drive ?? {}) },
    privacy: { ...DEFAULTS.privacy, ...(fromFile.privacy ?? {}) },
    backup: readBackupPolicy(),
    retentionYears: resolvedGlobal,
    // A key whose value failed validation is NOT an explicit choice -- nobody
    // typed the number now in effect. Leaving it here disables purge's refusal
    // for the one source whose window the user did not actually set.
    explicitRetentionSources: Object.keys(fromFile.retentionYearsBySource ?? {}).filter(
      (source) => !bySource.failed.includes(source),
    ),
    // UNION, not replacement, and `notes` is the whole reason. A config that
    // exempts one more source — ["gmail"] — used to drop "notes" with it, and
    // the next `purge --commit` hard-deleted the one source that cannot be
    // re-fetched from Google. Nothing in the file hinted that adding an entry
    // would remove one. To stop exempting notes, delete the directory or
    // accept the window; it is not a thing to do by accident.
    retentionExemptSources: [
      ...new Set([...DEFAULTS.retentionExemptSources, ...(fromFile.retentionExemptSources ?? [])]),
    ],
    // UNION like the exempt list above, and for the same reason: adding your
    // own recorder should not silently drop the built-in Gong entry.
    meetingAnnouncementDomains: [
      ...new Set(
        [
          ...DEFAULTS.meetingAnnouncementDomains,
          // Filtered to strings BEFORE any string method touches them. This
          // file is hand-edited, and every other field here coerces
          // defensively; a `["gong.io", 1]` would otherwise throw
          // "d.trim is not a function" and take down every command, including
          // the ones that would let you fix it.
          ...(Array.isArray(fromFile.meetingAnnouncementDomains)
            ? fromFile.meetingAnnouncementDomains
            : []),
        ]
          .filter((d): d is string => typeof d === "string")
          .map((d) => d.trim().toLowerCase())
          .filter(Boolean),
      ),
    ],
    // Merged, not replaced. A config that sets one source's window —
    // {"gmail": 1} — would otherwise drop the google-drive: 3 default and
    // silently narrow Drive from three years to two, which the next
    // `purge --commit` would act on by deleting a year of documents.
    //
    // The cost of merging is that an empty map no longer means "global for
    // everything": widening retentionYears to 5 leaves Drive pinned at 3, and
    // purge deletes years 3-5 of it. Write `"google-drive": null` to put a
    // source back on the global window — `retentionYearsFor` reads null as
    // absent — and `purge` warns whenever a source ends up narrower than the
    // global, which is the direction that deletes.
    retentionYearsBySource: bySource.windows,
  };
  return cached;
}

/**
 * Identity, with `domain` derived from `email` when it was left blank.
 *
 * Throws rather than guessing when identity is unset: every caller uses this to
 * decide who counts as a colleague or whose chain is walked, and a silent
 * empty-string default there produces a corpus that looks fine and classifies
 * every colleague as external.
 */
export function resolveIdentity(identity: IdentityConfig): IdentityConfig {
  if (!identity.email) {
    throw new Error(
      "No identity configured. Run `pnpm bootstrap`, or set identity.email in data/config.json.",
    );
  }
  const domain = identity.domain || identity.email.split("@")[1] || "";
  return { ...identity, domain };
}

export function getIdentity(): IdentityConfig {
  return resolveIdentity(getConfig().identity);
}
