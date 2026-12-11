"use strict";

// Hermetic tests for the agent-browser plugin protocol handling.
// No network and no deps: the bin is spawned as a subprocess and, where an
// HTTP call is expected, TINYFISH_BROWSER_API_URL points at a local mock
// server that records the outgoing request. Run with `npm test` (`node --test`).

const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { spawn } = require("node:child_process");
const http = require("node:http");
const path = require("node:path");

const BIN = path.join(__dirname, "..", "bin", "plugin.js");
const PROTOCOL = "agent-browser.plugin.v1";
const SID = "tf-00000000-0000-4000-8000-000000000000";

let server;
let baseUrl;
let lastReq;

before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let parsed = null;
      if (body) {
        try {
          parsed = JSON.parse(body);
        } catch {
          /* leave null */
        }
      }
      lastReq = { method: req.method, url: req.url, key: req.headers["x-api-key"], body: parsed };
      res.setHeader("content-type", "application/json");
      if (req.headers["x-api-key"] === "bad") {
        res.statusCode = 401;
        return res.end(
          JSON.stringify({
            error: { code: "INVALID_API_KEY", message: "Invalid or expired API key" },
            request_id: "req-1",
          })
        );
      }
      if (req.method === "POST" && req.url === "/") {
        // timeout_seconds 999 simulates a malformed response (cdp_url, no session_id)
        const noId = parsed && parsed.timeout_seconds === 999;
        res.statusCode = 201;
        return res.end(
          JSON.stringify({
            ...(noId ? {} : { session_id: SID }),
            cdp_url: `wss://mock.tinyfish.io/${SID}`,
            base_url: `https://mock.tinyfish.io/${SID}`,
          })
        );
      }
      if (req.method === "DELETE" && req.url.startsWith("/tf-")) {
        res.statusCode = 204;
        return res.end();
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "not found" } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

// Spawn the bin with a clean env (no inherited TINYFISH_* unless overridden).
function run(envelope, extraEnv = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("TINYFISH_")) delete env[k];
  Object.assign(env, extraEnv);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN], { env });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("close", (code) => {
      let json = null;
      try {
        json = JSON.parse(out);
      } catch {
        /* leave null */
      }
      resolve({ code, out, json });
    });
    child.stdin.end(typeof envelope === "string" ? envelope : JSON.stringify(envelope));
  });
}

const env = (extra) => ({ TINYFISH_BROWSER_API_URL: baseUrl, TINYFISH_API_KEY: "tf-test", ...extra });
const launch = (request) => ({ protocol: PROTOCOL, type: "browser.launch", capability: "browser.provider", request });

// --- protocol / offline paths ---

test("manifest returns name and browser.provider, exit 0", async () => {
  const { code, json } = await run({ protocol: PROTOCOL, type: "plugin.manifest", capability: "plugin.manifest", request: {} });
  assert.equal(code, 0);
  assert.equal(json.protocol, PROTOCOL);
  assert.equal(json.success, true);
  assert.equal(json.manifest.name, "tinyfish");
  assert.deepEqual(json.manifest.capabilities, ["browser.provider"]);
});

test("invalid JSON fails gracefully, exit 0", async () => {
  const { code, json } = await run("not json");
  assert.equal(code, 0);
  assert.equal(json.success, false);
  assert.match(json.error, /invalid JSON/);
});

test("wrong protocol fails gracefully, exit 0", async () => {
  const { code, json } = await run({ protocol: "nope", type: "plugin.manifest", request: {} });
  assert.equal(code, 0);
  assert.equal(json.success, false);
  assert.match(json.error, /unsupported protocol/);
});

test("unknown request type fails", async () => {
  const { json } = await run({ protocol: PROTOCOL, type: "tinyfish.bogus", request: {} });
  assert.equal(json.success, false);
  assert.match(json.error, /unsupported request type/);
});

test("browser.launch without TINYFISH_API_KEY fails clearly, exit 0", async () => {
  const { code, json } = await run(launch({}), { TINYFISH_BROWSER_API_URL: baseUrl });
  assert.equal(code, 0);
  assert.equal(json.success, false);
  assert.match(json.error, /TINYFISH_API_KEY/);
});

