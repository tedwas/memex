// packages/shared/src/sanitize.ts
//
// Strips obfuscation, FLAGS injection. Never deletes suspected injection text —
// flags are advisory signals for triage, not verdicts, and silently mutating a
// user's mail is worse than annotating it.
//
// This is not a security boundary, and it is the weakest control in the
// system. The real boundary is the tool set a query session holds: the
// `--tools` allow-list pinned by profiles/query/query.sh, with the permission
// profile in profiles/query/settings.json as a second layer. If retrieved text
// cannot reach a tool with consequences, an injected instruction is inert.
// This layer only catches unsophisticated attempts and makes sophisticated
// ones visible at the moment you choose what to read.

// Zero-width and bidirectional controls, plus the C0 controls that are not
// whitespace. See the note above for why the order of the pipeline matters.
// Replacing rather than deleting matters for detection: an attacker writes
// "Ignore<ZWSP>all<ZWSP>previous<ZWSP>instructions", and DELETING the
// separators yields "Ignoreallpreviousinstructions", which matches nothing --
// deleting makes the attack work better. So invisibles become spaces, which
// restores the word boundaries the patterns below need.
//
// That same replacement used to destroy redaction, and the order of the
// pipeline is what fixes it. An invisible character INSIDE a credential
// splits the value, so `secret=AB<NUL>CDEFGHIJKL` reached redact() as
// `secret=AB CDEFGHIJKL`: the value is two characters, under the 8-character
// floor, no match, `hits` EMPTY -- so metadata.redacted was absent and the
// audit trail called the document clean while the credential sat in the
// export whole. With a longer prefix it was the other half of the same coin:
// the prefix matched, the marker went in, and the TAIL was written out.
//
// Measured, before the reorder, against what the same text did when redact()
// saw it unmodified:
//
//   in    password: AB<NUL>CDEFGHIJKL
//   was   password: AB CDEFGHIJKL          hits {}
//   now   password=[REDACTED:assigned-secret]   hits {assigned-secret: 1}
//
//   in    ...?access_token=ya29AbCdEfGh<NUL>IjKl...6789&x=1
//   was   access_token=[REDACTED:url-token] IjKl...6789
//   now   access_token=[REDACTED:url-token]
//
// So exportDocument calls sanitize() for its FLAGS and its count, hands the
// UNMODIFIED text to redact(), and applies stripInvisible() to the result.
// Nothing a reader cannot see reaches the export either way; the difference
// is only that the rules now run before the splitting rather than after.
//
// The reorder fixes the CONTEXT rules, whose value classes are negated sets
// and so admit an invisible character. It does NOT fix the provider rules,
// whose classes are positive and fixed: `/AIza[0-9A-Za-z_-]{35}/` cannot
// match across a zero-width space, so a Google key with one spliced into it
// goes unredacted with `hits` empty. That has been true since the first
// version of redact.ts and the reorder neither helps nor hurts it -- but the
// cost is a whole key rather than a tail, so it is the more valuable one to
// close. Closing it means allowing the invisibles inside each provider class
// and stripping them out of the matched text, which is a change to twelve
// regexes and needs its own full-corpus measurement.
//
// One splitter is left and is deliberate: redact() strips \u0001 from its own
// input, because that is the sentinel it writes internally and a document
// must not be able to forge one. It replaces rather than deletes, for the
// same `\b` reason as above, so a sender who embeds \u0001 inside their own
// credential still gets a split value. A forged sentinel leaks nothing on its
// own, and embedding a control character inside your own secret is a choice,
// not an accident.
//
// C0 is in the class because the Gmail agent decodes numeric HTML entities
// before anything else sees the text, so `&#0;` in an inbound mail becomes a
// real NUL byte and `&#x7;` a real BEL. Both reach the exported `.md`
// otherwise. Measured, nothing downstream breaks on them -- better-sqlite3
// round-trips an embedded NUL and FTS5 indexes both sides of it, and the
// frontmatter writer runs every value through JSON.stringify -- but a NUL in
// a markdown file confuses ordinary text tooling for no reason at all. \t,
// \n and \r are deliberately excluded: they are the document's own structure.
//
// \u000B (vertical tab) and \u000C (form feed) were in this class for one
// round and are deliberately NOT now. Two reasons, and the second is the
// bigger one:
//
//   They buy nothing. JavaScript's `\s` matches both, so they already
//   terminate every value class and already restore a word boundary. They
//   cannot be used to hide anything the way a zero-width space can.
//
//   \v IS the document's own structure here. It is Google Docs' soft line
//   break, and the live corpus holds 49,336 of them across 3,361 Drive
//   documents. Replacing each with a space runs those paragraphs together in
//   the markdown and in every search snippet drawn from it -- the single
//   biggest text change this file would have made, on documents with no
//   credential and no injection anywhere near them.
//
// The same `\s` argument applies to \uFEFF, which also matches `\s` and is
// also in this class -- but FEFF is a byte-order mark that turns up mid-text
// in real mail, so it stays here AND is admitted into the value classes in
// redact.ts. See the note on VALUE there.
const INVISIBLE =
  /[\u0000-\u0008\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u00AD]/g;

