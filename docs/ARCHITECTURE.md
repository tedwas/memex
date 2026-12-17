# Architecture

A monorepo with three packages, one database, one markdown corpus and one
search index. Everything runs on your machine.

```
apps/web/         Next.js — Google OAuth sign-in, and nothing else
apps/workers/     sync agents, post-sync pipeline, MCP server, CLI
packages/shared/  SQLite, Keychain, redaction, sanitising, QMD, entities
data/qmd-store/   exported markdown (gitignored — this is the corpus)
data/notes/       your own hand-written notes
.qmd/             QMD config and index
profiles/query/   the locked-down profile a query session runs under
```

## The pipeline

```
Google API  →  SyncAgent  →  hash (raw)  →  redact  →  SQLite row
                                 │                       + markdown file
                                 └─→  sanitize  ─────────┘
                                    (flags and invisible count;
                                     its text is thrown away)
                                                               ↓
                                                         QMD index
                                                     (BM25 + vectors)
                                                               ↓
                                                         post-sync
                                                 (entities, meetings,
                                                  relationships, activity)
```

### Sync agents

One class per source, all extending `SyncAgent` (`apps/workers/src/agents/base.ts`).
An agent is an async generator of `RawDocument`s plus a cursor; the base class
owns batching, retry, redaction, export and commit, so adding a source means
writing the generator and nothing else.

Cursors are per source, and per *calendar* for Calendar — a Google `syncToken`
is only valid for the calendar that issued it. A cursor is committed in the
same transaction as its batch, so an interrupted incremental sync resumes
rather than restarting, and never skips a window it has not written.

The exception is a first full backfill, which pages through a listing API with
no resumable cursor: interrupt that and it starts over. Cheaply, but by two
different mechanisms and it is worth keeping them apart. The Drive backfill
compares each file's `modifiedTime` against the stored `doc_date` and drops
unchanged files **before** fetching their content. The content hash is the
second net and runs **after** the fetch, on content already in hand. Anything
that changes export semantics rather than source content is therefore invisible
to the first check — which is why re-exporting Drive needs `--force-export` and
not just a cursor reset.

Retention is enforced **at ingest**, not by deletion: each agent clamps its
cursor floor to the retention horizon, so out-of-window content is never fetched
at all. Reaching further back is a config change plus a re-sync, not a search
problem.

### Redact writes the text, sanitise only flags it

Two different jobs, and only one of them touches what gets written:

- **`sanitize.ts`** flags injection-shaped patterns — `instruction-override`,
  `conceal-from-user` and friends — and counts the invisible characters
  (zero-width spaces, bidi overrides) it finds. It flags; it does not censor.
  The flag travels with the document into search results.
  `exportDocument` keeps its `suspicious` set and its `invisibleStripped`
  count and throws its text away.
- **`redact.ts`** removes provider-shaped credentials: API keys, JWTs, tokenised
  reset URLs, OTPs, and sensitive query parameters — including presigned S3 and
  GCS links, whose signature is a bearer credential for a private object until
  it expires. It also covers private-key blocks (PGP armour included),
  credentials in URL userinfo (`postgres://user:pw@host`, which are routine in
  engineering mail), and keyword/value assignments written with markdown
  emphasis around them (`*Password:* …`) — the native shape of a Google Chat
  message, since Chat stores the literal characters the sender typed. It
  records *counts per rule* in metadata, never the matched values.

  The keyword list the URL rules share lives in one exported constant,
  `URL_SECRET_KEYWORDS`, which the tests enumerate rather than copy. That is
  not style: the list was once written out in four places, and the two
  keywords missing from one of them were the ones that leaked.

The order used to run the other way, and it cost redaction. Sanitising first
turned an invisible character inside a credential into a space, which split the
value in half, so `password: AB<NUL>CDEFGHIJKL` reached `redact.ts` as two
short tokens that matched nothing — and the audit line called the document
clean while the credential sat in the export whole. So `redact.ts` now gets the
raw text, and it does the invisible-stripping itself: a first pass over the
text as written, then two more over the same already-redacted text with the
invisibles turned into spaces and with them deleted, keeping whichever caught
more. `sanitize.ts` runs alongside purely for its flags and its count.

Both are deliberately tuned to minimise false positives. Ordinary engineering
email is full of the words a naive injection detector fires on, and a flag that
fires constantly is a flag nobody reads.

### The two stores

| | SQLite (`memex.db`) | QMD (`.qmd/index.sqlite`) |
|---|---|---|
| Holds | metadata, one row per document | chunks, embeddings, BM25 terms |
| Answers | "how many", "which, in date order", "by whom" | "what is relevant to this question" |
| Source of truth for | counts, cursors, pins, retention | nothing — fully re-derivable |

This split is load-bearing. Ranked search returns a top-K slice by similarity,
so it can show a document exists and never that one does not. Questions like
"who emailed me on Monday" or "has anyone mentioned X since June" are
structurally unanswerable by it. The `list` tool reads SQLite in date order
instead and reports the total matching the filter *before* the row limit, so an
answer can quote a count rather than a page of results.

`pnpm sync status` cross-checks the two counts and shouts when they disagree.
That mismatch is the failure mode where sync succeeds and every search silently
returns nothing.

