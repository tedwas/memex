# Restoring memex on a new machine

You have `memex.bundle` from **Google Drive → `memex-backup/`**. That is
all you need. (You are probably reading the copy of this file sitting next to
it in that folder.)

**Roughly 30 minutes of your attention, then the better part of a day of
syncing you should expect to babysit.** The corpus is not in the backup and
does not need to be — it is re-derived from Google, and comes back *fresher*
than it was.

The "~6 hours unattended" this file used to promise was measured from a run
that did not finish. On the corpus this was built against — ~138k documents,
Drive alone ~107,000 — a real rebuild took about twenty hours and stalled
three times against Google's per-minute quotas. Yours will differ, but scale
your expectation from that rather than from the optimistic number. Budget an overnight, check on it, and read
**Failure modes** below before assuming a quiet sync is a healthy one.

## What is where

| | Lives | Restored by |
|---|---|---|
| Code and anything you opted into tracking | the bundle | `git clone` |
| Google Cloud project, OAuth client, enabled APIs | **Google's cloud** | nothing — untouched by the laptop dying |
| Client secret | Cloud Console | copy it again |
| Refresh token | old Keychain, gone | sign in again |
| Every synced document, the index, the vectors | nowhere | `pnpm sync:all` |

The part people expect to have to redo — the whole Google Cloud Console setup
— is the part you do **not** have to redo. It is server-side, and losing the
laptop does not touch it.

The expensive part is the last row. Nothing in the backup contains your
documents, by design: the corpus is re-derivable from Google and the index and
vectors are re-derivable from the corpus, so the backup stays small and holds
no mail. Re-syncing is measured in hours to days depending on how much Drive
you have, which is why step 7 says to start it and walk away.

## 1. Prerequisites (~10 min)

Installing the runtime only — Node, pnpm, the qmd binary.

```bash
brew install node@22
brew link --overwrite node@22
```

```bash
npm install -g pnpm@11.17.0 @tobilu/qmd@2.5.3
```

Pin that version. `packages/shared` depends on exactly it, and the CLI you
just installed is what creates the index the pinned SDK then opens. Let them
drift and the sync succeeds, nothing errors, and every search returns nothing
— which on this page, of all pages, is the symptom you will misread.

