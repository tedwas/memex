import type { NextAuthOptions } from "next-auth";
import GoogleProvider from "next-auth/providers/google";
import { saveRefreshToken } from "@memex/shared/credentials";
// `@memex/shared/config`, NOT `/server`. The server barrel re-exports
// qmd-store, which pulls node-llama-cpp and its native .node binaries into the
// Next.js bundle and fails the web build outright. This app needs one config
// value, so it takes the narrow entry point — the same reason it imports
// `/credentials` rather than the barrel.
import { getIdentity } from "@memex/shared/config";

/**
 * This app does exactly one thing: run Google OAuth and put the refresh token
 * in the macOS Keychain. Nothing is written to SQLite, and the access token is
 * never persisted — the workers re-mint it on start.
 *
 * Seven of the Google API scopes below are read-only, and together they are a
 * single permanent read credential over mail, files, chat and calendar. That
 * is why the refresh token goes to the Keychain rather than to disk, and why
 * the query session's tool allow-list is load-bearing.
 *
 * The eighth, drive.file, is the only one that can write, and it reaches only
 * files this client created. See the comment on it below. The three OIDC
 * scopes (openid, email, profile) identify the signed-in account and grant no
 * access to data.
 */

const SCOPES = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/documents.readonly",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/chat.messages.readonly",
  "https://www.googleapis.com/auth/chat.spaces.readonly",
  // chat.memberships.readonly is deliberately NOT requested. It looks like
  // the scope that resolves sender names, and it is not: with it granted,
  // spaces.members.list returns every human member as a bare `users/<id>`
  // with no displayName. Nothing here calls that endpoint, so asking for it
  // would widen consent for a capability the code never uses.
  //
  // Names come from the People API instead, which needs the People API
  // enabled on the Cloud project as well as the directory.readonly scope
  // below.
  "https://www.googleapis.com/auth/directory.readonly",
  "https://www.googleapis.com/auth/calendar.readonly",
  // The ONLY write scope, and deliberately the narrowest one Google offers:
  // drive.file grants access to files this OAuth client itself created and
  // nothing else. It cannot read, modify or delete anything already in Drive —
  // so `pnpm sync backup` can write memex-backup/ and is structurally
  // incapable of touching the corpus it just backed up. Full `drive` would
  // have been one word shorter and a standing risk.
  "https://www.googleapis.com/auth/drive.file",
].join(" ");

export const authOptions: NextAuthOptions = {
  providers: [
    GoogleProvider({
      clientId: process.env.GOOGLE_CLIENT_ID ?? "",
      clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? "",
      authorization: {
        params: {
          scope: SCOPES,
          // Both are required to be handed a refresh token at all.
          access_type: "offline",
          prompt: "consent",
        },
      },
    }),
  ],
  session: { strategy: "jwt" },
  callbacks: {
    /**
     * Only the account this install belongs to may complete the flow.
     *
     * Without this check, anyone who reaches the sign-in page could complete
     * the flow with their own Google account, overwrite the Keychain refresh
     * token, and the next `pnpm sync:all` would index THEIR mailbox onto this
     * machine -- under the owner's identity, with no sign that the account had
     * changed.
     *
     * `apps/web/package.json` already binds the dev server to 127.0.0.1, so
     * this is defence in depth rather than the only thing standing in the way.
     * It also catches the likelier case: signing in with the wrong account of
     * your own, which otherwise looks like a successful setup until the corpus
     * fills with the wrong mailbox.
     *
     * Compared against data/config.json's identity.email, which setup writes.
     * If identity is unset (getIdentity throws rather than guessing), the only
     * safe answer is to refuse: an unconfigured install cannot tell whose
     * account this is supposed to be.
     */
    async signIn({ profile }) {
      const email = profile?.email?.toLowerCase();
      if (!email) return false;
      let expected: string;
      try {
        expected = getIdentity().email.toLowerCase();
      } catch {
        console.error(
          "[auth] identity.email is not set in data/config.json — refusing sign-in. " +
            "Run `pnpm bootstrap` first, then restart this dev server: config is " +
            "read once per process, so a run that started before the wizard wrote " +
            "the file keeps the empty value.",
        );
        return false;
      }
      if (!expected) return false;
      if (email !== expected) {
        console.error(
          `[auth] refusing sign-in: this install belongs to ${expected}, not ${email}. ` +
            "Change identity.email in data/config.json if that is wrong, then restart " +
            "this dev server — config is read once per process.",
        );
        return false;
      }
      return true;
    },
    async jwt({ token, account }) {
      // `account` is only populated on the initial sign-in callback.
      if (account?.refresh_token) {
        try {
          saveRefreshToken(account.refresh_token);
          token.refreshTokenStored = true;
        } catch (err) {
          console.error("[auth] failed to write refresh token to Keychain:", String(err));
          token.refreshTokenStored = false;
        }
      }
      return token;
    },
    async session({ session, token }) {
      // Deliberately does not expose any token material to the browser.
      return { ...session, refreshTokenStored: token.refreshTokenStored === true };
    },
  },
};
