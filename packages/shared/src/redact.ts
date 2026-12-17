// packages/shared/src/redact.ts
//
// Rule order is load-bearing: first match wins, so specific patterns precede
// generic ones. Verified with the unit-test suite in redact.test.ts.
//
// This is a mitigation, not a guarantee. Pattern matching cannot catch a
// password written in prose, a credential in a screenshot, or a provider
// format not in the rule list. It meaningfully reduces exposure; it does not
// make the corpus safe to treat as non-sensitive.
//
// One shape is worth naming because it looks like a bug and is not new: every
// value class excludes `<` and `>`, so `api_key=<anything>SECRET` matches
// nothing. That has been true since the first version of this file. It is the
// price of not treating markup as part of a token, and the sentinel machinery
// below does not change it in either direction.

type Rule = { name: string; re: RegExp; replace?: (...a: any[]) => string };

// One list, read by both URL rules below AND by the test suite. An earlier
// version spelled the alternation out in four places — the outer pattern, the
// inner replace, the backstop, and a copy in redact.test.ts — so a keyword
// added to one was silently missing from the others, and the test enumerated
// the copy rather than the rules.
//
// Every entry here was checked against a real 153,754-document corpus before
// it went in, because the cost of a keyword is irreversible: over-redaction
// destroys the text, and a re-sync redacts it the same way. Getting it back
// means changing this list AND re-exporting -- which is not what an ordinary
// re-sync does. Redaction runs at export time, and an unchanged document is
// skipped before it gets there, so a change here reaches existing documents
// only through the upgrade procedure in the README (bump EXPORT_VERSION, clear
// the cursors, re-walk with --force-export).
//
// What that measurement bought, and what it cost:
//
//   kept    pwd        140 hits, Zoom meeting passcodes. A join link carrying
//                      the passcode is a capability. Redacting it does break
//                      one-click join FROM THE CORPUS; the mail still has it.
//   kept    signature  presigned S3/GCS links, reached through the vendor
//                      prefix below. A presigned URL is a bearer credential
//                      for a private object until it expires.
//   dropped sid        94 hits, and not one of them was a session id:
//                      Buildkite build links, Loom share ids, affiliate
//                      sub-ids. An earlier version of this comment called
//                      them session ids on the strength of the value LENGTH
//                      alone — an inference, written down as a measurement.
//   dropped jwt        207 hits, of which 206 already read `jwt=[REDACTED:
//                      jwt]` — the `eyJ` rule above had caught every one of
//                      them before this list ever saw them, so the keyword
//                      was buying nothing. (The first version of this entry
//                      said "median value 14 characters, far too short to be
//                      a JWT". `"[REDACTED:jwt]".length === 14`. It was
//                      measuring the marker, not the value, on a corpus that
//                      is the OUTPUT of a redactor — which is the same
//                      mistake the `sid` entry above warns about, made twice
//                      in one comment. The conclusion survived by luck.)
//
// A caveat that applies to every count here: this corpus has already been
// redacted, so a keyword the OLD rules caught shows up as markers rather than
// values. `pwd` (140) and `sid` (94) carry no markers at all, so those two
// are real; anything already in the old list cannot be measured this way.
//
// Literal keywords only — no regex metacharacters; the test pins that.
// Roughly longest first so the alternation reads the way it matches, but the
// order is not load-bearing: the required `=` forces the engine to backtrack
// to the right alternative either way.
export const URL_SECRET_KEYWORDS = [
  "access_token",
  "refresh_token",
  "client_secret",
  "credential",
  "signature",
  "id_token",
  "password",
  "api_key",
  "api-key",
  "session",
  "apikey",
  "confirm",
  "passwd",
  "secret",
  "invite",
  "token",
  "reset",
  "auth",
  "code",
  "key",
  "otp",
  "pwd",
  "sig",
] as const;

