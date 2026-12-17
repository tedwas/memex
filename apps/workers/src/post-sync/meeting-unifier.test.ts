import { test } from "node:test";
import assert from "node:assert/strict";
import { ensureSharedIsBuilt } from "../testing/shared-build.js";

ensureSharedIsBuilt();

const { announcementIsTrusted } = await import("./meeting-unifier.js");

// This is the control that stops anyone who learns a meeting title from
// mailing `Item shared with you: "Q4 Board Review"` and having their text
// written into unified_meetings as that meeting's notes. It had no tests.
//
// What it establishes is the CLAIMED sender — `From` is unauthenticated and
// this pipeline has no SPF or DKIM signal. These cases are the cheap
// forgeries it does close.

const OWN = "example.com";

test("the user's own domain and Google's are trusted", () => {
  assert.equal(announcementIsTrusted("colleague@example.com", OWN), true);
  assert.equal(announcementIsTrusted("drive-shares-noreply@google.com", OWN), true);
  assert.equal(announcementIsTrusted("comments-noreply@docs.google.com", OWN), true);
});

test("lookalike domains are not trusted", () => {
  // The leading dot is what makes the suffix check safe.
  for (const from of [
    "a@evilgoogle.com",
    "a@google.com.attacker.net",
    "a@example.com.attacker.net",
    "a@notexample.com",
    "a@google.com.",
  ]) {
    assert.equal(announcementIsTrusted(from, OWN), false, from);
  }
});

test("a missing or unparseable sender is never trusted", () => {
  for (const from of [null, "", "   ", "not-an-address", "a@b@c", "<a@example.com", "a@example.com, b@x"]) {
    assert.equal(announcementIsTrusted(from, OWN), false, JSON.stringify(from));
  }
});

test("an extra recorder domain matches whatever case it was configured in", () => {
  // `domain` is lowercased, so a config entry written `Gong.io` compared with
  // `includes()` silently never matched — failing closed, but invisibly.
  assert.equal(announcementIsTrusted("notifications@gong.io", OWN, ["gong.io"]), true);
  assert.equal(announcementIsTrusted("notifications@gong.io", OWN, ["Gong.io"]), true);
  assert.equal(announcementIsTrusted("notifications@GONG.IO", OWN, ["gong.io"]), true);
});

test("an extra recorder domain is exact, not a suffix", () => {
  // Unlike google.com above. A config entry trusting every subdomain a vendor
  // ever stands up is not something a one-line config change should buy.
  assert.equal(announcementIsTrusted("x@mail.gong.io", OWN, ["gong.io"]), false);
  assert.equal(announcementIsTrusted("x@gong.io.attacker.net", OWN, ["gong.io"]), false);
});

test("an empty own-domain does not trust everything", () => {
  // getIdentity() can return a blank domain on a half-configured install.
  assert.equal(announcementIsTrusted("a@anything.com", ""), false);
  assert.equal(announcementIsTrusted("a@", ""), false);
});

test("a sender whose domain is not a registrable hostname is not trusted", () => {
  // The lookalike test above covers the SUFFIX side. This is the PREFIX side,
  // which was open: domainFromHeader's character class is an RFC-5322 one and
  // admits `%`, `$`, `!` and non-whitespace C0 controls, so each of these
  // parses as a single addr-spec AND ends with ".google.com".
  //
  // It was the cheaper of the two spoofs: google.com publishes a DMARC reject
  // policy, and a name that resolves nowhere has no policy to violate.
  //
  // Every case here must END WITH `.google.com`, or it proves nothing: three
  // earlier ones (`a@-google.com`, `a@google.com-.google.com.`, `a@localhost`)
  // returned false with the gate DELETED, so they were never testing it. The
  // hyphen cases below are the ones that pin the label rules -- loosening the
  // first label to `^[a-z0-9-]` makes `a@-sub.google.com` trusted, and before
  // these were added that mutation passed every test in this file.
  for (const from of [
    "a@attacker.net%00.google.com",
    "a@attacker.net\u0000.google.com",
    "a@attacker.net!.google.com",
    "a@.google.com",
    "a@-sub.google.com",
    "a@sub-.google.com",
    "a@attacker.net-.google.com",
    "a@-.google.com",
    "a@sub..google.com",
  ]) {
    assert.equal(announcementIsTrusted(from, OWN), false, JSON.stringify(from));
    assert.ok(from.endsWith(".google.com"), `${from} does not exercise the gate`);
  }
  // Non-Google shapes the gate also refuses, kept separate because they would
  // be refused by the suffix test alone.
  for (const from of ["a@-google.com", "a@localhost", "a@google.com."]) {
    assert.equal(announcementIsTrusted(from, OWN), false, JSON.stringify(from));
  }
});

test("the own-domain match is exact, not a suffix", () => {
  // Not covered before, and a mutation proved it: making this `endsWith` left
  // every assertion in this file passing while `sub@mail.example.com` became
  // trusted. Anyone who can stand up a subdomain of the user's own domain is
  // usually already inside it, but "usually" is not a control.
  assert.equal(announcementIsTrusted("sub@mail.example.com", OWN), false);
  assert.equal(announcementIsTrusted("sub@x.y.example.com", OWN), false);
});

// A note on the two guards above the suffix checks, because a mutation run
// said something easy to misread. `if (!domain) return false` and the
// `ownDomain &&` in the own-domain line can each be deleted with every
// assertion in this file still passing -- they are redundant, not untested.
// An empty domain never equals an empty ownDomain through those lines
// anyway, and the hostname check now refuses "" outright, which is what
// closes the case where BOTH are gone. Deleting them would be a correctness
// bug the next reader has to re-derive, so they stay.

test("an extra recorder domain survives stray whitespace", () => {
  // Defence in depth, NOT a config bug: getConfig() already trims and
  // lowercases meetingAnnouncementDomains during the merge, so `" gong.io"`
  // in data/config.json never reaches here untrimmed. This covers a direct
  // caller. The own-domain below is the one that IS reachable from config.
  assert.equal(announcementIsTrusted("x@gong.io", OWN, [" gong.io"]), true);
  assert.equal(announcementIsTrusted("x@gong.io", OWN, ["\tGong.io\n"]), true);
});

test("an own-domain with stray whitespace still matches", () => {
  // This one IS reachable from an ordinary config file: resolveIdentity()
  // does `identity.email.split("@")[1]` with no normalisation, so
  // `"me@example.com "` in data/config.json yields the domain
  // `"example.com "`. Untrimmed, every announcement from the user's own
  // domain silently stopped unifying with nothing logged.
  assert.equal(announcementIsTrusted("a@example.com", "example.com "), true);
  assert.equal(announcementIsTrusted("a@example.com", " Example.COM"), true);
  // Still exact, not a suffix, once trimmed.
  assert.equal(announcementIsTrusted("a@mail.example.com", "example.com "), false);
});
