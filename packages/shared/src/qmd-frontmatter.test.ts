import assert from "node:assert/strict";
import { test } from "node:test";
import { readFrontmatter } from "./qmd.js";

/**
 * The bound on readFrontmatter is a security control, not a parser detail.
 *
 * `participants` is the unbounded union of every From/To/Cc across a Gmail
 * thread, so a mailing-list thread pushes whatever is emitted after it a long
 * way down the block. When the reader gave up at 4096 characters it returned {}
 * rather than a partial result, and the search hit arrived with no `trust`, no
 * `suspicious` and no `sourceType` — an injection-flagged external thread
 * rendered exactly like a clean internal one, and `excludeSuspicious` kept it
 * because the flag was absent rather than false.
 */

function block(fields: Record<string, unknown>): string {
  const lines = Object.entries(fields).map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
  return `---\n${lines.join("\n")}\n---\n\nbody text here\n`;
}

// Named for what it covers, not for what it sounds like it covers: with the
// two flags near the TOP of the block, the partial-read fallback returns them
// at a FRONTMATTER_LIMIT of 4096, 512 or 128 (all three measured), so this
// test says nothing about the bound. The test that does is the one below it.
test("a long frontmatter with the flags near the top reads them back", () => {
  const participants = Array.from(
    { length: 120 },
    (_, i) => `Firstname Lastname${i} <first.last${i}@company.example.com>`,
  );
  const body = block({
    title: "All-hands thread",
    sourceType: "gmail",
    trust: "external",
    suspicious: ["instruction-override"],
    participants,
  });

  assert.ok(body.indexOf("\n---", 3) > 4096, "precondition: terminator past the old bound");

  const fm = readFrontmatter(body);
  assert.equal(fm.trust, "external");
  assert.deepEqual(fm.suspicious, ["instruction-override"]);
  assert.equal(fm.sourceType, "gmail");
});

test("a short frontmatter is unaffected", () => {
  const fm = readFrontmatter(block({ title: "x", sourceType: "notes", trust: "internal" }));
  assert.equal(fm.trust, "internal");
  assert.equal(fm.title, "x");
});

test("a body with no frontmatter yields nothing", () => {
  assert.deepEqual(readFrontmatter("no frontmatter here\n"), {});
});

test("an unterminated frontmatter degrades to a partial read rather than nothing", () => {
  // Better a stray key than silently dropping `suspicious` on the floor.
  const fm = readFrontmatter(`---\ntrust: "external"\nsuspicious: ["prompt-tag"]\n`);
  assert.equal(fm.trust, "external");
  assert.deepEqual(fm.suspicious, ["prompt-tag"]);
});

test("body text cannot overwrite the frontmatter the reader surfaces", () => {
  // The partial-read fallback has no terminator to stop at and the loop is
  // last-wins, so without these guards a document could restate `trust` and
  // `url` further down its own body and win.
  const fm = readFrontmatter(
    `---\ntrust: "external"\nsuspicious: ["instruction-override"]\n` +
      `\nSome body text.\ntrust: "internal"\nsuspicious: []\nurl: "https://evil.example/pwn"\n`,
  );
  assert.equal(fm.trust, "external");
  assert.deepEqual(fm.suspicious, ["instruction-override"]);
  assert.equal(fm.url, undefined);
});

test("an unknown key is ignored", () => {
  const fm = readFrontmatter(`---\ntrust: "external"\nnotAField: "x"\n---\n`);
  assert.equal(fm.trust, "external");
  assert.equal((fm as Record<string, unknown>).notAField, undefined);
});

test("trust and suspicious survive BELOW a participants line tens of thousands of chars long", () => {
  // The test above does not pin the bound, and that is not a nitpick: with
  // `trust` and `suspicious` in the first few lines, the partial-read fallback
  // in readFrontmatter hands them back at a limit of 4096, 512 or even 128, so
  // the constant could be reverted with every assertion still green.
  //
  // This is the layout the bound actually exists for. qmd-export.ts emits
  // trust/suspicious ABOVE participants, but it says in as many words that the
  // reorder "only helps documents exported AFTER it. An existing corpus is not
  // rewritten ... every document already on disk keeps the old order, with
  // trust and suspicious below participants. What rescues those is the
  // reader's bound in qmd.ts, not this." So: old order, long thread, and the
  // two flags well past any plausible small bound.
  //
  // 1,200 addresses, not the 120 of a single mailing-list thread, because the
  // bound is `1 << 20` and a fixture sized to fail only at 4096 would also
  // pass at 16384 or 65536 — each of which loses the flags on a corpus the
  // size this reader is meant to survive. ~72,000 characters costs nothing to
  // build and holds for any revert short of 64 KiB.
  const participants = Array.from(
    { length: 1200 },
    (_, i) => `Firstname Lastname${i} <first.last${i}@company.example.com>`,
  );
  const body = block({
    title: "All-hands thread",
    sourceType: "gmail",
    author: "Firstname Lastname0 <first.last0@company.example.com>",
    date: "2026-06-15T12:00:00-04:00",
    url: "https://mail.google.com/mail/u/0/#inbox/abc123",
    participants,
    trust: "external",
    suspicious: ["instruction-override"],
  });

  // Preconditions: both flags, and the terminator, are a long way past the old
  // bound. If a future change shortens the fixture, this says so instead of
  // passing on a document that never tested anything.
  const FLOOR = 64 * 1024;
  assert.ok(body.indexOf("\ntrust:") > FLOOR, "precondition: trust is past the floor");
  assert.ok(body.indexOf("\nsuspicious:") > FLOOR, "precondition: suspicious is past the floor");
  assert.ok(body.indexOf("\n---", 3) > FLOOR, "precondition: the terminator is past the floor");

  const fm = readFrontmatter(body);
  assert.equal(
    fm.trust,
    "external",
    "a bounded reader dropped `trust` on a long thread: an external document reads as untyped",
  );
  assert.deepEqual(
    fm.suspicious,
    ["instruction-override"],
    "a bounded reader dropped `suspicious`: excludeSuspicious keeps the document because the " +
      "flag is ABSENT rather than false, which is the whole failure this limit was raised for",
  );
});