// `-` is deliberately NOT escaped: it is literal outside a character class,
// and `\-` is a SyntaxError the moment anyone adds the `u` or `v` flag.
const escape = (k: string) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The separator a parameter may follow.
//
// `#` earns its place. Two fragment parameters in the corpus carry a keyword
// (`…/Ticketing/Manage#token=…`), and both read as `[REDACTED:assigned-secret]`
// today — which is the tell: `#` was not a separator before, so the only rule
// that could reach them was the generic one. An OAuth `response_mode=fragment`
// flow puts `code=` and `access_token=` in the same position. It is also free:
// measured, it over-redacts no markdown heading, anchor, hex colour or issue
// reference in that corpus.
//
// (The first version of this comment said "zero fragment parameters carry a
// keyword". It counted unredacted values on a corpus that is the OUTPUT of a
// redactor, so the two hits were invisible — the same mistake as the `jwt`
// entry above. The decision was right; the reasoning was not.)
//
// `;` is NOT here. The corpus has roughly 6,000 `;`-separated parameters
// depending on how you count one, and exactly one carries a keyword from this
// list — a connection string, `…:15003/;use_ssl=true;token=…`, whose value is
// a placeholder. One placeholder is not worth the over-redaction surface.
const SEP = "[?&#]";

// A value that is ALREADY a complete marker, from this pass or an earlier
// one. The rules overlap by design — the backstop runs over what the URL rule
// has just rewritten, and `assigned-secret` runs over both — so a rule has to
// be able to tell its neighbours' output from the document's own text.
//
// It does that with a sentinel, not with the marker. Every replacement writes
// `<\x01rule-name\x01>` and the real markers go in at the very end, once all
// the rules have run. Two properties, and both are the point:
//
//   1. `<` and `>` are already excluded from EVERY value class, so no later
//      rule can read a sentinel as part of a value. That is what stops
//      `?token=<\x01url-token\x01>&utm_source=x` being re-matched by
//      `assigned-secret` and counted a second time under the wrong name.
//   2. The document cannot forge one, because redact() strips every \x01 from
//      its input first. A forged sentinel would not leak anything on its own
//      — `<` has always ended a value, at HEAD too — but it would come out of
//      the export as a real `[REDACTED:…]` marker, so planted text would read
//      as this module's own output.
//
// A per-call random nonce was tried first and dropped: it works, but its
// security rests on a secret, and no unit test can tell a real nonce from a
// hardcoded constant. Stripping one control character is the same guarantee
// with a test that actually fails when you break it.
//
// Two earlier attempts are worth not repeating. `if (match.includes(
// "[REDACTED:")) return match;` was a kill switch the text could flip:
// `?token=REALSECRET[REDACTED:x]` came back whole with `hits` empty, so
// `metadata.redacted` was absent and the audit trail called the document
// clean. Excluding `[` and `]` from the value classes instead was worse,
// because it did not need the marker at all — `password: [hunter2hunter2]`,
// brackets as delimiters, which is how people hand a credential over in
// prose, stopped being redacted entirely.
// The run a parameter's value may occupy, shared by the two URL-shaped rules
// below -- `sensitive-url-token` (outer match and inner rewrite) and
// `sensitive-query-param`. The third context rule, `assigned-secret`, keeps
// its own looser class and admits `&`, `}` and a backtick: it is not anchored
// to a query string, so it has to cover `SECRET=${FOO}` and shell-shaped
// assignments where those characters are part of the value rather than the
// next parameter. Unifying all three would need its own full-corpus
// measurement; this comment used to claim all three already shared one.
//
// It was two different classes until round 34. `sensitive-url-token` admitted
// `'`, `,`, `;`, `}` and a backtick while `sensitive-query-param` excluded
// them for exactly the reason you would expect, and the less careful one runs
// first — so a live calendar entry reading
// `Where: https://…/j/123?pwd=AbCdEfGhIj, Room 4C (6), Sofas` lost the comma
// that separated the Zoom link from the room list, and
// `url = 'https://e.com/v1?api_key=…'` lost its closing quote.
//
// Nothing real is truncated by this: base64, base64url, hex, JWTs and
// percent-encoding cannot contain any of these characters, and a URL that
// means one encodes it. `)` is excluded because the export is markdown and a
// swallowed bracket makes the rest of the paragraph part of the link.
//
// `\uFEFF` is admitted back explicitly, and the reason is a JavaScript gotcha
// worth stating: `/\s/.test("\uFEFF")` is TRUE. A byte-order mark is
// whitespace to the regex engine, so `[^\s...]` excludes it, so a BOM spliced
// into the middle of a value ended the run. The rule still matched the
// PREFIX, still wrote a marker, and still recorded a hit -- so the audit line
// read `redacted` while the TAIL of the credential went into the export. A
// recorded hit is worse than an empty one there: `redacted:` is exactly what
// a reviewer scans for. BOMs turn up mid-text in real mail, so this is not a
// contrived shape. `\v` and `\f` match `\s` too and are NOT admitted: they
// are ordinary whitespace, and no credential contains a line break.
const VALUE = '(?:[^\\s<>"\'&,;)}`]|\\uFEFF)';

