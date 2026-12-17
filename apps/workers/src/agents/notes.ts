import { NOTES_DIR, getIdentity, tighten, type SourceType } from "@memex/shared/server";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { SyncAgent, type RawDocument, type SyncOptions } from "./base.js";

/**
 * Hand-written notes: the things that were never in Drive, Gmail, Chat or
 * Calendar because they only ever existed in someone's head or a notebook.
 *
 * An unrecorded hallway conversation, the reasoning behind a decision that was
 * only ever spoken, a hunch worth revisiting — none of it is reachable by any
 * amount of syncing, and it is often the highest-value context in the corpus
 * because it is the part nobody else wrote down.
 *
 * Deliberately local: notes never make a network round-trip, so writing one
 * costs nothing and nothing is uploaded. They are also retention-exempt —
 * everything else can be re-fetched from Google if it is lost; these cannot.
 *
 * Optional YAML frontmatter overrides the defaults:
 *
 *     ---
 *     title: Why we dropped the single-tenant approach
 *     date: 2026-07-20
 *     workstreams: [billing-replatform]
 *     people: [Ada Okafor, Sam Whitfield]
 *     ---
 *
 *     Notes body here...
 *
 * With no frontmatter, the filename becomes the title and mtime the date, so
 * the lowest-effort path — drop a .md file in data/notes/ — still works.
 */

export class NotesAgent extends SyncAgent {
  readonly sourceType: SourceType = "notes";

  protected cursorFromSince(_since: string): string {
    return "";
  }

  protected override finalCursor(_lastSeen: string | null): string | null {
    // The content hash already handles change detection, and the whole folder
    // is cheap to re-read. A cursor would only add a way to miss an edit.
    return null;
  }

  protected async *fetchDocuments(
    _cursor: string | null,
    opts: SyncOptions,
  ): AsyncGenerator<RawDocument> {
    if (!existsSync(NOTES_DIR)) {
      // 0700, same as writeQuickNote. Whichever of the two gets here first
      // decides the mode for good, because mkdirSync only applies `mode` on
      // creation -- so they have to agree. Without it the umask wins (0755
      // on a stock macOS) and every local account can list "when this person
      // writes things down". setup.ts tightens PROJECT_ROOT, which contains
      // this, but only if the wizard was run; a sync on a hand-made checkout
      // reaches here with nothing in front of it.
      mkdirSync(NOTES_DIR, { recursive: true, mode: 0o700 });
      console.log(`[notes] created ${NOTES_DIR} — drop .md files there`);
      return;
    }
    // An existing directory keeps whatever mode it was made with, including
    // 0755 from a clone that predates the line above.
    tighten(NOTES_DIR, 0o700);

    const files = walk(NOTES_DIR);
    if (files.length === 0) {
      console.log(`[notes] no notes yet. Write one: pnpm sync note "your thought"`);
      return;
    }

    let emitted = 0;
    for (const file of files) {
      const raw = readFileSync(file, "utf8");
      const { meta, body } = splitFrontmatter(raw);
      const rel = relative(NOTES_DIR, file);

      yield {
        sourceId: rel,
        title: meta.title ?? rel.replace(/\.md$/, "").replace(/[-_/]/g, " "),
        content: body.trim().length > 0 ? body : raw,
        author: getIdentity().name || null,
        url: `file://${file}`,
        date: noteDate(meta.date) ?? statSync(file).mtime,
        // Authored by the user, so not adversary-writable — but it still goes
        // through sanitize/redact in the export path, which is the right call:
        // notes often contain pasted material from elsewhere.
        trust: "internal",
        ...(meta.people?.length ? { participants: meta.people } : {}),
        cursor: null,
      };

      emitted++;
      if (opts.limit && emitted >= opts.limit) return;
    }
    console.log(`[notes] ${emitted} notes`);
  }
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.name.endsWith(".md")) out.push(full);
  }
  return out.sort();
}

type NoteMeta = { title?: string; date?: string; workstreams?: string[]; people?: string[] };

/**
 * A bare `date: 2026-07-26` means that day in your configured timezone, not UTC.
 *
 * ECMA-262 parses a date-only string as UTC midnight, so handing it straight
 * to toZone() shifts it backwards by the zone offset and files the note under
 * the PREVIOUS day: 2026-07-26 became 2026-07-25T20:00:00-04:00. Nothing
 * errors, the note is indexed, and only a date-scoped search or a
 * daily_activity row shows it sitting on the wrong date.
 *
 * Appending a time makes the same string parse as local instead, which is
 * what the author meant. Datetimes that already carry a time or an offset are
 * left alone — they are unambiguous, and rewriting them would introduce the
 * bug this exists to remove.
 */
function noteDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) ? `${value.trim()}T00:00:00` : value;
}

/** Small frontmatter reader — scalars and `[a, b]` lists, which is all notes need. */
function splitFrontmatter(raw: string): { meta: NoteMeta; body: string } {
  if (!raw.startsWith("---")) return { meta: {}, body: raw };
  const end = raw.indexOf("\n---", 3);
  if (end === -1) return { meta: {}, body: raw };

  const meta: NoteMeta = {};
  for (const line of raw.slice(3, end).split("\n")) {
    const match = /^([A-Za-z][A-Za-z0-9_]*):\s*(.+)$/.exec(line.trim());
    if (!match) continue;
    const [, key, value] = match as unknown as [string, string, string];
    const listed = /^\[(.*)\]$/.exec(value.trim());
    if (listed) {
      (meta as Record<string, unknown>)[key] = listed[1]!
        .split(",")
        .map((v) => v.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    } else {
      (meta as Record<string, unknown>)[key] = value.trim().replace(/^["']|["']$/g, "");
    }
  }
  return { meta, body: raw.slice(end + 4) };
}
