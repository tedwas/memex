import { getDB, getValidGoogleAccessToken } from "@memex/shared/server";

/**
 * Resolve Chat user ids (`users/<numeric>`) to display names.
 *
 * Why this exists rather than reading Chat's own field: the Chat API never
 * populates `displayName` for HUMAN members. Verified against the live API —
 * `spaces.members.list` (even with chat.memberships.readonly granted and
 * showGroups set) returns nothing but `{name, type}`, and USER_MENTION
 * annotations are the same. There is no join key anywhere else in the corpus:
 * Calendar and Gmail give names and emails, Chat gives opaque numeric ids, and
 * nothing carries both.
 *
 * The People API does carry both, keyed by the same Workspace user id. It
 * needs two things this project did not start with: the API enabled on the
 * Cloud project, and the directory.readonly scope. Both failures are caught
 * and disable the resolver for the run rather than breaking the sync.
 */

const BATCH_SIZE = 200; // People API batchGet limit
const CACHE_TTL_DAYS = 30;

let resolverDisabled: string | null = null;

function ensureTable(): void {
  getDB().exec(`
    CREATE TABLE IF NOT EXISTS directory_cache (
      user_id TEXT PRIMARY KEY,
      display_name TEXT,
      email TEXT,
      fetched_at TEXT NOT NULL
    )
  `);
}

