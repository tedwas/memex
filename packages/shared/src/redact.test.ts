import assert from "node:assert/strict";
import { test } from "node:test";
import { redact, URL_SECRET_KEYWORDS } from "./redact.js";

function scrubbed(input: string): string {
  return redact(input).text;
}

// --- true positives: real credentials must be caught -----------------------

const TRUE_POSITIVES: [name: string, input: string, mustNotContain: string][] = [
  [
    "private key block",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234\n-----END RSA PRIVATE KEY-----",
    "MIIEowIBAAKCAQEA1234",
  ],
  ["google oauth client secret", "secret is GOCSPX-abcdefghijklmnopqrstuvwxyz12", "GOCSPX-abcdefghij"],
  ["google api key", "key AIzaSyA1234567890abcdefghijklmnopqrstuvw here", "AIzaSyA1234567890"],
  ["aws access key id", "AKIA1234567890ABCDEF is the id", "AKIA1234567890ABCDEF"],
  ["github token", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "ghp_abcdefghij"],
  ["slack token", "xoxb-123456789012-abcdefghijkl", "xoxb-123456789012"],
  ["stripe key", "sk_live_abcdefghijklmnop1234", "sk_live_abcdefghijklmnop"],
  ["anthropic key", "sk-ant-api03-abcdefghijklmnopqrstuvwx", "sk-ant-api03-abcdefghij"],
  ["openai key", "sk-proj-Ab3dEfghIjklMnopQrstUvwx7z0123456789XY", "sk-proj-Ab3dEfghIjkl"],
  ["sendgrid key", "SG.abcdefghijklmnopqrstu.abcdefghijklmnopqrstu", "SG.abcdefghijklmnopqrstu"],
  ["npm token", "npm_abcdefghijklmnopqrstuvwxyz0123456789", "npm_abcdefghij"],
  [
    "jwt",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk",
    "eyJhbGciOiJIUzI1NiJ9",
  ],
  ["bearer token", "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456", "abcdefghijklmnopqrstuvwxyz123456"],
];

for (const [name, input, leaked] of TRUE_POSITIVES) {
  test(`redacts ${name}`, () => {
    const out = redact(input);
    assert.equal(out.redacted, true, `expected a redaction for: ${name}`);
    assert.ok(!out.text.includes(leaked), `secret material survived: ${out.text}`);
    assert.ok(out.text.includes("[REDACTED:"), `no marker emitted: ${out.text}`);
  });
}

test("redacts password reset and invite links but keeps the origin", () => {
  const out = redact("Reset here: https://accounts.example.com/reset?token=abc123def456 thanks");
  assert.ok(out.text.includes("https://accounts.example.com/reset?token=[REDACTED:url-token]"));
  assert.ok(!out.text.includes("abc123def456"));
});

test("redacts an OTP but keeps the surrounding sentence", () => {
  const out = redact("Your verification code is 483920. It expires in 10 minutes.");
  assert.ok(!out.text.includes("483920"));
  assert.ok(out.text.includes("[REDACTED:otp-code]"));
  assert.ok(out.text.includes("It expires in 10 minutes."));
});

// The single most important assigned-secret case: `\b` on both sides of the
// keyword would never fire inside aws_secret_access_key, because `_` is a word
// character.
test("redacts assigned secrets in snake_case, SCREAMING_CASE and camelCase", () => {
  const cases = [
    'aws_secret_access_key = "wJalrXUtnFEMIK7MDENGbPxRfiCYzzzzzz"',
    "DATABASE_PASSWORD=hunter2hunter2hunter2",
    "clientSecret: 'sup3rs3cretvalue123'",
    "api_key=abcdefghijklmnop",
  ];
  for (const c of cases) {
    const out = redact(c);
    assert.equal(out.redacted, true, `not redacted: ${c}`);
    assert.ok(out.text.includes("[REDACTED:assigned-secret]"), `wrong rule for: ${c} -> ${out.text}`);
  }
  assert.ok(!scrubbed(cases[0]!).includes("wJalrXUtnFEMIK7MDENGbPxRfiCYzzzzzz"));
  assert.ok(!scrubbed(cases[1]!).includes("hunter2hunter2hunter2"));
});

// --- false positives: ordinary prose must survive untouched ----------------