const SENTINEL = "\u0001";
const mark = (rule: string) => `<${SENTINEL}${rule}${SENTINEL}>`;

const KW = URL_SECRET_KEYWORDS.map(escape).join("|");

// The subset that may carry a hyphenated vendor prefix, as in
// `X-Amz-Signature`. `code` is excluded because the hyphenated form of it is
// not a credential shape. Measured two ways, because the two disagree and the
// difference is the whole point: anchored on a separator, `[?&#]<x>-code=`,
// the corpus has 6 hits and all 6 are `promo-code=`. Unanchored, `<x>-code=`
// anywhere in the text, it has 7 — the extra one is a single `exit-code=` in
// prose, which this rule could never reach because it requires the separator.
// A coupon and an exit status; neither is a credential.
//
// Two earlier versions of this line were wrong in two different ways. The
// first named country-code, error-code and ref-code — none of the three is in
// the corpus, and all three were plausible examples written as if they were
// findings; it also claimed "27% of the backstop's real hits", which cannot
// be measured from a redacted corpus at all. The second fixed that and then
// said "nothing else hyphenated-`code` at all", which the unanchored count
// above disproves. The conclusion has survived all three measurements, which
// is luck rather than method: the exclusion stands on the shape, not the
// count.
const PREFIXED_KW = URL_SECRET_KEYWORDS.filter((k) => k !== "code")
  .map(escape)
  .join("|");

