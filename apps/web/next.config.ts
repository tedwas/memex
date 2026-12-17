import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

// The repo keeps one `.env.local`, at the root, because the workers read it
// there and `pnpm bootstrap` writes it there. Next only looks in its own project
// directory (`apps/web`), so without this the web app starts with an empty
// GOOGLE_CLIENT_ID and sign-in fails with no useful error.
//
// `loadEnvFile` does not overwrite variables already set, so a real environment
// variable still wins over the file — the same precedence Next itself uses.
const ROOT_ENV = join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".env.local");
if (existsSync(ROOT_ENV)) {
  try {
    process.loadEnvFile(ROOT_ENV);
  } catch (err) {
    console.warn(`[web] could not read ${ROOT_ENV}: ${(err as Error).message}`);
  }
}

const nextConfig: NextConfig = {
  // @memex/shared/server pulls in better-sqlite3 (native) and node:child_process.
  // Keep them out of the bundler and require them at runtime on the server.
  serverExternalPackages: ["better-sqlite3", "@memex/shared"],
  transpilePackages: [],
};

export default nextConfig;