const MUST_SURVIVE = [
  "the token bucket rate limiter design needs review",
  "Invoice 483920 was paid on Tuesday, please confirm.",
  "Please read the docs at https://example.com/search?q=rate+limits&page=2",
  "We should rotate the password policy next quarter.",
  "Access code review is scheduled for Thursday.",
  "The secret to a good postmortem is writing it the same week.",
  "Bearer of bad news: the deploy slipped again.",
  "Meeting at 10:30 with the auth team about token expiry defaults.",
  "AWS documented sample: AKIAIOSFODNN7EXAMPLE",
  "AWS documented sample secret: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  "Ticket count: 12345678 across the quarter.",
  // Regression: this shape appeared in the real corpus and the openai-key rule
  // replaced the whole slug, destroying a working link.
  "Read https://techcrunch.com/2026/07/10/sk-hynix-posts-record-quarterly-profit-on-ai-memory-demand/ today",
  "The sk-learn pipeline needs retraining with the new feature set applied",
];

for (const [i, input] of MUST_SURVIVE.entries()) {
  test(`leaves ordinary content alone (#${i + 1})`, () => {
    const out = redact(input);
    assert.equal(out.text, input, `mutated prose: ${out.text}`);
    assert.equal(out.redacted, false, `false positive rules: ${JSON.stringify(out.hits)}`);
  });
}

// --- properties ------------------------------------------------------------

test("re-redacting does not nest markers or change the text", () => {
  const input = "key AIzaSyA1234567890abcdefghijklmnopqrstuvw and DB_PASSWORD=hunter2hunter2";
  const first = redact(input);
  const second = redact(first.text);
  assert.equal(second.text, first.text);
  assert.ok(!first.text.includes("[REDACTED:[REDACTED:"));
  // NOTE: `second.hits` is deliberately NOT asserted empty. A rule that is
  // handed its own marker as input re-matches it and writes the same marker
  // back, so the TEXT is stable but the count fires again. Suppressing that
  // would mean recognising a marker in the input — which is precisely the
  // content-controlled kill switch this module no longer has. Nothing in the
  // pipeline re-redacts output: every export redacts the raw source.
});

test("audits per-rule counts without exposing matched values", () => {
  const out = redact("AIzaSyA1234567890abcdefghijklmnopqrstuvw AIzaSyB1234567890abcdefghijklmnopqrstuv");
  assert.equal(out.hits["google-api-key"], 2);
  assert.ok(!JSON.stringify(out.hits).includes("AIza"));
});

test("throws on non-string input rather than silently coercing", () => {
  // Callers must fail closed; base.ts skips the document instead of writing it raw.
  assert.throws(() => redact(undefined as unknown as string), TypeError);
});

test("a long unbroken word-character run does not stall redact()", () => {
  // Gmail hands text/plain bodies through verbatim with no size cap, and
  // `redact` runs inside the sync write path. The `assigned-secret` rule used
  // unbounded `[A-Za-z0-9_]*` either side of its keyword, which backtracks
  // quadratically across an unbroken alphanumeric run: 40k chars took 1.5s,
  // 160k took 19s, and the curve put 4MB — well inside Gmail's 25MB limit —
  // at over two hours. One pasted base64 blob from anyone who can email you
  // stalled the sync with no output and `sync_state` stuck at `running`.
  //
  // Bounded, it is linear. The threshold is deliberately loose: this is here
  // to catch a return to quadratic, not to police milliseconds on a busy CI
  // box. Quadratic fails it by two orders of magnitude.
  const started = Date.now();
  redact("a".repeat(400_000));
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3_000, `redact() took ${elapsed}ms on 400k chars — the rules backtrack`);
});

test("bounding the rules did not stop them redacting", () => {
  // The bound is only safe if it cannot be reached by a real identifier.
  assert.match(
    redact("aws_secret_access_key = wJalrXUtnFEMIK7MDENGbPxRfiCY").text,
    /aws_secret_access_key=\[REDACTED:assigned-secret]/,
  );
  assert.match(
    redact("https://example.com/invite?token=abc123def456").text,
    /token=\[REDACTED:url-token]/,
  );
  // A URL path longer than the 2048 bound is left alone by THIS rule rather
  // than scanned forever. The bound keeps the pattern linear, so the cliff is
  // inherent -- raising the number only moves it.
  const huge = `https://example.com/${"a".repeat(3000)}?token=abc123def456`;
  assert.equal(redact(huge).hits["sensitive-url-token"], undefined);
});

