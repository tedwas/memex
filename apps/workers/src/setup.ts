import {
  BACKUP_POLICY_PATH,
  CONFIG_PATH,
  ENTITIES_PATH,
  PROJECT_ROOT,
  QMD_COLLECTION,
  hasRefreshToken,
} from "@memex/shared/server";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { FORCE_ADD_PATHS, publishableRemotes } from "./backup.js";

/**
 * First-run wizard.
 *
 * Google Cloud project setup cannot be automated — it is a web console, and
 * there is no API for creating your own OAuth client. So this does the next
 * best thing: it tells you exactly which page to open, waits, and then
 * VALIDATES what you paste back. A wizard that collects a malformed client
 * secret and writes it to disk has not saved anyone anything; the failure just
 * moves to the sign-in step, where it is far harder to read.
 *
 * Every step is idempotent. The ones that would lose work ask first; writeConfig
 * merges into an existing data/config.json rather than clobbering it. Re-running after a
 * failure is the expected way to use it.
 */

const ENV_PATH = join(PROJECT_ROOT, ".env.local");
const ABOUT_ME_PATH = join(PROJECT_ROOT, "data", "about-me.md");

let rl: ReturnType<typeof createInterface>;

function head(step: string, title: string): void {
  console.log(`\n\x1b[1m${step} ${title}\x1b[0m`);
  console.log("─".repeat(Math.min(72, step.length + title.length + 1)));
}

function note(msg: string): void {
  console.log(`  ${msg}`);
}

async function ask(question: string, fallback = "", secret = false): Promise<string> {
  const suffix = fallback ? ` [${fallback}]` : "";
  // The prompt itself has to be visible, and readline writes it synchronously
  // inside question(), so the mute goes on only once that call has returned
  // its promise -- prompt out, then silence for what gets typed.
  const pending = rl.question(`  ${question}${suffix}: `);
  const unmute = secret ? muteStdout() : null;
  try {
    const answer = (await pending).trim();
    return answer || fallback;
  } finally {
    if (unmute) {
      unmute();
      // readline echoes the Enter key as "\r\n" through the same stream, so
      // that went into the void with the characters. Put one back, or the
      // next line of output lands on top of the prompt.
      stdout.write("\n");
      forgetLastHistoryEntry();
    }
  }
}

/**
 * Swallow stdout until the returned function restores it.
 *
 * This is where the secret is actually stopped. readline echoes what you type
 * one character at a time through `this.output.write` -- NOT through
 * `_writeToOutput`, which still exists on the interface for compatibility but
 * which Node no longer calls, so overriding that (the recipe you will find
 * everywhere) silently masks nothing. Verified against the running Node: with
 * `_writeToOutput` replaced, it was called zero times and the secret still
 * echoed.
 *
 * A second readline interface was the other obvious option and is worse: two
 * interfaces on one stdin both consume keypresses, and whichever wins a given
 * character gets it. One interface, with its output briefly diverted, has no
 * such race.
 *
 * Only stdout, and only for the moment between the prompt and the answer:
 * stderr is untouched, so a crash in that window still says so.
 */
function muteStdout(): () => void {
  const real = stdout.write;
  stdout.write = (() => true) as typeof stdout.write;
  return () => {
    stdout.write = real;
  };
}

/**
 * Drop the most recent line from readline's in-memory history.
 *
 * Not scrollback, but the same idea: without this the secret is one Up-arrow
 * away for the rest of the wizard, and it would be redrawn -- unmuted -- into
 * the terminal the moment somebody pressed it at a later prompt.
 */
function forgetLastHistoryEntry(): void {
  try {
    const history = (rl as unknown as { history?: unknown }).history;
    if (Array.isArray(history) && history.length > 0) history.shift();
  } catch {
    // Best effort. A Node release that renames or freezes this must not take
    // the wizard down with it; muteStdout above is the real control.
  }
}

async function confirm(question: string, defaultYes = true): Promise<boolean> {
  const hint = defaultYes ? "Y/n" : "y/N";
  const answer = (await rl.question(`  ${question} (${hint}) `)).trim().toLowerCase();
  if (!answer) return defaultYes;
  return answer.startsWith("y");
}