// --- browser.provider against the mock ---

test("browser.launch returns cdpUrl, metadata and cleanup", async () => {
  const { json } = await run(
    launch({ provider: "tinyfish", session: "default", launchOptions: { headed: false, engine: "chrome" } }),
    env()
  );
  assert.equal(json.success, true);
  assert.equal(json.browser.cdpUrl, `wss://mock.tinyfish.io/${SID}`);
  assert.equal(json.browser.directPage, false);
  assert.equal(json.browser.metadata.sessionId, SID);
  assert.equal(json.browser.metadata.baseUrl, `https://mock.tinyfish.io/${SID}`);
  assert.deepEqual(json.browser.cleanup, { sessionId: SID });
  assert.equal(lastReq.method, "POST");
  assert.equal(lastReq.url, "/");
  assert.equal(lastReq.key, "tf-test");
});

test("agent-browser's own launchOptions are not forwarded (only documented TinyBrowser fields are)", async () => {
  await run(
    launch({
      provider: "tinyfish",
      session: "default",
      launchOptions: { headed: true, engine: "chrome", userAgent: "x", colorScheme: "dark" },
    }),
    env()
  );
  assert.deepEqual(lastReq.body, {});
});

test("documented fields nested under launchOptions are forwarded", async () => {
  await run(
    launch({
      launchOptions: {
        url: "https://example.com",
        timeoutSeconds: 300,
        proxyConfig: { country_code: "DE" },
      },
    }),
    env()
  );
  assert.deepEqual(lastReq.body, {
    url: "https://example.com",
    timeout_seconds: 300,
    proxy_config: { country_code: "DE" },
  });
});

test("env sets timeout and proxy country; explicit launch options win", async () => {
  await run(launch({ launchOptions: {} }), env({ TINYFISH_BROWSER_TIMEOUT_SECONDS: "600", TINYFISH_BROWSER_PROXY_COUNTRY: "JP" }));
  assert.deepEqual(lastReq.body, { timeout_seconds: 600, proxy_config: { country_code: "JP" } });

  await run(
    launch({ launchOptions: { timeout_seconds: 120, proxy_config: { enabled: false } } }),
    env({ TINYFISH_BROWSER_TIMEOUT_SECONDS: "600", TINYFISH_BROWSER_PROXY_COUNTRY: "JP" })
  );
  assert.deepEqual(lastReq.body, { timeout_seconds: 120, proxy_config: { enabled: false } });
});

test("non-integer timeout fails before any request", async () => {
  lastReq = null;
  const { json } = await run(launch({ launchOptions: { timeout_seconds: "soon" } }), env());
  assert.equal(json.success, false);
  assert.match(json.error, /timeout_seconds/);
  assert.equal(lastReq, null);
});

test("browser.launch fails if TinyFish returns no session_id", async () => {
  const { json } = await run(launch({ launchOptions: { timeout_seconds: 999 } }), env());
  assert.equal(json.success, false);
  assert.match(json.error, /session_id/);
});

test("API errors carry status, code and request_id", async () => {
  const { code, json } = await run(launch({}), env({ TINYFISH_API_KEY: "bad" }));
  assert.equal(code, 0);
  assert.equal(json.success, false);
  assert.match(json.error, /HTTP 401, INVALID_API_KEY, Invalid or expired API key, request_id req-1/);
  assert.doesNotMatch(json.error, /bad/);
});

test("browser.close sends DELETE for the cleanup sessionId", async () => {
  const { json } = await run(
    { protocol: PROTOCOL, type: "browser.close", capability: "browser.provider", request: { sessionId: SID } },
    env()
  );
  assert.equal(json.success, true);
  assert.equal(lastReq.method, "DELETE");
  assert.equal(lastReq.url, `/${SID}`);
  assert.equal(lastReq.key, "tf-test");
});

test("browser.close without a session id is a no-op", async () => {
  lastReq = null;
  const { json } = await run({ protocol: PROTOCOL, type: "browser.close", request: {} }, env());
  assert.equal(json.success, true);
  assert.equal(lastReq, null);
});
