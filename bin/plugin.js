#!/usr/bin/env node
"use strict";

/**
 * agent-browser-plugin-tinyfish
 *
 * An agent-browser plugin (protocol `agent-browser.plugin.v1`) that adds
 * TinyFish's TinyBrowser as a cloud browser provider (`browser.provider`):
 *
 *   browser.launch  ->  POST   https://api.browser.tinyfish.ai          (create a session)
 *   browser.close   ->  DELETE https://api.browser.tinyfish.ai/{id}     (end it)
 *
 * agent-browser connects to the returned `cdp_url` and drives the browser with
 * its own command surface.
 *
 * Protocol contract: read exactly one JSON request from stdin, write exactly
 * one JSON response to stdout, and exit 0. Nothing else may go to stdout.
 */

const PROTOCOL = "agent-browser.plugin.v1";
const DEFAULT_API_BASE = "https://api.browser.tinyfish.ai";

// agent-browser gives browser.launch 60 s and browser.close 15 s. Session
// creation usually takes 10-30 s, so stay under each limit and still answer.
const LAUNCH_TIMEOUT_MS = 55000;
const CLOSE_TIMEOUT_MS = 12000;

function write(body) {
  process.stdout.write(JSON.stringify({ protocol: PROTOCOL, ...body }));
}
function ok(body) {
  write({ success: true, ...body });
}
function fail(error) {
  write({ success: false, error: String(error && error.message ? error.message : error) });
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function config() {
  const apiKey = process.env.TINYFISH_API_KEY || "";
  const apiBase = String(process.env.TINYFISH_BROWSER_API_URL || DEFAULT_API_BASE).replace(/\/+$/, "");
  return { apiKey, apiBase };
}

async function api(method, path, body, defaultTimeoutMs) {
  const { apiKey, apiBase } = config();
  if (!apiKey) {
    throw new Error("No TinyFish credentials: set TINYFISH_API_KEY");
  }
  const controller = new AbortController();
  const timeoutMs = Number(process.env.TINYFISH_HTTP_TIMEOUT_MS) || defaultTimeoutMs;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${apiBase}${path}`, {
      method,
      headers: {
        "X-API-Key": apiKey,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`TinyFish ${method} ${path || "/"} timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    // Error shape: { "error": { "code", "message", "details"? }, "request_id" }
    const e = json && json.error && typeof json.error === "object" ? json.error : {};
    const parts = [`HTTP ${res.status}`];
    if (e.code) parts.push(e.code);
    if (e.message) parts.push(e.message);
    if (json && json.request_id) parts.push(`request_id ${json.request_id}`);
    throw new Error(`TinyFish ${method} ${path || "/"} failed: ${parts.join(", ")}`);
  }
  return json;
}

function pick(src, ...keys) {
  for (const k of keys) if (src[k] != null) return src[k];
  return undefined;
}

// Build the POST body. agent-browser sends `{ provider, session, launchOptions }`
// and puts its own keys (headed, engine, userAgent, colorScheme) in
// launchOptions. Only the fields TinyBrowser documents are forwarded:
// url, timeout_seconds, proxy_config.
function sessionCreateBody(request) {
  const r = request && typeof request === "object" ? request : {};
  const opts = r.launchOptions && typeof r.launchOptions === "object" ? r.launchOptions : {};
  const src = { ...r, ...opts };
  const body = {};

  const url = pick(src, "url");
  if (url != null) body.url = String(url);

  let timeout = pick(src, "timeout_seconds", "timeoutSeconds");
  if (timeout == null && process.env.TINYFISH_BROWSER_TIMEOUT_SECONDS) {
    timeout = process.env.TINYFISH_BROWSER_TIMEOUT_SECONDS;
  }
  if (timeout != null) {
    const n = Number(timeout);
    if (!Number.isInteger(n)) throw new Error("timeout_seconds must be an integer (5-86400)");
    body.timeout_seconds = n;
  }

  const proxy = pick(src, "proxy_config", "proxyConfig");
  if (proxy != null) {
    body.proxy_config = proxy;
  } else if (process.env.TINYFISH_BROWSER_PROXY_COUNTRY) {
    body.proxy_config = { country_code: process.env.TINYFISH_BROWSER_PROXY_COUNTRY };
  }
  return body;
}

async function handle(input) {
  const type = input.type;

  if (type === "plugin.manifest") {
    return ok({
      manifest: {
        name: "tinyfish",
        capabilities: ["browser.provider"],
        description: "TinyFish TinyBrowser cloud browser provider (CDP)",
      },
    });
  }

  if (type === "browser.launch") {
    const session = await api("POST", "", sessionCreateBody(input.request), LAUNCH_TIMEOUT_MS);
    if (!session.cdp_url) throw new Error("TinyFish did not return a cdp_url");
    if (!session.session_id) throw new Error("TinyFish did not return a session_id");
    return ok({
      browser: {
        cdpUrl: session.cdp_url,
        directPage: false,
        metadata: {
          sessionId: session.session_id,
          baseUrl: session.base_url,
        },
        // agent-browser sends this back as the browser.close request.
        cleanup: { sessionId: session.session_id },
      },
    });
  }

  if (type === "browser.close") {
    const r = input.request && typeof input.request === "object" ? input.request : {};
    const id = r.sessionId || r.session_id || r.id;
    // DELETE is idempotent: an already-ended session still returns 204.
    if (id) await api("DELETE", `/${encodeURIComponent(id)}`, undefined, CLOSE_TIMEOUT_MS);
    return ok({});
  }

  return fail(`unsupported request type: ${type}`);
}

(async () => {
  let input;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    return fail("invalid JSON request");
  }
  if (!input || input.protocol !== PROTOCOL) {
    return fail("unsupported protocol");
  }
  try {
    await handle(input);
  } catch (err) {
    fail(err);
  }
})();