/** Ask until the answer validates. Blank + a fallback is accepted as-is. */
async function askValid(
  question: string,
  validate: (value: string) => string | null,
  fallback = "",
  secret = false,
): Promise<string> {
  for (;;) {
    const value = await ask(question, fallback, secret);
    const problem = validate(value);
    if (!problem) return value;
    console.log(`  \x1b[33m${problem}\x1b[0m`);
  }
}

function has(command: string, args: string[] = ["--version"]): string | null {
  const res = spawnSync(command, args, { encoding: "utf8" });
  if (res.error || res.status !== 0) return null;
  // Exit 0 is the presence test; the version string is only for the printout.
  // Some tools write it to stderr, and returning "" there would read as falsy
  // at the call site and report an installed tool as missing.
  const line = `${res.stdout || ""}`.trim().split("\n")[0] || `${res.stderr || ""}`.trim().split("\n")[0];
  return line || "(version unknown)";
}

/**
 * The qmd version `packages/shared` pins, read from its package.json so there
 * is one source of truth rather than a number to keep in step here.
 */
/**
 * Pull the dotted version out of a `--version` line: "qmd 2.5.3 (179d450)" ->
 * "2.5.3". Exported for the test. The check below used to be
 * `line.includes(pin)`, which passes a 2.5.30 against a 2.5.3 pin -- a
 * different index format reported as a match.
 */
export function versionFrom(line: string): string | null {
  const m = /(?<![\w.])v?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)(?![\w.])/.exec(line);
  return m?.[1] ?? null;
}

function pinnedQmdVersion(): string | null {
  try {
    const pkg = JSON.parse(
      readFileSync(join(PROJECT_ROOT, "packages", "shared", "package.json"), "utf8"),
    ) as { dependencies?: Record<string, string> };
    const raw = pkg.dependencies?.["@tobilu/qmd"];
    // EXACT specs only. The comparison downstream is `===`, so the day
    // somebody writes `^2.5.3` or `~2.5.3` here, stripping the prefix would
    // start failing every legitimately compatible install. Returning null
    // makes preflight warn instead -- the right answer for a range, since
    // this check cannot decide compatibility for one.
    if (!raw || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(raw.trim())) return null;
    return raw.trim();
  } catch {
    return null;
  }
}

// --- steps ------------------------------------------------------------------