export function cachedNames(ids: string[]): Map<string, string> {
  if (ids.length === 0) return new Map();
  ensureTable();
  const stale = new Date(Date.now() - CACHE_TTL_DAYS * 86_400_000).toISOString();
  const out = new Map<string, string>();
  // Callers pass Chat's own spelling, `users/<id>`; the table is keyed on the
  // bare id (the write path strips `people/` off the People API's resource
  // name). Querying the prefixed form matched NOTHING, so CACHE_TTL_DAYS had
  // no effect for the only caller that uses this: every Chat sync re-fetched
  // every sender from the People API, and on an account without that API
  // enabled the warning reprinted every run. cachedEmails() emits both
  // spellings, which is why the email half worked and hid this.
  //
  // Every spelling the caller asked with is kept, not just the last one: a
  // caller that passes both `users/123` and `123` used to get only one of
  // them back and re-fetch the other.
  const bare = new Map<string, string[]>();
  for (const id of ids) {
    const key = id.replace(/^users\//, "");
    const asked = bare.get(key);
    if (asked) asked.push(id);
    else bare.set(key, [id]);
  }
  const lookup = [...bare.keys()];
  for (let i = 0; i < lookup.length; i += 300) {
    const chunk = lookup.slice(i, i + 300);
    const rows = getDB()
      .prepare(
        `SELECT user_id, display_name FROM directory_cache
         WHERE fetched_at > ? AND display_name IS NOT NULL
           AND user_id IN (${chunk.map(() => "?").join(",")})`,
      )
      .all(stale, ...chunk) as { user_id: string; display_name: string }[];
    // Keyed back under the spelling the caller asked with, AND the bare id,
    // so either works.
    for (const row of rows) {
      out.set(row.user_id, row.display_name);
      for (const asked of bare.get(row.user_id) ?? []) out.set(asked, row.display_name);
    }
  }
  return out;
}

/**
 * Ids we asked about inside the TTL and got NOTHING back for.
 *
 * The write path deliberately stores a row with a NULL display_name to record
 * "we asked and got nothing" -- that is what fetched_at is for, and the
 * COALESCE below says so. But `cachedNames` filters those rows out, because it
 * returns names, so `resolveUserNames` read "no name" as "not cached" and the
 * TTL never applied to them: every Chat sync re-fetched every unresolvable id,
 * for ever. Those ids skew old and never become resolvable -- departed
 * employees whose directory entry is gone, and external participants, who
 * `directory.readonly` cannot see at all.
 *
 * The cost is not just wasted calls. The first non-OK response sets
 * `resolverDisabled` for the rest of the run, so a 429 provoked by those
 * pointless lookups takes sender-name resolution down with it.
 */
function cachedBlanks(ids: string[]): Set<string> {
  const out = new Set<string>();
  if (ids.length === 0) return out;
  ensureTable();
  const stale = new Date(Date.now() - CACHE_TTL_DAYS * 86_400_000).toISOString();
  // Same `users/` normalisation as cachedNames: the table is keyed on the bare
  // id, and querying the prefixed form matches nothing.
  const bare = new Map<string, string[]>();
  for (const id of ids) {
    const key = id.replace(/^users\//, "");
    const asked = bare.get(key);
    if (asked) asked.push(id);
    else bare.set(key, [id]);
  }
  const lookup = [...bare.keys()];
  for (let i = 0; i < lookup.length; i += 300) {
    const chunk = lookup.slice(i, i + 300);
    const rows = getDB()
      .prepare(
        `SELECT user_id FROM directory_cache
         WHERE fetched_at > ? AND display_name IS NULL
           AND user_id IN (${chunk.map(() => "?").join(",")})`,
      )
      .all(stale, ...chunk) as { user_id: string }[];
    for (const row of rows) {
      out.add(row.user_id);
      for (const asked of bare.get(row.user_id) ?? []) out.add(asked);
    }
  }
  return out;
}

/**
 * Look up any ids not already cached. Returns id -> display name for
 * everything known, cached or freshly fetched.
 */
export async function resolveUserNames(userIds: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(userIds.filter(Boolean))];
  const resolved = cachedNames(unique);
  // A blank row inside the TTL means "asked, nothing there" -- not "unknown".
  const knownBlank = cachedBlanks(unique);
  const missing = unique.filter((id) => !resolved.has(id) && !knownBlank.has(id));
  if (missing.length === 0 || resolverDisabled) return resolved;

  const token = await getValidGoogleAccessToken();
  ensureTable();
  const upsert = getDB().prepare(
    `INSERT INTO directory_cache (user_id, display_name, email, fetched_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       -- COALESCE, not a plain assignment. A response that omits names or
       -- emailAddresses wrote NULL over a value cached on an earlier run, and
       -- for a departed user that value cannot be fetched again. A blank row
       -- still records that we asked and got nothing, which is what
       -- fetched_at is for.
       display_name = COALESCE(excluded.display_name, directory_cache.display_name),
       email        = COALESCE(excluded.email, directory_cache.email),
       fetched_at   = excluded.fetched_at`,
  );

  for (let i = 0; i < missing.length; i += BATCH_SIZE) {
    const batch = missing.slice(i, i + BATCH_SIZE);
    const params = new URLSearchParams();
    for (const id of batch) params.append("resourceNames", `people/${id.replace("users/", "")}`);
    params.append("personFields", "names,emailAddresses");

    const res = await fetch(`https://people.googleapis.com/v1/people:batchGet?${params}`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      const message = body.error?.message ?? `HTTP ${res.status}`;
      resolverDisabled = message;
      console.warn(
        `[directory] Chat sender names not resolved — ${message.slice(0, 140)}\n` +
          "            Enable the People API on the Cloud project and grant\n" +
          "            directory.readonly, then re-consent. Falling back to users/<id>.",
      );
      return resolved;
    }

    const data = (await res.json()) as {
      responses?: {
        requestedResourceName?: string;
        person?: {
          names?: { displayName?: string }[];
          emailAddresses?: { value?: string }[];
        };
      }[];
    };

    const writeAll = getDB().transaction(() => {
      const now = new Date().toISOString();
      for (const entry of data.responses ?? []) {
        const id = (entry.requestedResourceName ?? "").replace("people/", "");
        const name = entry.person?.names?.[0]?.displayName ?? null;
        const email = entry.person?.emailAddresses?.[0]?.value ?? null;
        if (!id) continue;
        // A null name must not clobber a good one. The upsert's
        // `SET display_name = excluded.display_name` happily writes NULL over
        // a name cached on an earlier run, so a single response that omits
        // `names` undoes work that cannot be redone for a departed user.
        upsert.run(id, name, email, now);
        // Cache under both spellings so callers can key on either.
        if (name) {
          resolved.set(id, name);
          resolved.set(`users/${id}`, name);
        }
      }
    });
    writeAll();
  }

  return resolved;
}

/**
 * Write one cache row directly. Tests only — the real write path goes through
 * the People API, and the two bugs this exists to pin (the key spelling and a
 * null overwriting a good name) are both in the SQL, not in the fetch.
 */
export function __cacheForTest(userId: string, name: string | null, email: string | null): void {
  ensureTable();
  getDB()
    .prepare(
      `INSERT INTO directory_cache (user_id, display_name, email, fetched_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         display_name = COALESCE(excluded.display_name, directory_cache.display_name),
         email        = COALESCE(excluded.email, directory_cache.email),
         fetched_at   = excluded.fetched_at`,
    )
    .run(userId, name, email, new Date().toISOString());
}

/** id -> email, for stitching Chat participants into the people graph. */
export function cachedEmails(): Map<string, string> {
  ensureTable();
  const rows = getDB()
    .prepare("SELECT user_id, email FROM directory_cache WHERE email IS NOT NULL")
    .all() as { user_id: string; email: string }[];
  return new Map(rows.flatMap((r) => [[r.user_id, r.email] as const, [`users/${r.user_id}`, r.email] as const]));
}
