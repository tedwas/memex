import {
  getDocumentsBySource,
  domainFromHeader,
  getConfig,
  getIdentity,
  upsertUnifiedMeetingsBatch,
  type DocumentMetadata,
  type MemexDocument,
  type UnifiedMeeting,
} from "@memex/shared/server";

/**
 * Correlate calendar events with their notes / transcript documents.
 *
 * PRIMARY: exact join on Drive file id. Google attaches "Notes by Gemini",
 * transcripts and recordings to the event itself, and attachments[].fileId is
 * the Drive file id — the same value stored in documents.source_id. That is an
 * exact link, not an inference.
 *
 * SECONDARY: the announcement email. Gong sends "<meeting>: Call recording and
 * analysis is ready" and Drive sends "Item shared with you: '<meeting> -
 * <timestamp> - Recording'". Both name the meeting in the subject, so an
 * unattached meeting can still be joined to the thread that announced it —
 * and for Gong that thread carries the AI summary even though the recording
 * itself lives outside Drive.
 *
 * FALLBACK: a title-similarity heuristic, for notes written by hand
 * and never attached or announced. Its thresholds are untuned guesses and it
 * matched nothing on this corpus, which is unsurprising: the real signal was
 * in the attachments all along.
 */
const TITLE_JACCARD_MIN = 0.5;
const TIME_PROXIMITY_MS = 30 * 60 * 1000;

const STOPWORDS = new Set(["the", "a", "an", "and", "or", "of", "for", "with", "to", "on", "in", "sync", "meeting", "call"]);

function tokens(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((t) => t.length > 1 && !STOPWORDS.has(t)),
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection++;
  return intersection / (a.size + b.size - intersection);
}

function parseMetadata(doc: MemexDocument): DocumentMetadata {
  try {
    return JSON.parse(doc.metadata) as DocumentMetadata;
  } catch {
    return {};
  }
}

/** Docs whose title or body looks like meeting notes or a transcript. */
const TRANSCRIPT_HINT = /\b(transcript|notes|recap|minutes|debrief)\b/i;

/** Subjects of the emails Gong and Drive send when a recording is ready. */
const ANNOUNCEMENT = /^(?:Item shared with you:\s*"?(.+?)"?\s*(?:-\s*\d{4}\/.*)?$|(.+?):\s*Call recording and analysis is ready)/i;

/** Meeting name as it appears in an announcement subject, or null. */
function announcedMeeting(subject: string): string | null {
  const m = ANNOUNCEMENT.exec(subject.trim());
  const name = (m?.[1] ?? m?.[2] ?? "").trim();
  return name.length > 3 ? name : null;
}

/**
 * Who is allowed to announce a meeting recording.
 *
 * Gmail is the one adversary-writable source here: anyone on the internet can
 * put a subject line into this corpus by sending mail. Matching the subject
 * alone meant anybody who learned a meeting title — a forwarded invite, an
 * out-of-office reply — could send `Item shared with you: "Q4 Board Review"`
 * and have their message written into `unified_meetings` as that meeting's
 * notes. Worse, the tie-break above keeps the EARLIEST message, so one sent
 * before the genuine announcement wins outright.
 *
 * Narrow blast radius — `unified_meetings` is not exposed by any MCP tool; it
 * feeds relationship edges and daily activity — so this mislabels internal
 * plumbing rather than handing attacker text to a query session as a
 * transcript. Checking the sender is still a line of code.
 *
 * Be clear about what that check is worth. It reads `From`, which is an
 * unauthenticated header: there is no SPF or DKIM signal in this pipeline, so
 * what it establishes is the CLAIMED sender. It closes the cheap forgeries —
 * `x@example.com.attacker.net`, `evilgoogle.com`, a bare mailbox list — and a
 * plainly spoofed `From: colleague@yourdomain.com` still passes it. That is
 * an accepted trade at this blast radius, not an oversight; if
 * `unified_meetings` ever reaches a query session, this needs a real
 * authentication signal first.
 */
/**
 * A registrable-looking hostname: two or more labels, no empty label.
 *
 * Two things it does NOT do, both measured, both failing closed:
 *
 *   IDN U-labels are refused. `exämple.com` and `münchen.de` do not match;
 *   the punycode A-label `xn--mller-kva.de` does. An organisation whose own
 *   domain is non-ASCII, written as a U-label in data/config.json and arriving
 *   as a U-label in `From`, silently stops unifying its own announcements.
 *   Zero of the 112 sender domains in the corpus this was measured against are
 *   IDN, so this is a trap for a future deployment rather than a live bug.
 *
 *   It runs AFTER case folding, which is not quite the same as checking the
 *   domain. `U+212A KELVIN SIGN` is the only character above ASCII whose
 *   toLowerCase() is a plain ASCII hostname character, so a `From` written
 *   `x@acme.com` with a Kelvin K in place of the `k` folds to `acme.com` and
 *   matches an own-domain of `acme.com`. That is strictly weaker than the
 *   spoof already accepted above — a plain `From: colleague@yourdomain.com`
 *   gets the same result for free — so it is recorded, not defended against.
 */