function preflight(): boolean {
  head("1/8", "Prerequisites");
  let ok = true;

  // The README tells you to `chmod 700 .` and explains why: .qmd/index.sqlite
  // holds the chunk text of the whole corpus and is created by QMD's SDK at
  // your umask, not by this project. A documented instruction nobody runs is
  // not a control, and the clone does not have to live in a 0700 home —
  // /Users/Shared, an external volume, or a home directory migrated from
  // pre-Catalina at 0755 all leave the corpus readable by every local
  // account. Done here rather than printed, because it is one syscall and
  // there is no case where a looser mode on your own clone is wanted.
  try {
    const before = statSync(PROJECT_ROOT).mode & 0o777;
    if (before !== 0o700) {
      chmodSync(PROJECT_ROOT, 0o700);
      note(`\x1b[32m✓\x1b[0m tightened this directory to 0700 (was 0${before.toString(8)})`);
    } else {
      note("\x1b[32m✓\x1b[0m directory is 0700");
    }
  } catch (err) {
    note(`\x1b[33m!\x1b[0m could not chmod 700 this directory: ${err instanceof Error ? err.message : err}`);
    note("    Run `chmod 700 .` yourself — .qmd/index.sqlite holds corpus text");
    note("    and is created at your umask by QMD, not by this project.");
  }

  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 22) {
    note(`\x1b[32m✓\x1b[0m node ${process.versions.node}`);
  } else {
    note(`\x1b[31m✗\x1b[0m node ${process.versions.node} — need 22 or newer.`);
    note("    better-sqlite3 does not build on 18. `nvm install 22 && nvm use 22`");
    ok = false;
  }

  const pnpm = has("pnpm");
  if (pnpm) note(`\x1b[32m✓\x1b[0m pnpm ${pnpm}`);
  else {
    note("\x1b[31m✗\x1b[0m pnpm not found — `npm install -g pnpm`");
    ok = false;
  }

  // The VERSION, not just presence. The pinned-version advice used to live in
  // the not-found branch, so a global qmd from a year ago printed a green tick
  // and the mismatch only showed up later as an index the SDK could not read.
  const wantQmd = pinnedQmdVersion();
  const qmd = has("qmd");
  const gotQmd = qmd ? versionFrom(qmd) : null;
  if (qmd && (!wantQmd || !gotQmd)) {
    // No pin to compare against, or no version in the line. Report it rather
    // than failing an install over a CLI that only prints a git hash.
    note(`\x1b[33m!\x1b[0m ${qmd}`);
    if (wantQmd) note(`    No version in that line to compare with the ${wantQmd} pin.`);
  } else if (qmd && gotQmd === wantQmd) {
    note(`\x1b[32m✓\x1b[0m ${qmd}`);
  } else if (qmd) {
    note(`\x1b[31m✗\x1b[0m ${qmd} — packages/shared pins ${wantQmd}.`);
    note(`    \`npm install -g @tobilu/qmd@${wantQmd}\`. The CLI and the SDK share`);
    note("    one on-disk index, and they have to agree about its format.");
    ok = false;
  } else {
    // No second copy of the version. The pin lives in packages/shared's
    // package.json and nowhere else; a literal here is one more thing to
    // forget on the next bump.
    note(
      wantQmd
        ? `\x1b[31m✗\x1b[0m qmd not found — \`npm install -g @tobilu/qmd@${wantQmd}\``
        : "\x1b[31m✗\x1b[0m qmd not found — `npm install -g @tobilu/qmd`",
    );
    note("    Pin the version packages/shared depends on: the CLI and the SDK");
    note("    share one on-disk index and have to agree about its format.");
    note("    This is the search engine: BM25 + on-device vectors + reranking.");
    ok = false;
  }

  if (process.platform !== "darwin") {
    note(`\x1b[31m✗\x1b[0m platform is ${process.platform}, not darwin.`);
    note("    Credentials live in the macOS Keychain (see packages/shared/src/credentials.ts).");
    note("    Running elsewhere means replacing that file. See README → Honest limitations.");
    ok = false;
  } else {
    note("\x1b[32m✓\x1b[0m macOS");
  }

  return ok;
}

type Identity = { name: string; email: string; domain: string; timezone: string };

async function askIdentity(): Promise<Identity> {
  head("2/8", "Who you are");
  note("Decides who counts as a colleague, whose management chain is walked,");
  note("and the day boundary every document is filed under.\n");

  const name = await askValid(
    "Your full name",
    (v) => (v.trim().length > 1 ? null : "Please enter a name."),
  );
  const email = await askValid("Your work email", (v) =>
    /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? null : "That does not look like an email address.",
  );
  const derived = email.split("@")[1] ?? "";
  const domain = await askValid(
    "Your organisation's email domain",
    (v) => (v.includes(".") ? null : "Expected something like example.com."),
    derived,
  );
  const detected = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const timezone = await askValid(
    "Timezone (IANA)",
    (v) => {
      try {
        new Intl.DateTimeFormat("en", { timeZone: v });
        return null;
      } catch {
        return `Not a recognised IANA zone. Examples: America/New_York, Europe/London.`;
      }
    },
    detected,
  );
  return { name, email, domain, timezone };
}

