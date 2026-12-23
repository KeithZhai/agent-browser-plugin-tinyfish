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
 * Protocol contract: read exactly one JSON request from stdin, write exactly
 * one JSON response to stdout, and exit 0. Nothing else may go to stdout.
 */

const fs = require("node:fs");

const PROTOCOL = "agent-browser.plugin.v1";
const DEFAULT_API_BASE = "https://api.browser.tinyfish.ai";
const CLIENT_NAME = "agent-browser-plugin-tinyfish";

// agent-browser kills a launch after 60 s and a close after 15 s, including
// npx startup. Stay well inside both.
const LAUNCH_BUDGET_MS = 45000;
const CLOSE_BUDGET_MS = 12000;
// Unset, TinyBrowser keeps an idle session for the account maximum.
const DEFAULT_SESSION_TIMEOUT_SECONDS = 300;
const MAX_RETRY_AFTER_MS = 5000;
const KEY_PATTERN = /^[!-~]+$/;

class PluginError extends Error {}

function write(body) {
  process.stdout.write(JSON.stringify({ protocol: PROTOCOL, ...body }));
}
function ok(body) {
  write({ success: true, ...body });
}
function fail(message) {
  log({ event: "error", message });
  write({ success: false, error: message });
}

// agent-browser hides plugin errors, so TINYFISH_PLUGIN_LOG is the debug path.
function log(entry) {
  const path = process.env.TINYFISH_PLUGIN_LOG;
  if (!path) return;
  try {
    fs.appendFileSync(path, JSON.stringify({ time: new Date().toISOString(), ...entry }) + "\n");
  } catch {
    // A broken log path must not break the protocol response.
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function apiKey() {
  const key = (process.env.TINYFISH_API_KEY || "").trim();
  if (!key) throw new PluginError("No TinyFish credentials: set TINYFISH_API_KEY");
  // fetch would quote a bad header value, key included, in its error.
  if (!KEY_PATTERN.test(key)) {
    throw new PluginError("TINYFISH_API_KEY contains spaces, control or non-ASCII characters");
  }
  return key;
}

function apiBase() {
  return String(process.env.TINYFISH_BROWSER_API_URL || DEFAULT_API_BASE).replace(/\/+$/, "");
}

function budget(defaultMs) {
  const requested = Number(process.env.TINYFISH_HTTP_TIMEOUT_MS);
  return Number.isFinite(requested) && requested > 0 ? Math.min(requested, defaultMs) : defaultMs;
}

function redact(text, key) {
  return String(text).split(key).join("[REDACTED]");
}

async function api(method, path, body, budgetMs) {
  const key = apiKey();
  const deadline = Date.now() + budgetMs;
  for (let attempt = 0; ; attempt++) {
    const remaining = deadline - Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, remaining));
    let res;
    let text;
    try {
      res = await fetch(`${apiBase()}${path}`, {
        method,
        headers: {
          "X-API-Key": key,
          "X-TF-Client-Name": CLIENT_NAME,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
        redirect: "error",
      });
      text = await res.text();
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw new PluginError(`TinyFish ${method} timed out after ${budgetMs}ms`);
      }
      const code = err && err.cause && typeof err.cause.code === "string" ? err.cause.code : "network error";
      throw new PluginError(`TinyFish ${method} request failed: ${code}`);
    } finally {
      clearTimeout(timer);
    }
    if (res.ok) {
      try {
        return text ? JSON.parse(text) : {};
      } catch {
        throw new PluginError(`TinyFish ${method} returned invalid JSON`);
      }
    }
    const retryAfterMs = Number(res.headers.get("retry-after")) * 1000;
    const wait = Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? retryAfterMs : 1000;
    if (
      attempt === 0 &&
      [429, 503, 504].includes(res.status) &&
      wait <= MAX_RETRY_AFTER_MS &&
      deadline - Date.now() > wait + 5000
    ) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      continue;
    }
    let json = {};
    try {
      json = JSON.parse(text);
    } catch {
      // Non-JSON error bodies keep only the status.
    }
    const e = json && json.error && typeof json.error === "object" ? json.error : {};
    const parts = [`HTTP ${res.status}`];
    if (typeof e.code === "string") parts.push(e.code);
    if (typeof e.message === "string") parts.push(e.message);
    if (json && typeof json.request_id === "string") parts.push(`request_id ${json.request_id}`);
    throw new PluginError(redact(`TinyFish ${method} failed: ${parts.join(", ")}`, key).slice(0, 300));
  }
}

