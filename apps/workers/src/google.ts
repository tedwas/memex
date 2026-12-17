import { getRefreshToken } from "@memex/shared/server";
import { google } from "googleapis";
import type { OAuth2Client } from "google-auth-library";

/**
 * One OAuth client for all four agents.
 *
 * The client is given the REFRESH token, not a bare access token, so
 * google-auth-library re-mints transparently as needed. That matters because
 * access tokens live exactly one hour: an earlier version set a static access
 * token here and the Drive backfill died at 60 min 4s with "Request had
 * invalid authentication credentials", having reached only seven months of
 * history. Every run shorter than an hour had hidden the bug.
 *
 * Nothing is written to disk — the refresh token is read from the Keychain and
 * the access tokens the library mints stay in memory.
 */
export async function googleClient(): Promise<OAuth2Client> {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error("GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not set (see .env.local).");
  }

  const refreshToken = getRefreshToken();
  if (!refreshToken) {
    throw new Error(
      "No refresh token in the Keychain. Run `pnpm dev:web` and sign in at " +
        "http://localhost:3000 to grant access.",
    );
  }

  const auth = new google.auth.OAuth2(clientId, clientSecret);
  auth.setCredentials({ refresh_token: refreshToken });
  // Prime it so a bad grant fails loudly at startup, not 100k documents in.
  await auth.getAccessToken();
  return auth;
}

export async function driveClient() {
  return google.drive({ version: "v3", auth: await googleClient() });
}

export async function docsClient() {
  return google.docs({ version: "v1", auth: await googleClient() });
}

export async function gmailClient() {
  return google.gmail({ version: "v1", auth: await googleClient() });
}

export async function chatClient() {
  return google.chat({ version: "v1", auth: await googleClient() });
}

export async function calendarClient() {
  return google.calendar({ version: "v3", auth: await googleClient() });
}

/** The signed-in user's own address — used to decide Gmail's trust tier. */
let cachedProfile: { email: string; domain: string } | null = null;

export async function getOwnAddress(): Promise<{ email: string; domain: string }> {
  if (cachedProfile) return cachedProfile;
  const gmail = await gmailClient();
  const profile = await gmail.users.getProfile({ userId: "me" });
  const email = (profile.data.emailAddress ?? "").toLowerCase();
  cachedProfile = { email, domain: email.split("@")[1] ?? "" };
  return cachedProfile;
}