async function askGoogleCredentials(): Promise<{ clientId: string; clientSecret: string } | null> {
  head("3/8", "Google Cloud project");

  if (existsSync(ENV_PATH)) {
    note(`.env.local already exists.`);
    if (!(await confirm("Replace the Google credentials in it?", false))) {
      note("Keeping the existing file.");
      return null;
    }
  }

  note("This part is a web console, so it cannot be scripted. Six steps:\n");
  note("  1. Create (or pick) a project:");
  note("     \x1b[4mhttps://console.cloud.google.com/projectcreate\x1b[0m");
  note("  2. Enable these APIs on it — Drive, Docs, Gmail, Chat, People, Calendar:");
  note("     \x1b[4mhttps://console.cloud.google.com/apis/library\x1b[0m");
  note("  3. Configure the OAuth consent screen as an INTERNAL app if your");
  note("     Workspace allows it; otherwise External + add yourself as a test user.");
  note("     An External app left in Testing gets a refresh token that expires");
  note("     in 7 days: the sync works for a week, then fails until you sign in");
  note("     again. Publishing status does not apply to Internal apps, so that");
  note("     rule cannot catch one. Publishing an External app ends it too, but");
  note("     Drive and Gmail read scopes are restricted, so that route goes");
  note("     through Google's verification review.");
  note("  4. Credentials → Create credentials → OAuth client ID → Web application:");
  note("     \x1b[4mhttps://console.cloud.google.com/apis/credentials\x1b[0m");
  note("  5. Add this authorised redirect URI, exactly:");
  note("     \x1b[1mhttp://localhost:3000/api/auth/callback/google\x1b[0m");
  note("  6. Copy the client ID and client secret it shows you.\n");

  await rl.question("  Press Enter once you have the client ID and secret... ");

  const clientId = await askValid("Client ID", (v) =>
    v.endsWith(".apps.googleusercontent.com")
      ? null
      : "A Google client ID ends in .apps.googleusercontent.com — check you copied the whole value.",
  );
  // Not echoed: unlike the client ID, this one is a credential, and a prompt
  // that echoes it leaves it in the scrollback of whatever terminal the
  // install was run in.
  note("  (the secret will not be shown as you type or paste it)");
  const clientSecret = await askValid(
    "Client secret",
    (v) =>
      v.startsWith("GOCSPX-")
        ? null
        : "A Google client secret starts with GOCSPX-. You may have copied the client ID again.",
    "",
    true,
  );
  return { clientId, clientSecret };
}