// --- the bound must not truncate the match ----------------------------------
// The {8,4096} and {1,2048} caps added to kill a ReDoS also capped the MATCH,
// so a longer secret had its tail published: a 4200-character api_key had
// 4096 characters redacted and 104 left in the exported markdown. Redacting
// most of a credential and shipping the rest is worse than not matching.
// The prefix bounds are what keep these patterns linear; the value runs are
// trailing character classes and were never the ReDoS.

test("a secret longer than the old cap is redacted in full", () => {
  const secret = "A".repeat(4200);
  const out = redact(`api_key=${secret}`).text;
  assert.ok(!out.includes("AAAA"), `tail leaked: ${out.slice(0, 80)}`);
});

test("a tokenised URL longer than the old cap is redacted in full", () => {
  const out = redact(`https://x.example.com/r?token=${"B".repeat(5000)}`).text;
  assert.ok(!out.includes("BBBB"), `tail leaked: ${out.slice(0, 80)}`);
});

test("redaction stays linear on large input", () => {
  // The ReDoS this guards took 19s on 160KB before the prefix bounds.
  const n = 400_000;
  const evil = `https://e.com/${"a".repeat(n)} api_key${"_".repeat(64)}=${"C".repeat(n)} `;
  const started = Date.now();
  redact(evil);
  const ms = Date.now() - started;
  assert.ok(ms < 5000, `redact took ${ms}ms on ${evil.length} chars`);
});

test("a long key name does not make the pattern miss entirely", () => {
  // At {0,64} on the identifier runs this was not redacted AT ALL -- a silent
  // miss, which is worse than the truncated match the bound was meant to fix.
  const line = "secret_aws_production_deployment_rotation_key_for_the_billing_service_xx = hunter2abcdefg";
  assert.ok(!redact(line).text.includes("hunter2abcdefg"));
});

// --- the timing tests above were measuring the wrong shape ------------------
// Every ReDoS test here fed `redact()` a string with NO keyword in it, or one
// keyword at the start of its run. That is the one shape the assigned-secret
// pattern never backtracks on, so the suite stayed green through two attempts
// at the bound that were both orders of magnitude slower than the comment in
// redact.ts claimed. A stranger can put the bad shape in an email body, and
// nothing caps a Gmail body before it reaches redact().
//
// The fix is the `(?<![A-Za-z0-9_])` lookbehind plus the {0,4096} bounds: an
// attempt can only begin at the start of a word-character run, and cannot
// walk more than 4096 characters from there. Keep BOTH adversarial shapes
// below — one long run and many separated ones — because the lookbehind
// makes the second one the worse of the two.
//
// Reverting the pattern to the unbounded `*` that is committed at the base of
// this work does not fail these tests — it HANGS them. 16KB of `dense()` took
// 82 seconds, so 400KB never returns. That is a worse failure to debug than a
// red assertion, but it is not a false green, which is the property that
// matters here.

/** `n` characters of keyword-dense word characters — the shape that backtracks. */
const dense = (n: number) => "token_secret_".repeat(Math.ceil(n / 13)).slice(0, n);

test("repeating the keyword itself does not blow up the matcher", () => {
  for (const evil of [dense(400_000), "secret_".repeat(57_142), "password".repeat(50_000)]) {
    const started = Date.now();
    redact(evil);
    const ms = Date.now() - started;
    // The unbounded pattern took 82 SECONDS on 16KB of this. Loose threshold
    // on purpose: this catches a return to per-offset backtracking, not CI
    // jitter.
    assert.ok(ms < 2_000, `redact took ${ms}ms on ${evil.length} chars of a repeated keyword`);
  }
});

test("many separated keyword-dense runs do not blow up the matcher either", () => {
  // THE worst case once the lookbehind is in. One long run gives the engine a
  // single start position, so it stops after a few KB and looks fast while
  // proving nothing. Each separated run is another start position, and each
  // run is exactly as long as the bound allows an attempt to walk.
  const evil = (dense(4096) + " ").repeat(97);
  const started = Date.now();
  redact(evil);
  const ms = Date.now() - started;
  assert.ok(ms < 2_000, `redact took ${ms}ms on ${evil.length} chars of many dense runs`);
});