const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export function announcementIsTrusted(
  author: string | null,
  ownDomain: string,
  extraDomains: readonly string[] = [],
): boolean {
  const from = (author ?? "").toLowerCase();
  if (!from) return false;

  // ONE address parser, shared with gmail.ts's threadTrust. The previous
  // version here used `from.includes("@" + ownDomain)` and a `/@google\.com\b/`
  // regex, and both let an attacker through by prefixing:
  // `x@example.com.attacker.net` contains "@example.com", and `\b` matches
  // between the "m" and the "." so `x@google.com.attacker.net` passed the
  // Google test too. Registering one look-alike domain was enough to be read
  // as the organisation's own. domainFromHeader strips comments and quoted
  // display names and insists on a single addr-spec, so neither one -- nor a
  // bare two-address mailbox-list -- can stand in for the real address.
  const domain = domainFromHeader(from);
  if (!domain) return false;

  // google.com covers the drive-shares-noreply@ and drive-shares-dm-noreply@
  // senders too, so they need no case of their own. The old regex matched the
  // local part with no domain condition at all, which made
  // `drive-shares-noreply@attacker.net` trusted -- a local part is not a
  // credential, and anyone can choose one.
  // google.com and its subdomains: calendar-notification@google.com,
  // drive-shares-noreply@google.com, comments-noreply@docs.google.com. The
  // leading dot is what makes this safe -- `evilgoogle.com` does not end with
  // ".google.com", and `google.com.attacker.net` does not equal it.
  // domainFromHeader insists on a single addr-spec, but its character class
  // is an RFC-5322 one: it admits `%`, `$`, `!` and every C0 control that is
  // not whitespace. That is correct for parsing and wrong for a SUFFIX test.
  // `x@attacker.net%00.google.com` parses, is not a registrable hostname, and
  // ends with ".google.com" -- so the leading-dot check above passed it. It
  // was the cheaper spoof of the two: google.com publishes a DMARC reject
  // policy, and a name that resolves nowhere has no policy to violate.
  // `x@.google.com`, an empty first label, passed for the same reason.
  //
  // So a domain has to look like a hostname before any suffix test is run on
  // it: lowercase alphanumerics and hyphens, hyphens never leading or
  // trailing a label, at least two labels, no empty label.
  if (!HOSTNAME.test(domain)) return false;

  if (domain === "google.com" || domain.endsWith(".google.com")) return true;
  // .trim() as well as .toLowerCase(), for the same reason as extraDomains
  // below -- and this one is reachable from an ordinary config file.
  // resolveIdentity() does `identity.email.split("@")[1]` with no
  // normalisation, so `"me@example.com "` in data/config.json yields the
  // domain `"example.com "`, and every announcement from the user's own
  // domain silently stops unifying with nothing logged.
  const own = ownDomain.trim().toLowerCase();
  if (own && domain === own) return true;
  // Third-party recorders. Gong ships in the default; see the config key.
  //
  // Lowercased on both sides: `domain` already is, and a config entry written
  // `Gong.io` would otherwise never match — failing closed, but silently.
  //
  // Exact match, unlike google.com above: `mail.gong.io` is not trusted by an
  // entry of `gong.io`. That fails closed — a real recorder sending from a
  // subdomain is silently not unified — so if yours does, list the exact
  // sending domain. Widening this to a suffix match would mean a config entry
  // quietly trusting every subdomain a vendor ever stands up.
  // Trimmed as well as lowercased: a config entry written `" gong.io"`, one
  // stray space in data/config.json, otherwise never matches. Same silent
  // fail-closed class as the case bug that `.toLowerCase()` fixed.
  // getConfig() already trims and lowercases these during the config merge
  // (paths.ts), so on the production path this is defence in depth rather
  // than a fix. It matters for a direct caller and for the tests.
  return extraDomains.some((d) => d.trim().toLowerCase() === domain);
}