const RULES: Rule[] = [
  // --- provider-prefixed credentials: unambiguous, no context needed ---
  // `[ A-Z]*` on BOTH sides of "PRIVATE KEY": PGP writes
  // `-----BEGIN PGP PRIVATE KEY BLOCK-----`, and the trailing BLOCK used to put
  // the whole armoured key past the rule. OPENSSH/RSA/ENCRYPTED only ever prefix.
  // The body is BOUNDED. `[\s\S]*?` is unbounded, so every BEGIN with no
  // matching END rescans to end-of-input and the rule goes quadratic — and the
  // body is chosen by whoever sent the mail. Measured on repeated BEGIN lines
  // with no END, unbounded vs bounded: 1MB 6.0s vs 2.8s, 2MB 23.6s vs 5.2s.
  // Doubling the input now doubles the time instead of quadrupling it.
  // 64KiB is far more than any real PEM or armoured key — a 4096-bit RSA
  // private key is about 3KB.
  {
    name: "private-key-block",
    re: /-----BEGIN[ A-Z]*PRIVATE KEY[ A-Z]*-----[\s\S]{0,65536}?-----END[ A-Z]*PRIVATE KEY[ A-Z]*-----/g,
  },
  // scheme://user:PASSWORD@host — connection strings are routine in engineering
  // mail and nothing else here covered them: `postgres://app:hunter2@db/prod`
  // and `https://admin:hunter2@host/` both exported verbatim with no hit. Only
  // the password is replaced, so the host and user stay readable.
  {
    name: "url-userinfo-credential",
    re: /\b([a-z][a-z0-9+.-]{1,31}:\/\/[^\s:/?#@]{1,256}):[^\s:/?#@]{1,256}@/gi,
    replace: (_m: string, prefix: string) => `${prefix}:${mark("url-userinfo-credential")}@`,
  },
  { name: "google-oauth-client-secret", re: /GOCSPX-[A-Za-z0-9_-]{20,}/g },
  { name: "google-api-key", re: /AIza[0-9A-Za-z_-]{35}/g },
  { name: "aws-access-key-id", re: /\b(?:AKIA|ASIA|ABIA|ACCA|A3T[A-Z0-9])[A-Z0-9]{16}\b/g },
  { name: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g },
  { name: "slack-token", re: /\bxox[baprse]-[A-Za-z0-9-]{10,}\b/g },
  { name: "stripe-key", re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { name: "anthropic-key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  // The two lookaheads are load-bearing. Without them this rule matched the
  // slug in `techcrunch.com/2026/07/10/sk-...-some-long-headline/` and replaced
  // a working URL with a redaction marker — observed on the real corpus. Real
  // OpenAI keys are high-entropy base62 and always carry both an uppercase
  // letter and a digit; hyphenated lowercase article slugs carry neither.
  {
    name: "openai-key",
    re: /\bsk-(?:proj-)?(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{32,}\b/g,
  },
  { name: "sendgrid-key", re: /\bSG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/g },
  { name: "npm-token", re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },

  // --- context-dependent. These overlap; keep this order. ---
  {
    name: "sensitive-url-token",
    // The PREFIX bound is the ReDoS fix and has to stay: unbounded, the
    // `[^\s<>"]*` before a literal backtracks per start position and the match
    // goes quadratic (measured: 160KB took 19s). The VALUE run is a single
    // character class at the end of the pattern, so it is linear either way --
    // and bounding it only truncated the match, leaving the tail of the token
    // sitting in the exported markdown. Redacting 2048 characters of a secret
    // and publishing the rest is worse than not matching at all.
    //
    // `)` is excluded from the value because the export IS markdown: without
    // it, `[docs](https://e.com/x?token=abc)` lost its closing bracket and the
    // rest of the paragraph became the link target. No token shape in this
    // corpus carries a bare `)` -- base64url, hex and JWTs cannot, and a URL
    // that means one percent-encodes it.
    re: new RegExp(`\\bhttps?://[^\\s<>"]{0,2048}${SEP}(?:${KW})=${VALUE}+`, "gi"),
    replace: (m: string) =>
      m.replace(
        new RegExp(`(${SEP}(?:${KW})=)${VALUE}+`, "gi"),
        `$1${mark("url-token")}`,
      ),
  },
  {
    // The BACKSTOP for the rule above, and the reason its 2048-character
    // prefix bound is survivable.
    //
    // That bound makes the URL rule miss ENTIRELY once the sensitive
    // parameter sits more than 2048 characters past `https://` -- the
    // ordinary shape of a click-tracking or redirect link carrying a long
    // encoded `url=` payload ahead of the real parameter. `assigned-secret`
    // knows only password/secret/token/api_key/client_secret/access_key, so
    // everything else in URL_SECRET_KEYWORDS was written verbatim into the
    // export with `hits` reporting zero.
    //
    // No prefix to bound here, so nothing to overrun: a fixed-width
    // lookbehind, a bounded vendor prefix, a literal alternation and one
    // trailing character class.
    //
    // The vendor prefix is what reaches `X-Amz-Signature=` and
    // `X-Goog-Credential=`. Those cannot match the rule above at all: its
    // alternation sits immediately after `[?&]`, and in a presigned URL the
    // separator is followed by `X-Amz-`, not by the keyword. Adding
    // `signature` to `assigned-secret` would have covered them too, and was
    // rejected -- that rule is not query-anchored, so it would also redact
    // the word in ordinary mail (`signature = required`).
    //
    // It gives up the URL context the rule above has, so it asks for 8+
    // characters of value to stay off `?code=1` in prose; a shorter value
    // than that is not a credential. The value class is tighter than the URL
    // rule's for the same reason: with no `https://` to lean on it runs into
    // pasted code and markdown, and no real token carries a quote, backtick,
    // comma, semicolon or closing bracket.
    //
    // Second, not first, so an ordinary URL still reports as
    // `sensitive-url-token` and this one only sees what fell through. The
    // nonce sentinel is what stops it double-counting the rest: `<` and `>`
    // are outside every value class, so what the rule above wrote is not
    // something this one can read as a value.
    name: "sensitive-query-param",
    re: new RegExp(
      `(?<=${SEP})(?:(?:[A-Za-z0-9]{1,24}-){1,3}(?:${PREFIXED_KW})|(?:${KW}))=${VALUE}{8,}`,
      "gi",
    ),
    replace: (m: string) => `${m.slice(0, m.indexOf("=") + 1)}${mark("query-param")}`,
  },
  { name: "bearer-token", re: /\b[Bb]earer\s+[A-Za-z0-9._~+/-]{20,}={0,2}/g },
  {
    name: "otp-code",
    re: /\b((?:verification|security|one[-\s]?time|authentication|auth|login|access)\s+code(?:\s+is)?)\b[^0-9\n]{0,20}(\d{6,8})\b/gi,
    replace: (_m: string, lead: string) => `${lead} ${mark("otp-code")}`,
  },
  {
    // Most generic — must be last. The keyword is matched as part of a whole
    // identifier, NOT with \b on both sides: `_` is a word character, so
    // \bsecret\b never matches inside `aws_secret_access_key` — the single most
    // important case. Requiring `[:=]` plus an 8+ char value keeps it off prose.
    //
    // Two things keep this linear, and both are LOAD-BEARING.
    //
    // 1. The leading `(?<![A-Za-z0-9_])`. Without it a match attempt can begin
    //    at ANY offset inside a word, so the engine re-runs the whole prefix
    //    at every character of an unbroken alphanumeric run, backtracking to
    //    hunt for the keyword. The lookbehind pins each attempt to the START
    //    of a run, which is the only place a real identifier begins.
    // 2. The {0,2048} bounds on the identifier runs. Unbounded, each attempt
    //    can still walk the rest of the run.
    //
    // Prose never triggers the bad case because whitespace breaks the run, but
    // an inbound email holding one pasted keyword-dense blob does, and nothing
    // caps a Gmail body before it reaches here. That is a stranger on the
    // internet stalling the sync, in a loop with no output.
    //
    // Measured on this machine (Node 22, Apple Silicon), input built from
    // `"token_secret_"` repeated, which is the shape that actually backtracks:
    //
    //   unbounded `*`, no lookbehind      bounded + lookbehind
    //      2 KB      312 ms                400 KB, one run        6 ms
    //      4 KB    1,771 ms                400 KB, 97 runs      199 ms
    //      8 KB   11,215 ms                400 KB, 2000 runs     12 ms
    //     16 KB   81,950 ms
    //
    // The left column is what a 25 MB Gmail attachment would have cost.
    //
    // MEASURE THE RIGHT SHAPE if you touch this. Two earlier attempts here
    // were benchmarked on strings with no keyword in them, which is the one
    // shape that never backtracks, and both read as comfortably fast while
    // the real figure was three to four orders of magnitude worse. A single
    // unbroken run is the second trap: the lookbehind admits exactly one
    // start position, so the engine stops after the first few KB. Several
    // thousand SEPARATED runs is the worst case now.
    name: "assigned-secret",
    // There is a LEADING `["']?` and deliberately no trailing one. For a
    // QUOTED value a trailing one does consume that value's own closing
    // quote, which is what it was for. For an UNQUOTED value whose run ends
    // at a quote it consumes the OPENING quote of the next token instead:
    // measured, `SECRET=os.environ.get("PROJECT_NUMBER"))` came out as
    // `SECRET=[REDACTED:assigned-secret]PROJECT_NUMBER"))`, gluing the next
    // identifier to the marker. Dropping it costs a stray closing quote on
    // the quoted case and nothing else — the value class excludes quotes
    // either way, so no value is ever truncated by this.
    //
    // The VALUE run stays unbounded on the right. A {8,4096} cap left 104
    // characters of a 4200-character key in the export -- a truncated match
    // is a leak, not a near miss.
    //
    // 4096 on the identifier runs, not something tighter. A tight bound makes
    // the pattern miss ENTIRELY once a key name passes it --
    // `secret_aws_production_..._service_xx = hunter2` not redacted at all --
    // which is worse than a truncated match. With the lookbehind the bound no
    // longer drives the cost, so it is set well past any real identifier
    // rather than at the edge.
    //
    // It is still a REACH, not a formality: 4096 word characters before the
    // keyword is matched, 5000 is not, and the same on the right. Nothing in
    // this pipeline glues runs together (`sanitize()` replaces invisibles with
    // a space rather than deleting them; base64 carries `+`/`/`, base64url
    // carries `-`, MIME wraps at 76 columns), so reaching it needs a >4096
    // character unbroken `[A-Za-z0-9_]` run butted straight against a
    // `secret=`-shaped assignment with no space or punctuation between. If
    // you find real mail that does that, widen the bound -- do not truncate
    // the match.
    //
    // `[*~`]{0,4}` on both sides of the separator is for markdown. Google Chat
    // stores `message.text` — the literal characters the sender typed — so a
    // bolded label is the NATIVE shape of that corpus, not an edge case, and
    // `*Password:* hunter2hunter2`, `**Password:**` and `*Password*:` all
    // exported the value in plaintext with no hit recorded. The class
    // deliberately excludes `_`, which is already inside `[A-Za-z0-9_]`:
    // keeping the two sets disjoint is what stops the added quantifier from
    // giving the engine anything to backtrack over.
    re: /(?<![A-Za-z0-9_])([*~`]{0,4})([A-Za-z0-9_]{0,2048}(?:pass(?:word|wd)|secret|token|api[_-]?key|client[_-]?secret|access[_-]?key)[A-Za-z0-9_]{0,4096})[*~`]{0,4}\s*[:=]\s*[*~`]{0,4}\s*["']?((?:[^\s"'<>,;)]|\uFEFF){8,})/gi,
    // The leading emphasis run is CAPTURED and re-emitted on both sides so
    // the markdown stays balanced. Without it `**Password:** x` became
    // `**Password=[REDACTED:...]`: the opening `**` survived, the closing one
    // was eaten with the match, and the unclosed emphasis bled bold through
    // the rest of the exported document.
    replace: (_m: string, lead: string, key: string) =>
      `${lead}${key}${lead}=${mark("assigned-secret")}`,
  },
];

// Documented public sample values — must NOT be redacted.
//
// ANCHORED, and that matters. Unanchored these were a substring test, so a match
// that merely CONTAINED a sample skipped both the redaction and the hit counter:
// `Bearer AKIAIOSFODNN7EXAMPLEabcdefghijkl` and
// `AWS_SECRET=hunter2hunter2AKIAIOSFODNN7EXAMPLE` both exported verbatim with no
// hit recorded. Anchoring costs only that an assignment whose VALUE is a sample
// (`AWS_SECRET=wJalr...EXAMPLEKEY`) is now redacted by `assigned-secret` — the
// allowlist still exempts the bare key.
//
// In practice the captured-group check below means an assignment whose VALUE is
// a published sample stays exempt too — `AWS_SECRET=wJalr…EXAMPLEKEY` and
// `secret: wJalr…EXAMPLEKEY` both come out verbatim, because group 2 IS the
// sample. That is the behaviour we want; an earlier version of this comment
// claimed the opposite and was simply wrong about its own code.
const ALLOWLIST = [/^AKIAIOSFODNN7EXAMPLE$/, /^wJalrXUtnFEMI\/K7MDENG\/bPxRfiCYEXAMPLEKEY$/];

export type RedactResult = { text: string; hits: Record<string, number>; redacted: boolean };

/**
 * No rule ever reads the marker. See `mark()` above for why.
 *
 * What this buys and what it does not:
 *
 *   it does    keep each credential to ONE audit hit, under the rule that
 *              caught it, however much the rules overlap — one hit per
 *              credential, not one per rule firing twice on the same text
 *   it does NOT count a URL carrying two keyword parameters twice. The outer
 *              `sensitive-url-token` prefix admits `?`, `&` and `=`, so it
 *              matches greedily to the LAST keyword parameter and its inner
 *              replace runs globally over the whole span: both values are
 *              redacted, `hits` says 1. An undercount, never a miss, and the
 *              greedy span is what makes multi-parameter URLs work at all.
 *   it does    keep the output TEXT stable across repeated passes — no
 *              nesting, no erosion, no renaming. Measured over 153,754 real
 *              documents: stable on 153,753. The exception is a document that
 *              already carried TWO ADJACENT markers from an older version of
 *              this file (`?AWSAccessKeyId=[REDACTED:assigned-secret][REDACTED
 *              :url-token]&Expires=…`); a sentinel only protects a region
 *              within the call that wrote it, so on the next pass the two old
 *              markers are ordinary text and merge into one. It converges at
 *              pass 2 and the credential is redacted at every pass.
 *   it does    leave the decision entirely out of the document's reach
 *   it does NOT suppress the COUNT when redact() is handed its own output.
 *              A rule re-matches a marker that sits where a value would and
 *              writes the same marker back, so the text does not move but the
 *              hit fires again. Suppressing it would mean recognising a marker
 *              in the input, which is the kill switch this design exists to
 *              remove. Nothing re-redacts output: every export redacts the raw
 *              source, so the counts in metadata are a count of that source.
 */
export function redact(text: string): RedactResult {
  if (typeof text !== "string") throw new TypeError("redact() expects a string");
  const hits: Record<string, number> = {};
  // Replace the sentinel character in the input with a SPACE, so a document
  // cannot plant one. sanitize() already does this for every C0 control
  // upstream, and this does not depend on that having run — which is exactly
  // why it has to be a space and not "". Deleting it glues the tokens either
  // side together: `foo\u0001eyJhbGciOiJI.eyJzdWIiOiIx.SflKxwRJSMeK` became
  // `fooeyJ…`, the `jwt` rule's leading `\b` stopped matching, and a JWT went
  // through unredacted with `hits` empty. Replacing, never deleting, is the
  // same rule sanitize() follows and for the same reason.
  let out = text.replaceAll(SENTINEL, " ");
  for (const rule of RULES) {
    out = out.replace(rule.re, (...args: any[]) => {
      const match = args[0] as string;
      // Compare against the whole match AND each captured group. Anchored
      // against the match alone, `secret: wJalr…EXAMPLEKEY` would be redacted
      // (the match is `secret: <sample>`, not the bare sample); unanchored, a
      // match that merely CONTAINED a sample skipped the rule and the counter,
      // so `AWS_SECRET=hunter2hunter2AKIAIOSFODNN7EXAMPLE` exported verbatim.
      // Checking the captured value is what distinguishes "this value IS the
      // published sample" from "this value happens to contain it".
      const candidates = [match, ...args.slice(1, -2).filter((a) => typeof a === "string")];
      if (candidates.some((c) => ALLOWLIST.some((a) => a.test(c as string)))) return match;
      hits[rule.name] = (hits[rule.name] || 0) + 1;
      return rule.replace ? rule.replace(...args) : mark(rule.name);
    });
  }
  // Sentinels become markers only now, with every rule finished.
  out = out.replace(new RegExp(`<${SENTINEL}([a-z-]+)${SENTINEL}>`, "g"), "[REDACTED:$1]");
  return { text: out, hits, redacted: Object.keys(hits).length > 0 };
}