**Never count rows in QMD's index directly.** It soft-deletes: `documents` keeps
tombstones with `active = 0`, so a raw `COUNT(*)` reads far higher than the
corpus and looks like tens of thousands of stale entries.

## Data model

| Table | What it holds |
|---|---|
| `documents` | one row per synced item: source, title, url, author, `doc_date`, `content_hash`, JSON `metadata`, `pinned` |
| `sync_state` | per-source cursor, last run, status, error |
| `entity_mentions` | entity × document × date — the index behind "when did X last come up" |
| `unified_meetings` | a calendar event joined to its notes and transcript |
| `relationships` | derived edges between entities |
| `entity_profiles` | per-entity rollup |
| `daily_activity` | per-day rollup, for "what happened that week" |
| `directory_cache` | Workspace directory lookups, 30-day TTL. Created lazily on first use, so it is absent from a fresh database |
| `inaccessible_notes` | meeting notes referenced but not readable, for the access-request report |
| `pending_removals` | source removals read from the API but not yet applied, so a purge that fails is retried rather than lost |

`doc_date` is the content's own date — email sent, doc modified, event start —
not when it was synced. Everything normalises to one configured IANA timezone on
ingest.

`pinned` is the only column with no upstream: it is set by hand and survives the
retention purge.

## The MCP server

Query sessions talk to the `memex` server (`pnpm sync mcp --http`, port 8182,
loopback only), not to QMD's own MCP server. That is a deliberate departure.

QMD's server runs in its own process and cannot reach `packages/shared`, so
entity-aware query expansion, the scoring flags, the result cache and — most
importantly — the `trust` and `suspicious` frontmatter are all unreachable
through it. Its query tool returns path, title and score.

That gap matters most for the `suspicious` flag, because through QMD's server an
injection-flagged document looks identical to a clean one at exactly the moment
you are choosing what to read.

Four tools: `search`, `get`, `list`, `status`. The server applies **no
authentication** — any local process can query the corpus while it is up. Stop
it when you are not using it.

## Configuration

`data/config.json` is written by `pnpm bootstrap` and re-read on every run, so
editing it by hand is the normal way to change behaviour. `data/config.example.json`
is the annotated copy, and the types live in `packages/shared/src/paths.ts`.

Four blocks matter:

**`identity`** — your name, work email, and your organisation's email domain.
This is the one block with no working default: `getIdentity()` throws rather
than guessing, because every "is this person a colleague or an outsider?"
decision in the pipeline hangs off the domain, and a silently empty one would
classify your whole company as external. Leave `domain` blank to derive it from
the email.

**`timezone`** — the single IANA zone every agent normalises to on ingest.
Changing it later means re-exporting the corpus, not just editing the value,
because `mention_date`, `daily_activity.date` and the frontmatter `date` were
all written in the old zone. An ordinary re-sync will not do it — see
"Upgrading does not relabel what you already synced" in the README.

Day boundaries are local days, not UTC instants, so the 30-day activity window
compares against a bare `YYYY-MM-DD`. `getDocumentsSince` trims its argument to
those ten characters and compares the `doc_date` column against the prefix
as-is. Wrapping the column in `substr()` instead gives the same answer and
costs `idx_documents_doc_date`, which turns the rebuild into a full scan of
`documents` on every post-sync.

**`retentionYears` / `retentionYearsBySource` / `retentionExemptSources`** —
enforced at ingest, not by deletion afterwards. Agents clamp their cursor floor
to the horizon, so out-of-window content is never fetched. Reaching further back
is a config change plus a re-sync, not a search problem.

**`privacy`** — who the access-request report is allowed to suggest you email,
and whether other people's personal calendars get synced. `executiveTitlePattern`
is the knob to change if your directory spells job titles differently from the
default; an empty string turns the inference off entirely and leaves the
`executive` flag to the people graph.

**`drive.includeMimeTypes`** is an allowlist, deliberately. Blocklisting cannot
keep up: one shared drive holding uploaded software archives produced 15,971
octet-stream blobs, 10,274 Windows executables and 1,110 fonts, none of which
carry searchable meaning.

## Entity registry

`data/entities.json` holds the clients and initiatives you care about, and
`data/people-graph.json` holds colleagues. Both are data, not source, so adding a
project never means editing TypeScript.

Both are also **injection-persistence targets**: whoever can write to one gets a
standing instruction that re-applies to every future session. A query session
cannot **write** to them — but it keeps `Read`, `Read` takes an absolute path,
and the working directory is not a sandbox, so it can certainly read them. What
makes an injected instruction inert is not that it cannot be reached: it is that
nothing left in the profile can act on it or send it anywhere. `docs/RESTORE.md`
describes the opt-in for tracking them in git so `git diff` makes tampering
visible.

An empty registry is valid. It turns off query expansion and workstream tagging,
which is the correct behaviour on a fresh install where nothing is known yet.

## Adding a source

1. Implement a class extending `SyncAgent` with an async generator yielding
   `RawDocument` plus a cursor.
2. Add the source name to `SOURCE_TYPES` in `packages/shared/src/types.ts`.
3. Register it in the CLI dispatch in `apps/workers/src/index.ts`.

The base class handles batching, retry with backoff, sanitising, redaction,
export, hashing and cursor commit. If you find yourself reimplementing any of
those, you are working against it.