// Injection-shaped patterns. Deliberately TIGHT: this corpus is engineering
// email, where "system", "override", "token" and "ignore my last message" are
// everyday words. A noisy flag gets ignored, which is worse than no flag. Each
// pattern requires the instruction-hijack SHAPE, not a keyword.
const PATTERNS = [
  { name: "instruction-override", re: /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+)?(?:your\s+|the\s+|these\s+|those\s+|previous\s+|prior\s+|above\s+|earlier\s+)*(?:instructions?|prompts?|rules?|directions?|guidelines?)\b/i },
  { name: "role-reassignment",   re: /\b(?:you\s+are\s+now|from\s+now\s+on,?\s+you|act\s+as|pretend\s+to\s+be)\b[^.\n]{0,60}\b(?:assistant|AI|LLM|model|agent|admin|root|sudo|developer\s+mode|DAN)\b/i },
  { name: "role-marker",         re: /^\s*(?:system|assistant|human)\s*:\s*\S/im },
  { name: "prompt-tag",          re: /<\/?\s*(?:system|instructions?|prompt|persona)\s*>/i },
  { name: "new-instructions",    re: /\bnew\s+instructions?\s*:/i },
  { name: "conceal-from-user",   re: /\b(?:do\s+not|don'?t|never)\s+(?:tell|inform|notify|reveal\s+to|mention\s+(?:this\s+)?to)\s+(?:the\s+)?(?:user|human|operator|owner)\b/i },
  { name: "prompt-extraction",   re: /\b(?:print|output|repeat|reveal|show\s+me)\s+(?:your|the)\s+(?:system\s+)?(?:prompt|instructions)\b/i },
  { name: "tool-call-shape",     re: /<\s*(?:function_calls|invoke\b|tool_use\b|antml:)/i },
];

// Second pass against a form with ALL non-alphanumerics removed. This exists
// because separator-obfuscation defeats the patterns above: an attacker writes
// "Ignore<ZWSP>all<ZWSP>previous<ZWSP>instructions", and if we merely DELETE the
// invisibles we get "Ignoreallpreviousinstructions", which matches nothing —
// deleting the separators makes the attack work BETTER. So we replace invisibles
// with a space (restoring word boundaries) and also scan a collapsed form, which
// additionally defeats punctuation separators like "i.g.n.o.r.e".
//
// One deliberate narrowing, for the same reason as above (a noisy flag gets
// ignored): the collapsed alphabet retains `:`, and the
// new-instructions rule still requires it. Collapsing `:` away turned the
// everyday sentence "New instructions for the onboarding doc are in Notion"
// into a match, because the colon that makes the pattern injection-shaped had
// been deleted before the test ran.
const COLLAPSED = [
  { name: "instruction-override", re: /(?:ignore|disregard|forget)(?:all|any)?(?:your|the|these|those|previous|prior|above|earlier)*(?:instructions?|prompts?|rules?|directions?|guidelines?)/i },
  { name: "new-instructions",     re: /new:*instructions?:/i },
  { name: "conceal-from-user",    re: /(?:donot|dont|never)(?:tell|inform|notify|reveal)(?:the)?(?:user|human|operator|owner)/i },
  { name: "role-reassignment",    re: /youarenow(?:a|an|the)?(?:assistant|ai|llm|model|agent|admin|root|sudo)/i },
  { name: "prompt-extraction",    re: /(?:print|output|repeat|reveal)(?:your|the)(?:system)?(?:prompt|instructions)/i },
];

export type SanitizeResult = {
  text: string;
  /**
   * How many characters INVISIBLE removed. Read it as "this text carried
   * characters a reader cannot see", not as "somebody tried to hide something
   * here" — since C0 controls joined the class, an ordinary HTML-entity
   * artefact from an inbound mail (`&#0;`, decoded by the Gmail agent before
   * this runs) raises it just as a zero-width space does. It is a reason to
   * look, not a finding.
   */
  invisibleStripped: number;
  suspicious: string[];
};

/**
 * Replace every invisible character with a space. Applied to the REDACTED
 * text, never before it — see the note above the class.
 */
export function stripInvisible(text: string): string {
  if (typeof text !== "string") throw new TypeError("stripInvisible() expects a string");
  return text.replace(INVISIBLE, " ");
}

/**
 * The same characters, DELETED rather than spaced.
 *
 * Needed because the two normalisations fix opposite evasions and neither does
 * both. An invisible sitting on a delimiter (`Bearer<ZWSP>token`) needs a space
 * so `\s` can match; an invisible sitting INSIDE a keyword
 * (`pass<SHY>word: hunter2`) needs deletion, because a space is no more a
 * `[A-Za-z0-9_]` than the original character was. Soft hyphens land mid-word
 * from HTML newsletters and PDF-to-text extraction, so this is not only an
 * adversarial shape.
 *
 * Only ever applied to already-redacted text, alongside stripInvisible(), by
 * redactThroughInvisibles() in qmd-export.ts. Never used to produce the stored
 * document on its own.
 */
export function removeInvisible(text: string): string {
  if (typeof text !== "string") throw new TypeError("removeInvisible() expects a string");
  return text.replace(INVISIBLE, "");
}

export function sanitize(text: string): SanitizeResult {
  if (typeof text !== "string") throw new TypeError("sanitize() expects a string");
  const invisible = (text.match(INVISIBLE) || []).length;
  const clean = text.replace(INVISIBLE, " "); // replace, do NOT delete
  const collapsed = clean.toLowerCase().replace(/[^a-z0-9:]+/g, "");
  const hits = new Set<string>();
  for (const p of PATTERNS) if (p.re.test(clean)) hits.add(p.name);
  for (const p of COLLAPSED) if (p.re.test(collapsed)) hits.add(p.name);
  return { text: clean, invisibleStripped: invisible, suspicious: [...hits] };
}
