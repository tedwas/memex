import { getServerSession } from "next-auth";
import { hasRefreshToken } from "@memex/shared/credentials";
import { authOptions } from "../auth-options";
import { SignInButton } from "./sign-in-button";

export const dynamic = "force-dynamic";

export default async function Home() {
  // Checks for the Keychain item's existence only — never reads the secret.
  const connected = hasRefreshToken();

  // Existence is NOT success. credentials.ts verifies by reading the value
  // back, and when that check fails the item is left in the Keychain holding
  // the WRONG value — so hasRefreshToken() still returns true and this page
  // used to render a green "Connected" for a credential that never stored.
  // auth-options.ts computed exactly this signal and nothing read it.
  const session = (await getServerSession(authOptions)) as
    | ({ refreshTokenStored?: boolean } | null)
    | undefined;
  const storeFailed = session != null && session.refreshTokenStored === false;

  return (
    <main className="mx-auto flex min-h-screen max-w-xl flex-col justify-center gap-6 px-6">
      <div>
        <h1 className="text-2xl font-semibold">memex</h1>
        <p className="mt-1 text-sm text-neutral-400">
          Local knowledge system over your Google Workspace data.
        </p>
      </div>

      {storeFailed ? (
        <div className="rounded-lg border border-red-800 bg-red-950/40 p-4">
          <p className="font-medium text-red-300">Sign-in worked, but the token was not stored</p>
          <p className="mt-1 text-sm text-neutral-300">
            Google returned a refresh token and writing it to the Keychain failed its read-back
            check, so whatever is under{" "}
            <code className="text-neutral-100">memex-google-oauth</code> cannot be trusted. Sync
            will fail. The server log for this request names the underlying error.
          </p>
          <div className="mt-4">
            <SignInButton label="Try again" />
          </div>
        </div>
      ) : connected ? (
        <div className="rounded-lg border border-emerald-800 bg-emerald-950/40 p-4">
          <p className="font-medium text-emerald-300">Connected</p>
          <p className="mt-1 text-sm text-neutral-300">
            A refresh token is stored in the macOS Keychain under{" "}
            <code className="text-neutral-100">memex-google-oauth</code>. You can close this
            page and run <code className="text-neutral-100">pnpm sync:all --limit 50</code> from
            the project root.
          </p>
          <p className="mt-3 text-xs text-neutral-500">
            Revoke access any time at myaccount.google.com/permissions.
          </p>

          {/*
            A connected state still needs a way back through consent. Scopes
            change between versions, and a token only ever carries the scopes
            it was issued with, so without this the only re-consent path is
            hand-editing the Keychain.
          */}
          <div className="mt-5 border-t border-neutral-800 pt-4">
            <p className="text-sm text-neutral-400">
              Granting new scopes, or the token stopped working? Re-running
              consent overwrites the Keychain item.
            </p>
            <div className="mt-3">
              <SignInButton label="Re-authenticate with Google" />
            </div>
          </div>
        </div>
      ) : (
        <div className="rounded-lg border border-neutral-800 bg-neutral-900 p-4">
          <p className="text-sm text-neutral-300">
            Sign in to grant read-only access to Drive, Docs, Gmail, Chat, Calendar and your
            Workspace directory, plus <code>drive.file</code> — a write scope limited to files
            this app itself creates, which is the backup folder and nothing else. The refresh
            token goes straight to the macOS Keychain; nothing is written to the database.
          </p>
          <div className="mt-4">
            <SignInButton />
          </div>
        </div>
      )}
    </main>
  );
}