function pick(src, ...keys) {
  for (const k of keys) if (src[k] != null) return src[k];
  return undefined;
}

function envProxy() {
  const env = process.env;
  const enabled = (env.TINYFISH_BROWSER_PROXY || "").trim().toLowerCase();
  if (["off", "false", "0", "none"].includes(enabled)) return { enabled: false };
  if (env.TINYFISH_BROWSER_PROXY_URL) {
    const proxy = { type: "custom", url: env.TINYFISH_BROWSER_PROXY_URL };
    if (env.TINYFISH_BROWSER_PROXY_USERNAME) proxy.username = env.TINYFISH_BROWSER_PROXY_USERNAME;
    if (env.TINYFISH_BROWSER_PROXY_PASSWORD) proxy.password = env.TINYFISH_BROWSER_PROXY_PASSWORD;
    return proxy;
  }
  if (env.TINYFISH_BROWSER_PROXY_COUNTRY) return { country_code: env.TINYFISH_BROWSER_PROXY_COUNTRY };
  return undefined;
}

// agent-browser sends `{ provider, session, launchOptions }` with headed,
// engine, userAgent and colorScheme. Only TinyBrowser's fields are forwarded.
function sessionCreateBody(request) {
  const r = request && typeof request === "object" ? request : {};
  const opts = r.launchOptions && typeof r.launchOptions === "object" ? r.launchOptions : {};
  const src = { ...r, ...opts };

  const engine = pick(src, "engine");
  if (engine != null && engine !== "chrome") {
    throw new PluginError(`TinyBrowser runs Chrome only; engine "${String(engine).slice(0, 40)}" is not supported`);
  }

  const body = {};
  const url = pick(src, "url") ?? process.env.TINYFISH_BROWSER_START_URL;
  if (url) body.url = String(url);

  const timeout =
    pick(src, "timeout_seconds", "timeoutSeconds") ??
    process.env.TINYFISH_BROWSER_TIMEOUT_SECONDS ??
    DEFAULT_SESSION_TIMEOUT_SECONDS;
  const seconds = Number(timeout);
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > 86400) {
    throw new PluginError("timeout_seconds must be an integer from 5 to 86400");
  }
  body.timeout_seconds = seconds;

  const proxy = pick(src, "proxy_config", "proxyConfig") ?? envProxy();
  if (proxy != null) body.proxy_config = proxy;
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
    const body = sessionCreateBody(input.request);
    const session = await api("POST", "", body, budget(LAUNCH_BUDGET_MS));
    if (typeof session.cdp_url !== "string" || !session.cdp_url) {
      throw new PluginError("TinyFish did not return a cdp_url");
    }
    if (typeof session.session_id !== "string" || !session.session_id) {
      throw new PluginError("TinyFish did not return a session_id");
    }
    log({ event: "launch", sessionId: session.session_id });
    return ok({
      browser: {
        cdpUrl: session.cdp_url,
        directPage: false,
        metadata: { sessionId: session.session_id, baseUrl: session.base_url },
        // agent-browser sends this back as the browser.close request.
        cleanup: { sessionId: session.session_id },
      },
    });
  }

  if (type === "browser.close") {
    const r = input.request && typeof input.request === "object" ? input.request : {};
    const id = r.sessionId || r.session_id || r.id;
    if (id) {
      // DELETE is idempotent: an already-ended session still returns 204.
      await api("DELETE", `/${encodeURIComponent(String(id))}`, undefined, budget(CLOSE_BUDGET_MS));
      log({ event: "close", sessionId: String(id) });
    }
    return ok({});
  }

  return fail(`unsupported request type: ${String(type).slice(0, 60)}`);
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
    // Only PluginError text is ours; anything else could quote request data.
    fail(err instanceof PluginError ? err.message : "TinyFish plugin failed unexpectedly");
  }
})();
