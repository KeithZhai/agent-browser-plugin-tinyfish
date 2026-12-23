# agent-browser-plugin-tinyfish

An [agent-browser](https://github.com/vercel-labs/agent-browser) plugin that adds [TinyFish](https://www.tinyfish.ai) TinyBrowser as a cloud browser provider. It speaks the `agent-browser.plugin.v1` stdio protocol and implements `browser.provider`: it creates a TinyBrowser session, hands agent-browser the session's CDP WebSocket URL, and ends the session on close.

TinyBrowser sessions are remote Chrome browsers that go out through TinyFish's proxy (US exit by default, another country by ISO code, or your own proxy).

## Requirements

- agent-browser with plugin support (`agent-browser plugin`). Check with `agent-browser --version` and upgrade with `npm install -g agent-browser@latest`.
- Node.js 18 or newer (uses the built-in `fetch`).
- A TinyFish API key in the `TINYFISH_API_KEY` environment variable. Create one at [agent.tinyfish.ai/api-keys](https://agent.tinyfish.ai/api-keys).

> Never put the API key in `agent-browser.json` `args`. The plugin reads it from its environment.

## Install

```bash
agent-browser plugin add KeithZhai/agent-browser-plugin-tinyfish
```

`plugin add` runs the plugin once, reads its `plugin.manifest`, and writes the config (`~/.agent-browser/config.json` by default). Verify:

```bash
agent-browser plugin list
agent-browser plugin show tinyfish
```

## Use it

```bash
export TINYFISH_API_KEY=...
agent-browser --provider tinyfish open https://example.com
agent-browser snapshot -i
agent-browser click @e2
agent-browser close
```

On `open`, the plugin calls `POST https://api.browser.tinyfish.ai` and returns the session's `cdp_url`; agent-browser connects to it and drives the browser with its normal commands. On `close` (or a failed connect) the plugin calls `DELETE https://api.browser.tinyfish.ai/{session_id}`.

## Configuration

`plugin add` writes this for you; you can also edit the `plugins` array by hand. Pin a tag, as here, so a new commit does not run with your key without you choosing it:

```json
{
  "plugins": [
    {
      "name": "tinyfish",
      "command": "npx",
      "args": ["-y", "github:KeithZhai/agent-browser-plugin-tinyfish#v0.2.0"],
      "capabilities": ["browser.provider"]
    }
  ]
}
```

### Environment variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `TINYFISH_API_KEY` | yes | none | TinyFish API key, sent as the `X-API-Key` header. |
| `TINYFISH_BROWSER_TIMEOUT_SECONDS` | no | `300` | Inactivity timeout for new sessions (5 to 86400). Unset on the API side means your account's maximum, so the plugin sends 300 to keep a session left behind by a crash from idling for long. |
| `TINYFISH_BROWSER_PROXY` | no | on | `off` connects directly, with no proxy. |
| `TINYFISH_BROWSER_PROXY_COUNTRY` | no | `US` | Exit country for the TinyFish proxy (ISO 3166-1 alpha-2, e.g. `DE`). |
| `TINYFISH_BROWSER_PROXY_URL` | no | none | Your own `http(s)` proxy; `TINYFISH_BROWSER_PROXY_USERNAME` and `TINYFISH_BROWSER_PROXY_PASSWORD` go with it. |
| `TINYFISH_BROWSER_START_URL` | no | `about:blank` | Page the session opens on. |
| `TINYFISH_PLUGIN_LOG` | no | none | File to append launch, close and error lines to. agent-browser hides plugin errors, so this is how to see why a launch failed. The key is never written. |
| `TINYFISH_HTTP_TIMEOUT_MS` | no | 45000 (launch), 12000 (close) | Lower the plugin's HTTP timeouts. Values above the defaults are ignored, because agent-browser stops waiting after 60 s for a launch and 15 s for a close. |
| `TINYFISH_BROWSER_API_URL` | no | `https://api.browser.tinyfish.ai` | API base override (used by the tests). |

A 429, 503 or 504 with a `Retry-After` of 5 seconds or less is retried once.

### Launch options

agent-browser sends `headed`, `engine`, `userAgent` and `colorScheme`. TinyBrowser runs remote Chrome, so `engine` must be `chrome` (any other engine fails the launch), and `headed`, `userAgent` and `colorScheme` are not applied; set the user agent or color scheme from your script over CDP if you need them. A raw `browser.launch` request can also carry `url`, `timeout_seconds` and `proxy_config` ([TinyBrowser API reference](https://docs.tinyfish.ai/tinybrowser/reference)); these win over the environment variables.

Direct TinyBrowser sessions are isolated: each `open` starts with fresh cookies and storage.

## Policy gating

The capability is the policy action `plugin:tinyfish:browser.provider`:

```bash
agent-browser --confirm-actions plugin:tinyfish:browser.provider --provider tinyfish open https://example.com
```

## Develop and test

Hermetic tests (no API key, no network) spawn the plugin and mock the TinyBrowser API on localhost:

```bash
npm test          # node --test
npm run manifest  # prints the plugin manifest
```

Manual round trip against the real API:

```bash
export TINYFISH_API_KEY=...
echo '{"protocol":"agent-browser.plugin.v1","type":"browser.launch","capability":"browser.provider","request":{}}' | node bin/plugin.js
echo '{"protocol":"agent-browser.plugin.v1","type":"browser.close","capability":"browser.provider","request":{"sessionId":"<session_id>"}}' | node bin/plugin.js
```

## License

MIT
