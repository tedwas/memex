---
name: sync
description: Refresh the memex corpus from Google Workspace — every source (Drive, Gmail, Chat, Calendar and your own notes), then re-index, embed, and rebuild the entity graph. Use when search results look stale or after a long gap.
---

# Sync the knowledge base

Run these from the project root. This needs Bash, so it must run in a **sync
session**, not the locked-down query session that reads results.

```bash
pnpm sync:all
pnpm sync status
```

`sync:all` runs every source in parallel, then re-indexes, embeds and
rebuilds the entity graph.

## Refresh everything, not just the "frequent" sources

It is tempting to refresh only Drive and Calendar on the theory that they change
most. Measured against a real corpus that is backwards: Gmail and Chat accrue
the most new documents per day, and they are also the two sources whose content
is most time-sensitive. Run them all.

## Reading the result

`pnpm sync status` cross-checks the SQLite document count against QMD's indexed
count. **They must match.** A mismatch is the failure mode where sync reports
success and every subsequent search silently returns nothing — which looks
identical to a corpus that simply has nothing to say.

If they disagree, re-run the index step on its own:

```bash
pnpm sync qmd-update
```

## When one source fails

Sources are independent, and a failure in one does not invalidate the others.
Most keep their own cursor, so re-running picks up where it stopped rather than
starting over. Two do not: `notes` has no cursor and re-reads `data/notes/`
every run, and Drive's very first backfill pages `files.list` with nothing it
can store, so an interrupted first sync restarts that walk:

```bash
pnpm sync gmail
```

## Costs

A full re-sync after a long gap is hours, dominated by Drive. An incremental
sync after a day or two is minutes. Embedding is CPU-bound and runs locally; the
first run of all downloads roughly 1GB of models.