function writeEnv(creds: { clientId: string; clientSecret: string }): void {
  // NEXTAUTH_SECRET only signs local sign-in sessions. 32 bytes from the CSPRNG.
  const secret = randomBytes(32).toString("base64");
  writeFileSync(
    ENV_PATH,
    [
      "# Written by `pnpm bootstrap`. Never commit this file.",
      `GOOGLE_CLIENT_ID=${creds.clientId}`,
      `GOOGLE_CLIENT_SECRET=${creds.clientSecret}`,
      `NEXTAUTH_SECRET=${secret}`,
      "NEXTAUTH_URL=http://localhost:3000",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  chmodSync(ENV_PATH, 0o600);
  note(`\x1b[32m✓\x1b[0m wrote .env.local (mode 600)`);
}

function writeConfig(identity: Identity): void {
  head("4/8", "Configuration");
  const template = `${CONFIG_PATH.replace(/\.json$/, "")}.example.json`;
  const base = existsSync(CONFIG_PATH)
    ? CONFIG_PATH
    : existsSync(template)
      ? template
      : null;
  if (!base) throw new Error(`Neither ${CONFIG_PATH} nor ${template} exists.`);

  // Named, recoverable failure. An unparseable config.json used to throw a
  // bare SyntaxError out of step 4/8 that named no file, which killed the
  // wizard before steps 5-8 and killed it identically on every re-run — so the
  // one tool you would reach for to repair the file could not start until you
  // had already repaired it by hand. The docblock on this module promises
  // re-running after a failure is the expected way to use it; this is what
  // makes that true.
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(readFileSync(base, "utf8")) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `${base} exists but is not valid JSON: ${String(err)}\n` +
        `Fix the syntax (a trailing comma is the usual culprit), or delete the file to start ` +
        `from the example, then run \`pnpm bootstrap\` again.`,
    );
  }
  // Belt and braces for the discriminator `purge` leans on. A key in
  // retentionYearsBySource is taken to mean "a human typed this number, so the
  // narrow window is deliberate" — which is only true if the TEMPLATE did not
  // put it there. The example shipped `google-drive: 3`, setup copied it
  // verbatim, and every wizard-installed machine therefore had the purge
  // refusal permanently switched off for Drive: widen retentionYears to 5 and
  // `purge --commit` silently hard-deleted Drive documents aged 3-5.
  //
  // Only when writing a FRESH config from the template. A map the user has
  // since edited is read back from CONFIG_PATH and left exactly as typed.
  if (base === template) {
    const bySource = config.retentionYearsBySource;
    if (bySource && typeof bySource === "object" && Object.keys(bySource).length > 0) {
      console.warn(
        `[setup] ignoring retentionYearsBySource from the example (${Object.keys(bySource).join(
          ", ",
        )}): a key there must mean you chose it, or purge cannot warn you about it.`,
      );
      config.retentionYearsBySource = {};
    }
  }
  config.identity = {
    ...(config.identity as object | undefined),
    name: identity.name,
    email: identity.email,
    domain: identity.domain,
  };
  config.timezone = identity.timezone;
  // 0600 like .env.local and the people graph: this holds your name, work
  // email and company domain.
  // Write-then-rename, like the people graph and the backup policy. A plain
  // writeFileSync truncates first, so a kill mid-write leaves a truncated
  // config.json — and this is the file that drives the delete horizon, and it
  // cannot be re-derived from anything.
  const configTmp = `${CONFIG_PATH}.tmp-${process.pid}`;
  writeFileSync(configTmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(configTmp, 0o600);
  renameSync(configTmp, CONFIG_PATH);
  chmodSync(CONFIG_PATH, 0o600);
  note(`\x1b[32m✓\x1b[0m wrote data/config.json`);

  // Outside the create check, deliberately. CLAUDE.md names this an
  // injection-persistence target: whoever can write it gets a standing
  // instruction in every future session. Inside the `if`, an entities.json
  // left at the template's 0644 by an earlier version kept 0644 through every
  // later `pnpm bootstrap` — the same create-only trap that left pinned.txt
  // world-readable.
  const tightenEntities = () => {
    try {
      if (existsSync(ENTITIES_PATH)) chmodSync(ENTITIES_PATH, 0o600);
    } catch {
      // Best effort; the directory is the backstop.
    }
  };

  if (!existsSync(ENTITIES_PATH)) {
    const entitiesTemplate = `${ENTITIES_PATH.replace(/\.json$/, "")}.example.json`;
    if (existsSync(entitiesTemplate)) {
      copyFileSync(entitiesTemplate, ENTITIES_PATH);
      note(`\x1b[32m✓\x1b[0m wrote data/entities.json (from the example)`);
      note("    Edit it with your own projects and clients when you know them.");
      note("    An empty registry is fine — it only turns off tagging and query expansion.");
    }
  }
  tightenEntities();

  // data/about-me.md holds the user's role, manager, projects and colleagues.
  // It used to be an "About me" section inside CLAUDE.md, which is TRACKED --
  // so a reader who forked this template rather than cloning it, filled in the
  // section the file told them to fill in, and pushed, published their
  // employer's internal project names and their colleagues' names. Every
  // sibling file holding that class of content is gitignored; this one is now
  // too, and 0600 like the rest.
  const aboutTemplate = join(PROJECT_ROOT, "data", "about-me.example.md");
  if (!existsSync(ABOUT_ME_PATH) && existsSync(aboutTemplate)) {
    copyFileSync(aboutTemplate, ABOUT_ME_PATH);
    note(`\x1b[32m✓\x1b[0m wrote data/about-me.md (from the example)`);
    note("    Replace the fictional placeholder with your own role and projects.");
    note("    It is gitignored — it never reaches a fork.");
  }
  try {
    if (existsSync(ABOUT_ME_PATH)) chmodSync(ABOUT_ME_PATH, 0o600);
  } catch {
    // Best effort; the directory is the backstop.
  }
}

function initIndex(): boolean {
  head("6/8", "Search index");
  const store = join(PROJECT_ROOT, "data", "qmd-store");
  const indexYml = join(PROJECT_ROOT, ".qmd", "index.yml");
  // qmd resolves "the local index" from PWD, not from the cwd a child process
  // was spawned with. Passing only `cwd` made `qmd init` create `.qmd` wherever
  // pnpm happened to be (apps/workers), and `qmd collection add` then fell
  // through to the *global* config in ~/.config/qmd — pointing a machine-wide
  // collection at the user's private corpus while this step printed success.
  const opts = {
    cwd: PROJECT_ROOT,
    env: { ...process.env, PWD: PROJECT_ROOT },
    stdio: "pipe",
  } as const;
  try {
    if (!existsSync(indexYml)) {
      execFileSync("qmd", ["init"], opts);
    }
    execFileSync("qmd", ["collection", "add", store, "--name", QMD_COLLECTION], opts);
    if (!existsSync(indexYml)) {
      throw new Error(`qmd reported success but ${indexYml} does not exist`);
    }
    note(`\x1b[32m✓\x1b[0m qmd collection "${QMD_COLLECTION}" points at data/qmd-store`);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/already exists/i.test(msg) && existsSync(indexYml)) {
      note(`\x1b[32m✓\x1b[0m qmd collection "${QMD_COLLECTION}" already configured`);
      return true;
    }
    note(`\x1b[33m!\x1b[0m qmd setup failed: ${msg}`);
    note("    Run it by hand, then re-run setup:");
    note(`      qmd init && qmd collection add ./data/qmd-store --name ${QMD_COLLECTION}`);
    return false;
  }
}