No Homebrew? Download the Node 22 LTS installer from
[nodejs.org/en/download](https://nodejs.org/en/download) and run it. If you
prefer nvm, install it from its own README rather than piping its installer
into a shell — you cannot read a script you have already executed, and this is
the machine that is about to hold your whole mail archive.

Confirm `node --version` says v22.x. Node 18 fails on better-sqlite3.

**You do not need Apple's Metal Toolchain.** This step used to say you did,
and to download ~690MB before going any further. That was a wrong diagnosis,
kept here rather than deleted because the symptom it was aimed at is real.

`ggml_metal_library_init_from_source: error compiling source` is a capability
probe for Metal 4's tensor API, not a failure. It was worth fixing — about 35%
of embedding throughput — but the cause was two ggml bugs, and the fix is the
`node-llama-cpp: 3.21.1` override in `pnpm-workspace.yaml`. Installing the
toolchain changed nothing, which is how the mistake was found. After a correct
`pnpm install` the sync should not print that line; if it does, the override
has not applied. The global `qmd` CLI carries an older copy and still prints
it during `qmd init`, which does no embedding.

## 2. Restore the repo (~1 min)

Download `memex.bundle` from Drive, then:

```bash
cd ~
git clone ~/Downloads/memex.bundle memex
cd memex
```

If the clone fails, the bundle is damaged — check it with
`git bundle verify ~/Downloads/memex.bundle`. Drive keeps previous versions:
open the file's **⋮ → Manage versions** and download an earlier one.

You now have the code with full history, and — if you accepted `pnpm bootstrap`'s
offer to track `data/` — your notes, `data/config.json` and the people graph.
Confirm:

```bash
ls data/notes/          # your notes, if you tracked them
git log --oneline | head
```

If `data/notes/` is empty, the bundle held code only. That happens when the
clone had a git remote (setup refuses to track data while one exists) or when
you declined the offer. `pnpm sync backup` prints which case it is on every
run — worth checking on the machine you still have, before you need this page.

### If `data/config.json` did not come back

Check for it explicitly, because its absence does not announce itself:

```bash
ls -l data/config.json
```

Without it everything falls back to the defaults in
`packages/shared/src/paths.ts`. Every setting you would write by hand matches
`data/config.example.json` apart from two, both deliberate: the example ships
`UTC` while the defaults read the machine's own zone, and the example ships an
empty `retentionYearsBySource` while the defaults carry `{"google-drive": 3}`.
That second one changes nothing in practice — `getConfig()` merges the file
over the defaults, so an empty object and a missing file both still give Drive
its 3-year window — so the retention windows and Drive filters do not quietly
change shape under you.

(The defaults also carry two keys the example does not, `backup` and
`explicitRetentionSources`. Neither is yours to write: the first is read from
`data/backup-policy.json`, the second derived from which sources your own
`retentionYearsBySource` names.)

They are still not *your*
settings, though, and one gap stops you outright: there is no identity, so
`pnpm sync people`, `pnpm sync access-requests` and `pnpm sync draft-graph`
fail with "No identity configured", and `pnpm sync notes` does the same as
soon as there is a note to index — it stamps your name on each one as the
author, so an empty `data/notes/` exits 0 and tells you nothing. Drive,
Calendar and meeting-notes do not fail; they only ever ask for your domain,
and without one every document they write comes back marked external with
nothing in the output to say so. Gmail and Chat are fine either way — they
take your address from the Gmail profile API rather than from `config.json`,
so their trust labels stay correct even while the file is missing. Anything you had tuned is back to stock, and
the timezone in particular decides what date a document is filed under, so
restore the file before syncing rather than after.

If it is missing, copy the template and fill in the identity block before
going any further:

```bash
cp data/config.example.json data/config.json
chmod 600 data/config.json
```

```bash
$EDITOR data/config.json
```

Running `pnpm bootstrap` instead does the same thing with prompts, and will
also re-offer to track `data/` in git. Doing neither is not an option — and the
two are not interchangeable. Copying the template by hand answers nothing, and
in a clone with no git remote an unanswered backup force-adds your notes,
config, people graph and `about-me.md` and uploads them to Drive. See **What
the backup actually is** below before you decide which way to go.

One thing the copy does **not** reset, on purpose: whether you agreed to track
your data files. That answer lives in `data/backup-policy.json`, which is
tracked in git, so it comes back inside the bundle along with everything else.
If you said no on the old machine, the restored one still says no, and
`pnpm sync backup` says each run that the bundle holds code only — unless some
of those files were already tracked from an earlier yes, in which case it says
that instead, and tells you how to untrack them.
Delete that file, or set `trackDataFiles` to true in it, to change your mind.
(A clone you have never run `setup` in does not have the file at all — that is
"nobody has answered yet", not "the answer was lost". It reads as a yes, and
the backup tracks your data files accordingly.)

**Upgrading an install made before the retention fix?** Check
`data/config.json` for `"retentionYearsBySource": {"google-drive": 3}`. Earlier
versions copied that from the shipped example, and any key present there counts
as "a human typed this" — which switches off the refusal that stops `purge
--commit` narrowing a source. **Delete the key** unless you chose that window
yourself. A fresh clone is unaffected: the example now ships the map empty on
purpose.

Delete it — do not set it to `null`. The two are not equivalent, and here
`null` is the wrong one. Deleting the key lets the built-in default merge back, and
Drive returns to its intended **3** years. `null` does not mean "use the
default"; `retentionYearsFor()` reads it as `null ?? retentionYears`, so Drive
drops to the **global 2**. Nothing warns you: `isNarrowerThanGlobal()` only
fires when a source is narrower than the global, and `null` puts Drive exactly
*at* it. The next `pnpm sync purge --commit` then deletes every Drive document
between two and three years old and unlinks its markdown, which is the only
copy of the body — `documents` stores no content. Getting it back means a full
Drive re-walk.

`null` is the right answer to a different question — *put this source on the
global window, whatever the built-in default says* — which is the use
`data/config.example.json` describes. It is only wrong here, where what you
want is the default back.

## 3. Recreate `.env.local` (~5 min)

Deliberately **not** in the backup — it holds the client secret.

Go to https://console.cloud.google.com/apis/credentials, open the existing
OAuth client (it is still there), and copy the Client ID and Secret.
`.env.example` in the repo root lists the same variables with notes, if you
would rather start from that.

Create it empty and tighten it *before* the secret goes in — `cat >` keeps
the mode it finds, so writing first and chmod'ing after leaves the client
secret world-readable for as long as the heredoc takes. `setup.ts` does it in
the right order; so should this.

```bash
touch .env.local
chmod 600 .env.local
cat > .env.local <<EOF
GOOGLE_CLIENT_ID=<from console>
GOOGLE_CLIENT_SECRET=<from console>
NEXTAUTH_SECRET=$(openssl rand -base64 32)
NEXTAUTH_URL=http://localhost:3000
EOF
```

`NEXTAUTH_SECRET` can be freshly generated — it only signs local sessions.

If the client secret is no longer retrievable, add a new one on the same client
rather than creating a new client; the redirect URI and scopes stay intact.

## 4. Install and build (~5 min)

```bash
# native builds are pre-approved in pnpm-workspace.yaml
pnpm install
pnpm build
chmod 700 .
fdesetup status  # should report FileVault is On
```

## 5. Re-authenticate (~2 min)

```bash
pnpm dev:web
```

Open http://localhost:3000, sign in, and approve everything it asks for —
seven read-only scopes plus `drive.file`, which is what lets the backup job
write to `memex-backup/` and nothing else. Decline any one of them and the
matching source stays empty. This writes a new refresh token to the new
machine's Keychain. Verify:

```bash
security find-generic-password \
  -s "memex-google-oauth" -a refresh_token \
  >/dev/null && echo OK
```

Then stop the dev server — it is only needed for consent.

## 6. Initialise the search index (~2 min)

```bash
qmd init
qmd collection add ./data/qmd-store --name memex
```

**Do not skip this.** `.qmd/` is gitignored, so a fresh clone has no index
configuration at all and the collection does not exist yet. Skip it and Step 7
exports the whole corpus into a directory qmd is not watching:
the sync succeeds, nothing errors, and every search returns nothing. Step 7's
closing `pnpm sync status` is what catches it.

## 7. Re-sync (overnight, check on it)

```bash
pnpm sync:all
```

Chat, Calendar and Gmail finish in minutes to a couple of hours. **Drive is
the long pole and the one that fails** — ~107,000 documents against Google's
per-minute quotas, and it restarts its walk from the beginning after any
interruption. Do not assume a quiet terminal means progress; check:

```bash
sqlite3 memex.db "SELECT source_type, status, COUNT(*) FROM documents
  JOIN sync_state USING (source_type) GROUP BY source_type;"
```

If a source stalls, see **Failure modes** below. Then:

```bash
pnpm sync people          # rebuild the org chart from the directory
pnpm sync meeting-notes   # transcripts reachable only by file id
# re-apply data/pinned.txt to the rebuilt rows
pnpm sync restore-pinned
```

Embedding needs more than one pass. A single `qmd-update` embeds tens of
thousands of documents and then loses some chunks to transient
`LLM session expired` errors, so repeat until the number stops falling:

```bash
pnpm sync qmd-update      # repeat; watch needsEmbedding fall toward 0
pnpm sync status          # SQLite and QMD counts must match
```

Models re-download on first embed (~1GB to `~/.cache/qmd/models/`), and
embedding the full corpus is a few hours of local GPU work on top of the sync.

Finally, prove it actually works — a clean `status` means the counts agree,
not that the answers are good:

```bash
# docs/SMOKE-TEST.md — queries with predicted answers, so a wrong result shows
```

## 8. Reinstall the query profile (~1 min)

```bash
./scripts/install-query-profile.sh
```

`~/memex-query` is not in the bundle. It is a copy, made by this script from
`profiles/query/`, which is. Until you run it that directory does not exist on
this machine, and a `claude` started anywhere else runs without the tool
allow-list that is doing the actual containment — and without
`--strict-mcp-config`.

## 9. Start searching

Two terminal windows. The server runs in the foreground and never returns,
so these are not one paste.

Window 1, left running:

```bash
cd ~/memex && pnpm sync mcp --http
```

Window 2:

```bash
cd ~/memex-query && ./query
```

## 10. Re-arm the backup

The new laptop is not backing anything up until you say so:

```bash
./scripts/install-backup-agent.sh
# prove it works now
launchctl kickstart -p gui/$(id -u)/com.memex.backup
tail data/backup.log
```

---

## Setting up a second machine

Everything above assumes the first machine is gone. If it is still running — a
second laptop, or a desktop you also want to ask questions from — the steps are
identical with two changes.

**Skip Step 10.** Do not install the backup agent. Two launchd jobs pushing
`memex.bundle` into the same Drive folder would interleave revisions from two
repos that have already diverged, and that folder holds one file with a version
history, not one file per machine. Nominate one machine as the backup source and
only it runs the agent.

**Expect the two to drift.** There is no remote, deliberately, so nothing
reconciles them. Both re-derive the same corpus from Google independently, which
is fine — that is what the corpus is for. What does not travel is anything you
write by hand:

| | |
|---|---|
| `data/notes/` | only on the machine you wrote it on |
| `pinned` flags | only in that machine's `memex.db` |
| edits to `data/people-graph.json` or `data/config.json` | only in that clone |

The machine running the backup is the one whose notes survive a disk failure, so
make that the machine you write notes on. To carry a note the other way, copy
the file across and commit it.

Two things that are *not* a problem, though they look like they should be. Both
machines signing in against the same OAuth client is fine: each gets its own
refresh token in its own Keychain and neither invalidates the other. And a
different username costs nothing — `__REPO__` in the launchd plist, `$HOME` in
`install-query-profile.sh` and the relative paths in `scripts/` all resolve on
their own, and Step 6 creates the index configuration from scratch.

---

## After a plain reboot (~1 min)

Not a restore — nothing was lost. Only one thing does not come back by itself.

Window 1, the server, left running:

```bash
cd ~/memex && pnpm sync mcp --http
```

Window 2, ask questions:

```bash
cd ~/memex-query && ./query
```

**The MCP server is the only manual step.** It runs in the foreground and is not
a service, so a reboot stops it and nothing restarts it. Symptom: the query
session has no `search` tool, or Claude Code reports the `memex` server as
failed.

Survives a reboot on its own:

| | |
|---|---|
| The corpus — SQLite, `data/qmd-store`, `.qmd` | on disk |
| Google refresh token | Keychain, unlocked at login |
| Daily backup at 12:00 | launchd loads it at login |
| Node 22 on `PATH` | `~/.zshrc` |

Syncing is manual by design — run `pnpm sync:all` when you want fresh data, not
because you rebooted. Check with `pnpm sync status`.

---

## Failure modes

Everything below actually happened during the September 2026 rebuild. The
common thread is that **none of them announced themselves**: no error, no
non-zero exit, just a number that stopped moving. Check for these before
concluding a long sync is fine.

### The sync is running but nothing is happening

Symptom: `sync_state` says `running`, the process is alive, and the document
count has not moved for half an hour.

```bash
pid=$(pgrep -f "src/index\.ts (all|google-drive)" | tail -1)
# CPU time should advance between the two readings
ps -o time= -p $pid; sleep 60; ps -o time= -p $pid
```

> **Don't escape the pipe in a `pgrep` pattern.** macOS `pgrep` takes an
> *extended* regex, where `|` is alternation and `\|` is a literal pipe — the
> opposite of `grep`'s basic-regex habit that fingers learn first.
>
> ```bash
> pgrep -f "drive|embed"     # correct — matches either
> pgrep -f "drive\|embed"    # WRONG — looks for a process named "drive|embed"
> ```
>
> The wrong form matches nothing and reports a running sync as finished, which
> is indistinguishable from a genuinely finished one. During this rebuild it
> caused a healthy embed to be declared dead twice, and duplicate passes to be
> started on top of it. When a liveness check says "not running", confirm with
> `ps -ax | grep` before believing it.

A healthy agent burns a few tenths of a second of CPU per minute. **0.02s over
90 seconds is a hang, not slow progress**, and the log looks identical either
way. Requests now time out after 120s and retry (`base.ts`,
`REQUEST_TIMEOUT_MS`), so a stall should surface as
`no response after 120000ms` rather than silence — if you are seeing a silent
stall again, that timeout has regressed.

### Drive finished, but only part of it

Row count is not evidence of completeness. Drive arms its incremental cursor
only after a complete `files.list` walk, so:

```bash
sqlite3 memex.db "SELECT CASE WHEN COALESCE(last_cursor,'')=''
  THEN 'INCOMPLETE' ELSE 'complete' END FROM sync_state
  WHERE source_type='google-drive';"
```

An empty cursor means the walk stopped early **whatever the count says**. The
run that prompted this section held 37,732 rows and nine months of a
three-year window, and reported "drive done". A complete walk reaches the
retention horizon: `MIN(doc_date)` should sit near three years back, not near
today.

Re-running is safe and cheap — unchanged files are skipped by timestamp
without re-fetching their text — but note what does and does not resume. The
incremental `changes.list` walk resumes from its cursor. The FIRST full
backfill does not: it pages through `files.list`, which has no cursor this
system can store, so an interrupted first sync starts that walk again. It
still needs one uninterrupted run to finish.

### Embedding reports success with no vectors

`⚠ Session expired — skipping remaining document batches` is QMD's own
30-minute cap on a single embedding session, which a first backfill of a large
corpus is expected to hit. It is not a missing dependency, and it is not an
expired Google token. The sync still exits 0, so a corpus can end up fully
indexed and only partly embedded — searching by keyword and silently never by
meaning. Re-run embedding until it converges
(`scripts/embed-until-done.sh`) and check it with `pnpm sync status`, which
prints `awaiting embedding`. It does not fail on a backlog — a first backfill
needs several passes by design. Use `scripts/embed-until-done.sh` when you want
an exit code: 0 clear, 1 work remains, 2 count unreadable.

### Embedding stops short of zero

Some chunks fail with `LLM session expired` transiently; a later pass gets
them. Run passes until the number stops falling:

```bash
pnpm sync qmd-update            # repeat; watch needsEmbedding fall
```

`scripts/embed-until-done.sh` automates this. It prints to the terminal and
copies the same output to `embed-until-done.log`, and stops either when
nothing is left, after two passes with no progress, or after 12 passes in all,
rather than looping all night. It exits **0** only when the backlog actually
reached zero; **1** when it gave up with work still pending, whether that was
the no-progress stop or the 12-pass stop; and **2** when the count taken after the
last pass could not be read — that one read decides it, not the passes before
it, so a run whose every pass read cleanly still exits 2 if the final read
fails. So a wrapper should treat anything
non-zero as "not finished", and 2 as "and I could not tell you how far it
got". A residue of a few hundred documents that never embed is expected:
metadata-only stubs produce zero chunks, so they stay queued forever. They are
still BM25-searchable.

If you are doing a first full sync, embedding can also run *alongside* the
walk instead of after it. In a second terminal:

```bash
bash scripts/incremental-embed.sh
```

It embeds whatever is on disk every 30 minutes until the sync process exits,
then hands back to the sync chain's own final pass. It refuses to start if no
sync is running.

### Rate limits

`User rate limit exceeded.` and `Quota exceeded for quota metric ...` are
normal at this volume and are retried with backoff. What is **not** normal is
a run ending immediately after one. That was a classification bug — a rate-limit
response being treated as fatal rather than retryable — and seeing it again
would mean the fix regressed.

---

## What you do not get back

Everything above restores. These do not, and no backup short of copying the
whole corpus would have saved them:

- **Content Google itself no longer has.** An email deleted, a document
  unshared, a Chat space you left since the last sync. The old corpus was the
  only remaining copy.
- **Meeting transcripts whose access has lapsed.** The 231 fetched by file id
  come back only if you can still read them.
- **A pinned document that is gone upstream.** The pin list survives — it is
  exported to `data/pinned.txt` on every backup — but a pin is only a flag on a
  row, and the row has to come back from Google before the flag can be
  re-applied. `restore-pinned` reports how many did not match.

---

## What the backup actually is

`pnpm sync backup` (daily at 12:00 via launchd) does four things:

1. exports `pinned` to `data/pinned.txt`
2. commits anything new under `data/` and `docs/` — notes, config, the
   people graph, the pinned list, and the architecture docs. If you answered
   **no** to tracking data files, or the clone has a git remote it could push
   to, it commits `docs/` and `data/backup-policy.json` only; nothing else
   under `data/` goes in, including files an earlier yes tracked
3. `git bundle create --all`, then **verifies it** before uploading
4. uploads `memex.bundle` and `RESTORE.md` to Drive → `memex-backup/`

> **Step 2 only works if `data/` is tracked, and it is gitignored by default.**
> That default protects the public template — a fork must never carry somebody
> else's colleagues and notes. It does **not** mean the backup leaves your data
> alone until you ask it to.
>
> The backup decides for itself, three ways. If the clone has a git remote it
> could push to, it force-adds nothing. If `data/backup-policy.json` records a
> no, it force-adds nothing. If nothing has been recorded at all — no such
> file, which is where you land if you configured by hand rather than running
> `pnpm bootstrap` — it force-adds every one of these that exists:
> `data/config.json`, `data/entities.json`, `data/people-graph.json`,
> `data/about-me.md`, `data/pinned.txt` and `data/notes/`. They are committed
> and they go to Drive, colleagues' names and work emails included.
>
> Unanswered counts as a yes deliberately. A machine rebuilt from a bundle has
> no answer recorded either, and refusing there would silently stop backing up
> `data/notes/`, which is the one thing Google cannot give back.
>
> So answer it rather than inherit it. `pnpm bootstrap` asks when the clone has
> no remote, which is the safe case; `{"trackDataFiles": false}` written into
> `data/backup-policy.json` is the same no by hand. If you want the files
> tracked, first confirm there is nothing to leak to:
>
> ```bash
> git remote -v
> ```
>
> Empty is what you want. One exception, and it is the common one here: a
> machine you restored by following this document has `origin` pointing at the
> bundle file itself. That is not somewhere data can leak to — there is no
> push-to-bundle operation, and the backup treats a `.bundle` remote as no
> remote for exactly that reason. Anything else that comes back, remove it
> first.
>
> Then force-add the ignored paths and commit them.
> `pnpm sync backup --dry-run` afterwards names anything still uncommitted.

The bundle is a few hundred KB and is uploaded whole every day: at that size, incremental
backup is more moving parts than it is worth. Drive keeps each day's upload as
a **file revision** rather than a new file, so the folder stays at two files and
you can still roll back through **⋮ → Manage versions**.

Two things it deliberately does not do. It does not commit source changes —
those stay your decision, and it prints a warning naming any uncommitted file
so a bundle never quietly omits work in progress. And it does not back up
`memex.db`, `data/qmd-store` or `.qmd`: 4GB of cache for data that is still
sitting on Google's servers, and `pnpm sync:all` rebuilds it fresher than a
snapshot would.

Check on it:

```bash
tail -20 data/backup.log
# build and verify from HEAD, write nothing
pnpm sync backup --dry-run
```
