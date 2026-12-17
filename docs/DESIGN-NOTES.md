# Design notes

Decisions that cost something to learn. Each one is here because the obvious
approach was tried first and was wrong, usually in a way that looked fine.

All figures come from the real corpus this was built against — 153,754
documents across four Google sources, plus your own notes. Some of the older
docs quote ~138,000 (`RESTORE.md`); that is the same corpus measured earlier,
not a different one.

---

## Allowlist the Drive MIME types; a blocklist cannot keep up

The first unrestricted Drive walk pulled **15,971 octet-stream blobs, 10,274
Windows executables, 1,707 installers, 1,370 CAB archives and 1,110 fonts** —
739MB of markdown describing binaries. Every one had a title and no searchable
meaning.

The instinct is to block what you saw. That loses: a shared drive is a place
where arbitrary files accumulate, and tomorrow's upload is a type nobody has
added to the list yet. `config.drive.includeMimeTypes` is therefore an
**allowlist** of seven document types.

Worth being precise about what "no searchable meaning" is doing in that
sentence, because only one of the seven allowed types — the native Google Doc —
actually gets its body extracted. The other six are stored as title, owner,
date and link, which is the same shape as the blobs. The difference is not the
shape, it is whether the title carries the meaning: `Q3 Revenue Review.pdf`
tells you what the file is and gets you to the link, while
`setup_x64_18.2.1.exe` tells you nothing you would ever search for. So the
allowlist is doing two jobs — excluding noise, and admitting things that are
findable by name — and only the first job is finished. Extracting PDF and
Sheets text is the obvious next move, and until then recall on those six types
is bounded by how well people name their files.

The general shape: when the input space is adversarial or merely unbounded, an
allowlist fails closed and a blocklist fails open.

## Bound the calendar, or recurrence expansion eats it

Google's `singleEvents` expansion materialises recurring events into individual
instances. It has no natural end. An unbounded sync produced **16,309 future
instances — 81% of the entire calendar**, including a biweekly 1:1 rendered out
to the year 2054.

Those rows are recurrence *rules* rendered as data, not knowledge. The sync is
bounded to +90 days. If a question needs scheduling beyond a quarter out, the
honest answer is that the corpus cannot answer it.

## Retention at ingest beats retention by deletion

The obvious design fetches everything, then deletes what ages out. That means
out-of-window content is fetched, embedded, written to disk, and sits there
until a purge runs.

Instead, each agent clamps its cursor floor to the retention horizon, so content
older than the window is **never fetched at all**. Reaching further back becomes
a config change plus a re-sync rather than a search problem — and the corpus
never holds data you have already decided you do not want.

A caveat worth stating plainly: this handles **age**, not **revocation**. A
document unshared last week is still indexed.

## Having access to a calendar is not a reason to index it

Team and shared calendars are the valuable ones — they carry meetings you could
attend but are not invited to, which is exactly the context you would otherwise
miss.

Individual people's calendars are not. Syncing a single colleague's personal
calendar pulled **375 two-person meetings the user had no part in** into a
searchable corpus. Those are other people's 1:1s. The permission to read them
existed; the justification did not.

`privacy.syncOtherPeoplesPersonalCalendars` defaults to false. What the filter
actually tests is the domain: a calendar id containing
`group.calendar.google.com` is a team or shared calendar and stays in, as do
`resource.calendar.google.com` (meeting rooms and equipment) and ids ending
`@import.calendar.google.com` (feeds you subscribed to). Your own id is always
in. Anything else with an `@` in it is a person's own calendar and is skipped.

## Ranking cannot answer a question about absence

This one shaped the tool surface. A vector search returns a top-K slice ordered
by similarity. It can show you that a document exists. It can **never** show you
that one does not — a low-scoring empty result and "nothing was ever written"
are indistinguishable.

So "who emailed me on Monday", "when did X last write", and "has anyone
mentioned Y since June" are all *structurally* unanswerable by search, no matter
how good the embeddings are.

The fix is a second tool. `list` reads SQLite in date order with explicit
filters and reports the total matching the filter **before** the row limit, so
an answer can quote a count instead of a page of results.

If you build retrieval, decide early which of your questions are ranking
questions and which are enumeration questions. They need different machinery.

