import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureSharedIsBuilt } from "./testing/shared-build.js";

/**
 * The Chat name cache.
 *
 * Chat never returns `displayName` for a human member — always a bare
 * `users/<id>` — so every sender name in the corpus comes from the People API
 * through this cache, with a 30-day TTL. Two bugs made the TTL meaningless:
 * the read path queried `users/<id>` against a table keyed on the bare id and
 * matched nothing, and the upsert wrote NULL over a name cached earlier.
 *
 * These run in child processes: PROJECT_ROOT resolves when @memex/shared
 * loads, so MEMEX_ROOT has to be set before node starts.
 */
ensureSharedIsBuilt();

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const sandboxes: string[] = [];
after(() => {
  for (const s of sandboxes) rmSync(s, { recursive: true, force: true });
});

function run(bodyLines: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "memex-directory-test-"));
  sandboxes.push(root);
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(
    join(root, "data", "config.json"),
    JSON.stringify({ timezone: "America/New_York" }),
  );
  const script = join(root, "probe.mjs");
  const dirUrl = import.meta.url.replace("directory.test.ts", "directory.ts");
  writeFileSync(
    script,
    [
      `const d = await import(${JSON.stringify(dirUrl)});`,
      ...bodyLines,
      'process.stdout.write("OUT:" + JSON.stringify(out));',
    ].join("\n"),
  );
  const res = spawnSync(process.execPath, ["--import", "tsx", script], {
    env: { ...process.env, MEMEX_ROOT: root },
    encoding: "utf8",
    cwd: PACKAGE_DIR,
  });
  const marker = res.stdout.indexOf("OUT:");
  assert.ok(marker >= 0, `child failed: ${res.stderr || res.stdout}`);
  return res.stdout.slice(marker + 4);
}

test("a name cached under the bare id is found when asked for with the users/ prefix", () => {
  // prefetchNames passes Chat's spelling. Keyed only on the bare id, the
  // lookup matched nothing and every sync re-fetched every sender.
  const out = JSON.parse(
    run([
      "d.__cacheForTest('abc123', 'Ada Okafor', 'ada@example.com');",
      "const m = d.cachedNames(['users/abc123']);",
      "const out = { prefixed: m.get('users/abc123') ?? null, bare: m.get('abc123') ?? null };",
    ]),
  ) as { prefixed: string | null; bare: string | null };

  assert.equal(out.prefixed, "Ada Okafor", "the spelling the caller asked with must resolve");
  assert.equal(out.bare, "Ada Okafor", "and so must the bare id");
});

test("a later blank response does not erase a name already cached", () => {
  // For a departed user the name cannot be fetched again, so overwriting it
  // with NULL loses it permanently.
  const out = JSON.parse(
    run([
      "d.__cacheForTest('abc123', 'Ada Okafor', 'ada@example.com');",
      "d.__cacheForTest('abc123', null, null);",
      "const m = d.cachedNames(['users/abc123']);",
      "const out = { name: m.get('users/abc123') ?? null };",
    ]),
  ) as { name: string | null };

  assert.equal(out.name, "Ada Okafor");
});

test("both spellings resolve when the caller asks with both", () => {
  // `bare` mapped each id to ONE asked spelling, so whichever came second
  // won and the other was reported as uncached — a re-fetch per sync for a
  // name already in the table.
  const out = JSON.parse(
    run([
      "d.__cacheForTest('abc123', 'Ada Okafor', 'ada@example.com');",
      "const m = d.cachedNames(['users/abc123', 'abc123']);",
      "const out = { prefixed: m.get('users/abc123') ?? null, bare: m.get('abc123') ?? null };",
    ]),
  ) as { prefixed: string | null; bare: string | null };

  assert.equal(out.prefixed, "Ada Okafor");
  assert.equal(out.bare, "Ada Okafor");
});