async function authenticate(): Promise<boolean> {
  head("7/8", "Sign in to Google");
  if (hasRefreshToken()) {
    note("\x1b[32m✓\x1b[0m a refresh token is already in your Keychain");
    if (!(await confirm("Sign in again anyway?", false))) return true;
  }
  note("Start the local sign-in app in ANOTHER terminal:\n");
  note("    pnpm dev:web\n");
  note("Then open \x1b[4mhttp://localhost:3000\x1b[0m, sign in, and approve every");
  note("permission it asks for — declining one leaves that source empty.");
  note("Seven are read-only. The eighth, drive.file, reaches only files this app");
  note("itself creates — that is what lets the backup write to its own folder.\n");
  note("Stop the dev server afterwards; it is only needed for consent.\n");

  await rl.question("  Press Enter once you have signed in... ");
  if (hasRefreshToken()) {
    note("\x1b[32m✓\x1b[0m refresh token stored in the Keychain");
    return true;
  }
  note("\x1b[33m!\x1b[0m no refresh token found yet.");
  note("    Check the dev server output for an error, then re-run `pnpm bootstrap`.");
  return false;
}

async function finish(): Promise<void> {
  head("8/8", "First sync");
  note("A full sync takes hours — Drive dominates it. Start with a small one to");
  note("prove the pipeline end to end:\n");
  note("    pnpm sync:all --limit 50");
  note("    pnpm sync status        \x1b[2m# SQLite and QMD counts must match\x1b[0m\n");
  note("Then, when you are ready for the real thing:\n");
  note("    pnpm sync:all           \x1b[2m# hours; leave it running\x1b[0m");
  note("    pnpm sync people        \x1b[2m# build the org chart from the directory\x1b[0m\n");
  note("Install the locked-down query profile, then ask it something:\n");
  note("    ./scripts/install-query-profile.sh");
  note("    pnpm sync mcp --http    \x1b[2m# window 1, leave running\x1b[0m");
  note("    cd ~/memex-query && ./query   \x1b[2m# window 2\x1b[0m\n");
  note("docs/SMOKE-TEST.md has queries with predicted answers, which is how you");
  note("tell a working corpus from one that silently returns nothing.");
}

/**
 * Offer to track your own data files in git.
 *
 * They are gitignored by default so that a public fork of this repository can
 * never carry somebody's colleagues, notes and email address. That default is
 * right for the template and wrong for an install: it also disables the two
 * things tracking buys — `pnpm sync backup`, whose bundle holds commits and so
 * would otherwise back up nothing of yours, and tamper detection on the
 * injection-persistence targets.
 *
 * So: offer it, but only when this clone has no remote to leak to. If it has
 * one, say why not rather than silently skipping.
 */