## Never `COUNT(*)` an index that soft-deletes

QMD keeps tombstones: removed documents stay in its `documents` table with
`active = 0`. A raw `COUNT(*)` therefore reads far higher than the corpus and
looks exactly like tens of thousands of stale entries that need cleaning up.

`store.update()` reporting `removed = 0` next to a large raw count is the index
being *correct*, not the index being stale. Always `WHERE active = 1`.

## Unresolvable identities are usually permanent, not a bug

Google Chat never returns a display name for human members — even with
`chat.memberships.readonly` granted, it returns a bare `users/<id>`. Resolving
names requires `directory.readonly` plus the People API, cached with a 30-day
TTL.

Some ids never resolve. On this corpus the cache held **675 resolved and 573
blank**. Blank means the People API returned nothing, which is what happens for
departed employees whose directory entry is gone, and for external participants
in shared spaces. It skews old: the further back a conversation is, the more of
its participants have since left.

That produces two symptoms which look identical in a search result and mean
opposite things:

| Symptom | Meaning | Action |
|---|---|---|
| Scattered raw ids, mostly in older messages | Departed or external users | **None.** Permanent. |
| Names regress to raw ids *wholesale*, current colleagues included | The grant or the API is failing | Check the scope, then the API |

Measured before concluding: of the 581 distinct ids still appearing in the
export, **zero** were resolvable. A re-sync would have moved 21,000 documents
for no gain.

## Bulk modifications rewrite timestamps, and dates lie afterwards

On this corpus ~17,700 Drive files were bulk-modified by one account over two
days, which rewrote their `modifiedTime`. They are real documents spanning
years, and they all claim a single date.

Two consequences, both of which produce confidently wrong answers: a date near
such a cluster is not when anything happened, and a date-scoped search will miss
documents that genuinely exist. If your corpus has a suspicious density spike on
one date, check for this before trusting any date-filtered result.

## An allow-list is a control; a deny-list is a backstop

The query session's permission profile is a **deny** list, and built-in tools
are available unless denied. So it only ever contains what someone thought to
name — and it lost that race five separate times, each time to a tool that
shipped later under a name nobody had written down.

The worst miss was not a tool that ran commands. It was `SendMessage` and
`ListAgents`: a query session could enumerate *peer sessions* running in the
project directory with Bash and Write, and hand one arbitrary instructions. That
turns every deny into a proxy call — "no Bash" becomes "Bash, once removed".

Each gap was found the same way: by asking a session to list what it actually
held, rather than reasoning about what it should hold. The real control is the
`--tools` allow-list in the launcher, which cannot fail open. The deny list
stays as a second layer, with its history documented in
`profiles/query/settings.json` so nobody re-litigates it.

## Overlap the network-bound and CPU-bound phases

The natural pipeline walks every source, then embeds everything. On a corpus
this size that is hours of CPU work that only *starts* once hours of network
work have finished.

They do not contend for the same resource. Running the embedder concurrently
with the Drive walk converts a serial `walk THEN embed` into roughly
`max(walk, embed)`. Index lock contention is tolerable — better-sqlite3 throws
`SQLITE_BUSY` rather than corrupting, and the next pass picks up whatever the
failed one missed.

## The Metal tensor API, and why a library's own error is a hypothesis

`node-llama-cpp` logged `error compiling source` on every load and reported that
the tensor API was "not supported in this environment". Taking that at face
value meant accepting a silent ~35% performance loss.

The hardware supported it fine. Two separate ggml bugs were responsible: a probe
kernel using a matmul shape macOS rejects, and a compile that inherits the host
executable's SDK — every official Node build ships an SDK whose Metal Shading
Language version predates the tensor headers.

What found it was compiling the failing shader directly, outside the library,
and reading the raw error. Two minutes and a 20-line file, after three confident
wrong answers derived from the log line.

The transferable rule: **a library's explanation of its own failure is a
hypothesis, not a diagnosis.** When a library swallows an error, re-run the
operation yourself and read what it discarded. And verify a version bump by
behaviour — a changelog entry or a fixed-looking string in a binary shows a
change exists, not that your failure is gone.

The pin lives in `pnpm-workspace.yaml` and can go once QMD itself pins ≥ 3.21.
