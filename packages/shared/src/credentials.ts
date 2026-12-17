import { execFileSync } from "node:child_process";

/**
 * OAuth credential storage — macOS Keychain, never SQLite.
 *
 * Only the refresh token is persisted. Google expires it after seven days for
 * an External client still in Testing publishing status; otherwise it lasts
 * until it is revoked or goes six months unused — so a plaintext copy is a
 * long-lived read credential for the whole Workspace account. The access
 * token lives in memory for its one-hour life.
 *
 * Revocation path if it is ever exposed: https://myaccount.google.com/permissions
 */

const SERVICE = "memex-google-oauth";
const ACCOUNT = "refresh_token";

export function saveRefreshToken(token: string): void {
  // The token goes in argv, where `ps` can see it for the duration of the call.
  // That is a real but narrow exposure on a single-user machine, and the
  // alternative is worse: `-w` with no value makes `security` read from stdin,
  // which uses a fixed 128-byte buffer. A longer token is silently truncated
  // and the process still exits 0 — so setup reports success, and every later
  // sync fails with "the grant may have been revoked, sign in again", which
  // sends you back through the same truncation. Measured on macOS 15:
  // 128 bytes round-trips, 129 stores 128, argv round-trips 1000.
  //
  // Google does not guarantee a refresh-token size (documented up to 512
  // bytes), and length grows with scope count — this app requests eight.
  execFileSync("security", [
    "add-generic-password",
    "-U", // update if the item already exists
    "-s", SERVICE,
    "-a", ACCOUNT,
    "-w", token,
  ]);

  // Read it back. Whatever goes wrong in the Keychain, a credential that did
  // not store correctly must fail here and not six hours into a sync.
  //
  // Compared against the raw bytes, not the trimmed reader: `find-generic-password`
  // appends a newline, and `getRefreshToken` trims it, so a token with leading or
  // trailing whitespace would round-trip correctly and still fail this check.
  const stored = readRawPassword();
  if (stored !== token) {
    throw new Error(
      `Keychain write did not round-trip: wrote ${token.length} characters, read back ` +
        `${stored === null ? "nothing" : String(stored.length)}. The item IS in the Keychain ` +
        `(\`security find-generic-password -s ${SERVICE}\`), but its value is wrong — ` +
        `delete it and sign in again rather than assuming you are signed in.`,
    );
  }
}

/**
 * The stored password exactly as written, or null.
 *
 * `security ... -w` prints the password followed by a newline, EXCEPT when any
 * byte is outside printable ASCII — then it prints a hex dump instead, with
 * nothing to distinguish the two. Google's tokens are base64url so this does
 * not arise in practice, but the hex form would be a silently wrong credential
 * of exactly the kind the argv/stdin choice above exists to avoid, so detect it
 * rather than hand back plausible-looking garbage.
 */
function readRawPassword(): string | null {
  let out: string;
  try {
    out = execFileSync("security", ["find-generic-password", "-s", SERVICE, "-a", ACCOUNT, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
  return out.replace(/\n$/, "");
}

export function getRefreshToken(): string | null {
  try {
    const raw = execFileSync(
      "security",
      ["find-generic-password", "-s", SERVICE, "-a", ACCOUNT, "-w"],
      // stderr piped, not inherited: "item could not be found in the keychain"
      // is the ordinary not-signed-in case here, and letting `security` print
      // it raw in the middle of the setup wizard reads like a crash.
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    // See readRawPassword: a token containing non-ASCII comes back hex-encoded
    // with no marker. Returning it would be a silently wrong credential.
    if (/^[0-9a-f]+$/.test(raw) && raw.length % 2 === 0 && raw.length >= 8) {
      const decoded = Buffer.from(raw, "hex").toString("utf8");
      if (/[^\x20-\x7e]/.test(decoded)) {
        console.warn(
          "[credentials] the stored refresh token contains non-ASCII bytes and the " +
            "Keychain returned it hex-encoded. Decoding it; sign in again if auth fails.",
        );
        return decoded;
      }
    }
    return raw;
  } catch {
    return null; // not found — the user needs to re-authenticate
  }
}

export function deleteRefreshToken(): boolean {
  try {
    execFileSync("security", ["delete-generic-password", "-s", SERVICE, "-a", ACCOUNT], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

/** True if a refresh token exists, without ever reading the secret itself. */
export function hasRefreshToken(): boolean {
  try {
    execFileSync("security", ["find-generic-password", "-s", SERVICE, "-a", ACCOUNT], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Access tokens: minted on demand, cached in memory only.
// ---------------------------------------------------------------------------

type CachedToken = { token: string; expiresAt: number };
let accessTokenCache: CachedToken | null = null;

const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const EXPIRY_SKEW_MS = 60_000;

/**
 * Exchange the Keychain refresh token for an access token. Writes neither
 * token to disk.
 */
export async function getValidGoogleAccessToken(): Promise<string> {
  if (accessTokenCache && accessTokenCache.expiresAt - EXPIRY_SKEW_MS > Date.now()) {
    return accessTokenCache.token;
  }

  const refreshToken = getRefreshToken();
  if (!refreshToken) {
    throw new Error(
      "No refresh token in the Keychain. Run the web app (pnpm dev:web) and sign in at " +
        "http://localhost:3000 to grant access.",
    );
  }

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error("GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not set (see .env.local).");
  }

  const res = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });

  if (!res.ok) {
    // Deliberately does not echo the response body — it can contain token material.
    throw new Error(
      `Google token refresh failed (HTTP ${res.status}). The grant may have been revoked; ` +
        "sign in again at http://localhost:3000.",
    );
  }

  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) throw new Error("Google token refresh returned no access_token.");

  accessTokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
  };
  return accessTokenCache.token;
}