async function offerDataTracking(): Promise<void> {
  head("5/8", "Backup and tamper detection");

  const remotes = spawnSync("git", ["remote", "-v"], { cwd: PROJECT_ROOT, encoding: "utf8" });
  if (remotes.status !== 0) {
    note("Not a git repository — skipping.");
    return;
  }
  // The SAME predicate the backup uses, deliberately. Asking `git remote` here
  // and `isPublishableRemoteUrl` there meant the two disagreed about a clone
  // restored from a bundle: this step told the user "your data files stay
  // untracked, the backup will bundle code only" and returned without asking,
  // and then the daily timer force-added and committed those exact files.
  // Whatever the user is told here has to be what actually happens.
  const names = publishableRemotes((args) =>
    spawnSync("git", args, { cwd: PROJECT_ROOT, encoding: "utf8" }).stdout ?? "",
  );
  if (names.length > 0) {
    note(`\x1b[33m!\x1b[0m this clone has a remote (${names.join(", ")}), so your data files`);
    note("    stay untracked. That is deliberate: committing them here risks pushing");
    note("    your colleagues' details to whatever that remote is.");
    note("    `pnpm sync backup` will bundle code only.");
    note("    To use the backup properly, re-clone without a remote, or run:");
    note("      git remote remove <name>");
    return;
  }

  note("This clone has nowhere to push to, which is how it is meant to stay.");
  note("(A clone restored from a bundle has `origin` set to the bundle's path.");
  note(" That is a file, not a server, so it counts as nowhere.)\n");
  note("Tracking your own data files in git gets you two things:\n");
  note("  • `pnpm sync backup` — the bundle holds commits, so untracked files");
  note("    are not in it. Without this it backs up code you already have.");
  note("  • tamper detection — data/people-graph.json and data/entities.json are");
  note("    injection-persistence targets. Tracked, `git diff` shows edits you");
  note("    did not make.\n");
  note("Saying yes commits, among others, data/about-me.md — your role, who you");
  note("report to and the colleagues you track. That is fine in a clone with");
  note("nowhere to push. It is not fine in a fork, which is why this step checks");
  note("for a remote first.\n");

  if (!(await confirm("Track data/ in this clone?", true))) {
    // Recorded, not just obeyed once. The backup runs on a timer with nobody
    // watching, so a no that lives only in this terminal session is a no the
    // timer overrides tomorrow.
    rememberDataTracking(false);
    note("Skipped, and `pnpm sync backup` will not track them either.");
    note("Delete data/backup-policy.json, or set trackDataFiles true in it, to change this.");
    // A no on a RE-RUN does not undo an earlier yes. gitignore rules do not
    // apply to files git already tracks, so without saying this the user walks
    // away believing their notes are out of the backup when they are in it.
    const already = spawnSync("git", ["ls-files", "--", ...FORCE_ADD_PATHS], {
      cwd: PROJECT_ROOT,
      encoding: "utf8",
    });
    const trackedNow =
      already.status === 0
        ? already.stdout
            .split("\n")
            .map((l) => l.trim())
            .filter((l) => l.length > 0 && !l.endsWith(".gitkeep"))
        : [];
    if (trackedNow.length > 0) {
      note(
        `\n\x1b[33m!\x1b[0m ${trackedNow.length} data file(s) are already tracked from an earlier yes.`,
      );
      note("  Answering no stops the backup committing further changes to them,");
      note("  but it cannot remove what is already committed. To untrack them:");
      note("      git rm --cached -r -- data/");
      note("  That clears the index, not history — earlier commits, and every");
      note("  bundle already uploaded, still hold the contents.");
    }
    return;
  }
  rememberDataTracking(true);
  // The backup's own list, imported rather than retyped: two copies of which
  // files matter is how data/pinned.txt came to be documented as surviving a
  // rebuild while nothing ever tracked it.
  const present = FORCE_ADD_PATHS.filter((rel) => existsSync(join(PROJECT_ROOT, rel)));
  // `--` so a data file whose name starts with a dash is a path, not a flag.
  const res = spawnSync("git", ["add", "-f", "--", ...present], {
    cwd: PROJECT_ROOT,
    encoding: "utf8",
  });
  if (res.status === 0) {
    note(`\x1b[32m✓\x1b[0m staged ${present.length} path(s) — commit them when you are ready`);
  } else {
    note(`\x1b[33m!\x1b[0m git add failed: ${(res.stderr || "").trim()}`);
  }
}