test("a key name longer than the old 256 bound is still redacted", () => {
  // At 64 this missed entirely; at 256 it missed once the name passed 256.
  // The bound is 4096 now because the lookbehind made it nearly free.
  const name = `secret_${"a".repeat(1000)}_key`;
  const out = redact(`${name} = hunter2hunter2`).text;
  assert.match(out, /\[REDACTED:assigned-secret]/);
  assert.ok(!out.includes("hunter2"), `value leaked: ${out.slice(-60)}`);
});

test("a header-style key with dashes is still redacted", () => {
  // `-` is not a word character, so the run start is `Api`, not `X`.
  assert.match(redact("X-Api-Key: abcdefgh12345678").text, /\[REDACTED:assigned-secret]/);
});

// --- the long-prefix backstop -----------------------------------------------
//
// An earlier version of the test above asserted the 2048 cliff was safe
// because `assigned-secret` caught what fell through. That was true of
// `token=`, which is the keyword it happened to test, and false of six of the
// ten the URL rule names: `assigned-secret` knows password/secret/token/
// api_key/client_secret/access_key and nothing about code, key, auth, reset,
// invite or confirm. So a redirect link carrying a long encoded payload ahead
// of `?code=` was written verbatim into the export with `hits` reporting
// zero. Generalising from one keyword is what hid it; this enumerates them.

// Imported, NOT copied. The first version of this test kept its own list, so
// it could only ever enumerate the keywords someone remembered to add twice.
const URL_KEYWORDS = URL_SECRET_KEYWORDS;

test("no sensitive query parameter survives, however long the URL", () => {
  const value = "SENSITIVEVALUE1234567890";
  for (const keyword of URL_KEYWORDS) {
    const long = `https://example.com/${"a".repeat(3000)}?${keyword}=${value}`;
    const out = redact(long);
    assert.ok(!out.text.includes(value), `${keyword}= leaked past the prefix bound`);
    assert.ok(out.redacted, `${keyword}= was redacted but reported no hit`);
  }
});

test("an ordinary short URL is still reported as sensitive-url-token", () => {
  // The backstop runs second, so it must not take over the normal case --
  // that would rename a hit every audit of this corpus has counted.
  for (const keyword of URL_KEYWORDS) {
    const out = redact(`https://example.com/x?${keyword}=SENSITIVEVALUE123`);
    assert.equal(out.hits["sensitive-url-token"], 1, keyword);
    assert.equal(out.hits["sensitive-query-param"], undefined, keyword);
  }
});

test("the backstop stays off prose", () => {
  // It has no URL context to lean on, so a separator immediately before the
  // keyword and 8+ characters of value are the whole guard.
  for (const text of [
    "Is that the code? code=yes",
    "error code=42",
    "see ?key=x",
    "what? code=abcdefgh",
  ]) {
    assert.equal(redact(text).text, text, text);
  }
});

test("redacting twice changes nothing", () => {
  const once = redact(`https://example.com/${"a".repeat(3000)}?code=SENSITIVEVALUE1234`).text;
  const twice = redact(once);
  assert.equal(twice.text, once);
});

// --- presigned URLs and vendor-prefixed parameters --------------------------
//
// Measured on the corpus this was built for: 2 files carried
// `X-Amz-Signature=`, 9 carried `signature=`, 60 carried `sid=`. None of them
// could match either URL rule before this, because neither `signature` nor
// `sid` was in the keyword list and a presigned URL puts `X-Amz-` between the
// separator and the keyword. A presigned link is a bearer credential for a
// private object until it expires.

test("a presigned S3 URL does not keep its signature", () => {
  const sig = "a".repeat(64);
  const url =
    "https://bucket.s3.amazonaws.com/private/q4.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256" +
    "&X-Amz-Date=20261215T000000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host" +
    `&X-Amz-Signature=${sig}`;
  const out = redact(url);
  assert.ok(!out.text.includes(sig), "signature survived");
  assert.ok(out.redacted, "signature was redacted but reported no hit");
  // The non-secret parameters are left alone: a redaction that eats the rest
  // of the query string makes the document unreadable for no gain.
  assert.match(out.text, /X-Amz-Expires=3600/);
  assert.match(out.text, /X-Amz-SignedHeaders=host/);
});

