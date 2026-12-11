# agent-browser-plugin-tinyfish

An [agent-browser](https://github.com/vercel-labs/agent-browser) plugin that adds [TinyFish](https://www.tinyfish.ai) TinyBrowser as a cloud browser provider. It speaks the `agent-browser.plugin.v1` stdio protocol and implements `browser.provider`: it creates a TinyBrowser session, hands agent-browser the session's CDP WebSocket URL, and ends the session on close.

TinyBrowser sessions are remote Chrome browsers that go out through TinyFish's proxy (US exit by default, another country by ISO code, or your own proxy).

## Requirements

- agent-browser with plugin support (`agent-browser plugin`). Tested with agent-browser 0.45.0. Check with `agent-browser --version` and upgrade with `npm install -g agent-browser@latest`.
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

`plugin add` writes this for you; you can also edit the `plugins` array by hand:

```json
{
  "plugins": [
    {
      "name": "tinyfish",
      "command": "npx",
      "args": ["-y", "github:KeithZhai/agent-browser-plugin-tinyfish"],
      "capabilities": ["browser.provider"]
    }
  ]
}
```

### Environment variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `TINYFISH_API_KEY` | yes | none | TinyFish API key, sent as the `X-API-Key` header. |
| `TINYFISH_BROWSER_TIMEOUT_SECONDS` | no | your account's maximum | Inactivity timeout for new sessions (5 to 86400). |
| `TINYFISH_BROWSER_PROXY_COUNTRY` | no | `US` | Exit country for the TinyFish proxy (ISO 3166-1 alpha-2, e.g. `DE`). |
| `TINYFISH_BROWSER_API_URL` | no | `https://api.browser.tinyfish.ai` | API base override (used by the tests). |
| `TINYFISH_HTTP_TIMEOUT_MS` | no | 55000 (launch), 12000 (close) | HTTP timeout for the plugin's API calls. agent-browser waits 60 s for a launch and 15 s for a close. |

### Session options

`browser.launch` forwards only the fields TinyBrowser documents, read from the request or from `launchOptions`: `url` (start page), `timeout_seconds` (or `timeoutSeconds`) and `proxy_config` (or `proxyConfig`, e.g. `{ "country_code": "DE" }`, `{ "enabled": false }`, or `{ "type": "custom", "url": "http://proxy:8080" }`). agent-browser's own launch options (`headed`, `engine`, `userAgent`, `colorScheme`) are not forwarded; they have no TinyBrowser equivalent. Explicit launch options win over the environment variables. Field details: [TinyBrowser API reference](https://docs.tinyfish.ai/tinybrowser/reference).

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
