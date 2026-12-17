import { NOTES_DIR, tighten, toZone, toZonedDate } from "@memex/shared/server";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Capture a thought without opening an editor.
 *
 * Appends to one file per day rather than creating a file per note: the unit
 * people actually recall is "that thing from Tuesday", and a day's notes read
 * better together than as scattered fragments. Re-running the notes agent
 * re-indexes the whole day, so appending costs nothing.
 */
export function writeQuickNote(text: string): string {
  // 0700: the comment below calls this the backstop for the note files, and
  // it was not one -- without a mode, mkdirSync uses the umask (0755 on a
  // stock macOS). Note filenames are dates, but the directory listing is still
  // "when this person writes things down".
  mkdirSync(NOTES_DIR, { recursive: true, mode: 0o700 });
  // mkdirSync applies `mode` on CREATION only, so a directory that already
  // exists keeps whatever it was made with -- 0755 on a clone that predates
  // this line. Notes are the one source that is never re-fetchable and the
  // one thing here nobody else wrote down.
  tighten(NOTES_DIR, 0o700);
  const today = toZonedDate(new Date());
  const path = join(NOTES_DIR, `${today}.md`);
  const stamp = toZone(new Date()).slice(11, 16);

  if (!existsSync(path)) {
    writeFileSync(
      path,
      `---\ntitle: Notes — ${today}\ndate: ${today}\n---\n\n`,
      { mode: 0o600 },
    );
  }
  // chmod as well as `mode`, which applies on CREATE only. These are the one
  // source that cannot be re-fetched from Google, and a note file first
  // written by an older version at 0644 would keep that mode for ever.
  //
  // `tighten`, not a bare chmodSync with an empty catch: that pattern is
  // what made a chmod that failed look exactly like one that worked. The
  // 0700 directory is still the backstop, but on the one non-re-fetchable
  // source a silent failure is not something to find out about later.
  tighten(path, 0o600);
  appendFileSync(path, `- **${stamp}** ${text.trim()}\n`);
  return path;
}