test("a vendor prefix of up to three hyphenated segments is reached", () => {
  for (const name of ["X-Amz-Signature", "X-Goog-Credential", "x-ms-signature", "sig"]) {
    const out = redact(`https://e.com/f?${name}=SENSITIVEVALUE1234`);
    assert.ok(!out.text.includes("SENSITIVEVALUE1234"), name);
    assert.ok(out.redacted, name);
  }
});

test("the keyword list the rules use is the one the tests enumerate", () => {
  // Guards the import above: if someone re-introduces a local copy, this
  // fails rather than quietly testing the copy.
  assert.ok(URL_SECRET_KEYWORDS.includes("signature"), "signature missing");
  assert.ok(URL_SECRET_KEYWORDS.includes("pwd"), "pwd missing");
  // Both were measured on the real corpus and removed: `sid` was Buildkite,
  // Loom and affiliate ids rather than session ids, and `jwt` was Atlassian
  // notification ids with a median value of 14 characters. A real JWT is
  // caught by the `jwt` rule on its `eyJ` header instead.
  assert.ok(!URL_SECRET_KEYWORDS.includes("sid"), "sid came back without a measurement");
  assert.ok(!URL_SECRET_KEYWORDS.includes("jwt"), "jwt came back without a measurement");
  assert.ok(URL_SECRET_KEYWORDS.length >= 18, "keyword list shrank unexpectedly");
  for (const k of URL_SECRET_KEYWORDS) {
    assert.match(k, /^[A-Za-z0-9_-]+$/, `${k} is not a literal keyword`);
  }
});

test("the backstop stops at characters no token contains", () => {
  // It has no `https://` to lean on, so it runs into pasted code and
  // markdown. Each of these would otherwise be eaten to end of line.
  const out = redact("const u = `/callback?code=${authCode}`;");
  assert.ok(out.text.startsWith("const u = `/callback?code=[REDACTED:query-param]"), out.text);
  assert.ok(out.text.endsWith("`;"), out.text);
});

test("a redacted URL inside a markdown link keeps its closing bracket", () => {
  // The export is markdown. Swallowing the `)` made the rest of the
  // paragraph part of the link target.
  const out = redact("[docs](https://e.com/x?token=abcdefgh12345678) and more text");
  assert.ok(out.text.endsWith(") and more text"), out.text);
  assert.ok(!out.text.includes("abcdefgh12345678"));
});

test("the widened rules are still linear", () => {
  // The vendor prefix is a bounded repetition inside another bounded
  // repetition, which is exactly the shape that goes exponential when it is
  // allowed to backtrack. Measured, not reasoned about.
  for (const input of [
    "&code=1234567".repeat(77_000),
    "?" + "ab-".repeat(30) + "code=1234567",
    ("?" + "ab-".repeat(30) + "code=1234567").repeat(5_000),
    "&".repeat(400_000),
    "?" + "a".repeat(400_000),
  ]) {
    const started = Date.now();
    redact(input);
    const ms = Date.now() - started;
    assert.ok(ms < 2_000, `${input.length} characters took ${ms}ms`);
  }
});

// --- the marker must not be a kill switch -----------------------------------
//
// redact() used to skip any match containing `[REDACTED:`, to stay idempotent
// across re-exports. That made redaction switchable by the text being
// redacted: a live secret with the marker sitting next to it came back whole,
// and `hits` came back empty, so metadata.redacted was absent and the audit
// trail called the document clean.

test("a document cannot switch a rule off by containing the marker", () => {
  for (const input of [
    "https://e.com/a?token=REALSECRETVALUE[REDACTED:x]",
    "https://e.com/a?token=[REDACTED:x]REALSECRETVALUE",
    "api_key=REALSECRETVALUE[REDACTED:x]",
    "https://e.com/[REDACTED:x]/p?token=REALSECRETVALUE",
    "your verification code is [REDACTED:q]123456",
  ]) {
    const out = redact(input);
    assert.ok(!out.text.includes("REALSECRETVALUE"), input);
    assert.ok(!out.text.includes("123456"), input);
    assert.ok(out.redacted, `${input} was redacted but reported no hit`);
  }
});