/** Persist the answer so the daily backup honours it, not just this run. */
function rememberDataTracking(tracked: boolean): void {
  try {
    // Its own TRACKED file, not a key in the gitignored config.json. Storing
    // it there was circular: a NO kept config.json out of the bundle, so the
    // answer died with the machine and a restored one force-added the very
    // files the user had refused to track.
    writeFileSync(
      BACKUP_POLICY_PATH,
      `${JSON.stringify(
        {
          "//": "Tracked in git on purpose: this answer has to survive a restore. No content, just the answer.",
          trackDataFiles: tracked,
        },
        null,
        2,
      )}\n`,
    );
    // No 0600 here, unlike every other file under data/. This one is tracked
    // in git, and git stores only the exec bit — a restore would hand it back
    // at the umask default anyway. It holds a single boolean and no content,
    // so a mode that cannot survive the round trip is worse than none.
    //
    // Staged here rather than left to the backup's `git add -- data/`. On a
    // recorded NO the backup no longer stages data/ at all, so the file that
    // CARRIES the no would never have reached a commit — and a restore would
    // come back up with no answer recorded and force-add.
    const staged = spawnSync("git", ["add", "--", BACKUP_POLICY_PATH], {
      cwd: PROJECT_ROOT,
      encoding: "utf8",
    });
    if (staged.status !== 0) {
      note(
        `\x1b[33m!\x1b[0m could not stage data/backup-policy.json: ${(staged.stderr || "").trim()}`,
      );
      note("  `pnpm sync backup` stages it too, so this usually heals itself.");
    }
  } catch (err) {
    // Not fatal — the wizard should not die here — but say plainly what it
    // means, because the fallback is the OPPOSITE of the answer just given:
    // this branch is only reachable with no publishable remote, so an
    // unrecorded no reads as "nobody asked", and the backup force-adds.
    note(`\x1b[33m!\x1b[0m could not record the choice: ${err instanceof Error ? err.message : err}`);
    note("    Until it is recorded, `pnpm sync backup` will track data/ anyway.");
    note(`    Write it by hand: echo '{"trackDataFiles":${tracked}}' > data/backup-policy.json`);
  }
}

export async function runSetup(): Promise<void> {
  // Without a terminal, readline resolves nothing: the wizard printed its first
  // prompt, fell off the end and exited 0 having written no files at all. That
  // reads as success to anything scripting it.
  if (!stdin.isTTY) {
    console.error(
      "\n\x1b[31m`pnpm bootstrap` is interactive and needs a terminal.\x1b[0m\n" +
        "Run it directly in a shell, not through a pipe, a CI step or `< /dev/null`.\n",
    );
    process.exitCode = 1;
    return;
  }

  rl = createInterface({ input: stdin, output: stdout });
  try {
    console.log("\n\x1b[1mmemex setup\x1b[0m");
    console.log("A private, local knowledge base over your work Google Workspace.\n");
    console.log("Nothing here leaves your machine. Roughly 15 minutes.");

    if (!preflight()) {
      console.log("\n\x1b[31mFix the items above, then run `pnpm bootstrap` again.\x1b[0m\n");
      process.exitCode = 1;
      return;
    }

    const identity = await askIdentity();
    const creds = await askGoogleCredentials();
    if (creds) writeEnv(creds);
    writeConfig(identity);
    await offerDataTracking();
    const indexed = initIndex();
    const signedIn = await authenticate();
    await finish();
    // Only claim success when the one step that cannot be retried silently has
    // actually happened. Printing "Setup complete." under a sign-in warning is
    // how a broken install looks finished.
    if (indexed && signedIn) {
      console.log("\n\x1b[32mSetup complete.\x1b[0m\n");
      return;
    }
    const missing = [
      indexed ? null : "the search index is not configured (step 6)",
      signedIn ? null : "you are not signed in to Google (step 7)",
    ].filter(Boolean);
    console.log(`\n\x1b[33mSetup incomplete: ${missing.join(", and ")}.\x1b[0m`);
    console.log("Everything else is written. Fix the above, then re-run `pnpm bootstrap`.\n");
    // A missing collection is the failure this project warns about loudest:
    // every search returns nothing, successfully, for the rest of time.
    process.exitCode = 1;
  } finally {
    rl.close();
  }
}
