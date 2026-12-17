import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureSharedIsBuilt } from "./testing/shared-build.js";

/**
 * The two properties that make "nothing leaves this machine" true for the HTTP
 * transport, both of which are otherwise asserted by nothing but a comment:
 *
 *   1. the listener binds 127.0.0.1, not every interface;
 *   2. the transport pins the Host header, so a page that rebound its own
 *      hostname to 127.0.0.1 cannot read the corpus through your browser.
 *
 * Neither is observable from inside the process that owns the server, so this
 * runs the real `startHttp` in a child and probes it over a real socket. A
 * child rather than an import, for the reason backup.test.ts spells out:
 * PROJECT_ROOT resolves once when @memex/shared loads and getConfig() caches,
 * so MEMEX_ROOT has to be set before the module graph exists.
 *
 * `startHttp` logs `http://127.0.0.1:<port>` unconditionally, so that line is
 * not evidence of anything — these assertions go to the socket instead.
 */

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_URL = import.meta.url.replace("mcp-http.test.ts", "mcp-server.ts");

ensureSharedIsBuilt();

const sandbox = mkdtempSync(join(tmpdir(), "memex-mcp-http-test-"));
mkdirSync(join(sandbox, "data", "notes"), { recursive: true });
writeFileSync(join(sandbox, "data", "config.json"), "{}");

/** A port this test picked. Never 8182: a developer's real server lives there. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => (port ? resolve(port) : reject(new Error("no port"))));
    });
  });
}

let child: ChildProcess | undefined;
let port = 0;

before(async () => {
  port = await freePort();

  const script = join(sandbox, "serve.mjs");
  writeFileSync(
    script,
    [
      `const { startHttp } = await import(${JSON.stringify(SERVER_URL)});`,
      "await startHttp(Number(process.argv[2]));",
      'process.stdout.write("READY\\n");',
    ].join("\n"),
  );

  child = spawn(process.execPath, ["--import", "tsx", script, String(port)], {
    cwd: PACKAGE_DIR,
    env: { ...process.env, MEMEX_ROOT: sandbox },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let out = "";
  let err = "";
  child.stdout?.on("data", (c: Buffer) => (out += c.toString()));
  child.stderr?.on("data", (c: Buffer) => (err += c.toString()));

  const deadline = Date.now() + 60_000;
  while (!out.includes("READY")) {
    if (child.exitCode !== null) throw new Error(`server exited early:\n${out}\n${err}`);
    if (Date.now() > deadline) throw new Error(`server never started:\n${out}\n${err}`);
    await new Promise((r) => setTimeout(r, 50));
  }
});

after(() => {
  // By pid, and unconditionally: a listening socket keeps the child alive
  // forever, so a failed assertion above must not leak a server holding a port.
  if (child?.pid !== undefined && child.exitCode === null) child.kill("SIGKILL");
  rmSync(sandbox, { recursive: true, force: true });
});

const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "host-header-test", version: "0" },
  },
});

/**
 * POST an initialize request with a Host header of our choosing.
 *
 * node:http, not fetch: `Host` is a forbidden header name under the fetch
 * spec, so undici silently replaces it with the connected authority and the
 * rebinding case could never be expressed.
 */
function postInitialize(host: string): Promise<{ status: number; body: string }> {
  return post(host, INITIALIZE);
}

/** POST an arbitrary body, with a Host of our choosing and no session id. */
function post(host: string, payload: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          host,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "content-length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.setTimeout(15_000, () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end(payload);
  });
}

test("the HTTP transport listens on loopback only, never on every interface", () => {
  const res = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fn"], {
    encoding: "utf8",
  });
  const addresses = (res.stdout ?? "")
    .split("\n")
    .filter((line) => line.startsWith("n"))
    .map((line) => line.slice(1));

  // Without this the test passes for a server that is not running at all, and
  // for an lsof that printed nothing — which is the shape of a vacuous pass.
  assert.ok(
    addresses.length > 0,
    `nothing is listening on port ${port}, so this proves nothing about the bind address ` +
      `(lsof status ${res.status}, stderr: ${res.stderr ?? ""})`,
  );

  const exposed = addresses.filter((a) => !a.startsWith("127.0.0.1:") && !a.startsWith("[::1]:"));
  assert.deepEqual(
    exposed,
    [],
    `the corpus is bound to ${exposed.join(", ")} — reachable from the LAN. ` +
      `http.listen() must be given the "127.0.0.1" host argument; the log line says ` +
      `127.0.0.1 whether or not it is.`,
  );
});

test("a rebound Host header is refused, so a web page cannot read the corpus", async () => {
  const rebound = await postInitialize("evil.example.com");

  assert.equal(
    rebound.status,
    403,
    `POST /mcp with Host: evil.example.com returned ${rebound.status}, not 403. ` +
      `DNS rebinding protection is off: a page you merely visited can resolve its own ` +
      `hostname to 127.0.0.1, which the browser treats as same-origin, and read everything. ` +
      `Body: ${rebound.body.slice(0, 300)}`,
  );
  assert.match(
    rebound.body,
    /Invalid Host header/,
    `refused, but not by the Host check — body: ${rebound.body.slice(0, 300)}`,
  );
});

test("the same request from a loopback Host is accepted", async () => {
  // The control for the test above: without it, a server that 403s everything
  // (or one whose request shape this test gets wrong) would look like a pass.
  const ok = await postInitialize(`127.0.0.1:${port}`);

  assert.equal(ok.status, 200, `a legitimate initialize was refused: ${ok.body.slice(0, 300)}`);
  assert.match(ok.body, /"serverInfo"/, `no initialize result came back: ${ok.body.slice(0, 300)}`);
});

const GUARD_MESSAGE = /Send an initialize request first/;

test("a sessionless request that is not an initialize is refused before a transport is built", async () => {
  // The guard exists to stop paying for a transport and a Server on a request
  // the SDK will reject a moment later anyway. `query.sh` probes the port on
  // every launch, and each probe used to leak both: `onsessioninitialized`
  // fires only for `initialize`, so `onclose` had nothing registered to clean.
  const res = await post(
    `127.0.0.1:${port}`,
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  );

  assert.equal(
    res.status,
    400,
    `tools/list with no session id returned ${res.status}, not 400 — the guard is gone, ` +
      `so every probe builds a transport and a Server that nothing ever closes. ` +
      `Body: ${res.body.slice(0, 300)}`,
  );
  assert.match(res.body, GUARD_MESSAGE, `refused, but not by the guard: ${res.body.slice(0, 300)}`);
});

test("a batched initialize is not mistaken for a sessionless non-initialize", async () => {
  // The SDK accepts a JSON-RPC array whose elements include an initialize
  // (`messages.some(isInitializeRequest)`), so a guard that tests the raw body
  // would 400 a batch that used to work. Batching left the spec in 2025-06-18
  // and Claude Code sends a bare object, so this pins the contract rather than
  // a live client — which is exactly why nothing else would catch it.
  const res = await post(`127.0.0.1:${port}`, `[${INITIALIZE}]`);

  assert.doesNotMatch(
    res.body,
    GUARD_MESSAGE,
    `a batched initialize was turned away by the sessionless guard (status ${res.status}). ` +
      `The guard has to match the SDK and check every element of an array. ` +
      `Body: ${res.body.slice(0, 300)}`,
  );
});