test("a second pass over any redacted output is a no-op", () => {
  // What the guard used to buy, now bought by the value classes. Every true
  // positive in this file goes through twice.
  const corpus = [
    ...TRUE_POSITIVES.map(([, input]) => input),
    "https://e.com/a?token=abcdefgh12345678&code=zyxwvu987654",
    `https://e.com/${"a".repeat(3000)}?code=SENSITIVEVALUE1234`,
    "https://b.s3.amazonaws.com/f?X-Amz-Signature=" + "a".repeat(64),
    "https://e.com/cb#access_token=ya29.LONGTOKENVALUE",
    "aws_secret_access_key = wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLE",
  ];
  for (const input of corpus) {
    const once = redact(input).text;
    assert.equal(redact(once).text, once, input);
    // A third pass too: a cascade shows up as erosion, not as a loop.
    assert.equal(redact(redact(once).text).text, once, input);
  }
});

// --- the fragment, and what the vendor prefix is allowed to reach ------------

test("a parameter after the fragment marker is reached", () => {
  // OAuth response_mode=fragment puts the authorization code here, where
  // neither rule could see it: both needed a literal `?` or `&`.
  for (const name of ["code", "access_token", "signature", "pwd"]) {
    const out = redact(`https://app.example.com/cb#${name}=SENSITIVEVALUE1234`);
    assert.ok(!out.text.includes("SENSITIVEVALUE1234"), name);
    assert.ok(out.redacted, name);
  }
});

test("the vendor prefix does not reach `code`", () => {
  // The corpus has exactly two hyphenated `-code` parameters: 6 `promo-code=`
  // in a query position and 1 `exit-code=` that is in prose, so the rule
  // could never reach it. country-code, error-code and ref-code appear
  // NOWHERE — they are illustrative, kept here because they are the shapes a
  // future reader will worry about, not because they were measured. An
  // earlier version of this comment presented all four as findings and added
  // "27% of the backstop's real hits", a figure that cannot be measured from
  // a corpus that is a redactor's own output. redact.ts carries the same
  // correction; a claim in one file and not the other is the exact drift
  // this file was written to stop.
  for (const harmless of ["promo-code", "country-code", "error-code", "ref-code"]) {
    const text = `https://shop.example.com/x?${harmless}=SUMMER2026SALE`;
    assert.equal(redact(text).text, text, harmless);
  }
  // The prefix still reaches what it was added for.
  for (const real of ["X-Amz-Signature", "X-Amz-Security-Token", "X-Goog-Credential"]) {
    const out = redact(`https://b.s3.amazonaws.com/f?${real}=SENSITIVEVALUE1234`);
    assert.ok(!out.text.includes("SENSITIVEVALUE1234"), real);
  }
});

test("a redaction next to code does not eat more of it on each pass", () => {
  // Both shapes come from the real corpus. They were the last 2 documents of
  // 153,754 where redact(redact(x)) !== redact(x): the first because the old
  // trailing `["']?` ate the OPENING quote of the next token, the second
  // because the value class admitted `[` and `]` and swallowed the Python
  // subscripts left sitting after the marker.
  for (const input of [
    'ALLOW_SECRET=os.environ.get("PROJECT_NUMBER"))',
    'get_secret_value=client.get_secret_value()["SecretList"][0]["Name"])',
  ]) {
    const once = redact(input).text;
    assert.equal(redact(once).text, once, input);
    assert.equal(redact(redact(once).text).text, once, input);
  }
});

test("a bracketed value is still a value", () => {
  // Brackets as delimiters are how people hand a credential over in prose.
  // An earlier fix excluded `[` and `]` from every value class to keep the
  // marker from being read as one — and silently stopped redacting all of
  // these, with hits empty, so metadata.redacted was absent and the document
  // was indistinguishable from one that held no secret.
  for (const [input, secret] of [
    ["password: [hunter2hunter2]", "hunter2hunter2"],
    ["https://e.com/x?token=[REALSECRETVALUE123]", "REALSECRETVALUE123"],
    ["api_key=abc[123]defgh", "abc[123]defgh"],
    ["secret=AAAAAAAA[BBBBBBBB]CCCCCCCC", "BBBBBBBB"],
  ] as const) {
    const out = redact(input);
    assert.ok(!out.text.includes(secret), input);
    assert.ok(out.redacted, `${input} was redacted but reported no hit`);
  }
});