export function unifyMeetings(): number {
  // getIdentity() throws rather than defaulting, and this pass needs it only
  // to decide which meeting-announcement emails to trust. A config-less
  // install used to get a thrown "No identity configured" out of
  // `pnpm sync post-sync` -- a stack trace where a sentence belongs. Narrow,
  // because the sign-in callback also refuses without an identity, but a pass
  // that cannot run should say so and return, not blow up the pipeline.
  let ownDomain: string;
  try {
    ownDomain = getIdentity().domain;
  } catch (err) {
    console.warn(
      `[meetings] no identity configured, so announcement senders cannot be ` +
        `checked: ${err instanceof Error ? err.message : String(err)}. ` +
        `Run \`pnpm bootstrap\` or set identity in data/config.json.`,
    );
    return 0;
  }

  const events = getDocumentsBySource("google-calendar");
  const drive = getDocumentsBySource("google-drive");
  const candidates = drive.filter((d) => TRANSCRIPT_HINT.test(d.title));

  // Drive source_id IS the Google file id, so attachments join straight to it.
  const driveByFileId = new Map(drive.map((d) => [d.source_id, d]));

  // Announcement emails, keyed by the meeting name in their subject.
  const announced = new Map<string, MemexDocument>();
  const announcementDomains = getConfig().meetingAnnouncementDomains;
  let untrusted = 0;
  for (const mail of getDocumentsBySource("gmail")) {
    const name = announcedMeeting(mail.title);
    if (!name) continue;
    if (!announcementIsTrusted(mail.author, ownDomain, announcementDomains)) {
      untrusted++;
      continue;
    }
    const key = name.toLowerCase();
    const prior = announced.get(key);
    // Keep the earliest: closest to the meeting itself.
    if (!prior || (mail.doc_date ?? "") < (prior.doc_date ?? "")) announced.set(key, mail);
  }

  if (untrusted > 0) {
    console.log(
      `[meetings] ignored ${untrusted} announcement-shaped email(s) from outside ${ownDomain || "your domain"}`,
    );
  }

  const meetings: UnifiedMeeting[] = [];
  const claimed = new Set<string>();
  let exact = 0;
  let viaEmail = 0;
  let heuristic = 0;
  let attachedButNotSynced = 0;

  for (const event of events) {
    const eventTokens = tokens(event.title);
    const eventTime = event.doc_date ? Date.parse(event.doc_date) : NaN;

    // Exact: an attachment we have already synced.
    const metadataForEvent = parseMetadata(event);
    let linked: MemexDocument | null = null;
    for (const attachment of metadataForEvent.attachments ?? []) {
      // Prefer a document over a recording or chat log.
      const hit = driveByFileId.get(attachment.fileId);
      if (hit) {
        linked = hit;
        break;
      }
      attachedButNotSynced++;
    }

    let best: { doc: MemexDocument; score: number } | null =
      linked ? { doc: linked, score: 1 } : null;
    if (linked) exact++;

    // Secondary: an email announcing this meeting's recording.
    if (!linked) {
      const mail = announced.get(event.title.trim().toLowerCase());
      if (mail) {
        best = { doc: mail, score: 0.9 };
        viaEmail++;
      }
    }

    // Last resort: title similarity, only when nothing linked this meeting.
    if (!best) {
      let fallback: { doc: MemexDocument; score: number } | null = null;
      for (const doc of candidates) {
        if (claimed.has(doc.id)) continue;
        const score = jaccard(eventTokens, tokens(doc.title));
        if (score < TITLE_JACCARD_MIN) continue;

        if (!Number.isNaN(eventTime) && doc.doc_date) {
          const delta = Math.abs(Date.parse(doc.doc_date) - eventTime);
          if (Number.isFinite(delta) && delta > TIME_PROXIMITY_MS) continue;
        }
        if (!fallback || score > fallback.score) fallback = { doc, score };
      }
      if (fallback) {
        best = fallback;
        heuristic++;
      }
    }

    if (best) claimed.add(best.doc.id);

    const metadata = metadataForEvent;
    meetings.push({
      meeting_id: event.id,
      title: event.title,
      start_time: event.doc_date,
      end_time: null,
      calendar_event_id: event.source_id,
      transcript_doc_id: best?.doc.id ?? null,
      participants: JSON.stringify(metadata.participants ?? []),
      location: null,
      notes_url: best?.doc.url ?? null,
    });
  }

  const written = upsertUnifiedMeetingsBatch(meetings);
  console.log(
    `[meeting-unifier] ${written} meetings — ${exact} by attachment file id, ` +
      `${viaEmail} by announcement email, ${heuristic} by title similarity`,
  );
  if (attachedButNotSynced > 0) {
    console.log(
      `[meeting-unifier] ${attachedButNotSynced} attachments reference Drive files not in the ` +
        "corpus (outside the retention window, or a MIME type the allowlist excludes)",
    );
  }
  return written;
}