test("one credential is one audit hit, under the rule that caught it", () => {
  // The rules overlap: `assigned-secret` runs over what `sensitive-url-token`
  // just wrote, and its value class admits `&`. Without the nonce sentinel it
  // re-matched the marker plus the rest of the query string, counted a second
  // hit and renamed the marker to the wrong rule.
  const out = redact("https://app.example.com/reset?token=abc123def456&utm_source=email");
  assert.deepEqual(out.hits, { "sensitive-url-token": 1 });
  assert.match(out.text, /utm_source=email$/);
});

test("markers left by an older version of this file still converge", () => {
  // A sentinel protects a region only within the call that wrote it, so
  // markers already in the text are ordinary text. This shape — two adjacent
  // markers from an older redactor — is the one document of 153,754 whose
  // text is not stable on the second pass: the two markers merge into one.
  // What matters is that it converges and the credential never comes back.
  const input =
    "https://b.s3.amazonaws.com/o.csv?AWSAccessKeyId=[REDACTED:assigned-secret]" +
    "[REDACTED:url-token]&Expires=1781022967";
  const passes = [input];
  for (let i = 0; i < 4; i++) passes.push(redact(passes[passes.length - 1]).text);
  assert.equal(passes[2], passes[3], "did not converge by the second pass");
  assert.equal(passes[3], passes[4], "did not stay converged");
  for (const p of passes) assert.match(p, /AWSAccessKeyId=\[REDACTED:/, p);
});

test("a document cannot plant something that reads as this module's output", () => {
  // The rules write `<\x01rule\x01>` and the real markers go in at the end.
  // If the input could carry a \x01, planted text would come out of the
  // export as a genuine [REDACTED:…] marker. redact() strips them first.
  const forged = "notes: <\u0001assigned-secret\u0001> was here";
  const out = redact(forged);
  assert.ok(!out.text.includes("[REDACTED:"), out.text);
  assert.ok(!out.text.includes("\u0001"), "the control character reached the output");
  assert.deepEqual(out.hits, {});
});

test("an angle bracket ends a value — pre-existing, and not what the sentinel fixes", () => {
  // Worth pinning so nobody reads the sentinel design as closing this.
  // `<` and `>` have been outside every value class since before any of this,
  // so `api_key=<anything>SECRET` does not match — verified identical against
  // the version at HEAD. The sentinel stops a planted string coming out as a
  // [REDACTED:…] marker; it does not and never did stop this.
  const out = redact("api_key=<anything>REALSECRETVALUE");
  assert.equal(out.text, "api_key=<anything>REALSECRETVALUE");
  assert.deepEqual(out.hits, {});
});

test("stripping the sentinel from input must not glue two tokens together", () => {
  // redact() replaces \x01 with a SPACE, not with "". Deleting it joined the
  // text either side: `foo\x01eyJ…` became `fooeyJ…`, the jwt rule's leading
  // \b stopped matching, and a real JWT went through with hits empty. Nothing
  // calls redact() without sanitize() today, which is why this was latent.
  for (const [input, rule] of [
    ["foo\u0001eyJhbGciOiJI.eyJzdWIiOiIx.SflKxwRJSMeK", "jwt"],
    ["x\u0001ghp_abcdefghijklmnopqrstuvwxyz0123456789", "github-token"],
    ["x\u0001AKIAIOSFODNN7EXAMPLF", "aws-access-key-id"],
  ] as const) {
    const out = redact(input);
    assert.equal(out.hits[rule], 1, `${rule}: ${out.text}`);
  }
});

test("a redacted URL does not swallow the punctuation after it", () => {
  // `sensitive-url-token` (outer match and inner rewrite) and its backstop
  // `sensitive-query-param` share one value class now. They did not:
  // `sensitive-url-token` admitted ' , ; } and a backtick while the backstop
  // excluded them, and the less careful one runs first. `assigned-secret` is
  // NOT part of that: it is not query-anchored and keeps its own class. All
  // three shapes below are real — the first is live in a calendar entry.
  const cases: [string, string][] = [
    [
      "Where: https://z.zoom.us/j/123?pwd=AbCdEfGhIj, Room 4C (6), Sofas",
      "Where: https://z.zoom.us/j/123?pwd=[REDACTED:url-token], Room 4C (6), Sofas",
    ],
    [
      "url = 'https://e.com/v1?api_key=ABCDEFGHIJKL'",
      "url = 'https://e.com/v1?api_key=[REDACTED:url-token]'",
    ],
    [
      "x = y + 'https://e.com/?secret=ABCDEFGHIJKL';",
      "x = y + 'https://e.com/?secret=[REDACTED:url-token]';",
    ],
  ];
  for (const [input, expected] of cases) assert.equal(redact(input).text, expected, input);
});

test("a URL with two keyword parameters redacts both and audits one", () => {
  // The greedy prefix is what makes multi-parameter URLs work at all: the
  // outer match runs to the LAST keyword parameter and the inner replace is
  // global over that span. So `hits` undercounts here. It is an undercount,
  // never a miss, and the docstring says so.
  const out = redact("see https://e.com/a?token=AAAAAAAAAAAA&utm=x&code=BBBBBBBBBBBB end");
  assert.ok(!out.text.includes("AAAAAAAAAAAA"), out.text);
  assert.ok(!out.text.includes("BBBBBBBBBBBB"), out.text);
  assert.match(out.text, /utm=x/);
  assert.deepEqual(out.hits, { "sensitive-url-token": 1 });
});

// --- round 39: shapes that exported credentials in plaintext -----------------

test("a bolded label does not hide an assigned secret", () => {
  // Google Chat stores message.text — the literal characters typed — so a
  // bolded label is the native shape of that corpus, not an edge case.
  for (const input of [
    "*Password:* Hunter2Hunter2Hunter2",
    "**Password:** Hunter2Hunter2Hunter2",
    "*Password*: Hunter2Hunter2Hunter2",
    "Token**: Hunter2Hunter2Hunter2",
  ]) {
    const r = redact(input);
    assert.equal(r.hits["assigned-secret"], 1, `no hit for ${JSON.stringify(input)}`);
    assert.ok(!r.text.includes("Hunter2Hunter2"), `value survived in ${JSON.stringify(input)}`);
  }
});

test("ordinary prose mentioning a keyword is still not redacted", () => {
  const r = redact("The password policy is documented on the wiki.");
  assert.deepEqual(r.hits, {});
});

test("the allowlist is anchored, so a sample inside a longer value does not exempt it", () => {
  // Unanchored this was a substring test: any match CONTAINING the published
  // AWS sample skipped both the redaction and the hit counter.
  const bearer = redact("Bearer AKIAIOSFODNN7EXAMPLEabcdefghijkl");
  assert.ok(!bearer.text.includes("abcdefghijkl"), "longer bearer token survived");
  assert.ok(Object.keys(bearer.hits).length > 0, "no hit recorded");

  const assigned = redact("AWS_SECRET=hunter2hunter2AKIAIOSFODNN7EXAMPLE");
  assert.ok(!assigned.text.includes("hunter2hunter2"), "longer assigned secret survived");
});

test("the bare published AWS sample is still exempt", () => {
  const r = redact("AKIAIOSFODNN7EXAMPLE");
  assert.deepEqual(r.hits, {});
  assert.equal(r.text, "AKIAIOSFODNN7EXAMPLE");
});

test("a PGP private key block is redacted", () => {
  // `-----BEGIN PGP PRIVATE KEY BLOCK-----` has a word AFTER "PRIVATE KEY",
  // which put the whole armoured key outside the old pattern.
  const r = redact(
    "-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQdGBGabc123\n-----END PGP PRIVATE KEY BLOCK-----",
  );
  assert.equal(r.hits["private-key-block"], 1);
  assert.ok(!r.text.includes("lQdGBGabc123"));
});

test("a password in URL userinfo is redacted, host and user kept", () => {
  const r = redact("postgres://app:SECRETPASS123@db.internal:5432/prod");
  assert.equal(r.hits["url-userinfo-credential"], 1);
  assert.ok(!r.text.includes("SECRETPASS123"));
  assert.ok(r.text.includes("postgres://app:"), "user and scheme should survive");
  assert.ok(r.text.includes("@db.internal:5432/prod"), "host should survive");
});

test("a plain URL with a port is not mistaken for userinfo", () => {
  for (const url of ["https://example.com/a/b?x=1", "see http://host:8080/path"]) {
    assert.deepEqual(redact(url).hits, {}, url);
  }
});
